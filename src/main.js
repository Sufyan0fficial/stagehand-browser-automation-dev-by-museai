import { app, BrowserWindow, ipcMain } from "electron";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  chromeUserDataDir,
  chromeExecutable,
  listChromeProfiles,
  detectOpenProfilesAsync,
  chromeProcessesAsync,
  terminateChromePidAsync,
  chromeWindowsAsync,
  closeChromeWindowsAsync,
} from "./profiles.js";
import { reconcileOpened } from "./openState.js";
import { classifyChromeProcesses, planClose, mainLaunchedFor, appIdProfileDir } from "./closeLogic.js";
import { closeProfile, cdpBrowserClose, createCloseCoordinator } from "./closeProfile.js";
import { batchOpen, batchClose } from "./batchProfiles.js";
import { loadSettings, saveSettings, encryptSecret, decryptSecret } from "./store.js";
import { normalizeProfileFields, applyProfileFields } from "./profileFields.js";
import { maskedPiaCredentials } from "./settingsLogic.js";
import { PIA_LOCATION_GROUPS } from "./pia.js";
import { isValidPiaLocation, runConnectFlow } from "./connectLogic.js";
import { createConnectStages } from "./connectProfile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;

// Profiles opened from this portal in this session: dir -> timestamp.
// Trusted for a short grace period until OS detection catches up; after
// that, detection decides, so closing a profile re-enables its button.
const sessionOpened = new Map();

// One batch (open or close) at a time. Single Open/Close clicks are
// ignored with a log line while a batch runs, and a batch will not
// start while a single close is in flight — never competing window
// enumerations. Stop takes effect after the current profile/phase.
const batchState = { running: null, stopRequested: false };
// Profiles with a Connect flow in flight: Close/batch-close skip them
// rather than pulling the browser mid-Connect.
const connectingDirs = new Set();
const connectState = { dir: null, control: null, pausedReason: null };

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

// Detection shells out to the OS; cache briefly so renderer polling
// stays cheap. Tracks not just WHICH profiles are open but WHERE:
// main Chrome (shared process, portal/manual opens) vs the isolated
// Connect instance (own process + CDP) — Close depends on it.
let detectCache = { at: 0, value: null };
let detectInFlight = null;
// Async + deduped: detection shells out to PowerShell, and the old
// synchronous version blocked the main process on every poll — part
// of the "Not Responding" freeze. Concurrent polls share one run.
async function openInfo(userDataDir) {
  const now = Date.now();
  if (!detectCache.value || now - detectCache.at > 3000) {
    if (!detectInFlight) {
      detectInFlight = (async () => {
        const processes = await chromeProcessesAsync();
        const detected = detectOpenProfilesAsync(
          userDataDir,
          processes.map((p) => p.commandLine),
          processes.length > 0
        );
        const classified = classifyChromeProcesses(processes, {
          realUserDataDir: userDataDir,
          launcherBaseDir: app.getPath("userData"),
        });
        detectCache = { at: Date.now(), value: { detected, classified } };
      })().finally(() => { detectInFlight = null; });
    }
    await detectInFlight;
  }
  const { detected, classified } = detectCache.value;
  const mainDirs = new Set(detected.chromeRunning ? detected.detected : []);
  const launcherDirs = new Set(classified.launcherPidsByDir.keys());
  const openDirs = reconcileOpened({ ...detected, sessionOpened, now });
  for (const dir of launcherDirs) openDirs.add(dir);
  return {
    openDirs,
    mainDirs,
    launcherDirs,
    mainBrowserPids: classified.mainBrowserPids,
    classified,
  };
}


function createWindow() {
  win = new BrowserWindow({
    width: 900,
    height: 860,
    title: "Chrome Profiles",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));
}

app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());

// List Chrome profiles, minus any the user removed from this portal.
// "Remove" only hides a profile here — it never deletes the Chrome
// profile itself.
ipcMain.handle("get-state", async () => {
  const settings = loadSettings();
  const hidden = new Set(settings.hiddenProfiles || []);
  const userDataDir = chromeUserDataDir();
  const info = await openInfo(userDataDir);
  const all = listChromeProfiles(userDataDir).map((p) => {
    const launcherOpen = info.launcherDirs.has(p.dir);
    const mainOpen = info.mainDirs.has(p.dir);
    const plan = planClose({
      profileDir: p.dir,
      launcherOpen,
      mainOpenDirs: [...info.mainDirs],
      mainBrowserPids: info.mainBrowserPids,
      mainLaunchedForDir: mainLaunchedFor(info.classified, p.dir),
      busyRunning: connectingDirs.has(p.dir),
    });
    return {
    ...p,
    open: info.openDirs.has(p.dir),
    openKind: launcherOpen && mainOpen ? "both"
      : launcherOpen ? "connect"
      : mainOpen ? "main" : null,
    // Close is enabled for every detected-open profile (except while
    // Connect runs on it). The hint explains the method, not a refusal:
    // shared main Chrome closes only this profile's window by handle.
    closeable: info.openDirs.has(p.dir) && plan.code !== "connect-running",
    closeHint:
      plan.code === "connect-running"
        ? plan.reason
        : plan.action === "cdp-close"
          ? "Close this profile's Connect Chrome window (other profiles untouched)"
          : plan.action === "graceful-main-close"
            ? "Close this profile (only profile open in your normal Chrome)"
            : plan.action === "window-close"
              ? "Close only this profile's window in your normal Chrome (other open profiles stay open)"
              : "Close this profile's Chrome window (other profiles untouched)",
    fields: normalizeProfileFields(settings.profileFields?.[p.dir]),
    vpnLocation: settings.vpnLocations?.[p.dir] || "",
    };
  });
  return {
    userDataDir,
    chromeExe: chromeExecutable(),
    profiles: all.filter((p) => !hidden.has(p.dir)),
    removedProfiles: all.filter((p) => hidden.has(p.dir)),
    connectingDirs: [...connectingDirs],
    connectRunningDir: connectState.dir,
    connectPaused: !!connectState.pausedReason,
    piaCredentials: maskedPiaCredentials(settings, decryptSecret),
    piaLocationGroups: PIA_LOCATION_GROUPS,
  };
});

// Open just that Chrome profile.
function launchProfile(profileDir) {
  const exe = chromeExecutable();
  if (!exe) return { ok: false, error: "Chrome executable not found." };
  const child = spawn(
    exe,
    [`--user-data-dir=${chromeUserDataDir()}`, `--profile-directory=${profileDir}`],
    { detached: true, stdio: "ignore" }
  );
  child.unref();
  sessionOpened.set(profileDir, Date.now());
  detectCache.at = 0; // re-detect on next poll
  return { ok: true };
}
ipcMain.handle("open-profile", (_e, { profileDir }) => {
  if (connectingDirs.has(profileDir)) {
    const message = `Connect is running on ${profileDir}; ignoring this Open click until it finishes.`;
    sendToRenderer("app-log", { profileDir, line: `⏳ ${message}`, at: Date.now() });
    return { ok: false, code: "connect-in-progress", error: message };
  }
  if (batchState.running) {
    const message = `Batch ${batchState.running} in progress; ignoring this Open click for ${profileDir} until it finishes.`;
    sendToRenderer("app-log", { profileDir, line: `⏳ ${message}`, at: Date.now() });
    return { ok: false, code: "batch-in-progress", error: message };
  }
  return launchProfile(profileDir);
});

// Close ONLY this profile, verified. Automation instance: CDP
// Browser.close, fallback terminates only exact launcher-matched PIDs.
// Main Chrome: sole profile -> graceful process close; shared with
// other profiles -> WM_CLOSE only this profile's identified window(s),
// never the shared process. Disabled only while Connect is active on the profile.
// One close at a time globally: a second Close click (any profile) is
// ignored with a log line instead of starting a competing window
// enumeration. The coordinator is always released in finally, and
// closeProfile itself has a hard overall deadline, so no row can
// stick on "Closing…" forever.
const closeCoordinator = createCloseCoordinator();
async function closeOneProfile(profileDir, { ignoreBusy = false } = {}) {
  const log = (line) =>
    sendToRenderer("app-log", { profileDir, line, at: Date.now() });
  if (batchState.running) {
    const message = `Batch ${batchState.running} in progress; ignoring this Close click for ${profileDir} until it finishes.`;
    log(`⏳ ${message}`);
    return { ok: false, code: "batch-in-progress", message };
  }
  const gate = closeCoordinator.tryAcquire(profileDir);
  if (!gate.ok) {
    log(`⏳ ${gate.reason}`);
    return { ok: false, code: "close-in-progress", message: gate.reason };
  }
  const userDataDir = chromeUserDataDir();
  const profile = listChromeProfiles(userDataDir).find((p) => p.dir === profileDir);
  if (!profile) {
    closeCoordinator.release(profileDir);
    return { ok: false, message: "Profile not found." };
  }
  try {
    const result = await closeProfile({
      profileDir,
      profileName: profile.name,
      profile,
      allProfiles: listChromeProfiles(userDataDir),
      realUserDataDir: userDataDir,
      launcherBaseDir: app.getPath("userData"),
      busyRunning: !ignoreBusy && connectingDirs.has(profileDir),
      assumeMainOpen:
        sessionOpened.has(profileDir) &&
        Date.now() - sessionOpened.get(profileDir) < 20000,
      pollMs: 1000,
      deps: {
        // All async with hard timeouts (profiles.js): nothing in the
        // close path may block the main process.
        getProcesses: () => chromeProcessesAsync(),
        // Fresh detection every poll (no cache) so verification is real.
        detectMainOpenDirs: async () => {
          const processes = await chromeProcessesAsync();
          const d = detectOpenProfilesAsync(
            userDataDir,
            processes.map((p) => p.commandLine),
            processes.length > 0
          );
          return d.chromeRunning ? d.detected : [];
        },
        cdpClose: cdpBrowserClose,
        terminatePid: terminateChromePidAsync,
        listChromeWindows: (opts) => chromeWindowsAsync(opts),
        closeChromeWindows: closeChromeWindowsAsync,
        log,
        // Persistent per-attempt diagnostics the user can send back:
        // raw enumeration, match decision, verification outcome.
        diagnostics: {
          path: path.join(app.getPath("userData"), "close-diagnostics.log"),
          append: (text) =>
            fs.appendFileSync(
              path.join(app.getPath("userData"), "close-diagnostics.log"),
              text
            ),
        },
      },
    });
    if (result.ok) sessionOpened.delete(profileDir);
    detectCache.at = 0;
    return result;
  } finally {
    closeCoordinator.release(profileDir);
  }
}
ipcMain.handle("close-profile", (_e, { profileDir }) => closeOneProfile(profileDir));

// ---- Batch open / batch close (selected profiles) ----
// Selection lives in the renderer; main re-resolves dirs against the
// real profile list and excludes removed (hidden) profiles, so a
// stale selection can never act on a removed profile.
function resolveBatchProfiles(profileDirs) {
  const settings = loadSettings();
  const hidden = new Set(settings.hiddenProfiles || []);
  const byDir = new Map(
    listChromeProfiles(chromeUserDataDir()).map((p) => [p.dir, p])
  );
  const seen = new Set();
  const profiles = [];
  for (const dir of profileDirs || []) {
    if (seen.has(dir) || hidden.has(dir) || !byDir.has(dir)) continue;
    seen.add(dir);
    profiles.push(byDir.get(dir));
  }
  return profiles;
}

function batchGate(kind) {
  if (batchState.running) {
    return `Batch ${batchState.running} already in progress; ignoring this Batch ${kind} click until it finishes.`;
  }
  if (connectState.dir) {
    return `Connect is in progress for ${connectState.dir}; ignoring this Batch ${kind} click until it finishes.`;
  }
  if (closeCoordinator.activeDir()) {
    return `A single Close is in progress for ${closeCoordinator.activeDir()}; ignoring this Batch ${kind} click until it finishes.`;
  }
  return null;
}

ipcMain.handle("batch-stop", () => {
  if (batchState.running) batchState.stopRequested = true;
  return { ok: true, running: batchState.running };
});

ipcMain.handle("batch-open", async (_e, { profileDirs } = {}) => {
  const log = (line) =>
    sendToRenderer("app-log", { profileDir: null, line, at: Date.now() });
  const gate = batchGate("Open");
  if (gate) { log(`⏳ ${gate}`); return { ok: false, code: "batch-in-progress", message: gate }; }
  const profiles = resolveBatchProfiles(profileDirs);
  if (!profiles.length) return { ok: false, message: "No profiles selected." };
  batchState.running = "open";
  batchState.stopRequested = false;
  try {
    const result = await batchOpen({
      profiles,
      deps: {
        // Real detection only, never the session grace — otherwise
        // verification would pass on our own click. Signals: Local
        // State + command lines (mainDirs), Connect instances
        // (launcherDirs), AND window AppUserModelIDs. The window
        // signal is essential: a profile handed off to an
        // already-running shared Chrome leaves no command line (the
        // spawned chrome.exe exits) and Local State
        // last_active_profiles updates late (>15s live), so the old
        // verify reported visibly-open profiles as failed. AppId
        // window identification is the same signal Close proved
        // live. Enumeration is the async titles/appId pass only.
        detectOpenDirs: async () => {
          detectCache.at = 0;
          const info = await openInfo(chromeUserDataDir());
          const dirs = new Set([...info.mainDirs, ...info.launcherDirs]);
          try {
            const res = await chromeWindowsAsync({ buttons: false });
            const windows = Array.isArray(res) ? res : res.windows || [];
            for (const w of windows) {
              const dir = appIdProfileDir(w.appId);
              if (dir) dirs.add(dir);
            }
          } catch { /* window signal unavailable; other signals decide */ }
          return [...dirs];
        },
        launch: (p) => launchProfile(p.dir),
        log,
        onProgress: ({ text }) =>
          sendToRenderer("batch-progress", { kind: "open", text }),
        shouldStop: () => batchState.stopRequested,
      },
    });
    detectCache.at = 0;
    return { ok: result.ok, ...result };
  } finally {
    batchState.running = null;
    batchState.stopRequested = false;
    detectCache.at = 0;
  }
});

ipcMain.handle("batch-close", async (_e, { profileDirs } = {}) => {
  const log = (line) =>
    sendToRenderer("app-log", { profileDir: null, line, at: Date.now() });
  const gate = batchGate("Close");
  if (gate) { log(`⏳ ${gate}`); return { ok: false, code: "batch-in-progress", message: gate }; }
  const profiles = resolveBatchProfiles(profileDirs);
  if (!profiles.length) return { ok: false, message: "No profiles selected." };
  const userDataDir = chromeUserDataDir();
  batchState.running = "close";
  batchState.stopRequested = false;
  try {
    const result = await batchClose({
      profiles,
      allProfiles: listChromeProfiles(userDataDir),
      realUserDataDir: userDataDir,
      launcherBaseDir: app.getPath("userData"),
      busyDirs: [...connectingDirs],
      // Whatever the UI shows Opened must never be classified
      // already-closed (live bug 2027-01-02: closed 0, already
      // closed 8, nothing closed).
      assumeOpenDirs: [...(await openInfo(userDataDir)).openDirs],
      deps: {
        getProcesses: () => chromeProcessesAsync(),
        // Local State + command lines AND window AppUserModelIDs —
        // same strongest detection as Batch Open verification and
        // single Close identification. Local State alone misses
        // profiles handed off to shared Chrome.
        detectMainOpenDirs: async () => {
          const processes = await chromeProcessesAsync();
          const d = detectOpenProfilesAsync(
            userDataDir,
            processes.map((p) => p.commandLine),
            processes.length > 0
          );
          const dirs = new Set(d.chromeRunning ? d.detected : []);
          try {
            const res = await chromeWindowsAsync({ buttons: false });
            const windows = Array.isArray(res) ? res : res.windows || [];
            for (const w of windows) {
              const dir = appIdProfileDir(w.appId);
              if (dir) dirs.add(dir);
            }
          } catch { /* window signal unavailable; other signals decide */ }
          return [...dirs];
        },
        cdpClose: cdpBrowserClose,
        terminatePid: terminateChromePidAsync,
        listChromeWindows: (opts) => chromeWindowsAsync(opts),
        closeChromeWindows: closeChromeWindowsAsync,
        log,
        onProgress: ({ text }) =>
          sendToRenderer("batch-progress", { kind: "close", text }),
        shouldStop: () => batchState.stopRequested,
        diagnostics: {
          path: path.join(app.getPath("userData"), "close-diagnostics.log"),
          append: (text) =>
            fs.appendFileSync(
              path.join(app.getPath("userData"), "close-diagnostics.log"),
              text
            ),
        },
      },
    });
    for (const dir of result.closed) sessionOpened.delete(dir);
    detectCache.at = 0;
    return { ok: result.ok, ...result };
  } finally {
    batchState.running = null;
    batchState.stopRequested = false;
    detectCache.at = 0;
  }
});

// Hide a profile from this portal only. The Chrome profile is untouched.
ipcMain.handle("remove-profile", (_e, { profileDir }) => {
  const settings = loadSettings();
  settings.hiddenProfiles = [...new Set([...(settings.hiddenProfiles || []), profileDir])];
  saveSettings(settings);
  return { ok: true };
});

// Recover one removed profile back into the main list.
ipcMain.handle("restore-profile", (_e, { profileDir }) => {
  const settings = loadSettings();
  settings.hiddenProfiles = (settings.hiddenProfiles || []).filter((d) => d !== profileDir);
  saveSettings(settings);
  return { ok: true };
});

// Bring back every profile removed from the portal.
ipcMain.handle("restore-profiles", () => {
  const settings = loadSettings();
  settings.hiddenProfiles = [];
  saveSettings(settings);
  return { ok: true };
});

ipcMain.handle("save-profile-fields", (_e, { profileDir, fields }) => {
  const settings = loadSettings();
  settings.profileFields = applyProfileFields(
    settings.profileFields, profileDir, fields
  );
  saveSettings(settings);
  return { ok: true, fields: settings.profileFields[profileDir] };
});

// ---- Connect: location off -> PIA VPN -> Muse extension ----
// Credentials: username stored plain (it is an account name, shown in
// the panel), password encrypted via safeStorage; renderer only ever
// sees a masked hint. Muse password is never stored — login pauses
// for the user in that profile's window.
ipcMain.handle("save-pia-credentials", (_e, { username, password } = {}) => {
  const settings = loadSettings();
  if (username !== undefined) settings.piaUsername = String(username || "").trim();
  if (password) settings.piaPasswordEnc = encryptSecret(String(password));
  saveSettings(settings);
  return { ok: true, piaCredentials: maskedPiaCredentials(settings, decryptSecret) };
});
ipcMain.handle("clear-pia-credentials", () => {
  const settings = loadSettings();
  settings.piaUsername = "";
  settings.piaPasswordEnc = "";
  saveSettings(settings);
  return { ok: true, piaCredentials: maskedPiaCredentials(settings, decryptSecret) };
});
ipcMain.handle("save-vpn-location", (_e, { profileDir, location } = {}) => {
  if (!isValidPiaLocation(location)) {
    return { ok: false, error: `"${location}" is not in the PIA extension location list.` };
  }
  const settings = loadSettings();
  settings.vpnLocations = { ...(settings.vpnLocations || {}), [profileDir]: location };
  saveSettings(settings);
  return { ok: true, vpnLocation: location };
});
ipcMain.handle("stop-connect", () => {
  if (connectState.control) connectState.control.stopped = true;
  return { ok: true, running: connectState.dir };
});
ipcMain.handle("resume-connect", () => {
  if (connectState.control) connectState.control.resume = true;
  connectState.pausedReason = null;
  return { ok: true, running: connectState.dir };
});

ipcMain.handle("connect-profile", async (_e, { profileDir, location } = {}) => {
  const log = (line) =>
    sendToRenderer("app-log", { profileDir, line, at: Date.now() });
  const progress = (text) =>
    sendToRenderer("connect-progress", { profileDir, text, paused: !!connectState.pausedReason });
  if (connectState.dir) {
    const message = `Connect already in progress for ${connectState.dir}; ignoring this Connect click.`;
    log(`⏳ ${message}`);
    return { ok: false, status: "FAILED", summary: message };
  }
  if (batchState.running || closeCoordinator.activeDir()) {
    const message = "Batch/Close in progress; wait for it to finish, then click Connect.";
    log(`⏳ ${message}`);
    return { ok: false, status: "FAILED", summary: message };
  }
  const settings = loadSettings();
  const vpnLocation = location || settings.vpnLocations?.[profileDir] || "";
  if (!isValidPiaLocation(vpnLocation)) {
    const message = "Pick a VPN location from the dropdown first (PIA extension locations only).";
    log(`✗ Connect ${profileDir}: ${message}`);
    return { ok: false, status: "FAILED", summary: message };
  }
  const credentials = {
    username: settings.piaUsername || "",
    password: decryptSecret(settings.piaPasswordEnc),
  };
  if (!credentials.username || !credentials.password) {
    const message = "Save your PIA username and password in the Connect panel first.";
    log(`✗ Connect ${profileDir}: ${message}`);
    return { ok: false, status: "FAILED", summary: message };
  }
  const userDataDir = chromeUserDataDir();
  const profile = listChromeProfiles(userDataDir).find((p) => p.dir === profileDir);
  if (!profile) return { ok: false, status: "FAILED", summary: "Profile not found." };
  settings.vpnLocations = { ...(settings.vpnLocations || {}), [profileDir]: vpnLocation };
  saveSettings(settings);

  const control = { stopped: false, resume: false };
  connectState.dir = profileDir;
  connectState.control = control;
  connectState.pausedReason = null;
  connectingDirs.add(profileDir);
  sessionOpened.set(profileDir, Date.now());
  log(`▶ Connect ${profile.name} (${profileDir}) → VPN location: ${vpnLocation}`);
  try {
    const stages = createConnectStages({
      profile,
      realUserDataDir: userDataDir,
      launcherBaseDir: app.getPath("userData"),
      chromeExe: chromeExecutable(),
      credentials,
      vpnLocation,
      control,
      log,
      onProgress: progress,
      onPause: (reason) => {
        connectState.pausedReason = reason;
        sendToRenderer("connect-progress", { profileDir, text: `Paused: ${reason}`, paused: true });
      },
      isProfileOpen: async () => {
        detectCache.at = 0;
        const info = await openInfo(userDataDir);
        return {
          mainOpen: info.mainDirs.has(profileDir),
          launcherOpen: info.launcherDirs.has(profileDir),
        };
      },
      closeProfileOnly: () => closeOneProfile(profileDir, { ignoreBusy: true }),
    });
    const result = await runConnectFlow({
      deps: stages,
      control,
      log,
      onProgress: progress,
    });
    return result;
  } catch (e) {
    log(`✗ Connect ${profile.name}: ${e.message}`);
    return { ok: false, status: "FAILED", summary: e.message, stages: [] };
  } finally {
    connectingDirs.delete(profileDir);
    connectState.dir = null;
    connectState.control = null;
    connectState.pausedReason = null;
    detectCache.at = 0;
  }
});

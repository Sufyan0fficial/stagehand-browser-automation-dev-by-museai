import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  chromeUserDataDir,
  chromeExecutable,
  listChromeProfiles,
  isChromeRunning,
  prepareIsolatedUserDataDir,
  killLauncherChrome,
} from "./profiles.js";
import { ensurePiaExtension, PIA_LOCATIONS, PIA_LOCATION_GROUPS } from "./pia.js";
import { runProfile } from "./automation.js";
import {
  loadSettings,
  saveSettings,
  encryptSecret,
  decryptSecret,
} from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;
const running = new Set(); // profile dirs currently being automated

function createWindow() {
  win = new BrowserWindow({
    width: 980,
    height: 760,
    title: "PIA Profile Manager",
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

function sendLog(profileDir, message) {
  win?.webContents.send("log", { profileDir, message, at: Date.now() });
}

ipcMain.handle("get-state", () => {
  const settings = loadSettings();
  const userDataDir = chromeUserDataDir();
  return {
    userDataDir,
    chromeExe: chromeExecutable(),
    chromeRunning: isChromeRunning(userDataDir),
    profiles: listChromeProfiles(userDataDir),
    locations: PIA_LOCATIONS,
    locationGroups: PIA_LOCATION_GROUPS,
    piaUsername: settings.piaUsername,
    hasPassword: !!settings.piaPasswordEnc,
    profileLocations: settings.locations,
    profilePageUrls: settings.pageUrls || {},
    research: settings.research || {},
    statuses: settings.statuses,
    llmModel: settings.llmModel,
    hasLlmKey: !!settings.llmApiKeyEnc,
  };
});

ipcMain.handle("save-credentials", (_e, { username, password }) => {
  const settings = loadSettings();
  settings.piaUsername = username?.trim() || "";
  if (password) settings.piaPasswordEnc = encryptSecret(password);
  saveSettings(settings);
  return { ok: true };
});

ipcMain.handle("save-location", (_e, { profileDir, location }) => {
  const settings = loadSettings();
  settings.locations[profileDir] = location;
  saveSettings(settings);
  return { ok: true };
});

ipcMain.handle("save-page-url", (_e, { profileDir, pageUrl }) => {
  const settings = loadSettings();
  settings.pageUrls = settings.pageUrls || {};
  settings.pageUrls[profileDir] = (pageUrl || "").trim();
  saveSettings(settings);
  return { ok: true };
});

ipcMain.handle("save-llm", (_e, { model, apiKey }) => {
  const settings = loadSettings();
  if (model) settings.llmModel = model.trim();
  if (apiKey) settings.llmApiKeyEnc = encryptSecret(apiKey.trim());
  saveSettings(settings);
  return { ok: true };
});

// Setup and Start share the same flow; Setup additionally guarantees the
// extension download happens first (Start reuses it). Both: launch the
// profile with PIA loaded -> log in -> select location -> connect ->
// verify IP -> leave Chrome open.
async function handleRun(profileDir, mode) {
  if (running.has(profileDir)) {
    return { ok: false, error: "This profile is already being processed." };
  }
  running.add(profileDir);
  const log = (msg) => sendLog(profileDir, msg);
  try {
    const settings = loadSettings();
    const userDataDir = chromeUserDataDir();
    const profile = listChromeProfiles(userDataDir).find((p) => p.dir === profileDir);
    if (!profile) throw new Error(`Profile "${profileDir}" not found.`);

    // Launch ONLY this profile, in its own isolated Chrome process, via a
    // launcher User Data dir that links to the real profile folder. The
    // user's main Chrome and other profiles are never touched.
    const launchUserDataDir = prepareIsolatedUserDataDir(
      userDataDir,
      profileDir,
      app.getPath("userData")
    );

    const extension = await ensurePiaExtension(app.getPath("userData"), log);
    const llmKey = decryptSecret(settings.llmApiKeyEnc);

    let result;
    try {
      result = await runProfile({
        profile,
        userDataDir: launchUserDataDir,
        chromeExe: chromeExecutable(),
        extension,
        credentials: {
          username: settings.piaUsername,
          password: decryptSecret(settings.piaPasswordEnc),
        },
        location: settings.locations[profileDir] || "",
        model: llmKey ? { modelName: settings.llmModel, apiKey: llmKey } : null,
        savedCdpUrl: settings.statuses[profileDir]?.cdpUrl,
        facebookPageUrl: (settings.pageUrls || {})[profileDir] || "",
        log,
      });
    } catch (err) {
      // Transient launch/connect failures: retry the whole run once.
      if (!/CDP connection closed|debugging port|timed out/i.test(err.message)) throw err;
      log(`Transient failure (${err.message}); retrying once…`);
      // A stuck launch (e.g. Stagehand init timeout) can leave this
      // profile's automation Chrome running and holding the launcher lock;
      // clear ONLY that instance so the retry starts clean.
      killLauncherChrome(launchUserDataDir, log);
      await new Promise((r) => setTimeout(r, 3000));
      result = await runProfile({
        profile,
        userDataDir: launchUserDataDir,
        chromeExe: chromeExecutable(),
        extension,
        credentials: {
          username: settings.piaUsername,
          password: decryptSecret(settings.piaPasswordEnc),
        },
        location: settings.locations[profileDir] || "",
        model: llmKey ? { modelName: settings.llmModel, apiKey: llmKey } : null,
        savedCdpUrl: settings.statuses[profileDir]?.cdpUrl,
        facebookPageUrl: (settings.pageUrls || {})[profileDir] || "",
        log,
      });
    }

    const { research, ...statusResult } = result;
    settings.statuses[profileDir] = { ...statusResult, at: new Date().toISOString() };
    if (research) {
      settings.research = settings.research || {};
      settings.research[profileDir] = {
        ...research,
        approvals: research.recommendations.map((r) => ({ url: r.url, state: "pending" })),
      };
    }
    saveSettings(settings);
    if (result.vpnConnected) {
      log(`${mode === "setup" ? "Setup" : "Start"} complete for "${profile.name}" — VPN connected.`);
    } else {
      log(
        `${mode === "setup" ? "Setup" : "Start"} finished for "${profile.name}", ` +
          "but the VPN is not connected yet (see warnings above)."
      );
    }
    return { ok: !!result.vpnConnected, result };
  } catch (err) {
    log(`Error: ${err.message}`);
    return { ok: false, error: err.message };
  } finally {
    running.delete(profileDir);
  }
}

// Open a URL as a new tab in that profile's automation Chrome (for the
// user to watch/read/share manually). Uses the saved CDP connection.
ipcMain.handle("open-url-in-profile", async (_e, { profileDir, url }) => {
  const settings = loadSettings();
  const cdpUrl = settings.statuses[profileDir]?.cdpUrl;
  if (!cdpUrl) return { ok: false, error: "Profile Chrome is not open — click Start first." };
  try {
    const res = await fetch(`${cdpUrl}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
    return { ok: res.ok, error: res.ok ? undefined : `CDP open failed (${res.status})` };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle("set-approval", (_e, { profileDir, url, state }) => {
  const settings = loadSettings();
  const entry = (settings.research || {})[profileDir];
  if (entry) {
    entry.approvals = (entry.approvals || []).map((a) =>
      a.url === url ? { ...a, state } : a
    );
    saveSettings(settings);
  }
  return { ok: true };
});

ipcMain.handle("setup-profile", (_e, arg) =>
  handleRun(arg?.profileDir ?? arg, "setup")
);
ipcMain.handle("start-profile", (_e, arg) =>
  handleRun(arg?.profileDir ?? arg, "start")
);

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
import { classifyChromeProcesses, planClose, mainLaunchedFor } from "./closeLogic.js";
import { closeProfile, cdpBrowserClose, createCloseCoordinator } from "./closeProfile.js";
import { batchOpen, batchClose } from "./batchProfiles.js";
import { loadSettings, saveSettings, encryptSecret, decryptSecret } from "./store.js";
import {
  resolveInstruction,
  normalizeProfileFields,
  applyProfileFields,
  GEMINI_MODEL_GROUPS,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_AGENT_MAX_STEPS,
  normalizeMaxSteps,
} from "./agentLogic.js";
import { runAgent } from "./agent.js";
import { cacheStats, admission, workflowVariables } from "./hybridLogic.js";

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

// Detection shells out to the OS; cache briefly so renderer polling
// stays cheap. Tracks not just WHICH profiles are open but WHERE:
// main Chrome (shared process, portal/manual opens) vs the isolated
// automation instance (own process + CDP) — Close depends on it.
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
  const automationDirs = new Set(classified.automationPidsByDir.keys());
  const openDirs = reconcileOpened({ ...detected, sessionOpened, now });
  for (const dir of automationDirs) openDirs.add(dir);
  return {
    openDirs,
    mainDirs,
    automationDirs,
    mainBrowserPids: classified.mainBrowserPids,
    classified,
  };
}


// Multiple Gemini API keys, each encrypted with safeStorage. Renderer
// only ever sees { id, hint } (last 4 chars) — never plaintext.
// Quota is per Google project: extra keys help only from a different
// project/account. Migrates the legacy single key on first use.
function ensureGeminiKeys(settings) {
  if (!Array.isArray(settings.geminiApiKeysEnc)) settings.geminiApiKeysEnc = [];
  if (settings.geminiApiKeyEnc) {
    const plain = decryptSecret(settings.geminiApiKeyEnc);
    settings.geminiApiKeysEnc.push({
      id: `key-${Date.now()}`,
      enc: settings.geminiApiKeyEnc,
      hint: plain ? plain.slice(-4) : "????",
    });
    settings.geminiApiKeyEnc = "";
    saveSettings(settings);
  }
  return settings.geminiApiKeysEnc;
}
const maskedKeys = (settings) =>
  ensureGeminiKeys(settings).map((k, i) => ({ id: k.id, n: i + 1, hint: k.hint || "????" }));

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

// Max steps: default 100 (raised from 25 on 2026-12-25 after the user
// hit the old limit mid-task). One-time migration: a saved value of
// exactly the old default (25) with no version flag becomes 100; after
// that, whatever the user sets (incl. 25 again, or 0 = unlimited)
// persists untouched.
function resolveAgentMaxSteps(settings) {
  if (settings.agentMaxStepsVersion !== 2) {
    if (settings.agentMaxSteps === undefined || settings.agentMaxSteps === 25) {
      settings.agentMaxSteps = DEFAULT_AGENT_MAX_STEPS;
    }
    settings.agentMaxStepsVersion = 2;
    settings.agentMaxSteps = normalizeMaxSteps(settings.agentMaxSteps);
    saveSettings(settings);
  }
  return normalizeMaxSteps(settings.agentMaxSteps);
}

// List Chrome profiles, minus any the user removed from this portal.
// "Remove" only hides a profile here — it never deletes the Chrome
// profile itself.
ipcMain.handle("get-state", async () => {
  const settings = loadSettings();
  const hidden = new Set(settings.hiddenProfiles || []);
  const userDataDir = chromeUserDataDir();
  const info = await openInfo(userDataDir);
  const all = listChromeProfiles(userDataDir).map((p) => {
    const automationOpen = info.automationDirs.has(p.dir);
    const mainOpen = info.mainDirs.has(p.dir);
    const plan = planClose({
      profileDir: p.dir,
      automationOpen,
      mainOpenDirs: [...info.mainDirs],
      mainBrowserPids: info.mainBrowserPids,
      mainLaunchedForDir: mainLaunchedFor(info.classified, p.dir),
      agentRunning:
        runningAgents.has(p.dir) || agentQueue.some((q) => q.profileDir === p.dir),
    });
    return {
    ...p,
    open: info.openDirs.has(p.dir),
    openKind: automationOpen && mainOpen ? "both"
      : automationOpen ? "automation"
      : mainOpen ? "main" : null,
    // Close is enabled for every detected-open profile (except while
    // its agent runs). The hint explains the method, not a refusal:
    // shared main Chrome closes only this profile's window by handle.
    closeable: info.openDirs.has(p.dir) && plan.code !== "agent-running",
    closeHint:
      plan.code === "agent-running"
        ? plan.reason
        : plan.action === "cdp-close"
          ? "Close this profile's automation Chrome window (other profiles untouched)"
          : plan.action === "graceful-main-close"
            ? "Close this profile (only profile open in your normal Chrome)"
            : plan.action === "window-close"
              ? "Close only this profile's window in your normal Chrome (other open profiles stay open)"
              : "Close this profile's Chrome window (other profiles untouched)",
    fields: normalizeProfileFields(settings.profileFields?.[p.dir]),
    instructionSource: resolveInstruction(
      settings.globalInstruction,
      settings.profileFields?.[p.dir]?.instruction
    ).source,
    };
  });
  return {
    userDataDir,
    chromeExe: chromeExecutable(),
    profiles: all.filter((p) => !hidden.has(p.dir)),
    removedProfiles: all.filter((p) => hidden.has(p.dir)),
    globalInstruction: settings.globalInstruction || "",
    geminiModel: settings.geminiModel || DEFAULT_GEMINI_MODEL,
    geminiModelGroups: GEMINI_MODEL_GROUPS,
    hasGeminiKey: ensureGeminiKeys(settings).length > 0,
    geminiKeys: maskedKeys(settings),
    agentMaxSteps: resolveAgentMaxSteps(settings),
    runHistory: (settings.runHistory || []).slice(0, 20),
    workflows: (settings.workflows || []).map((w) => ({
      id: w.id, name: w.name, actions: w.actions?.length || 0,
      variables: workflowVariables(w.actions), replays: w.replays || 0,
    })),
    cacheStats: cacheStats(settings.locatorCache),
    agentRunningDir,
    batchRunning: batchState.running,
    agentRunningDirs: [...runningAgents.keys()],
    agentQueuedDirs: agentQueue.map((q) => q.profileDir),
  };
});

// Open just that Chrome profile. Nothing else — no VPN, no Facebook.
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
  if (batchState.running) {
    const message = `Batch ${batchState.running} in progress; ignoring this Open click for ${profileDir} until it finishes.`;
    sendToRenderer("agent-log", { profileDir, line: `⏳ ${message}`, at: Date.now() });
    return { ok: false, code: "batch-in-progress", error: message };
  }
  return launchProfile(profileDir);
});

// Close ONLY this profile, verified. Automation instance: CDP
// Browser.close, fallback terminates only exact launcher-matched PIDs.
// Main Chrome: sole profile -> graceful process close; shared with
// other profiles -> WM_CLOSE only this profile's identified window(s),
// never the shared process. Disabled only while an agent run is
// active/queued on the profile.
// One close at a time globally: a second Close click (any profile) is
// ignored with a log line instead of starting a competing window
// enumeration. The coordinator is always released in finally, and
// closeProfile itself has a hard overall deadline, so no row can
// stick on "Closing…" forever.
const closeCoordinator = createCloseCoordinator();
ipcMain.handle("close-profile", async (_e, { profileDir }) => {
  const log = (line) =>
    sendToRenderer("agent-log", { profileDir, line, at: Date.now() });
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
      agentRunning:
        runningAgents.has(profileDir) ||
        agentQueue.some((q) => q.profileDir === profileDir),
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
});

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
    sendToRenderer("agent-log", { profileDir: null, line, at: Date.now() });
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
        // Real detection only (main + automation), never the session
        // grace — otherwise verification would pass on our own click.
        detectOpenDirs: async () => {
          detectCache.at = 0;
          const info = await openInfo(chromeUserDataDir());
          return [...new Set([...info.mainDirs, ...info.automationDirs])];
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
    sendToRenderer("agent-log", { profileDir: null, line, at: Date.now() });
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
      agentRunningDirs: [
        ...runningAgents.keys(),
        ...agentQueue.map((q) => q.profileDir),
      ],
      deps: {
        getProcesses: () => chromeProcessesAsync(),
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

// ---- AI task agent (Stagehand + Gemini) ----
// Per-profile queue/lock: one task per profile at a time, up to 2
// profiles in parallel, rest queue. Controls mutated by stop/resume IPC.
let agentRunningDir = null; // legacy single value for renderer compat
const runningAgents = new Map(); // profileDir -> control
const agentQueue = []; // [{profileDir, start}]
function pumpQueue() {
  for (let i = 0; i < agentQueue.length; i++) {
    const q = agentQueue[i];
    if (admission([...runningAgents.keys()], q.profileDir) === "run") {
      agentQueue.splice(i, 1); i -= 1;
      q.start();
    }
  }
  agentRunningDir = [...runningAgents.keys()][0] || null;
}

function sendToRenderer(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

ipcMain.handle("save-global-instruction", (_e, { instruction }) => {
  const settings = loadSettings();
  settings.globalInstruction = String(instruction || "");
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

// Gemini key is encrypted with safeStorage before hitting disk and is
// never sent back to the renderer (only hasGeminiKey boolean).
ipcMain.handle("save-gemini-settings", (_e, { apiKey, model, maxSteps }) => {
  const settings = loadSettings();
  ensureGeminiKeys(settings);
  if (apiKey) addGeminiKey(settings, apiKey);
  if (model) settings.geminiModel = String(model).trim();
  // NB: maxSteps 0 is a real value (unlimited) — must not be skipped
  // by a truthiness check.
  if (maxSteps !== undefined && maxSteps !== null && maxSteps !== "") {
    settings.agentMaxSteps = normalizeMaxSteps(maxSteps);
    settings.agentMaxStepsVersion = 2;
  }
  saveSettings(settings);
  return {
    ok: true,
    hasGeminiKey: settings.geminiApiKeysEnc.length > 0,
    geminiKeys: maskedKeys(settings),
    agentMaxSteps: resolveAgentMaxSteps(settings),
  };
});

function addGeminiKey(settings, apiKey) {
  const plain = String(apiKey || "").trim();
  if (!plain) return false;
  const dup = settings.geminiApiKeysEnc.some((k) => decryptSecret(k.enc) === plain);
  if (dup) return false;
  settings.geminiApiKeysEnc.push({
    id: `key-${Date.now()}-${settings.geminiApiKeysEnc.length}`,
    enc: encryptSecret(plain),
    hint: plain.slice(-4),
  });
  return true;
}

ipcMain.handle("add-gemini-key", (_e, { apiKey }) => {
  const settings = loadSettings();
  ensureGeminiKeys(settings);
  const added = addGeminiKey(settings, apiKey);
  saveSettings(settings);
  return { ok: true, added, geminiKeys: maskedKeys(settings) };
});

ipcMain.handle("remove-gemini-key", (_e, { id }) => {
  const settings = loadSettings();
  ensureGeminiKeys(settings);
  settings.geminiApiKeysEnc = settings.geminiApiKeysEnc.filter((k) => k.id !== id);
  saveSettings(settings);
  return { ok: true, geminiKeys: maskedKeys(settings) };
});

async function executeRun(profileDir, { workflow = null, variables = {} } = {}) {
  const settings = loadSettings();
  const fields = normalizeProfileFields(settings.profileFields?.[profileDir]);
  const { instruction, source } = workflow
    ? { instruction: workflow.instruction, source: "workflow" }
    : resolveInstruction(settings.globalInstruction, fields.instruction);
  if (!instruction) return { ok: false, error: "No instruction set. Write a global instruction or a per-profile instruction first." };
  const apiKeys = ensureGeminiKeys(settings).map((k) => decryptSecret(k.enc)).filter(Boolean);
  if (!apiKeys.length && !workflow) {
    return { ok: false, error: "Gemini API key not saved yet. Add it in AI Agent settings." };
  }
  const userDataDir = chromeUserDataDir();
  const profile = listChromeProfiles(userDataDir).find((p) => p.dir === profileDir);
  if (!profile) return { ok: false, error: "Profile not found." };

  const control = { stopped: false, resume: false };
  runningAgents.set(profileDir, control);
  agentRunningDir = profileDir;
  sessionOpened.set(profileDir, Date.now());
  const log = (line) => sendToRenderer("agent-log", { profileDir, line, at: Date.now() });
  log(workflow ? `Workflow replay: ${workflow.name}` : `Instruction source: ${source === "profile" ? "per-profile" : "global"}`);
  log(`Task: ${instruction}`);
  try {
    const result = await runAgent({
      profile, fields, instruction,
      realUserDataDir: userDataDir,
      launcherBaseDir: app.getPath("userData"),
      chromeExe: chromeExecutable(),
      apiKeys,
      model: settings.geminiModel || DEFAULT_GEMINI_MODEL,
      maxSteps: resolveAgentMaxSteps(settings),
      control, log,
      onState: (state) => sendToRenderer("agent-state", { profileDir, state }),
      locatorCache: settings.locatorCache || {},
      onCacheUpdate: (cache) => {
        const s3 = loadSettings(); s3.locatorCache = cache; saveSettings(s3);
      },
      workflow, variables,
    });
    const s2 = loadSettings();
    if (result.workflow?.actions?.length) {
      const list = (s2.workflows || []).filter((w) => w.id !== result.workflow.id);
      s2.workflows = [result.workflow, ...list].slice(0, 50);
    }
    if (workflow) {
      s2.workflows = (s2.workflows || []).map((w) =>
        w.id === workflow.id ? { ...w, replays: (w.replays || 0) + 1 } : w);
    }
    s2.runHistory = [{
      at: new Date().toISOString(), profileDir, profileName: profile.name,
      source, instruction, status: result.status,
      summary: result.summary || "", output: result.output || "",
      steps: result.steps, usage: result.usage || null,
      verifications: result.verifications || [], state: result.state || null,
    }, ...(s2.runHistory || [])].slice(0, 50);
    saveSettings(s2);
    sendToRenderer("agent-done", { profileDir, ...result });
    return { ok: true, ...result };
  } catch (err) {
    log(`Agent error: ${err.message}`);
    sendToRenderer("agent-done", { profileDir, status: "error", summary: err.message, output: "" });
    return { ok: false, error: err.message };
  } finally {
    runningAgents.delete(profileDir);
    detectCache.at = 0;
    pumpQueue();
  }
}

function enqueueRun(profileDir, opts = {}) {
  return new Promise((resolve) => {
    const start = () => executeRun(profileDir, opts).then(resolve);
    const verdict = admission([...runningAgents.keys()], profileDir);
    if (verdict === "run") start();
    else {
      agentQueue.push({ profileDir, start });
      sendToRenderer("agent-log", { profileDir, line: `⏳ Queued (${verdict === "queue-same-profile" ? "same profile busy" : "parallel limit"}) — will start automatically.`, at: Date.now() });
    }
  });
}

ipcMain.handle("run-agent", (_e, { profileDir }) => enqueueRun(profileDir));

ipcMain.handle("replay-workflow", (_e, { workflowId, profileDir, variables }) => {
  const settings = loadSettings();
  const workflow = (settings.workflows || []).find((w) => w.id === workflowId);
  if (!workflow) return { ok: false, error: "Workflow not found." };
  return enqueueRun(profileDir, { workflow, variables: variables || {} });
});
ipcMain.handle("delete-workflow", (_e, { workflowId }) => {
  const settings = loadSettings();
  settings.workflows = (settings.workflows || []).filter((w) => w.id !== workflowId);
  saveSettings(settings);
  return { ok: true };
});
ipcMain.handle("clear-locator-cache", () => {
  const settings = loadSettings();
  settings.locatorCache = {};
  saveSettings(settings);
  return { ok: true, cacheStats: cacheStats({}) };
});

ipcMain.handle("stop-agent", (_e, { profileDir } = {}) => {
  if (profileDir && runningAgents.has(profileDir)) runningAgents.get(profileDir).stopped = true;
  else for (const c of runningAgents.values()) c.stopped = true;
  return { ok: true };
});
ipcMain.handle("resume-agent", (_e, { profileDir } = {}) => {
  if (profileDir && runningAgents.has(profileDir)) runningAgents.get(profileDir).resume = true;
  else for (const c of runningAgents.values()) c.resume = true;
  return { ok: true };
});


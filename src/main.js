import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  chromeUserDataDir,
  chromeExecutable,
  listChromeProfiles,
  detectOpenProfiles,
} from "./profiles.js";
import { reconcileOpened } from "./openState.js";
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;

// Profiles opened from this portal in this session: dir -> timestamp.
// Trusted for a short grace period until OS detection catches up; after
// that, detection decides, so closing a profile re-enables its button.
const sessionOpened = new Map();

// Detection shells out to the OS; cache briefly so renderer polling
// stays cheap.
let detectCache = { at: 0, value: { detected: [], chromeRunning: false } };
function openProfileDirs(userDataDir) {
  const now = Date.now();
  if (now - detectCache.at > 3000) {
    detectCache = { at: now, value: detectOpenProfiles(userDataDir) };
  }
  return reconcileOpened({ ...detectCache.value, sessionOpened, now });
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
ipcMain.handle("get-state", () => {
  const settings = loadSettings();
  const hidden = new Set(settings.hiddenProfiles || []);
  const userDataDir = chromeUserDataDir();
  const openDirs = openProfileDirs(userDataDir);
  const all = listChromeProfiles(userDataDir).map((p) => ({
    ...p,
    open: openDirs.has(p.dir),
    fields: normalizeProfileFields(settings.profileFields?.[p.dir]),
    instructionSource: resolveInstruction(
      settings.globalInstruction,
      settings.profileFields?.[p.dir]?.instruction
    ).source,
  }));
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
    agentRunningDir,
  };
});

// Open just that Chrome profile. Nothing else — no VPN, no Facebook.
ipcMain.handle("open-profile", (_e, { profileDir }) => {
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
// One agent run at a time. Control object is mutated by stop/resume IPC.
let agentRunningDir = null;
let agentControl = null;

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

ipcMain.handle("run-agent", async (_e, { profileDir }) => {
  if (agentRunningDir) {
    return { ok: false, error: `Agent already running on ${agentRunningDir}. Stop it first.` };
  }
  const settings = loadSettings();
  const fields = normalizeProfileFields(settings.profileFields?.[profileDir]);
  const { instruction, source } = resolveInstruction(
    settings.globalInstruction, fields.instruction
  );
  if (!instruction) {
    return { ok: false, error: "No instruction set. Write a global instruction or a per-profile instruction first." };
  }
  const apiKeys = ensureGeminiKeys(settings)
    .map((k) => decryptSecret(k.enc)).filter(Boolean);
  if (!apiKeys.length) {
    return { ok: false, error: "Gemini API key not saved yet. Add it in AI Agent settings." };
  }
  const userDataDir = chromeUserDataDir();
  const profile = listChromeProfiles(userDataDir).find((p) => p.dir === profileDir);
  if (!profile) return { ok: false, error: "Profile not found." };

  agentRunningDir = profileDir;
  agentControl = { stopped: false, resume: false };
  sessionOpened.set(profileDir, Date.now());
  const log = (line) =>
    sendToRenderer("agent-log", { profileDir, line, at: Date.now() });
  log(`Instruction source: ${source === "profile" ? "per-profile" : "global"}`);
  log(`Task: ${instruction}`);

  try {
    const result = await runAgent({
      profile,
      fields,
      instruction,
      realUserDataDir: userDataDir,
      launcherBaseDir: app.getPath("userData"),
      chromeExe: chromeExecutable(),
      apiKeys,
      model: settings.geminiModel || DEFAULT_GEMINI_MODEL,
      maxSteps: resolveAgentMaxSteps(settings),
      control: agentControl,
      log,
      onState: (state) =>
        sendToRenderer("agent-state", { profileDir, state }),
    });
    const s2 = loadSettings();
    s2.runHistory = [
      {
        at: new Date().toISOString(),
        profileDir,
        profileName: profile.name,
        source,
        instruction,
        status: result.status,
        summary: result.summary || "",
        output: result.output || "",
        steps: result.steps,
      },
      ...(s2.runHistory || []),
    ].slice(0, 50);
    saveSettings(s2);
    sendToRenderer("agent-done", { profileDir, ...result });
    return { ok: true, ...result };
  } catch (err) {
    log(`Agent error: ${err.message}`);
    sendToRenderer("agent-done", {
      profileDir, status: "error", summary: err.message, output: "",
    });
    return { ok: false, error: err.message };
  } finally {
    agentRunningDir = null;
    agentControl = null;
    detectCache.at = 0;
  }
});

ipcMain.handle("stop-agent", () => {
  if (agentControl) agentControl.stopped = true;
  return { ok: true };
});

ipcMain.handle("resume-agent", () => {
  if (agentControl) agentControl.resume = true;
  return { ok: true };
});


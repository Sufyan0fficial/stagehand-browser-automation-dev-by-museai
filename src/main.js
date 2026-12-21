import { app, BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  chromeUserDataDir,
  chromeExecutable,
  listChromeProfiles,
} from "./profiles.js";
import { loadSettings, saveSettings } from "./store.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 760,
    height: 720,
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
ipcMain.handle("get-state", () => {
  const settings = loadSettings();
  const hidden = new Set(settings.hiddenProfiles || []);
  const userDataDir = chromeUserDataDir();
  const all = listChromeProfiles(userDataDir);
  return {
    userDataDir,
    chromeExe: chromeExecutable(),
    profiles: all.filter((p) => !hidden.has(p.dir)),
    removedProfiles: all.filter((p) => hidden.has(p.dir)),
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

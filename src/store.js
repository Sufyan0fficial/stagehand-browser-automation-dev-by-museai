// App settings storage. The PIA password is encrypted with Electron
// safeStorage (OS keychain / DPAPI) before hitting disk; it never
// leaves this machine except into PIA's own extension login form.
// Legacy AI-agent settings (Gemini keys, instructions, workflows,
// locator cache, run history) are stripped on load and the cleaned
// settings are saved back, so removed features leave no secrets or
// data behind in settings.json.
import fs from "node:fs";
import path from "node:path";
import { app, safeStorage } from "electron";
import { SETTINGS_DEFAULTS as DEFAULTS, sanitizeSettings } from "./settingsLogic.js";

export { sanitizeSettings };

const file = () => path.join(app.getPath("userData"), "settings.json");

export function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), "utf8"));
    const clean = sanitizeSettings(raw);
    if (JSON.stringify(clean) !== JSON.stringify({ ...DEFAULTS, ...raw })) {
      try { saveSettings(clean); } catch {}
    }
    return clean;
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(sanitizeSettings(settings), null, 2));
}

export function encryptSecret(plain) {
  if (!plain) return "";
  if (safeStorage.isEncryptionAvailable()) {
    return "enc:" + safeStorage.encryptString(plain).toString("base64");
  }
  // Fallback (rare): base64 only — still local, but not encrypted.
  return "b64:" + Buffer.from(plain).toString("base64");
}

export function decryptSecret(stored) {
  if (!stored) return "";
  try {
    if (stored.startsWith("enc:")) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64"));
    }
    if (stored.startsWith("b64:")) {
      return Buffer.from(stored.slice(4), "base64").toString();
    }
  } catch {
    return "";
  }
  return "";
}

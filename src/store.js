// App settings storage. Secrets (PIA password, optional LLM API key) are
// encrypted with Electron safeStorage (OS keychain / DPAPI) before hitting
// disk; they never leave this machine.
import fs from "node:fs";
import path from "node:path";
import { app, safeStorage } from "electron";

const file = () => path.join(app.getPath("userData"), "settings.json");

const DEFAULTS = {
  piaUsername: "",
  piaPasswordEnc: "",
  locations: {}, // profileDir -> location string
  pageUrls: {}, // profileDir -> Facebook Page URL
  research: {}, // profileDir -> latest regional research + approvals
  statuses: {}, // profileDir -> { ip, city, country, at }
  llmModel: "openai/gpt-5.4-mini",
  llmApiKeyEnc: "",
  // AI task agent (Stagehand + Gemini)
  globalInstruction: "",
  profileFields: {}, // profileDir -> { location, primaryLocation, note, instruction }
  geminiModel: "gemini-3.5-flash-lite", // free-tier friendly default (500/day)
  geminiApiKeyEnc: "", // legacy single key, migrated into geminiApiKeysEnc
  geminiApiKeysEnc: [], // [{ id, enc, hint }] hint = last 4 chars only
  agentMaxSteps: 100, // safety brake vs infinite loop / quota burn; 0 = unlimited
  agentMaxStepsVersion: 0, // main migrates old default 25 -> 100 once, then sets 2
  runHistory: [], // [{ at, profileDir, profileName, source, status, summary, output, usage }]
  locatorCache: {}, // GLOBAL across profiles: origin|role|name -> selector+stats
  workflows: [], // recorded plans, replayable zero-AI on any profile
};

export function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(file(), "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveSettings(settings) {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), JSON.stringify(settings, null, 2));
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

import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { sanitizeSettings, maskedPiaCredentials } from "../src/settingsLogic.js";
import { normalizeProfileFields } from "../src/profileFields.js";

const root = path.join(import.meta.dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("AI agent / Facebook / browser-control modules are gone", () => {
  for (const f of [
    "src/agent.js", "src/agentLogic.js", "src/automation.js",
    "src/facebook.js", "src/hybridLogic.js", "src/playwrightExecutor.js",
    "src/research.js",
  ]) assert.equal(fs.existsSync(path.join(root, f)), false, f);
  const pkg = JSON.parse(read("package.json"));
  assert.deepEqual(Object.keys(pkg.dependencies), ["adm-zip"]);
});

test("no Run Agent UI or agent IPC remains", () => {
  const ui = read("src/renderer/index.html") + read("src/renderer/renderer.js");
  const ipc = read("src/main.js") + read("src/preload.cjs");
  for (const banned of ["Run Agent", "global-instruction", "gemini", "Gemini", "workflow", "locator"]) {
    assert.equal(ui.includes(banned), false, `UI still contains ${banned}`);
  }
  for (const banned of ["run-agent", "save-gemini", "replay-workflow", "save-global-instruction", "clear-locator-cache"]) {
    assert.equal(ipc.includes(banned), false, `IPC still contains ${banned}`);
  }
});

test("legacy agent settings are stripped, portal/PIA settings kept", () => {
  const clean = sanitizeSettings({
    hiddenProfiles: ["Profile 9"],
    piaUsername: "user", piaPasswordEnc: "enc:x",
    vpnLocations: { "Profile 2": "US Atlanta" },
    globalInstruction: "x", geminiApiKeysEnc: [{ enc: "secret" }],
    workflows: [{}], locatorCache: {}, runHistory: [{}],
    profileFields: { "Profile 2": { location: "Atlanta", instruction: "do x" } },
  });
  assert.equal(clean.globalInstruction, undefined);
  assert.equal(clean.geminiApiKeysEnc, undefined);
  assert.equal(clean.workflows, undefined);
  assert.deepEqual(clean.hiddenProfiles, ["Profile 9"]);
  assert.equal(clean.vpnLocations["Profile 2"], "US Atlanta");
  assert.deepEqual(clean.profileFields["Profile 2"], { location: "Atlanta" });
});

test("profile fields have no instruction; credentials mask for renderer", () => {
  assert.deepEqual(normalizeProfileFields({ location: " A ", instruction: "x" }),
    { location: "A", primaryLocation: false, note: "" });
  const masked = maskedPiaCredentials(
    { piaUsername: "u", piaPasswordEnc: "enc:x" }, () => "hunter2");
  assert.deepEqual(masked, { username: "u", hasPassword: true, passwordHint: "••••r2" });
  assert.equal(JSON.stringify(masked).includes("hunter2"), false);
});

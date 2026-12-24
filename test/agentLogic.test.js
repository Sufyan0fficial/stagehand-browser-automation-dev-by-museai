import { test } from "node:test";
import assert from "node:assert";
import {
  resolveInstruction,
  normalizeProfileFields,
  applyProfileFields,
  needsApproval,
  parsePlannerResponse,
  buildPlannerPrompt,
  detectProfileChromeState,
  GEMINI_MODEL_GROUPS,
  KNOWN_GEMINI_MODELS,
  DEFAULT_GEMINI_MODEL,
} from "../src/agentLogic.js";

test("resolveInstruction: per-profile wins over global", () => {
  assert.deepEqual(resolveInstruction("global task", "profile task"),
    { instruction: "profile task", source: "profile" });
  assert.deepEqual(resolveInstruction("global task", "  "),
    { instruction: "global task", source: "global" });
  assert.deepEqual(resolveInstruction("", ""),
    { instruction: "", source: "none" });
  assert.deepEqual(resolveInstruction(null, undefined),
    { instruction: "", source: "none" });
});

test("normalizeProfileFields: defaults + trimming + boolean", () => {
  assert.deepEqual(normalizeProfileFields(),
    { location: "", primaryLocation: false, note: "", instruction: "" });
  assert.deepEqual(
    normalizeProfileFields({ location: " Lahore ", primaryLocation: true, note: " main ", instruction: " do x " }),
    { location: "Lahore", primaryLocation: true, note: "main", instruction: "do x" });
  assert.equal(normalizeProfileFields({ primaryLocation: "yes" }).primaryLocation, false);
});

test("applyProfileFields: merges patch, keeps other profiles, immutable", () => {
  const before = { "Profile 1": { location: "Karachi", primaryLocation: false, note: "", instruction: "" } };
  const after = applyProfileFields(before, "Profile 1", { primaryLocation: true, note: "shop" });
  assert.equal(after["Profile 1"].location, "Karachi");
  assert.equal(after["Profile 1"].primaryLocation, true);
  assert.equal(after["Profile 1"].note, "shop");
  assert.equal(before["Profile 1"].primaryLocation, false);
  const after2 = applyProfileFields(after, "Default", { location: "Lahore" });
  assert.equal(after2["Profile 1"].location, "Karachi");
  assert.equal(after2["Default"].location, "Lahore");
});

test("needsApproval: destructive/final actions only", () => {
  assert.equal(needsApproval("click the Submit button"), true);
  assert.equal(needsApproval("click Pay now"), true);
  assert.equal(needsApproval("delete the account"), true);
  assert.equal(needsApproval("click the Settings link"), false);
  assert.equal(needsApproval("type hello into the search box"), false);
});

test("parsePlannerResponse: valid, fenced, invalid", () => {
  assert.equal(parsePlannerResponse('{"action":"goto","url":"https://x.com"}').action, "goto");
  assert.equal(parsePlannerResponse('```json\n{"action":"done","output":"42"}\n```').output, "42");
  assert.equal(parsePlannerResponse('{"action":"explode"}'), null);
  assert.equal(parsePlannerResponse("not json"), null);
  assert.equal(parsePlannerResponse(""), null);
});

test("buildPlannerPrompt: includes task, context, page, history", () => {
  const p = buildPlannerPrompt({
    instruction: "open settings",
    profile: { dir: "Default", name: "Me" },
    fields: { location: "Lahore", note: "main shop" },
    history: ["Opened https://example.com"],
    page: { url: "https://example.com", title: "Ex", text: "hello" },
  });
  assert.match(p, /open settings/);
  assert.match(p, /Lahore/);
  assert.match(p, /main shop/);
  assert.match(p, /example\.com/);
  assert.match(p, /need_user/);
});

test("detectProfileChromeState: main vs launcher vs child processes", () => {
  const opts = {
    realUserDataDir: "C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data",
    launcherDir: "C:\\Users\\x\\AppData\\Roaming\\app\\launchers\\Default",
    profileDir: "Default",
  };
  const main = ['"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data" --profile-directory=Default'];
  assert.deepEqual(detectProfileChromeState(main, opts), { mainOpen: true, launcherOpen: false });
  const other = ['chrome.exe --user-data-dir="C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data" --profile-directory="Profile 3"'];
  assert.deepEqual(detectProfileChromeState(other, opts), { mainOpen: false, launcherOpen: false });
  const launcher = ['chrome.exe --remote-debugging-port=9222 --user-data-dir="C:\\Users\\x\\AppData\\Roaming\\app\\launchers\\Default" --profile-directory=Default about:blank'];
  assert.deepEqual(detectProfileChromeState(launcher, opts), { mainOpen: false, launcherOpen: true });
  const child = ['chrome.exe --type=renderer --user-data-dir="C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data" --profile-directory=Default'];
  assert.deepEqual(detectProfileChromeState(child, opts), { mainOpen: false, launcherOpen: false });
  assert.deepEqual(detectProfileChromeState([], opts), { mainOpen: false, launcherOpen: false });
});

test("Gemini model groups: 500/day flash-lite first, default 3.5-flash-lite", () => {
  // Per user's AI Studio rate-limit table (2026-12-25): 3.5/3.1 Flash
  // Lite = 500 RPD, 2.5 Flash Lite = only 20 RPD, 2.0/3.1 Pro = 0 RPD.
  assert.match(GEMINI_MODEL_GROUPS[0].label, /Free tier friendly/);
  assert.match(GEMINI_MODEL_GROUPS[0].label, /500/);
  assert.equal(DEFAULT_GEMINI_MODEL, "gemini-3.5-flash-lite");
  assert.equal(GEMINI_MODEL_GROUPS[0].models[0].id, "gemini-3.5-flash-lite");
  assert.ok(GEMINI_MODEL_GROUPS[0].models.some((m) => m.id === "gemini-3.1-flash-lite"));
  assert.ok(!GEMINI_MODEL_GROUPS[0].models.some((m) => m.id === "gemini-2.5-flash-lite"));
  const low = GEMINI_MODEL_GROUPS.find((g) => /20/.test(g.label));
  assert.ok(low.models.some((m) => m.id === "gemini-2.5-flash-lite"));
  const paid = GEMINI_MODEL_GROUPS[GEMINI_MODEL_GROUPS.length - 1];
  assert.match(paid.label, /no free quota/i);
  for (const id of ["gemini-2.0-flash", "gemini-2.0-flash-lite", "gemini-3.1-pro-preview"]) {
    assert.ok(paid.models.some((m) => m.id === id), id);
  }
  assert.ok(KNOWN_GEMINI_MODELS.includes(DEFAULT_GEMINI_MODEL));
  assert.ok(KNOWN_GEMINI_MODELS.includes("gemini-2.5-pro"));
  assert.equal(new Set(KNOWN_GEMINI_MODELS).size, KNOWN_GEMINI_MODELS.length);
});

import {
  GEMINI_FALLBACK_CHAIN,
  buildFallbackChain,
  isQuotaError,
  createQuotaFallback,
} from "../src/agentLogic.js";

test("fallback chain: highest free quota first, usable text models only", () => {
  assert.deepEqual(GEMINI_FALLBACK_CHAIN.map((m) => m.id), [
    "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash",
    "gemini-3.6-flash", "gemini-3-flash-preview", "gemini-2.5-flash-lite",
  ]);
  assert.equal(GEMINI_FALLBACK_CHAIN[0].rpd, 500);
  assert.equal(GEMINI_FALLBACK_CHAIN[1].rpd, 500);
  assert.ok(GEMINI_FALLBACK_CHAIN.slice(2).every((m) => m.rpd === 20));
});

test("buildFallbackChain: start at selected, fall downward, custom first", () => {
  assert.equal(buildFallbackChain("gemini-3.5-flash-lite")[0], "gemini-3.5-flash-lite");
  assert.equal(buildFallbackChain("gemini-3.5-flash-lite").length, 6);
  assert.deepEqual(buildFallbackChain("gemini-3.6-flash"),
    ["gemini-3.6-flash", "gemini-3-flash-preview", "gemini-2.5-flash-lite"]);
  assert.deepEqual(buildFallbackChain("gemini-2.5-flash-lite"), ["gemini-2.5-flash-lite"]);
  const custom = buildFallbackChain("my-custom-model");
  assert.equal(custom[0], "my-custom-model");
  assert.equal(custom[1], "gemini-3.5-flash-lite");
  assert.equal(buildFallbackChain("")[0], "gemini-3.5-flash-lite");
});

test("isQuotaError: 429 / RESOURCE_EXHAUSTED / quota only", () => {
  assert.equal(isQuotaError(Object.assign(new Error("x"), { status: 429 })), true);
  assert.equal(isQuotaError(new Error("Gemini API error 429: RESOURCE_EXHAUSTED")), true);
  assert.equal(isQuotaError(new Error("Quota exceeded for metric")), true);
  assert.equal(isQuotaError(new Error("rate limit reached")), true);
  assert.equal(isQuotaError(new Error("Gemini API error 400: bad request")), false);
  assert.equal(isQuotaError(new Error("network timeout")), false);
  assert.equal(isQuotaError(null), false);
});

test("createQuotaFallback: models then next key, chain restarts, then null", () => {
  const f = createQuotaFallback({ selectedModel: "gemini-3.1-flash-lite", keyCount: 2 });
  assert.deepEqual(f.current(), { keyIndex: 0, model: "gemini-3.1-flash-lite" });
  const seen = [];
  let step;
  while ((step = f.advance())) seen.push(`${step.type}:${step.keyIndex}:${step.model}`);
  assert.deepEqual(seen, [
    "model:0:gemini-3.8-flash",
    "model:0:gemini-3.6-flash",
    "model:0:gemini-3-flash-preview",
    "model:0:gemini-2.5-flash-lite",
    "key:1:gemini-3.1-flash-lite",
    "model:1:gemini-3.8-flash",
    "model:1:gemini-3.6-flash",
    "model:1:gemini-3-flash-preview",
    "model:1:gemini-2.5-flash-lite",
  ]);
  assert.equal(f.advance(), null);
  // Single key: exhausts after chain.
  const one = createQuotaFallback({ selectedModel: "gemini-2.5-flash-lite", keyCount: 1 });
  assert.equal(one.advance(), null);
});

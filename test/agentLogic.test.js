import { test } from "node:test";
import assert from "node:assert";
import {
  resolveInstruction,
  normalizeProfileFields,
  applyProfileFields,
  needsApproval,
  parsePlannerResponse,
  buildPlannerPrompt,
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

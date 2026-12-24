import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAction, parsePlan, locatorKey, cachePut, cacheRecord,
  cacheStats, makeWorkflow, substituteVariables, workflowVariables,
  admission, createUsageTracker,
} from "../src/hybridLogic.js";

test("action schema normalizes goto/fill aliases, rejects unknown", () => {
  assert.equal(normalizeAction({ type: "goto", url: "https://x.com" }).type, "navigate");
  assert.equal(normalizeAction({ action: "fill", name: "Email", text: "a@b.c" }).value, "a@b.c");
  assert.equal(normalizeAction({ type: "explode" }), null);
});

test("parsePlan accepts actions object, filters invalid", () => {
  const plan = parsePlan('{"actions":[{"type":"navigate","url":"https://x.com"},{"type":"click","role":"button","name":"Login"},{"type":"bogus"},{"type":"done","summary":"ok"}]}');
  assert.equal(plan.length, 3);
  assert.equal(parsePlan("no json"), null);
});

test("global locator cache: trial -> confirmed, rollback on trial fail", () => {
  let cache = cachePut({}, { origin: "https://x.com", role: "button", name: "Login", selector: "#login" });
  const key = locatorKey("https://x.com", "button", "login");
  assert.equal(cache[key].status, "trial");
  cache = cacheRecord(cache, key, true);
  assert.equal(cache[key].status, "confirmed");
  assert.equal(cache[key].success, 1);
  // New selector replaces confirmed as trial; failure rolls back.
  cache = cachePut(cache, { origin: "https://x.com", role: "button", name: "Login", selector: "#new" });
  assert.equal(cache[key].status, "trial");
  cache = cacheRecord(cache, key, false);
  assert.equal(cache[key].selector, "#login");
  assert.equal(cacheStats(cache).total, 1);
});

test("workflow variables substitute and list", () => {
  const wf = makeWorkflow({ instruction: "list {{title}}", actions: [
    { type: "type", name: "Title", value: "{{title}}" },
    { type: "click", role: "button", name: "Publish" },
  ]});
  assert.deepEqual(workflowVariables(wf.actions), ["title"]);
  const out = substituteVariables(wf.actions, { title: "Bike" });
  assert.equal(out[0].value, "Bike");
  assert.equal(out[1].name, "Publish");
});

test("per-profile queue admission", () => {
  assert.equal(admission([], "Default"), "run");
  assert.equal(admission(["Default"], "Default"), "queue-same-profile");
  assert.equal(admission(["A", "B"], "C"), "queue-full");
  assert.equal(admission(["A"], "C"), "run");
});

test("usage tracker counts tiers and savings", () => {
  const u = createUsageTracker();
  u.aiCall(2, "gemini-3.5-flash-lite");
  u.aiCall(1, "gemini-3.5-flash-lite");
  u.tier0(); u.tier0(); u.tier0();
  assert.equal(u.usage.calls, 2);
  assert.equal(u.savedEstimate(), 6);
  assert.match(u.summary(), /API calls: 2/);
});

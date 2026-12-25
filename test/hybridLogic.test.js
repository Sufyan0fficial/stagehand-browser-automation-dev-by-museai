import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeAction, parsePlan, locatorKey, cachePut, cacheRecord,
  cacheStats, makeWorkflow, substituteVariables, workflowVariables,
  admission, createUsageTracker, sanitizePlan,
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

import {
  evaluateGate, gateOutcome, isRpcClosedError, isExtensionUrl,
  buildResumeHistory, buildPlanPrompt,
} from "../src/hybridLogic.js";

test("gate: VPN decision fail stops, pass proceeds (user log regression)", () => {
  const gate = normalizeAction({
    type: "decision",
    question: "Is the detected country different from Pakistan (VPN connected)?",
    expect: "yes",
    onFail: { action: "retry_from_step", step: 1, maxRetries: 2 },
    failMessage: "VPN not connected — not proceeding",
  });
  // Extract said Pakistan, decision answered No -> gate must FAIL.
  const fail = evaluateGate(gate, '{"answer":"No","output":"country is Pakistan"}');
  assert.equal(fail.passed, false);
  // Retry branch back to step 1 while retries remain...
  assert.deepEqual(gateOutcome(gate, false, 0), { action: "goto", stepIndex: 0, exhausted: false });
  assert.deepEqual(gateOutcome(gate, false, 1), { action: "goto", stepIndex: 0, exhausted: false });
  // ...then STOP (never continue to Facebook) once exhausted.
  assert.deepEqual(gateOutcome(gate, false, 2), { action: "stop", stepIndex: -1, exhausted: true });
  // VPN connected -> pass -> continue.
  const pass = evaluateGate(gate, '{"answer":"Yes"}');
  assert.equal(pass.passed, true);
  assert.equal(gateOutcome(gate, true, 0).action, "continue");
});

test("gate defaults: no onFail means stop; expect variants", () => {
  const stopGate = normalizeAction({ type: "decision", question: "Is country Pakistan?", expect: "no" });
  assert.equal(stopGate.onFailAction, "stop");
  assert.equal(evaluateGate(stopGate, '{"answer":"Yes"}').passed, false);
  assert.equal(gateOutcome(stopGate, false, 0).action, "stop");
  assert.equal(evaluateGate(stopGate, '{"answer":"No"}').passed, true);
  // Legacy decision without expect: only explicit yes proceeds.
  const legacy = normalizeAction({ type: "decision", question: "Proceed?" });
  assert.equal(evaluateGate(legacy, '{"answer":"Yes, stop and retry"}').passed, false);
  assert.equal(evaluateGate(legacy, '{"answer":"yes"}').passed, true);
  // String expect / negation.
  const city = normalizeAction({ type: "decision", question: "City?", expect: "not Lala Musa" });
  assert.equal(evaluateGate(city, '{"answer":"Lala Musa"}').passed, false);
  assert.equal(evaluateGate(city, '{"answer":"Austin"}').passed, true);
});

test("planner prompt demands gates for conditional instructions", () => {
  const prompt = buildPlanPrompt({
    instruction: "Connect VPN, verify not Pakistan, if still Pakistan do not open Facebook",
    profile: { name: "USA15" }, fields: {}, page: { url: "about:blank", title: "", text: "" },
  });
  assert.match(prompt, /CONDITIONAL GATES/);
  assert.match(prompt, /retry_from_step/);
  assert.match(prompt, /later actions do NOT run/);
});

test("rpc-closed detection + extension urls + resume history", () => {
  assert.equal(isRpcClosedError(new Error("RPC client is closed")), true);
  assert.equal(isRpcClosedError(new Error("Element not found")), false);
  assert.equal(isExtensionUrl("chrome-extension://abc/popup.html"), true);
  assert.equal(isExtensionUrl("https://facebook.com"), false);
  const history = buildResumeHistory(
    ["Plan step 1: navigate — chrome-extension://x/popup.html", "Plan step 9: navigate — https://www.facebook.com"],
    "Plan step 21: act — like a post", "RPC client is closed");
  assert.match(history[0], /COMPLETED \(do not repeat\)/);
  assert.match(history.at(-1), /Do NOT restart/);
  assert.match(history.at(-1), /Plan step 21/);
});

test("gate survives workflow record/replay normalization round-trip", () => {
  const recorded = normalizeAction({
    type: "decision", question: "VPN connected?", expect: "yes",
    onFail: { action: "retry_from_step", step: 1, maxRetries: 2 },
    failMessage: "VPN not connected",
  });
  const replayed = normalizeAction(recorded);
  assert.equal(replayed.onFailAction, "retry");
  assert.equal(replayed.onFailStep, 1);
  assert.equal(replayed.maxRetries, 2);
  assert.equal(replayed.expect, "yes");
  assert.equal(replayed.failMessage, "VPN not connected");
});

import {
  findPiaExtension, installedExtensions, isNavigationError, piaStateFromText,
  PIA_EXTENSION_ID,
} from "../src/pia.js";

test("VPN: hallucinated extension ID never navigated, becomes vpn_connect", () => {
  // Exact user log 2026-12-25: planner invented jplhfcld… ID.
  const plan = sanitizePlan([
    { type: "navigate", url: "chrome-extension://jplhfcldhkaabkjaednfcnifafhdinpb/popup.html" },
    { type: "act", instruction: "Click the connect button on the PIA VPN extension" },
    { type: "wait", ms: 1000 },
    { type: "navigate", url: "https://mylocation.org" },
  ], "Connect VPN, check location, do not proceed if Pakistan");
  assert.deepEqual(plan.map((a) => a.type), ["vpn_connect", "wait", "navigate"]);
  assert.ok(!JSON.stringify(plan).includes("jplhfcld"));
});

test("VPN: planner prompt demands vpn_connect, forbids invented IDs", () => {
  const prompt = buildPlanPrompt({ instruction: "Connect PIA VPN then open Facebook", profile: {}, fields: {}, page: {} });
  assert.match(prompt, /vpn_connect/);
  assert.match(prompt, /NEVER invent an extension ID/);
});

test("PIA detection from profile Preferences (id or name, enabled first)", () => {
  const prefs = { extensions: { settings: {
    jplhfcldhkaabkjaednfcnifafhdinpb: { state: 1, manifest: { name: "Something Else" } },
    abcdefghijklmnopabcdefghijklmnop: { state: 1, manifest: { name: "Private Internet Access", action: { default_popup: "html/popup.html" } } },
  }}};
  const found = findPiaExtension(prefs);
  assert.equal(found.id, "abcdefghijklmnopabcdefghijklmnop");
  assert.equal(found.popupPath, "html/popup.html");
  assert.equal(findPiaExtension({ extensions: { settings: {
    [PIA_EXTENSION_ID]: { state: 0, manifest: { name: "PIA" } },
  }}}).enabled, false);
  assert.equal(findPiaExtension({}), null);
  assert.equal(installedExtensions(prefs).length, 2);
});

test("navigation errors and PIA state classification", () => {
  assert.equal(isNavigationError("page.goto: net::ERR_BLOCKED_BY_CLIENT at chrome-extension://x/popup.html"), true);
  assert.equal(isNavigationError(""), false);
  assert.equal(piaStateFromText("Current Region US East VPN IP 185.1.2.3 Connected").connected, true);
  assert.equal(piaStateFromText("VPN IP - Not Connected").connected, false);
  assert.equal(piaStateFromText("Connecting…").connecting, true);
  assert.equal(piaStateFromText("Log in Password", true).loggedOut, true);
});

import { classifyPiaIssue, isVpnConnectFailure } from "../src/pia.js";
import { withTimeout } from "../src/agentLogic.js";

test("PIA popup issue classification + VPN failure tagging", () => {
  assert.match(classifyPiaIssue("Your subscription has expired. Renew now"), /subscription/);
  assert.match(classifyPiaIssue("Log in Password"), /login/);
  assert.match(classifyPiaIssue("Current Region US California IP 1.2.3.4 VPN IP -"), /^$/);
  assert.equal(isVpnConnectFailure(Object.assign(new Error("x"), { vpnFailure: true })), true);
  assert.equal(isVpnConnectFailure(new Error("x")), false);
});

test("withTimeout rejects stuck actions instead of hanging", async () => {
  await assert.rejects(
    withTimeout(() => new Promise(() => {}), 20, "Step 1 act"),
    /timed out after 0s|timed out/);
  assert.equal(await withTimeout(async () => 42, 1000), 42);
});

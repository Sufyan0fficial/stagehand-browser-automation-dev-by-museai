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

// ---- Verification gates / workflow state / honest status ----
import { verifyFor, evaluateVerification, createWorkflowState,
  resolveStateReferences, finalStatus, verificationReport } from "../src/hybridLogic.js";

test("default verification per action type", () => {
  assert.equal(verifyFor({ type: "navigate", url: "https://en.wikipedia.org/wiki/Playwright" }).urlIncludes, "en.wikipedia.org");
  assert.equal(verifyFor({ type: "type", value: "Playwright" }).valueEquals, "Playwright");
  assert.equal(verifyFor({ type: "scroll" }).kind, "scroll_changed");
  assert.equal(verifyFor({ type: "extract" }).kind, "non_empty");
});

test("verification evaluation: url/text/value/count/scroll/extract", () => {
  assert.ok(evaluateVerification({ urlIncludes: "wikipedia.org" }, { url: "https://en.wikipedia.org/wiki/Playwright" }).passed);
  assert.ok(!evaluateVerification({ urlIncludes: "wikipedia.org" }, { url: "https://example.com" }).passed);
  assert.ok(evaluateVerification({ valueEquals: "Playwright" }, { inputValue: "Playwright" }).passed);
  assert.ok(!evaluateVerification({ valueEquals: "Playwright" }, { inputValue: "" }).passed);
  assert.ok(evaluateVerification({ selector: ".results", minCount: 1 },
    { selectorExists: true, selectorVisible: true, count: 5 }).passed);
  assert.ok(evaluateVerification({ kind: "scroll_changed" }, { scrollY: 900, text: "b" }, { scrollY: 0, text: "a" }).passed);
  assert.ok(!evaluateVerification({ kind: "scroll_changed" }, { scrollY: 0, text: "a" }, { scrollY: 0, text: "a" }).passed);
  assert.ok(!evaluateVerification({ kind: "non_empty", nonEmpty: true }, { data: "" }).passed);
  assert.ok(evaluateVerification({ kind: "non_empty", nonEmpty: true }, { data: "Playwright is a framework" }).passed);
});

test("REGRESSION empty composer + disabled submit is never SUCCESS", () => {
  const verify = { textIncludes: "Selected Business", enabled: true };
  const probe = { url: "https://example.com/composer", text: "Create post",
    inputValue: "", submitDisabled: true, data: "" };
  const verdict = evaluateVerification(verify, probe);
  assert.equal(verdict.passed, false);
  const records = [
    { step: 1, type: "navigate", verified: true, evidence: "url ok" },
    { step: 2, type: "act", verified: false, evidence: verdict.evidence },
  ];
  assert.notEqual(finalStatus(records, { reachedDone: true }), "SUCCESS");
  assert.equal(finalStatus(records, { reachedDone: true }), "PARTIAL");
  assert.equal(finalStatus([{ step: 1, type: "act", verified: false }], { reachedDone: true }), "FAILED");
  assert.match(verificationReport(records), /NOT VERIFIED/);
});

test("final status SUCCESS only when all required verified + done", () => {
  const ok = [{ step: 1, type: "navigate", verified: true }, { step: 2, type: "extract", verified: true }];
  assert.equal(finalStatus(ok, { reachedDone: true }), "SUCCESS");
  assert.equal(finalStatus(ok, { reachedDone: false }), "PARTIAL");
  assert.equal(finalStatus(ok, { gateStopped: true, reachedDone: true }), "FAILED");
});

test("workflow state references resolve extracted values", () => {
  const state = createWorkflowState();
  state.extracted.business = "Pizza Place";
  state.currentUrl = "https://example.com";
  const [a] = resolveStateReferences(
    [{ type: "type", value: "Visit {{state.business}} today",
       verify: { textIncludes: "{{extracted.business}}" } }], state);
  assert.equal(a.value, "Visit Pizza Place today");
  assert.equal(a.verify.textIncludes, "Pizza Place");
});

test("Wikipedia/MDN dynamic plan simulation with mocked DOM probes", () => {
  // Simulated router: each action verified against a mocked probe,
  // state carried forward — no hardcoded site workflow in src/.
  const plan = [
    { type: "new_tab", url: "https://en.wikipedia.org" },
    { type: "type", role: "textbox", name: "Search", value: "Playwright", saveAs: "query" },
    { type: "click", role: "button", name: "Search",
      verify: { selector: ".mw-search-results, .searchresults", minCount: 1 } },
    { type: "act", instruction: "Open the Playwright article",
      verify: { urlIncludes: "wikipedia.org/wiki/" } },
    { type: "extract", instruction: "article title and intro", saveAs: "wiki" },
    { type: "scroll", direction: "down", amount: 800 },
    { type: "new_tab", url: "https://developer.mozilla.org" },
    { type: "act", instruction: "Find DOM documentation",
      verify: { urlIncludes: "developer.mozilla.org" } },
    { type: "extract", instruction: "page title", saveAs: "mdn" },
    { type: "done", output: "{{state.wiki}} | {{state.mdn}}" },
  ].map(normalizeAction);
  const probes = [
    { url: "https://en.wikipedia.org/wiki/Main_Page", text: "Wikipedia" },
    { url: "https://en.wikipedia.org", inputValue: "Playwright" },
    { url: "https://en.wikipedia.org/w/index.php?search=Playwright",
      selectorExists: true, selectorVisible: true, count: 20, text: "results" },
    { url: "https://en.wikipedia.org/wiki/Playwright_(software)", text: "Playwright" },
    { url: "https://en.wikipedia.org/wiki/Playwright_(software)", data: "Playwright — browser automation framework" },
    { url: "https://en.wikipedia.org/wiki/Playwright_(software)", scrollY: 800, text: "later section" },
    { url: "https://developer.mozilla.org/en-US/", text: "MDN" },
    { url: "https://developer.mozilla.org/en-US/docs/Web/API/Document_Object_Model", text: "DOM" },
    { url: "https://developer.mozilla.org/en-US/docs/Web/API/Document_Object_Model", data: "Document Object Model (DOM)" },
  ];
  const state = createWorkflowState();
  const records = [];
  plan.slice(0, -1).forEach((action, idx) => {
    const before = idx === 5 ? { scrollY: 0, text: "intro" } : {};
    const verdict = evaluateVerification(verifyFor(action), probes[idx], before);
    records.push({ step: idx + 1, type: action.type, verified: verdict.passed, evidence: verdict.evidence });
    if (action.saveAs && probes[idx].data) state.extracted[action.saveAs] = probes[idx].data;
    if (action.saveAs === "query") state.extracted.query = action.value;
  });
  assert.ok(records.every((r) => r.verified), verificationReport(records));
  assert.equal(finalStatus(records, { reachedDone: true }), "SUCCESS");
  const [done] = resolveStateReferences([plan.at(-1)], state);
  assert.match(done.output, /Playwright — browser automation/);
  assert.match(done.output, /Document Object Model/);
});

// ---- Generic engine fixes (2026-12-29): verified scroll,
// duplicate-tab guard, state carry-forward ----
import { scrollMovement, tabDecision, saveToWorkflowState } from "../src/hybridLogic.js";
import { createDeterministicExecutor } from "../src/playwrightExecutor.js";

test("scrollMovement: no movement is not success, wrong direction fails", () => {
  assert.equal(scrollMovement({ scrollY: 0, visibleText: "a" }, { scrollY: 0, visibleText: "a" }, "down").moved, false);
  assert.equal(scrollMovement({ scrollY: 500 }, { scrollY: 0 }, "down").moved, false);
  assert.equal(scrollMovement({ scrollY: 0 }, { scrollY: 600 }, "down").moved, true);
  assert.equal(scrollMovement({ scrollY: 600 }, { scrollY: 0 }, "up").moved, true);
  // Inner-container scroll: window scrollY static, visible content changed.
  assert.equal(scrollMovement(
    { scrollY: 0, visibleText: "intro" }, { scrollY: 0, visibleText: "later" }, "down").moved, true);
  // Verification gate agrees: unmoved scroll FAILS.
  const v = verifyFor({ type: "scroll", direction: "down" });
  assert.equal(evaluateVerification(v, { scrollY: 0, visibleText: "a" }, { scrollY: 0, visibleText: "a" }).passed, false);
  assert.equal(evaluateVerification(v, { scrollY: 600, visibleText: "b" }, { scrollY: 0, visibleText: "a" }).passed, true);
});

test("executor scroll: no movement throws with evidence, movement succeeds", async () => {
  // Fake page: evaluate returns probe snapshots; scroll attempts do
  // nothing (page not scrollable) -> must reject, never report ok.
  const stuck = { evaluate: async (fn) => {
    const src = String(fn);
    if (src.includes("visibleText")) return { url: "https://en.wikipedia.org/wiki/X", title: "X",
      text: "t", visibleText: "same", scrollY: 0, maxScroll: 0, viewportHeight: 800,
      selectorExists: false, selectorVisible: false, selectorText: "", count: 0,
      inputValue: "", submitDisabled: false };
    return true;
  }};
  const logs = [];
  const ex1 = createDeterministicExecutor({ page: stuck, log: (l) => logs.push(l) });
  await assert.rejects(
    ex1.execute({ type: "scroll", direction: "down", amount: 600 }),
    /Scroll did not move: scrollY 0 -> 0/);
  assert.ok(logs.some((l) => /before scrollY=0/.test(l)));

  let y = 0;
  const moving = { evaluate: async (fn) => {
    const src = String(fn);
    if (src.includes("visibleText")) return { url: "https://en.wikipedia.org/wiki/X", title: "X",
      text: "t", visibleText: y ? "later" : "intro", scrollY: y, maxScroll: 5000,
      viewportHeight: 800, selectorExists: false, selectorVisible: false,
      selectorText: "", count: 0, inputValue: "", submitDisabled: false };
    if (src.includes("scrollBy")) y += 600;
    return true;
  }};
  const ex2 = createDeterministicExecutor({ page: moving, log: () => {} });
  const r = await ex2.execute({ type: "scroll", direction: "down", amount: 600 });
  assert.match(r.data, /0 -> 600/);
});

test("duplicate-tab guard: reuse same origin, open for new origin", () => {
  const tabs = ["https://en.wikipedia.org/wiki/Main_Page", "about:blank"];
  // navigate to same origin reuses the existing tab.
  assert.deepEqual(tabDecision(tabs, "https://en.wikipedia.org/wiki/Playwright", {}),
    { action: "reuse", index: 0, origin: "https://en.wikipedia.org" });
  // First explicit new_tab for an origin not opened this run may open.
  assert.equal(tabDecision(tabs, "https://en.wikipedia.org/wiki/Playwright",
    { explicitNewTab: true, openedOrigins: [] }).action, "open");
  // Second new_tab for an origin already opened this run reuses.
  assert.equal(tabDecision(tabs, "https://en.wikipedia.org/wiki/Other",
    { explicitNewTab: true, openedOrigins: ["https://en.wikipedia.org"] }).action, "reuse");
  // Explicit allowDuplicate overrides the guard.
  assert.equal(tabDecision(tabs, "https://en.wikipedia.org/wiki/Other",
    { explicitNewTab: true, openedOrigins: ["https://en.wikipedia.org"], allowDuplicate: true }).action, "open");
  // Different origin opens a new tab.
  assert.equal(tabDecision(tabs, "https://developer.mozilla.org/", {}).action, "open");
});

test("state carry-forward: saveAs + auto-key, resolvable later, log truncated", () => {
  const state = createWorkflowState();
  const a = saveToWorkflowState(state, { saveAs: "city" }, "Denver");
  assert.equal(a.key, "city");
  assert.match(a.logLine, /\{\{state\.city\}\}/);
  const long = "x".repeat(500);
  const b = saveToWorkflowState(state, {}, long); // no saveAs: auto-key, not dropped
  assert.equal(b.key, "extracted_1");
  assert.ok(b.logLine.length < 220, "log line truncates long values");
  const [next] = resolveStateReferences(
    [{ type: "type", value: "Weather in {{state.city}}", verify: { textIncludes: "{{state.lastExtract}}" } }],
    state);
  assert.equal(next.value, "Weather in Denver");
  assert.equal(next.verify.textIncludes, long);
});

// ---- URL verification normalization (2026-12-30 live log) ----
import { normalizeUrlForCompare, urlIncludesMatch, looksLikeErrorPage } from "../src/hybridLogic.js";

test("REGRESSION underscore variant does not false-fail navigate verify", () => {
  // Exact live case: planner expected Playwright_(software), browser
  // landed on Playwright(software) — same page, must PASS.
  const verdict = evaluateVerification(
    { urlIncludes: "Playwright_(software)" },
    { url: "https://en.wikipedia.org/wiki/Playwright(software)",
      title: "Playwright(software) - Wikipedia", text: "Playwright is a framework" });
  assert.equal(verdict.passed, true, verdict.evidence);
  // Space / percent-encoded spellings of the same resource match too.
  assert.ok(urlIncludesMatch("https://en.wikipedia.org/wiki/Playwright%20(software)", "Playwright_(software)"));
  assert.ok(urlIncludesMatch("https://en.wikipedia.org/wiki/Playwright_(software)", "Playwright (software)"));
  assert.ok(urlIncludesMatch("HTTPS://EN.Wikipedia.ORG:443/wiki/Playwright/", "en.wikipedia.org/wiki/Playwright"));
  assert.equal(normalizeUrlForCompare("https://x.com/a_b%20c"), "https://x.com/abc");
});

test("genuinely different URL still fails verification", () => {
  assert.equal(urlIncludesMatch("https://en.wikipedia.org/wiki/Selenium_(software)", "Playwright_(software)"), false);
  const verdict = evaluateVerification(
    { urlIncludes: "Playwright_(software)" },
    { url: "https://example.com/wiki/Other", title: "Other", text: "hi" });
  assert.equal(verdict.passed, false);
});

test("error/rate-limit page fails navigate verify even when URL matches", () => {
  const probe = { url: "https://en.wikipedia.org/wiki/Playwright(software)",
    title: "Wikimedia Error",
    text: "Error Too many requests. Please email noc@wikimedia.org for more information." };
  assert.equal(looksLikeErrorPage(probe), true);
  assert.equal(evaluateVerification({ urlIncludes: "Playwright_(software)" }, probe).passed, false);
  assert.equal(looksLikeErrorPage({ title: "Playwright - Wikipedia", text: "framework" }), false);
});

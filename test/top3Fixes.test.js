// Regression tests for assessment top-3 fixes (2026-12-30):
// structured state + safe interpolation, plan coverage,
// verification holes. Neutral references only (Wikipedia/MDN).
import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorkflowState, saveToWorkflowState, resolveStateReferencesDetailed,
  findUnresolvedPlaceholders, normalizeExtractedValue, isEmptyValue,
  parsePlanDetailed, validatePlanCoverage, buildPlanPrompt,
  isNonIdempotentAction, finalStatus, verificationReport, normalizeAction,
} from "../src/hybridLogic.js";

test("structured state: JSON string parses, wrappers unwrap, scalars stay", () => {
  assert.deepEqual(normalizeExtractedValue('{"city":"Denver","region":"Colorado"}'),
    { city: "Denver", region: "Colorado" });
  assert.equal(normalizeExtractedValue({ extraction: { title: "Playwright" } }).title, "Playwright");
  assert.equal(normalizeExtractedValue("plain text"), "plain text");
  assert.equal(isEmptyValue(0), false);
  assert.equal(isEmptyValue(false), false);
  assert.equal(isEmptyValue({ extraction: { answer: "" } }), true);
});

test("unresolved placeholder: missing key reported with reason, hard-fail detectable", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "wiki" }, { title: "Playwright (software)" });
  const { actions, unresolved } = resolveStateReferencesDetailed([
    { type: "navigate", url: "https://developer.mozilla.org/en-US/search?q={{state.wiki.title}}" },
    { type: "type", value: "{{state.neverSaved}}" },
  ], s);
  assert.equal(actions[0].url,
    "https://developer.mozilla.org/en-US/search?q=Playwright (software)");
  assert.deepEqual(findUnresolvedPlaceholders(actions[0]), []);
  assert.equal(unresolved.length, 1);
  assert.match(unresolved[0].reason, /no value saved for state\.neverSaved/);
  assert.deepEqual(findUnresolvedPlaceholders(actions[1]), ["{{state.neverSaved}}"]);
});

test("plan coverage: omission, unknown type, done-only, missing declaration are fatal", () => {
  const actions = [
    { type: "navigate", url: "https://en.wikipedia.org" },
    { type: "extract", instruction: "title", saveAs: "t" },
    { type: "done" },
  ].map(normalizeAction);
  // Requirement mapped only to done / out of range = not covered.
  let cov = validatePlanCoverage({ actions, unknownTypes: [], requirements: [
    { requirement: "open Wikipedia", steps: [1] },
    { requirement: "report the title", steps: [3] },
  ]});
  assert.equal(cov.ok, false);
  assert.match(cov.fatal.join(" "), /report the title/);
  // Unknown action type = fatal, not silently filtered.
  cov = validatePlanCoverage({ actions, unknownTypes: ["teleport"], requirements: [
    { requirement: "open Wikipedia", steps: [1] },
  ]});
  assert.match(cov.fatal.join(" "), /unknown action type "teleport"/);
  // Done-only rejected.
  cov = validatePlanCoverage({
    actions: [normalizeAction({ type: "done" })], unknownTypes: [],
    requirements: [{ requirement: "do everything", steps: [1] }] });
  assert.match(cov.fatal.join(" "), /done-only/);
  // No requirements declaration = fatal.
  cov = validatePlanCoverage({ actions, unknownTypes: [], requirements: [] });
  assert.match(cov.fatal.join(" "), /no requirements coverage/);
  // Complete coverage passes.
  cov = validatePlanCoverage({ actions, unknownTypes: [], requirements: [
    { requirement: "open Wikipedia", steps: [1] },
    { requirement: "extract title", steps: [2] },
  ]});
  assert.equal(cov.ok, true);
});

test("plan coverage: required work marked critical:false caps at PARTIAL ceiling", () => {
  const actions = [
    { type: "navigate", url: "https://en.wikipedia.org" },
    { type: "extract", instruction: "title", saveAs: "t", critical: false },
    { type: "done" },
  ].map(normalizeAction);
  const cov = validatePlanCoverage({ actions, unknownTypes: [], requirements: [
    { requirement: "open Wikipedia", steps: [1] },
    { requirement: "extract title", steps: [2] },
  ]});
  assert.equal(cov.fatal.length, 0);
  assert.equal(cov.ceiling.length, 1);
  assert.deepEqual(cov.nonCriticalSteps, [2]);
  // Ceiling enforced in final status even when everything verified.
  const records = [
    { step: 1, type: "navigate", verified: true },
    { step: 2, type: "extract", critical: false, verified: true },
  ];
  assert.equal(finalStatus(records, { reachedDone: true }), "SUCCESS");
  assert.equal(finalStatus(records, { reachedDone: true, statusCeiling: "PARTIAL" }), "PARTIAL");
  assert.match(verificationReport(records), /non-critical/);
});

test("parsePlanDetailed surfaces requirements + unknown types; prompt demands coverage", () => {
  const detailed = parsePlanDetailed(JSON.stringify({
    requirements: [{ requirement: "open MDN", steps: [1] }],
    actions: [
      { type: "navigate", url: "https://developer.mozilla.org" },
      { type: "teleport", url: "x" },
      { type: "done" },
    ],
  }));
  assert.equal(detailed.actions.length, 2);
  assert.deepEqual(detailed.unknownTypes, ["teleport"]);
  assert.equal(detailed.requirements[0].requirement, "open MDN");
  const prompt = buildPlanPrompt({
    instruction: "Open Wikipedia, extract title, then search MDN for it",
    profile: {}, fields: {}, page: {},
    coverageFeedback: 'requirement not covered: "search MDN"',
  });
  assert.match(prompt, /COVERAGE \(critical\)/);
  assert.match(prompt, /requirements/);
  assert.match(prompt, /COVERAGE FEEDBACK/);
  assert.match(prompt, /search MDN/);
  assert.match(prompt, /\{\{state\.key\.city\}\}/);
});

test("non-idempotent classification: act/submit-click/type+Enter never re-execute", () => {
  assert.equal(isNonIdempotentAction({ type: "act", instruction: "click something" }), true);
  assert.equal(isNonIdempotentAction({ type: "click", name: "Submit" }), true);
  assert.equal(isNonIdempotentAction({ type: "click", name: "Share" }), true);
  assert.equal(isNonIdempotentAction({ type: "click", name: "Search" }), false);
  assert.equal(isNonIdempotentAction({ type: "click", name: "Next page" }), false);
  assert.equal(isNonIdempotentAction({ type: "type", value: "hello\n" }), true);
  assert.equal(isNonIdempotentAction({ type: "type", value: "hello" }), false);
  for (const type of ["navigate", "scroll", "wait", "read", "extract", "decision", "new_tab"])
    assert.equal(isNonIdempotentAction({ type }), false, type);
});

test("final status: UNVERIFIED and failed non-critical cap SUCCESS", () => {
  const base = [{ step: 1, type: "navigate", verified: true }];
  assert.equal(finalStatus([...base,
    { step: 2, type: "click", verified: false, unverified: true }],
    { reachedDone: true }), "PARTIAL");
  assert.equal(finalStatus([...base,
    { step: 2, type: "screenshot", critical: false, verified: false }],
    { reachedDone: true }), "PARTIAL");
  assert.equal(finalStatus(base, { reachedDone: true }), "SUCCESS");
  assert.equal(finalStatus(base, { reachedDone: false }), "PARTIAL");
});

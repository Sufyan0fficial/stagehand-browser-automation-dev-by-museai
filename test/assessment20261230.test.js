// Characterization tests added by the 2026-12-30 technical assessment
// (docs/TECHNICAL_ASSESSMENT_2026-12-30.md). These pin CURRENT behavior
// of known gaps so they are reproducible evidence, not claims. When a
// gap is fixed, update the matching test to assert the fixed behavior.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorkflowState, saveToWorkflowState, resolveStateReferences,
  substituteVariables, evaluateVerification, verifyFor, finalStatus,
} from "../src/hybridLogic.js";

test("KNOWN GAP interpolation: object extraction is stored as JSON string and inserted whole", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "location" },
    { city: "Los Angeles", region: "California", country: "United States" });
  const [a] = resolveStateReferences(
    [{ type: "navigate", url: "https://www.google.com/search?q=pizza+near+{{state.location}}" }], s);
  // BUG: raw JSON lands in the query instead of "Los Angeles, California, United States".
  assert.match(a.url, /\{"city":"Los Angeles"/);
});

test("KNOWN GAP interpolation: {{state.location.city}} does not resolve into stored JSON", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "location" },
    { city: "Los Angeles", region: "California", country: "United States" });
  const [a] = resolveStateReferences(
    [{ type: "type", value: "pizza near {{state.location.city}}" }], s);
  assert.equal(a.value, "pizza near {{state.location.city}}"); // placeholder left literal
});

test("KNOWN GAP interpolation: {extraction} wrapper is inserted whole; object variable becomes [object Object]", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "article" }, { extraction: "Playwright (software)..." });
  const [a] = resolveStateReferences([{ type: "type", value: "{{state.article}}" }], s);
  assert.match(a.value, /^\{"extraction":/);
  const [b] = substituteVariables([{ type: "type", value: "near {{loc}}" }], { loc: { city: "LA" } });
  assert.equal(b.value, "near [object Object]");
});

test("KNOWN GAP verification: empty extraction inside a JSON wrapper passes non_empty", () => {
  const v = evaluateVerification(verifyFor({ type: "extract" }),
    { url: "https://example.org", data: JSON.stringify({ extraction: "" }) });
  assert.equal(v.passed, true); // BUG: nothing was actually extracted
});

test("KNOWN GAP verification: click/act without planner verify passes on page_alive alone", () => {
  const v = evaluateVerification(verifyFor({ type: "click", name: "Share" }),
    { url: "https://example.org" });
  assert.equal(v.passed, true); // no evidence the click did anything
});

test("KNOWN GAP final status: done with zero verified actions is SUCCESS", () => {
  assert.equal(finalStatus([], { reachedDone: true }), "SUCCESS");
  assert.equal(finalStatus(
    [{ step: 1, type: "click", critical: false, verified: false }],
    { reachedDone: true }), "SUCCESS");
});

// Regression tests for the gaps found by the 2026-12-30 technical
// assessment (docs/TECHNICAL_ASSESSMENT_2026-12-30.md). Originally
// characterization tests pinning the broken behavior; updated when
// top-3 fixes landed to assert the CORRECT behavior.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorkflowState, saveToWorkflowState, resolveStateReferences,
  resolveStateReferencesDetailed, findUnresolvedPlaceholders,
  substituteVariables, evaluateVerification, verifyFor, finalStatus,
} from "../src/hybridLogic.js";

test("FIXED interpolation: whole-object interpolation is refused, not raw JSON", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "location" },
    { city: "Los Angeles", region: "California", country: "United States" });
  // Stored structured, not flattened to a JSON string.
  assert.deepEqual(s.extracted.location,
    { city: "Los Angeles", region: "California", country: "United States" });
  const { actions, unresolved } = resolveStateReferencesDetailed(
    [{ type: "navigate", url: "https://www.google.com/search?q=pizza+near+{{state.location}}" }], s);
  assert.ok(!actions[0].url.includes('{"city"'), "raw JSON must not enter the query");
  assert.equal(unresolved.length, 1);
  assert.match(unresolved[0].reason, /structured object/);
  // Router hard-fail check sees the leftover placeholder.
  assert.deepEqual(findUnresolvedPlaceholders(actions[0]), ["{{state.location}}"]);
});

test("FIXED interpolation: {{state.location.city}} resolves nested field", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "location" },
    { city: "Los Angeles", region: "California", country: "United States" });
  const [a] = resolveStateReferences(
    [{ type: "type", value: "pizza near {{state.location.city}}, {{state.location.region}}" }], s);
  assert.equal(a.value, "pizza near Los Angeles, California");
  assert.deepEqual(findUnresolvedPlaceholders(a), []);
});

test("FIXED interpolation: {extraction} wrapper unwraps; object variable never [object Object]", () => {
  const s = createWorkflowState();
  saveToWorkflowState(s, { saveAs: "article" }, { extraction: "Playwright (software)..." });
  const [a] = resolveStateReferences([{ type: "type", value: "{{state.article}}" }], s);
  assert.equal(a.value, "Playwright (software)...");
  // Replay variables: nested field resolves, whole object refuses.
  const [b] = substituteVariables([{ type: "type", value: "near {{loc.city}}" }], { loc: { city: "LA" } });
  assert.equal(b.value, "near LA");
  const [c] = substituteVariables([{ type: "type", value: "near {{loc}}" }], { loc: { city: "LA" } });
  assert.ok(!c.value.includes("[object Object]"));
  assert.deepEqual(findUnresolvedPlaceholders(c), ["{{loc}}"]);
  const [d] = substituteVariables([{ type: "type", value: "near {{missing}}" }], {});
  assert.deepEqual(findUnresolvedPlaceholders(d), ["{{missing}}"]);
});

test("FIXED verification: empty extraction inside a JSON wrapper fails non_empty", () => {
  for (const data of [JSON.stringify({ extraction: "" }), { extraction: "  " },
                      "", "{}", "[]", {}, [], { city: "", region: "" }, null]) {
    const v = evaluateVerification(verifyFor({ type: "extract" }),
      { url: "https://example.org", data });
    assert.equal(v.passed, false, `empty data must fail: ${JSON.stringify(data)}`);
  }
  const ok = evaluateVerification(verifyFor({ type: "extract" }),
    { url: "https://example.org", data: { extraction: "Playwright" } });
  assert.equal(ok.passed, true);
});

test("FIXED verification: click/act without planner verify needs observable effect", () => {
  const before = { url: "https://example.org", title: "Home", visibleText: "menu closed" };
  const noEffect = evaluateVerification(verifyFor({ type: "click", name: "Share" }),
    { url: "https://example.org", title: "Home", visibleText: "menu closed" }, before);
  assert.equal(noEffect.passed, false);
  assert.equal(noEffect.unverified, true);
  const effect = evaluateVerification(verifyFor({ type: "click", name: "Menu" }),
    { url: "https://example.org", title: "Home", visibleText: "menu open" }, before);
  assert.equal(effect.passed, true);
  assert.match(effect.evidence, /observable effect/);
});

test("FIXED final status: done with zero verified required actions is not SUCCESS", () => {
  assert.equal(finalStatus([], { reachedDone: true }), "FAILED");
  assert.equal(finalStatus(
    [{ step: 1, type: "click", critical: false, verified: false }],
    { reachedDone: true }), "FAILED");
  assert.equal(finalStatus(
    [{ step: 1, type: "navigate", verified: true }],
    { reachedDone: true }), "SUCCESS");
});

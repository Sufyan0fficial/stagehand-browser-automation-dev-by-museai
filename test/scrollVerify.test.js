// Regression tests: scroll verification must not be gated by
// search-results conditions (live false-negative, 2026-12-30:
// scroll moved 0 -> 968 with visible content changed, but the step
// was NOT VERIFIED because "results count >= 1 (actual: 0)").
import test from "node:test";
import assert from "node:assert/strict";
import { verifyFor, evaluateVerification } from "../src/hybridLogic.js";

test("REGRESSION exact live scenario: scroll 0 -> 968, content changed, results count 0 => PASS", () => {
  const action = { type: "scroll", direction: "down", amount: 600,
    verify: { minCount: 1 } };
  const verdict = evaluateVerification(verifyFor(action),
    { scrollY: 968, visibleText: "after", count: 0 },
    { scrollY: 0, visibleText: "before" });
  assert.equal(verdict.passed, true, verdict.evidence);
  assert.match(verdict.evidence, /scroll moved 0 -> 968 \(delta 968, visible content changed\)/);
  assert.match(verdict.evidence, /ignored not-applicable condition\(s\) for scroll: results count >= 1/);
  assert.doesNotMatch(verdict.evidence, /✗ results count/);
});

test("scroll with search-results verify pattern {selector, minCount} on a page with no results collection => PASS on movement", () => {
  const action = { type: "scroll", direction: "down", amount: 600,
    verify: { selector: ".searchresults, .mw-search-results", minCount: 1 } };
  const v = verifyFor(action);
  assert.equal(v.kind, "scroll_changed");
  assert.equal(v.minCount, 0);
  assert.equal(v.selector, "");
  const verdict = evaluateVerification(v,
    { scrollY: 968, visibleText: "after", count: 0, selectorExists: false },
    { scrollY: 0, visibleText: "before" });
  assert.equal(verdict.passed, true, verdict.evidence);
});

test("evaluator guard: kind scroll_changed + minCount constructed directly still ignores results count", () => {
  const verdict = evaluateVerification(
    { kind: "scroll_changed", direction: "down", minCount: 1 },
    { scrollY: 968, visibleText: "after", count: 0 },
    { scrollY: 0, visibleText: "before" });
  assert.equal(verdict.passed, true, verdict.evidence);
});

test("scroll that did not move still FAILS even when results conditions are ignored", () => {
  const action = { type: "scroll", direction: "down", amount: 600,
    verify: { minCount: 1 } };
  const verdict = evaluateVerification(verifyFor(action),
    { scrollY: 0, visibleText: "same", count: 0 },
    { scrollY: 0, visibleText: "same" });
  assert.equal(verdict.passed, false, verdict.evidence);
  assert.match(verdict.evidence, /✗ scroll moved 0 -> 0/);
});

test("GUARD search/extraction results-count verification is NOT weakened: count 0 still FAILS", () => {
  const search = evaluateVerification(
    { selector: ".searchresults", minCount: 1 },
    { selectorExists: true, selectorVisible: true, count: 0 });
  assert.equal(search.passed, false, search.evidence);
  assert.match(search.evidence, /✗ results count >= 1 \(actual: 0\)/);

  const extractVerify = verifyFor({ type: "extract", verify: { minCount: 1 } });
  assert.equal(extractVerify.minCount, 1);
  assert.equal(evaluateVerification(extractVerify,
    { count: 0, data: "something" }).passed, false);
  assert.equal(evaluateVerification(extractVerify,
    { count: 3, data: "something" }).passed, true);
});

test("lone selector on scroll (scroll-until-visible, no minCount) is retained", () => {
  const v = verifyFor({ type: "scroll", direction: "down",
    verify: { selector: "#target-section" } });
  assert.equal(v.selector, "#target-section");
  assert.equal(v.ignoredConditions, undefined);
  const missing = evaluateVerification(v,
    { scrollY: 968, visibleText: "after", selectorExists: false },
    { scrollY: 0, visibleText: "before" });
  assert.equal(missing.passed, false, missing.evidence);
  const present = evaluateVerification(v,
    { scrollY: 968, visibleText: "after", selectorExists: true, selectorVisible: true },
    { scrollY: 0, visibleText: "before" });
  assert.equal(present.passed, true, present.evidence);
});

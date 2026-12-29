# Technical Assessment — Browser Automation Engine (2026-12-30)

Audit of commit `33c292f` (main). Method: read the code (not the docs),
ran the test suite, and executed the pure-logic functions directly to
evidence suspected gaps. Neutral test references only (Wikipedia/MDN).
No functionality was changed by this audit; 6 characterization tests
were added (`test/assessment20261230.test.js`) pinning current behavior
of confirmed gaps so they are reproducible.

**Test result: 61/61 pass** (`npm test`, node --test; 55 pre-existing +
6 new characterization tests).

Evidence labels: **[live]** = verified on the user's machine,
**[unit]** = unit tests only, **[untested]** = no test and no live proof.

Live evidence on record: 2026-12-30 USA1 Wikipedia run — navigate
verify PASS, three verified 600px scrolls (0→600→1200→1800, visible
content changed), extract saved to `{{state.articleData}}`, SUCCESS,
3 API calls, workflow recorded; Gemini 503 planner retry handled.
Earlier: PIA popup rendering/connect failures on USA15 (connect click
produced no connected state; manual check still pending).

## Verdict summary

| # | Component | Verdict |
|---|-----------|---------|
| 1 | Browser lifecycle | Partial |
| 2 | Multi-tab management | Partial |
| 3 | Structured state management | Partial |
| 4 | Variable interpolation | **Weak — confirmed bug** |
| 5 | Task planning / coverage | **Weak — no coverage check** |
| 6 | Playwright execution (Tier 0) | Solid (scroll/navigate), partial elsewhere |
| 7 | Stagehand integration (Tier 1) | Partial |
| 8 | Verification engine | Partial — strong core, real false-positive holes |
| 9 | API optimization | Partial |
| 10 | Multi-profile compatibility | Partial |

---

## 1. Browser lifecycle — Partial

Files: `src/agent.js` (`tryReconnect`, `launchFresh`,
`reconnectStagehand`, `withRpcRetry`), `src/agentLogic.js`
(`detectProfileChromeState`, `withTimeout`), `src/profiles.js`
(`prepareIsolatedUserDataDir`, `killLauncherChrome`,
`chromeCommandLines`).

What the code really does:
- Preflight reads Chrome command lines; if the same profile is open in
  normal Chrome it refuses with instructions and closes nothing. **[unit]**
  (`detectProfileChromeState` test).
- Reconnect: reads `DevToolsActivePort` from the per-profile launcher
  dir, probes `/json/version` (3s timeout), `localBrowser.connect`.
  **[live]** — reconnect/fresh-launch paths appear in user logs.
- Launch failure: one retry after killing only processes whose command
  line contains this profile's launcher dir, 3s wait. **[untested]**
  (no test for `killLauncherChrome`; Windows PowerShell path never
  exercised agent-side).
- Stagehand connect failure: one retry after 3s.
- Mid-run RPC-closed (`isRpcClosedError`, `src/hybridLogic.js`):
  reconnects Stagehand + Playwright to the same CDP URL and retries
  the failed action once via `withRpcRetry`. **[unit]** for detection;
  the reconnect itself is **[untested]** live.
- Chrome is never closed at end of run (finally-block detaches only).

Limitations:
- `reconnectStagehand` resets `page = pages[0]` — the current tab is
  lost on reconnect; a multi-tab task resumes on tab 0 regardless of
  where it was.
- If CDP reconnect fails it keeps the old (possibly dead) browser
  handle and continues; failure surfaces later as confusing errors.
- No health check during long Tier-1 calls beyond the 90s
  `withTimeout`; a hung Chrome is indistinguishable from a slow model.
- `tryReconnect` trusts the port file: a stale port belonging to a
  different process would be probed and, if it answers `/json/version`,
  connected to. Low risk on localhost, but unverified identity.

## 2. Multi-tab management — Partial

Files: `src/hybridLogic.js` (`tabDecision`), `src/agent.js`
(`tabUrls`, `switchToTab`, new_tab/switch_tab in `executeRouted`).

What the code really does:
- Duplicate-tab guard: navigate reuses an existing same-origin tab;
  a second `new_tab` for an origin already opened this run reuses it
  (navigating if URL differs) unless `allowDuplicate:true`. **[unit]**
  (`duplicate-tab guard` test). Not yet **[live]**-verified.
- `switch_tab` by numeric index; executor is rebuilt with the
  Playwright page at the same index.

Limitations:
- Tab identity is **index-based, not stable**: `pages()` order can
  change when tabs open/close, and `switch_tab` silently clamps an
  out-of-range index to the last tab instead of failing — the agent
  can act on the wrong tab and verification (page_alive) won't notice.
- The mapping "Stagehand page index == Playwright page index" in
  `switchToTab` is assumed, never verified; if the two contexts order
  pages differently, Tier-0 actions hit a different tab than Tier-1.
- `tabUrls()` probes every tab serially on each navigate/new_tab.
- A reused tab is recorded into the workflow as a `new_tab` action, so
  replay semantics differ from what actually happened.

## 3. Structured state management — Partial

Files: `src/hybridLogic.js` (`createWorkflowState`,
`saveToWorkflowState`, `resolveStateReferences`), `src/agent.js`
(save points in `executeRouted` and step loop).

What the code really does:
- read/extract/decision/type-saveAs results are saved under `saveAs`
  or an auto-key (`extracted_N` + `lastExtract`), with a truncated log
  line. **[unit]** (`state carry-forward` test), **[live]** (Wikipedia
  extract saved as `{{state.articleData}}`).
- `{{state.key}}` / `{{extracted.key}}` are resolved per action just
  before execution, including inside `verify`.
- State (extracted/selected/url/tab/completed/pending/verifications)
  is returned and stored in run history (`src/main.js`, last 50).

Limitations:
- **All values are flattened to strings** (`JSON.stringify` for
  objects). There is no structured/typed state — see §4 for the
  consequences. `selected` is just a duplicate of `extracted`.
- Decision results are saved only if the plan set `saveAs`; read and
  extract auto-save, decision does not.
- State does not survive into the step-loop fallback as structured
  data — only as text in the decision prompt / resume history.
- No size bound: large extractions are kept whole in state, history,
  and `settings.json`.

## 4. Variable interpolation — Weak (confirmed bug)

Files: `src/hybridLogic.js` (`saveToWorkflowState`,
`resolveStateReferences`, `substituteVariables`).

Evidence (executed during this audit; pinned in
`test/assessment20261230.test.js`):

```
saveToWorkflowState(state, {saveAs:"location"},
  {city:"Los Angeles", region:"California", country:"United States"})
stored: {"city":"Los Angeles","region":"California","country":"United States"}

navigate url "...search?q=pizza+near+{{state.location}}"
  -> "...search?q=pizza+near+{\"city\":\"Los Angeles\",\"region\":...}"   BUG
type value "pizza near {{state.location.city}}"
  -> "pizza near {{state.location.city}}"                                 BUG (unresolved)
extract {extraction:"Playwright (software)..."} then {{state.article}}
  -> "{\"extraction\":\"Playwright (software)...\"}"                      BUG (wrapper)
substituteVariables {{loc}} with loc={city:"LA"} -> "near [object Object]" BUG
```

Root causes:
1. `saveToWorkflowState` stringifies objects, so field access
   (`{{state.location.city}}`) walks into a string and resolves to
   `undefined`, leaving the placeholder literal in the action — which
   is then typed/navigated verbatim. No error is raised.
2. Whole-value interpolation inserts the raw JSON wrapper into
   queries/URLs. Nothing unwraps `{extraction: ...}` (the shape
   Stagehand extract actually returns, seen in the live Wikipedia log).
3. `substituteVariables` (workflow replay) does `variables[k] ?? m`
   inside a string replace, so object variables become
   `[object Object]`.
4. Unresolved placeholders are never detected: no check that an action
   about to execute still contains `{{...}}`.

This is the single most damaging gap for multi-stage tasks: any stage
that extracts structured data and feeds it into a later search/URL/type
step is broken by construction, and it fails silently.

## 5. Task planning / requirement coverage — Weak

Files: `src/hybridLogic.js` (`buildPlanPrompt`, `parsePlan`,
`sanitizePlan`), `src/agent.js` (planner-once block).

What the code really does:
- One Gemini call converts the instruction to a JSON action list.
  The prompt is thorough (gates, verify, saveAs, tab rules, VPN rule).
- `parsePlan` extracts JSON and **silently drops actions whose type is
  not in `ACTION_TYPES`** (`normalizeAction` returns null, filtered).
- `sanitizePlan` rewrites/drops extension-URL navigations (by design).

Limitations:
- **There is no plan-vs-requirements coverage check anywhere.** Nothing
  compares the instruction's requested stages against the generated
  plan. If the planner omits a stage, merges two stages, or emits an
  unknown action type that gets filtered out, execution proceeds and
  can still end in SUCCESS — `finalStatus` only judges the actions
  that exist in the plan, not the ones the user asked for.
- The planner can mark actions `critical:false`; failed non-critical
  actions do not block SUCCESS (see §8). The user never sees this.
- No plan length sanity check: a 1-action plan (`done` only) for a
  complex instruction is accepted (and scores SUCCESS, §8).
- Plan quality is entirely prompt-dependent; the only tests are
  prompt-content assertions (`planner prompt demands gates...`).

## 6. Playwright execution (Tier 0) — Solid for scroll/navigate, partial elsewhere

Files: `src/playwrightExecutor.js` (`connectPlaywright`,
`createDeterministicExecutor`: `execute`, `probe`, `validate`).

What the code really does:
- Connects `playwright-core` over CDP to the same Chrome; falls back
  to DOM `evaluate` on the Stagehand page if Playwright can't connect.
  **[live]** (Wikipedia log: "Playwright connected over CDP").
- Navigate: URL scheme check, goto errors fail the action, blocked/
  error-page detection, extension-URL landing check. **[live]**.
- Scroll: snapshots scrollY + visible-viewport text, tries
  `window.scrollBy` → main scrollable container → real mouse wheel,
  polls for movement, throws with evidence if unmoved (incl.
  at-edge/no-scrollable-height). **[unit]** (fake page) + **[live]**
  (3×600px verified on Wikipedia).
- Click/type: validate element exists+visible+name matches, then
  Playwright click/fill if a selector is known, else DOM click /
  native-setter fill with input/change events; type polls the value
  back. **[unit]**-adjacent only; no live click/type proof in the
  current logs.
- Read: innerText up to 4000 chars, optional selector. Wait: sleep.
  Screenshot: taken and **discarded** (return value ignored).

Limitations:
- Role+name lookup is a small hand-rolled matcher (exact then
  substring on aria-label/innerText/value/placeholder/name/id); no
  real accessibility-tree semantics, first match wins — ambiguous
  labels click the first candidate silently.
- DOM fallback click is `el.click()` — no real mouse events, no
  hover/focus sequence; some sites ignore it, and the failure only
  shows up as a verify FAIL (if verify is meaningful, §8).
- `type` DOM path doesn't handle contenteditable rich editors.
- Probe text is capped at 6000 chars from body start; `textIncludes`
  verification for content below that (or in iframes/shadow DOM)
  false-fails. Probe swallows all errors and returns empty snapshot.
- Screenshot action is a no-op that reports ok — misleading in logs.

## 7. Stagehand integration (Tier 1) — Partial

Files: `src/agent.js` (`tier1Act`, `learnLocator`, extract/decision in
`executeRouted`), `src/hybridLogic.js` (locator cache:
`cachePut`/`cacheRecord`/`cacheStats`).

What the code really does:
- `stagehand.act` for `act` actions and as repair when Tier-0
  click/type fails; `stagehand.extract` for extract; per-call model
  override enables quota/503 fallback without re-init; 90s timeout;
  `success === false` throws. **[live]** for extract (Wikipedia).
- After a Tier-1 repair, `learnLocator` derives a selector from the
  DOM and stores it in the **global** cache (origin|role|name →
  selector, trial→confirmed, rollback to previous selector on trial
  failure), persisted in `settings.json`, shared across profiles.
  **[unit]** (`global locator cache` test).
- Cached selector is validated (exists/visible/name-ish) before reuse.

Limitations:
- **`stagehand.observe` is never called**, despite docs listing
  "Tier 1: Stagehand observe/act/extract". Element discovery is
  act/extract only.
- `learnLocator` re-finds the element by role+name after the click —
  if the click changed the page (navigation, modal), it learns a
  selector for whatever now matches, or nothing. It does not learn
  from Stagehand's own action result.
- Cache confirmation happens on executor success **before** the
  verification gate runs (`cacheRecord(..., true)` in
  `executeRouted`); a click that executes but fails verification
  still confirms the locator.
- Repair escalation exists only for click/type. A failed `act` or
  `extract` has no deterministic fallback; in replay mode without an
  API key, `extract` dereferences a null Stagehand and throws a raw
  TypeError instead of a clean "needs AI" failure.
- Concurrent runs (2 profiles) each hold a cache snapshot and
  overwrite the whole cache on update (`onCacheUpdate` in
  `src/main.js`) — parallel runs clobber each other's learned
  locators. Same pattern for other settings writes.

## 8. Verification engine — Partial (strong core, real holes)

Files: `src/hybridLogic.js` (`defaultVerify`, `verifyFor`,
`evaluateVerification`, `looksLikeErrorPage`, `finalStatus`,
`verificationReport`, gate logic), `src/agent.js` (`runActions`).

What works:
- Per-action verify with DOM probe before/after, 700ms poll, evidence
  strings, max 2 recovery retries, error/rate-limit page fails
  navigate with 3s/6s backoff, URL spelling normalization, scroll
  movement check, gates stop/retry deterministically, workflow
  recorded only on SUCCESS, empty-composer regression test.
  **[unit]** + **[live]** (navigate/scroll/extract on Wikipedia).

Confirmed false-positive holes (executed; pinned in
`test/assessment20261230.test.js`):
1. `click`/`act` without a planner-supplied verify defaults to
   `page_alive` — passes if any URL is loaded, with zero evidence the
   click did anything. Same for `wait`/`switch_tab`/`screenshot`.
2. Extract `non_empty` passes for `{"extraction":""}` — an empty
   extraction inside a JSON wrapper counts as data. Only bare
   `null`/`undefined`/`{}`/`[]` are rejected.
3. `finalStatus([], {reachedDone:true})` is **SUCCESS** — a plan of
   only `done`, or where every failed action was marked
   `critical:false` by the planner, reports SUCCESS.
4. Navigate default verify is hostname-only: landing on the wrong
   page of the right host passes.
5. Type verify with empty `valueEquals` adds no check and falls back
   to "page present".
6. Verification retry **re-executes the action** up to 3 times total.
   For non-idempotent actions (submit/share/send) a verify that
   false-fails (e.g. probe text cap, §6) can duplicate the action.
   There is no idempotency guard.
7. Step-loop `done` is checked only for the empty-composer pattern;
   any other unverified claim of completion returns SUCCESS.

## 9. API optimization — Partial

Files: `src/agent.js` (`withFallback`, planner-once, replay),
`src/agentLogic.js` (model groups, fallback chain, quota/transient
classification), `src/hybridLogic.js` (`createUsageTracker`).

What the code really does:
- Planner-once: 1 Gemini call for the plan; Tier-0 actions free;
  Tier-1/2 only for act/extract/decision/repair. **[live]**:
  Wikipedia run = 3 calls (planner + 503 retry + extract), 7 free
  actions.
- Fallback chain highest-quota-first across models, then across keys;
  503 backoff 5s same-model → 15s/30s advancing. **[unit]** +
  **[live]** (503 retry in Wikipedia log).
- Workflow replay runs recorded actions; usage counted by tier/model
  and shown in log + history.

Limitations:
- **Replay is not zero-AI in general**: recorded plans containing
  `act`/`extract`/`decision` actions still call the model on every
  replay. "Zero AI unless repair" holds only for all-Tier-0 plans.
  Recorded actions also don't carry learned selectors (the cache is
  consulted by role+name, but the recorded action itself is the
  planner's original), so replay depends on cache state.
- Call counting increments **before** each attempt, so failed/retried
  calls count (arguably correct for quota) — but a single Stagehand
  `act`/`extract` may itself make multiple model calls internally,
  which are invisible here. Reported counts are a floor, not exact.
- "Est. calls saved" is `tier0Actions × 2`, a made-up constant.
- Planner prompt includes up to 3000 chars of page text and decision
  prompts up to ~3500 chars of state/extracts every time; no trimming
  strategy beyond fixed slices.
- Step-loop fallback is 1 planner call per step plus act/extract —
  the expensive path — and is entered on any hybrid failure that
  isn't gate/VPN/quota, including planner JSON parse failure.

## 10. Multi-profile compatibility — Partial

Files: `src/main.js` (`admission` queue, `runningAgents`,
`enqueueRun`), `src/hybridLogic.js` (`admission`,
`MAX_PARALLEL_PROFILES = 2`), `src/profiles.js` (isolated launcher).

What the code really does:
- Per-profile launcher dir with a junction to the real profile folder;
  other profiles/main Chrome are not touched; stuck-process clearing
  is scoped by launcher-dir command-line match; preflight refuses if
  the profile is open in normal Chrome.
- Queue: one task per profile, max 2 profiles in parallel, rest
  queue and auto-start. **[unit]** (`per-profile queue admission`).

Limitations:
- Parallel execution itself is **[untested]** live; the settings/cache
  clobbering in §7 is a direct consequence of running 2 at once.
- `Local State` is copied into the launcher dir at prepare time and
  never refreshed; stale state can misreport profile metadata.
- The junction shares the real profile files: two Chrome instances
  (automation + a manually opened window that preflight missed
  because command-line detection failed) can corrupt/lock the
  profile. Detection is best-effort PowerShell parsing.
- Queue is in-memory only; queued tasks vanish on app restart with no
  record. No per-profile timeout: a hung run holds its slot until the
  90s action timeouts or max-steps eventually end it.

## Doc claims the code does not support

`README.md` is **stale/superseded**: it describes the old PIA
Setup/Start app (enter PIA credentials, `--load-extension`, ipapi.co
verification, "close the profile's Chrome window before Setup/Start").
None of that is the current portal + AI agent. It should be rewritten
or deleted; as-is it misleads any new reader.

`docs/HYBRID_ARCHITECTURE.md`:
- "Tier 1: Stagehand observe/act/extract" — `observe` is never called.
- "Successful plans are recorded as named workflows (actions +
  locators…)" — locators are not stored in the workflow; only the
  planner's original actions.
- "Replay runs Tier 0 only — zero AI calls unless a step breaks" —
  false for plans containing act/extract/decision (§9).
- "Validate before reuse; on failure AI repairs and the global cache
  updates" — validation is existence/visibility only, and cache
  confirmation precedes verification (§7).
- "Usage tracked per run: calls by tier/model… estimated calls saved"
  — counts are attempt-based floors; savings figure is a constant
  multiple (§9).
- The 2026-12-29 section says tests 52/52 and "not live-verified";
  since then 55/55 and the Wikipedia scroll run **was** live-verified
  (2026-12-30). Doc lags reality here (in the good direction).

## Improvement plan (ordered by impact)

1. **Structured state + safe interpolation** (§4) — **ADDRESSED 2026-12-30** (see HYBRID_ARCHITECTURE.md 'Assessment top-3 fixes'; commit referenced in git log) — store extracted
   values as parsed data (unwrap `{extraction}`), resolve
   `{{state.a.b}}` into objects, render objects into strings only via
   an explicit join/format, and hard-fail any action still containing
   an unresolved `{{...}}` before executing it. Effort: ~half day
   incl. tests. Fixes the most damaging silent-failure class.
2. **Plan coverage check** (§5) — **ADDRESSED 2026-12-30** (requirements mapping + one re-plan + fail-before-execute; PARTIAL ceiling for critical:false required work) — after planning, one cheap Gemini
   call (or deterministic keyword/stage check) verifying every
   requested stage is represented; on omission, re-plan once with the
   missing stages named, else PARTIAL with the gap stated. Also reject
   done-only plans for non-trivial instructions and surface
   `critical:false` in the log. Effort: ~half day.
3. **Close verification holes** (§8) — **ADDRESSED 2026-12-30** (empty-wrapper extract fails; click/act observable-effect/UNVERIFIED; SUCCESS needs >=1 verified required action; non-idempotent re-probe-only retry) — empty-wrapper extraction fails;
   click/act default verify requires at least URL/text change or an
   explicit planner verify (warn loudly when absent); SUCCESS requires
   ≥1 verified required action; non-idempotent actions get no
   re-execution retry (re-probe only). Effort: ~half day.
4. **Stable tab identity** (§2) — track tabs by target/session id
   instead of index, fail (don't clamp) on missing tab, verify
   Stagehand↔Playwright page correspondence by URL after switch, and
   restore the pre-reconnect tab in `reconnectStagehand`. Effort:
   ~half day.
5. **Cache/settings write safety** (§7/§10) — merge-on-write for the
   locator cache instead of whole-object overwrite; confirm locators
   only after verification passes; learn locator before page-changing
   clicks or from Stagehand's result. Effort: ~2–3 hours.
6. **Honest replay + usage** (§9) — label replay cost by action tiers
   in the UI/log ("contains 2 AI actions"), embed learned selectors
   into recorded actions, drop or rename the savings estimate.
   Effort: ~2 hours.
7. **Docs** — rewrite README for the current app; correct the
   HYBRID_ARCHITECTURE claims listed above. Effort: ~1 hour.
8. **Live-test matrix on neutral sites** — MDN navigation/extract,
   a form fill+submit on a test page, duplicate-tab guard, two
   profiles in parallel, RPC-closed recovery. Each converts an
   **[untested]** above into evidence. Effort: one session with the
   user running logs back.

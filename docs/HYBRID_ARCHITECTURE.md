# Hybrid AI Execution Architecture

## Inspection findings (2026-12-25, commit 228d74a)

- Electron app; portal in `src/main.js` + `src/renderer/`, profiles in
  `src/profiles.js` (isolated launcher dir junction per profile — other
  profiles/main Chrome never touched), settings in `src/store.js`
  (userData `settings.json`, secrets safeStorage-encrypted).
- Agent: `src/agent.js` (run loop) + `src/agentLogic.js` (pure logic).
- Gemini call sites (before this change): planner `askGemini()` once per
  step, plus Stagehand `act()` / `extract()` per step — 2+ API calls per
  step, every step, even for scroll/click/wait.
- Stagehand v4.5.0 (`@browserbasehq/stagehand`): `localBrowser.launch/
  connect` over CDP, `Stagehand.create({browser, model})`, per-call model
  override in act/extract (used by quota/503 fallback), no autonomous
  `agent()`, no Playwright dependency before this change.
- CDP: launcher dir `DevToolsActivePort` reconnect; `browser.cdpUrl`
  available after launch. Playwright-core can `connectOverCDP` to the
  same endpoint/session.
- Flow before: instruction (per-profile > global) → launch/reconnect
  profile Chrome → loop { page text → Gemini JSON action → goto/act/
  extract/need_user/done } → history. Max steps 100 default, no approval
  prompts, Chrome left open, model/key fallback chain, 503 backoff.

## Design

Gemini decides WHAT, Stagehand understands WHERE, Playwright executes
predictable actions, Node Router decides WHO executes WHAT.

### Tiers (cheapest first)
- Tier 0 (free): Playwright (same CDP session) / deterministic DOM
  executor + GLOBAL cached locator. Navigate, scroll, click known,
  type/fill, wait, read DOM, screenshot.
- Tier 1 (1 call): Stagehand observe/act/extract — element discovery on
  unknown pages.
- Tier 2 (1 call): Gemini decision — complex reasoning/selection only.

### Planner-once
Gemini converts the instruction into a structured plan (actions +
strategy) in ONE call. Router executes; Gemini is re-invoked only on
decision actions or failure/repair. If planning fails, the old
step-by-step loop remains as fallback path.

### Global locator cache + workflow recording/replay
- Cache is GLOBAL across all profiles (userData `settings.json`):
  key = origin + role + accessible name → selector, success/fail stats,
  last verified, trial → confirmed after 1 successful reuse.
- Validate before reuse; on failure AI repairs (Tier 1) and the global
  cache updates, so one profile's repair benefits all profiles.
- Successful plans are recorded as named workflows (actions + locators,
  `{{variables}}` for changing values). Replay runs Tier 0 only —
  zero AI calls unless a step breaks and needs repair.
- Profile-level data (session, instruction, location, note, variable
  values) stays per profile; only locators/workflows are shared.

### Concurrency + usage
- Per-profile lock/queue: one task per profile at a time, limited
  parallel profiles (2), others queue.
- Usage tracked per run: calls by tier/model, Tier-0 actions, estimated
  calls saved; shown in log + run history.

### Boundaries preserved
No approval prompts (assigned task = full approval), CAPTCHA/OTP pause,
Chrome left open, scope isolation, no simulated-engagement features.

## Reliability: verification gates + honest status (2026-12-25)

### Root cause of false success
Execution was treated as completion: `executeRouted` returned ok
whenever nothing threw (Stagehand act only checked `success !== false`;
type never read the field back; click never checked its effect;
extract accepted empty data). `runActions` returned the planner's
`done` summary unconditionally, the planner path always returned
status `done` and recorded a workflow, and the step-loop trusted a
planner `done`. Hence an empty composer with a disabled submit could
report "Completed all requested tasks."

### Fix
- Every action carries a completion condition (`verify`), auto-derived
  per type when absent (navigate→URL host, type→input value equals,
  scroll→position/content changed, extract/read→non-empty,
  click/act→planner-specified effect). Planner prompt requires verify
  for search/selection/submission (results present, selected item
  displayed, success text + enabled submit).
- Router probes the DOM deterministically (Playwright/DOM, no AI)
  before/after each action and evaluates the gate. Failure: log page
  state (URL/title/text), recovery retry max 2 (Tier1 escalation for
  click/type), then stop — later actions do not run.
- Shared workflow state: extracted/selected values (`saveAs`),
  current URL/tab, completed/pending actions, verification records.
  Later actions reference `{{state.key}}`; decision context includes
  state. Saved in run history with per-action verification evidence.
- Final status from verification records only: SUCCESS (all required
  verified + done), PARTIAL (some verified, rest incomplete),
  FAILED (critical failure / gate stop). Workflows recorded ONLY on
  SUCCESS. Step-loop `done` is checked against final page state
  (empty composer + disabled submit on a post/submit task = PARTIAL).
- `new_tab`/`switch_tab` Tier-0 actions for multi-tab tasks.
- Tests: verification evaluation, empty-composer regression (never
  SUCCESS), state references, Wikipedia/MDN dynamic-plan simulation
  with mocked DOM probes. No headless browser agent-side, so the live
  Wikipedia/MDN run is on the user's machine (task text in report).

## Generic engine reliability fixes (2026-12-29)

Root causes found from the user's recording/log reports (scroll not
triggering, duplicate tabs, values not carried forward, idle waits):

- Scroll: Tier-0 `scroll` did `window.scrollBy` and returned ok
  unconditionally; the verification probe compared body-text prefix
  (page header — never changes on scroll). Fix: probe now samples
  VISIBLE viewport text; executor snapshots scrollY/visible content
  before, tries window scroll → main scrollable container → real
  mouse wheel over the content area, polling for actual movement,
  logs before/after, and FAILS with evidence (incl. already-at-edge /
  no-scrollable-height) if nothing moved. Step-loop planner also got
  a deterministic `scroll` action instead of AI `act` guesses.
  Follow-up (2026-12-30 live false-negative): a planner-supplied
  search verify ({selector, minCount}) attached to a scroll step was
  ANDed into scroll verification, failing a scroll that moved
  0 -> 968 because "results count >= 1 (actual: 0)". Fix: `verifyFor`
  strips results-count conditions from scroll actions (recording them
  as ignored in the evidence) and `evaluateVerification` ignores
  `minCount` for kind `scroll_changed`; results-count checks remain
  fully in force for search/extract actions. A lone selector on a
  scroll (scroll-until-visible) is retained.
- Duplicate tabs: `new_tab` always opened a fresh tab, so repeated
  planner new_tab actions for one site reset the page each time.
  Fix: `tabDecision` guard — navigate reuses an existing same-origin
  tab; a second new_tab for an origin already opened in the run
  reuses that tab unless the plan sets `allowDuplicate:true`.
- State carry-forward: Tier-0 `read` results were returned and
  dropped; extract without `saveAs` was lost; step-loop extract
  referenced an undefined `action` variable (ReferenceError). Fix:
  `saveToWorkflowState` for read/extract/decision/type-saveAs, with
  auto-key (`extracted_N` + `lastExtract`) and a truncated log line;
  planner prompts require `saveAs` on read/extract.
- Idle waiting: fixed sleeps after navigate (1200ms), new_tab
  (1200ms), click (900ms), type (500ms), Tier-1 act (900ms) and the
  router's 700ms post-action sleep replaced with polling on concrete
  conditions (body content, readyState, input value, verification
  probe), keeping the same timeout ceilings.

Tests: 52/52 agent-side (scroll no-movement failure + movement
success with fake page, duplicate-tab guard, state carry-forward).
Not live-verified agent-side (no Chrome/Gemini key here); the user's
Wikipedia scroll run is the proof.

## Assessment top-3 fixes (2026-12-30)

From `docs/TECHNICAL_ASSESSMENT_2026-12-30.md` improvement items 1–3.
Tests 61/61 → 68/68 agent-side; not live-verified agent-side (no
Chrome/Gemini key here) — user's neutral-site run is the proof.

### 1. Structured state + safe interpolation
- `saveToWorkflowState` stores parsed data: JSON strings parse,
  single-field wrappers (`{extraction:…}`, `{result:…}`, …) unwrap
  (`normalizeExtractedValue`). Values are no longer flattened to
  JSON strings.
- `resolveStateReferencesDetailed` resolves nested paths
  (`{{state.location.city}}`). Interpolating a whole object/array
  into a string is refused (no raw JSON, no `[object Object]`, no
  invented rendering): placeholder stays and the router hard-fails
  the action BEFORE execution, naming the key and its fields.
  Missing keys hard-fail the same way (`findUnresolvedPlaceholders`
  also catches missing replay variables; `substituteVariables`
  supports `{{var.field}}` and refuses whole objects).

### 2. Plan coverage check
- Planner must return `requirements: [{requirement, steps:[n]}]`
  mapping every requested stage to 1-based plan steps
  (`parsePlanDetailed`, `validatePlanCoverage`).
- Fatal coverage problems (requirement unmapped/mapped only to
  done, unknown action type — no longer silently filtered,
  done-only plan, missing requirements declaration): re-plan ONCE
  with the gaps named in the prompt; still fatal => planning fails
  BEFORE any action executes, no step-loop fallback bypass.
- Required work covered only by `critical:false` steps: proceed
  with a PARTIAL status ceiling; non-critical steps are logged and
  marked in the verification report.
- Limitation: coverage validation is structural — it proves no
  stage was silently dropped from the declared plan, not that the
  planner's mapping is semantically honest. Indices refer to the
  planner's action list; `sanitizePlan` rewrites (extension-URL →
  vpn_connect, duplicate connect-act drop) can shift later indices
  in VPN plans.

### 3. Verification holes closed
- Empty extraction fails `non_empty`: `{"extraction":""}`,
  whitespace, `{}`, `[]`, all-empty objects (`isEmptyValue`; 0 and
  false are real values).
- Click/act without planner verify: default is now
  `observable_effect` — PASS only if URL/title/visible content/
  element state changed vs the before-probe; otherwise UNVERIFIED
  (recorded, plan continues, final status capped at PARTIAL, action
  never re-executed). `page_alive` alone no longer passes a click.
- SUCCESS requires >=1 verified required action; done-only and
  all-non-critical plans cannot be SUCCESS; failed non-critical
  actions and UNVERIFIED effects cap at PARTIAL.
- Verify-retry never re-executes non-idempotent actions
  (`isNonIdempotentAction`: all `act`; click labels matching
  submit/post/publish/send/share/save/delete/remove/pay/buy/
  checkout/confirm/create/upload; `type` values containing Enter).
  Retries for those re-probe only. Idempotent actions
  (navigate/scroll/wait/read/extract/decision/tabs/vpn_connect)
  re-execute as before.

## Portal: Close profile button (2026-12-31, fixed same day)

Each profile row has a **Close** button next to Open, enabled for
every detected-open profile except while an agent run is active/queued
on it or a close is in flight (`src/closeLogic.js` decision logic,
`src/closeProfile.js` verified orchestration). First version refused
shared-main-Chrome profiles, which disabled every button in the
normal case (several profiles open in normal Chrome); that refusal
design was removed.

- **Automation instance** (agent left it open): graceful CDP
  `Browser.close` via the launcher dir's `DevToolsActivePort`;
  fallback terminates only PIDs whose `--user-data-dir` exactly
  equals that profile's launcher dir (exact match — "Profile 2"
  never matches "Profile 20"). Verified by polling until the
  automation process is gone. If the profile is also open in normal
  Chrome, that window is closed too (below).
- **Main Chrome, sole open profile and that Chrome instance was
  launched for this profile**: graceful close of the main browser
  process by PID (WM_CLOSE/SIGTERM, never force), verified against
  open-profile detection. State is re-checked immediately before
  signalling.
- **Main Chrome with other profiles open** (shared process): close
  ONLY this profile's window(s) by handle. Windows are enumerated
  (HWND/PID/title/class/AppUserModelID) with toolbar-button
  accessibility names via UI Automation; a window is claimed only on
  an exact match — the AppUserModelID's profile directory
  (`Chrome.UserData.Profile N`, strongest signal), or a unique
  profile-name/signed-in-name/email match in the title's profile
  segment or the avatar button name — with no other profile matching
  the same window and no appId contradiction. WM_CLOSE goes to those
  handles only (re-verified PID+class first); the shared process is
  never signalled and nothing is killed by image name. Duplicate
  profile names or no confident match: nothing closes, FAILED is
  reported with the full window inventory in the log for diagnosis.
- **Silent-no-op fix (2026-12-31, user screen recording)**: Close was
  enabled and responsive but never closed anything and the failure
  sat in the below-the-fold log. Likely causes: window titles carry
  no profile segment on his setup, and the bounded BFS (depth 5 /
  600 elements) never reached the avatar button. Now: AppUserModelID
  identification in pass 1; toolbar scan is a pruned DFS (depth 10,
  skips Document/TabItem subtrees, wider band); zero-window and
  enumeration-script errors are distinct loud failures; the result
  shows in a banner above the profile list; every attempt (raw
  enumeration, match decision, verification) is appended to
  `close-diagnostics.log` in userData, path shown in the banner.
- **Agent running/queued on the profile**: Close disabled (stop the
  run first) rather than yanking the browser mid-run.
- Every attempt logs requested/inventory/method/verified-or-failed
  in the log panel; a still-open profile after the bounded wait is
  reported as FAILED, never claimed closed. Open re-enables once
  detection says the profile is closed.
- **Freeze fix (2026-12-31, user screenshot "Chrome Profiles (Not
  Responding)", two rows stuck on "Closing…")**: the close path used
  synchronous `execFileSync` PowerShell/UIA enumeration on the
  Electron main process, and the UIA scan used `FindAll Descendants`
  per window (forcing Chrome to build each page's whole accessibility
  tree). Now: every close-path OS call is async with a hard timeout +
  kill (`runCommand` in `src/profiles.js`); window identification is
  titles-first with the toolbar-button UIA scan only as a bounded
  fallback (BFS depth/element/time budgets, partial results returned,
  title-only fallback logged); each stage logs live as it starts; the
  whole close has a 45s hard deadline that aborts with FAILED naming
  the stage; one close at a time globally (a second Close click is
  ignored with a log line); `get-state` detection is async + deduped
  so polling cannot freeze the UI either. Regression tests:
  `test/closeFreeze.test.js`.
- Not live-verified agent-side: the Windows UIA enumeration and
  WM_CLOSE delivery are unit-tested decision logic behind injected
  deps; the user's machine run is the proof.
- **Live-proven single Close (2026-12-31 user recording)**: USA12
  closed after ~14s of "Closing…", USA14 after ~21s, USA15 stayed
  open, app responsive throughout. Per-close latency is dominated
  by enumeration/toolbar scan + verification polling.
- **Batch Open / Batch Close (2026-12-31, user request)**
  (`src/batchProfiles.js`, tests `test/batch.test.js`): checkbox per
  row + Select all (search-filter-respecting) / Clear / selected
  count in a bar above the list; selection survives polling
  re-renders and is pruned to listed profiles (removed excluded,
  also re-checked in main). Batch Open launches selected closed
  profiles sequentially with ~1s stagger, skips already-open, and
  verifies each detected-open within a 15s per-profile timeout
  (real detection, not session grace) — a timeout is a named
  failure and the batch continues. Batch Close does NOT loop the
  single-close path (14–21s × N): classify once, ONE enumeration
  (titles/appId), at most ONE bounded toolbar-button pass for all
  still-unidentified profiles, exact-match identification for every
  selected profile, one WM_CLOSE call for all matched handles, one
  verification polling loop; automation instances close via CDP
  (targeted-terminate fallback as single close); already-closed
  and agent-running profiles are skipped with reasons; unidentified
  profiles fail named and nothing closes for them. Stop Batch takes
  effect between profiles/phases (before WM_CLOSE is sent, nothing
  closes), remainder reported not attempted. One batch at a time;
  single Open/Close during a batch (and batch during a single
  close) are ignored with a log line. Summary banner + log with
  counts and named failures; batch-close attempts append to
  `close-diagnostics.log` like single close.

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

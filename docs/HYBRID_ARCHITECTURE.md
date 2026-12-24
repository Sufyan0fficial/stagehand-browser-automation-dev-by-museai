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

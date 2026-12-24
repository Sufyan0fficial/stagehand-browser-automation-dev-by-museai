// Hybrid execution pure logic: structured action schema, planner-once
// plan parsing, GLOBAL locator cache, workflow record/replay variables,
// per-profile queue admission, API usage tracking. No Electron/Stagehand
// imports — unit-testable with plain node.
//
// Tiers: 0 = Playwright/deterministic + cached locator (free),
//        1 = Stagehand observe/act/extract (1 AI call),
//        2 = Gemini decision (1 AI call).

export const ACTION_TYPES = [
  "navigate", "scroll", "click", "type", "wait", "read", "screenshot",
  "act", "extract", "decision", "need_user", "done",
];
// Actions Playwright/deterministic executor can do with no AI call.
export const TIER0_TYPES = ["navigate", "scroll", "click", "type", "wait", "read", "screenshot"];

export function normalizeAction(raw = {}) {
  const type = String(raw.type || raw.action || "").toLowerCase()
    .replace("goto", "navigate").replace("fill", "type");
  if (!ACTION_TYPES.includes(type)) return null;
  const s = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  return {
    type,
    url: s(raw.url),
    selector: s(raw.selector),
    role: s(raw.role),
    name: s(raw.name || raw.label),
    value: s(raw.value ?? raw.text),
    instruction: s(raw.instruction),
    question: s(raw.question || raw.instruction),
    direction: s(raw.direction) || "down",
    amount: Number(raw.amount) || 600,
    ms: Math.min(60000, Math.max(0, Number(raw.ms) || 1000)),
    reason: s(raw.reason),
    output: s(raw.output),
    summary: s(raw.summary),
    message: s(raw.message),
  };
}

/** Parse planner-once reply: {"actions":[...]} or a bare array. */
export function parsePlan(text) {
  if (!text) return null;
  const match = String(text).match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!match) return null;
  let obj;
  try { obj = JSON.parse(match[0]); } catch { return null; }
  const list = Array.isArray(obj) ? obj : obj.actions;
  if (!Array.isArray(list) || !list.length) return null;
  const actions = list.map(normalizeAction).filter(Boolean);
  return actions.length ? actions : null;
}

export function buildPlanPrompt({ instruction, profile, fields, page }) {
  const context = [
    fields?.location ? `Profile location: ${fields.location}` : "",
    fields?.note ? `Profile note: ${fields.note}` : "",
  ].filter(Boolean).join("\n");
  return [
    "You are the planner for a hybrid browser-automation system.",
    "Convert the task into a structured plan ONCE. Reply ONLY JSON: {\"actions\":[...]}",
    "Prefer deterministic actions (no AI needed at run time):",
    '{"type":"navigate","url":"https://..."}',
    '{"type":"click","role":"button","name":"exact visible label"} or {"type":"click","selector":"css"}',
    '{"type":"type","role":"textbox","name":"field label","value":"text"} or selector instead of role/name',
    '{"type":"scroll","direction":"down","amount":600} {"type":"wait","ms":1000}',
    '{"type":"read","selector":"css or empty for page text"} {"type":"screenshot"}',
    "Use AI actions ONLY when the page structure is unknown or a judgement is needed:",
    '{"type":"act","instruction":"one concrete UI action"} — Stagehand finds the element',
    '{"type":"extract","instruction":"data to read"}',
    '{"type":"decision","question":"what to decide from page content"}',
    '{"type":"need_user","message":"CAPTCHA/OTP/2FA/password the user must do"}',
    '{"type":"done","output":"result if asked, else empty","summary":"what was accomplished"}',
    "End with done. Never invent credentials/data not in the task.",
    "The user fully approved this assigned task; never ask approval.",
    "",
    `TASK: ${instruction}`,
    context ? `CONTEXT:\n${context}` : "",
    `CURRENT PAGE: ${page?.url || "about:blank"} TITLE: ${page?.title || ""}`,
    `PAGE TEXT:\n${(page?.text || "").slice(0, 3000)}`,
  ].filter(Boolean).join("\n");
}

// ---- GLOBAL locator cache (shared across ALL profiles) ----
export function originOf(url) {
  try { return new URL(url).origin; } catch { return ""; }
}
export function locatorKey(origin, role, name) {
  return [origin || "", String(role || "").toLowerCase().trim(),
    String(name || "").toLowerCase().replace(/\s+/g, " ").trim()].join("|");
}
/** Insert/update a locator as trial (or keep confirmed). Immutable. */
export function cachePut(cache, { origin, role, name, selector }, now = Date.now()) {
  if (!selector || !name) return cache || {};
  const key = locatorKey(origin, role, name);
  const prev = (cache || {})[key];
  return {
    ...(cache || {}),
    [key]: {
      origin, role: role || "", name, selector,
      status: prev?.status === "confirmed" && prev.selector === selector ? "confirmed" : "trial",
      success: prev?.success || 0, fail: prev?.fail || 0,
      lastVerified: prev?.lastVerified || 0, updatedAt: now,
      prevSelector: prev && prev.selector !== selector ? prev.selector : prev?.prevSelector || "",
    },
  };
}
/** Record a reuse outcome; 1 success confirms a trial locator. */
export function cacheRecord(cache, key, ok, now = Date.now()) {
  const entry = (cache || {})[key];
  if (!entry) return cache || {};
  const next = { ...entry, updatedAt: now };
  if (ok) {
    next.success = (entry.success || 0) + 1;
    next.status = "confirmed";
    next.lastVerified = now;
  } else {
    next.fail = (entry.fail || 0) + 1;
    // Roll back to previous selector if a trial replacement failed.
    if (entry.status === "trial" && entry.prevSelector) {
      next.selector = entry.prevSelector;
      next.prevSelector = "";
      next.status = "confirmed";
    }
  }
  return { ...(cache || {}), [key]: next };
}
export function cacheStats(cache) {
  const entries = Object.values(cache || {});
  return {
    total: entries.length,
    confirmed: entries.filter((e) => e.status === "confirmed").length,
    trial: entries.filter((e) => e.status !== "confirmed").length,
    success: entries.reduce((a, e) => a + (e.success || 0), 0),
    fail: entries.reduce((a, e) => a + (e.fail || 0), 0),
  };
}

// ---- Workflow recording / replay ----
export function workflowIdFor(instruction) {
  let h = 0;
  for (const c of String(instruction || "")) h = ((h << 5) - h + c.charCodeAt(0)) | 0;
  return `wf-${Math.abs(h).toString(36)}`;
}
export function makeWorkflow({ instruction, actions, now = Date.now() }) {
  return {
    id: workflowIdFor(instruction),
    name: String(instruction || "Workflow").slice(0, 80),
    instruction: String(instruction || ""),
    actions: (actions || []).map(normalizeAction).filter(Boolean),
    createdAt: now, updatedAt: now, replays: 0,
  };
}
/** Replace {{var}} placeholders in action string fields. */
export function substituteVariables(actions, variables = {}) {
  const sub = (v) => typeof v === "string"
    ? v.replace(/\{\{(\w+)\}\}/g, (m, k) => variables[k] ?? m) : v;
  return (actions || []).map((a) => Object.fromEntries(
    Object.entries(a).map(([k, v]) => [k, sub(v)])));
}
export function workflowVariables(actions) {
  const vars = new Set();
  for (const a of actions || [])
    for (const v of Object.values(a))
      if (typeof v === "string")
        for (const m of v.matchAll(/\{\{(\w+)\}\}/g)) vars.add(m[1]);
  return [...vars];
}

// ---- Per-profile queue admission ----
export const MAX_PARALLEL_PROFILES = 2;
/** running: array of profileDirs currently running. */
export function admission(running, profileDir, maxParallel = MAX_PARALLEL_PROFILES) {
  if ((running || []).includes(profileDir)) return "queue-same-profile";
  if ((running || []).length >= maxParallel) return "queue-full";
  return "run";
}

// ---- API usage tracking ----
export function createUsageTracker() {
  const usage = { calls: 0, byTier: { 0: 0, 1: 0, 2: 0 }, byModel: {}, tier0Actions: 0 };
  return {
    usage,
    aiCall(tier, model) {
      usage.calls += 1;
      usage.byTier[tier] = (usage.byTier[tier] || 0) + 1;
      if (model) usage.byModel[model] = (usage.byModel[model] || 0) + 1;
    },
    tier0() { usage.tier0Actions += 1; usage.byTier[0] += 1; },
    // Each Tier-0 action would have cost ~2 calls in the old loop
    // (planner + act); planner-once saves the rest. Estimate only.
    savedEstimate() { return usage.tier0Actions * 2; },
    summary() {
      return `API calls: ${usage.calls} (Tier1 Stagehand: ${usage.byTier[1] || 0}, ` +
        `Tier2 Gemini: ${usage.byTier[2] || 0}) · Tier0 free actions: ${usage.tier0Actions} ` +
        `· est. calls saved vs old loop: ~${this.savedEstimate()}`;
    },
  };
}

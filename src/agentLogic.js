// Pure logic for the AI task agent: instruction resolution, per-profile
// field normalization, planner prompt/response handling. No Electron or
// Stagehand imports here so it can be unit-tested with plain node.

/**
 * Which instruction runs for a profile?
 * Per-profile instruction (if set) wins; otherwise the global one.
 * Returns { instruction, source: "profile" | "global" | "none" }.
 */
// Max agent steps: a safety brake only — if the planner loops forever
// (same action repeated, page never changes), every step burns 2+ Gemini
// API calls, so an unbounded run can eat the whole daily free quota.
// Default 100 (was 25; user hit it mid-task 2026-12-25). The user can
// raise it up to 1000 in the AI panel, or set 0 = unlimited (warning in
// UI: only Stop / quota exhaustion will end such a run).
export const DEFAULT_AGENT_MAX_STEPS = 100;
export const MAX_AGENT_MAX_STEPS = 1000;

/** Normalize a max-steps value: 0 = unlimited, else clamp 1..1000. */
export function normalizeMaxSteps(raw) {
  if (raw === 0 || raw === "0") return 0; // explicit unlimited
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_AGENT_MAX_STEPS;
  return Math.min(MAX_AGENT_MAX_STEPS, n);
}

export function resolveInstruction(globalInstruction, profileInstruction) {
  const perProfile = String(profileInstruction || "").trim();
  if (perProfile) return { instruction: perProfile, source: "profile" };
  const global = String(globalInstruction || "").trim();
  if (global) return { instruction: global, source: "global" };
  return { instruction: "", source: "none" };
}

/** Normalize the editable per-profile fields to a stable shape. */
export function normalizeProfileFields(raw = {}) {
  return {
    location: String(raw.location || "").trim(),
    primaryLocation: raw.primaryLocation === true,
    note: String(raw.note || "").trim(),
    instruction: String(raw.instruction || "").trim(),
  };
}

/** Merge a fields patch into the stored profileFields map (immutable). */
export function applyProfileFields(profileFields, profileDir, patch) {
  const next = { ...(profileFields || {}) };
  next[profileDir] = normalizeProfileFields({
    ...(next[profileDir] || {}),
    ...(patch || {}),
  });
  return next;
}

// NOTE: No approval gating. The user assigning a task (global or
// per-profile) is full approval for every action inside that task —
// scroll, submit, send, post, etc. The agent executes autonomously.
// The only pause is need_user for CAPTCHA/OTP/2FA/password, which the
// user must do manually; that is not an approval prompt.

export function buildPlannerPrompt({ instruction, profile, fields, history, page }) {
  const context = [
    fields?.location ? `Profile location: ${fields.location}` : "",
    fields?.note ? `Profile note: ${fields.note}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return [
    "You are an autonomous browser agent operating a real Chrome profile for the user.",
    "Complete the task by choosing ONE next action at a time. Reply with ONLY a JSON object, no markdown.",
    "",
    `TASK: ${instruction}`,
    context ? `\nCONTEXT:\n${context}` : "",
    `\nCURRENT PAGE: ${page?.url || "about:blank"}`,
    `TITLE: ${page?.title || ""}`,
    `PAGE TEXT (truncated):\n${(page?.text || "").slice(0, 4000)}`,
    history?.length
      ? `\nACTIONS ALREADY DONE:\n${history.map((h, i) => `${i + 1}. ${h}`).join("\n")}`
      : "",
    "",
    "Choose exactly one action:",
    '{"action":"vpn_connect","location":"region/city if named, else empty","reason":"..."} — connect PIA VPN deterministically (router detects the real installed extension, clicks connect, verifies). Use this FIRST whenever the task mentions VPN/PIA. NEVER goto a chrome-extension:// URL and NEVER invent an extension ID.',
    '{"action":"goto","url":"https://...","reason":"..."} — open a website (reuses an existing tab for the same site)',
    '{"action":"scroll","direction":"down","amount":600,"reason":"..."} — scroll the current page deterministically; movement is verified, never use act for scrolling',
    '{"action":"act","instruction":"click the Login button / type X into the email field","reason":"..."} — one concrete UI action on the current page',
    '{"action":"extract","instruction":"what data to read from this page","saveAs":"key","reason":"..."} — read data from the page and save it to workflow state as {{state.key}}',
    '{"action":"need_user","message":"what the user must do manually (CAPTCHA, OTP, 2FA, password)","reason":"..."} — pause for the user',
    '{"action":"done","output":"result text if the task asked for output, otherwise empty string","summary":"what was accomplished","reason":"..."} — task complete',
    "",
    "Rules: Perform the actions the task requires even if it asks for no output.",
    "The user has fully approved this assigned task: never ask for approval or confirmation for any action inside it (scrolling, submitting, sending, posting, etc.). Just do it.",
    "CONDITIONS ARE HARD GATES: if the task says do not proceed / stop / only continue if some condition holds (e.g. VPN location must not be Pakistan before opening Facebook) and the current page/history shows the condition FAILS, reply done immediately with a summary saying the gate failed — never continue to the next part of the task.",
    "If a CAPTCHA, OTP, 2FA or login password is required and not provided in the task, use need_user.",
    "Never invent credentials or personal data not given in the task/context.",
    "If the task is already complete, reply done immediately.",
  ]
    .filter(Boolean)
    .join("\n");
}

/** Parse the planner's reply into a validated action object (or null). */
export function parsePlannerResponse(text) {
  if (!text) return null;
  let raw = String(text).trim();
  // Tolerate markdown fences / surrounding prose.
  const match = raw.match(/\{[\s\S]*\}/);
  if (match) raw = match[0];
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return null;
  }
  const action = String(obj.action || "").toLowerCase();
  if (!["goto", "act", "extract", "need_user", "done", "vpn_connect", "scroll"].includes(action)) {
    return null;
  }
  return {
    action,
    url: typeof obj.url === "string" ? obj.url : "",
    direction: obj.direction === "up" ? "up" : "down",
    amount: Number(obj.amount) || 600,
    saveAs: typeof obj.saveAs === "string" ? obj.saveAs : "",
    instruction: typeof obj.instruction === "string" ? obj.instruction : "",
    message: typeof obj.message === "string" ? obj.message : "",
    output: typeof obj.output === "string" ? obj.output : "",
    summary: typeof obj.summary === "string" ? obj.summary : "",
    reason: typeof obj.reason === "string" ? obj.reason : "",
    location: typeof obj.location === "string" ? obj.location : "",
  };
}

// ---- Gemini model catalogue (grouped for the settings dropdown) ----
// Free-tier quotas are per Google Cloud project (not per key) and reset
// at midnight Pacific. Numbers below are from the user's own AI Studio
// rate-limit page (2026-12-25) — Google does not publish one fixed
// table, so treat them as this project's current limits, not a promise:
//   Gemini 3.5 Flash Lite  15 RPM / 500 RPD
//   Gemini 3.1 Flash Lite  15 RPM / 500 RPD
//   Gemini 2.5 Flash Lite  10 RPM /  20 RPD  (older lite, low quota!)
//   Gemini 3.8/3.6/3 Flash, Helium, Hydrogen  5 RPM / 20 RPD
//   Gemini 2.0 Flash, 2.0 Flash Lite, 3.1 Pro  0 / 0 (no free quota)
// The agent makes 2+ calls per step (planner + Stagehand act/extract),
// so a 20/day model can burn its whole free quota in one task — only
// the 500/day Flash-Lite models are practical on a free API key.
export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
export const GEMINI_MODEL_GROUPS = [
  {
    label: "Free tier friendly — 500 requests/day (recommended for free API key)",
    models: [
      { id: "gemini-3.5-flash-lite", label: "gemini-3.5-flash-lite — 15/min, 500/day free (recommended)" },
      { id: "gemini-3.1-flash-lite", label: "gemini-3.1-flash-lite — 15/min, 500/day free" },
    ],
  },
  {
    label: "Low free quota — sirf 20 requests/day (ek task mein khatam ho sakta hai)",
    models: [
      { id: "gemini-3.8-flash", label: "gemini-3.8-flash — 5/min, 20/day free" },
      { id: "gemini-3.6-flash", label: "gemini-3.6-flash — 5/min, 20/day free" },
      { id: "gemini-3-flash-preview", label: "gemini-3-flash-preview — 5/min, 20/day free (preview)" },
      { id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite — 10/min, sirf 20/day free ⚠" },
      { id: "gemini-3.5-flash", label: "gemini-3.5-flash — Flash class, ~20/day free" },
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash — balanced, low free quota" },
    ],
  },
  {
    label: "Pro / paid — no free quota (0/day on free tier)",
    models: [
      { id: "gemini-2.5-pro", label: "gemini-2.5-pro — smartest, paid / very low free quota" },
      { id: "gemini-3.1-pro-preview", label: "gemini-3.1-pro-preview — 0/day free, paid only" },
      { id: "gemini-2.0-flash", label: "gemini-2.0-flash — 0/day free, paid only" },
      { id: "gemini-2.0-flash-lite", label: "gemini-2.0-flash-lite — 0/day free, paid only" },
    ],
  },
];
export const KNOWN_GEMINI_MODELS = GEMINI_MODEL_GROUPS.flatMap((g) =>
  g.models.map((m) => m.id)
);

// ---- Auto-fallback on quota (429 / RESOURCE_EXHAUSTED) ----
// Quota is per model AND per Google Cloud project, so when one model
// hits its limit the agent can keep working on the next model, and
// when every model is exhausted on one API key it can restart the
// chain on the next key (extra keys only help if they belong to a
// different project/account — same-project keys share one quota).
// Chain order: highest free quota first, then lower (user's AI Studio
// table, 2026-12-25). Only usable text models are in the chain.
export const GEMINI_FALLBACK_CHAIN = [
  { id: "gemini-3.5-flash-lite", rpd: 500 },
  { id: "gemini-3.1-flash-lite", rpd: 500 },
  { id: "gemini-3.8-flash", rpd: 20 },
  { id: "gemini-3.6-flash", rpd: 20 },
  { id: "gemini-3-flash-preview", rpd: 20 },
  { id: "gemini-2.5-flash-lite", rpd: 20 },
];

/**
 * Ordered model list for one key: start at the user-selected model,
 * then fall back downward through the chain. A selected model that is
 * not in the chain (custom / paid) is tried first, then the full
 * chain follows. Never wraps back up to a higher model the user
 * deliberately skipped.
 */
export function buildFallbackChain(selectedModel) {
  const chain = GEMINI_FALLBACK_CHAIN.map((m) => m.id);
  const selected = String(selectedModel || "").trim();
  if (!selected) return chain;
  const idx = chain.indexOf(selected);
  if (idx >= 0) return chain.slice(idx);
  return [selected, ...chain];
}

/** Is this error a Gemini quota / rate-limit rejection? */
export function isQuotaError(err) {
  if (!err) return false;
  if (err.status === 429 || err.code === 429) return true;
  const msg = String(err.message || err);
  return /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(msg);
}

/**
 * Is this a transient Gemini service error (503 high demand, 500,
 * UNAVAILABLE, overloaded)? These are temporary and model-specific:
 * retrying after a short wait and/or switching model usually works,
 * unlike quota (429) where the model is done for the day. A 503 must
 * never kill the run outright (user hit exactly this 2026-12-25).
 */
export function isTransientError(err) {
  if (!err) return false;
  const status = err.status ?? err.code;
  if ([500, 502, 503, 504].includes(status)) return true;
  const msg = String(err.message || err);
  return /\b(500|502|503|504)\b|UNAVAILABLE|high demand|overloaded|temporarily unavailable|internal error|try again later/i.test(msg);
}

/** Backoff waits (ms) for consecutive transient failures. */
export const TRANSIENT_BACKOFF_MS = [5000, 15000, 30000];

/**
 * What to do on the Nth consecutive transient failure (0-based)
 * within one operation: first wait 5s and retry the SAME model
 * (spikes are usually seconds long), then wait 15s / 30s and fall
 * back to the next model (then next key) — high demand is usually
 * specific to one model, so switching escapes it.
 * Returns { action: "retry-same" | "advance", delayMs }.
 */
export function transientRetryPlan(attempt) {
  const n = Math.max(0, Number(attempt) || 0);
  const delayMs = TRANSIENT_BACKOFF_MS[Math.min(n, TRANSIENT_BACKOFF_MS.length - 1)];
  return { action: n === 0 ? "retry-same" : "advance", delayMs };
}

/**
 * Pure fallback state machine over (apiKeyIndex, model).
 * current() -> { keyIndex, model }
 * advance() -> moves to the next model; when models run out on a key,
 * moves to the next key and restarts the model chain. Returns
 * { type: "model" | "key", keyIndex, model } or null when every
 * key × model combination is exhausted.
 */
export function createQuotaFallback({ selectedModel, keyCount = 1 } = {}) {
  const models = buildFallbackChain(selectedModel);
  const keys = Math.max(1, Number(keyCount) || 1);
  let keyIndex = 0;
  let modelIndex = 0;
  return {
    models,
    current: () => ({ keyIndex, model: models[modelIndex] }),
    advance() {
      if (modelIndex < models.length - 1) {
        modelIndex += 1;
        return { type: "model", keyIndex, model: models[modelIndex] };
      }
      if (keyIndex < keys - 1) {
        keyIndex += 1;
        modelIndex = 0;
        return { type: "key", keyIndex, model: models[modelIndex] };
      }
      return null;
    },
  };
}

/**
 * From Chrome process command lines, decide whether THIS profile is
 * already open in the user's normal Chrome (real User Data dir) and/or
 * in this app's isolated automation Chrome (launcher dir). Child
 * processes (--type=...) are ignored. Path comparison is
 * case/separator-insensitive for Windows.
 */
export function detectProfileChromeState(lines, { realUserDataDir, launcherDir, profileDir }) {
  const norm = (v) => String(v || "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const flag = (line, name) => {
    const m = line.match(new RegExp(`--${name}=(?:"([^"]+)"|(\S+))`));
    return m ? (m[1] || m[2] || "") : "";
  };
  let mainOpen = false;
  let launcherOpen = false;
  for (const line of lines || []) {
    if (!line || typeof line !== "string") continue;
    if (!/chrome|chromium/i.test(line)) continue;
    if (/--type=/.test(line)) continue;
    const udd = norm(flag(line, "user-data-dir"));
    if (!udd) continue;
    if (launcherDir && udd === norm(launcherDir)) launcherOpen = true;
    if (realUserDataDir && udd === norm(realUserDataDir)) {
      const dir = flag(line, "profile-directory");
      // No --profile-directory on the main instance usually means the
      // last-used/Default profile; only claim mainOpen when it matches
      // this profile explicitly, or when this profile is Default.
      if (dir === profileDir || (!dir && profileDir === "Default")) mainOpen = true;
    }
  }
  return { mainOpen, launcherOpen };
}

/** Reject if fn does not settle within ms (stuck act guard). */
export async function withTimeout(fn, ms, label = "action") {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(fn),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`${label} timed out after ${Math.round(ms / 1000)}s — action stuck tha, rok diya gaya (hang nahi hoga).`);
          e.actionTimeout = true;
          reject(e);
        }, ms);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

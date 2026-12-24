// Pure logic for the AI task agent: instruction resolution, per-profile
// field normalization, planner prompt/response handling. No Electron or
// Stagehand imports here so it can be unit-tested with plain node.

/**
 * Which instruction runs for a profile?
 * Per-profile instruction (if set) wins; otherwise the global one.
 * Returns { instruction, source: "profile" | "global" | "none" }.
 */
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

const DESTRUCTIVE_RE =
  /\b(submit|pay|payment|purchase|buy|checkout|delete|remove account|send|post|publish|confirm order|place order|transfer|withdraw)\b/i;

/** Heuristic: does this planned action need user approval first? */
export function needsApproval(actionText) {
  return DESTRUCTIVE_RE.test(String(actionText || ""));
}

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
    '{"action":"goto","url":"https://...","reason":"..."} — open a website',
    '{"action":"act","instruction":"click the Login button / type X into the email field","reason":"..."} — one concrete UI action on the current page',
    '{"action":"extract","instruction":"what data to read from this page","reason":"..."} — read data from the page',
    '{"action":"need_user","message":"what the user must do manually (CAPTCHA, OTP, 2FA, password)","reason":"..."} — pause for the user',
    '{"action":"done","output":"result text if the task asked for output, otherwise empty string","summary":"what was accomplished","reason":"..."} — task complete',
    "",
    "Rules: Perform the actions the task requires even if it asks for no output.",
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
  if (!["goto", "act", "extract", "need_user", "done"].includes(action)) {
    return null;
  }
  return {
    action,
    url: typeof obj.url === "string" ? obj.url : "",
    instruction: typeof obj.instruction === "string" ? obj.instruction : "",
    message: typeof obj.message === "string" ? obj.message : "",
    output: typeof obj.output === "string" ? obj.output : "",
    summary: typeof obj.summary === "string" ? obj.summary : "",
    reason: typeof obj.reason === "string" ? obj.reason : "",
  };
}

// ---- Gemini model catalogue (grouped for the settings dropdown) ----
// Free-tier quotas are per Google Cloud project (not per key), reset at
// midnight Pacific, and Google does not publish exact free numbers for
// most text models — AI Studio's rate-limit page shows the project's
// live limits. Flash-Lite models consistently get the highest free
// quota, so they are the recommended default for a free API key: the
// agent makes 2+ calls per step (planner + Stagehand act/extract), so
// quota burns fast on Flash/Pro.
export const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-lite";
export const GEMINI_MODEL_GROUPS = [
  {
    label: "Free tier friendly — recommended for free API key (highest free quota, limit late lagti hai)",
    models: [
      { id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite — best free quota, fast (recommended)" },
      { id: "gemini-3.1-flash-lite", label: "gemini-3.1-flash-lite — newer lite, high free quota" },
      { id: "gemini-2.0-flash-lite", label: "gemini-2.0-flash-lite — older lite, high free quota" },
      { id: "gemini-2.0-flash", label: "gemini-2.0-flash — older flash" },
    ],
  },
  {
    label: "Balanced — smarter, but free quota khatam jaldi hota hai",
    models: [
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash — balanced" },
      { id: "gemini-3-flash-preview", label: "gemini-3-flash-preview — newer flash (preview)" },
      { id: "gemini-3.5-flash", label: "gemini-3.5-flash — newer flash" },
    ],
  },
  {
    label: "Pro / paid — low or no free quota",
    models: [
      { id: "gemini-2.5-pro", label: "gemini-2.5-pro — smartest, very low free quota" },
      { id: "gemini-3.1-pro-preview", label: "gemini-3.1-pro-preview — pro preview, paid" },
    ],
  },
];
export const KNOWN_GEMINI_MODELS = GEMINI_MODEL_GROUPS.flatMap((g) =>
  g.models.map((m) => m.id)
);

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

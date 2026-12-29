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
  "act", "extract", "decision", "need_user", "done", "vpn_connect", "new_tab", "switch_tab",
];
// Actions Playwright/deterministic executor can do with no AI call.
export const TIER0_TYPES = ["navigate", "scroll", "click", "type", "wait", "read", "screenshot", "vpn_connect", "new_tab", "switch_tab"];

// Decision gates: a decision action is NOT just a question whose
// answer gets logged — it controls the plan. Schema:
// {type:"decision", question, expect:"yes",
//  onPass:"continue"|{action:"goto_step",step:N},
//  onFail:"stop"|{action:"retry_from_step",step:N,maxRetries:2},
//  failMessage:"..."}
// `expect` is the answer that allows the plan to proceed. onFail
// defaults to "stop": a failed gate must never silently continue
// (2026-12-25: "VPN not connected -> do not proceed to Facebook" was
// decided correctly, then the linear router proceeded anyway).
function parseBranch(spec, fallbackAction) {
  if (spec == null || spec === "") return { action: fallbackAction, step: 0, maxRetries: null };
  if (typeof spec === "object") {
    const a = String(spec.action || spec.type || fallbackAction).toLowerCase();
    return {
      action: a.includes("retry") ? "retry" : a.includes("goto") ? "goto" : a,
      step: Math.max(0, Math.floor(Number(spec.step ?? spec.gotoStep ?? spec.retryFromStep) || 0)),
      maxRetries: spec.maxRetries == null ? null : Number(spec.maxRetries),
    };
  }
  const a = String(spec).toLowerCase().trim();
  if (a === "continue" || a === "proceed") return { action: "continue", step: 0, maxRetries: null };
  if (a === "stop" || a === "abort" || a === "halt") return { action: "stop", step: 0, maxRetries: null };
  if (a.includes("retry")) return { action: "retry", step: 0, maxRetries: null };
  if (a.includes("goto")) return { action: "goto", step: 0, maxRetries: null };
  return { action: fallbackAction, step: 0, maxRetries: null };
}

export function normalizeAction(raw = {}) {
  const type = String(raw.type || raw.action || "").toLowerCase()
    .replace("goto", "navigate").replace("fill", "type");
  if (!ACTION_TYPES.includes(type)) return null;
  const s = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  // Accept both planner shape (onFail:{...}) and our own recorded
  // flat shape (onFailAction/onFailStep) so workflow replay keeps gates.
  const onPass = parseBranch(raw.onPass ?? raw.on_pass ??
    (raw.onPassAction ? { action: raw.onPassAction, step: raw.onPassStep } : undefined), "continue");
  const onFail = parseBranch(raw.onFail ?? raw.on_fail ??
    (raw.onFailAction ? { action: raw.onFailAction, step: raw.onFailStep } : undefined), "stop");
  const failStep = onFail.step ||
    Math.max(0, Math.floor(Number(raw.retryFromStep ?? raw.retry_from_step ?? raw.gotoStep ?? raw.goto_step) || 0));
  const passStep = onPass.step ||
    Math.max(0, Math.floor(Number(raw.onPassStep ?? raw.passStep) || 0));
  const retriesRaw = raw.maxRetries ?? raw.max_retries ?? onFail.maxRetries;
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
    location: s(raw.location || raw.region),
    // Gate fields (decision actions; harmless defaults elsewhere).
    expect: s(raw.expect ?? raw.expected),
    onPassAction: onPass.action,
    onPassStep: passStep,
    onFailAction: onFail.action,
    onFailStep: failStep,
    failMessage: s(raw.failMessage ?? raw.fail_message),
    saveAs: s(raw.saveAs ?? raw.save_as ?? raw.key),
    // Explicit opt-out of the duplicate-tab guard: only when the plan
    // really needs a SECOND tab for the same origin.
    allowDuplicate: !!(raw.allowDuplicate ?? raw.allow_duplicate ?? raw.forceNewTab),
    critical: raw.critical !== false,
    verify: normalizeVerify(raw.verify),
    maxRetries: Math.min(5, Math.max(0,
      retriesRaw == null || !Number.isFinite(Number(retriesRaw)) ? 2 : Math.floor(Number(retriesRaw)))),
  };
}


// ---- Verification gates (execution != completion) ----
// An action returning without throwing is NOT success. Every action
// carries a completion condition (`verify`), auto-derived when the
// planner omits it, checked deterministically against a DOM probe.
export function normalizeVerify(raw) {
  if (!raw || typeof raw !== "object") return null;
  const s = (v) => (typeof v === "string" ? v : v == null ? "" : String(v));
  const v = {
    kind: s(raw.kind || raw.type).toLowerCase(),
    urlIncludes: s(raw.urlIncludes ?? raw.url_contains ?? raw.url),
    textIncludes: s(raw.textIncludes ?? raw.text_contains ?? raw.text),
    selector: s(raw.selector),
    selectorTextIncludes: s(raw.selectorTextIncludes ?? raw.selector_text),
    valueEquals: raw.valueEquals ?? raw.value_equals ?? raw.value,
    minCount: Number(raw.minCount ?? raw.min_count) || 0,
    enabled: raw.enabled == null ? null : !!raw.enabled,
    nonEmpty: !!raw.nonEmpty,
    direction: s(raw.direction),
  };
  if (v.valueEquals != null) v.valueEquals = String(v.valueEquals);
  return Object.values(v).some((x) => x !== "" && x !== 0 && x !== null && x !== false) ? v : null;
}
/** Default completion condition per action type. */
export function defaultVerify(action) {
  const a = action || {};
  switch (a.type) {
    case "navigate": case "new_tab": {
      let host = ""; try { host = new URL(a.url).hostname; } catch {}
      return host ? { kind: "url", urlIncludes: host } : { kind: "page_loaded" };
    }
    case "type": return { kind: "input_value", selector: a.selector || "", valueEquals: a.value ?? "" };
    case "scroll": return { kind: "scroll_changed", direction: a.direction || "down" };
    case "click": case "act":
      // Clicks need a specified effect. Without a planner verify we
      // require an OBSERVABLE effect (URL/title/visible-content/
      // element-state change vs the before-probe); page_alive alone
      // was a false-PASS hole (assessment 2026-12-30 §8). No effect
      // observed => UNVERIFIED, final status capped at PARTIAL.
      return a.verify || { kind: "observable_effect" };
    case "extract": case "read": return { kind: "non_empty", nonEmpty: true };
    case "decision": return { kind: "non_empty", nonEmpty: true };
    case "vpn_connect": return { kind: "vpn_connected" };
    case "wait": case "screenshot": case "need_user": case "switch_tab":
      return { kind: "page_alive" };
    default: return { kind: "page_alive" };
  }
}
export function verifyFor(action) {
  const v = normalizeVerify(action?.verify);
  if (action?.type === "scroll") {
    // A scroll is verified by MOVEMENT (position/content change),
    // never by search-results conditions. The planner sometimes
    // attaches a search verify ({selector, minCount}) to a scroll
    // step; evaluateVerification ANDs every field present, so a
    // scroll that moved 0 -> 968 with visible content changed was
    // failed by "results count >= 1 (actual: 0)" on a page with no
    // results collection (live false-negative, 2026-12-30). Strip
    // results-count conditions from scroll verifies and record them
    // as ignored so the evidence log says so explicitly. The
    // selector is stripped only when it arrived as part of that
    // search-results pattern (with minCount); a lone selector on a
    // scroll (scroll-until-visible) is kept. Results-count checks
    // stay fully in force for search/extract actions.
    const base = v ? { ...v } : {};
    const ignored = [];
    if (base.minCount) {
      ignored.push(`results count >= ${base.minCount}`);
      base.minCount = 0;
      if (base.selector) {
        ignored.push(`results selector "${base.selector}"`);
        base.selector = "";
      }
    }
    return { ...base, kind: "scroll_changed",
      direction: base.direction || action.direction || "down",
      ...(ignored.length ? { ignoredConditions: ignored } : {}) };
  }
  if (!v) return defaultVerify(action);
  return v;
}

/**
 * Did a scroll actually move? Movement = scrollY delta in the
 * requested direction, or a change in the VISIBLE content sample
 * (probe.visibleText — text actually in the viewport, not the page
 * header, which never changes on scroll). Returns {moved, delta}.
 */
export function scrollMovement(before = {}, after = {}, direction = "down") {
  const delta = (Number(after.scrollY) || 0) - (Number(before.scrollY) || 0);
  const wantSign = direction === "up" ? -1 : 1;
  const positionMoved = delta !== 0 && Math.sign(delta) === wantSign;
  const visBefore = String(before.visibleText || "").trim();
  const visAfter = String(after.visibleText || "").trim();
  const contentMoved = !!visBefore && !!visAfter && visBefore !== visAfter;
  return { moved: positionMoved || contentMoved, delta, positionMoved, contentMoved };
}

/**
 * Normalize a URL (or urlIncludes fragment) for comparison.
 * Equivalent spellings of the same resource must not false-fail
 * verification (2026-12-30 live log: planner expected
 * "Playwright_(software)", browser landed on
 * ".../wiki/Playwright(software)" — same page, raw includes failed
 * all retries and the run died at step 1). Normalization: percent-
 * decoding (repeated, malformed sequences left as-is), underscores
 * and spaces treated equivalently (dropped, so "Playwright_(x)",
 * "Playwright (x)", "Playwright%20(x)" and "Playwright(x)" match),
 * scheme/host lowercased, default ports and trailing slash dropped.
 * Genuinely different paths/hosts still differ after normalization.
 */
export function normalizeUrlForCompare(value) {
  let s = String(value ?? "").trim();
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(s);
      if (decoded === s) break;
      s = decoded;
    } catch { break; }
  }
  // Lowercase scheme + host when present; path stays case-sensitive.
  s = s.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^\/?#]+)/i,
    (m, scheme, host) => scheme.toLowerCase() +
      host.toLowerCase().replace(/:(80|443)$/, ""));
  s = s.replace(/[_\s]+/g, "");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s;
}
/** Does actualUrl contain the expected fragment, spelling-tolerantly? */
export function urlIncludesMatch(actualUrl, expectedFragment) {
  const expected = normalizeUrlForCompare(expectedFragment);
  if (!expected) return false;
  return normalizeUrlForCompare(actualUrl).includes(expected);
}
/**
 * Strong error/rate-limit page signals (generic, no site logic).
 * A navigate that lands on such a page has NOT completed even if
 * the URL matches — retry after a bounded backoff instead of
 * hammering, and never report it verified.
 */
export function looksLikeErrorPage(probe = {}) {
  const title = String(probe.title || "");
  const text = String(probe.text || "").slice(0, 2000);
  if (/too many requests|rate.?limit|temporarily unavailable|service unavailable|bad gateway|gateway time.?out/i.test(`${title} ${text}`))
    return true;
  if (/\berror\b/i.test(title) &&
      /\b(429|500|502|503|504)\b|please try again|try again later/i.test(text))
    return true;
  return false;
}

/**
 * Normalize an extracted/read/decision value into structured data:
 * JSON strings are parsed, single-field wrappers ({extraction: X},
 * {result: X}, {output: X}, {data: X}, {value: X}) are unwrapped
 * recursively. Plain text stays text. This is what lets
 * {{state.location.city}} work instead of walking into a JSON string
 * (assessment 2026-12-30 §4).
 */
export function normalizeExtractedValue(data) {
  let v = data;
  for (let depth = 0; depth < 5; depth++) {
    if (typeof v === "string") {
      const t = v.trim();
      if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
        try { v = JSON.parse(t); continue; } catch { return v; }
      }
      return v;
    }
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && ["extraction", "result", "output", "data", "value"].includes(keys[0])) {
        v = v[keys[0]];
        continue;
      }
    }
    return v;
  }
  return v;
}
/** Empty = nothing usable extracted. 0 and false are real values. */
export function isEmptyValue(data) {
  const v = normalizeExtractedValue(data);
  if (v == null) return true;
  if (typeof v === "string") return v.trim().length === 0;
  if (Array.isArray(v)) return v.length === 0 || v.every(isEmptyValue);
  if (typeof v === "object") {
    const vals = Object.values(v);
    return vals.length === 0 || vals.every(isEmptyValue);
  }
  return false; // number (incl. 0), boolean (incl. false)
}

/**
 * Evaluate a verification against a DOM probe snapshot.
 * probe: {url,title,text,scrollY,selectorExists,selectorVisible,
 * selectorText,inputValue,count,submitDisabled,data}
 * before: probe taken before execution (scroll comparison).
 * Returns {passed, evidence}.
 */
export function evaluateVerification(verify, probe = {}, before = {}) {
  const v = verify || { kind: "page_alive" };
  const text = String(probe.text || "");
  const checks = [];
  const add = (ok, label) => checks.push({ ok: !!ok, label });
  if (v.urlIncludes) add(urlIncludesMatch(probe.url, v.urlIncludes), `url contains "${v.urlIncludes}" (actual: ${probe.url || "?"})`);
  // Landing on a rate-limit/error page is not a completed navigate,
  // even when the URL itself matches.
  if ((v.urlIncludes || v.kind === "page_loaded" || v.kind === "url") && looksLikeErrorPage(probe))
    add(false, `not an error/rate-limit page (title: "${String(probe.title || "").slice(0, 60)}")`);
  if (v.textIncludes) add(text.toLowerCase().includes(v.textIncludes.toLowerCase()), `page text contains "${v.textIncludes}"`);
  if (v.selector) add(probe.selectorExists && probe.selectorVisible !== false, `selector ${v.selector} exists+visible`);
  if (v.selectorTextIncludes) add(String(probe.selectorText || "").toLowerCase().includes(v.selectorTextIncludes.toLowerCase()), `selected item displayed: "${v.selectorTextIncludes}" (actual: "${String(probe.selectorText || "").slice(0, 80)}")`);
  if (v.valueEquals != null && v.valueEquals !== "") add(String(probe.inputValue ?? "") === String(v.valueEquals), `input value equals expected (actual: "${String(probe.inputValue ?? "").slice(0, 60)}")`);
  // Results-count is a search/extraction condition. It must never
  // gate a generic scroll (kind scroll_changed): a page with no
  // results collection reports count 0 even when the scroll moved
  // perfectly. verifyFor strips it from scroll actions; this guard
  // also covers verifies constructed/recorded elsewhere. For every
  // other kind the check stays exactly as strict as before.
  const ignored = [...(Array.isArray(v.ignoredConditions) ? v.ignoredConditions : [])];
  if (v.minCount && v.kind === "scroll_changed")
    ignored.push(`results count >= ${v.minCount}`);
  else if (v.minCount)
    add((probe.count || 0) >= v.minCount, `results count >= ${v.minCount} (actual: ${probe.count || 0})`);
  if (ignored.length)
    add(true, `ignored not-applicable condition(s) for scroll: ${ignored.join(", ")} (search-results verification does not gate a generic scroll)`);
  if (v.enabled != null) add((!probe.submitDisabled) === v.enabled, `submit/control enabled=${v.enabled} (actual disabled=${!!probe.submitDisabled})`);
  if (v.nonEmpty || v.kind === "non_empty")
    add(!isEmptyValue(probe.data != null ? probe.data : text),
      "extracted/read data non-empty (empty wrappers like {\"extraction\":\"\"} fail)");
  if (v.kind === "observable_effect") {
    // Click/act with no planner verify: PASS only on a real change
    // vs the before-probe. No change => UNVERIFIED (not a hard fail:
    // the click may have worked invisibly, but it is not proven, so
    // the run is capped at PARTIAL and the action is NOT re-executed).
    const fields = ["url", "title", "visibleText", "text", "selectorText",
      "inputValue", "submitDisabled", "count", "selectorExists", "selectorVisible"];
    const changed = fields.filter((f) =>
      before[f] !== undefined && String(before[f] ?? "") !== String(probe[f] ?? ""));
    if (!Object.keys(before).length)
      checks.push({ ok: false, unverified: true,
        label: "observable effect UNVERIFIED (no before-snapshot to compare)" });
    else if (changed.length)
      add(true, `observable effect: ${changed.join(", ")} changed`);
    else
      checks.push({ ok: false, unverified: true,
        label: "observable effect UNVERIFIED (no URL/title/content/element-state change after click/act; planner supplied no verify)" });
  }
  if (v.kind === "scroll_changed") {
    const m = scrollMovement(before, probe, v.direction || "down");
    add(m.moved, `scroll moved ${before.scrollY || 0} -> ${probe.scrollY || 0} (delta ${m.delta}${m.contentMoved ? ", visible content changed" : ""})`);
  }
  if (v.kind === "page_alive" || v.kind === "page_loaded") add(!!probe.url && !/^chrome-error:/i.test(probe.url), `page loaded (${probe.url || "?"})`);
  if (v.kind === "vpn_connected") add(probe.vpnConnected === true, "VPN connected state verified");
  if (!checks.length) add(!!probe.url, "page present");
  return {
    passed: checks.every((c) => c.ok),
    // UNVERIFIED = executed but effect unproven; caps status at
    // PARTIAL, never triggers re-execution of the action.
    unverified: checks.some((c) => c.unverified),
    evidence: checks.map((c) => `${c.ok ? "✓" : c.unverified ? "?" : "✗"} ${c.label}`).join("; "),
  };
}
// ---- Shared workflow state ----
export function createWorkflowState() {
  return { extracted: {}, selected: {}, currentUrl: "", currentTab: 0,
    completed: [], pending: [], verifications: [] };
}
/**
 * Resolve {{state.xxx}} / {{extracted.xxx}} from workflow state,
 * including nested paths into structured values
 * ({{state.location.city}}). Scalars render as text. A whole
 * object/array interpolated into a string is NOT rendered (raw JSON
 * in a search query and "[object Object]" were the assessment §4
 * bug; there is no generic sensible rendering, so we refuse loudly):
 * the placeholder is left in place and reported in `unresolved`, and
 * the router hard-fails the action before execution. Same for a
 * missing key. Returns {actions, unresolved:[{placeholder,reason}]}.
 */
export function resolveStateReferencesDetailed(actions, state) {
  const unresolved = [];
  const lookup = (path) => {
    const parts = path.split(".");
    let cur = parts[0] === "state" ? { ...state, ...state.extracted } :
      parts[0] === "extracted" ? state.extracted : state;
    for (const part of parts.slice(1)) cur = cur?.[part];
    return cur;
  };
  const sub = (v) => typeof v === "string"
    ? v.replace(/\{\{(state|extracted)\.([\w.]+)\}\}/g, (m, root, rest) => {
        const val = lookup(`${root}.${rest}`);
        if (val == null) {
          unresolved.push({ placeholder: m, reason: `no value saved for ${root}.${rest}` });
          return m;
        }
        if (typeof val === "object") {
          unresolved.push({ placeholder: m,
            reason: `${root}.${rest} is a structured ${Array.isArray(val) ? "array" : "object"} ` +
              `(fields: ${Object.keys(val).join(", ") || "none"}) — reference a field like {{${root}.${rest}.field}} instead of inserting the whole object` });
          return m;
        }
        return String(val);
      }) : v;
  const resolved = (actions || []).map((a) => Object.fromEntries(
    Object.entries(a).map(([k, v]) => [k, k === "verify" && v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([vk, vv]) => [vk, sub(vv)])) : sub(v)])));
  return { actions: resolved, unresolved };
}
/** Back-compat wrapper returning only the resolved actions. */
export function resolveStateReferences(actions, state) {
  return resolveStateReferencesDetailed(actions, state).actions;
}
/** Any {{...}} still present in an action about to execute. */
export function findUnresolvedPlaceholders(action) {
  const found = [];
  const scan = (v) => {
    if (typeof v === "string")
      for (const m of v.matchAll(/\{\{[^}]+\}\}/g)) found.push(m[0]);
    else if (v && typeof v === "object") Object.values(v).forEach(scan);
  };
  scan(action);
  return [...new Set(found)];
}
/**
 * Save an extract/read/decision result into workflow state so later
 * steps can reference {{state.key}}. Uses action.saveAs when given;
 * otherwise auto-keys it (lastExtract + extracted_N) instead of
 * dropping the value — a missing saveAs used to lose the data.
 * Returns {key, logLine} with the value truncated for the log.
 */
export function saveToWorkflowState(state, action, data) {
  // Structured storage: JSON objects/arrays stay objects (nested
  // {{state.key.field}} must work), {extraction:...} wrappers unwrap.
  const value = normalizeExtractedValue(data ?? "");
  const auto = !action?.saveAs;
  const key = action?.saveAs ||
    `extracted_${Object.keys(state.extracted).filter((k) => k.startsWith("extracted_")).length + 1}`;
  state.extracted[key] = value;
  state.selected[key] = value;
  state.extracted.lastExtract = value;
  const previewSrc = typeof value === "string" ? value : JSON.stringify(value);
  const preview = previewSrc.replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    key,
    logLine: `  💾 Saved to workflow state: {{state.${key}}}${auto ? " (auto-key, no saveAs in plan)" : ""} = "${preview}${previewSrc.length > 120 ? "…" : ""}" (${previewSrc.length} chars)`,
  };
}

/**
 * Duplicate-tab guard. Given the URLs of currently open tabs and a
 * target URL, decide: reuse an existing same-origin tab, or open a
 * new one. A second tab for an origin already opened in this run is
 * refused (reuse instead) unless the action sets allowDuplicate —
 * the planner used to emit new_tab repeatedly for the same site,
 * resetting the page each time so scroll/progress never accumulated.
 * Returns {action:"reuse", index, origin} | {action:"open", origin}.
 */
export function tabDecision(existingUrls = [], targetUrl = "",
  { explicitNewTab = false, openedOrigins = [], allowDuplicate = false } = {}) {
  const origin = originOf(targetUrl);
  if (!origin || allowDuplicate) return { action: "open", origin };
  const idx = (existingUrls || []).findIndex((u) => originOf(u) === origin);
  if (idx >= 0 && (!explicitNewTab || openedOrigins.includes(origin)))
    return { action: "reuse", index: idx, origin };
  return { action: "open", origin };
}

/**
 * Final status from verification records — never from "no error".
 * records: [{step,type,verified,critical,gateStopped}]
 */
export function finalStatus(records = [],
  { gateStopped = false, reachedDone = false, statusCeiling = null } = {}) {
  if (gateStopped) return "FAILED";
  const required = records.filter((r) => r.critical !== false && r.type !== "done");
  const failed = required.filter((r) => !r.verified);
  const passed = required.filter((r) => r.verified).length;
  // SUCCESS requires >=1 verified REQUIRED action (done-only plans and
  // all-non-critical plans used to score SUCCESS — assessment §8),
  // no required failure, no UNVERIFIED effect, and no failed
  // non-critical action silently ignored.
  const unverified = records.some((r) => r.unverified);
  const nonCriticalFailed = records.some((r) => r.critical === false && !r.verified);
  let status;
  if (reachedDone && passed > 0 && !failed.length && !unverified && !nonCriticalFailed)
    status = "SUCCESS";
  else if (passed > 0) status = "PARTIAL";
  else status = "FAILED";
  if (status === "SUCCESS" && statusCeiling === "PARTIAL") status = "PARTIAL";
  return status;
}
export function verificationReport(records = []) {
  return (records || []).map((r) =>
    `Step ${r.step} ${r.type}${r.critical === false ? " (non-critical)" : ""}: ` +
    `${r.verified ? "VERIFIED" : r.unverified ? "UNVERIFIED" : "NOT VERIFIED"} — ${r.evidence || ""}`).join("\n");
}

/**
 * Non-idempotent actions must never be re-executed by the verify
 * retry loop (a false-fail probe could duplicate a submit/post/send).
 * Classification (generic, by type + label/instruction + verify):
 * - act: always (unknown UI action, may submit anything)
 * - click: label/instruction matches submit/post/publish/send/share/
 *   save/delete/remove/pay/buy/checkout/confirm/create/upload
 * - type: value contains a newline (Enter submits) — plain typing is
 *   idempotent (re-fill same value)
 * - everything else (navigate/scroll/wait/read/extract/decision/
 *   tabs/vpn_connect): idempotent, retry may re-execute.
 * For non-idempotent actions the retry loop re-probes only.
 */
export function isNonIdempotentAction(action = {}) {
  if (action.type === "act") return true;
  if (action.type === "click")
    return /\b(submit|post|publish|send|share|save|delete|remove|pay|buy|checkout|confirm|create|upload)\b/i
      .test(`${action.name || ""} ${action.instruction || ""}`);
  if (action.type === "type") return /[\r\n]/.test(String(action.value || ""));
  return false;
}

const normText = (v) => String(v ?? "").toLowerCase().replace(/\s+/g, " ").trim()
  .replace(/[.!]+$/, "");
const YES_WORDS = ["yes", "true", "pass", "passed", "ok", "connected", "proceed"];
const NO_WORDS = ["no", "false", "fail", "failed", "not connected", "stop"];

/** Pull the answer out of a decision reply (JSON or plain text). */
export function decisionAnswer(reply) {
  const text = String(reply ?? "");
  const match = text.match(/\{[\s\S]*\}/);
  if (match) {
    try {
      const obj = JSON.parse(match[0]);
      if (obj && (obj.answer != null || obj.result != null || obj.pass != null)) {
        if (typeof obj.pass === "boolean") return obj.pass ? "yes" : "no";
        return String(obj.answer ?? obj.result);
      }
    } catch { /* fall through to plain text */ }
  }
  return text.trim();
}

/**
 * Deterministically evaluate a gate: does the decision answer match
 * what the plan expected in order to proceed? No extra AI call.
 * Returns { passed, answer, expect }.
 */
export function evaluateGate(action, reply) {
  const answer = decisionAnswer(reply);
  const expect = String(action?.expect || "").trim();
  if (!expect) {
    // Legacy decision with no expect: only an explicit yes/pass
    // proceeds; anything else is treated as a failed gate (stop),
    // never as silent permission to continue.
    return { passed: YES_WORDS.includes(normText(answer)), answer, expect };
  }
  const a = normText(answer);
  const e = normText(expect);
  let passed;
  if (e.startsWith("not ") || e.startsWith("!=") || e.startsWith("no ")) {
    const banned = e.replace(/^(not|!=|no)\s+/, "");
    passed = banned === "yes" ? NO_WORDS.includes(a) : !a.includes(banned);
  } else if (YES_WORDS.includes(e)) {
    passed = YES_WORDS.includes(a) || a.startsWith("yes");
  } else if (NO_WORDS.includes(e)) {
    passed = NO_WORDS.includes(a) || a.startsWith("no");
  } else if (/^-?\d+(\.\d+)?$/.test(e) && /^-?\d+(\.\d+)?$/.test(a)) {
    passed = Number(a) === Number(e);
  } else {
    passed = a === e || a.includes(e) || (a.length > 2 && e.includes(a));
  }
  return { passed, answer, expect };
}

/**
 * What the router does after a gate. retriesUsed counts previous
 * retries of THIS gate. Returns { action: continue|stop|goto,
 * stepIndex (0-based, for goto), exhausted }.
 */
export function gateOutcome(action, passed, retriesUsed = 0) {
  if (passed) {
    if (action.onPassAction === "goto" && action.onPassStep > 0)
      return { action: "goto", stepIndex: action.onPassStep - 1, exhausted: false };
    return { action: "continue", stepIndex: -1, exhausted: false };
  }
  const wantsRetry = action.onFailAction === "retry" || action.onFailAction === "goto";
  if (wantsRetry && retriesUsed < (action.maxRetries ?? 2)) {
    const step = action.onFailStep > 0 ? action.onFailStep : 1;
    return { action: "goto", stepIndex: step - 1, exhausted: false };
  }
  return { action: "stop", stepIndex: -1, exhausted: wantsRetry };
}

/** Stagehand/CDP connection died mid-run (not a task failure). */
export function isRpcClosedError(e) {
  return /rpc client is closed|websocket.*(closed|not open)|connection closed|target closed|session closed|browser has been closed|protocol error.*closed/i
    .test(String(e?.message || e || ""));
}

export function isExtensionUrl(url) {
  return /^chrome-extension:\/\//i.test(String(url || ""));
}

/** Short human description of an action, for resume context/logs. */
export function describeAction(action, stepNumber) {
  const a = action || {};
  const detail = a.instruction || a.question || a.url || a.name || a.message || "";
  return `Plan step ${stepNumber}: ${a.type}${detail ? ` — ${String(detail).slice(0, 160)}` : ""}`;
}

/**
 * History seed for resuming in the step-by-step loop after a hybrid
 * plan fails part-way: completed steps are DONE and must not repeat.
 */
export function buildResumeHistory(completed, failedLabel, errorMessage) {
  return [
    ...(completed || []).map((c) => `COMPLETED (do not repeat): ${c}`),
    `The structured plan failed at ${failedLabel}: ${errorMessage}. ` +
    `Resume the SAME task from that point on the current page. ` +
    `Do NOT restart from the beginning and do NOT repeat completed steps. ` +
    `If a condition in the task says stop/do-not-proceed, obey it and reply done with that summary instead of continuing.`,
  ];
}

/** Parse planner-once reply: {"actions":[...]} or a bare array. */
export function parsePlan(text) {
  const detailed = parsePlanDetailed(text);
  return detailed?.actions?.length ? detailed.actions : null;
}
/**
 * Detailed parse: also returns the planner's requirements coverage
 * declaration and any UNKNOWN action types (previously silently
 * filtered by parsePlan — an omitted stage could still score
 * SUCCESS, assessment §5). requirements: [{requirement, steps:[n]}]
 * with 1-based step numbers into actions.
 */
export function parsePlanDetailed(text) {
  if (!text) return null;
  const match = String(text).match(/\{[\s\S]*\}|\[[\s\S]*\]/);
  if (!match) return null;
  let obj;
  try { obj = JSON.parse(match[0]); } catch { return null; }
  const list = Array.isArray(obj) ? obj : obj.actions;
  if (!Array.isArray(list) || !list.length) return null;
  const actions = [];
  const unknownTypes = [];
  for (const raw of list) {
    const a = normalizeAction(raw);
    if (a) actions.push(a);
    else unknownTypes.push(String(raw?.type || raw?.action || "(missing type)"));
  }
  const requirements = (Array.isArray(obj) ? [] : obj.requirements || [])
    .filter((r) => r && typeof r === "object")
    .map((r) => ({
      requirement: String(r.requirement || r.text || r.description || "").trim(),
      steps: (Array.isArray(r.steps) ? r.steps : [r.step])
        .map((n) => Math.floor(Number(n))).filter((n) => Number.isFinite(n)),
    }));
  return { actions, requirements, unknownTypes };
}

/**
 * Deterministic plan-coverage validation. The planner declares which
 * plan steps cover each requirement of the instruction; we validate
 * the declaration structurally (every requirement mapped to >=1 valid
 * executable step, no unknown action types, not done-only). This
 * cannot prove the planner's mapping is semantically honest — it
 * proves no requested stage was silently dropped from the plan.
 * Returns {ok, fatal:[], ceiling:[], nonCriticalSteps:[]}: fatal =
 * re-plan once, then fail planning before executing anything;
 * ceiling = proceed but final status capped at PARTIAL (required
 * work marked critical:false).
 */
export function validatePlanCoverage({ actions = [], requirements = [], unknownTypes = [] } = {}) {
  const fatal = [];
  const ceiling = [];
  const executable = actions.filter((a) => a.type !== "done");
  if (!executable.length)
    fatal.push("plan has zero executable actions (done-only plan rejected)");
  for (const t of unknownTypes)
    fatal.push(`unknown action type "${t}" was dropped by the parser — the stage it represented is not in the plan`);
  if (!requirements.length)
    fatal.push("planner returned no requirements coverage declaration — cannot prove every requested stage is in the plan");
  const nonCriticalSteps = actions
    .map((a, i) => (a.critical === false ? i + 1 : 0)).filter(Boolean);
  for (const req of requirements) {
    if (!req.requirement) { fatal.push("a requirement entry has no text"); continue; }
    const valid = req.steps.filter((n) => n >= 1 && n <= actions.length &&
      actions[n - 1].type !== "done");
    if (!valid.length) {
      fatal.push(`requirement not covered by any executable plan step: "${req.requirement}"`);
      continue;
    }
    if (valid.every((n) => actions[n - 1].critical === false))
      ceiling.push(`requirement "${req.requirement}" is covered only by non-critical step(s) ${valid.join(", ")} — required work must not be critical:false`);
  }
  return { ok: !fatal.length && !ceiling.length, fatal, ceiling, nonCriticalSteps };
}

export function buildPlanPrompt({ instruction, profile, fields, page, coverageFeedback = "" }) {
  const context = [
    fields?.location ? `Profile location: ${fields.location}` : "",
    fields?.note ? `Profile note: ${fields.note}` : "",
  ].filter(Boolean).join("\n");
  return [
    "You are the planner for a hybrid browser-automation system.",
    "Convert the task into a structured plan ONCE. Reply ONLY JSON: {\"requirements\":[{\"requirement\":\"one requested stage, in your own words\",\"steps\":[1]}],\"actions\":[...]}",
    "COVERAGE (critical): first split the task into EVERY requested stage/requirement, list each in \"requirements\", and map each to the 1-based numbers of the actions that accomplish it. Every requirement MUST map to at least one executable action (not done). If a stage cannot be done, still list it and map it to a need_user/decision action explaining why — never silently omit a stage. Only use the action types listed below; unknown types are rejected. Do NOT mark required work \"critical\":false — that caps the run at PARTIAL.",
    "Prefer deterministic actions (no AI needed at run time):",
    '{"type":"navigate","url":"https://..."}',
    '{"type":"click","role":"button","name":"exact visible label"} or {"type":"click","selector":"css"}',
    '{"type":"type","role":"textbox","name":"field label","value":"text"} or selector instead of role/name',
    '{"type":"scroll","direction":"down","amount":600} {"type":"wait","ms":1000}',
    '{"type":"read","selector":"css or empty for page text"} {"type":"screenshot"}',
    "Use AI actions ONLY when the page structure is unknown or a judgement is needed:",
    '{"type":"act","instruction":"one concrete UI action"} — Stagehand finds the element',
    '{"type":"extract","instruction":"data to read"}',
    '{"type":"decision","question":"yes/no question","expect":"yes","onFail":{"action":"stop"},"failMessage":"why stopping"} — a GATE, see below',
    '{"type":"need_user","message":"CAPTCHA/OTP/2FA/password the user must do"}',
    '{"type":"new_tab","url":"https://..."} — open a NEW tab and switch to it; {"type":"switch_tab","amount":0} — switch to tab index',
    "TABS: navigate reuses an existing tab for the same site automatically. Use new_tab ONLY for a different site than the current tab, or when the task explicitly needs two tabs side by side. NEVER emit new_tab twice for the same site — the router will reuse the first tab instead of opening a duplicate (set \"allowDuplicate\":true only if a second tab for the same site is genuinely required).",
    "STATE: every read/extract/decision MUST carry \"saveAs\":\"key\"; later actions reference the value as {{state.key}} (in value/instruction/url/verify). Extracted data is stored structured: if an extract returns fields (e.g. city/region/country), reference individual fields as {{state.key.city}} — NEVER interpolate the whole object {{state.key}} into a URL/query/text, that action will hard-fail before execution. Never re-guess a value you already extracted.",
    coverageFeedback ? `COVERAGE FEEDBACK — your previous plan was rejected: ${coverageFeedback} Fix exactly these problems and return the complete corrected plan with full requirements coverage.` : "",
    '{"type":"done","output":"result if asked, else empty","summary":"what was accomplished"}',
    "VERIFICATION (critical): execution is NOT completion. Every important action MUST carry a \"verify\" completion condition checked deterministically in the DOM. Examples: navigate -> {\"verify\":{\"urlIncludes\":\"wikipedia.org\"}}; For urlIncludes copy a stable substring VERBATIM from the actual target URL in the task — never invent a canonicalized variant (no added underscores, spaces or re-encoding); prefer the hostname or a short path fragment exactly as given; search -> {\"verify\":{\"selector\":\".searchresults, .mw-search-results\",\"minCount\":1}} or textIncludes (minCount/results conditions belong ONLY on the search/extract action itself — NEVER attach them to a scroll action; scroll movement is verified automatically); type -> {\"verify\":{\"valueEquals\":\"exact text typed\"}}; selection/check-in -> {\"verify\":{\"textIncludes\":\"selected item name\"}}; submission/post -> {\"verify\":{\"textIncludes\":\"success text or posted content\",\"enabled\":true}} — an empty composer with a disabled submit button is FAILURE, never done. extract -> add \"saveAs\":\"key\" so later actions can reference {{state.key}} instead of guessing. If verification fails the router retries/escalates and the final status is PARTIAL/FAILED — never claim done unless the final state proves it.",
    "CONDITIONAL GATES (critical): whenever the task contains a condition — \"if X then do not proceed / stop / only continue if / verify before / retry until\" — you MUST emit a decision GATE at that point, never a plain decision. The router enforces it deterministically: if the answer does not match \"expect\", the plan stops or retries and later actions do NOT run.",
    'Gate fields: "expect" = the exact answer that allows proceeding (prefer "yes"/"no" and phrase the question so the proceeding answer is clear); "onFail" = {"action":"stop"} OR {"action":"retry_from_step","step":N,"maxRetries":2} where N is the 1-based number of the earlier action to retry from (actions are numbered from 1 in plan order); "failMessage" = clear reason. Example — task says connect VPN, verify location is not Pakistan, if still Pakistan retry VPN and do not open Facebook: ... {"type":"extract","instruction":"detected city, region, country"}, {"type":"decision","question":"Is the detected country different from Pakistan (VPN connected)?","expect":"yes","onFail":{"action":"retry_from_step","step":1,"maxRetries":2},"failMessage":"VPN not connected (still Pakistan) — not proceeding"}, then the Facebook actions AFTER the gate.',
    "VPN/PIA (critical): if the task mentions connecting a VPN / PIA extension, emit {\"type\":\"vpn_connect\",\"location\":\"region/city if named, else empty\"} as the FIRST action. The router opens the REAL installed extension (detected from the profile), clicks connect and verifies — deterministically, no AI. NEVER navigate to a chrome-extension:// URL and NEVER invent an extension ID; you cannot know it. Do not add a separate act to click the connect button; vpn_connect does it. Then verify location (navigate mylocation.org, extract, decision GATE) as the task requires.",
    "End with done. Never invent credentials/data not in the task.",
    "The user fully approved this assigned task; never ask approval.",
    "",
    `TASK: ${instruction}`,
    context ? `CONTEXT:\n${context}` : "",
    `CURRENT PAGE: ${page?.url || "about:blank"} TITLE: ${page?.title || ""}`,
    `PAGE TEXT:\n${(page?.text || "").slice(0, 3000)}`,
  ].filter(Boolean).join("\n");
}

/**
 * Never trust planner-invented extension IDs (2026-12-25: hallucinated
 * chrome-extension://jplhfcld…/popup.html -> ERR_BLOCKED_BY_CLIENT,
 * connect click on a blocked page did nothing). Any chrome-extension
 * navigate in a VPN/PIA task becomes the deterministic vpn_connect
 * action; a following "click connect button on the extension" act is
 * dropped as duplicate. Applies to fresh plans AND recorded workflows.
 */
export function sanitizePlan(actions, instruction = "") {
  const vpnTask = /\bvpn\b|\bpia\b|private internet access/i.test(
    `${instruction} ${(actions || []).map((a) => a?.instruction || a?.url || "").join(" ")}`);
  const out = [];
  for (const raw of actions || []) {
    const a = normalizeAction(raw);
    if (!a) continue;
    if (a.type === "navigate" && isExtensionUrl(a.url)) {
      if (vpnTask && !out.some((x) => x.type === "vpn_connect"))
        out.push(normalizeAction({ type: "vpn_connect" }));
      continue; // invented extension URL is never navigated
    }
    if (a.type === "act" && vpnTask &&
        /(connect|power)/i.test(a.instruction) &&
        /(vpn|pia|extension)/i.test(a.instruction) &&
        out.some((x) => x.type === "vpn_connect"))
      continue; // vpn_connect already clicks connect + verifies
    out.push(a);
  }
  return out;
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
/**
 * Replace {{var}} / {{var.field}} placeholders in action string
 * fields. Scalars render as text; a whole object/array or a missing
 * variable leaves the placeholder in place (never "[object Object]",
 * never raw JSON) so the router's unresolved-placeholder check
 * hard-fails the action before execution with the key named.
 */
export function substituteVariables(actions, variables = {}) {
  const sub = (v) => typeof v === "string"
    ? v.replace(/\{\{([\w.]+)\}\}/g, (m, path) => {
        if (path.startsWith("state.") || path.startsWith("extracted.")) return m;
        let cur = variables;
        for (const part of path.split(".")) cur = cur?.[part];
        return cur == null || typeof cur === "object" ? m : String(cur);
      }) : v;
  return (actions || []).map((a) => Object.fromEntries(
    Object.entries(a).map(([k, v]) => [k, k === "verify" && v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([vk, vv]) => [vk, sub(vv)])) : sub(v)])));
}
export function workflowVariables(actions) {
  const vars = new Set();
  for (const a of actions || [])
    for (const v of Object.values(a))
      if (typeof v === "string")
        for (const m of v.matchAll(/\{\{(\w+)(?:\.[\w.]+)?\}\}/g))
          if (m[1] !== "state" && m[1] !== "extracted") vars.add(m[1]);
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

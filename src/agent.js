// AI task agent: Gemini plans one step at a time, Stagehand executes it
// in the user's local Chrome profile (isolated launcher dir, so other
// profiles / the main Chrome instance are never touched).
//
// Stagehand v4.5 has act/observe/extract but no autonomous agent(), so
// the loop lives here: page state -> Gemini JSON action -> execute ->
// repeat until done / need_user / max steps / user stops.
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import fs from "node:fs";
import path from "node:path";
import {
  prepareIsolatedUserDataDir,
  chromeCommandLines,
  killLauncherChrome,
} from "./profiles.js";
import {
  buildPlannerPrompt,
  parsePlannerResponse,
  detectProfileChromeState,
  createQuotaFallback,
  isQuotaError,
  isTransientError,
  transientRetryPlan,
  DEFAULT_GEMINI_MODEL,
  DEFAULT_AGENT_MAX_STEPS,
  normalizeMaxSteps,
  withTimeout,
} from "./agentLogic.js";
import {
  buildPlanPrompt, parsePlan, parsePlanDetailed, validatePlanCoverage,
  normalizeAction, TIER0_TYPES,
  originOf, locatorKey, cachePut, cacheRecord, makeWorkflow,
  substituteVariables, createUsageTracker,
  evaluateGate, gateOutcome, isRpcClosedError, describeAction, sanitizePlan,
  buildResumeHistory, verifyFor, evaluateVerification, createWorkflowState,
  resolveStateReferences, resolveStateReferencesDetailed,
  findUnresolvedPlaceholders, isNonIdempotentAction,
  finalStatus, verificationReport,
  tabDecision, saveToWorkflowState, looksLikeErrorPage,
} from "./hybridLogic.js";
import { connectPlaywright, createDeterministicExecutor } from "./playwrightExecutor.js";
import {
  PIA_EXTENSION_ID, detectPiaInProfile, piaStateFromText, isNavigationError,
  classifyPiaIssue, isVpnConnectFailure,
} from "./pia.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function askGemini({ apiKey, model, prompt }) {
  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.2, responseMimeType: "application/json" },
    }),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    const err = new Error(`Gemini API error ${res.status}: ${body}`);
    err.status = res.status;
    throw err;
  }
  const json = await res.json();
  return (
    json?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") ||
    ""
  );
}

async function pageState(page) {
  try {
    return await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 4000),
    }));
  } catch {
    return { url: "", title: "", text: "" };
  }
}

/**
 * Run the agent for one profile.
 * control: { stopped: boolean, resume: boolean } mutated by main process.
 * No approval prompts: assigning the task is full approval. Only
 * need_user (CAPTCHA/OTP/2FA/password) pauses for the user.
 * log(line), onState(state) callbacks for the UI.
 * Returns { status, output, summary, steps }.
 */
export async function runAgent({
  profile, // { dir, name }
  fields,
  instruction,
  realUserDataDir,
  launcherBaseDir,
  chromeExe,
  apiKey,
  apiKeys,
  model = DEFAULT_GEMINI_MODEL,
  maxSteps: maxStepsRaw = DEFAULT_AGENT_MAX_STEPS,
  control,
  log = () => {},
  onState = () => {},
  locatorCache = {},
  onCacheUpdate = () => {},
  workflow = null, // replay mode: recorded actions, zero AI unless repair
  variables = {},
}) {
  const usage = createUsageTracker();
  let cache = locatorCache || {};
  const updateCache = (next) => { cache = next; try { onCacheUpdate(cache); } catch {} };
  const maxSteps = normalizeMaxSteps(maxStepsRaw);
  const launcherDir = prepareIsolatedUserDataDir(
    realUserDataDir,
    profile.dir,
    launcherBaseDir
  );
  // Auto-fallback: quota is per model and per Google project, so on
  // 429/RESOURCE_EXHAUSTED we switch model (highest free quota first),
  // and when all models are exhausted on one key, restart the chain
  // on the next saved key. Stagehand v4.5 supports a per-call model
  // override in act/extract options, so switching needs no re-init
  // and the browser connection/page are preserved.
  const keys = (apiKeys?.length ? apiKeys : [apiKey]).filter(Boolean);
  const fallback = createQuotaFallback({ selectedModel: model, keyCount: keys.length });
  const currentCreds = () => {
    const { keyIndex, model: m } = fallback.current();
    return { keyIndex, apiKey: keys[keyIndex], model: m };
  };
  // Interruptible wait so Stop still works during a backoff.
  async function waitBackoff(ms) {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (control.stopped) throw new Error("Stopped by user.");
      await sleep(Math.min(500, until - Date.now()));
    }
  }

  async function withFallback(what, fn) {
    let transientAttempts = 0;
    for (;;) {
      const creds = currentCreds();
      try {
        usage.aiCall(what === "planner" || what === "decision" ? 2 : 1, creds.model);
        return await fn(creds);
      } catch (e) {
        const quota = isQuotaError(e);
        const transient = !quota && isTransientError(e);
        if (!quota && !transient) throw e;

        // Transient (503 high demand / 500 / UNAVAILABLE): first wait
        // 5s and retry the SAME model (spikes are usually seconds),
        // then 15s/30s backoff while falling back model -> key.
        // Quota (429): model is done for the day, advance immediately.
        let delayMs = 0;
        if (transient) {
          const plan = transientRetryPlan(transientAttempts);
          transientAttempts += 1;
          delayMs = plan.delayMs;
          if (plan.action === "retry-same") {
            log(`⚠ Gemini busy (${what}) on ${creds.model} (key #${creds.keyIndex + 1}): ` +
              `${String(e.message || e).slice(0, 160)} — waiting ${delayMs / 1000}s, retrying same model…`);
            await waitBackoff(delayMs);
            continue;
          }
        }

        const next = fallback.advance();
        if (!next) {
          throw new Error(transient
            ? `Gemini service high demand (503/UNAVAILABLE) saaray models ` +
              `(${fallback.models.join(", ")}) aur saari ${keys.length} API key(s) par (${what}), ` +
              `backoff retries ke baad bhi. Ye temporary hai — kuch minute baad Run Agent dobara dabao. ` +
              `Chrome window open chhod di hai taake wahi se resume/inspect kar sako.`
            : `Gemini quota khatam: saaray models (${fallback.models.join(", ")}) ` +
              `aur saari ${keys.length} API key(s) par limit hit ho gayi (${what}). ` +
              `Daily quota dopahar ~1 baje PKT reset hoti hai; ya doosre Google ` +
              `project/account ki API key add karo (same project ki keys quota share karti hain). ` +
              `Chrome window open chhod di hai.`);
        }
        const why = transient ? `Gemini busy/503 (${what})` : `Quota hit (${what})`;
        if (next.type === "key") {
          log(`⚠ ${why} — API key #${creds.keyIndex + 1} ke saaray models khatam, ` +
            `ab API key #${next.keyIndex + 1} par switch, model chain dobara: ${next.model}` +
            (delayMs ? ` (${delayMs / 1000}s wait ke baad)` : ""));
        } else {
          log(`⚠ ${why} on ${creds.model} (key #${creds.keyIndex + 1}) — ` +
            `auto-fallback model: ${next.model}` +
            (delayMs ? ` (${delayMs / 1000}s wait ke baad)` : ""));
        }
        if (delayMs) await waitBackoff(delayMs);
      }
    }
  }

  log(`Chrome exe: ${chromeExe || "(auto-detect by Stagehand)"}`);
  log(`Model: ${model} | API keys: ${keys.length} | Fallback chain: ${fallback.models.join(" → ")} | Launcher dir: ${launcherDir}`);

  // Preflight: the isolated launcher shares the real profile folder
  // (junction), so if this same profile is already open in the user's
  // normal Chrome, a second Chrome fights over the same profile files
  // and the launch hangs until Stagehand's hardcoded 60s init deadline
  // ("Stagehand initialization timed out after 60000ms"). Detect that
  // up front and say exactly what to do. Never close anything for them.
  const state0 = detectProfileChromeState(chromeCommandLines(), {
    realUserDataDir,
    launcherDir,
    profileDir: profile.dir,
  });
  log(
    `Preflight: profile open in normal Chrome = ${state0.mainOpen}, ` +
      `automation Chrome already running = ${state0.launcherOpen}`
  );
  if (state0.mainOpen) {
    throw new Error(
      `Profile "${profile.name}" (${profile.dir}) is already open in your normal Chrome. ` +
        `The agent needs exclusive access to this profile's files, so close ONLY this ` +
        `profile's Chrome window (other profiles can stay open), then click Run Agent again. ` +
        `Nothing was closed for you.`
    );
  }

  // If a previous agent run left this profile's automation Chrome open,
  // reconnect to it (DevToolsActivePort in the launcher dir) instead of
  // launching a second copy — a second launch against the same User
  // Data dir just hands off to the running window and exits, so its
  // debugging port never becomes ready and init times out at 60s.
  let cdpUrl = "";
  async function tryReconnect() {
    try {
      const portFile = path.join(launcherDir, "DevToolsActivePort");
      const [port] = fs.readFileSync(portFile, "utf8").trim().split("\n");
      if (!port) return null;
      cdpUrl = `http://127.0.0.1:${port.trim()}`;
      const res = await fetch(`${cdpUrl}/json/version`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return null;
      log(`Automation Chrome already open for this profile — reconnecting via ${cdpUrl}…`);
      return await localBrowser.connect({ cdpUrl });
    } catch (e) {
      log(`Reconnect not possible (${e.message}); launching fresh.`);
      return null;
    }
  }

  async function launchFresh() {
    log(`Launching Chrome profile "${profile.name}" (${profile.dir})… (Stagehand allows 60s for Chrome + CDP + extension)`);
    const t0 = Date.now();
    const b = await localBrowser.launch({
      headless: false,
      executablePath: chromeExe || undefined,
      userDataDir: launcherDir,
      preserveUserDataDir: true,
      keepAlive: true,
      args: [
        `--profile-directory=${profile.dir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        "--disable-session-crashed-bubble",
        "--noerrdialogs",
      ],
    });
    cdpUrl = b.cdpUrl || cdpUrl;
    log(`Chrome launched in ${Math.round((Date.now() - t0) / 1000)}s. CDP: ${b.cdpUrl || "?"}`);
    return b;
  }

  let browser = await tryReconnect();
  if (!browser) {
    try {
      browser = await launchFresh();
    } catch (e) {
      // One clean retry: clear ONLY this profile's stuck automation
      // Chrome (matched by launcher-dir in its command line; the
      // user's normal Chrome/other profiles are never touched), wait,
      // and launch again. Slow first launches (antivirus scanning a
      // big profile) often succeed on the second attempt.
      log(`Launch failed: ${e.message}`);
      log("Clearing any stuck automation Chrome for THIS profile only and retrying once…");
      killLauncherChrome(launcherDir, log);
      await sleep(3000);
      try {
        browser = await launchFresh();
      } catch (e2) {
        throw new Error(
          `${e2.message} — Chrome for profile "${profile.name}" did not become ready in 60s even after a retry. ` +
            `Common causes: this profile is open in normal Chrome (close that one window), ` +
            `antivirus scanning the profile (wait a minute and retry), or a very heavy profile/extensions. ` +
            `Send this full log if it repeats.`
        );
      }
    }
  }

  let stagehand = null;
  let history = [];
  const extracted = [];
  // Shared workflow state: extracted/selected values, current URL/tab,
  // completed/pending actions, verification evidence. Later steps
  // reference {{state.key}} instead of guessing earlier results.
  const wfState = createWorkflowState();
  try {
    if (keys.length) {
    log("Connecting Stagehand (Gemini)…");
    try {
      const c0 = currentCreds();
      stagehand = await Stagehand.create({
        browser,
        model: { modelName: `google/${c0.model}`, apiKey: c0.apiKey },
      });
    } catch (e) {
      log(`Stagehand connect failed (${e.message}); retrying once…`);
      await sleep(3000);
      const c0 = currentCreds();
      stagehand = await Stagehand.create({
        browser,
        model: { modelName: `google/${c0.model}`, apiKey: c0.apiKey },
      });
    }
    log("Stagehand connected (Gemini). Agent starting…");
    } else {
      log("No Gemini key — replay/Tier-0 only mode (zero AI calls).");
    }
    log(maxSteps === 0
      ? "Max steps: UNLIMITED (0) — run sirf task complete / Stop / quota khatam honay par rukega."
      : `Max steps: ${maxSteps} (safety limit — infinite loop aur API quota burn se bachao ke liye; AI panel se barha sakte ho, 0 = unlimited).`);
    onState("running");

    let pages = await browser.context.pages();
    let page = pages[0] || (await browser.context.newPage());
    try { await browser.context.setActivePage(page); } catch {}


    // ---- Hybrid execution: planner-once + Router + tiers ----
    let pw = await connectPlaywright(cdpUrl, log);
    let executor = createDeterministicExecutor({ page, pwPage: pw?.page, log });

    // "RPC client is closed": Stagehand's CDP connection died mid-run
    // (Chrome itself is usually still open). Reconnect Stagehand +
    // Playwright to the SAME CDP session and retry the failed action
    // once — never restart the whole task (that duplicates actions
    // already done and burns quota).
    async function reconnectStagehand(reason) {
      log(`⚠ Browser connection lost (${reason}) — reconnecting Stagehand to the same Chrome session (${cdpUrl})…`);
      try { await stagehand?.close(); } catch {}
      stagehand = null;
      try {
        browser = await localBrowser.connect({ cdpUrl });
      } catch (e) {
        log(`CDP reconnect failed (${e.message}); keeping existing browser handle.`);
      }
      pages = await browser.context.pages();
      page = pages[0] || (await browser.context.newPage());
      try { await browser.context.setActivePage(page); } catch {}
      if (keys.length) {
        const c0 = currentCreds();
        stagehand = await Stagehand.create({
          browser,
          model: { modelName: `google/${c0.model}`, apiKey: c0.apiKey },
        });
      }
      pw = await connectPlaywright(cdpUrl, log);
      executor = createDeterministicExecutor({ page, pwPage: pw?.page, log });
      log("✓ Reconnected to the same Chrome session — retrying the failed action, completed steps will not repeat.");
    }
    async function withRpcRetry(label, fn) {
      try {
        return await fn();
      } catch (e) {
        if (!isRpcClosedError(e)) throw e;
        await reconnectStagehand(`${label}: ${e.message}`);
        return fn();
      }
    }
    const recorded = [];
    // Origins this run already opened a tab for — duplicate-tab guard.
    const openedTabOrigins = new Set();

    async function tabUrls() {
      pages = await browser.context.pages();
      const urls = [];
      for (const p of pages) urls.push((await pageState(p)).url);
      return urls;
    }
    async function switchToTab(idx) {
      pages = await browser.context.pages();
      page = pages[Math.max(0, Math.min(pages.length - 1, idx))];
      try { await browser.context.setActivePage(page); } catch {}
      wfState.currentTab = pages.indexOf(page);
      executor = createDeterministicExecutor({
        page, pwPage: pw?.context?.pages()?.[wfState.currentTab] || pw?.page, log });
      const st = await pageState(page);
      wfState.currentUrl = st.url;
      return st;
    }
    // Wait until the current page shows content at the expected
    // origin (polling) instead of a fixed sleep after tab opens.
    async function waitForPageContent(origin, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      let st = await pageState(page);
      while (Date.now() < deadline &&
             !(st.text.trim() && (!origin || originOf(st.url) === origin))) {
        await sleep(200);
        st = await pageState(page);
      }
      return st;
    }

    async function tier1Act(instr) {
      if (!stagehand) throw new Error("Stagehand unavailable (no Gemini key) for AI repair.");
      const result = await withTimeout(() => withFallback("act", (c) =>
        stagehand.act(instr, { model: { modelName: `google/${c.model}`, apiKey: c.apiKey } })),
        90000, `Stagehand act "${instr.slice(0, 60)}"`);
      if (result?.success === false) throw new Error(`Stagehand act failed: ${instr}`);
      await waitForPageContent("", 900);
    }
    async function learnLocator(action) {
      // After AI found/clicked it, derive a selector from DOM so the
      // GLOBAL cache can serve every profile next time (Tier 0).
      if (!action.name) return;
      const state = await pageState(page);
      const v = await executor.validate({ ...action, selector: "" });
      if (v.ok && v.selector) {
        updateCache(cachePut(cache, {
          origin: originOf(state.url), role: action.role,
          name: action.name, selector: v.selector,
        }));
        log(`  💾 Locator cached globally: ${action.role} "${action.name}" → ${v.selector} (trial)`);
      }
    }

    // ---- Deterministic VPN connect (Tier 0, zero AI) ----
    // Proven method from src/automation.js, adapted: detect the REAL
    // installed PIA extension from the profile's Preferences (never a
    // planner-invented ID), open its popup, dismiss onboarding, click
    // connect with known DOM heuristics, and VERIFY connected state
    // (VPN IP / "Connected") before returning. Throws on any failure
    // so gates/retries see the truth instead of a silent no-op.
    async function vpnConnectOnce(action = {}) {
      const target = pw?.page || page;
      const detected =
        detectPiaInProfile(realUserDataDir, profile.dir) ||
        detectPiaInProfile(launcherDir, profile.dir);
      const candidates = [];
      if (detected) candidates.push(detected);
      if (!detected || detected.id !== PIA_EXTENSION_ID)
        candidates.push({ id: PIA_EXTENSION_ID, name: "Private Internet Access", popupPath: "popup.html", enabled: true });
      log(`[Tier0] vpn_connect: PIA extension ${detected
        ? `detected in profile "${profile.name}": ${detected.name} (${detected.id}${detected.enabled ? "" : ", DISABLED"})`
        : `not found in profile Preferences — probing known store ID ${PIA_EXTENSION_ID}`}`);
      if (detected && !detected.enabled)
        throw new Error(`PIA extension is installed in profile "${profile.name}" but DISABLED. Enable it in chrome://extensions in that profile, then Run Agent again.`);

      let probe = null;
      let lastErr = null;
      for (const ext of candidates) {
        const popupUrl = `chrome-extension://${ext.id}/${ext.popupPath || "popup.html"}`;
        log(`[Tier0] Opening PIA popup: ${popupUrl}`);
        let navError = null;
        await target.goto(popupUrl).catch((e) => { navError = e; });
        await sleep(2500);
        probe = await target.evaluate(() => ({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || "").slice(0, 600),
          inputs: document.querySelectorAll("input").length,
          hasPassword: !!document.querySelector('input[type="password"]'),
        })).catch(() => null);
        const blocked = !probe || isNavigationError(navError?.message) ||
          isNavigationError(probe.text) || /^chrome-error:/i.test(probe.url) ||
          (probe.inputs === 0 && !probe.text.trim());
        if (!blocked && probe.url.startsWith(`chrome-extension://${ext.id}/`)) {
          log(`[Tier0] PIA popup rendered: title="${probe.title}" text="${probe.text.replace(/\s+/g, " ").slice(0, 100)}"`);
          lastErr = null;
          break;
        }
        lastErr = new Error(
          `PIA popup did not load at ${popupUrl}` +
          (navError ? ` (${String(navError.message).split("\n")[0]})` : ` (landed on ${probe?.url || "?"}, blank/blocked)`));
        log(`[Tier0] ✗ ${lastErr.message}`);
        probe = null;
      }
      if (!probe) {
        throw new Error(
          `${lastErr?.message || "PIA popup did not load."} ` +
          `Extension profile "${profile.name}" mein installed/enabled nazar nahi aa raha — ` +
          `us profile ke Chrome mein chrome://extensions khol kar check karo ke Private Internet Access installed + enabled hai, phir Run Agent dobara dabao. VPN connect NAHI hua, aage proceed nahi kiya.`);
      }

      const readState = async () => {
        const p = await target.evaluate(() => ({
          text: document.body?.innerText || "",
          hasPassword: !!document.querySelector('input[type="password"]'),
        })).catch(() => ({ text: "", hasPassword: false }));
        return { ...piaStateFromText(p.text, p.hasPassword), text: p.text };
      };

      // Onboarding (GET STARTED -> SKIP), deterministic.
      for (let i = 0; i < 6; i++) {
        const clicked = await target.evaluate(() => {
          const els = [...document.querySelectorAll("button, a, [role='button']")]
            .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          const t = els.find((e) => /^get started$/i.test((e.textContent || "").trim())) ||
                    els.find((e) => /^skip$/i.test((e.textContent || "").trim()));
          if (!t) return null;
          const label = t.textContent.trim(); t.click(); return label;
        }).catch(() => null);
        if (!clicked) break;
        log(`[Tier0] Dismissed PIA onboarding ("${clicked}").`);
        await sleep(1200);
      }

      let state = await readState();
      if (state.loggedOut) {
        log("Paused — PIA extension logged out hai. Extension window mein login karo, phir Resume dabao.");
        onState("paused"); control.resume = false;
        while (!control.resume && !control.stopped) await sleep(500);
        if (control.stopped) throw new Error("Stopped by user.");
        log("Resumed by user."); onState("running");
        await sleep(1500);
        state = await readState();
        if (state.loggedOut)
          throw new Error("PIA extension abhi bhi logged out hai — login complete karke Run Agent dobara dabao. VPN connect NAHI hua.");
      }
      if (state.connected) {
        log(`[Tier0] ✓ PIA already connected${state.vpnIp ? ` (VPN IP ${state.vpnIp})` : ""}.`);
        return { ok: true, data: state.text.slice(0, 300) };
      }

      // Optional region selection (only if planner named one and the
      // popup does not already show it). Best-effort: the location
      // gate after this action is the real verification.
      const wantedRegion = String(action.location || "").trim();
      if (wantedRegion && !state.text.toLowerCase().includes(wantedRegion.toLowerCase())) {
        log(`[Tier0] Selecting PIA region: ${wantedRegion}…`);
        const picked = await target.evaluate(async (loc) => {
          const sleepIn = (ms) => new Promise((r) => setTimeout(r, ms));
          const label = [...document.querySelectorAll("button, a, [role='button'], div, span, li")]
            .filter((e) => /current region/i.test(e.textContent || ""))
            .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
          if (!label) return false;
          (label.closest("button, a, [role='button'], li, div") || label).click();
          await sleepIn(1200);
          const search = [...document.querySelectorAll("input")]
            .find((i) => i.offsetParent !== null && i.type !== "password");
          if (search) {
            const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), "value")?.set;
            setter ? setter.call(search, loc) : (search.value = loc);
            search.dispatchEvent(new Event("input", { bubbles: true }));
            search.dispatchEvent(new Event("change", { bubbles: true }));
            await sleepIn(1200);
          }
          const norm = (v) => (v || "").trim().toLowerCase().replace(/\s+/g, " ");
          const row = [...document.querySelectorAll("button, a, li, [role='option'], [role='button'], div, span")]
            .filter((e) => e.offsetParent !== null && norm(e.textContent).includes(norm(loc)))
            .sort((a, b) => norm(a.textContent).length - norm(b.textContent).length)[0];
          if (!row) return false;
          row.click();
          return true;
        }, wantedRegion).catch(() => false);
        log(picked ? `[Tier0] Region "${wantedRegion}" selected.` :
          `[Tier0] ⚠ Region "${wantedRegion}" picker mein nahi mila — current region par connect kar raha hoon, location gate verify karega.`);
        await sleep(1500);
        state = await readState();
        if (state.connected) {
          log(`[Tier0] ✓ PIA connected after region select${state.vpnIp ? ` (VPN IP ${state.vpnIp})` : ""}.`);
          return { ok: true, data: state.text.slice(0, 300) };
        }
      }

      // ---- Click diagnostics + robust click sequence ----
      // 2026-12-25: popup rendered, "clicking connect" logged, state
      // never changed in 30s. Log the popup's actual controls before/
      // after every attempt so the next log shows WHAT was clicked.
      const snapshotControls = async (label) => {
        const controls = await target.evaluate(() => {
          const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
          return [...document.querySelectorAll("button, [role='switch'], [role='button'], input, a, select")]
            .filter(vis).slice(0, 25).map((e) => {
              const r = e.getBoundingClientRect();
              return {
                tag: e.tagName.toLowerCase(), type: e.getAttribute("type") || "",
                role: e.getAttribute("role") || "",
                aria: e.getAttribute("aria-label") || "",
                ariaChecked: e.getAttribute("aria-checked") || "",
                title: e.getAttribute("title") || "",
                cls: typeof e.className === "string" ? e.className.slice(0, 60) : "",
                id: e.id || "", checked: !!e.checked,
                text: (e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40),
                x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
                w: Math.round(r.width), h: Math.round(r.height),
              };
            });
        }).catch(() => []);
        log(`[Tier0] PIA popup controls (${label}): ` +
          (controls.length ? controls.map((c) =>
            `<${c.tag}${c.type ? ":" + c.type : ""}${c.role ? " role=" + c.role : ""}` +
            `${c.aria ? ` aria="${c.aria}"` : ""}${c.ariaChecked ? ` aria-checked=${c.ariaChecked}` : ""}` +
            `${c.checked ? " checked" : ""}${c.text ? ` "${c.text}"` : ""}` +
            `${c.cls ? ` class="${c.cls}"` : ""} @${c.x},${c.y} ${c.w}x${c.h}>`).join(" ") : "(none found)"));
        return controls;
      };
      const originalIp = state.text.match(/\bIP\s*(\d{1,3}(?:\.\d{1,3}){3})/i)?.[1] || "";
      await snapshotControls("before click");
      const issue0 = classifyPiaIssue(state.text);
      if (issue0) log(`[Tier0] ⚠ Popup issue detected: ${issue0} — popup text: "${state.text.replace(/\s+/g, " ").slice(0, 200)}"`);

      if (!state.connecting) {
        // Candidate targets in order; dedupe by coordinates. Real mouse
        // click at element centre first (DOM .click() can miss React
        // handlers / overlay hit-testing), DOM click as fallback.
        const findTargets = () => target.evaluate(() => {
          const els = [...document.querySelectorAll("button, [role='switch'], [role='button'], input[type='checkbox'], a, div, span, label")]
            .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
          const hint = (e) => `${e.getAttribute("aria-label") || ""} ${e.getAttribute("title") || ""} ${typeof e.className === "string" ? e.className : ""} ${e.id || ""}`;
          const desc = (e, why) => {
            const r = e.getBoundingClientRect();
            return { why, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2),
              label: `${e.tagName.toLowerCase()} aria="${e.getAttribute("aria-label") || ""}" class="${typeof e.className === "string" ? e.className.slice(0, 50) : ""}" text="${(e.textContent || "").trim().slice(0, 30)}"` };
          };
          const bySize = (a, b) => { const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect(); return ra.width * ra.height - rb.width * rb.height; };
          const out = [];
          const push = (e, why) => { if (e) out.push(desc(e, why)); };
          push(els.filter((e) => /power|connect|toggle/i.test(hint(e))).sort(bySize)[0], "power/connect hint");
          push(els.find((e) => e.getAttribute("role") === "switch"), "role=switch");
          push(els.find((e) => e.tagName === "INPUT" && e.type === "checkbox"), "checkbox input");
          push(els.filter((e) => /^(connect|turn on)$/i.test((e.textContent || "").trim())).sort(bySize)[0], "connect text");
          push(els.filter((e) => {
            const r = e.getBoundingClientRect();
            return e.querySelector("svg") && r.width >= 80 && r.height >= 80 &&
              r.top < 400 && getComputedStyle(e).cursor === "pointer";
          }).sort(bySize)[0], "large circular power icon");
          const seen = new Set();
          return out.filter((t) => { const k = `${t.x},${t.y}`; if (seen.has(k)) return false; seen.add(k); return true; });
        }).catch(() => []);
        let targets = await findTargets();
        if (!targets.length) {
          if (!stagehand) throw Object.assign(new Error("PIA connect button deterministic tareeqay se nahi mila aur Stagehand available nahi. Extension window check karo."), { vpnFailure: true, noStepLoopFallback: true });
          log("[Tier0] Connect button nahi mila — ek Tier1 Stagehand act try kar raha hoon…");
          await tier1Act("Click the power/connect button in the PIA VPN extension popup to turn the VPN on");
          targets = [];
        }
        const textBefore = state.text.replace(/\s+/g, " ").trim();
        for (const t of targets) {
          if (control.stopped) throw new Error("Stopped by user.");
          log(`[Tier0] Clicking PIA connect target (${t.why}): ${t.label} @${t.x},${t.y}…`);
          let clicked = false;
          if (target.mouse?.click) {
            await target.mouse.click(t.x, t.y).then(() => { clicked = true; }).catch(() => {});
          }
          if (!clicked) {
            clicked = await target.evaluate(({ x, y }) => {
              const e = document.elementFromPoint(x, y);
              if (!e) return false;
              (e.closest("button, [role='switch'], [role='button'], a, label") || e).click();
              return true;
            }, t).catch(() => false);
          }
          log(`[Tier0] Click ${clicked ? "sent" : "FAILED to send"} (${t.why}). Waiting 5s for state change…`);
          await sleep(5000);
          state = await readState();
          await snapshotControls(`after ${t.why} click`);
          log(`[Tier0] Popup text after click: "${state.text.replace(/\s+/g, " ").slice(0, 200)}"`);
          const issue = classifyPiaIssue(state.text);
          if (issue) log(`[Tier0] ⚠ Popup issue: ${issue}`);
          if (state.connected || state.connecting) break;
          if (state.text.replace(/\s+/g, " ").trim() !== textBefore) {
            log("[Tier0] Popup text changed after click — verify phase mein ja raha hoon (dobara click nahi, toggle off ho sakta hai).");
            break;
          }
          log(`[Tier0] State unchanged after ${t.why} click — next target try kar raha hoon…`);
        }
      } else {
        log("[Tier0] PIA already connecting — wait kar raha hoon (dobara click nahi, toggle off ho jata).");
      }

      // Verify up to 60s: VPN IP present (not "-") / Connected state /
      // public IP changed. Re-open popup if it closed after click.
      const popupUrl = `chrome-extension://${(detected || { id: PIA_EXTENSION_ID }).id}/${(detected?.popupPath) || "popup.html"}`;
      for (let i = 0; i < 30; i++) {
        await sleep(2000);
        if (control.stopped) throw new Error("Stopped by user.");
        state = await readState();
        if (!state.text.trim()) {
          log("[Tier0] Popup blank/closed lag raha hai — dobara khol raha hoon…");
          await target.goto(popupUrl).catch(() => {});
          await sleep(2000);
          state = await readState();
        }
        const currentIp = state.text.match(/\bIP\s*(\d{1,3}(?:\.\d{1,3}){3})/i)?.[1] || "";
        if (state.connected || (state.vpnIp && state.vpnIp !== "-") ||
            (originalIp && currentIp && currentIp !== originalIp && !/not connected/i.test(state.text))) {
          log(`[Tier0] ✓ PIA connected and verified${state.vpnIp ? ` (VPN IP ${state.vpnIp})` : ""}.`);
          return { ok: true, data: state.text.slice(0, 300) };
        }
        if (i % 5 === 4)
          log(`[Tier0] Verify ${((i + 1) * 2)}s/60s — popup text: "${state.text.replace(/\s+/g, " ").slice(0, 160)}"`);
      }
      const issue = classifyPiaIssue(state.text);
      throw Object.assign(new Error(
        `PIA connect click ho gaya lekin 60s mein connected state verify nahi hua ` +
        `(popup text: "${state.text.replace(/\s+/g, " ").slice(0, 200)}"` +
        `${issue ? `; detected issue: ${issue}` : ""}). ` +
        `Extension window mein check karo: login hai? subscription active hai? ` +
        `region selected hai? koi permission/error prompt hai? Ek dafa manually ` +
        `connect button click karke dekho kya hota hai. VPN connected NAHI mana gaya — aage proceed nahi hoga.`),
        { vpnFailure: true, noStepLoopFallback: true, popupText: state.text });
    }

    // VPN failure = PAUSE for user (need_user), never step-loop fallback,
    // never proceed. Resume retries ONLY vpn_connect; Stop ends the run.
    async function vpnConnect(action = {}) {
      for (;;) {
        try {
          return await vpnConnectOnce(action);
        } catch (e) {
          if (control.stopped || /Stopped by user/.test(e.message || "")) throw e;
          if (isRpcClosedError(e)) throw e; // reconnect+retry same action
          e.vpnFailure = true; e.noStepLoopFallback = true;
          log(`⛔ VPN connect nahi hua — task PAUSED hai, aage proceed NAHI hoga aur step-loop fallback bhi nahi chalega.`);
          log(`Paused — needs you: ${e.message}`);
          log(`Extension window mein manually check karo (login / subscription / region / permission), ` +
            `chaaho to khud connect karke phir Resume dabao — Resume sirf vpn_connect dobara try karega.`);
          onState("paused"); control.resume = false;
          while (!control.resume && !control.stopped) await sleep(500);
          if (control.stopped) throw new Error("Stopped by user.");
          log("Resumed by user — sirf vpn_connect retry kar raha hoon…");
          onState("running");
        }
      }
    }

    async function executeRouted(action, stepLabel) {
      if (control.stopped) throw new Error("Stopped by user.");
      const state = await pageState(page);
      wfState.currentUrl = state.url;
      const origin = originOf(state.url);
      if (action.type === "new_tab" || action.type === "switch_tab") {
        if (action.type === "switch_tab") {
          const st = await switchToTab(Math.floor(action.amount) || 0);
          usage.tier0();
          log(`${stepLabel} [Tier0 free] ✓ switch_tab (tab ${wfState.currentTab}: ${st.url})`);
          recorded.push(action);
          return { ok: true, data: st.url };
        }
        // Duplicate-tab guard: a second new_tab for an origin this
        // run already opened reuses that tab (navigating it if the
        // URL differs) instead of resetting the site in a fresh tab.
        const decision = tabDecision(await tabUrls(), action.url, {
          explicitNewTab: true,
          openedOrigins: [...openedTabOrigins],
          allowDuplicate: action.allowDuplicate,
        });
        if (decision.action === "reuse") {
          let st = await switchToTab(decision.index);
          log(`${stepLabel} [Tier0] Duplicate-tab guard: ${decision.origin} already open in tab ${decision.index} — reusing it instead of opening another tab.`);
          if (action.url && st.url !== action.url) {
            await executor.execute({ type: "navigate", url: action.url });
            st = await waitForPageContent(decision.origin);
          }
          usage.tier0();
          log(`${stepLabel} [Tier0 free] ✓ new_tab (reused tab ${wfState.currentTab}: ${st.url})`);
          recorded.push(action);
          return { ok: true, data: st.url };
        }
        page = await browser.context.newPage();
        pages = await browser.context.pages();
        if (decision.origin) openedTabOrigins.add(decision.origin);
        await switchToTab(pages.indexOf(page));
        if (action.url) {
          await page.goto(action.url).catch((e) => { throw new Error(`New tab navigation failed: ${e.message}`); });
        }
        const st = await waitForPageContent(decision.origin);
        usage.tier0();
        log(`${stepLabel} [Tier0 free] ✓ new_tab (tab ${wfState.currentTab}: ${st.url})`);
        recorded.push(action);
        return { ok: true, data: st.url };
      }
      if (action.type === "vpn_connect" ||
          (action.type === "navigate" && /^chrome-extension:\/\//i.test(action.url || ""))) {
        // Deterministic routine; planner extension IDs are never used.
        if (action.type === "navigate")
          log(`${stepLabel} [Tier0] Planner extension URL ignored (${action.url}) — using detected PIA extension instead.`);
        const r = await vpnConnect(action);
        usage.tier0();
        log(`${stepLabel} [Tier0 free] ✓ vpn_connect (verified connected)`);
        recorded.push({ type: "vpn_connect", location: action.location || "" });
        return r;
      }
      if (TIER0_TYPES.includes(action.type)) {
        // Navigate reuses an existing same-origin tab instead of
        // leaving the work split across duplicate tabs.
        if (action.type === "navigate" && action.url &&
            originOf(action.url) && originOf(action.url) !== origin) {
          const decision = tabDecision(await tabUrls(), action.url, {});
          if (decision.action === "reuse") {
            await switchToTab(decision.index);
            log(`${stepLabel} [Tier0] Reusing existing tab ${decision.index} for ${decision.origin} (navigate).`);
          }
          openedTabOrigins.add(originOf(action.url));
        }
        // Cached locator first (global, validated before reuse).
        let act = { ...action };
        let key = "";
        if ((action.type === "click" || action.type === "type") && action.name && !action.selector) {
          key = locatorKey(origin, action.role, action.name);
          const hit = cache[key];
          if (hit?.selector) {
            act = { ...action, selector: hit.selector };
            log(`${stepLabel} [Tier0/cache ${hit.status}] ${action.type} ${action.role} "${action.name}"`);
          }
        }
        try {
          const r = await executor.execute(act);
          usage.tier0();
          if (key && cache[key]) updateCache(cacheRecord(cache, key, true));
          if ((action.type === "click" || action.type === "type") && action.name && r.selector && !cache[key]) {
            updateCache(cachePut(cache, { origin, role: action.role, name: action.name, selector: r.selector }));
          }
          log(`${stepLabel} [Tier0 free] ✓ ${action.type} ${action.name || action.url || ""}`);
          // Read results (and any saveAs) go into workflow state —
          // previously Tier-0 read data was returned and dropped, so
          // later {{state.key}} references resolved to nothing.
          if (action.type === "read" && r.data != null) {
            extracted.push(r.data);
            log(saveToWorkflowState(wfState, action, r.data).logLine);
          } else if (action.saveAs) {
            log(saveToWorkflowState(wfState, action,
              action.type === "type" ? action.value : (r.data ?? "")).logLine);
          }
          recorded.push(action);
          return r;
        } catch (e) {
          if (isRpcClosedError(e)) throw e; // connection died: reconnect+retry, not AI repair
          if (key && cache[key]) updateCache(cacheRecord(cache, key, false));
          if (action.type !== "click" && action.type !== "type") {
            // Navigate/scroll/wait/read failures are real failures —
            // a Stagehand "click" repair cannot fix a blocked page
            // and only masks the error (2026-12-25 VPN log).
            log(`${stepLabel} [Tier0] ✗ ${e.message}`);
            throw e;
          }
          log(`${stepLabel} [Tier0] ✗ ${e.message} — escalating to Tier1 Stagehand (AI repair)…`);
          const instr = action.type === "type"
            ? `type "${action.value}" into the ${action.role || "field"} "${action.name}"`
            : `click the ${action.role || "element"} "${action.name}"`;
          await tier1Act(instr);
          log(`${stepLabel} [Tier1] ✓ repaired via Stagehand`);
          await learnLocator(action);
          recorded.push(action);
          return { ok: true, repaired: true };
        }
      }
      if (action.type === "act") {
        log(`${stepLabel} [Tier1] act: ${action.instruction}`);
        await tier1Act(action.instruction);
        recorded.push(action);
        return { ok: true };
      }
      if (action.type === "extract") {
        log(`${stepLabel} [Tier1] extract: ${action.instruction}`);
        const result = await withTimeout(() => withFallback("extract", (c) =>
          stagehand.extract(action.instruction, { model: { modelName: `google/${c.model}`, apiKey: c.apiKey } })),
          90000, "Stagehand extract");
        const rawData = result?.data ?? result;
        const data = typeof rawData === "string" ? rawData
          : JSON.stringify(rawData, null, 2);
        extracted.push(data);
        log(`  Extracted: ${String(data).slice(0, 300)}`);
        // Save structured (saveToWorkflowState unwraps {extraction:…}
        // and parses JSON) so {{state.key.field}} resolves later.
        log(saveToWorkflowState(wfState, action, rawData).logLine);
        recorded.push(action);
        return { ok: true, data: rawData };
      }
      if (action.type === "decision") {
        log(`${stepLabel} [Tier2] decision: ${action.question}`);
        const st = await pageState(page);
        const reply = await withFallback("decision", (c) => askGemini({
          apiKey: c.apiKey, model: c.model,
          prompt: `Task: ${instruction}\nPage: ${st.url}\nText:\n${st.text}\n` +
            (extracted.length ? `Data extracted so far:\n${extracted.slice(-3).join("\n").slice(0, 2000)}\n` : "") +
            `Workflow state: ${JSON.stringify({ extracted: wfState.extracted, selected: wfState.selected, currentUrl: wfState.currentUrl }).slice(0, 1500)}\n` +
            `Question: ${action.question}\n` +
            (action.expect ? `Answer exactly "${action.expect}" if that is correct, otherwise give the correct short answer.\n` : "") +
            `Reply ONLY JSON {"answer":"...","output":"..."}`,
        }));
        extracted.push(reply);
        log(`  Decision: ${String(reply).slice(0, 300)}`);
        if (action.saveAs) log(saveToWorkflowState(wfState, action, reply).logLine);
        recorded.push(action);
        return { ok: true, data: reply };
      }
      if (action.type === "need_user") {
        log(`Paused — needs you: ${action.message}`);
        onState("paused"); control.resume = false;
        while (!control.resume && !control.stopped) await sleep(500);
        if (control.stopped) throw new Error("Stopped by user.");
        log("Resumed by user."); onState("running");
        recorded.push(action);
        return { ok: true };
      }
      throw new Error(`Router: unsupported action ${action.type}`);
    }

    // Indexed router loop. Decision actions are GATES: the answer is
    // evaluated deterministically against `expect`; on failure the
    // plan stops (or retries from an earlier step, bounded) and later
    // actions NEVER run. A failed action throws with the completed
    // steps attached so the caller can resume, not restart.
    async function runActions(actions, label, { statusCeiling = null } = {}) {
      const list = (actions || []).map(normalizeAction).filter(Boolean);
      wfState.pending = list.map((a, idx) => describeAction(a, idx + 1));
      const completed = [];
      const records = []; // verification evidence per action
      const gateRetries = {};
      let steps = 0;
      let i = 0;
      while (i < list.length) {
        const resolved = resolveStateReferencesDetailed([list[i]], wfState);
        let action = resolved.actions[0];
        if (maxSteps !== 0 && steps >= maxSteps) break;
        steps += 1;
        const stepLabel = `${label} ${i + 1}:`;
        // Hard-fail BEFORE execution on any unresolved placeholder
        // (missing state key, whole-object interpolation, missing
        // replay variable): a literal {{...}} must never be typed,
        // navigated, or reported as output.
        const unresolved = findUnresolvedPlaceholders(action);
        if (unresolved.length) {
          const reasons = resolved.unresolved
            .map((u) => `${u.placeholder}: ${u.reason}`).join("; ") ||
            `unresolved placeholder(s): ${unresolved.join(", ")}`;
          const record = { step: i + 1, type: action.type, critical: true,
            verified: false, evidence: `unresolved placeholder — ${reasons}` };
          records.push(record); wfState.verifications.push(record);
          const status = finalStatus(records, { reachedDone: false, statusCeiling });
          const summary = `Step ${i + 1} (${action.type}) NOT executed: ${reasons}. ` +
            `Task NOT completed — status ${status}. Later actions were not executed.`;
          log(`⛔ ${stepLabel} ${summary}`);
          return { done: false, status, verificationFailed: true, steps, completed, records,
            output: "", summary };
        }
        if (action.type === "done") {
          // Done is a claim, not proof: final status derives from
          // verification records of all preceding required actions.
          const status = finalStatus(records, { reachedDone: true, statusCeiling });
          return { done: status === "SUCCESS", status, steps, completed, records,
            output: action.output, summary: action.summary };
        }
        const verify = verifyFor(action);
        let result = null, verdict = null, lastError = null;
        const nonIdempotent = isNonIdempotentAction(action);
        let executedOnce = false;
        let beforeProbe = {};
        // Verification gate with limited recovery: re-check after a
        // wait, then retry (escalating via executeRouted's Tier1
        // repair for click/type) max 2 retries. Never success
        // without verification evidence. NON-IDEMPOTENT actions
        // (act, submit/post/send/share-like clicks, type+Enter) are
        // executed at most ONCE: retries only re-probe, so a
        // false-fail verification can never duplicate a submission.
        for (let attempt = 0; attempt <= 2; attempt++) {
          if (attempt === 0)
            beforeProbe = await executor.probe(verify, action).catch(() => ({}));
          const before = beforeProbe;
          if (executedOnce && nonIdempotent) {
            log(`${stepLabel} [Verify] non-idempotent ${action.type} — re-probing only, will NOT re-execute (duplicate-submit protection).`);
          } else {
            try {
              result = await withRpcRetry(stepLabel, () => executeRouted(action, stepLabel));
              lastError = null;
            } catch (e) {
              lastError = e;
              if (control.stopped || isVpnConnectFailure(e) || /quota khatam|high demand/.test(e.message || "")) {
                e.completedSteps = completed; e.failedStepLabel = describeAction(action, i + 1);
                e.partialExecution = completed.length > 0; e.records = records;
                throw e;
              }
              log(`${stepLabel} [Verify] attempt ${attempt + 1} execution failed: ${e.message}`);
            }
            executedOnce = true;
          }
          // Poll the verification condition (up to 700ms) instead
          // of sleeping 700ms after every action: pass as soon as
          // the DOM proves it, fail with the last probe as evidence.
          let probe = {};
          const deadline = Date.now() + (lastError ? 0 : 700);
          for (;;) {
            probe = await executor.probe(verify, action).catch(() => ({}));
            if (result?.data != null) probe.data = result.data;
            if (action.type === "vpn_connect") probe.vpnConnected = !lastError;
            verdict = lastError
              ? { passed: false, evidence: `execution error: ${lastError.message}` }
              : evaluateVerification(verify, probe, before);
            if (verdict.passed || Date.now() >= deadline) break;
            await sleep(100);
          }
          wfState.currentUrl = probe.url || wfState.currentUrl;
          log(`${stepLabel} [Verify ${verdict.passed ? "✓ PASS" : verdict.unverified ? "? UNVERIFIED" : "✗ FAIL"}] ${action.type}: ${verdict.evidence}`);
          if (verdict.passed) break;
          // UNVERIFIED (click/act, no planner verify, no observable
          // effect): do not retry/re-click (toggle/duplicate risk),
          // do not stop the plan — record it and cap status PARTIAL.
          if (verdict.unverified && !lastError) break;
          // Inspect page state before recovery (deterministic, no AI).
          const st = await pageState(page);
          log(`${stepLabel} [Verify] page state: url=${st.url} title="${st.title}" text="${st.text.slice(0, 160)}"`);
          if (attempt < 2) {
            // Rate-limit/error page: bounded backoff before
            // re-navigating instead of hammering the site.
            const errorPage = looksLikeErrorPage({ title: st.title, text: st.text });
            const backoffMs = errorPage ? (attempt === 0 ? 3000 : 6000) : 400;
            log(`${stepLabel} [Verify] recovery retry ${attempt + 1}/2${errorPage ? ` — error/rate-limit page, waiting ${backoffMs / 1000}s before retry` : nonIdempotent ? " (re-probe only — non-idempotent action will not re-execute)" : " (escalating execution tier where applicable)"}…`);
            await sleep(backoffMs);
          }
        }
        const record = { step: i + 1, type: action.type, critical: action.critical,
          verified: !!verdict?.passed, unverified: !!verdict?.unverified,
          evidence: verdict?.evidence || "" };
        records.push(record);
        wfState.verifications.push(record);
        if (!verdict?.passed && !verdict?.unverified) {
          const status = finalStatus(records, { reachedDone: false, statusCeiling });
          const summary = `Verification failed at step ${i + 1} (${action.type}): ${verdict?.evidence}. ` +
            `Task NOT completed — status ${status}. Later actions were not executed.`;
          log(`⛔ ${summary}`);
          return { done: false, status, verificationFailed: true, steps, completed, records,
            output: "", summary };
        }
        completed.push(describeAction(action, i + 1));
        wfState.completed = [...completed];
        wfState.pending = list.slice(i + 1).map((a, idx) => describeAction(a, i + 2 + idx));

        if (action.type === "decision") {
          const gate = evaluateGate(action, result?.data);
          const outcome = gateOutcome(action, gate.passed, gateRetries[i] || 0);
          if (gate.passed) {
            log(`${stepLabel} [Gate ✓ PASS] answer "${gate.answer}" matches expect "${gate.expect || "yes"}" — proceeding.`);
          } else {
            log(`${stepLabel} [Gate ✗ FAIL] answer "${gate.answer}" ≠ expect "${gate.expect || "yes"}"` +
              (action.failMessage ? ` — ${action.failMessage}` : ""));
          }
          if (outcome.action === "stop") {
            const summary = action.failMessage ||
              `Gate failed at step ${i + 1}: "${action.question}" answered "${gate.answer}", expected "${gate.expect || "yes"}"` +
              (outcome.exhausted ? ` (retries exhausted: ${action.maxRetries})` : "") +
              `. Plan stopped — later actions were NOT executed.`;
            log(`⛔ ${summary}`);
            return { done: false, status: "FAILED", gateStopped: true, steps, completed, records, output: "", summary };
          }
          if (outcome.action === "goto") {
            gateRetries[i] = (gateRetries[i] || 0) + 1;
            log(`${stepLabel} [Gate] ${gate.passed ? "branching" : `retry ${gateRetries[i]}/${action.maxRetries}`} → back to step ${outcome.stepIndex + 1}.`);
            i = Math.min(Math.max(outcome.stepIndex, 0), list.length - 1);
            continue;
          }
        }
        i += 1;
      }
      const status = finalStatus(records, { reachedDone: false, statusCeiling });
      return { done: false, status, steps, completed, records, output: "",
        summary: status === "SUCCESS" ? "" : `Plan ended without verified completion (status ${status}).` };
    }

    // Replay mode: recorded workflow, zero AI unless a step breaks.
    if (workflow?.actions?.length) {
      log(`▶ Replaying workflow "${workflow.name}" (${workflow.actions.length} actions, variables: ${JSON.stringify(variables)}) — Tier0, zero AI calls unless repair needed.`);
      const r = await runActions(sanitizePlan(substituteVariables(workflow.actions, variables), workflow.instruction || instruction), "Replay");
      log(usage.summary());
      log(`Verification report:\n${verificationReport(r.records)}`);
      return {
        status: r.gateStopped ? "gate_stopped" : (r.status || "FAILED"), steps: r.steps, usage: usage.usage,
        state: wfState, verifications: r.records,
        output: [r.output, ...extracted].filter(Boolean).join("\n"),
        summary: r.summary || `Workflow replayed: ${workflow.name}`,
      };
    }

    // Planner-once: one Gemini call -> structured plan -> Router.
    if (keys.length) {
      try {
        const state = await pageState(page);
        log("[Tier2] Planning once with Gemini (structured plan)…");
        // Plan-coverage check: every requested stage must be mapped
        // to plan steps. Incomplete coverage re-plans ONCE with the
        // gaps named; still incomplete => fail planning BEFORE any
        // action executes (never silently SUCCESS, no step-loop
        // fallback that would bypass the check). Required work
        // marked critical:false proceeds only with a PARTIAL ceiling.
        let plan = null, coverage = null, requirements = [];
        for (let planAttempt = 0; planAttempt <= 1; planAttempt++) {
          const reply = await withFallback("planner", (c) => askGemini({
            apiKey: c.apiKey, model: c.model,
            prompt: buildPlanPrompt({ instruction, profile, fields, page: state,
              coverageFeedback: planAttempt && coverage
                ? [...coverage.fatal, ...coverage.ceiling].join("; ") : "" }),
          }));
          const detailed = parsePlanDetailed(reply);
          if (!detailed?.actions?.length) { plan = null; break; }
          requirements = detailed.requirements;
          plan = sanitizePlan(detailed.actions, instruction);
          coverage = validatePlanCoverage({
            actions: plan, requirements, unknownTypes: detailed.unknownTypes });
          if (coverage.nonCriticalSteps.length)
            log(`[Coverage] ⚠ Non-critical step(s) in plan: ${coverage.nonCriticalSteps.join(", ")} (critical:false — surfaced, not hidden).`);
          if (!coverage.fatal.length && !coverage.ceiling.length) {
            log(`[Coverage ✓] ${requirements.length} requirement(s) mapped to plan steps: ` +
              requirements.map((r) => `"${r.requirement}" → step(s) ${r.steps.join(",")}`).join("; "));
            break;
          }
          log(`[Coverage ✗] Plan coverage incomplete: ${[...coverage.fatal, ...coverage.ceiling].join("; ")}`);
          if (planAttempt === 0)
            log("[Coverage] Re-planning once with the missing requirement(s) named…");
        }
        if (plan?.length && coverage?.fatal.length) {
          const summary = `Planning failed coverage check after one re-plan: ${coverage.fatal.join("; ")}. ` +
            `No actions were executed — a plan that omits a requested stage must not run as if complete.`;
          log(`⛔ ${summary}`);
          log(usage.summary());
          return { status: "FAILED", steps: 0, usage: usage.usage, state: wfState,
            verifications: [], output: extracted.join("\n"), summary };
        }
        if (plan?.length) {
          const statusCeiling = coverage?.ceiling.length ? "PARTIAL" : null;
          if (statusCeiling)
            log(`[Coverage] Proceeding with PARTIAL ceiling: ${coverage.ceiling.join("; ")}`);
          log(`Plan: ${plan.length} actions (${plan.map((a) => a.type).join(", ")})`);
          const r = await runActions(plan, "Plan", { statusCeiling });
          log(usage.summary());
          if (r.gateStopped) {
            // Gate said stop: task is intentionally NOT continued, no
            // step-loop fallback, no workflow recorded as success.
            log(`Verification report:\n${verificationReport(r.records)}`);
            return {
              status: "gate_stopped", steps: r.steps, usage: usage.usage,
              state: wfState, verifications: r.records,
              output: extracted.join("\n"), summary: r.summary,
            };
          }
          log(`Verification report:\n${verificationReport(r.records)}`);
          if (coverage?.nonCriticalSteps.length)
            log(`[Coverage] Note: step(s) ${coverage.nonCriticalSteps.join(", ")} were marked critical:false by the planner.`);
          const status = r.status || finalStatus(r.records,
            { reachedDone: r.done, statusCeiling: coverage?.ceiling.length ? "PARTIAL" : null });
          // Record a reusable workflow ONLY on verified SUCCESS.
          const wf = status === "SUCCESS" && recorded.length
            ? makeWorkflow({ instruction, actions: recorded }) : null;
          if (wf) log(`💾 Workflow recorded globally: "${wf.name}" (${wf.actions.length} actions) — replay zero-AI on any profile.`);
          else log(`Workflow NOT recorded — status ${status} (only verified SUCCESS is recorded).`);
          return {
            status, steps: r.steps, usage: usage.usage,
            workflow: wf, state: wfState, verifications: r.records,
            output: [r.output, ...extracted].filter(Boolean).join("\n"),
            summary: status === "SUCCESS"
              ? (r.summary || "Completed — all required actions verified.")
              : (r.summary || `Task ${status}: required outcome was not verified.`),
          };
        }
        log("Planner-once reply not a valid plan — falling back to step-by-step loop.");
      } catch (e) {
        if (control.stopped) throw e;
        // Quota/503 already exhausted the whole model+key chain in
        // withFallback; the step loop would only burn more calls.
        if (/quota khatam|high demand.*saaray models/.test(e.message || "")) throw e;
        if (isVpnConnectFailure(e)) throw e; // VPN gate: pause/stop only, NEVER step-loop
        if (e.partialExecution) {
          // Resume from the failure point with completed steps marked
          // done — NEVER restart the task from step 1.
          history = buildResumeHistory(e.completedSteps, e.failedStepLabel, e.message);
          log(`Hybrid plan failed at ${e.failedStepLabel} (${e.message}) — resuming in step-by-step loop from there; ${e.completedSteps.length} completed step(s) will not repeat.`);
        } else {
          log(`Hybrid plan execution failed before any action completed (${e.message}) — falling back to step-by-step loop.`);
        }
      }
    }

    for (let step = 1; maxSteps === 0 || step <= maxSteps; step++) {
      if (control.stopped) {
        return { status: "stopped", output: extracted.join("\n"), summary: "Stopped by user.", steps: step - 1 };
      }
      const state = await pageState(page);
      const prompt = buildPlannerPrompt({
        instruction, profile, fields, history, page: state,
      });
      const reply = await withFallback("planner", (c) =>
        askGemini({ apiKey: c.apiKey, model: c.model, prompt }));
      const plan = parsePlannerResponse(reply);
      if (!plan) {
        log(`Step ${step}: planner reply not understood, retrying…`);
        history.push("Planner reply was invalid JSON; asked again.");
        continue;
      }
      log(`Step ${step}: ${plan.action}${plan.reason ? ` — ${plan.reason}` : ""}`);

      if (plan.action === "done") {
        const output = [plan.output, ...extracted].filter(Boolean).join("\n");
        // A planner "done" is a claim, not proof. If the task was to
        // post/submit/create and the page still shows an empty
        // composer with a disabled submit, it is NOT done.
        const probe = await executor.probe({}, {}).catch(() => ({}));
        const wantsSubmit = /post|submit|publish|create|share|send/i.test(instruction);
        if (wantsSubmit && probe.submitDisabled && !String(probe.inputValue || "").trim()) {
          const summary = "Planner claimed done but verification failed: composer is empty and submit button is disabled — requested operation was NOT completed.";
          log(`⛔ ${summary}`);
          log(usage.summary());
          return { status: "PARTIAL", output, summary, steps: step, usage: usage.usage, state: wfState };
        }
        log(`Done (verified final state: ${probe.url || "?"}). ${plan.summary || ""}`);
        log(usage.summary()); return { status: "SUCCESS", output, summary: plan.summary, steps: step, usage: usage.usage, state: wfState };
      }

      if (plan.action === "need_user") {
        log(`Paused — needs you: ${plan.message}`);
        onState("paused");
        control.resume = false;
        while (!control.resume && !control.stopped) await sleep(500);
        if (control.stopped) {
          return { status: "stopped", output: extracted.join("\n"), summary: "Stopped while paused.", steps: step };
        }
        log("Resumed by user.");
        onState("running");
        history.push(`Paused for user: ${plan.message}. User completed it manually and resumed.`);
        continue;
      }

      if (plan.action === "vpn_connect" ||
          (plan.action === "goto" && /^chrome-extension:\/\//i.test(plan.url || ""))) {
        // Never navigate a planner-invented extension ID.
        try {
          await withRpcRetry(`Step ${step} vpn_connect`, () => vpnConnect(plan));
          history.push("VPN connected via deterministic PIA routine and verified (VPN IP/Connected state).");
        } catch (e) {
          if (control.stopped) throw e;
          log(`  ✗ vpn_connect failed: ${e.message}`);
          return { status: "gate_stopped", output: extracted.join("\n"),
            summary: `VPN connect failed — task stopped, aage proceed nahi kiya. ${e.message}`,
            steps: step, usage: usage.usage };
        }
        continue;
      }

      if (plan.action === "goto") {
        if (!/^https?:\/\//i.test(plan.url)) {
          history.push(`Rejected invalid URL: ${plan.url}`);
          continue;
        }
        // Reuse an existing same-origin tab; never pile up duplicates.
        const decision = tabDecision(await tabUrls(), plan.url, {});
        if (decision.action === "reuse" && originOf((await pageState(page)).url) !== decision.origin) {
          await switchToTab(decision.index);
          log(`  Reusing existing tab ${decision.index} for ${decision.origin}.`);
        }
        openedTabOrigins.add(originOf(plan.url));
        let navError = null;
        await page.goto(plan.url).catch((e) => { navError = e; });
        const landed = await waitForPageContent(originOf(plan.url));
        if (isNavigationError(navError?.message) || isNavigationError(landed.text) ||
            /^chrome-error:/i.test(landed.url)) {
          log(`  ✗ Navigation failed: ${plan.url} (${navError?.message || landed.url})`);
          history.push(`Navigation FAILED to ${plan.url}: ${navError?.message || "blocked/error page"}. That page did NOT load; do not act as if it did.`);
        } else {
          history.push(`Opened ${plan.url}`);
        }
        continue;
      }

      if (plan.action === "scroll") {
        // Deterministic verified scroll (Tier-0), not an AI act guess.
        try {
          const r = await executor.execute(
            { type: "scroll", direction: plan.direction, amount: plan.amount });
          log(`  ✓ ${r.data}`);
          history.push(`Scrolled ${plan.direction} (verified): ${r.data}. Page now shows new content below/above.`);
        } catch (e) {
          log(`  ✗ ${e.message}`);
          history.push(`Scroll FAILED: ${e.message} Do not repeat the same scroll; the page may be at its end or not scrollable.`);
        }
        continue;
      }

      if (plan.action === "act") {
        // Full approval: assigned task executes autonomously, no prompts.
        let result;
        try {
          result = await withTimeout(() => withRpcRetry(`Step ${step} act`, () => withFallback("act", (c) =>
            stagehand.act(plan.instruction, {
              model: { modelName: `google/${c.model}`, apiKey: c.apiKey },
            }))), 90000, `Step ${step} act`);
        } catch (e) {
          if (control.stopped) throw e;
          log(`  ✗ ${e.message}`);
          history.push(`Act FAILED/timed out: ${plan.instruction} (${e.message}) Try a different approach; do not repeat the same stuck action.`);
          continue;
        }
        const ok = result?.success !== false;
        log(ok ? `  ✓ ${plan.instruction}` : `  ✗ failed: ${plan.instruction}`);
        history.push(`${ok ? "Did" : "Tried but failed"}: ${plan.instruction}`);
        await waitForPageContent("", 1000);
        continue;
      }

      if (plan.action === "extract") {
        let result;
        try {
          result = await withTimeout(() => withRpcRetry(`Step ${step} extract`, () => withFallback("extract", (c) =>
            stagehand.extract(plan.instruction, {
              model: { modelName: `google/${c.model}`, apiKey: c.apiKey },
            }))), 90000, `Step ${step} extract`);
        } catch (e) {
          if (control.stopped) throw e;
          log(`  ✗ ${e.message}`);
          history.push(`Extract FAILED/timed out: ${plan.instruction} (${e.message})`);
          continue;
        }
        const rawData = result?.data ?? result;
        const data =
          typeof rawData === "string"
            ? rawData
            : JSON.stringify(rawData, null, 2);
        extracted.push(data);
        // Was `action.saveAs` here — `action` does not exist in the
        // step loop, so every step-loop extract threw ReferenceError
        // and the value never reached workflow state.
        log(`  Extracted: ${String(data).slice(0, 300)}`);
        log(saveToWorkflowState(wfState, plan, rawData).logLine);
        history.push(`Extracted (${plan.instruction}): ${String(data).slice(0, 500)}`);
        continue;
      }
    }
    const summary =
      `Reached max steps (${maxSteps}) without finishing. ` +
      `Ye safety limit hai taake agent infinite loop mein API quota na kha jaye. ` +
      `Barhana hai to AI panel mein "Max steps" barha kar Save karo (1000 tak, ya 0 = unlimited), ` +
      `phir isi profile par dobara Run Agent dabao — Chrome window open chhodi hai, ` +
      `agent wahi se resume karega jahan ruka tha.`;
    log(`⚠ ${summary}`);
    return {
      status: "max_steps",
      output: extracted.join("\n"),
      summary,
      steps: maxSteps,
    };
  } finally {
    // NEVER close this profile's automation Chrome — not on success,
    // not on failure. Leave the window open so the user can inspect
    // the page / finish manually / resume; the next Run Agent
    // reconnects to it (DevToolsActivePort). Only detach Stagehand
    // and the CDP connection. Other profiles and the user's normal
    // Chrome are never touched.
    try { await stagehand?.close(); } catch {}
    try { await browser.disconnect(); } catch {}
    log("Chrome window left open for this profile (inspect/resume yahi se; next Run Agent isi window se reconnect karega). Other profiles untouched.");
    onState("idle");
  }
}

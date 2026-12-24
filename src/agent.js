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
} from "./agentLogic.js";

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
}) {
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
  async function tryReconnect() {
    try {
      const portFile = path.join(launcherDir, "DevToolsActivePort");
      const [port] = fs.readFileSync(portFile, "utf8").trim().split("\n");
      if (!port) return null;
      const cdpUrl = `http://127.0.0.1:${port.trim()}`;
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
  const history = [];
  const extracted = [];
  try {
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
    log(maxSteps === 0
      ? "Max steps: UNLIMITED (0) — run sirf task complete / Stop / quota khatam honay par rukega."
      : `Max steps: ${maxSteps} (safety limit — infinite loop aur API quota burn se bachao ke liye; AI panel se barha sakte ho, 0 = unlimited).`);
    onState("running");

    const pages = await browser.context.pages();
    const page = pages[0] || (await browser.context.newPage());
    try { await browser.context.setActivePage(page); } catch {}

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
        log(`Done. ${plan.summary || ""}`);
        return { status: "done", output, summary: plan.summary, steps: step };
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

      if (plan.action === "goto") {
        if (!/^https?:\/\//i.test(plan.url)) {
          history.push(`Rejected invalid URL: ${plan.url}`);
          continue;
        }
        await page.goto(plan.url).catch((e) => log(`Navigation note: ${e.message}`));
        await sleep(1500);
        history.push(`Opened ${plan.url}`);
        continue;
      }

      if (plan.action === "act") {
        // Full approval: assigned task executes autonomously, no prompts.
        const result = await withFallback("act", (c) =>
          stagehand.act(plan.instruction, {
            model: { modelName: `google/${c.model}`, apiKey: c.apiKey },
          }));
        const ok = result?.success !== false;
        log(ok ? `  ✓ ${plan.instruction}` : `  ✗ failed: ${plan.instruction}`);
        history.push(`${ok ? "Did" : "Tried but failed"}: ${plan.instruction}`);
        await sleep(1000);
        continue;
      }

      if (plan.action === "extract") {
        const result = await withFallback("extract", (c) =>
          stagehand.extract(plan.instruction, {
            model: { modelName: `google/${c.model}`, apiKey: c.apiKey },
          }));
        const data =
          typeof result?.data === "string"
            ? result.data
            : JSON.stringify(result?.data ?? result, null, 2);
        extracted.push(data);
        log(`  Extracted: ${String(data).slice(0, 300)}`);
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

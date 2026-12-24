// AI task agent: Gemini plans one step at a time, Stagehand executes it
// in the user's local Chrome profile (isolated launcher dir, so other
// profiles / the main Chrome instance are never touched).
//
// Stagehand v4.5 has act/observe/extract but no autonomous agent(), so
// the loop lives here: page state -> Gemini JSON action -> execute ->
// repeat until done / need_user / max steps / user stops.
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import { prepareIsolatedUserDataDir } from "./profiles.js";
import {
  buildPlannerPrompt,
  parsePlannerResponse,
  needsApproval,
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
    throw new Error(`Gemini API error ${res.status}: ${body}`);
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
 * requestApproval(actionText) -> Promise<boolean>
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
  model = "gemini-2.5-flash",
  maxSteps = 25,
  control,
  requestApproval = async () => true,
  log = () => {},
  onState = () => {},
}) {
  const launcherDir = prepareIsolatedUserDataDir(
    realUserDataDir,
    profile.dir,
    launcherBaseDir
  );
  log(`Launching Chrome profile "${profile.name}" (${profile.dir})…`);
  const browser = await localBrowser.launch({
    headless: false,
    executablePath: chromeExe || undefined,
    userDataDir: launcherDir,
    preserveUserDataDir: true,
    args: [
      `--profile-directory=${profile.dir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
      "--disable-session-crashed-bubble",
      "--noerrdialogs",
    ],
  });

  let stagehand = null;
  const history = [];
  const extracted = [];
  try {
    stagehand = await Stagehand.create({
      browser,
      model: { modelName: `google/${model}`, apiKey },
    });
    log("Stagehand connected (Gemini). Agent starting…");
    onState("running");

    const pages = await browser.context.pages();
    const page = pages[0] || (await browser.context.newPage());
    try { await browser.context.setActivePage(page); } catch {}

    for (let step = 1; step <= maxSteps; step++) {
      if (control.stopped) {
        return { status: "stopped", output: extracted.join("\n"), summary: "Stopped by user.", steps: step - 1 };
      }
      const state = await pageState(page);
      const prompt = buildPlannerPrompt({
        instruction, profile, fields, history, page: state,
      });
      const reply = await askGemini({ apiKey, model, prompt });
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
        if (needsApproval(plan.instruction)) {
          log(`Approval needed before: ${plan.instruction}`);
          const approved = await requestApproval(plan.instruction);
          if (!approved) {
            log("User declined that action; telling the agent to find another way.");
            history.push(`User DECLINED action: ${plan.instruction}. Do not retry it; finish or choose a different approach.`);
            continue;
          }
          log("Approved by user.");
        }
        const result = await stagehand.act(plan.instruction);
        const ok = result?.success !== false;
        log(ok ? `  ✓ ${plan.instruction}` : `  ✗ failed: ${plan.instruction}`);
        history.push(`${ok ? "Did" : "Tried but failed"}: ${plan.instruction}`);
        await sleep(1000);
        continue;
      }

      if (plan.action === "extract") {
        const result = await stagehand.extract(plan.instruction);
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
    return {
      status: "max_steps",
      output: extracted.join("\n"),
      summary: `Reached max steps (${maxSteps}) without finishing.`,
      steps: maxSteps,
    };
  } finally {
    // Close Stagehand's connection only; leave the Chrome window open so
    // the user can see/use the result. Never kill other profiles.
    try { await stagehand?.close(); } catch {}
    onState("idle");
  }
}

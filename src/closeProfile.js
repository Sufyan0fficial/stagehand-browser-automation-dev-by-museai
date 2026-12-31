// Close ONE Chrome profile, verified. Orchestration with injected OS
// dependencies so the decision/verification paths are unit-testable;
// src/main.js wires the real implementations from profiles.js.
//
// Scope isolation: every process this module can signal is re-matched
// by exact --user-data-dir immediately before signalling. It never
// kills by image name and never touches another profile's instance.
//
// Responsiveness (2026-12-31 freeze fix): every OS dependency is
// awaited (async child processes with their own hard timeouts in
// profiles.js), each stage is logged as it starts so the renderer
// shows live progress, and the whole operation has a hard deadline —
// on expiry it aborts with an honest FAILED naming the stage instead
// of leaving the button on "Closing…" forever. Nothing here may call
// a synchronous shell-out: that froze the Electron main process and
// the app showed "Chrome Profiles (Not Responding)".
import fs from "node:fs";
import path from "node:path";
import {
  classifyChromeProcesses,
  planClose,
  mainLaunchedFor,
  launcherDirFor,
  matchChromeWindows,
} from "./closeLogic.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One close at a time, globally. Two concurrent window enumerations
 * fighting over UIA was part of the freeze report (two rows stuck on
 * "Closing…"); a second Close click is ignored with a log line until
 * the in-flight close finishes or hits its deadline.
 */
export function createCloseCoordinator() {
  let activeDir = null;
  return {
    tryAcquire(profileDir) {
      if (activeDir) {
        return {
          ok: false,
          activeDir,
          reason:
            `Close already in progress for ${activeDir}; ignoring this ` +
            `Close click for ${profileDir} until it finishes.`,
        };
      }
      activeDir = profileDir;
      return { ok: true };
    },
    release(profileDir) {
      if (activeDir === profileDir) activeDir = null;
    },
    activeDir: () => activeDir,
  };
}

/**
 * Graceful CDP Browser.close for an automation instance, via the
 * DevToolsActivePort file in its launcher dir. Returns true if the
 * command was delivered; the caller verifies the process actually exits.
 */
export async function cdpBrowserClose(launcherDir, { timeoutMs = 4000 } = {}) {
  const portFile = path.join(launcherDir, "DevToolsActivePort");
  const [port] = fs.readFileSync(portFile, "utf8").trim().split("\n");
  if (!port) throw new Error("DevToolsActivePort has no port");
  const res = await fetch(`http://127.0.0.1:${port.trim()}/json/version`, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`CDP /json/version HTTP ${res.status}`);
  const { webSocketDebuggerUrl } = await res.json();
  if (!webSocketDebuggerUrl) throw new Error("CDP gave no webSocketDebuggerUrl");
  await new Promise((resolve, reject) => {
    const ws = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("CDP Browser.close timed out"));
    }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    ws.onmessage = () => { clearTimeout(timer); try { ws.close(); } catch {} resolve(); };
    // Chrome exits on Browser.close, which drops the socket — that is
    // the success signal too; verification polls the process afterwards.
    ws.onclose = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("CDP websocket error")); };
  });
  return true;
}

class CloseTimeout extends Error {
  constructor(stage, deadlineMs) {
    super(`timed out after ${deadlineMs}ms during stage: ${stage}`);
    this.code = "close-timeout";
    this.stage = stage;
  }
}

/**
 * deps (all may be async; every one must have its own hard timeout in
 * the real wiring — see profiles.js):
 *  getProcesses()      -> [{pid, commandLine}] running Chrome processes
 *  detectMainOpenDirs()-> [dir...] profiles with open windows in main
 *                         Chrome ([] when main Chrome is not running)
 *  cdpClose(launcherDir)
 *  terminatePid(pid, {force})  graceful (WM_CLOSE/SIGTERM) or force
 *  listChromeWindows({buttons}) -> [{hwnd, pid, title, className, buttons}]
 *                         or { windows, timedOut, degraded }
 *  closeChromeWindows(hwnds, expectedPids) -> [hwnd...] messaged
 *  sleep(ms), log(line)
 * profile: { dir, name, gaiaName, email }; allProfiles for matching.
 * Returns { ok, method, message, code?, stage?, stillMainOpen? }
 */
export async function closeProfile({
  profileDir,
  profileName = profileDir,
  profile = null,
  allProfiles = [],
  realUserDataDir,
  launcherBaseDir,
  agentRunning = false,
  assumeMainOpen = false,
  deps,
  verifyTimeoutMs = 10000,
  pollMs = 500,
  overallDeadlineMs = 45000,
}) {
  const {
    getProcesses, detectMainOpenDirs, cdpClose, terminatePid,
    listChromeWindows, closeChromeWindows,
  } = deps;
  // Diagnostics: every log line of this attempt is also collected and
  // appended to a persistent file (deps.diagnostics {path, append})
  // so a failed close on the user's machine produces sendable
  // evidence instead of another guessing round. The log panel is
  // below the fold in his view; the file path is surfaced in the
  // result/banner.
  const diagLines = [];
  const diagnosticsPath = deps.diagnostics?.path || null;
  const log = (line) => {
    diagLines.push(line);
    if (deps.log) deps.log(line);
  };
  const diag = (line) => diagLines.push(line);
  const finish = (result) => {
    if (diagnosticsPath && deps.diagnostics?.append) {
      const block =
        `\n=== ${new Date().toISOString()} close ${profileName} (${profileDir}) ` +
        `=> ok=${result.ok} code=${result.code || "-"} method=${result.method || "-"}\n` +
        diagLines.join("\n") + "\n";
      try { deps.diagnostics.append(block); } catch {}
      return { ...result, diagnosticsPath };
    }
    return result;
  };
  const target = profile || { dir: profileDir, name: profileName };
  const wait = deps.sleep || sleep;
  const launcherDir = launcherDirFor(launcherBaseDir, profileDir);

  // Hard overall deadline + current stage, for honest abort reporting.
  const startedAt = Date.now();
  const ctx = { stage: "starting", aborted: false };
  const remainingMs = () => overallDeadlineMs - (Date.now() - startedAt);
  const setStage = (stage, line) => {
    ctx.stage = stage;
    if (line) log(line);
  };
  // Await a dependency, but never past the overall deadline. The real
  // child processes are killed by their own timeouts in profiles.js;
  // this race is the backstop so the UI can never hang on "Closing…".
  const bounded = async (stage, fn) => {
    ctx.stage = stage;
    const remaining = remainingMs();
    if (remaining <= 0) throw new CloseTimeout(stage, overallDeadlineMs);
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            ctx.aborted = true;
            reject(new CloseTimeout(stage, overallDeadlineMs));
          }, remaining);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  const classify = async () =>
    classifyChromeProcesses(await getProcesses(), { realUserDataDir, launcherBaseDir });
  const automationPids = async () =>
    (await classify()).automationPidsByDir.get(profileDir) || [];
  const mainOpenDirs = async () => {
    const dirs = await detectMainOpenDirs();
    // assumeMainOpen: opened from the portal moments ago, detection
    // may not have caught up; window identification still has to
    // find the real window before anything closes.
    return assumeMainOpen ? [...new Set([...dirs, profileDir])] : dirs;
  };
  const waitFor = async (stage, check, timeoutMs) =>
    bounded(stage, async () => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        if (ctx.aborted) return false;
        if (await check()) return true;
        if (Date.now() >= deadline) return !!(await check());
        await wait(pollMs);
      }
    });

  const run = async () => {
    log(`Close requested: ${profileName} (${profileDir})`);
    setStage("checking what's open", `Checking what's open for ${profileName} (${profileDir})…`);
    const first = await bounded("checking what's open", classify);
    const plan = planClose({
      profileDir,
      automationOpen: (first.automationPidsByDir.get(profileDir) || []).length > 0,
      mainOpenDirs: await bounded("checking what's open", mainOpenDirs),
      mainBrowserPids: first.mainBrowserPids,
      mainLaunchedForDir: mainLaunchedFor(first, profileDir),
      agentRunning,
    });

    if (plan.action === "refuse") {
      log(`✗ Close refused (${plan.code}): ${plan.reason}`);
      return { ok: false, method: "refused", code: plan.code, message: plan.reason };
    }

    // Close only this profile's window(s) inside shared main Chrome:
    // identify by exact profile match, WM_CLOSE those handles only,
    // never signal the shared process. Returns {ok, method, message}.
    const windowClose = async () => {
      const method = "WM_CLOSE to this profile's Chrome window(s) only";
      if (!listChromeWindows || !closeChromeWindows) {
        const msg = "Per-window close is only available on Windows; nothing was closed.";
        log(`✗ Close FAILED: ${msg}`);
        return { ok: false, method, message: msg };
      }
      const mainPids = (await bounded("checking what's open", classify)).mainBrowserPids;

      const normalize = (res) =>
        Array.isArray(res) ? { windows: res, timedOut: false, degraded: null, error: null } : res;

      // Pass 1: window titles only — fast, no UI Automation. Chrome
      // puts the profile name in the title when several profiles share
      // a user-data dir, so this usually identifies the window.
      setStage("enumerating Chrome windows",
        `Enumerating Chrome windows (titles first)…`);
      const pass1 = normalize(
        await bounded("enumerating Chrome windows", () => listChromeWindows({ buttons: false }))
      );
      if (pass1.timedOut) {
        const msg =
          `Window enumeration timed out (${pass1.degraded || "no detail"}); ` +
          `nothing was closed and the app stayed responsive. Retry, or close ` +
          `${profileName}'s window manually.`;
        log(`✗ Close FAILED (enumeration-timeout): ${msg}`);
        return { ok: false, method, code: "enumeration-timeout", message: msg };
      }
      if (pass1.error) {
        const msg =
          `Window enumeration FAILED (${pass1.error}); no Chrome windows could ` +
          `be listed, so nothing was closed. This is an enumeration bug, not ` +
          `a missing window — send the diagnostics file.`;
        log(`✗ Close FAILED (enumeration-error): ${msg}`);
        return { ok: false, method, code: "enumeration-error", message: msg };
      }
      if (!pass1.windows.length) {
        const msg =
          `Window enumeration found ZERO Chrome windows even though ` +
          `${profileName} (${profileDir}) is detected open in main Chrome ` +
          `(main PID(s): ${mainPids.join(", ") || "none"}). Nothing was closed. ` +
          `Send the diagnostics file so this can be fixed from evidence.`;
        log(`✗ Close FAILED (no-windows-found): ${msg}`);
        return { ok: false, method, code: "no-windows-found", message: msg };
      }
      diag(`Pass 1 (titles+appId) raw: ${JSON.stringify(pass1.windows)}`);
      if (pass1.degraded) log(`⚠ ${pass1.degraded}`);
      setStage("identifying window",
        `${pass1.windows.length} Chrome window(s) found. Identifying ${profileName}'s window…`);
      let windows = pass1.windows;
      let match = matchChromeWindows(windows, target, allProfiles, mainPids);

      if (match.status !== "matched") {
        // Pass 2: toolbar button names (avatar/profile button), bounded
        // scan in profiles.js. If that times out or degrades, fall back
        // to the title-only result and say so — never hang.
        setStage("reading toolbar buttons",
          `Title alone didn't identify ${profileName}'s window; reading toolbar buttons (bounded scan)…`);
        const pass2 = normalize(
          await bounded("reading toolbar buttons", () => listChromeWindows({ buttons: true }))
        );
        diag(`Pass 2 (toolbar buttons) raw: ${JSON.stringify(pass2.windows)} timedOut=${!!pass2.timedOut} error=${pass2.error || "-"} degraded=${pass2.degraded || "-"}`);
        if (pass2.timedOut || !pass2.windows.length) {
          log(`⚠ Toolbar-button scan ${pass2.timedOut ? "timed out" : `returned no windows${pass2.error ? ` (error: ${pass2.error})` : ""}`}; falling back to title/appId-only identification.`);
        } else {
          if (pass2.degraded) log(`⚠ ${pass2.degraded}`);
          windows = pass2.windows;
          match = matchChromeWindows(windows, target, allProfiles, mainPids);
        }
      }

      log(`Chrome window inventory (${windows.length} window(s), main Chrome PID(s): ${mainPids.join(", ") || "none"}):`);
      for (const line of match.inventory) log(`  ${line}`);
      if (match.status !== "matched") {
        const msg =
          `Could not confidently identify ${profileName}'s window (${match.reason}). ` +
          `Nothing was closed — guessing could close another profile. ` +
          `Send this log so the identification can be fixed.`;
        log(`✗ Close FAILED (${match.status}): ${msg}`);
        return { ok: false, method, code: `window-${match.status}`, message: msg };
      }
      log(`Identified ${match.hwnds.length} window(s) for ${profileName} (${profileDir}): hwnd=${match.hwnds.join(", ")}. Closing only those; other profiles' windows and the shared Chrome process are not touched.`);
      setStage("sending WM_CLOSE",
        `Sending WM_CLOSE to hwnd=${match.hwnds.join(", ")} only…`);
      const messaged = await bounded("sending WM_CLOSE", () =>
        closeChromeWindows(match.hwnds, mainPids)
      );
      if (!messaged.length) {
        const msg = `WM_CLOSE could not be delivered to ${profileName}'s window(s); nothing was closed.`;
        log(`✗ Close FAILED: ${msg}`);
        return { ok: false, method, message: msg };
      }
      setStage("verifying closed", `Verifying ${profileName} (${profileDir}) closed…`);
      const closed = await waitFor(
        "verifying closed",
        async () => !(await detectMainOpenDirs()).includes(profileDir),
        verifyTimeoutMs
      );
      if (!closed) {
        const msg =
          `${profileName} (${profileDir}) still detected open after closing its ` +
          `identified window(s) (Chrome may be showing a prompt, or another ` +
          `window of this profile is open). It was NOT force-closed and no ` +
          `other profile was touched.`;
        log(`✗ Close FAILED: ${msg}`);
        return { ok: false, method, message: msg };
      }
      const msg = `Closed ${profileName} (${profileDir}) via ${method}; verified closed. Other profiles untouched.`;
      log(`✓ ${msg}`);
      return { ok: true, method, message: msg };
    };

    if (plan.action === "window-close") {
      return windowClose();
    }

    if (plan.action === "cdp-close") {
      let method = "CDP Browser.close (automation instance)";
      setStage("closing automation instance",
        `Closing automation Chrome for ${profileDir} via CDP Browser.close (launcher dir: ${launcherDir})…`);
      try {
        await bounded("closing automation instance", () => cdpClose(launcherDir));
      } catch (e) {
        if (e instanceof CloseTimeout) throw e;
        log(`CDP Browser.close failed (${e.message}); will verify, then fall back if still running.`);
      }
      setStage("verifying closed", `Verifying automation instance for ${profileDir} exited…`);
      if (!(await waitFor("verifying closed", async () => (await automationPids()).length === 0, verifyTimeoutMs))) {
        // Fallback: terminate ONLY PIDs still exactly matching this
        // profile's launcher dir (re-classified right now).
        const pids = await bounded("checking what's open", automationPids);
        method = `terminate automation PID(s) ${pids.join(", ")} (exact launcher-dir match)`;
        setStage("terminating automation instance",
          `Automation Chrome still running; terminating only its own PID(s) ${pids.join(", ")} (matched by exact launcher dir). No other profile is touched.`);
        for (const pid of pids) {
          // Re-verify the PID still belongs to this launcher instance
          // immediately before signalling (guards PID reuse).
          if ((await bounded("checking what's open", automationPids)).includes(pid)) {
            await bounded("terminating automation instance", () =>
              terminatePid(pid, { force: true })
            );
          } else {
            log(`PID ${pid} no longer matches this profile's launcher dir — not signalling it.`);
          }
        }
        setStage("verifying closed", `Verifying automation instance for ${profileDir} exited…`);
        if (!(await waitFor("verifying closed", async () => (await automationPids()).length === 0, verifyTimeoutMs))) {
          const msg = `Automation Chrome for ${profileDir} is still running after CDP close and targeted termination. Close its window manually.`;
          log(`✗ Close FAILED: ${msg}`);
          return { ok: false, method, message: msg };
        }
      }
      const stillMainOpen = (await bounded("checking what's open", detectMainOpenDirs)).includes(profileDir);
      if (stillMainOpen) {
        // Also open in normal Chrome: close that window too — the user
        // asked to close the profile, not half of it.
        log(`Automation instance for ${profileDir} closed and verified. This profile is also open in your normal Chrome; closing that window too.`);
        const main = await windowClose();
        if (!main.ok) {
          return {
            ok: false,
            method: `${method} + ${main.method}`,
            message: `Automation instance closed, but the normal-Chrome window did not: ${main.message}`,
            stillMainOpen: true,
          };
        }
        return { ok: true, method: `${method} + ${main.method}`, message: main.message, stillMainOpen: false };
      }
      const msg = `Closed ${profileName} (${profileDir}) via ${method}; verified closed. Other profiles untouched.`;
      log(`✓ ${msg}`);
      return { ok: true, method, message: msg, stillMainOpen };
    }

    // graceful-main-close: this is the only profile open in main Chrome,
    // so gracefully closing that one browser process closes only it.
    const method = `graceful close of main Chrome PID ${plan.pid} (only this profile open)`;
    setStage("closing main Chrome",
      `Only ${profileDir} is open in your normal Chrome; requesting graceful close of its browser process (PID ${plan.pid}, no force). Other Chrome instances/profiles are not touched.`);
    // Re-verify the plan against fresh state immediately before signalling.
    const fresh = await bounded("checking what's open", classify);
    const recheck = planClose({
      profileDir,
      automationOpen: (fresh.automationPidsByDir.get(profileDir) || []).length > 0,
      mainOpenDirs: await bounded("checking what's open", mainOpenDirs),
      mainBrowserPids: fresh.mainBrowserPids,
      mainLaunchedForDir: mainLaunchedFor(fresh, profileDir),
      agentRunning,
    });
    if (recheck.action !== "graceful-main-close" || recheck.pid !== plan.pid) {
      const msg = `State changed before closing (${recheck.code || recheck.action}); nothing was closed. Retry if still wanted.`;
      log(`✗ Close aborted: ${msg}`);
      return { ok: false, method: "aborted", message: msg };
    }
    await bounded("closing main Chrome", () => terminatePid(plan.pid, { force: false }));
    setStage("verifying closed", `Verifying ${profileDir} closed…`);
    const closed = await waitFor(
      "verifying closed",
      async () => !(await detectMainOpenDirs()).includes(profileDir),
      verifyTimeoutMs
    );
    if (!closed) {
      const msg =
        `${profileDir} still detected open after graceful close request ` +
        `(Chrome may be showing a prompt, e.g. a download in progress). ` +
        `It was NOT force-killed. Close the window manually if needed.`;
      log(`✗ Close FAILED: ${msg}`);
      return { ok: false, method, message: msg };
    }
    const msg = `Closed ${profileName} (${profileDir}) via ${method}; verified closed. Other profiles untouched.`;
    log(`✓ ${msg}`);
    return { ok: true, method, message: msg };
  };

  try {
    return finish(await run());
  } catch (e) {
    if (e instanceof CloseTimeout) {
      const msg =
        `Close of ${profileName} (${profileDir}) ${e.message}. Aborted cleanly — ` +
        `the profile may still be open; no other profile was touched. Retry, ` +
        `or close its window manually.`;
      log(`✗ Close FAILED (timeout): ${msg}`);
      return finish({ ok: false, method: "timeout", code: e.code, stage: e.stage, message: msg });
    }
    const msg = `Close of ${profileName} (${profileDir}) failed during stage "${ctx.stage}": ${e.message}`;
    log(`✗ Close FAILED: ${msg}`);
    return finish({ ok: false, method: "error", code: "close-error", stage: ctx.stage, message: msg });
  }
}

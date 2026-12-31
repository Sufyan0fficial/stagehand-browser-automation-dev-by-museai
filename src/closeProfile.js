// Close ONE Chrome profile, verified. Orchestration with injected OS
// dependencies so the decision/verification paths are unit-testable;
// src/main.js wires the real implementations from profiles.js.
//
// Scope isolation: every process this module can signal is re-matched
// by exact --user-data-dir immediately before signalling. It never
// kills by image name and never touches another profile's instance.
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

/**
 * deps:
 *  getProcesses()      -> [{pid, commandLine}] running Chrome processes
 *  detectMainOpenDirs()-> [dir...] profiles with open windows in main
 *                         Chrome ([] when main Chrome is not running)
 *  cdpClose(launcherDir)
 *  terminatePid(pid, {force})  graceful (WM_CLOSE/SIGTERM) or force
 *  listChromeWindows()-> [{hwnd, pid, title, className, buttons}]
 *  closeChromeWindows(hwnds, expectedPids) -> [hwnd...] messaged
 *  sleep(ms), log(line)
 * profile: { dir, name, gaiaName, email }; allProfiles for matching.
 * Returns { ok, method, message, stillMainOpen? }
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
}) {
  const {
    getProcesses, detectMainOpenDirs, cdpClose, terminatePid,
    listChromeWindows, closeChromeWindows, log = () => {},
  } = deps;
  const target = profile || { dir: profileDir, name: profileName };
  const wait = deps.sleep || sleep;
  const launcherDir = launcherDirFor(launcherBaseDir, profileDir);
  const classify = () =>
    classifyChromeProcesses(getProcesses(), { realUserDataDir, launcherBaseDir });
  const automationPids = () => classify().automationPidsByDir.get(profileDir) || [];

  log(`Close requested: ${profileName} (${profileDir})`);
  const first = classify();
  const plan = planClose({
    profileDir,
    automationOpen: (first.automationPidsByDir.get(profileDir) || []).length > 0,
    // assumeMainOpen: opened from the portal moments ago, detection
    // may not have caught up; window identification still has to
    // find the real window before anything closes.
    mainOpenDirs: assumeMainOpen
      ? [...new Set([...detectMainOpenDirs(), profileDir])]
      : detectMainOpenDirs(),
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
    const mainPids = classify().mainBrowserPids;
    const windows = listChromeWindows();
    const match = matchChromeWindows(windows, target, allProfiles, mainPids);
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
    const messaged = closeChromeWindows(match.hwnds, mainPids);
    if (!messaged.length) {
      const msg = `WM_CLOSE could not be delivered to ${profileName}'s window(s); nothing was closed.`;
      log(`✗ Close FAILED: ${msg}`);
      return { ok: false, method, message: msg };
    }
    const closed = await waitFor(
      () => !detectMainOpenDirs().includes(profileDir),
      verifyTimeoutMs, pollMs, wait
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
    log(`Closing automation Chrome for ${profileDir} via CDP Browser.close (launcher dir: ${launcherDir})…`);
    try {
      await cdpClose(launcherDir);
    } catch (e) {
      log(`CDP Browser.close failed (${e.message}); will verify, then fall back if still running.`);
    }
    if (!(await waitFor(() => automationPids().length === 0, verifyTimeoutMs, pollMs, wait))) {
      // Fallback: terminate ONLY PIDs still exactly matching this
      // profile's launcher dir (re-classified right now).
      const pids = automationPids();
      method = `terminate automation PID(s) ${pids.join(", ")} (exact launcher-dir match)`;
      log(`Automation Chrome still running; terminating only its own PID(s) ${pids.join(", ")} (matched by exact launcher dir). No other profile is touched.`);
      for (const pid of pids) {
        // Re-verify the PID still belongs to this launcher instance
        // immediately before signalling (guards PID reuse).
        if (automationPids().includes(pid)) terminatePid(pid, { force: true });
        else log(`PID ${pid} no longer matches this profile's launcher dir — not signalling it.`);
      }
      if (!(await waitFor(() => automationPids().length === 0, verifyTimeoutMs, pollMs, wait))) {
        const msg = `Automation Chrome for ${profileDir} is still running after CDP close and targeted termination. Close its window manually.`;
        log(`✗ Close FAILED: ${msg}`);
        return { ok: false, method, message: msg };
      }
    }
    const stillMainOpen = detectMainOpenDirs().includes(profileDir);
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
  log(`Only ${profileDir} is open in your normal Chrome; requesting graceful close of its browser process (PID ${plan.pid}, no force). Other Chrome instances/profiles are not touched.`);
  // Re-verify the plan against fresh state immediately before signalling.
  const fresh = classify();
  const recheck = planClose({
    profileDir,
    automationOpen: (fresh.automationPidsByDir.get(profileDir) || []).length > 0,
    mainOpenDirs: detectMainOpenDirs(),
    mainBrowserPids: fresh.mainBrowserPids,
    mainLaunchedForDir: mainLaunchedFor(fresh, profileDir),
    agentRunning,
  });
  if (recheck.action !== "graceful-main-close" || recheck.pid !== plan.pid) {
    const msg = `State changed before closing (${recheck.code || recheck.action}); nothing was closed. Retry if still wanted.`;
    log(`✗ Close aborted: ${msg}`);
    return { ok: false, method: "aborted", message: msg };
  }
  terminatePid(plan.pid, { force: false });
  const closed = await waitFor(
    () => !detectMainOpenDirs().includes(profileDir),
    verifyTimeoutMs, pollMs, wait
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
}

async function waitFor(check, timeoutMs, pollMs, wait) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return check();
    await wait(pollMs);
  }
}

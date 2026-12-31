// Batch open / batch close for selected Chrome profiles.
//
// Batch Open: sequential launches with a stagger, each verified
// detected-open within a per-profile timeout; one slow profile never
// stalls the batch — it is reported failed and the rest continue.
//
// Batch Close: deliberately NOT a loop over the single-close path.
// A single close took 14–21s on the user's machine (window
// enumeration + toolbar scan + verification polling), so looping it
// per profile would multiply that. Instead: classify once, ONE
// window enumeration (titles/appId pass, plus at most ONE bounded
// toolbar-button pass for profiles still unidentified), identify
// every selected profile's window(s) in that pass with the same
// exact-match logic as single close (matchChromeWindows), WM_CLOSE
// all matched handles in one call, then ONE verification polling
// loop for all of them. Automation instances close via CDP as in
// single close. Scope isolation is unchanged: only selected
// profiles' windows/processes are touched, the shared main Chrome
// process is never signalled, unidentified = nothing closes for
// that profile (reported, never guessed).
//
// Stop: checked between profiles/phases; whatever has not been
// attempted yet is reported as not attempted. All deps async.
import {
  classifyChromeProcesses,
  launcherDirFor,
  matchChromeWindows,
} from "./closeLogic.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const label = (p) => `${p.name} (${p.dir})`;

/** Pure selection helpers (renderer mirrors this with a Set). */
export function selectAllFiltered(selected, shownDirs) {
  const next = new Set(selected);
  for (const dir of shownDirs || []) next.add(dir);
  return next;
}
export function pruneSelection(selected, validDirs) {
  const valid = new Set(validDirs || []);
  return new Set([...selected].filter((d) => valid.has(d)));
}

function makeReporter(deps, kind) {
  const lines = [];
  const log = (line) => {
    lines.push(line);
    if (deps.log) deps.log(line);
  };
  const progress = (text) => {
    if (deps.onProgress) deps.onProgress({ kind, text });
  };
  const finishDiagnostics = (summaryText) => {
    if (deps.diagnostics?.append) {
      const block =
        `\n=== ${new Date().toISOString()} batch-${kind} => ${summaryText}\n` +
        lines.join("\n") + "\n";
      try { deps.diagnostics.append(block); } catch {}
    }
  };
  return { log, progress, finishDiagnostics, lines };
}

/**
 * deps: detectOpenDirs() -> [dir] detected open (main or automation,
 *       NOT session-grace — verification must be real detection),
 *       launch(profile) -> {ok, error?} or throws,
 *       log, onProgress, sleep, shouldStop()
 */
export async function batchOpen({
  profiles = [],
  deps,
  staggerMs = 1000,
  verifyTimeoutMs = 15000,
  pollMs = 1000,
} = {}) {
  const wait = deps.sleep || sleep;
  const { log, progress } = makeReporter(deps, "open");
  const result = {
    kind: "open", opened: [], alreadyOpen: [], failed: [], notAttempted: [],
  };
  const total = profiles.length;
  log(`Batch Open requested: ${total} selected profile(s): ${profiles.map(label).join(", ") || "none"}`);
  let openDirs = new Set(await deps.detectOpenDirs());

  for (let i = 0; i < profiles.length; i++) {
    const p = profiles[i];
    if (deps.shouldStop?.()) {
      result.notAttempted.push(...profiles.slice(i).map((x) => x.dir));
      log(`⏹ Batch Open stopped by user. Not attempted: ${profiles.slice(i).map(label).join(", ")}`);
      break;
    }
    if (openDirs.has(p.dir)) {
      result.alreadyOpen.push(p.dir);
      log(`↷ ${label(p)} already open — skipped.`);
      continue;
    }
    progress(`Opening ${p.name} (${result.opened.length + result.failed.length + 1}/${total - result.alreadyOpen.length})…`);
    log(`Opening ${label(p)}…`);
    let launchError = null;
    try {
      const res = await deps.launch(p);
      if (res && res.ok === false) launchError = res.error || "launch failed";
    } catch (e) {
      launchError = e.message;
    }
    if (launchError) {
      result.failed.push({ dir: p.dir, name: p.name, reason: launchError });
      log(`✗ ${label(p)} failed to launch: ${launchError}`);
      continue;
    }
    // Verify this one actually becomes detected-open, bounded so a
    // slow/stuck profile cannot stall the whole batch.
    const deadline = Date.now() + verifyTimeoutMs;
    let verified = false;
    for (;;) {
      openDirs = new Set(await deps.detectOpenDirs());
      if (openDirs.has(p.dir)) { verified = true; break; }
      if (Date.now() >= deadline) break;
      await wait(pollMs);
    }
    if (verified) {
      result.opened.push(p.dir);
      log(`✓ ${label(p)} opened and verified detected-open.`);
    } else {
      result.failed.push({
        dir: p.dir, name: p.name,
        reason: `not detected open within ${Math.round(verifyTimeoutMs / 1000)}s of launch`,
      });
      log(`✗ ${label(p)} launched but not detected open within ${Math.round(verifyTimeoutMs / 1000)}s — continuing with the rest.`);
    }
    // Stagger between launches so Chrome isn't hammered; no wait
    // after the last profile or before a stop takes effect.
    const moreToLaunch = profiles.slice(i + 1).some((x) => !openDirs.has(x.dir));
    if (moreToLaunch && !deps.shouldStop?.()) await wait(staggerMs);
  }

  result.summary =
    `Batch Open done: opened ${result.opened.length}, already open ${result.alreadyOpen.length}, ` +
    `failed ${result.failed.length}` +
    (result.failed.length ? ` (${result.failed.map((f) => `${f.name}: ${f.reason}`).join("; ")})` : "") +
    (result.notAttempted.length ? `, not attempted ${result.notAttempted.length} (stopped)` : "") + ".";
  log(result.summary);
  progress(result.summary);
  result.ok = result.failed.length === 0 && result.notAttempted.length === 0;
  return result;
}

/**
 * deps: getProcesses, detectMainOpenDirs, listChromeWindows,
 *       closeChromeWindows, cdpClose, terminatePid, log, onProgress,
 *       sleep, shouldStop, diagnostics {path, append}
 * agentRunningDirs: Set/array of dirs with an agent run active/queued.
 */
export async function batchClose({
  profiles = [],
  allProfiles = [],
  realUserDataDir,
  launcherBaseDir,
  agentRunningDirs = [],
  deps,
  verifyTimeoutMs = 15000,
  pollMs = 1000,
} = {}) {
  const wait = deps.sleep || sleep;
  const { log, progress, finishDiagnostics } = makeReporter(deps, "close");
  const result = {
    kind: "close", closed: [], alreadyClosed: [], failed: [], skipped: [], notAttempted: [],
    diagnosticsPath: deps.diagnostics?.path || null,
  };
  const agentRunning = new Set(agentRunningDirs);
  log(`Batch Close requested: ${profiles.length} selected profile(s): ${profiles.map(label).join(", ") || "none"}`);
  progress(`Batch Close: checking what's open…`);

  const classify = async () =>
    classifyChromeProcesses(await deps.getProcesses(), { realUserDataDir, launcherBaseDir });
  const classified = await classify();
  const mainOpenDirs = new Set(await deps.detectMainOpenDirs());

  const automationTargets = [];
  const mainTargets = [];
  for (const p of profiles) {
    const automationOpen = (classified.automationPidsByDir.get(p.dir) || []).length > 0;
    const mainOpen = mainOpenDirs.has(p.dir);
    if (!automationOpen && !mainOpen) {
      result.alreadyClosed.push(p.dir);
      log(`↷ ${label(p)} already closed — skipped.`);
    } else if (agentRunning.has(p.dir)) {
      result.skipped.push({ dir: p.dir, name: p.name, reason: "agent running on this profile" });
      log(`↷ ${label(p)} skipped: agent is running on this profile — stop the run first.`);
    } else {
      if (automationOpen) automationTargets.push(p);
      if (mainOpen) mainTargets.push(p);
    }
  }
  const closedDirs = new Set();
  const fail = (p, reason) => {
    if (!result.failed.some((f) => f.dir === p.dir)) {
      result.failed.push({ dir: p.dir, name: p.name, reason });
    }
    log(`✗ ${label(p)}: ${reason}`);
  };

  // --- Automation instances: CDP close each (fast, own process). ---
  for (let i = 0; i < automationTargets.length; i++) {
    const p = automationTargets[i];
    if (deps.shouldStop?.()) {
      const rest = automationTargets.slice(i)
        .filter((x) => !closedDirs.has(x.dir));
      for (const x of rest) {
        if (!result.notAttempted.includes(x.dir)) result.notAttempted.push(x.dir);
      }
      // Main-Chrome targets not yet attempted either.
      for (const x of mainTargets) {
        if (!result.notAttempted.includes(x.dir)) result.notAttempted.push(x.dir);
      }
      log(`⏹ Batch Close stopped by user. Not attempted: ${result.notAttempted.join(", ")}`);
      return finishBatchClose(result, log, progress, finishDiagnostics);
    }
    progress(`Closing automation instance for ${p.name} (${i + 1}/${automationTargets.length})…`);
    const launcherDir = launcherDirFor(launcherBaseDir, p.dir);
    log(`Closing automation Chrome for ${label(p)} via CDP Browser.close…`);
    try {
      await deps.cdpClose(launcherDir);
    } catch (e) {
      log(`CDP Browser.close for ${label(p)} failed (${e.message}); verifying, then targeted fallback if still running.`);
    }
    const automationPids = async () =>
      (await classify()).automationPidsByDir.get(p.dir) || [];
    const waitGone = async () => {
      const deadline = Date.now() + verifyTimeoutMs;
      for (;;) {
        if ((await automationPids()).length === 0) return true;
        if (Date.now() >= deadline) return false;
        await wait(pollMs);
      }
    };
    let gone = await waitGone();
    if (!gone) {
      const pids = await automationPids();
      log(`Automation Chrome for ${label(p)} still running; terminating only its own PID(s) ${pids.join(", ")} (exact launcher-dir match).`);
      for (const pid of pids) {
        if ((await automationPids()).includes(pid)) {
          await deps.terminatePid(pid, { force: true });
        }
      }
      gone = await waitGone();
    }
    if (gone) {
      closedDirs.add(p.dir);
      log(`✓ Automation instance for ${label(p)} closed and verified.`);
    } else {
      fail(p, "automation instance still running after CDP close and targeted termination");
    }
  }

  // --- Main Chrome: ONE enumeration identifies all selected windows. ---
  if (mainTargets.length) {
    if (deps.shouldStop?.()) {
      for (const x of mainTargets) {
        if (!closedDirs.has(x.dir) && !result.notAttempted.includes(x.dir)) {
          result.notAttempted.push(x.dir);
        }
      }
      log(`⏹ Batch Close stopped by user before closing main-Chrome windows. Not attempted: ${result.notAttempted.join(", ")}`);
      return finishBatchClose(result, log, progress, finishDiagnostics, closedDirs, mainTargets);
    }
    if (!deps.listChromeWindows || !deps.closeChromeWindows) {
      for (const p of mainTargets) fail(p, "per-window close is only available on Windows; nothing was closed");
      return finishBatchClose(result, log, progress, finishDiagnostics, closedDirs, mainTargets);
    }
    const mainPids = classified.mainBrowserPids;
    const normalize = (res) =>
      Array.isArray(res) ? { windows: res, timedOut: false, degraded: null, error: null } : res;

    progress(`Batch Close: enumerating Chrome windows once for ${mainTargets.length} profile(s)…`);
    log(`Enumerating Chrome windows once (titles/appId first) to identify ${mainTargets.length} selected profile(s)…`);
    const pass1 = normalize(await deps.listChromeWindows({ buttons: false }));
    if (pass1.timedOut || pass1.error || !pass1.windows.length) {
      const reason = pass1.timedOut
        ? `window enumeration timed out (${pass1.degraded || "no detail"}); nothing was closed`
        : pass1.error
          ? `window enumeration FAILED (${pass1.error}); nothing was closed`
          : "window enumeration found ZERO Chrome windows though profiles are detected open; nothing was closed";
      for (const p of mainTargets) fail(p, reason);
      return finishBatchClose(result, log, progress, finishDiagnostics, closedDirs, mainTargets);
    }
    if (pass1.degraded) log(`⚠ ${pass1.degraded}`);

    let windows = pass1.windows;
    const matches = new Map(); // dir -> match result
    for (const p of mainTargets) {
      matches.set(p.dir, matchChromeWindows(windows, p, allProfiles, mainPids));
    }
    const unidentified = mainTargets.filter((p) => matches.get(p.dir).status !== "matched");
    if (unidentified.length) {
      // At most ONE bounded toolbar-button pass for the whole batch,
      // not one per profile (that scan is the expensive part).
      progress(`Batch Close: reading toolbar buttons once for ${unidentified.length} unidentified profile(s)…`);
      log(`${unidentified.length} profile(s) not identified by title/appId; one bounded toolbar-button scan for all of them…`);
      const pass2 = normalize(await deps.listChromeWindows({ buttons: true }));
      if (pass2.timedOut || !pass2.windows.length) {
        log(`⚠ Toolbar-button scan ${pass2.timedOut ? "timed out" : "returned no windows"}; keeping title/appId identification only.`);
      } else {
        if (pass2.degraded) log(`⚠ ${pass2.degraded}`);
        windows = pass2.windows;
        for (const p of unidentified) {
          matches.set(p.dir, matchChromeWindows(windows, p, allProfiles, mainPids));
        }
      }
    }
    log(`Chrome window inventory (${windows.length} window(s), main Chrome PID(s): ${mainPids.join(", ") || "none"}):`);
    // One inventory (from any match) — same windows for every target.
    for (const line of matches.get(mainTargets[0].dir).inventory) log(`  ${line}`);

    const hwndsToClose = [];
    const identified = [];
    for (const p of mainTargets) {
      const m = matches.get(p.dir);
      if (m.status === "matched") {
        identified.push(p);
        hwndsToClose.push(...m.hwnds);
        log(`Identified ${m.hwnds.length} window(s) for ${label(p)}: hwnd=${m.hwnds.join(", ")}.`);
      } else {
        fail(p, `could not confidently identify its window (${m.reason}); nothing closed for this profile`);
      }
    }

    if (identified.length) {
      if (deps.shouldStop?.()) {
        for (const p of identified) {
          if (!result.notAttempted.includes(p.dir)) result.notAttempted.push(p.dir);
        }
        log(`⏹ Batch Close stopped by user after identification, before closing. Not attempted: ${result.notAttempted.join(", ")}`);
        return finishBatchClose(result, log, progress, finishDiagnostics, closedDirs, mainTargets);
      }
      progress(`Batch Close: closing ${identified.length} profile window(s)…`);
      log(`Sending WM_CLOSE to ${hwndsToClose.length} identified window(s) only; other profiles and the shared Chrome process are not touched.`);
      const messaged = await deps.closeChromeWindows(hwndsToClose, mainPids);
      if (!messaged.length) {
        for (const p of identified) fail(p, "WM_CLOSE could not be delivered to its window(s); nothing was closed");
      } else {
        // ONE verification polling loop for every identified profile.
        progress(`Batch Close: verifying ${identified.length} profile(s) closed…`);
        const pending = new Set(identified.map((p) => p.dir));
        const deadline = Date.now() + verifyTimeoutMs;
        for (;;) {
          const stillOpen = new Set(await deps.detectMainOpenDirs());
          for (const dir of [...pending]) {
            if (!stillOpen.has(dir)) pending.delete(dir);
          }
          if (!pending.size || Date.now() >= deadline) break;
          await wait(pollMs);
        }
        for (const p of identified) {
          if (pending.has(p.dir)) {
            fail(p, "still detected open after closing its identified window(s) (Chrome may be showing a prompt, or another window of this profile is open); not force-closed");
          } else {
            closedDirs.add(p.dir);
            log(`✓ ${label(p)} window closed and verified.`);
          }
        }
      }
    }
  }

  return finishBatchClose(result, log, progress, finishDiagnostics, closedDirs, mainTargets);
}

function finishBatchClose(result, log, progress, finishDiagnostics, closedDirs = new Set(), mainTargets = []) {
  // A profile counts as closed only if every part of it that was open
  // (automation and/or main window) is verified closed and it has no
  // failure/not-attempted entry.
  void mainTargets;
  result.closed = [...closedDirs].filter((dir) =>
    !result.failed.some((f) => f.dir === dir) &&
    !result.notAttempted.includes(dir)
  );
  result.summary =
    `Batch Close done: closed ${result.closed.length}, already closed ${result.alreadyClosed.length}, ` +
    `failed ${result.failed.length}` +
    (result.failed.length ? ` (${result.failed.map((f) => `${f.name}: ${f.reason}`).join("; ")})` : "") +
    (result.skipped.length ? `, skipped ${result.skipped.length} (${result.skipped.map((s) => `${s.name}: ${s.reason}`).join("; ")})` : "") +
    (result.notAttempted.length ? `, not attempted ${result.notAttempted.length} (stopped)` : "") +
    ". Other profiles untouched.";
  log(result.summary);
  progress(result.summary);
  result.ok = result.failed.length === 0 && result.notAttempted.length === 0;
  finishDiagnostics(result.summary);
  return result;
}

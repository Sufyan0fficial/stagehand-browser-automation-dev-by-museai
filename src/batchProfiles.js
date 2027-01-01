// Batch open / batch close for selected Chrome profiles.
//
// Batch Open: launch all selected closed profiles with a stagger,
// then verify all together in one polling loop (60s budget). Serial
// per-profile verification failed live: Local State detection lags
// >15s for profiles handed off to shared Chrome, so visibly-open
// profiles were reported failed.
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
// loop for all of them. Connect instances close via CDP as in
// single close. Scope isolation is unchanged: only selected
// profiles' windows/processes are touched, the shared main Chrome
// process is never signalled, unidentified = nothing closes for
// that profile (reported, never guessed).
//
// Stop: checked between profiles/phases; whatever has not been
// attempted yet is reported as not attempted. All deps async.
import {
  appIdProfileDir,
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
 * deps: detectOpenDirs() -> [dir] detected open by REAL signals only
 *       (main + Connect instance + window appId; never session-grace —
 *       verification must not pass on our own click),
 *       launch(profile) -> {ok, error?} or throws,
 *       log, onProgress, sleep, shouldStop()
 *
 * Flow: launch every selected closed profile first (~1s stagger, no
 * per-profile wait), THEN verify all together in one polling loop
 * with a generous overall budget. The old serial design waited up to
 * 15s per profile on Local State / command-line detection, which
 * lags badly for a profile handed off to an already-running shared
 * Chrome (the spawned chrome.exe exits immediately; Local State
 * last_active_profiles updates late) — live result 2026-12-31: five
 * profiles visibly open, summary "opened 0, failed 5", batch took
 * 75s+. Window appId detection (live-proven in Close) is included in
 * deps.detectOpenDirs by the caller, and late detection within the
 * budget still counts as opened.
 */
export async function batchOpen({
  profiles = [],
  deps,
  staggerMs = 1000,
  verifyTimeoutMs = 60000,
  pollMs = 2500,
} = {}) {
  const wait = deps.sleep || sleep;
  const { log, progress } = makeReporter(deps, "open");
  const result = {
    kind: "open", opened: [], alreadyOpen: [], failed: [], notAttempted: [],
  };
  const total = profiles.length;
  log(`Batch Open requested: ${total} selected profile(s): ${profiles.map(label).join(", ") || "none"}`);
  const openDirs = new Set(await deps.detectOpenDirs());

  const toLaunch = [];
  for (const p of profiles) {
    if (openDirs.has(p.dir)) {
      result.alreadyOpen.push(p.dir);
      log(`↷ ${label(p)} already open — skipped.`);
    } else {
      toLaunch.push(p);
    }
  }

  // Phase 1: launch all, staggered, no verification waits in between.
  const launched = [];
  for (let i = 0; i < toLaunch.length; i++) {
    const p = toLaunch[i];
    if (deps.shouldStop?.()) {
      result.notAttempted.push(...toLaunch.slice(i).map((x) => x.dir));
      log(`⏹ Batch Open stopped by user. Not attempted: ${toLaunch.slice(i).map(label).join(", ")}`);
      break;
    }
    progress(`Opening ${p.name} (${i + 1}/${toLaunch.length})…`);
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
    } else {
      launched.push(p);
    }
    if (i < toLaunch.length - 1 && !deps.shouldStop?.()) await wait(staggerMs);
  }

  // Phase 2: verify all launched profiles together. Each counts as
  // opened the moment it is detected; loop ends early when all are.
  if (launched.length) {
    const pending = new Map(launched.map((p) => [p.dir, p]));
    const budgetS = Math.round(verifyTimeoutMs / 1000);
    progress(`Verifying ${launched.length} launched profile(s) opened…`);
    log(`All launches sent. Verifying opened (up to ${budgetS}s; detection can lag while Chrome starts)…`);
    const deadline = Date.now() + verifyTimeoutMs;
    for (;;) {
      const detected = new Set(await deps.detectOpenDirs());
      for (const [dir, p] of [...pending]) {
        if (detected.has(dir)) {
          pending.delete(dir);
          result.opened.push(dir);
          log(`✓ ${label(p)} opened and verified detected-open.`);
        }
      }
      if (!pending.size) break;
      if (deps.shouldStop?.()) {
        for (const p of pending.values()) {
          result.failed.push({
            dir: p.dir, name: p.name,
            reason: "verification stopped by user before it was detected open (it may still open)",
          });
          log(`⏹ ${label(p)} launched but verification stopped before detection — it may still open; row state will correct on the next poll.`);
        }
        pending.clear();
        break;
      }
      if (Date.now() >= deadline) break;
      progress(`Verifying opened… (${result.opened.length}/${launched.length} detected, waiting for ${[...pending.values()].map((p) => p.name).join(", ")})`);
      await wait(pollMs);
    }
    for (const p of pending.values()) {
      result.failed.push({
        dir: p.dir, name: p.name,
        reason: `not detected open within ${budgetS}s of launch`,
      });
      log(`✗ ${label(p)} launched but not detected open within ${budgetS}s. If its window is open, row state will correct on the next poll.`);
    }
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
 * busyDirs: Set/array of dirs with an agent run active/queued.
 */
export async function batchClose({
  profiles = [],
  allProfiles = [],
  realUserDataDir,
  launcherBaseDir,
  busyDirs = [],
  // Dirs the UI currently shows Opened (session grace + detected).
  // Classification must never call these "already closed": live bug
  // 2027-01-02, 8 open profiles reported already-closed because
  // batch classification used only Local State / command lines,
  // which miss profiles handed off to shared Chrome.
  assumeOpenDirs = [],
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
  const busyRunning = new Set(busyDirs);
  log(`Batch Close requested: ${profiles.length} selected profile(s): ${profiles.map(label).join(", ") || "none"}`);
  progress(`Batch Close: checking what's open…`);

  const classify = async () =>
    classifyChromeProcesses(await deps.getProcesses(), { realUserDataDir, launcherBaseDir });
  const classified = await classify();
  const mainOpenDirs = new Set(await deps.detectMainOpenDirs());
  const assumeOpen = new Set(assumeOpenDirs);

  // Strongest detection first, BEFORE any already-closed decision:
  // enumerate windows once (titles/AppUserModelID, the signal single
  // Close proved live) and treat every appId-matched selected
  // profile as open, even when Local State / command lines miss it
  // (shared-Chrome hand-off). This enumeration is reused for window
  // identification below — still ONE enumeration for the batch.
  const normalize = (res) =>
    Array.isArray(res) ? { windows: res, timedOut: false, degraded: null, error: null } : res;
  let earlyPass = null;
  if (deps.listChromeWindows && profiles.some((p) => !busyRunning.has(p.dir))) {
    progress(`Batch Close: enumerating Chrome windows once to check what's open…`);
    log(`Enumerating Chrome windows once (titles/appId) before classifying ${profiles.length} selected profile(s)…`);
    try {
      earlyPass = normalize(await deps.listChromeWindows({ buttons: false }));
    } catch (e) {
      earlyPass = { windows: [], timedOut: false, degraded: null, error: e.message };
    }
    for (const w of earlyPass.windows || []) {
      const dir = appIdProfileDir(w.appId);
      if (dir) mainOpenDirs.add(dir);
    }
  }
  const enumFailed = !!(earlyPass && (earlyPass.timedOut || earlyPass.error));

  const launcherTargets = [];
  const mainTargets = [];
  for (const p of profiles) {
    const launcherOpen = (classified.launcherPidsByDir.get(p.dir) || []).length > 0;
    const mainOpen = mainOpenDirs.has(p.dir) || assumeOpen.has(p.dir);
    if (!launcherOpen && !mainOpen && !enumFailed) {
      result.alreadyClosed.push(p.dir);
      log(`↷ ${label(p)} already closed — skipped.`);
    } else if (busyRunning.has(p.dir)) {
      result.skipped.push({ dir: p.dir, name: p.name, reason: "Connect running on this profile" });
      log(`↷ ${label(p)} skipped: Connect is running on this profile — stop Connect first.`);
    } else {
      if (launcherOpen) launcherTargets.push(p);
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

  // --- Connect instances: CDP close each (fast, own process). ---
  for (let i = 0; i < launcherTargets.length; i++) {
    const p = launcherTargets[i];
    if (deps.shouldStop?.()) {
      const rest = launcherTargets.slice(i)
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
    progress(`Closing Connect instance for ${p.name} (${i + 1}/${launcherTargets.length})…`);
    const launcherDir = launcherDirFor(launcherBaseDir, p.dir);
    log(`Closing Connect Chrome for ${label(p)} via CDP Browser.close…`);
    try {
      await deps.cdpClose(launcherDir);
    } catch (e) {
      log(`CDP Browser.close for ${label(p)} failed (${e.message}); verifying, then targeted fallback if still running.`);
    }
    const launcherPids = async () =>
      (await classify()).launcherPidsByDir.get(p.dir) || [];
    const waitGone = async () => {
      const deadline = Date.now() + verifyTimeoutMs;
      for (;;) {
        if ((await launcherPids()).length === 0) return true;
        if (Date.now() >= deadline) return false;
        await wait(pollMs);
      }
    };
    let gone = await waitGone();
    if (!gone) {
      const pids = await launcherPids();
      log(`Automation Chrome for ${label(p)} still running; terminating only its own PID(s) ${pids.join(", ")} (exact launcher-dir match).`);
      for (const pid of pids) {
        if ((await launcherPids()).includes(pid)) {
          await deps.terminatePid(pid, { force: true });
        }
      }
      gone = await waitGone();
    }
    if (gone) {
      closedDirs.add(p.dir);
      log(`✓ Connect instance for ${label(p)} closed and verified.`);
    } else {
      fail(p, "Connect instance still running after CDP close and targeted termination");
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

    // Reuse the classification enumeration; only enumerate here if
    // classification did not (e.g. every selected profile was busy).
    const pass1 = earlyPass || normalize(await deps.listChromeWindows({ buttons: false }));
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

// Pure decision logic for closing ONE Chrome profile without touching
// any other profile. Kept separate from OS calls so it can be unit-tested.
//
// Why this needs care: profiles opened from the portal (or manually)
// live as windows inside the user's single main Chrome browser process,
// shared with every other open profile. There is no per-profile process
// to kill there, and killing the shared process would close ALL
// profiles — which must never happen. So:
//  - Automation instance (isolated launcher dir, own process + CDP):
//    close gracefully via CDP Browser.close; fallback terminates only
//    PIDs whose --user-data-dir exactly equals that launcher dir.
//  - Main Chrome, and this is the ONLY profile with an open window:
//    graceful close of the main browser process (WM_CLOSE / SIGTERM,
//    never force) closes only this profile.
//  - Main Chrome with other profiles open: close ONLY this profile's
//    window(s) by handle (WM_CLOSE to the HWND). The window is
//    identified by exact profile-name/email match against the window
//    title's profile segment and the toolbar avatar button's
//    accessibility name (matchChromeWindows below). If identification
//    is not confident, nothing is closed and the full window
//    inventory is logged so the mismatch is diagnosable.

const PROFILE_DIR_RE = /^(Default|Profile \d+)$/;

function flagValue(cmdline, flag) {
  const re = new RegExp(`--${flag}=(?:"([^"]*)"|'([^']*)'|(\\S+))`);
  const m = String(cmdline || "").match(re);
  return m ? m[1] ?? m[2] ?? m[3] : null;
}

export function normalizePath(p) {
  return String(p || "").replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
}

export function launcherDirFor(launcherBaseDir, profileDir) {
  return `${String(launcherBaseDir).replace(/[\\/]+$/, "")}/launchers/${profileDir}`;
}

/**
 * Classify running Chrome browser processes (no --type= child processes).
 * processes: [{ pid, commandLine }]
 * Returns {
 *   mainBrowserPids: [pid...],            // user's normal Chrome instance
 *   automationPidsByDir: Map<dir, [pid]>  // isolated launcher instances
 * }
 * Matching is exact on --user-data-dir: ".../launchers/Profile 2" never
 * matches ".../launchers/Profile 20" (a substring match would).
 * Processes with some other --user-data-dir are ignored entirely.
 */
export function classifyChromeProcesses(processes, { realUserDataDir, launcherBaseDir } = {}) {
  const mainBrowserPids = [];
  const mainCmdlineProfileDirs = [];
  const automationPidsByDir = new Map();
  const realNorm = normalizePath(realUserDataDir);
  const launchersNorm = launcherBaseDir
    ? `${normalizePath(launcherBaseDir)}/launchers/`
    : null;
  for (const proc of processes || []) {
    const line = proc?.commandLine;
    if (!line || typeof line !== "string") continue;
    if (!/chrome|chromium/i.test(line)) continue;
    if (/--type=/.test(line)) continue; // renderer/gpu/utility child
    const pid = Number(proc.pid);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const uddRaw = flagValue(line, "user-data-dir");
    const udd = normalizePath(uddRaw);
    if (!udd || (realNorm && udd === realNorm)) {
      // No flag = Chrome's default user-data-dir = the real one.
      mainBrowserPids.push(pid);
      const dir = flagValue(line, "profile-directory");
      if (dir) mainCmdlineProfileDirs.push(dir);
      continue;
    }
    if (launchersNorm && udd.startsWith(launchersNorm)) {
      const dir = udd.slice(launchersNorm.length);
      // Recover the original-case profile dir from the raw flag value.
      const rawDir = String(uddRaw).replace(/[\\/]+$/, "").split(/[\\/]/).pop();
      if (PROFILE_DIR_RE.test(rawDir) && !dir.includes("/")) {
        if (!automationPidsByDir.has(rawDir)) automationPidsByDir.set(rawDir, []);
        automationPidsByDir.get(rawDir).push(pid);
      }
    }
    // Any other --user-data-dir: not ours, never touched.
  }
  return { mainBrowserPids, mainCmdlineProfileDirs, automationPidsByDir };
}

/**
 * Decide how (or whether) a profile may be closed.
 *  profileDir:      the one profile the user asked to close
 *  automationOpen:  its isolated automation Chrome is running
 *  mainOpenDirs:    profile dirs detected with open windows in main Chrome
 *  mainBrowserPids: PIDs of the main Chrome browser process
 *  agentRunning:    an agent run is active/queued on this profile
 * Returns { action, reason, ... } where action is one of
 * "cdp-close" | "graceful-main-close" | "window-close" | "refuse".
 * Refusal is only for agent-running or not-detected-open; every open
 * profile has a close path.
 */
export function planClose({
  profileDir,
  automationOpen = false,
  mainOpenDirs = [],
  mainBrowserPids = [],
  mainLaunchedForDir = false,
  agentRunning = false,
} = {}) {
  if (agentRunning) {
    return {
      action: "refuse",
      code: "agent-running",
      reason: "Agent is running on this profile — stop the run before closing it.",
    };
  }
  const mainOpen = mainOpenDirs.includes(profileDir);
  if (!automationOpen && !mainOpen) {
    return {
      action: "refuse",
      code: "not-open",
      reason: "Profile is not detected open (it may still be starting — wait a few seconds and retry).",
    };
  }
  if (automationOpen) {
    // Close only the automation instance. If the profile is ALSO open
    // in main Chrome, that window stays; the caller reports it.
    return { action: "cdp-close", code: "automation", alsoMainOpen: mainOpen };
  }
  // Main Chrome only from here.
  const others = mainOpenDirs.filter((d) => d !== profileDir);
  if (others.length === 0 && mainLaunchedForDir && mainBrowserPids.length === 1) {
    // Fast path: sole open profile in a Chrome launched for it, so
    // gracefully closing that one browser process closes only it.
    return {
      action: "graceful-main-close",
      code: "main-only-profile",
      pid: mainBrowserPids[0],
    };
  }
  // Shared main Chrome (the normal case: several profiles open), or
  // sole profile but the instance/pid cannot prove process-level
  // close is safe: close only this profile's window(s) by handle.
  // The shared process is never signalled.
  return {
    action: "window-close",
    code: others.length > 0 ? "shared-main-chrome" : "main-window-close",
    others,
    mainBrowserPids,
  };
}

/** Was the main Chrome browser process launched for this profile? */
export function mainLaunchedFor(classified, profileDir) {
  const dirs = classified?.mainCmdlineProfileDirs || [];
  if (dirs.includes(profileDir)) return true;
  // Launched with no --profile-directory: Chrome opens Default/last-used;
  // only claim it for Default, matching existing detection behaviour.
  return dirs.length === 0 && profileDir === "Default";
}

/** Close button label/state for a profile row. Enabled for every
 * detected-open profile except while an agent run is active on it or
 * a close is already in flight. */
export function closeButtonState({ isOpen = false, isClosing = false, agentRunning = false, hint = "" } = {}) {
  if (isClosing) return { text: "Closing…", disabled: true, title: hint };
  if (!isOpen) return { text: "Close", disabled: true, title: "Profile is not open" };
  if (agentRunning) {
    return {
      text: "Close", disabled: true,
      title: "Agent is running on this profile — stop the run before closing it",
    };
  }
  return { text: "Close", disabled: false, title: hint || "Close this profile's Chrome window (other profiles untouched)" };
}

// ---- Window -> profile identification (shared main Chrome) ----
//
// Chrome gives no per-window profile API, but two exact signals exist
// when several profiles share one user-data dir:
//  1. Window title carries the profile name as a segment, e.g.
//     "Inbox - USA1 - Google Chrome" / "Inbox - Google Chrome - USA1".
//  2. The toolbar avatar/profile button's accessibility name is the
//     profile name (and/or signed-in name/email).
// A window is claimed for a profile only on an EXACT candidate match
// (profile name, signed-in name, or email) that is unique across all
// profiles and not contradicted by another profile matching the same
// window. Anything else is ambiguous/not-found and nothing closes.

const normName = (s) => String(s || "").trim().replace(/\s+/g, " ").toLowerCase();

function profileCandidates(profile) {
  return [profile?.name, profile?.gaiaName, profile?.email]
    .map((s) => String(s || "").trim())
    .filter(Boolean);
}

/** Exact candidate segments in a button accessibility name. Chrome's
 * avatar/profile button name variants seen across versions include
 * "USA12", "Profile: USA12", "Profile USA12", "USA12 profile",
 * "USA12\nuser@example.com" and "Name (user@example.com)". All are
 * reduced to exact segments; matching stays exact, never substring. */
function buttonSegments(name) {
  const raw = String(name || "").trim();
  if (!raw) return [];
  const segs = new Set();
  const add = (s) => { const v = normName(s); if (v) segs.add(v); };
  for (const part of raw.split(/[\n\r,;|]+/)) {
    const p = part.trim();
    if (!p) continue;
    add(p);
    add(p.replace(/^profile\s*[:\-–—]?\s+/i, ""));
    add(p.replace(/\s+profile$/i, ""));
    const paren = p.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
    if (paren) { add(paren[1]); add(paren[2]); }
  }
  return [...segs];
}

/**
 * Profile dir encoded in a window's AppUserModelID, if any. Chrome
 * sets a per-profile app id on its windows (used for taskbar
 * grouping), of the form "Chrome.UserData.Profile 12" /
 * "Chrome.UserData.Default" (separator variants tolerated). This is
 * the strongest signal available: it names the profile DIRECTORY,
 * which is unique even when display names collide. Hash-style app
 * ids (web apps) return null and identify nothing.
 */
export function appIdProfileDir(appId) {
  const raw = String(appId || "").trim();
  if (!raw) return null;
  const m = raw.match(/(?:^|[._\-])(Default|Profile[ _\-]?\d+)$/i);
  if (!m) return null;
  const seg = m[1].replace(/[_\-]/g, " ").replace(/\s+/g, " ");
  if (/^default$/i.test(seg)) return "Default";
  const num = seg.match(/^profile\s*(\d+)$/i);
  return num ? `Profile ${Number(num[1])}` : null;
}

/** Profile-name segment of a Chrome window title, if present.
 * Variants: "Tab - <Profile> - Google Chrome",
 * "Tab - Google Chrome - <Profile>", "Tab - Google Chrome (<Profile>)".
 * NOTE (2026-12-31 live report): on the user's machine Close never
 * identified any window, consistent with titles carrying NO profile
 * segment at all (just "New Tab - Google Chrome") — title matching
 * alone cannot be relied on; appId/button signals must carry it. */
function titleProfileSegments(title) {
  const parts = String(title || "").split(/\s[-–—]\s/).map((s) => s.trim()).filter(Boolean);
  const segs = new Set();
  for (let i = 0; i < parts.length; i++) {
    const paren = parts[i].match(/^(?:google\s+)?chrome\s*\(([^)]+)\)$/i);
    if (paren) { segs.add(normName(paren[1])); continue; }
    const isChrome = /^google chrome$/i.test(parts[i]) || /^chrome$/i.test(parts[i]);
    if (!isChrome) continue;
    if (i > 0) segs.add(normName(parts[i - 1]));
    if (i < parts.length - 1) segs.add(normName(parts[i + 1]));
  }
  return [...segs];
}

/** Visible one-line result for the row/banner where the user clicked.
 * The log panel sits below the fold in his view, so a failure logged
 * only there reads as "silently does nothing" (2026-12-31 report). */
export function closeResultBanner(result, profileName) {
  if (!result) return { kind: "error", text: `✗ ${profileName}: close failed (no result)` };
  const diag = result.diagnosticsPath
    ? ` Diagnostics: ${result.diagnosticsPath} — send this file if it still fails.`
    : "";
  if (result.ok) return { kind: "ok", text: `✓ ${profileName} closed and verified. Other profiles untouched.` };
  return {
    kind: "error",
    text: `✗ ${profileName}: ${result.message || "close failed"}${diag}`,
  };
}

/**
 * Match enumerated Chrome windows to one profile.
 *  windows: [{ hwnd, pid, title, className, buttons: [name|{name}] }]
 *  target:  { dir, name, gaiaName, email }
 *  allProfiles: every profile (for candidate-uniqueness checks)
 *  mainPids: when non-empty, only windows of these PIDs are eligible
 * Returns { status: "matched"|"ambiguous"|"not-found", hwnds,
 *           matched: [window...], inventory: [line...], reason }
 */
export function matchChromeWindows(windows, target, allProfiles = [], mainPids = []) {
  // Inventory EVERY enumerated window, including excluded ones with
  // the exclusion reason — a silent filter here (wrong PID/class)
  // would otherwise look exactly like "no window found".
  const annotated = (windows || []).filter((w) => w && w.hwnd != null).map((w) => {
    let excluded = null;
    if (w.className && w.className !== "Chrome_WidgetWin_1") {
      excluded = `class ${w.className} is not Chrome_WidgetWin_1`;
    } else if (mainPids.length && !mainPids.includes(Number(w.pid))) {
      excluded = `pid ${w.pid} not in main Chrome PID(s) ${mainPids.join(",")}`;
    }
    return { w, excluded };
  });
  const eligible = annotated.filter((a) => !a.excluded).map((a) => a.w);

  // Candidate -> owning profile dirs. A candidate shared by two
  // profiles (e.g. duplicate profile names) cannot identify a window.
  const owners = new Map();
  for (const p of allProfiles.length ? allProfiles : [target]) {
    for (const c of profileCandidates(p)) {
      const key = normName(c);
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key).add(p.dir);
    }
  }
  const targetCands = profileCandidates(target).map(normName);
  const uniqueTargetCands = targetCands.filter(
    (c) => owners.get(c)?.size === 1 && owners.get(c).has(target.dir)
  );

  const inventory = [];
  const matched = [];
  let ambiguous = null;
  for (const { w, excluded } of annotated) {
    const buttonNames = (w.buttons || []).map((b) => (typeof b === "string" ? b : b?.name)).filter(Boolean);
    const segs = new Set([
      ...titleProfileSegments(w.title),
      ...buttonNames.flatMap(buttonSegments),
    ]);
    const hitTarget = targetCands.filter((c) => segs.has(c));
    const hitUnique = uniqueTargetCands.filter((c) => segs.has(c));
    const hitOthers = [...segs].filter(
      (s) => owners.has(s) && ![...owners.get(s)].every((d) => d === target.dir)
    );
    // AppUserModelID names the profile directory directly: strongest
    // signal, unique even under duplicate display names.
    const appDir = appIdProfileDir(w.appId);
    const appHit = appDir === target.dir;
    const appOther = appDir && appDir !== target.dir ? appDir : null;
    inventory.push(
      `hwnd=${w.hwnd} pid=${w.pid} title=${JSON.stringify(w.title || "")} ` +
      `appId=${JSON.stringify(w.appId || "")} ` +
      `toolbarButtons=[${buttonNames.map((n) => JSON.stringify(n)).join(", ")}]` +
      (appHit ? ` matchedAppIdDir=${JSON.stringify(appDir)}` : "") +
      (hitTarget.length ? ` matchedCandidate=${JSON.stringify(hitTarget[0])}` : "") +
      (excluded ? ` EXCLUDED(${excluded})` : "")
    );
    if (excluded) continue;
    if (appOther && (hitTarget.length || appHit)) {
      if (!ambiguous) {
        ambiguous = `window hwnd=${w.hwnd} name-matches ${target.dir} but its AppUserModelID says ${appOther}`;
      }
      continue;
    }
    if (appHit && !hitOthers.length) { matched.push(w); continue; }
    if (!hitTarget.length) continue;
    if (hitUnique.length && !hitOthers.length && !appOther) {
      matched.push(w);
    } else if (!ambiguous) {
      ambiguous = hitOthers.length
        ? `window hwnd=${w.hwnd} also matches another profile (${hitOthers.join(", ")})`
        : `profile name ${JSON.stringify(target.name)} is shared by multiple profiles, so its windows cannot be told apart`;
    }
  }
  void eligible;

  if (matched.length && !ambiguous) {
    return {
      status: "matched",
      hwnds: matched.map((w) => w.hwnd),
      matched,
      inventory,
      reason: `identified ${matched.length} window(s) for ${target.dir} by exact profile match`,
    };
  }
  if (ambiguous) {
    return { status: "ambiguous", hwnds: [], matched: [], inventory, reason: ambiguous };
  }
  const seenTitles = [...new Set(annotated.map(({ w }) => w.title || "(no title)"))];
  const seenButtons = [...new Set(annotated.flatMap(({ w }) =>
    (w.buttons || []).map((b) => (typeof b === "string" ? b : b?.name)).filter(Boolean)))];
  const seenAppIds = [...new Set(annotated.map(({ w }) => w.appId || "(none)"))];
  return {
    status: "not-found",
    hwnds: [],
    matched: [],
    inventory,
    reason:
      `no Chrome window could be identified as ${target.name} (${target.dir}): ` +
      `${annotated.length} window(s) seen, titles=[${seenTitles.map((t) => JSON.stringify(t)).join(", ")}], ` +
      `appIds=[${seenAppIds.map((t) => JSON.stringify(t)).join(", ")}], ` +
      `toolbar button names=[${seenButtons.map((t) => JSON.stringify(t)).join(", ") || "none read"}] — ` +
      `none matched the profile name/email/dir exactly`,
  };
}

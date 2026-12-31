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
//  - Main Chrome with other profiles open: refuse. The user closes
//    that one window manually; nothing is touched.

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
 * "cdp-close" | "graceful-main-close" | "refuse".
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
  if (others.length > 0) {
    return {
      action: "refuse",
      code: "shared-main-chrome",
      others,
      reason:
        `This profile is open in your normal Chrome together with ` +
        `${others.length} other profile(s) (${others.join(", ")}). ` +
        `They share one Chrome process, so the app cannot close only this ` +
        `profile without closing the others. Close this profile's window ` +
        `manually — nothing was closed.`,
    };
  }
  if (!mainLaunchedForDir) {
    // Detection says sole open profile, but the browser process was
    // launched for a different profile (or none named): last_active
    // detection can lag, so do not risk closing other profiles.
    return {
      action: "refuse",
      code: "main-not-launched-for-profile",
      reason:
        `This profile is open in your normal Chrome, but that Chrome ` +
        `instance was not launched for this profile, so the app cannot ` +
        `prove closing it would not disturb other profiles. Close this ` +
        `profile's window manually — nothing was closed.`,
    };
  }
  if (mainBrowserPids.length !== 1) {
    return {
      action: "refuse",
      code: "main-pid-ambiguous",
      reason:
        `Could not identify exactly one main Chrome process ` +
        `(found ${mainBrowserPids.length}), so nothing was closed. ` +
        `Close this profile's window manually.`,
    };
  }
  return {
    action: "graceful-main-close",
    code: "main-only-profile",
    pid: mainBrowserPids[0],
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

/** Close button label/state for a profile row. */
export function closeButtonState({ isOpen = false, isClosing = false, closeable = false, hint = "" } = {}) {
  if (isClosing) return { text: "Closing…", disabled: true, title: hint };
  if (!isOpen) return { text: "Close", disabled: true, title: "Profile is not open" };
  return { text: "Close", disabled: !closeable, title: hint };
}

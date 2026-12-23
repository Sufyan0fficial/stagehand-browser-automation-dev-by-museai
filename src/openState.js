// Pure logic for deciding which Chrome profiles are currently open.
// Kept separate from OS calls so it can be unit-tested.
//
// Signals, in order of reliability:
//  1. Chrome's "Local State" -> profile.last_active_profiles: the profile
//     dirs that currently have an open window. Chrome maintains this as
//     windows open/close. It can be stale after a crash, so it is only
//     trusted while a Chrome process is actually running.
//  2. Browser-process command lines carrying --profile-directory=<dir>
//     (present when Chrome was launched for that profile; child/renderer
//     processes carry --type=... and are ignored).
//  3. Profiles opened from this portal in this session: trusted for a
//     short grace period after the click, until signals 1/2 catch up.
//     After the grace period the OS signals decide, so closing the
//     profile window re-enables its button.

export const SESSION_GRACE_MS = 20000;

/** Parse profile.last_active_profiles out of Local State JSON text. */
export function parseLastActiveProfiles(localStateText) {
  try {
    const json = JSON.parse(localStateText);
    const list = json?.profile?.last_active_profiles;
    return Array.isArray(list) ? list.filter((d) => typeof d === "string") : [];
  } catch {
    return [];
  }
}

function flagValue(cmdline, flag) {
  // Matches --flag=value, --flag="value with spaces", --flag='value'
  const re = new RegExp(`--${flag}=(?:"([^"]*)"|'([^']*)'|(\\S+))`);
  const m = cmdline.match(re);
  return m ? m[1] ?? m[2] ?? m[3] : null;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const norm = (p) => p.replace(/[\\/]+$/, "").replace(/\\/g, "/").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * Extract profile dirs from Chrome process command lines.
 * Only browser processes count (no --type=...), and when a command line
 * names a --user-data-dir it must be ours (an absent one means Chrome's
 * default, which is the same dir we list profiles from).
 */
export function parseProfileDirsFromCommandLines(lines, userDataDir) {
  const dirs = new Set();
  for (const line of lines || []) {
    if (!line || typeof line !== "string") continue;
    if (!/chrome|chromium/i.test(line)) continue;
    if (/--type=/.test(line)) continue; // renderer/gpu/utility child process
    const udd = flagValue(line, "user-data-dir");
    if (udd && userDataDir && !samePath(udd, userDataDir)) continue;
    const dir = flagValue(line, "profile-directory");
    if (dir) dirs.add(dir);
  }
  return [...dirs];
}

/**
 * Decide the final set of open profile dirs.
 *  detected:      dirs from OS signals (Local State + command lines)
 *  chromeRunning: whether any Chrome process is running
 *  sessionOpened: Map<dir, timestampMs> opened from this portal
 *  now:           current timestampMs
 */
export function reconcileOpened({ detected = [], chromeRunning = false, sessionOpened = new Map(), now = Date.now(), graceMs = SESSION_GRACE_MS } = {}) {
  const open = new Set();
  // Local State can be stale after a crash; only trust detection while
  // Chrome is actually running.
  if (chromeRunning) {
    for (const dir of detected) open.add(dir);
  }
  // Just-clicked profiles count during the grace period even before the
  // OS signals catch up (Chrome may still be starting).
  for (const [dir, ts] of sessionOpened) {
    if (now - ts < graceMs) open.add(dir);
  }
  return open;
}

/** Button label/state for a profile row. */
export function openButtonState({ isOpen = false, isOpening = false } = {}) {
  if (isOpening) return { text: "Opening…", disabled: true };
  if (isOpen) return { text: "Opened", disabled: true };
  return { text: "Open", disabled: false };
}

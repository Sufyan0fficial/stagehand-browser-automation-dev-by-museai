// Chrome profile discovery: finds the Chrome "User Data" directory and the
// profiles inside it (Default, Profile 1, Profile 2, ...) with their
// display names from Chrome's "Local State" file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function chromeUserDataDir() {
  const home = os.homedir();
  switch (process.platform) {
    case "win32":
      return path.join(
        process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
        "Google", "Chrome", "User Data"
      );
    case "darwin":
      return path.join(home, "Library", "Application Support", "Google", "Chrome");
    default:
      return path.join(home, ".config", "google-chrome");
  }
}

export function chromeExecutable() {
  const candidates = [];
  if (process.platform === "win32") {
    const pf = process.env["ProgramFiles"] || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || "";
    candidates.push(
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(local, "Google", "Chrome", "Application", "chrome.exe")
    );
  } else if (process.platform === "darwin") {
    candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser"
    );
  }
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

const PROFILE_DIR_RE = /^(Default|Profile \d+|Guest Profile|System Profile)$/;

/**
 * Returns [{ dir, name, email, path }] for every real user profile.
 * Guest/System profiles are excluded.
 */
export function listChromeProfiles(userDataDir = chromeUserDataDir()) {
  if (!fs.existsSync(userDataDir)) return [];

  // Preferred source: "Local State" -> profile.info_cache
  const infoCache = readInfoCache(userDataDir);
  const dirs = new Set(Object.keys(infoCache));

  // Fallback / supplement: scan the directory for profile folders.
  for (const entry of fs.readdirSync(userDataDir, { withFileTypes: true })) {
    if (entry.isDirectory() && PROFILE_DIR_RE.test(entry.name)) dirs.add(entry.name);
  }

  const profiles = [];
  for (const dir of dirs) {
    if (dir === "Guest Profile" || dir === "System Profile") continue;
    const full = path.join(userDataDir, dir);
    if (!fs.existsSync(full)) continue;
    const info = infoCache[dir] || {};
    profiles.push({
      dir,
      name: info.name || dir,
      email: info.user_name || "",
      path: full,
    });
  }

  // Default first, then Profile 1, 2, 3... in numeric order.
  profiles.sort((a, b) => profileOrder(a.dir) - profileOrder(b.dir));
  return profiles;
}

function profileOrder(dir) {
  if (dir === "Default") return 0;
  const m = dir.match(/Profile (\d+)/);
  return m ? Number(m[1]) : 999;
}

function readInfoCache(userDataDir) {
  try {
    const raw = fs.readFileSync(path.join(userDataDir, "Local State"), "utf8");
    const json = JSON.parse(raw);
    return json?.profile?.info_cache || {};
  } catch {
    return {};
  }
}

/** True if a Chrome instance appears to be running with this User Data dir. */
export function isChromeRunning(userDataDir = chromeUserDataDir()) {
  // Ask the OS directly — the SingletonLock file is unreliable on Windows.
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "tasklist",
        ["/FI", "IMAGENAME eq chrome.exe", "/NH"],
        { encoding: "utf8", windowsHide: true }
      );
      return /chrome\.exe/i.test(out);
    }
    execFileSync("pgrep", ["-f", "Google Chrome|chrome|chromium"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return fs.existsSync(path.join(userDataDir, "SingletonLock"));
  }
}

/**
 * Close all Chrome windows. Needed before automation: if Chrome is already
 * running with the same User Data dir, a new launch just forwards to that
 * instance (opens a blank tab) and exits, so Stagehand can't attach.
 * Graceful close first (lets Chrome save session), force-kill as fallback.
 */
export async function closeChrome(log = () => {}) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!isChromeRunning()) return true;
  log("Closing Chrome so the profile can be launched under automation…");
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/IM", "chrome.exe"], { windowsHide: true });
    } else {
      execFileSync("pkill", ["-f", "Google Chrome|chrome|chromium"]);
    }
  } catch {}
  for (let i = 0; i < 10 && isChromeRunning(); i++) await sleep(500);
  if (isChromeRunning()) {
    try {
      if (process.platform === "win32") {
        execFileSync("taskkill", ["/IM", "chrome.exe", "/F"], { windowsHide: true });
      } else {
        execFileSync("pkill", ["-9", "-f", "Google Chrome|chrome|chromium"]);
      }
    } catch {}
    for (let i = 0; i < 10 && isChromeRunning(); i++) await sleep(500);
  }
  const closed = !isChromeRunning();
  log(closed ? "Chrome closed." : "Chrome is still running — close it manually and retry.");
  return closed;
}

// Chrome profile discovery: finds the Chrome "User Data" directory and the
// profiles inside it (Default, Profile 1, Profile 2, ...) with their
// display names from Chrome's "Local State" file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseLastActiveProfiles,
  parseProfileDirsFromCommandLines,
} from "./openState.js";
import { classifyChromeProcesses } from "./closeLogic.js";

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
      gaiaName: info.gaia_name || "",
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

/**
 * Prepare an isolated "User Data" folder for launching ONE profile without
 * touching the user's main Chrome instance or other profiles.
 *
 * Chrome's singleton lock is per User Data dir, so launching with the real
 * dir while Chrome is open just forwards to the running instance. Instead:
 *   <baseDir>/<profileDir>/            <- isolated User Data dir
 *     Local State                      <- copied (holds os_crypt key so
 *                                         cookies/passwords still decrypt)
 *     <profileDir> -> junction/symlink to the real profile folder
 * The profile's actual files (cookies, extensions, settings) are shared,
 * so logins persist in the real profile. Other profiles are untouched.
 * Caveat: don't open the same profile manually while automation runs it.
 */
export function prepareIsolatedUserDataDir(realUserDataDir, profileDir, baseDir) {
  const launcherDir = path.join(baseDir, "launchers", profileDir);
  fs.mkdirSync(launcherDir, { recursive: true });

  const localStateSrc = path.join(realUserDataDir, "Local State");
  if (fs.existsSync(localStateSrc)) {
    fs.copyFileSync(localStateSrc, path.join(launcherDir, "Local State"));
  }

  const linkPath = path.join(launcherDir, profileDir);
  const targetPath = path.join(realUserDataDir, profileDir);
  let linkOk = false;
  try {
    linkOk =
      fs.lstatSync(linkPath).isSymbolicLink() &&
      path.resolve(fs.readlinkSync(linkPath)) === path.resolve(targetPath);
  } catch {}
  if (!linkOk) {
    fs.rmSync(linkPath, { recursive: true, force: true });
    // 'junction' works on Windows without admin rights; ignored elsewhere.
    fs.symlinkSync(targetPath, linkPath, "junction");
  }
  return launcherDir;
}

/** Running Chrome processes as [{ pid, commandLine }] (best effort). */
export function chromeProcesses() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | " +
            "Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 15000 }
      ).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      return (Array.isArray(parsed) ? parsed : [parsed])
        .filter((p) => p && p.CommandLine)
        .map((p) => ({ pid: p.ProcessId, commandLine: p.CommandLine }));
    }
    const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 15000,
    });
    return out
      .split(/\r?\n/)
      .map((l) => l.match(/^\s*(\d+)\s+(.*)$/))
      .filter((m) => m && /chrome|chromium/i.test(m[2]))
      .map((m) => ({ pid: Number(m[1]), commandLine: m[2] }));
  } catch {
    return [];
  }
}

/**
 * Signal ONE Chrome process by PID. Graceful = taskkill without /F
 * (WM_CLOSE, lets Chrome save its session) / SIGTERM. Force is only
 * for an automation instance already matched to one profile.
 * Never signals by image name.
 */
export function terminateChromePid(pid, { force = false } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    if (process.platform === "win32") {
      execFileSync(
        "taskkill",
        force ? ["/PID", String(n), "/F"] : ["/PID", String(n)],
        { windowsHide: true, timeout: 10000 }
      );
    } else {
      process.kill(n, force ? "SIGKILL" : "SIGTERM");
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Kill ONLY the automation Chrome instance for one profile's launcher dir.
 * Used to clear a stuck launch so a retry can start clean. Matching is
 * exact on --user-data-dir (classifyChromeProcesses): a substring match
 * would also hit e.g. "launchers/Profile 20" when clearing "Profile 2".
 * Never touches the user's main Chrome or other profiles.
 */
export function killLauncherChrome(launcherDir, log = () => {}) {
  try {
    const profileDir = path.basename(launcherDir);
    const launcherBaseDir = path.dirname(path.dirname(launcherDir));
    const { automationPidsByDir } = classifyChromeProcesses(chromeProcesses(), {
      realUserDataDir: chromeUserDataDir(),
      launcherBaseDir,
    });
    const pids = automationPidsByDir.get(profileDir) || [];
    let n = 0;
    for (const pid of pids) if (terminateChromePid(pid, { force: true })) n += 1;
    if (n) log(`Cleared ${n} stuck automation Chrome process(es) for this profile.`);
    return n;
  } catch {
    return 0;
  }
}

/** Command lines of running Chrome processes (best effort, [] on failure). */
export function chromeCommandLines() {
  try {
    if (process.platform === "win32") {
      const out = execFileSync(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | ForEach-Object { $_.CommandLine }",
        ],
        { encoding: "utf8", windowsHide: true, timeout: 15000 }
      );
      return out.split(/\r?\n/).filter(Boolean);
    }
    const out = execFileSync("ps", ["-ax", "-o", "command="], {
      encoding: "utf8",
      timeout: 15000,
    });
    return out.split(/\r?\n/).filter((l) => /chrome|chromium/i.test(l));
  } catch {
    return [];
  }
}

/**
 * Detect which profiles currently have an open Chrome window, from
 * Local State (profile.last_active_profiles) plus browser-process
 * command lines. Read-only: never closes or touches any profile.
 * Returns { detected: [dir...], chromeRunning: boolean }.
 */
export function detectOpenProfiles(userDataDir = chromeUserDataDir(), knownLines = null) {
  const detected = new Set();
  try {
    const raw = fs.readFileSync(path.join(userDataDir, "Local State"), "utf8");
    for (const dir of parseLastActiveProfiles(raw)) detected.add(dir);
  } catch {}
  const lines = knownLines || chromeCommandLines();
  for (const dir of parseProfileDirsFromCommandLines(lines, userDataDir)) {
    detected.add(dir);
  }
  return { detected: [...detected], chromeRunning: isChromeRunning(userDataDir) };
}

// ---- Per-window close for shared main Chrome (Windows) ----
//
// Several profiles open in normal Chrome are windows inside ONE
// browser process, so the only safe way to close one profile is to
// WM_CLOSE its own top-level window handle(s). These helpers enumerate
// Chrome windows (HWND, PID, title) plus the accessibility names of
// toolbar buttons near the top of each window (the avatar/profile
// button carries the profile name), and post WM_CLOSE to specific
// handles after re-verifying PID + window class. Identification of
// WHICH handle belongs to a profile is pure logic in closeLogic.js
// (matchChromeWindows); nothing here guesses.

const WIN32_WINDOW_HELPER = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Win32Win {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static string Title(IntPtr h) { var s = new StringBuilder(1024); GetWindowText(h, s, s.Capacity); return s.ToString(); }
  public static string ClassOf(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, s.Capacity); return s.ToString(); }
  public static List<IntPtr> ChromeWindows() {
    var list = new List<IntPtr>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h) && ClassOf(h) == "Chrome_WidgetWin_1") list.Add(h);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
`;

function runPowerShell(script, env = {}) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { encoding: "utf8", windowsHide: true, timeout: 30000, env: { ...process.env, ...env } }
  );
}

/**
 * Enumerate visible Chrome top-level windows with toolbar button
 * accessibility names. Windows only; [] elsewhere or on failure.
 * Returns [{ hwnd, pid, title, className, buttons: [name...] }]
 */
export function chromeWindows() {
  if (process.platform !== "win32") return [];
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${WIN32_WINDOW_HELPER}
'@
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$out = @()
foreach ($h in [Win32Win]::ChromeWindows()) {
  $wpid = 0
  [void][Win32Win]::GetWindowThreadProcessId($h, [ref]$wpid)
  $rect = New-Object Win32Win+RECT
  [void][Win32Win]::GetWindowRect($h, [ref]$rect)
  $buttons = @()
  try {
    $el = [System.Windows.Automation.AutomationElement]::FromHandle($h)
    if ($el) {
      $cond = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
        [System.Windows.Automation.ControlType]::Button)
      $found = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      foreach ($b in $found) {
        try {
          $name = $b.Current.Name
          $br = $b.Current.BoundingRectangle
          # Toolbar row only: below the tab strip, above page content,
          # small height. (Tab titles / page buttons must not identify
          # a profile; the avatar button lives in this band.)
          if ($name -and $br.Height -gt 0 -and $br.Height -lt 90 -and
              $br.Top -ge ($rect.Top + 30) -and
              $br.Top -lt ($rect.Top + 125)) {
            $buttons += $name
          }
        } catch {}
        if ($buttons.Count -ge 40) { break }
      }
    }
  } catch {}
  $out += [pscustomobject]@{
    hwnd = $h.ToInt64(); pid = [int]$wpid
    title = [Win32Win]::Title($h); className = [Win32Win]::ClassOf($h)
    buttons = @($buttons | Select-Object -Unique)
  }
}
ConvertTo-Json -InputObject @($out) -Compress -Depth 4
`;
  try {
    const out = runPowerShell(script).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return (Array.isArray(parsed) ? parsed : [parsed]).map((w) => ({
      hwnd: w.hwnd,
      pid: Number(w.pid),
      title: w.title || "",
      className: w.className || "",
      buttons: Array.isArray(w.buttons) ? w.buttons : w.buttons ? [w.buttons] : [],
    }));
  } catch {
    return [];
  }
}

/**
 * Post WM_CLOSE to specific window handles, re-verifying each handle
 * still belongs to an expected PID and is a Chrome window first.
 * Returns the handles actually messaged. Windows only.
 */
export function closeChromeWindows(hwnds, expectedPids = []) {
  if (process.platform !== "win32" || !hwnds?.length) return [];
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
${WIN32_WINDOW_HELPER}
'@
$targets = $env:PIA_CLOSE_HWNDS -split ',' | Where-Object { $_ }
$pids = $env:PIA_CLOSE_PIDS -split ',' | Where-Object { $_ } | ForEach-Object { [int]$_ }
$done = @()
foreach ($t in $targets) {
  $h = [IntPtr][int64]$t
  if (-not [Win32Win]::IsWindowVisible($h)) { continue }
  if ([Win32Win]::ClassOf($h) -ne 'Chrome_WidgetWin_1') { continue }
  $wpid = 0
  [void][Win32Win]::GetWindowThreadProcessId($h, [ref]$wpid)
  if ($pids.Count -gt 0 -and $pids -notcontains [int]$wpid) { continue }
  if ([Win32Win]::PostMessage($h, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
    $done += [int64]$t
  }
}
ConvertTo-Json -InputObject @($done) -Compress
`;
  try {
    const out = runPowerShell(script, {
      PIA_CLOSE_HWNDS: hwnds.join(","),
      PIA_CLOSE_PIDS: expectedPids.join(","),
    }).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

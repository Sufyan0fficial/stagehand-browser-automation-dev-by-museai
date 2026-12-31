// Chrome profile discovery: finds the Chrome "User Data" directory and the
// profiles inside it (Default, Profile 1, Profile 2, ...) with their
// display names from Chrome's "Local State" file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  parseLastActiveProfiles,
  parseProfileDirsFromCommandLines,
} from "./openState.js";
import { classifyChromeProcesses } from "./closeLogic.js";

/**
 * Run a command WITHOUT blocking the Electron main process, with a hard
 * timeout: on expiry the child is killed and the promise resolves with
 * timedOut=true instead of hanging. This exists because the Close path
 * previously used execFileSync for PowerShell/UIA enumeration, which
 * froze the whole app ("Chrome Profiles (Not Responding)") for up to
 * the 30s sync timeout per call. Resolves (never rejects) with
 * { stdout, stderr, code, timedOut, error }.
 * spawnImpl is injectable for tests.
 */
export function runCommand(file, args = [], {
  timeoutMs = 10000,
  env = null,
  maxOutputBytes = 4 * 1024 * 1024,
  spawnImpl = spawn,
} = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(file, args, {
        windowsHide: true,
        env: env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ stdout: "", stderr: "", code: null, timedOut: false, error: e });
      return;
    }
    let stdout = "", stderr = "", settled = false, timedOut = false;
    const finish = (code, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut, error });
    };
    const kill = () => { try { child.kill("SIGKILL"); } catch {} };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
      // Resolve now even if the child ignores the kill: the caller must
      // never wait on a hung external process.
      finish(null, new Error(`${file} timed out after ${timeoutMs}ms and was killed`));
    }, timeoutMs);
    child.stdout?.on("data", (d) => {
      stdout += d;
      if (stdout.length > maxOutputBytes) { kill(); finish(null, new Error(`${file} output exceeded ${maxOutputBytes} bytes`)); }
    });
    child.stderr?.on("data", (d) => { if (stderr.length < 65536) stderr += d; });
    child.on("error", (e) => finish(null, e));
    child.on("close", (code) => finish(code));
  });
}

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
      return parseChromeProcessesJson(out);
    }
    const out = execFileSync("ps", ["-ax", "-o", "pid=,command="], {
      encoding: "utf8",
      timeout: 15000,
    });
    return parseChromeProcessesPs(out);
  } catch {
    return [];
  }
}

function parseChromeProcessesJson(out) {
  if (!out?.trim()) return [];
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed : [parsed])
    .filter((p) => p && p.CommandLine)
    .map((p) => ({ pid: p.ProcessId, commandLine: p.CommandLine }));
}

function parseChromeProcessesPs(out) {
  return out
    .split(/\r?\n/)
    .map((l) => l.match(/^\s*(\d+)\s+(.*)$/))
    .filter((m) => m && /chrome|chromium/i.test(m[2]))
    .map((m) => ({ pid: Number(m[1]), commandLine: m[2] }));
}

/**
 * Async chromeProcesses(): never blocks the main process, hard timeout
 * with kill. Used by the Close path and get-state polling.
 */
export async function chromeProcessesAsync({ timeoutMs = 8000, run = runCommand } = {}) {
  try {
    if (process.platform === "win32") {
      const { stdout, timedOut } = await run(
        "powershell.exe",
        [
          "-NoProfile", "-NonInteractive", "-Command",
          "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | " +
            "Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress",
        ],
        { timeoutMs }
      );
      return timedOut ? [] : parseChromeProcessesJson(stdout.trim());
    }
    const { stdout, timedOut } = await run("ps", ["-ax", "-o", "pid=,command="], { timeoutMs });
    return timedOut ? [] : parseChromeProcessesPs(stdout);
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

/** Async terminateChromePid(): same PID-only signalling, no main-process block. */
export async function terminateChromePidAsync(pid, { force = false, timeoutMs = 8000, run = runCommand } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    if (process.platform === "win32") {
      const { code, timedOut } = await run(
        "taskkill",
        force ? ["/PID", String(n), "/F"] : ["/PID", String(n)],
        { timeoutMs }
      );
      return !timedOut && code === 0;
    }
    process.kill(n, force ? "SIGKILL" : "SIGTERM");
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

/**
 * Async detectOpenProfiles(): Local State read + caller-supplied process
 * command lines (from chromeProcessesAsync). No synchronous shell-outs,
 * so verification polling cannot freeze the app. chromeRunning is
 * derived from the supplied lines unless explicitly passed.
 */
export function detectOpenProfilesAsync(userDataDir = chromeUserDataDir(), knownLines = [], chromeRunning = null) {
  const detected = new Set();
  try {
    const raw = fs.readFileSync(path.join(userDataDir, "Local State"), "utf8");
    for (const dir of parseLastActiveProfiles(raw)) detected.add(dir);
  } catch {}
  for (const dir of parseProfileDirsFromCommandLines(knownLines, userDataDir)) {
    detected.add(dir);
  }
  return {
    detected: [...detected],
    chromeRunning: chromeRunning ?? (knownLines?.length > 0),
  };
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
  // Per-window AppUserModelID (System.AppUserModel.ID): Chrome sets a
  // per-profile app id on its windows for taskbar grouping, of the
  // form "Chrome.UserData.Profile 12". Strongest window->profile
  // signal available; empty string when unset/unreadable.
  [DllImport("shell32.dll")] static extern int SHGetPropertyStoreForWindow(IntPtr hwnd, ref Guid iid, out IPropertyStore store);
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PROPVARIANT pv);
  [ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore {
    int GetCount(out uint c);
    int GetAt(uint i, out PROPERTYKEY key);
    int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
    int SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
    int Commit();
  }
  [StructLayout(LayoutKind.Sequential)] struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)] struct PROPVARIANT {
    public ushort vt; public ushort r1; public ushort r2; public ushort r3;
    public IntPtr p; public IntPtr p2;
  }
  public static string AppId(IntPtr h) {
    try {
      var iid = new Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99");
      IPropertyStore store;
      if (SHGetPropertyStoreForWindow(h, ref iid, out store) != 0 || store == null) return "";
      var key = new PROPERTYKEY { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
      PROPVARIANT pv;
      if (store.GetValue(ref key, out pv) != 0) return "";
      try {
        return pv.vt == 31 && pv.p != IntPtr.Zero ? Marshal.PtrToStringUni(pv.p) : "";
      } finally { PropVariantClear(ref pv); }
    } catch { return ""; }
  }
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

/**
 * Run a PowerShell script async with a hard timeout (killed on expiry).
 * NEVER synchronous: the previous execFileSync version blocked the
 * Electron main process for the whole enumeration, which is exactly
 * the "Chrome Profiles (Not Responding)" freeze the user hit.
 */
async function runPowerShellAsync(script, env = {}, { timeoutMs = 10000, run = runCommand } = {}) {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    { timeoutMs, env: { ...process.env, ...env } }
  );
}

function parseChromeWindowsJson(out) {
  if (!out?.trim()) return [];
  const parsed = JSON.parse(out);
  return (Array.isArray(parsed) ? parsed : [parsed]).map((w) => ({
    hwnd: w.hwnd,
    pid: Number(w.pid),
    title: w.title || "",
    className: w.className || "",
    appId: w.appId || "",
    buttons: Array.isArray(w.buttons) ? w.buttons : w.buttons ? [w.buttons] : [],
  }));
}

/**
 * Enumerate visible Chrome top-level windows. Windows only.
 *
 * Two modes, because UI Automation is the expensive part:
 *  - buttons:false (default first pass): EnumWindows titles only, fast.
 *    Chrome puts the profile name in the title when several profiles
 *    share a user-data dir, so this alone usually identifies a window.
 *  - buttons:true (fallback): additionally reads toolbar button
 *    accessibility names, but BOUNDED: breadth-first walk with a depth
 *    cap (never FindAll Descendants, which forced Chrome to build the
 *    whole page accessibility tree per window and hung), a per-window
 *    element cap and time budget, and a global script budget. Whatever
 *    was collected before a budget runs out is still returned.
 *
 * The whole call is async with a hard timeout + kill, so it can never
 * freeze the app. Returns { windows, timedOut, degraded } where
 * degraded explains any fallback (timeout / partial UIA) for the log.
 */
export async function chromeWindowsAsync({
  buttons = false,
  timeoutMs = buttons ? 15000 : 8000,
  maxWindows = 40,
  uiaBudgetMs = 9000,
  run = runCommand,
} = {}) {
  if (process.platform !== "win32") {
    return { windows: [], timedOut: false, degraded: "not-windows", error: "not-windows" };
  }
  const script = `
$ErrorActionPreference = 'SilentlyContinue'
$scriptError = ''
trap { $scriptError = $_.Exception.Message; continue }
$deadline = [DateTime]::UtcNow.AddMilliseconds(${Math.max(1000, uiaBudgetMs)})
Add-Type -TypeDefinition @'
${WIN32_WINDOW_HELPER}
'@
$wantButtons = $env:PIA_WANT_BUTTONS -eq '1'
if ($wantButtons) {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
}
$out = @()
$partial = $false
$handles = [Win32Win]::ChromeWindows()
if ($handles.Count -gt ${maxWindows}) { $handles = $handles[0..(${maxWindows} - 1)]; $partial = $true }
foreach ($h in $handles) {
  $wpid = 0
  [void][Win32Win]::GetWindowThreadProcessId($h, [ref]$wpid)
  $rect = New-Object Win32Win+RECT
  [void][Win32Win]::GetWindowRect($h, [ref]$rect)
  $buttons = @()
  if ($wantButtons -and [DateTime]::UtcNow -lt $deadline) {
    try {
      $root = [System.Windows.Automation.AutomationElement]::FromHandle($h)
      if ($root) {
        # Targeted DFS for the toolbar avatar/profile button. The old
        # BFS (depth 5, 600 elements) very likely never reached it:
        # Chrome nests the toolbar deep (BrowserView > TopContainer >
        # ToolbarView > ...) and BFS burns its budget across every
        # tab first. DFS with pruning instead: never descend into the
        # page Document or into TabItems, depth cap 10, element cap
        # 2500, per-window budget — still never FindAll Descendants.
        $winDeadline = [DateTime]::UtcNow.AddMilliseconds(2500)
        if ($winDeadline -gt $deadline) { $winDeadline = $deadline }
        $stack = New-Object System.Collections.Stack
        $stack.Push(@($root, 0))
        $visited = 0
        while ($stack.Count -gt 0 -and $visited -lt 2500) {
          if ([DateTime]::UtcNow -ge $winDeadline) { $partial = $true; break }
          $item = $stack.Pop()
          $el = $item[0]; $depth = [int]$item[1]
          $visited++
          try {
            $ct = $el.Current.ControlType
            if ($depth -gt 0 -and
                $ct -eq [System.Windows.Automation.ControlType]::Button) {
              $name = $el.Current.Name
              $br = $el.Current.BoundingRectangle
              if ($name -and $br.Height -gt 0 -and $br.Height -lt 90 -and
                  $br.Top -ge ($rect.Top - 5) -and
                  $br.Top -lt ($rect.Top + 170)) {
                $buttons += $name
                if ($buttons.Count -ge 60) { break }
              }
            }
            $prune = ($ct -eq [System.Windows.Automation.ControlType]::Document) -or
                     ($ct -eq [System.Windows.Automation.ControlType]::TabItem)
            if (-not $prune -and $depth -lt 10) {
              $kids = $el.FindAll([System.Windows.Automation.TreeScope]::Children,
                [System.Windows.Automation.Condition]::TrueCondition)
              for ($i = $kids.Count - 1; $i -ge 0; $i--) {
                $stack.Push(@($kids[$i], ($depth + 1)))
              }
            }
          } catch {}
        }
      }
    } catch {}
  } elseif ($wantButtons) { $partial = $true }
  $out += [pscustomobject]@{
    hwnd = $h.ToInt64(); pid = [int]$wpid
    title = [Win32Win]::Title($h); className = [Win32Win]::ClassOf($h)
    appId = [Win32Win]::AppId($h)
    buttons = @($buttons | Select-Object -Unique)
  }
}
[pscustomobject]@{ windows = @($out); partial = $partial; error = $scriptError } | ConvertTo-Json -Compress -Depth 4
`;
  const { stdout, timedOut, error } = await runPowerShellAsync(
    script,
    { PIA_WANT_BUTTONS: buttons ? "1" : "0" },
    { timeoutMs, run }
  );
  if (timedOut) {
    return { windows: [], timedOut: true, error: `timed out after ${timeoutMs}ms`, degraded: `window enumeration timed out after ${timeoutMs}ms and was killed` };
  }
  try {
    const parsed = JSON.parse(stdout.trim() || "{}");
    const windows = parseChromeWindowsJson(JSON.stringify(parsed.windows || []));
    // A script error with zero windows is a distinct loud failure,
    // never a quiet fallback (2026-12-31: silent no-op closes).
    const scriptError = parsed.error ? String(parsed.error) : null;
    return {
      windows,
      timedOut: false,
      error: windows.length === 0 ? scriptError : null,
      degraded: parsed.partial
        ? "toolbar-button scan hit its time/element budget; results may be partial"
        : scriptError
          ? `enumeration script reported: ${scriptError}`
          : null,
    };
  } catch {
    const detail = error?.message || `unparseable output: ${stdout.trim().slice(0, 200) || "(empty)"}`;
    return { windows: [], timedOut: false, error: detail, degraded: `window enumeration failed: ${detail}` };
  }
}

/**
 * Post WM_CLOSE to specific window handles, re-verifying each handle
 * still belongs to an expected PID and is a Chrome window first.
 * Async with hard timeout. Returns the handles actually messaged.
 * Windows only.
 */
export async function closeChromeWindowsAsync(hwnds, expectedPids = [], { timeoutMs = 8000, run = runCommand } = {}) {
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
  const { stdout, timedOut } = await runPowerShellAsync(script, {
    PIA_CLOSE_HWNDS: hwnds.join(","),
    PIA_CLOSE_PIDS: expectedPids.join(","),
  }, { timeoutMs, run });
  if (timedOut || !stdout.trim()) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

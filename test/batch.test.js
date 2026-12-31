// Batch open / batch close (2026-12-31 request, after single Close
// was live-proven on the user's machine at ~14–21s per close).
// Pins: selection helpers, sequential staggered open with skip +
// per-profile verify timeout continuing, stop behavior, and batch
// close identifying ALL selected windows in ONE enumeration (at most
// one toolbar-button pass), one WM_CLOSE call, one verification
// loop — never a per-profile re-scan loop.
import { test } from "node:test";
import assert from "node:assert";
import {
  batchOpen, batchClose, selectAllFiltered, pruneSelection,
} from "../src/batchProfiles.js";

const REAL = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data";
const BASE = "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager";
const chrome = (args) =>
  `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${args}`;
const PROFILES = [
  { dir: "Profile 26", name: "USA11", email: "usa11@example.com" },
  { dir: "Profile 27", name: "USA12", email: "usa12@example.com" },
  { dir: "Profile 28", name: "USA13", email: "usa13@example.com" },
  { dir: "Profile 29", name: "USA14", email: "usa14@example.com" },
];
const mainProc = {
  pid: 100,
  commandLine: chrome(`--user-data-dir="${REAL}" --profile-directory="Profile 26"`),
};
const win = (hwnd, extra = {}) => ({
  hwnd, pid: 100, title: "New Tab - Google Chrome",
  className: "Chrome_WidgetWin_1", buttons: [], appId: "", ...extra,
});

// ---------- selection helpers ----------

test("selectAllFiltered adds only shown (filter-respecting) dirs, keeps prior selection", () => {
  const sel = selectAllFiltered(new Set(["Profile 29"]), ["Profile 26", "Profile 27"]);
  assert.deepEqual([...sel].sort(), ["Profile 26", "Profile 27", "Profile 29"]);
});

test("pruneSelection drops removed/unlisted dirs, keeps listed", () => {
  const sel = pruneSelection(
    new Set(["Profile 26", "Profile 99"]), ["Profile 26", "Profile 27"]);
  assert.deepEqual([...sel], ["Profile 26"]);
});

// ---------- batch open ----------

function openHarness({ initiallyOpen = [], launchImpl } = {}) {
  const state = {
    open: new Set(initiallyOpen), launched: [], sleeps: [], logs: [], progress: [],
  };
  const deps = {
    detectOpenDirs: async () => [...state.open],
    launch: async (p) => {
      state.launched.push(p.dir);
      if (launchImpl) return launchImpl(p, state);
      state.open.add(p.dir);
      return { ok: true };
    },
    sleep: async (ms) => { state.sleeps.push(ms); },
    log: (l) => state.logs.push(l),
    onProgress: ({ text }) => state.progress.push(text),
  };
  return { state, deps };
}

test("batchOpen: opens closed, skips already-open, staggers between launches, summary counts", async () => {
  const { state, deps } = openHarness({ initiallyOpen: ["Profile 27"] });
  const res = await batchOpen({
    profiles: PROFILES.slice(0, 3), deps, staggerMs: 1000, pollMs: 1,
  });
  assert.deepEqual(state.launched, ["Profile 26", "Profile 28"]);
  assert.deepEqual(res.opened, ["Profile 26", "Profile 28"]);
  assert.deepEqual(res.alreadyOpen, ["Profile 27"]);
  assert.equal(res.failed.length, 0);
  assert.equal(res.ok, true);
  // Exactly one stagger wait (between the two launches, none after last).
  assert.deepEqual(state.sleeps.filter((ms) => ms === 1000), [1000]);
  assert.match(res.summary, /opened 2, already open 1, failed 0/);
  assert.ok(state.progress.some((t) => /Opening USA11/.test(t)));
});

test("batchOpen: profile not detected open within timeout fails, batch continues", async () => {
  const { state, deps } = openHarness({
    launchImpl: (p, s) => {
      if (p.dir !== "Profile 26") s.open.add(p.dir); // 26 never appears
      return { ok: true };
    },
  });
  const res = await batchOpen({
    profiles: PROFILES.slice(0, 2), deps,
    staggerMs: 0, verifyTimeoutMs: 5, pollMs: 1,
  });
  assert.deepEqual(state.launched, ["Profile 26", "Profile 27"]);
  assert.deepEqual(res.opened, ["Profile 27"]);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].dir, "Profile 26");
  assert.match(res.failed[0].reason, /not detected open/);
  assert.equal(res.ok, false);
});

test("batchOpen: launch error is a named failure, rest continue", async () => {
  const { deps } = openHarness({
    launchImpl: (p, s) => {
      if (p.dir === "Profile 26") return { ok: false, error: "Chrome executable not found." };
      s.open.add(p.dir);
      return { ok: true };
    },
  });
  const res = await batchOpen({ profiles: PROFILES.slice(0, 2), deps, staggerMs: 0, pollMs: 1 });
  assert.deepEqual(res.opened, ["Profile 27"]);
  assert.match(res.failed[0].reason, /Chrome executable not found/);
});

test("batchOpen: stop after current profile, rest not attempted", async () => {
  const { state, deps } = openHarness();
  let stop = false;
  deps.launch = async (p) => {
    state.launched.push(p.dir);
    state.open.add(p.dir);
    stop = true; // user hits Stop during first profile
    return { ok: true };
  };
  deps.shouldStop = () => stop;
  const res = await batchOpen({ profiles: PROFILES.slice(0, 3), deps, staggerMs: 0, pollMs: 1 });
  assert.deepEqual(res.opened, ["Profile 26"]);
  assert.deepEqual(res.notAttempted, ["Profile 27", "Profile 28"]);
  assert.match(res.summary, /not attempted 2 \(stopped\)/);
});

// ---------- batch close ----------

function closeHarness({
  mainDirs = ["Profile 26", "Profile 27", "Profile 28"],
  windowsPass1, windowsPass2, processes = [mainProc],
} = {}) {
  const state = {
    mainDirs: [...mainDirs], logs: [], progress: [], diag: "",
    enumerations: [], closeCalls: [], terminated: [], cdpClosed: [],
  };
  const deps = {
    getProcesses: async () => processes,
    detectMainOpenDirs: async () => state.mainDirs,
    cdpClose: async (dir) => { state.cdpClosed.push(dir); },
    terminatePid: async (pid) => { state.terminated.push(pid); return true; },
    listChromeWindows: async (opts) => {
      state.enumerations.push(opts);
      return opts.buttons ? windowsPass2 : windowsPass1;
    },
    closeChromeWindows: async (hwnds) => {
      state.closeCalls.push([...hwnds]);
      // Closing a window removes its profile from detected-open.
      const appDirByHwnd = new Map(
        [...(windowsPass1 || []), ...(windowsPass2 || [])]
          .map((w) => [w.hwnd, /Profile \d+/.exec(w.appId || "")?.[0]])
      );
      const gone = new Set(hwnds.map((h) => appDirByHwnd.get(h)).filter(Boolean));
      state.mainDirs = state.mainDirs.filter((d) => !gone.has(d));
      return hwnds;
    },
    sleep: async () => {},
    log: (l) => state.logs.push(l),
    onProgress: ({ text }) => state.progress.push(text),
    diagnostics: { path: "C:\\diag\\close-diagnostics.log", append: (t) => { state.diag += t; } },
  };
  return { state, deps };
}
const runBatchClose = (deps, profiles = PROFILES.slice(0, 3), extra = {}) =>
  batchClose({
    profiles, allProfiles: PROFILES, realUserDataDir: REAL,
    launcherBaseDir: BASE, deps, verifyTimeoutMs: 100, pollMs: 1, ...extra,
  });

test("batchClose: ONE enumeration identifies all selected, ONE WM_CLOSE call, all verified", async () => {
  const windows = [
    win(1, { appId: "Chrome.UserData.Profile 26" }),
    win(2, { appId: "Chrome.UserData.Profile 27" }),
    win(3, { appId: "Chrome.UserData.Profile 28" }),
    win(4, { appId: "Chrome.UserData.Profile 29" }), // not selected
  ];
  const { state, deps } = closeHarness({ windowsPass1: windows });
  const res = await runBatchClose(deps);
  assert.equal(state.enumerations.length, 1, "exactly one enumeration, no per-profile re-scan");
  assert.deepEqual(state.enumerations[0], { buttons: false });
  assert.equal(state.closeCalls.length, 1, "one WM_CLOSE call for the batch");
  assert.deepEqual(state.closeCalls[0].sort(), [1, 2, 3], "only selected profiles' windows");
  assert.deepEqual(res.closed.sort(), ["Profile 26", "Profile 27", "Profile 28"]);
  assert.equal(res.failed.length, 0);
  assert.equal(res.ok, true);
  assert.match(res.summary, /closed 3, already closed 0, failed 0/);
  assert.match(state.diag, /batch-close/);
});

test("batchClose: at most ONE toolbar-button pass for all unidentified profiles", async () => {
  const pass1 = [win(1), win(2), win(3)]; // no appId, plain titles
  const pass2 = [
    win(1, { buttons: ["Profile: USA11"] }),
    win(2, { buttons: ["Profile: USA12"] }),
    win(3, { buttons: ["Profile: USA13"] }),
  ];
  const { state, deps } = closeHarness({ windowsPass1: pass1, windowsPass2: pass2 });
  // WM_CLOSE fake maps by appId only; emulate close by clearing all.
  deps.closeChromeWindows = async (hwnds) => {
    state.closeCalls.push([...hwnds]);
    state.mainDirs = [];
    return hwnds;
  };
  const res = await runBatchClose(deps);
  assert.deepEqual(state.enumerations, [{ buttons: false }, { buttons: true }]);
  assert.deepEqual(state.closeCalls[0].sort(), [1, 2, 3]);
  assert.equal(res.closed.length, 3);
});

test("batchClose: already-closed and agent-running skipped with reasons, others close", async () => {
  const windows = [win(1, { appId: "Chrome.UserData.Profile 26" })];
  const { state, deps } = closeHarness({
    mainDirs: ["Profile 26", "Profile 27"], // 28 already closed
    windowsPass1: windows,
  });
  const res = await runBatchClose(deps, PROFILES.slice(0, 3), {
    agentRunningDirs: ["Profile 27"],
  });
  assert.deepEqual(res.closed, ["Profile 26"]);
  assert.deepEqual(res.alreadyClosed, ["Profile 28"]);
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].dir, "Profile 27");
  assert.match(res.skipped[0].reason, /agent running/);
  assert.deepEqual(state.closeCalls, [[1]]);
  assert.match(res.summary, /closed 1, already closed 1, failed 0, skipped 1/);
});

test("batchClose: unidentified profile fails named, identified ones still close", async () => {
  const windows = [
    win(1, { appId: "Chrome.UserData.Profile 26" }),
    win(2), // Profile 27's window carries no identifying signal
  ];
  const { state, deps } = closeHarness({
    mainDirs: ["Profile 26", "Profile 27"],
    windowsPass1: windows,
    windowsPass2: windows, // button pass also finds nothing for 27
  });
  const res = await runBatchClose(deps, PROFILES.slice(0, 2));
  assert.deepEqual(res.closed, ["Profile 26"]);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].dir, "Profile 27");
  assert.match(res.failed[0].reason, /could not confidently identify/);
  assert.deepEqual(state.closeCalls, [[1]], "unidentified window never messaged");
  assert.equal(res.ok, false);
});

test("batchClose: stop before WM_CLOSE leaves identified profiles not attempted, nothing closes", async () => {
  const windows = [
    win(1, { appId: "Chrome.UserData.Profile 26" }),
    win(2, { appId: "Chrome.UserData.Profile 27" }),
  ];
  const { state, deps } = closeHarness({
    mainDirs: ["Profile 26", "Profile 27"], windowsPass1: windows,
  });
  let stop = false;
  const origList = deps.listChromeWindows;
  deps.listChromeWindows = async (opts) => {
    const r = await origList(opts);
    stop = true; // user hits Stop during enumeration/identification
    return r;
  };
  deps.shouldStop = () => stop;
  const res = await runBatchClose(deps, PROFILES.slice(0, 2));
  assert.equal(state.closeCalls.length, 0, "no WM_CLOSE sent after stop");
  assert.deepEqual(res.closed, []);
  assert.deepEqual(res.notAttempted.sort(), ["Profile 26", "Profile 27"]);
  assert.match(res.summary, /not attempted 2 \(stopped\)/);
});

test("batchClose: automation instance closes via CDP, main window in same batch", async () => {
  const automationProc = {
    pid: 200,
    commandLine: chrome(`--user-data-dir="${BASE}\\launchers\\Profile 29" --remote-debugging-port=9222`),
  };
  let processes = [mainProc, automationProc];
  const windows = [win(1, { appId: "Chrome.UserData.Profile 26" })];
  const { state, deps } = closeHarness({
    mainDirs: ["Profile 26"], windowsPass1: windows, processes,
  });
  deps.getProcesses = async () => processes;
  deps.cdpClose = async (dir) => {
    state.cdpClosed.push(dir);
    processes = processes.filter((p) => p.pid !== 200);
  };
  const res = await runBatchClose(deps, [PROFILES[0], PROFILES[3]]);
  assert.equal(state.cdpClosed.length, 1);
  assert.match(state.cdpClosed[0], /launchers[\\/]Profile 29/);
  assert.deepEqual(res.closed.sort(), ["Profile 26", "Profile 29"]);
  assert.equal(state.terminated.length, 0, "no force terminate needed");
});

test("batchClose: zero-window enumeration is a loud named failure for every main target", async () => {
  const { state, deps } = closeHarness({ windowsPass1: [] });
  const res = await runBatchClose(deps, PROFILES.slice(0, 2));
  assert.equal(res.closed.length, 0);
  assert.equal(res.failed.length, 2);
  assert.match(res.failed[0].reason, /ZERO Chrome windows/);
  assert.equal(state.closeCalls.length, 0);
  assert.match(state.diag, /batch-close/);
});

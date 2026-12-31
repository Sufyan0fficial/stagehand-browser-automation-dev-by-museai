// Regression tests for the 2026-12-31 Close freeze: clicking Close
// froze the app ("Chrome Profiles (Not Responding)"), two rows stuck
// on "Closing…", profile never closed. Root cause was synchronous
// execFileSync PowerShell/UIA enumeration on the Electron main
// process. These tests pin: async+timeout child processes, stage
// logging, hard overall deadline, title-only fallback, one close at
// a time.
import { test } from "node:test";
import assert from "node:assert";
import { EventEmitter } from "node:events";
import { closeProfile, createCloseCoordinator } from "../src/closeProfile.js";
import { runCommand, chromeWindowsAsync } from "../src/profiles.js";

const REAL = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data";
const BASE = "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager";
const chrome = (args) =>
  `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${args}`;
const PROFILES = [
  { dir: "Profile 26", name: "USA11", email: "usa11@example.com" },
  { dir: "Profile 27", name: "USA12", email: "usa12@example.com" },
];
const mainProc = { pid: 100, commandLine: chrome(`--user-data-dir="${REAL}" --profile-directory="Profile 26"`) };
const win = (hwnd, title, buttons = []) => ({
  hwnd, pid: 100, title, className: "Chrome_WidgetWin_1", buttons,
});

function harness({ windows = [], listImpl = null } = {}) {
  const state = {
    processes: [mainProc],
    mainDirs: ["Profile 26", "Profile 27"],
    logs: [], closedHwnds: [], listCalls: [], terminated: [],
  };
  const deps = {
    getProcesses: async () => state.processes,
    detectMainOpenDirs: async () => state.mainDirs,
    cdpClose: async () => {},
    terminatePid: async (pid, opts) => { state.terminated.push({ pid, ...opts }); return true; },
    listChromeWindows: async (opts) => {
      state.listCalls.push(opts);
      return listImpl ? listImpl(opts, state) : windows;
    },
    closeChromeWindows: async (hwnds) => {
      state.closedHwnds.push(...hwnds);
      state.mainDirs = ["Profile 27"];
      return hwnds;
    },
    sleep: async () => {},
    log: (l) => state.logs.push(l),
  };
  return { state, deps };
}

const closeUSA11 = (deps, extra = {}) =>
  closeProfile({
    profileDir: "Profile 26", profileName: "USA11", profile: PROFILES[0], allProfiles: PROFILES,
    realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1, ...extra,
  });

test("runCommand: hanging child is killed at timeout, promise resolves", async () => {
  let killed = false;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { killed = true; };
    return child; // never emits close: a hung PowerShell/UIA call
  };
  const res = await runCommand("powershell.exe", ["-Command", "hang"], {
    timeoutMs: 30, spawnImpl,
  });
  assert.equal(res.timedOut, true);
  assert.equal(killed, true);
  assert.match(res.error.message, /timed out after 30ms and was killed/);
});

test("runCommand: normal child resolves with stdout and code", async () => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from("hello"));
      child.emit("close", 0);
    });
    return child;
  };
  const res = await runCommand("whatever", [], { timeoutMs: 1000, spawnImpl });
  assert.equal(res.timedOut, false);
  assert.equal(res.code, 0);
  assert.equal(res.stdout, "hello");
});

test("close: hanging window enumeration aborts at deadline, FAILED with stage", async () => {
  const { state, deps } = harness({
    listImpl: () => new Promise(() => {}), // never resolves
  });
  const res = await closeUSA11(deps, { overallDeadlineMs: 60 });
  assert.equal(res.ok, false);
  assert.equal(res.code, "close-timeout");
  assert.equal(res.stage, "enumerating Chrome windows");
  assert.deepEqual(state.closedHwnds, []);
  assert.deepEqual(state.terminated, []);
  assert.ok(state.logs.some((l) => l.includes("Enumerating Chrome windows")));
  assert.ok(state.logs.some((l) => l.includes("Close FAILED (timeout)")));
});

test("close: enumeration timeout result fails honestly, closes nothing", async () => {
  const { state, deps } = harness({
    listImpl: () => ({ windows: [], timedOut: true, degraded: "window enumeration timed out after 8000ms and was killed" }),
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "enumeration-timeout");
  assert.deepEqual(state.closedHwnds, []);
  assert.ok(state.logs.some((l) => l.includes("app stayed responsive")));
});

test("close: title match skips the UIA button scan entirely", async () => {
  const { state, deps } = harness({
    windows: [
      win(11, "Inbox - USA11 - Google Chrome"),
      win(12, "Facebook - USA12 - Google Chrome"),
    ],
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, true);
  assert.deepEqual(state.listCalls, [{ buttons: false }]);
  assert.deepEqual(state.closedHwnds, [11]);
});

test("close: button scan timeout falls back to title-only, honest not-found", async () => {
  const { state, deps } = harness({
    listImpl: ({ buttons }) =>
      buttons
        ? { windows: [], timedOut: true, degraded: "killed" }
        : [win(11, "Inbox - Google Chrome"), win(12, "Facebook - Google Chrome")],
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "window-not-found");
  assert.deepEqual(state.closedHwnds, []);
  assert.ok(state.logs.some((l) => l.includes("falling back to title/appId-only")));
});

test("close: degraded (partial) button scan still identifies and closes", async () => {
  const { state, deps } = harness({
    listImpl: ({ buttons }) =>
      buttons
        ? {
            windows: [win(11, "Inbox - Google Chrome", ["USA11"]), win(12, "Facebook - Google Chrome", ["USA12"])],
            timedOut: false,
            degraded: "toolbar-button scan hit its time/element budget; results may be partial",
          }
        : [win(11, "Inbox - Google Chrome"), win(12, "Facebook - Google Chrome")],
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, true);
  assert.deepEqual(state.closedHwnds, [11]);
  assert.ok(state.logs.some((l) => l.includes("⚠ toolbar-button scan")));
  assert.deepEqual(state.terminated, []); // shared process never signalled
});

test("close: stage logs arrive in order during a shared-Chrome close", async () => {
  const { state, deps } = harness({
    windows: [win(11, "Inbox - USA11 - Google Chrome"), win(12, "Facebook - USA12 - Google Chrome")],
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, true);
  const order = [
    "Close requested: USA11 (Profile 26)",
    "Checking what's open",
    "Enumerating Chrome windows (titles first)",
    "2 Chrome window(s) found. Identifying USA11's window",
    "Chrome window inventory",
    "Identified 1 window(s) for USA11",
    "Sending WM_CLOSE to hwnd=11 only",
    "Verifying USA11 (Profile 26) closed",
    "verified closed. Other profiles untouched",
  ];
  let last = -1;
  for (const needle of order) {
    const idx = state.logs.findIndex((l) => l.includes(needle));
    assert.ok(idx > last, `log line out of order or missing: ${needle}\n${state.logs.join("\n")}`);
    last = idx;
  }
});

test("close: deadline during verification aborts, names the stage", async () => {
  const { state, deps } = harness({
    windows: [win(11, "Inbox - USA11 - Google Chrome")],
  });
  // WM_CLOSE delivered but profile never detected closed.
  deps.closeChromeWindows = async (hwnds) => { state.closedHwnds.push(...hwnds); return hwnds; };
  deps.sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)));
  const res = await closeUSA11(deps, { verifyTimeoutMs: 60000, overallDeadlineMs: 80 });
  assert.equal(res.ok, false);
  assert.equal(res.code, "close-timeout");
  assert.equal(res.stage, "verifying closed");
  assert.deepEqual(state.closedHwnds, [11]); // close was sent; abort is honest
});

test("coordinator: second close (any profile) ignored until first releases", () => {
  const gate = createCloseCoordinator();
  assert.equal(gate.tryAcquire("Profile 26").ok, true);
  const second = gate.tryAcquire("Profile 28");
  assert.equal(second.ok, false);
  assert.equal(second.activeDir, "Profile 26");
  assert.match(second.reason, /ignoring this Close click for Profile 28/);
  // Same profile again also ignored.
  assert.equal(gate.tryAcquire("Profile 26").ok, false);
  // Release by a non-owner does not free the gate.
  gate.release("Profile 28");
  assert.equal(gate.tryAcquire("Profile 28").ok, false);
  gate.release("Profile 26");
  assert.equal(gate.tryAcquire("Profile 28").ok, true);
});

test("chromeWindowsAsync: non-Windows reports degraded, never hangs", { skip: process.platform === "win32" }, async () => {
  const res = await chromeWindowsAsync({ buttons: true });
  assert.deepEqual(res.windows, []);
  assert.equal(res.degraded, "not-windows");
});

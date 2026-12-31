import { test } from "node:test";
import assert from "node:assert";
import {
  classifyChromeProcesses,
  planClose,
  closeButtonState,
  matchChromeWindows,
} from "../src/closeLogic.js";
import { closeProfile } from "../src/closeProfile.js";

const REAL = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data";
const BASE = "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager";
const chrome = (args) =>
  `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${args}`;

test("classify: exact launcher matching, Profile 2 never matches Profile 20", () => {
  const processes = [
    { pid: 100, commandLine: chrome(`--user-data-dir="${REAL}" --profile-directory="Profile 1"`) },
    { pid: 200, commandLine: chrome(`--user-data-dir="${BASE}\\launchers\\Profile 2" --profile-directory="Profile 2"`) },
    { pid: 300, commandLine: chrome(`--user-data-dir="${BASE}\\launchers\\Profile 20" --profile-directory="Profile 20"`) },
    // renderer child of the automation instance: ignored
    { pid: 201, commandLine: chrome(`--type=renderer --user-data-dir="${BASE}\\launchers\\Profile 2"`) },
    // some other Chrome user-data-dir: not ours, ignored
    { pid: 400, commandLine: chrome(`--user-data-dir="C:\\tmp\\other" --profile-directory="Profile 2"`) },
    // no user-data-dir flag = default = main instance
    { pid: 101, commandLine: chrome(`--profile-directory=Default`) },
    { pid: 500, commandLine: "notepad.exe --user-data-dir=\"x\"" },
  ];
  const { mainBrowserPids, automationPidsByDir } = classifyChromeProcesses(
    processes, { realUserDataDir: REAL, launcherBaseDir: BASE }
  );
  assert.deepEqual(mainBrowserPids.sort(), [100, 101]);
  assert.deepEqual(automationPidsByDir.get("Profile 2"), [200]);
  assert.deepEqual(automationPidsByDir.get("Profile 20"), [300]);
});

test("planClose: only when open; agent-running guard wins", () => {
  assert.equal(planClose({ profileDir: "Profile 2" }).code, "not-open");
  const running = planClose({
    profileDir: "Profile 2", automationOpen: true, agentRunning: true,
  });
  assert.equal(running.action, "refuse");
  assert.equal(running.code, "agent-running");
});

test("planClose: shared main Chrome closes by window, sole profile gracefully", () => {
  const shared = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2", "Profile 5"],
    mainBrowserPids: [100],
  });
  assert.equal(shared.action, "window-close");
  assert.equal(shared.code, "shared-main-chrome");
  assert.deepEqual(shared.others, ["Profile 5"]);

  const sole = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2"],
    mainBrowserPids: [100],
    mainLaunchedForDir: true,
  });
  assert.equal(sole.action, "graceful-main-close");
  assert.equal(sole.pid, 100);

  // Ambiguous PID or not launched for this profile: never signal the
  // process, but the profile's own window can still be closed.
  const ambiguous = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2"],
    mainBrowserPids: [100, 101],
    mainLaunchedForDir: true,
  });
  assert.equal(ambiguous.action, "window-close");

  const notLaunchedFor = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2"],
    mainBrowserPids: [100],
    mainLaunchedForDir: false,
  });
  assert.equal(notLaunchedFor.action, "window-close");

  const automation = planClose({
    profileDir: "Profile 2", automationOpen: true,
    mainOpenDirs: ["Profile 2", "Profile 5"], mainBrowserPids: [100],
  });
  assert.equal(automation.action, "cdp-close");
  assert.equal(automation.alsoMainOpen, true);
});

test("closeButtonState: enabled for every open profile, agent run aside", () => {
  assert.equal(closeButtonState({ isOpen: false }).disabled, true);
  // Open in shared main Chrome: enabled (regression: all buttons were
  // disabled in exactly this, the normal, case).
  assert.equal(closeButtonState({ isOpen: true }).disabled, false);
  assert.equal(closeButtonState({ isOpen: true, agentRunning: true }).disabled, true);
  assert.equal(closeButtonState({ isClosing: true }).text, "Closing…");
});

const PROFILES = [
  { dir: "Profile 2", name: "USA1", email: "usa1@example.com" },
  { dir: "Profile 5", name: "USA5", email: "usa5@example.com" },
];
const win = (hwnd, title, buttons = []) => ({
  hwnd, pid: 100, title, className: "Chrome_WidgetWin_1", buttons,
});

test("matchChromeWindows: exact title/button match, only that profile", () => {
  const windows = [
    win(11, "Inbox - USA1 - Google Chrome", ["Back", "USA1"]),
    win(12, "Facebook - USA5 - Google Chrome", ["Back", "USA5"]),
    win(13, "YouTube - Google Chrome", ["Back"]),
  ];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.equal(m.status, "matched");
  assert.deepEqual(m.hwnds, [11]);
  assert.equal(m.inventory.length, 3);
  assert.match(m.inventory[0], /hwnd=11/);
});

test("matchChromeWindows: multiple windows of one profile all match", () => {
  const windows = [
    win(11, "Inbox - Google Chrome - USA1"),
    win(12, "Docs - USA1 - Google Chrome"),
    win(13, "Facebook - USA5 - Google Chrome"),
  ];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.equal(m.status, "matched");
  assert.deepEqual(m.hwnds, [11, 12]);
});

test("matchChromeWindows: email button match; wrong pid/class excluded", () => {
  const windows = [
    win(11, "Inbox - Google Chrome", ["usa1@example.com"]),
    { hwnd: 12, pid: 999, title: "Inbox - USA1 - Google Chrome", className: "Chrome_WidgetWin_1", buttons: [] },
    { hwnd: 13, pid: 100, title: "Inbox - USA1 - Google Chrome", className: "Other", buttons: [] },
  ];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.deepEqual(m.hwnds, [11]);
});

test("matchChromeWindows: duplicate profile names are ambiguous, no guess", () => {
  const dup = [
    { dir: "Profile 2", name: "USA", email: "a@example.com" },
    { dir: "Profile 5", name: "USA", email: "b@example.com" },
  ];
  const m = matchChromeWindows(
    [win(11, "Inbox - USA - Google Chrome")], dup[0], dup, [100]
  );
  assert.equal(m.status, "ambiguous");
  assert.deepEqual(m.hwnds, []);
});

test("matchChromeWindows: not found reports inventory, closes nothing", () => {
  const m = matchChromeWindows(
    [win(11, "Inbox - Google Chrome", ["Back", "Profile"])],
    PROFILES[0], PROFILES, [100]
  );
  assert.equal(m.status, "not-found");
  assert.deepEqual(m.hwnds, []);
  assert.match(m.inventory[0], /toolbarButtons/);
});

// ---- orchestration with injected OS deps ----

function harness({ processes, mainDirs, windows = [] }) {
  const state = { processes, mainDirs, windows, terminated: [], logs: [], cdpCalls: 0, closedHwnds: [] };
  const deps = {
    getProcesses: () => state.processes,
    detectMainOpenDirs: () => state.mainDirs,
    cdpClose: async () => { state.cdpCalls += 1; },
    terminatePid: (pid, opts) => {
      state.terminated.push({ pid, ...opts });
      state.processes = state.processes.filter((p) => p.pid !== pid);
      return true;
    },
    listChromeWindows: () => state.windows,
    closeChromeWindows: (hwnds) => {
      state.closedHwnds.push(...hwnds);
      return hwnds;
    },
    sleep: async () => {},
    log: (l) => state.logs.push(l),
  };
  return { state, deps };
}

const autoProc = (pid, dir) => ({
  pid,
  commandLine: chrome(`--user-data-dir="${BASE}\\launchers\\${dir}" --profile-directory="${dir}"`),
});
const mainProc = (pid) => ({
  pid,
  commandLine: chrome(`--user-data-dir="${REAL}" --profile-directory="Profile 2"`),
});

test("closeProfile: CDP close verified, other profiles untouched", async () => {
  const { state, deps } = harness({
    processes: [autoProc(200, "Profile 2"), autoProc(300, "Profile 20"), mainProc(100)],
    mainDirs: ["Profile 5"],
  });
  // CDP close makes the automation process exit.
  deps.cdpClose = async () => {
    state.cdpCalls += 1;
    state.processes = state.processes.filter((p) => p.pid !== 200);
  };
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1,
  });
  assert.equal(res.ok, true);
  assert.match(res.method, /CDP Browser\.close/);
  assert.deepEqual(state.terminated, []); // no force needed
  assert.ok(state.processes.some((p) => p.pid === 300)); // Profile 20 alive
  assert.ok(state.processes.some((p) => p.pid === 100)); // main Chrome alive
  assert.ok(state.logs.some((l) => l.includes("verified closed")));
});

test("closeProfile: CDP fails -> terminates only exact launcher PIDs", async () => {
  const { state, deps } = harness({
    processes: [autoProc(200, "Profile 2"), autoProc(300, "Profile 20")],
    mainDirs: [],
  });
  deps.cdpClose = async () => { throw new Error("no port file"); };
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 20, pollMs: 1,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(state.terminated, [{ pid: 200, force: true }]);
  assert.ok(state.processes.some((p) => p.pid === 300));
});

test("closeProfile: still open after all attempts -> honest failure", async () => {
  const { state, deps } = harness({
    processes: [autoProc(200, "Profile 2")],
    mainDirs: [],
  });
  deps.cdpClose = async () => {};
  deps.terminatePid = (pid, opts) => {
    state.terminated.push({ pid, ...opts });
    return true; // process refuses to die
  };
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 20, pollMs: 1,
  });
  assert.equal(res.ok, false);
  assert.match(res.message, /still running/);
  assert.ok(state.logs.some((l) => l.includes("Close FAILED")));
});

test("closeProfile: sole main profile graceful close, never force", async () => {
  const { state, deps } = harness({
    processes: [mainProc(100)],
    mainDirs: ["Profile 2"],
  });
  deps.terminatePid = (pid, opts) => {
    state.terminated.push({ pid, ...opts });
    state.mainDirs = [];
    return true;
  };
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(state.terminated, [{ pid: 100, force: false }]);
});

test("closeProfile: shared main Chrome closes only this profile's window", async () => {
  const { state, deps } = harness({
    processes: [mainProc(100)],
    mainDirs: ["Profile 2", "Profile 5"],
    windows: [
      win(11, "Inbox - USA1 - Google Chrome", ["USA1"]),
      win(12, "Facebook - USA5 - Google Chrome", ["USA5"]),
    ],
  });
  deps.closeChromeWindows = (hwnds) => {
    state.closedHwnds.push(...hwnds);
    state.mainDirs = ["Profile 5"]; // only Profile 2's window closed
    return hwnds;
  };
  const res = await closeProfile({
    profileDir: "Profile 2", profile: PROFILES[0], allProfiles: PROFILES,
    realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(state.closedHwnds, [11]); // USA5's window untouched
  assert.deepEqual(state.terminated, []); // shared process never signalled
  assert.ok(state.processes.some((p) => p.pid === 100));
  assert.ok(state.logs.some((l) => l.includes("window inventory")));
  assert.ok(state.logs.some((l) => l.includes("verified closed")));
});

test("closeProfile: unidentifiable window fails honestly, touches nothing", async () => {
  const { state, deps } = harness({
    processes: [mainProc(100)],
    mainDirs: ["Profile 2", "Profile 5"],
    windows: [win(11, "Inbox - Google Chrome", ["Back", "Profile"])],
  });
  const res = await closeProfile({
    profileDir: "Profile 2", profile: PROFILES[0], allProfiles: PROFILES,
    realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 20, pollMs: 1,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "window-not-found");
  assert.deepEqual(state.closedHwnds, []);
  assert.deepEqual(state.terminated, []);
  assert.ok(state.logs.some((l) => l.includes("hwnd=11")));
});

test("closeProfile: automation + main both open closes both", async () => {
  const { state, deps } = harness({
    processes: [autoProc(200, "Profile 2"), mainProc(100)],
    mainDirs: ["Profile 2", "Profile 5"],
    windows: [
      win(11, "Inbox - USA1 - Google Chrome", ["USA1"]),
      win(12, "Facebook - USA5 - Google Chrome", ["USA5"]),
    ],
  });
  deps.cdpClose = async () => {
    state.processes = state.processes.filter((p) => p.pid !== 200);
  };
  deps.closeChromeWindows = (hwnds) => {
    state.closedHwnds.push(...hwnds);
    state.mainDirs = ["Profile 5"];
    return hwnds;
  };
  const res = await closeProfile({
    profileDir: "Profile 2", profile: PROFILES[0], allProfiles: PROFILES,
    realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1,
  });
  assert.equal(res.ok, true);
  assert.deepEqual(state.closedHwnds, [11]);
  assert.deepEqual(state.terminated, []);
});

test("closeProfile: agent running refuses before any signal", async () => {
  const { state, deps } = harness({
    processes: [autoProc(200, "Profile 2")],
    mainDirs: [],
  });
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    agentRunning: true, deps, verifyTimeoutMs: 20, pollMs: 1,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "agent-running");
  assert.deepEqual(state.terminated, []);
  assert.equal(state.cdpCalls, 0);
});

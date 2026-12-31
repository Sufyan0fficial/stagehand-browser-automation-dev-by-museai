import { test } from "node:test";
import assert from "node:assert";
import {
  classifyChromeProcesses,
  planClose,
  closeButtonState,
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

test("planClose: shared main Chrome refuses, sole profile closes gracefully", () => {
  const shared = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2", "Profile 5"],
    mainBrowserPids: [100],
  });
  assert.equal(shared.action, "refuse");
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

  const ambiguous = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2"],
    mainBrowserPids: [100, 101],
    mainLaunchedForDir: true,
  });
  assert.equal(ambiguous.action, "refuse");
  assert.equal(ambiguous.code, "main-pid-ambiguous");

  // Sole detected, but Chrome was launched for another profile:
  // detection lag could hide other profiles -> refuse.
  const notLaunchedFor = planClose({
    profileDir: "Profile 2",
    mainOpenDirs: ["Profile 2"],
    mainBrowserPids: [100],
    mainLaunchedForDir: false,
  });
  assert.equal(notLaunchedFor.action, "refuse");
  assert.equal(notLaunchedFor.code, "main-not-launched-for-profile");

  const automation = planClose({
    profileDir: "Profile 2", automationOpen: true,
    mainOpenDirs: ["Profile 2", "Profile 5"], mainBrowserPids: [100],
  });
  assert.equal(automation.action, "cdp-close");
  assert.equal(automation.alsoMainOpen, true);
});

test("closeButtonState: enabled only when open and closeable", () => {
  assert.equal(closeButtonState({ isOpen: false, closeable: true }).disabled, true);
  assert.equal(closeButtonState({ isOpen: true, closeable: false }).disabled, true);
  assert.equal(closeButtonState({ isOpen: true, closeable: true }).disabled, false);
  assert.equal(closeButtonState({ isClosing: true }).text, "Closing…");
});

// ---- orchestration with injected OS deps ----

function harness({ processes, mainDirs }) {
  const state = { processes, mainDirs, terminated: [], logs: [], cdpCalls: 0 };
  const deps = {
    getProcesses: () => state.processes,
    detectMainOpenDirs: () => state.mainDirs,
    cdpClose: async () => { state.cdpCalls += 1; },
    terminatePid: (pid, opts) => {
      state.terminated.push({ pid, ...opts });
      state.processes = state.processes.filter((p) => p.pid !== pid);
      return true;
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

test("closeProfile: shared main Chrome refuses and touches nothing", async () => {
  const { state, deps } = harness({
    processes: [mainProc(100)],
    mainDirs: ["Profile 2", "Profile 5"],
  });
  const res = await closeProfile({
    profileDir: "Profile 2", realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 20, pollMs: 1,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, "shared-main-chrome");
  assert.deepEqual(state.terminated, []);
  assert.equal(state.cdpCalls, 0);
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

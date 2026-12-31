// Regression tests for the 2026-12-31 "Close silently does nothing"
// report: app responsive, Close enabled, click -> "Closing…" -> back
// to "Close", still Opened, no window closed, failure only in the
// below-the-fold log. Pins: AppUserModelID identification, button
// name variants, loud zero-window/enumeration-error failures,
// diagnostics file writing, visible banner text.
import { test } from "node:test";
import assert from "node:assert";
import { closeProfile } from "../src/closeProfile.js";
import {
  appIdProfileDir, matchChromeWindows, closeResultBanner,
} from "../src/closeLogic.js";

const REAL = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data";
const BASE = "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager";
const chrome = (args) =>
  `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" ${args}`;
const PROFILES = [
  { dir: "Profile 26", name: "USA11", email: "usa11@example.com" },
  { dir: "Profile 27", name: "USA12", email: "usa12@example.com" },
];
const mainProc = { pid: 100, commandLine: chrome(`--user-data-dir="${REAL}" --profile-directory="Profile 26"`) };
const win = (hwnd, title, extra = {}) => ({
  hwnd, pid: 100, title, className: "Chrome_WidgetWin_1", buttons: [], appId: "", ...extra,
});

function harness({ listImpl, diagnostics = null } = {}) {
  const state = { mainDirs: ["Profile 26", "Profile 27"], logs: [], closedHwnds: [], diag: "" };
  const deps = {
    getProcesses: async () => [mainProc],
    detectMainOpenDirs: async () => state.mainDirs,
    cdpClose: async () => {},
    terminatePid: async () => true,
    listChromeWindows: async (opts) => listImpl(opts, state),
    closeChromeWindows: async (hwnds) => {
      state.closedHwnds.push(...hwnds);
      state.mainDirs = ["Profile 27"];
      return hwnds;
    },
    sleep: async () => {},
    log: (l) => state.logs.push(l),
  };
  if (diagnostics) {
    deps.diagnostics = {
      path: diagnostics,
      append: (text) => { state.diag += text; },
    };
  }
  return { state, deps };
}
const closeUSA11 = (deps) =>
  closeProfile({
    profileDir: "Profile 26", profileName: "USA11", profile: PROFILES[0],
    allProfiles: PROFILES, realUserDataDir: REAL, launcherBaseDir: BASE,
    deps, verifyTimeoutMs: 100, pollMs: 1,
  });

test("appIdProfileDir parses Chrome per-profile app ids, rejects hashes", () => {
  assert.equal(appIdProfileDir("Chrome.UserData.Profile 12"), "Profile 12");
  assert.equal(appIdProfileDir("Chrome.UserData.Default"), "Default");
  assert.equal(appIdProfileDir("Chrome.UserData.Profile_3"), "Profile 3");
  assert.equal(appIdProfileDir("Chrome.9f4c2855abcdef"), null);
  assert.equal(appIdProfileDir(""), null);
  assert.equal(appIdProfileDir(null), null);
});

test("matchChromeWindows: appId identifies window even with plain title", () => {
  // The likely live case: title has NO profile segment.
  const windows = [
    win(1, "New Tab - Google Chrome", { appId: "Chrome.UserData.Profile 27" }),
    win(2, "New Tab - Google Chrome", { appId: "Chrome.UserData.Profile 26" }),
  ];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.equal(m.status, "matched");
  assert.deepEqual(m.hwnds, [2]);
  assert.match(m.inventory.join("\n"), /appId="Chrome\.UserData\.Profile 26"/);
});

test("matchChromeWindows: name match contradicted by appId is ambiguous, closes nothing", () => {
  const windows = [
    win(1, "Inbox - USA11 - Google Chrome", { appId: "Chrome.UserData.Profile 27" }),
  ];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.equal(m.status, "ambiguous");
  assert.deepEqual(m.hwnds, []);
});

test("matchChromeWindows: avatar button name variants match exactly", () => {
  for (const btn of ["USA11", "Profile: USA11", "Profile USA11", "USA11 profile",
                     "USA11\nusa11@example.com", "Someone (usa11@example.com)"]) {
    const m = matchChromeWindows(
      [win(1, "New Tab - Google Chrome", { buttons: [btn] })],
      PROFILES[0], PROFILES, [100]
    );
    assert.equal(m.status, "matched", `button ${JSON.stringify(btn)} should match`);
  }
  // Substring is not a match: USA1 must not claim USA11's window.
  const no = matchChromeWindows(
    [win(1, "New Tab - Google Chrome", { buttons: ["USA1"] })],
    PROFILES[0], PROFILES, [100]
  );
  assert.equal(no.status, "not-found");
  assert.match(no.reason, /toolbar button names=\["USA1"\]/);
});

test("matchChromeWindows: excluded windows appear in inventory with reason", () => {
  const windows = [win(1, "New Tab - Google Chrome", { pid: 999 })];
  const m = matchChromeWindows(windows, PROFILES[0], PROFILES, [100]);
  assert.equal(m.status, "not-found");
  assert.match(m.inventory.join("\n"), /EXCLUDED\(pid 999 not in main Chrome PID\(s\) 100\)/);
});

test("closeProfile: appId-only identification closes the right window", async () => {
  const windows = [
    win(1, "New Tab - Google Chrome", { appId: "Chrome.UserData.Profile 27" }),
    win(2, "New Tab - Google Chrome", { appId: "Chrome.UserData.Profile 26" }),
  ];
  const { state, deps } = harness({ listImpl: () => windows });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, true);
  assert.deepEqual(state.closedHwnds, [2]);
});

test("closeProfile: zero windows is a loud distinct failure", async () => {
  const { state, deps } = harness({ listImpl: () => [] });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "no-windows-found");
  assert.match(res.message, /ZERO Chrome windows/);
  assert.match(state.logs.join("\n"), /Close FAILED \(no-windows-found\)/);
  assert.deepEqual(state.closedHwnds, []);
});

test("closeProfile: enumeration error is a loud distinct failure", async () => {
  const { deps } = harness({
    listImpl: () => ({ windows: [], timedOut: false, error: "Add-Type failed", degraded: "x" }),
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, false);
  assert.equal(res.code, "enumeration-error");
  assert.match(res.message, /Add-Type failed/);
});

test("closeProfile: diagnostics appended with raw enumeration and result", async () => {
  const windows = [win(1, "New Tab - Google Chrome")];
  const { state, deps } = harness({
    listImpl: () => windows,
    diagnostics: "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager\\close-diagnostics.log",
  });
  const res = await closeUSA11(deps);
  assert.equal(res.ok, false);
  assert.equal(res.diagnosticsPath, "C:\\Users\\me\\AppData\\Roaming\\pia-profile-manager\\close-diagnostics.log");
  assert.match(state.diag, /close USA11 \(Profile 26\) => ok=false/);
  assert.match(state.diag, /Pass 1 \(titles\+appId\) raw:/);
  assert.match(state.diag, /Pass 2 \(toolbar buttons\) raw:/);
  assert.match(state.diag, /Chrome window inventory/);
});

test("closeResultBanner: failure is visible with reason + diagnostics path", () => {
  const b = closeResultBanner(
    { ok: false, message: "could not identify window", diagnosticsPath: "C:\\x\\close-diagnostics.log" },
    "USA12"
  );
  assert.equal(b.kind, "error");
  assert.match(b.text, /✗ USA12: could not identify window/);
  assert.match(b.text, /close-diagnostics\.log/);
  const ok = closeResultBanner({ ok: true }, "USA12");
  assert.equal(ok.kind, "ok");
  assert.match(ok.text, /✓ USA12 closed and verified/);
});

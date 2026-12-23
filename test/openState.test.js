import { test } from "node:test";
import assert from "node:assert";
import {
  parseLastActiveProfiles,
  parseProfileDirsFromCommandLines,
  reconcileOpened,
  openButtonState,
  SESSION_GRACE_MS,
} from "../src/openState.js";

test("parseLastActiveProfiles reads Local State, tolerates junk", () => {
  const text = JSON.stringify({
    profile: { last_active_profiles: ["Default", "Profile 3"] },
  });
  assert.deepEqual(parseLastActiveProfiles(text), ["Default", "Profile 3"]);
  assert.deepEqual(parseLastActiveProfiles("not json"), []);
  assert.deepEqual(parseLastActiveProfiles("{}"), []);
});

test("parseProfileDirsFromCommandLines picks browser processes only", () => {
  const udd = "C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data";
  const lines = [
    `"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="${udd}" --profile-directory="Profile 2"`,
    // renderer child: ignored even though it names a profile
    `chrome.exe --type=renderer --user-data-dir="${udd}" --profile-directory="Profile 9"`,
    // different user-data-dir (isolated launcher): ignored
    `chrome.exe --user-data-dir="C:\\tmp\\launchers\\Profile 4" --profile-directory="Profile 4"`,
    // no user-data-dir flag = Chrome default = ours
    `chrome.exe --profile-directory=Default`,
    "notepad.exe --profile-directory=Profile 1",
  ];
  assert.deepEqual(
    parseProfileDirsFromCommandLines(lines, udd).sort(),
    ["Default", "Profile 2"]
  );
});

test("reconcileOpened trusts detection only while Chrome runs", () => {
  const now = 1_000_000;
  // Chrome running + detected -> open (covers startup detection).
  assert.deepEqual(
    [...reconcileOpened({ detected: ["Profile 1"], chromeRunning: true, now })],
    ["Profile 1"]
  );
  // Chrome not running -> stale Local State ignored, nothing open.
  assert.equal(
    reconcileOpened({ detected: ["Profile 1"], chromeRunning: false, now }).size,
    0
  );
});

test("reconcileOpened: session click opens, closing re-enables after grace", () => {
  const t0 = 1_000_000;
  const sessionOpened = new Map([["Profile 5", t0]]);
  // Immediately after click, before detection catches up: open.
  assert.ok(
    reconcileOpened({ detected: [], chromeRunning: false, sessionOpened, now: t0 + 1000 })
      .has("Profile 5")
  );
  // After grace, detection says still open: stays open.
  assert.ok(
    reconcileOpened({
      detected: ["Profile 5"], chromeRunning: true, sessionOpened,
      now: t0 + SESSION_GRACE_MS + 1000,
    }).has("Profile 5")
  );
  // After grace, profile window closed (not detected): button re-enables.
  assert.ok(
    !reconcileOpened({
      detected: [], chromeRunning: true, sessionOpened,
      now: t0 + SESSION_GRACE_MS + 1000,
    }).has("Profile 5")
  );
});

test("openButtonState: opened profile button disabled with text Opened", () => {
  assert.deepEqual(openButtonState({ isOpen: true }), { text: "Opened", disabled: true });
  assert.deepEqual(openButtonState({ isOpen: false }), { text: "Open", disabled: false });
  assert.deepEqual(openButtonState({ isOpening: true }), { text: "Opening…", disabled: true });
});

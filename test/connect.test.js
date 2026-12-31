import { test } from "node:test";
import assert from "node:assert";
import {
  runConnectFlow,
  disableGeolocationInPreferences,
  geolocationDisabled,
  isValidPiaLocation,
  museStateFromText,
  MUSE_EXTENSION_ID,
  MUSE_STORE_URL,
} from "../src/connectLogic.js";
import { PIA_LOCATION_GROUPS, PIA_LOCATIONS, piaStateFromText } from "../src/pia.js";
import { extensionPagePath } from "../src/extensions.js";

const okStage = (name, order) => async () => {
  order.push(name);
  return { verified: true, detail: `${name} verified` };
};

test("connect flow runs location -> VPN -> Muse in exact order, SUCCESS only when all verified", async () => {
  const order = [];
  const res = await runConnectFlow({
    deps: {
      disableLocation: okStage("location", order),
      connectVpn: okStage("vpn", order),
      addMuse: okStage("muse", order),
    },
    control: {},
  });
  assert.deepEqual(order, ["location", "vpn", "muse"]);
  assert.equal(res.status, "SUCCESS");
  assert.equal(res.ok, true);
});

test("VPN failure stops before Muse (Muse never added on unverified VPN)", async () => {
  const order = [];
  const res = await runConnectFlow({
    deps: {
      disableLocation: okStage("location", order),
      connectVpn: async () => { order.push("vpn"); throw new Error("no VPN IP"); },
      addMuse: okStage("muse", order),
    },
    control: {},
  });
  assert.deepEqual(order, ["location", "vpn"]);
  assert.equal(res.status, "PARTIAL");
  assert.equal(res.failedStage, "vpn");
});

test("location failure stops before VPN and Muse", async () => {
  const order = [];
  const res = await runConnectFlow({
    deps: {
      disableLocation: async () => { order.push("location"); return { verified: false, detail: "still ask" }; },
      connectVpn: okStage("vpn", order),
      addMuse: okStage("muse", order),
    },
    control: {},
  });
  assert.deepEqual(order, ["location"]);
  assert.equal(res.status, "FAILED");
  assert.equal(res.failedStage, "location");
});

test("Muse unverified after verified VPN is PARTIAL, never SUCCESS", async () => {
  const order = [];
  const res = await runConnectFlow({
    deps: {
      disableLocation: okStage("location", order),
      connectVpn: okStage("vpn", order),
      addMuse: async () => { order.push("muse"); return { verified: false, detail: "sign-in not verified" }; },
    },
    control: {},
  });
  assert.deepEqual(order, ["location", "vpn", "muse"]);
  assert.equal(res.status, "PARTIAL");
  assert.equal(res.ok, false);
});

test("stop between stages reports partial with stopped stage", async () => {
  const control = { stopped: false };
  const res = await runConnectFlow({
    deps: {
      disableLocation: async () => { control.stopped = true; return { verified: true, detail: "off" }; },
      connectVpn: async () => { throw new Error("must not run"); },
      addMuse: async () => { throw new Error("must not run"); },
    },
    control,
  });
  assert.equal(res.status, "PARTIAL");
  assert.match(res.summary, /stopped at Step 2\/3/);
});

test("geolocation preference edit blocks default and removes per-site exceptions", () => {
  const before = {
    profile: {
      default_content_setting_values: { geolocation: 1, notifications: 2 },
      content_settings: {
        exceptions: {
          geolocation: { "https://example.com,*": { setting: 1 } },
          notifications: { "https://example.com,*": { setting: 1 } },
        },
      },
    },
    other: true,
  };
  const { prefs, previous, removedExceptions } = disableGeolocationInPreferences(before);
  assert.equal(previous, 1);
  assert.equal(removedExceptions, 1);
  assert.equal(geolocationDisabled(prefs), true);
  assert.equal(prefs.profile.default_content_setting_values.notifications, 2);
  assert.equal(prefs.profile.content_settings.exceptions.geolocation, undefined);
  assert.ok(prefs.profile.content_settings.exceptions.notifications);
  assert.equal(prefs.other, true);
  // Original untouched (pure).
  assert.equal(before.profile.default_content_setting_values.geolocation, 1);
  assert.equal(geolocationDisabled({}), false);
});

test("VPN dropdown data is only the PIA extension location list, grouped", () => {
  assert.ok(PIA_LOCATION_GROUPS.length >= 5);
  for (const g of PIA_LOCATION_GROUPS) {
    assert.ok(g.country && g.locations.length, g.country);
  }
  assert.ok(PIA_LOCATIONS.includes("US Atlanta"));
  assert.ok(PIA_LOCATIONS.includes("UK London"));
  assert.equal(isValidPiaLocation("US Atlanta"), true);
  assert.equal(isValidPiaLocation("Atlanta"), false);
  assert.equal(isValidPiaLocation("Pakistan"), false);
  assert.equal(isValidPiaLocation(""), false);
});

test("Muse state: positive sign-in signals only, blank page is not signed in", () => {
  assert.equal(museStateFromText("Sign in to Muse Continue with Google").signIn, true);
  assert.equal(museStateFromText("Sign in to Muse").signedIn, false);
  assert.equal(museStateFromText("New chat Ask Muse anything Sign out").signedIn, true);
  assert.deepEqual(museStateFromText(""), { signedIn: false, signIn: false, rendered: false });
  assert.equal(MUSE_EXTENSION_ID.length, 32);
  assert.ok(MUSE_STORE_URL.endsWith(MUSE_EXTENSION_ID));
});

test("PIA popup state + extension page path selection", () => {
  assert.equal(piaStateFromText("Current Region US Atlanta VPN IP 185.1.2.3 Connected").connected, true);
  assert.equal(piaStateFromText("VPN IP - Not Connected").connected, false);
  assert.equal(extensionPagePath({ side_panel: { default_path: "sidepanel.html" }, action: { default_popup: "popup.html" } }), "sidepanel.html");
  assert.equal(extensionPagePath({ action: { default_popup: "popup.html" } }), "popup.html");
  assert.equal(extensionPagePath({}), "popup.html");
});

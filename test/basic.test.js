import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import AdmZip from "adm-zip";
import { listChromeProfiles } from "../src/profiles.js";
import { crxToZip } from "../src/pia.js";

test("listChromeProfiles reads Local State and sorts Default first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chrome-ud-"));
  for (const d of ["Default", "Profile 1", "Profile 2", "Guest Profile"]) {
    fs.mkdirSync(path.join(dir, d));
  }
  fs.writeFileSync(
    path.join(dir, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          "Profile 2": { name: "Work", user_name: "work@example.com" },
          Default: { name: "Person 1", user_name: "me@example.com" },
          "Profile 1": { name: "Shop", user_name: "" },
        },
      },
    })
  );

  const profiles = listChromeProfiles(dir);
  assert.deepEqual(profiles.map((p) => p.dir), ["Default", "Profile 1", "Profile 2"]);
  assert.equal(profiles[0].name, "Person 1");
  assert.equal(profiles[2].email, "work@example.com");
});

test("crxToZip strips the CRX3 header", () => {
  const zip = new AdmZip();
  zip.addFile("manifest.json", Buffer.from('{"name":"PIA"}'));
  const zipBuf = zip.toBuffer();

  const header = Buffer.alloc(12 + 10);
  header.write("Cr24", 0, "ascii");
  header.writeUInt32LE(3, 4); // version
  header.writeUInt32LE(10, 8); // header length
  const crx = Buffer.concat([header, zipBuf]);

  const out = new AdmZip(crxToZip(crx));
  assert.equal(out.readAsText("manifest.json"), '{"name":"PIA"}');
});

import { prepareIsolatedUserDataDir } from "../src/profiles.js";

test("prepareIsolatedUserDataDir links the real profile and copies Local State", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pia-launcher-"));
  const userData = path.join(root, "User Data");
  fs.mkdirSync(path.join(userData, "Profile 4"), { recursive: true });
  fs.writeFileSync(path.join(userData, "Local State"), "{}");
  fs.writeFileSync(path.join(userData, "Profile 4", "Preferences"), "{}");

  const launcher = prepareIsolatedUserDataDir(userData, "Profile 4", root);
  assert.ok(fs.existsSync(path.join(launcher, "Local State")));
  // Reading through the link reaches the real profile files.
  assert.ok(fs.existsSync(path.join(launcher, "Profile 4", "Preferences")));
  // Idempotent on second run.
  assert.equal(prepareIsolatedUserDataDir(userData, "Profile 4", root), launcher);
});

import { parseRssItems, regionNameFor } from "../src/research.js";

test("parseRssItems extracts title/source/url/date", () => {
  const xml = `<rss><channel><item>
    <title>Atlanta council approves transit plan - AJC</title>
    <link>https://example.com/story</link>
    <pubDate>Sun, 20 Dec 2026 10:00:00 GMT</pubDate>
    <description>&lt;p&gt;Summary &amp;amp; more&lt;/p&gt;</description>
    <source url="https://ajc.com">AJC</source>
  </item></channel></rss>`;
  const items = parseRssItems(xml);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, "Atlanta council approves transit plan");
  assert.equal(items[0].source, "AJC");
  assert.equal(items[0].url, "https://example.com/story");
});

test("regionNameFor maps extension locations to research regions", () => {
  assert.equal(regionNameFor("US Atlanta"), "Atlanta, Georgia");
  assert.equal(regionNameFor("UK London"), "London, UK");
  assert.equal(regionNameFor("France"), "France");
});

import { isVerifiedAccount, stepPageLoaded } from "../src/facebook.js";

test("account is verified only with real logged-in Facebook signals", () => {
  const loggedIn = {
    onFacebook: true, hasLoggedInChrome: true,
    checkpoint: false, loginForm: false,
    url: "https://www.facebook.com/notifications", bodyLength: 5000,
  };
  assert.equal(isVerifiedAccount(loggedIn), true);
  // Blank/error page: no login form, but also no logged-in chrome.
  assert.equal(isVerifiedAccount({ onFacebook: false, hasLoggedInChrome: false, checkpoint: false, loginForm: false }), false);
  // Logged-out landing on facebook.com without session chrome.
  assert.equal(isVerifiedAccount({ ...loggedIn, hasLoggedInChrome: false }), false);
  assert.equal(isVerifiedAccount({ ...loggedIn, checkpoint: true }), false);
  assert.equal(stepPageLoaded(loggedIn, "/notifications"), true);
  assert.equal(stepPageLoaded({ ...loggedIn, bodyLength: 0 }, "/notifications"), false);
  assert.equal(stepPageLoaded(loggedIn, "/search/"), false);
});

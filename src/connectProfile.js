// Real Connect stages for ONE profile, in the user's order:
//   1. disable Chrome location site setting (Preferences edit while
//      the profile is closed, then launch its isolated Connect Chrome)
//   2. PIA extension: ensure present, login with saved credentials,
//      select the chosen VPN location, connect, VERIFY connected
//      state + region in the popup (a click alone is not success)
//   3. Muse extension: ensure present, open it, verify sign-in or
//      pause for manual login (Muse password is never stored here)
// Scope isolation: only this profile is touched. If it is open in
// normal Chrome, Connect closes ONLY this profile's window first
// (explicitly logged, verified close) because the isolated instance
// shares the real profile folder and Chrome locks it while running.
import fs from "node:fs";
import path from "node:path";
import {
  prepareIsolatedUserDataDir,
} from "./profiles.js";
import {
  PIA_EXTENSION_ID,
  piaStateFromText,
  classifyPiaIssue,
  isNavigationError,
} from "./pia.js";
import {
  MUSE_EXTENSION_ID,
  MUSE_STORE_URL,
  PIA_STORE_URL,
  disableGeolocationInPreferences,
  geolocationDisabled,
  museStateFromText,
  ConnectStoppedError,
} from "./connectLogic.js";
import {
  ensureExtensionUnpacked,
  detectExtensionInProfile,
} from "./extensions.js";
import { launchConnectChrome, loadUnpacked, openPage } from "./cdp.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");

/**
 * Build stage deps for runConnectFlow.
 * opts: profile {dir,name}, realUserDataDir, launcherBaseDir,
 * chromeExe, credentials {username,password}, vpnLocation,
 * control {stopped,resume}, log, onPause(reason), onProgress(text),
 * isProfileOpen() -> {mainOpen, launcherOpen},
 * closeProfileOnly() -> {ok,message} verified close of ONLY this profile.
 */
export function createConnectStages(opts) {
  const {
    profile, realUserDataDir, launcherBaseDir, chromeExe,
    credentials, vpnLocation, control, log, onPause, onProgress,
    isProfileOpen, closeProfileOnly,
  } = opts;
  const ctx = { cdpHttp: null, launcherDir: null };

  const checkStop = (stage) => {
    if (control.stopped) throw new ConnectStoppedError(stage);
  };

  // Pause for a manual step (store install click, Muse login,
  // CAPTCHA/2FA). Polls `detectDone` so finishing the step in Chrome
  // resumes automatically; Resume button also ends the pause and the
  // caller re-checks honestly. Stop always works.
  async function pauseForManual(reason, detectDone, stage) {
    log(`⏸ Paused: ${reason}`);
    onProgress(`Paused: ${reason}`);
    if (onPause) onPause(reason);
    control.resume = false;
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      checkStop(stage);
      if (detectDone && (await detectDone().catch(() => false))) {
        log("▶ Manual step detected done — resuming.");
        return true;
      }
      if (control.resume) {
        control.resume = false;
        log("▶ Resume clicked — re-checking.");
        return false;
      }
      await sleep(2000);
    }
    throw new Error(`Timed out waiting for manual step: ${reason}`);
  }

  async function disableLocation() {
    const open = await isProfileOpen();
    if (open.mainOpen || open.launcherOpen) {
      log(
        `Profile ${profile.name} (${profile.dir}) is open${open.mainOpen ? " in normal Chrome" : " in its Connect window"}. ` +
        "Connect needs exclusive access to this profile's files, so it will close ONLY this profile's window first " +
        "(other profiles stay open), then reopen it in the Connect window."
      );
      onProgress(`Closing only ${profile.name}'s window before Connect…`);
      const closed = await closeProfileOnly();
      if (!closed.ok) {
        throw new Error(`Could not close only this profile's window first: ${closed.message || "close failed"}. Nothing else was touched.`);
      }
      log(`✓ Only ${profile.name}'s window closed and verified. Other profiles untouched.`);
      await sleep(1500);
    }
    checkStop("location setting");
    const prefsPath = path.join(realUserDataDir, profile.dir, "Preferences");
    let prefs = {};
    try { prefs = JSON.parse(fs.readFileSync(prefsPath, "utf8")); } catch {}
    const { prefs: next, previous, removedExceptions } =
      disableGeolocationInPreferences(prefs);
    fs.writeFileSync(prefsPath, JSON.stringify(next));
    log(
      `Location site setting set to Block for ${profile.name} ` +
      `(was: ${previous === null ? "ask/default" : previous}, per-site exceptions removed: ${removedExceptions}).`
    );
    ctx.launcherDir = prepareIsolatedUserDataDir(
      realUserDataDir, profile.dir, launcherBaseDir
    );
    const launched = await launchConnectChrome({
      chromeExe,
      launcherDir: ctx.launcherDir,
      profileDir: profile.dir,
      log,
      shouldStop: () => control.stopped,
    });
    ctx.cdpHttp = launched.cdpHttp;
    // Verify the setting survived launch (Chrome rewrites Preferences).
    let after = {};
    try { after = JSON.parse(fs.readFileSync(prefsPath, "utf8")); } catch {}
    if (!geolocationDisabled(after)) {
      throw new Error("Location setting did not stay Block after Chrome launch — check chrome://settings/content/location in that window.");
    }
    return {
      verified: true,
      detail: `location Block verified in Preferences after launch; Connect window open for ${profile.name} only`,
    };
  }

  async function ensureExtension({ id, slug, label, nameRe, storeUrl, stage }) {
    const found = detectExtensionInProfile(realUserDataDir, profile.dir, { id, nameRe });
    if (found?.enabled) {
      log(`${label} extension already present in this profile (ID: ${found.id}).`);
      return { id: found.id, pagePath: found.popupPath, via: "already-installed" };
    }
    if (found && !found.enabled) {
      log(`${label} extension is present but disabled in this profile — loading it for this Connect session.`);
    }
    try {
      const ext = await ensureExtensionUnpacked(launcherBaseDir, { id, slug, label }, log);
      const loadedId = await loadUnpacked(ctx.cdpHttp, ext.dir);
      const extId = loadedId || ext.extensionId || id;
      log(`${label} extension added via loadUnpacked (ID: ${extId}, v${ext.version}).`);
      await sleep(1500);
      return { id: extId, pagePath: ext.pagePath, via: "loadUnpacked" };
    } catch (e) {
      log(`⚠ Could not add ${label} automatically (${e.message}). Opening its official Chrome Web Store page — click "Add to Chrome" and confirm; Connect will detect it and continue.`);
      await openPage(ctx.cdpHttp, storeUrl);
      await pauseForManual(
        `Add the ${label} extension from the Chrome Web Store page open in ${profile.name}'s window (Add to Chrome → Add extension), then wait or click Resume.`,
        async () => !!detectExtensionInProfile(realUserDataDir, profile.dir, { id, nameRe })?.enabled,
        stage
      );
      const after = detectExtensionInProfile(realUserDataDir, profile.dir, { id, nameRe });
      if (!after?.enabled) {
        throw new Error(`${label} extension still not detected enabled in this profile after the manual install pause.`);
      }
      log(`${label} extension detected installed (ID: ${after.id}).`);
      return { id: after.id, pagePath: after.popupPath, via: "web-store-manual" };
    }
  }

  async function dumpUi(page, label) {
    const probe = await page.probe();
    log(`${label} UI text: "${(probe?.text || "").replace(/\s+/g, " ").slice(0, 400)}"`);
    const buttons = await page.evaluate(`() =>
      [...document.querySelectorAll("button, [role='button'], [role='switch'], a, div, span")]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0 &&
            (e.tagName === "BUTTON" || e.tagName === "A" || e.getAttribute("role") ||
             getComputedStyle(e).cursor === "pointer");
        })
        .map((e) => [
          e.tagName.toLowerCase(),
          (e.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 30),
          e.getAttribute("aria-label") || "",
          e.getAttribute("title") || "",
          (typeof e.className === "string" ? e.className : "").slice(0, 40),
          e.querySelector("svg") ? "svg" : "",
        ].join("|"))
        .slice(0, 30)`).catch(() => []);
    log(`${label} controls: ${JSON.stringify(buttons)}`);
  }

  async function piaLogin(page) {
    // Dismiss first-install onboarding (GET STARTED -> SKIP).
    for (let i = 0; i < 6; i++) {
      const clicked = await page.evaluate(`() => {
        const els = [...document.querySelectorAll("button, a, [role='button']")]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const target =
          els.find((e) => /^get started$/i.test((e.textContent || "").trim())) ||
          els.find((e) => /^skip$/i.test((e.textContent || "").trim()));
        if (!target) return null;
        const label = target.textContent.trim();
        target.click();
        return label;
      }`).catch(() => null);
      if (!clicked) break;
      log(`Dismissed PIA onboarding step ("${clicked}").`);
      await sleep(1200);
    }
    let hasPassword = false;
    for (let i = 0; i < 16 && !hasPassword; i++) {
      checkStop("PIA login");
      hasPassword = await page.evaluate(
        `() => !!document.querySelector('input[type="password"]')`
      ).catch(() => false);
      if (!hasPassword) await sleep(500);
    }
    if (!hasPassword) {
      log("Already logged in to PIA.");
      return;
    }
    if (!credentials?.username || !credentials?.password) {
      throw new Error("PIA username/password are not saved. Save them in the Connect panel first.");
    }
    log("Logging in to PIA with saved credentials…");
    const filled = await page.evaluate(`({ username, password }) => {
      const setValue = (el, value) => {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
        setter ? setter.call(el, value) : (el.value = value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      };
      const inputs = [...document.querySelectorAll("input")].filter((i) => {
        const r = i.getBoundingClientRect(); return r.width > 0 && r.height > 0;
      });
      const pw = inputs.find((i) => i.type === "password");
      const user = inputs.find((i) => ["text", "email", ""].includes(i.type) && i !== pw) ||
        inputs.find((i) => i !== pw);
      if (!pw || !user) return false;
      user.focus(); setValue(user, username);
      pw.focus(); setValue(pw, password);
      return true;
    }`, credentials).catch(() => false);
    if (!filled) {
      await dumpUi(page, "PIA login");
      throw new Error("PIA login fields not found — see control inventory in log.");
    }
    await page.evaluate(`() => {
      const btn = [...document.querySelectorAll("button, a, [role='button']")]
        .find((e) => /^(log ?in|sign ?in)$/i.test((e.textContent || "").trim()));
      if (btn) { btn.click(); return true; }
      document.querySelector('button[type="submit"], input[type="submit"]')?.click();
      return true;
    }`).catch(() => {});
    const deadline = Date.now() + 45000;
    while (Date.now() < deadline) {
      checkStop("PIA login");
      const probe = await page.probe();
      if (probe && !probe.hasPassword) {
        log("PIA login successful.");
        await sleep(1500);
        return;
      }
      if (/captcha|two[- ]factor|verification code|authenticator/i.test(probe?.text || "")) {
        await pauseForManual(
          "PIA is asking for CAPTCHA/2FA in the extension window — complete it there, then wait or click Resume.",
          async () => !(await page.probe())?.hasPassword,
          "PIA login"
        );
        if (!(await page.probe())?.hasPassword) {
          log("PIA login successful after manual step.");
          return;
        }
        break;
      }
      await sleep(1000);
    }
    const probe = await page.probe();
    throw new Error(`PIA login did not complete. Extension says: ${(probe?.text || "").replace(/\s+/g, " ").slice(0, 300)}`);
  }

  async function piaCurrentRegion(page) {
    const text = await page.text();
    return text.match(/current region\s*\n?\s*([^\n]+)/i)?.[1]?.trim() || "";
  }

  async function piaSelectRegion(page) {
    log(`Selecting VPN location: ${vpnLocation}…`);
    const pickerOpen = () => page.evaluate(`() => {
      const text = document.body.innerText || "";
      const hasSearch = [...document.querySelectorAll("input")]
        .some((i) => i.type !== "password" && i.getBoundingClientRect().width > 0);
      return hasSearch || text.length > 200;
    }`).catch(() => false);
    for (let depth = 0; depth < 5 && !(await pickerOpen()); depth++) {
      checkStop("PIA region select");
      const clicked = await page.evaluate(`(d) => {
        const els = [...document.querySelectorAll("button, a, [role='button'], div, span, li")];
        const label = els
          .filter((e) => /current region/i.test(e.textContent || ""))
          .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
        let el = label;
        for (let i = 0; el && i < d; i++) el = el.parentElement;
        if (!el) return false;
        el.click();
        return true;
      }`, depth).catch(() => false);
      if (!clicked) break;
      await sleep(1200);
    }
    if (!(await pickerOpen())) {
      const current = await piaCurrentRegion(page);
      if (norm(current) === norm(vpnLocation)) {
        log(`VPN location already set to ${current}.`);
        return current;
      }
      await dumpUi(page, "PIA region picker (not open)");
      throw new Error(`PIA region picker did not open (current region: ${current || "?"}), so "${vpnLocation}" was not selected.`);
    }
    const setSearch = (value) => page.evaluate(`(loc) => {
      const search = [...document.querySelectorAll("input")]
        .find((i) => i.type !== "password" && i.getBoundingClientRect().width > 0);
      if (!search) return false;
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), "value")?.set;
      setter ? setter.call(search, loc) : (search.value = loc);
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    }`, value).catch(() => false);
    const clickRegion = () => page.evaluate(`(loc) => {
      const normFn = (s) => (s || "").trim().toLowerCase().replace(/\\s+/g, " ");
      const want = normFn(loc);
      const els = [...document.querySelectorAll("button, a, li, [role='option'], [role='button'], div, span")]
        .filter((e) => e.getBoundingClientRect().width > 0 && normFn(e.textContent).includes(want))
        .sort((a, b) => normFn(a.textContent).length - normFn(b.textContent).length);
      if (!els.length) return false;
      els[0].click();
      return true;
    }`, vpnLocation).catch(() => false);

    await setSearch(vpnLocation);
    await sleep(1200);
    let clicked = await clickRegion();
    if (!clicked) {
      log(`"${vpnLocation}" not visible after search — clearing search and scrolling the list…`);
      await setSearch("");
      await sleep(1000);
      for (let i = 0; i < 12 && !clicked; i++) {
        checkStop("PIA region select");
        clicked = await clickRegion();
        if (clicked) break;
        await page.evaluate(`() => {
          const scrollers = [...document.querySelectorAll("div, ul")]
            .filter((e) => e.scrollHeight > e.clientHeight + 50);
          const target = scrollers.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
          if (target) target.scrollTop += target.clientHeight * 0.8;
          else window.scrollBy(0, 400);
        }`).catch(() => {});
        await sleep(600);
      }
    }
    if (!clicked) {
      await dumpUi(page, "PIA region picker");
      throw new Error(`Could not find "${vpnLocation}" in the PIA region list — see control inventory in log.`);
    }
    await sleep(1500);
    const current = await piaCurrentRegion(page);
    log(`VPN location selected: ${current || vpnLocation}.`);
    return current;
  }

  async function connectVpn() {
    const ext = await ensureExtension({
      id: PIA_EXTENSION_ID, slug: "pia", label: "PIA",
      nameRe: /private internet access|\bpia\b/i,
      storeUrl: PIA_STORE_URL, stage: "PIA extension add",
    });
    const popupUrl = `chrome-extension://${ext.id}/${ext.pagePath || "popup.html"}`;
    log(`Opening PIA extension: ${popupUrl}`);
    const page = await openPage(ctx.cdpHttp, popupUrl, { reuseOrigin: false });
    await sleep(2500);
    const probe = await page.probe();
    log(`PIA page: title="${probe?.title ?? "?"}" inputs=${probe?.inputs ?? "?"} text="${(probe?.text || "").replace(/\s+/g, " ").slice(0, 120)}"`);
    if (!probe || (probe.inputs === 0 && (!probe.text.trim() || isNavigationError(probe.text)))) {
      throw new Error("The PIA extension page did not load (blocked/blank). Check chrome://extensions in that window and send the log.");
    }
    await piaLogin(page);
    await piaSelectRegion(page);

    const stateOf = async () => {
      const p = await page.probe();
      return { ...piaStateFromText(p?.text || "", p?.hasPassword), text: p?.text || "" };
    };
    let state = await stateOf();
    if (state.connected && state.vpnIp) {
      log("PIA already connected.");
    } else {
      log("Connecting PIA VPN…");
      const clicked = await page.evaluate(`() => {
        const els = [...document.querySelectorAll("button, [role='switch'], [role='button'], input[type='checkbox'], a, div, span")]
          .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
        const hint = (e) => e.getAttribute("aria-label") + " " + e.getAttribute("title") + " " + e.className + " " + e.id;
        let target =
          els.find((e) => /power|connect|toggle/i.test(hint(e))) ||
          els.find((e) => /^(connect|turn on|on|off)$/i.test((e.textContent || "").trim())) ||
          els.find((e) => e.getAttribute("role") === "switch");
        if (!target) {
          target = els.filter((e) => {
            const r = e.getBoundingClientRect();
            return e.querySelector("svg") && r.width >= 80 && r.height >= 80 &&
              r.top < 400 && getComputedStyle(e).cursor === "pointer";
          }).sort((a, b) => {
            const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
            return ra.width * ra.height - rb.width * rb.height;
          })[0];
        }
        if (!target) return false;
        target.click();
        return true;
      }`).catch(() => false);
      if (!clicked) {
        await dumpUi(page, "PIA connect");
        throw new Error("PIA connect/power button not found — see control inventory in log.");
      }
    }
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      checkStop("PIA connect verify");
      state = await stateOf();
      if (state.connected && state.vpnIp) break;
      const issue = classifyPiaIssue(state.text);
      if (issue && !state.connecting && !/login required/i.test(issue)) {
        throw new Error(`PIA did not connect: ${issue}. Popup: ${state.text.replace(/\s+/g, " ").slice(0, 300)}`);
      }
      await sleep(1500);
    }
    if (!(state.connected && state.vpnIp)) {
      await dumpUi(page, "PIA connect verify");
      throw new Error(`PIA did not show a connected VPN IP within 90s (state: ${state.text.replace(/\s+/g, " ").slice(0, 200)}). VPN is NOT verified connected.`);
    }
    const region = await piaCurrentRegion(page);
    if (region && norm(region) !== norm(vpnLocation) &&
        !norm(region).includes(norm(vpnLocation)) &&
        !norm(vpnLocation).includes(norm(region))) {
      throw new Error(`PIA connected but region is "${region}", not selected "${vpnLocation}".`);
    }
    return {
      verified: true,
      detail: `PIA connected, region ${region || vpnLocation}, VPN IP ${state.vpnIp} shown in popup`,
    };
  }

  async function addMuse() {
    const ext = await ensureExtension({
      id: MUSE_EXTENSION_ID, slug: "muse", label: "Muse",
      nameRe: /^muse( from meta)?$/i,
      storeUrl: MUSE_STORE_URL, stage: "Muse extension add",
    });
    const pageUrl = `chrome-extension://${ext.id}/${ext.pagePath || "popup.html"}`;
    log(`Opening Muse extension: ${pageUrl}`);
    const page = await openPage(ctx.cdpHttp, pageUrl, { reuseOrigin: false });
    await sleep(3000);
    let probe = await page.probe();
    let state = museStateFromText(probe?.text || "", probe?.url || "");
    log(`Muse page: title="${probe?.title ?? "?"}" signedIn=${state.signedIn} signIn=${state.signIn} text="${(probe?.text || "").replace(/\s+/g, " ").slice(0, 160)}"`);
    if (!state.rendered || isNavigationError(probe?.text || "")) {
      throw new Error("Muse extension is present but its page did not render — open it from the toolbar/side panel (Alt+Shift+C) in that window and send the log.");
    }
    if (state.signedIn) {
      return { verified: true, detail: `Muse extension present (${ext.via}) and already signed in` };
    }
    await pauseForManual(
      `Muse extension added in ${profile.name}'s window — sign in to Muse there yourself (password is not stored in this app), then wait or click Resume.`,
      async () => {
        const p = await page.probe();
        return museStateFromText(p?.text || "", p?.url || "").signedIn;
      },
      "Muse login"
    );
    probe = await page.probe();
    state = museStateFromText(probe?.text || "", probe?.url || "");
    if (state.signedIn) {
      return { verified: true, detail: `Muse extension present (${ext.via}) and signed in after manual login` };
    }
    return {
      verified: false,
      detail: `Muse extension present (${ext.via}) but sign-in not verified on its page (text: ${(probe?.text || "").replace(/\s+/g, " ").slice(0, 160)})`,
    };
  }

  return { disableLocation, connectVpn, addMuse, ctx };
}

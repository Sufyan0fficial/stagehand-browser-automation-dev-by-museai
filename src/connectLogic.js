// Pure Connect logic: stage ordering, geolocation preference edit,
// Muse sign-in classification, final status. No Electron/Chrome here
// so ordering and failure behaviour are unit-testable with fakes.
import { PIA_LOCATIONS } from "./pia.js";

// Official "Muse from Meta" Chrome Web Store listing (Meta Platforms,
// Inc.), verified from the store URL 2026-12-31.
export const MUSE_EXTENSION_ID = "jnakhhjmpmoohbjgfccbccfoifnmbdjd";
export const MUSE_STORE_URL =
  "https://chromewebstore.google.com/detail/muse-from-meta/jnakhhjmpmoohbjgfccbccfoifnmbdjd";
export const PIA_STORE_URL =
  "https://chromewebstore.google.com/detail/private-internet-access/jplnlifepflhkbkgonidnobkakhmpnmh";

/** Only locations from the PIA extension's own list are selectable. */
export function isValidPiaLocation(location) {
  return PIA_LOCATIONS.includes(String(location || "").trim());
}

/**
 * Disable location in Chrome site settings for one profile, by editing
 * its Preferences object: default geolocation content setting = block
 * (2), and per-site geolocation exceptions removed so no site keeps an
 * earlier "allow". Pure: returns a new object + what changed. The
 * caller writes it back while that profile is closed (Chrome would
 * overwrite the file on exit if it were running).
 */
export function disableGeolocationInPreferences(prefs = {}) {
  const next = JSON.parse(JSON.stringify(prefs || {}));
  next.profile = next.profile || {};
  next.profile.default_content_setting_values =
    next.profile.default_content_setting_values || {};
  const previous = next.profile.default_content_setting_values.geolocation ?? null;
  next.profile.default_content_setting_values.geolocation = 2; // block
  let removedExceptions = 0;
  const exceptions = next.profile.content_settings?.exceptions;
  if (exceptions && exceptions.geolocation) {
    removedExceptions = Object.keys(exceptions.geolocation).length;
    delete exceptions.geolocation;
  }
  return { prefs: next, previous, removedExceptions };
}

export function geolocationDisabled(prefs = {}) {
  return prefs?.profile?.default_content_setting_values?.geolocation === 2;
}

/** Muse extension page state from visible text. Pure.
 * Positive signals only: absence of a sign-in form is NOT proof of
 * sign-in (a blank/loading page has none either). */
export function museStateFromText(text = "", url = "") {
  const t = String(text || "");
  const signIn =
    /\b(sign in|log in|login|continue with|get started)\b/i.test(t) &&
    !/\b(sign out|log out|new chat|ask muse|message muse)\b/i.test(t);
  const signedIn =
    /\b(sign out|log out|new chat|ask muse|message muse|what can i help)\b/i.test(t) ||
    /muse\.ai\/(chat|home)/i.test(String(url || ""));
  return { signedIn: signedIn && !signIn, signIn, rendered: t.trim().length > 0 };
}

export class ConnectStoppedError extends Error {
  constructor(stage) {
    super(`Connect stopped by user during ${stage}.`);
    this.code = "stopped";
    this.stage = stage;
  }
}

/**
 * Connect stage ordering, exactly as the user specified:
 *   1. disable Chrome location site setting
 *   2. PIA extension: add/login/select region/connect/verify
 *   3. ONLY after VPN verified: Muse extension add + login
 * A location failure stops before VPN/Muse (location must be off
 * first); a VPN failure stops before Muse. Muse failure after a
 * verified VPN is PARTIAL, never SUCCESS. SUCCESS requires all three
 * stages verified by their deps (a click alone never counts).
 *
 * deps: disableLocation(), connectVpn(), addMuse() — each resolves
 * { verified: true, detail } or throws / resolves { verified:false,
 * detail }. log(line), onProgress(text), control { stopped }.
 */
export async function runConnectFlow({ deps, control = {}, log = () => {}, onProgress = () => {} }) {
  const stages = [];
  const runStage = async (key, label, fn) => {
    if (control.stopped) throw new ConnectStoppedError(label);
    onProgress(`${label}…`);
    log(`▶ ${label}…`);
    try {
      const res = await fn();
      const verified = res?.verified === true;
      stages.push({ key, label, verified, detail: res?.detail || "" });
      log(verified ? `✓ ${label}: ${res.detail || "verified"}` : `✗ ${label}: ${res?.detail || "not verified"}`);
      return verified;
    } catch (e) {
      stages.push({ key, label, verified: false, detail: e.message, code: e.code || null });
      log(`✗ ${label}: ${e.message}`);
      if (e.code === "stopped") throw e;
      return false;
    }
  };

  let stoppedAt = null;
  try {
    const locationOk = await runStage("location", "Step 1/3: Disable Chrome location site setting", deps.disableLocation);
    if (!locationOk) return finish(stages, "location");
    const vpnOk = await runStage("vpn", "Step 2/3: PIA VPN login + connect + verify", deps.connectVpn);
    if (!vpnOk) return finish(stages, "vpn");
    const museOk = await runStage("muse", "Step 3/3: Muse extension add + login", deps.addMuse);
    if (!museOk) return finish(stages, "muse");
  } catch (e) {
    if (e.code !== "stopped") throw e;
    stoppedAt = e.stage || "connect";
  }
  return finish(stages, stoppedAt);

  function finish(stageList, failedKey) {
    const allVerified = stageList.length === 3 && stageList.every((s) => s.verified);
    const anyVerified = stageList.some((s) => s.verified);
    const status = allVerified ? "SUCCESS" : anyVerified ? "PARTIAL" : "FAILED";
    const summary = allVerified
      ? "SUCCESS: location disabled, PIA VPN connected and verified, Muse extension added and signed in."
      : `${status}: ${stageList.map((s) => `${s.key}=${s.verified ? "verified" : "not verified"}`).join(", ")}` +
        (failedKey ? ` — stopped at ${failedKey}.` : ".");
    log(`■ Connect ${summary}`);
    onProgress(summary);
    return { ok: allVerified, status, stages: stageList, summary, failedStage: failedKey };
  }
}

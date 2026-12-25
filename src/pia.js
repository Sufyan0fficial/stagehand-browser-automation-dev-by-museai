// PIA Chrome extension handling: download the official CRX from Google's
// update service, unpack it, and read its manifest (popup path etc.).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import AdmZip from "adm-zip";

export const PIA_EXTENSION_ID = "jplnlifepflhkbkgonidnobkakhmpnmh";

const CRX_URL =
  "https://clients2.google.com/service/update2/crx?response=redirect" +
  "&prodversion=131.0.6778.86&acceptformat=crx2,crx3" +
  `&x=id%3D${PIA_EXTENSION_ID}%26installsource%3Dondemand%26uc`;

/**
 * Ensures the unpacked PIA extension exists under <baseDir>/pia-extension.
 * Returns { dir, manifest, popupPath, version }.
 */
export async function ensurePiaExtension(baseDir, log = () => {}) {
  const dir = path.join(baseDir, "pia-extension");
  const manifestPath = path.join(dir, "manifest.json");

  if (!fs.existsSync(manifestPath)) {
    log("Downloading PIA extension from the Chrome Web Store…");
    const res = await fetch(CRX_URL, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      redirect: "follow",
    });
    if (!res.ok) throw new Error(`Extension download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const zipBuf = crxToZip(buf);
    fs.mkdirSync(dir, { recursive: true });
    new AdmZip(zipBuf).extractAllTo(dir, true);
    log("PIA extension downloaded and unpacked.");
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const popupPath =
    manifest.action?.default_popup ||
    manifest.browser_action?.default_popup ||
    "popup.html";
  return {
    dir,
    manifest,
    popupPath,
    version: manifest.version || "?",
    // If the manifest carries a "key", the extension ID is fixed and
    // derived from it; otherwise Chrome assigns one from the folder path.
    extensionId: manifest.key ? idFromManifestKey(manifest.key) : null,
  };
}

/** Chrome extension ID = first 16 bytes of SHA-256(public key), hex mapped to a-p. */
export function idFromManifestKey(keyBase64) {
  const der = Buffer.from(keyBase64, "base64");
  const hash = crypto.createHash("sha256").update(der).digest();
  return [...hash.subarray(0, 16)]
    .map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15)))
    .join("");
}

/**
 * Find the ID Chrome assigned to our unpacked extension by scanning the
 * profile's "Secure Preferences" for an entry whose path matches.
 */
export function discoverExtensionId(userDataDir, profileDir, extensionDir) {
  for (const file of ["Secure Preferences", "Preferences"]) {
    try {
      const raw = fs.readFileSync(path.join(userDataDir, profileDir, file), "utf8");
      const settings = JSON.parse(raw)?.extensions?.settings || {};
      for (const [id, entry] of Object.entries(settings)) {
        if (
          entry?.path &&
          path.resolve(entry.path).toLowerCase() ===
            path.resolve(extensionDir).toLowerCase()
        ) {
          return id;
        }
      }
    } catch {}
  }
  return null;
}

/** Strip the CRX2/CRX3 header, returning the embedded ZIP buffer. */
export function crxToZip(buf) {
  if (buf.slice(0, 4).toString("ascii") !== "Cr24") {
    // Already a plain zip (some mirrors serve it that way).
    return buf;
  }
  const version = buf.readUInt32LE(4);
  if (version === 3) {
    const headerLen = buf.readUInt32LE(8);
    return buf.subarray(12 + headerLen);
  }
  if (version === 2) {
    const pubKeyLen = buf.readUInt32LE(8);
    const sigLen = buf.readUInt32LE(12);
    return buf.subarray(16 + pubKeyLen + sigLen);
  }
  throw new Error(`Unsupported CRX version: ${version}`);
}

/**
 * Locations exactly as the PIA extension lists them: grouped by country,
 * each country expanding to its locations, using the extension's own
 * naming ("US Atlanta", "UK London", "DE Frankfurt", "IT Milano"…).
 * Source: PIA support article "How Do Your Browser Extensions Work?"
 * cross-checked against the extension's region picker.
 */
export const PIA_LOCATION_GROUPS = [
  {
    country: "United States",
    locations: [
      "US West", "US Silicon Valley", "US Los Angeles", "US Seattle",
      "US Las Vegas", "US Denver", "US Texas", "US Houston", "US Chicago",
      "US Miami", "US Atlanta", "US Washington DC", "US New York",
      "US Trenton",
    ],
  },
  {
    country: "United Kingdom",
    locations: ["UK London", "UK Manchester", "UK Southampton"],
  },
  {
    country: "Germany",
    locations: ["DE Frankfurt", "DE Berlin"],
  },
  {
    country: "Europe",
    locations: [
      "Netherlands", "France", "IT Milano", "ES Madrid", "Belgium",
      "Austria", "Luxembourg", "Ireland", "Denmark", "Norway", "Sweden",
      "Finland", "Poland", "Czech Republic", "Hungary", "Romania",
    ],
  },
  {
    country: "Asia Pacific",
    locations: [
      "Singapore", "India", "Japan", "Australia Sydney",
      "Australia Melbourne", "New Zealand",
    ],
  },
  {
    country: "Americas & Middle East",
    locations: ["Canada Montreal", "Israel", "United Arab Emirates"],
  },
];

/** Flat list, for backwards compatibility. */
export const PIA_LOCATIONS = PIA_LOCATION_GROUPS.flatMap((g) => g.locations);

/**
 * Installed extensions from a profile's Preferences object
 * (extensions.settings). Pure — unit-testable without Chrome.
 * Returns [{id, name, popupPath, enabled, path}].
 */
export function installedExtensions(prefs) {
  const settings = prefs?.extensions?.settings || {};
  return Object.entries(settings).map(([id, entry]) => {
    const manifest = entry?.manifest || {};
    return {
      id,
      name: String(manifest.name || entry?.name || ""),
      popupPath:
        manifest.action?.default_popup ||
        manifest.browser_action?.default_popup ||
        "popup.html",
      // Chrome state: 1 = enabled, 0 = disabled.
      enabled: entry?.state !== 0,
      path: entry?.path || "",
    };
  });
}

/**
 * Find the PIA extension among installed extensions. NEVER trust an
 * ID invented by an LLM planner (2026-12-25: planner hallucinated
 * jplhfcldhkaabkjaednfcnifafhdinpb, popup was ERR_BLOCKED_BY_CLIENT,
 * connect click did nothing). Match the known store ID or the
 * manifest name; prefer an enabled entry.
 */
export function findPiaExtension(prefs) {
  const all = installedExtensions(prefs);
  const matches = all.filter(
    (e) =>
      e.id === PIA_EXTENSION_ID ||
      /private internet access/i.test(e.name) ||
      /\bpia\b/i.test(e.name)
  );
  return matches.find((e) => e.enabled) || matches[0] || null;
}

/** Read a profile's Preferences files and detect PIA. Null if absent. */
export function detectPiaInProfile(userDataDir, profileDir) {
  for (const file of ["Secure Preferences", "Preferences"]) {
    try {
      const raw = fs.readFileSync(path.join(userDataDir, profileDir, file), "utf8");
      const found = findPiaExtension(JSON.parse(raw));
      if (found) return found;
    } catch {}
  }
  return null;
}

/** Navigation failures that must FAIL an action, never be marked ✓. */
export function isNavigationError(message) {
  return /ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION|ERR_TIMED_OUT|ERR_ABORTED|ERR_FAILED|net::ERR_|is blocked|chrome-error:\/\//i
    .test(String(message || ""));
}

/**
 * PIA popup state from its visible text. Pure.
 * -> {connected, connecting, loggedOut, vpnIp}
 */
export function piaStateFromText(text, hasPasswordField = false) {
  const t = String(text || "");
  const ip = t.match(/VPN IP\s*(\d{1,3}(?:\.\d{1,3}){3})/i)?.[1] || "";
  return {
    vpnIp: ip,
    connected:
      !!ip ||
      (/\bconnected\b/i.test(t) && !/not connected|disconnected|connecting/i.test(t)),
    connecting: /\bconnecting\b/i.test(t),
    loggedOut: !!hasPasswordField || /\blog ?in\b/i.test(t) && /password/i.test(t),
  };
}

/** Classify a blocking prompt visible in the PIA popup. Pure. */
export function classifyPiaIssue(text) {
  const t = String(text || "");
  if (/subscription (has )?expired|renew (your )?subscription|payment (failed|required)|upgrade (to|your)|plan expired/i.test(t))
    return "subscription/payment problem in PIA popup";
  if (/log ?in|sign ?in|password|two[- ]factor|verification code/i.test(t))
    return "PIA login required";
  if (/permission|allow .*access|grant/i.test(t))
    return "PIA permission prompt";
  if (/region (is )?(unavailable|not available)|server (is )?(unavailable|busy|full)/i.test(t))
    return "selected PIA region/server unavailable";
  if (/error|failed|unable|could ?n[o']t|try again/i.test(t))
    return "error shown in PIA popup";
  return "";
}

/** VPN failures must pause/stop — never fall back to step loop. Pure. */
export function isVpnConnectFailure(e) {
  return !!(e && (e.vpnFailure || e.noStepLoopFallback));
}

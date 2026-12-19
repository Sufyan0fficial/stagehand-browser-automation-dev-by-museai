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
 * Locations actually available in the PIA browser extension
 * (per PIA's support article "How Do Your Browser Extensions Work?").
 * Labels use the city/country wording the extension shows.
 */
export const PIA_LOCATIONS = [
  // United States
  "US West", "Silicon Valley", "Los Angeles", "Seattle", "Las Vegas",
  "Denver", "Texas", "Houston", "Chicago", "Miami", "Atlanta",
  "Washington, D.C.", "New York", "Trenton",
  // United Kingdom
  "London", "Manchester", "Southampton",
  // Europe
  "Germany - Frankfurt", "Germany - Berlin", "Netherlands (Amsterdam)",
  "France", "Italy (Milan)", "Spain (Madrid)", "Belgium", "Austria",
  "Switzerland", "Luxembourg", "Ireland", "Denmark", "Norway",
  "Sweden (Stockholm)", "Finland (Helsinki)", "Poland", "Czech Republic",
  "Hungary", "Romania",
  // Rest of world
  "Canada (Montreal)", "Singapore", "India (Mumbai)", "Japan (Tokyo)",
  "Australia - Sydney", "Australia - Melbourne", "New Zealand",
  "Israel", "United Arab Emirates",
];

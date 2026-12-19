// PIA Chrome extension handling: download the official CRX from Google's
// update service, unpack it, and read its manifest (popup path etc.).
import fs from "node:fs";
import path from "node:path";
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
  return { dir, manifest, popupPath, version: manifest.version || "?" };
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

/** Common PIA regions, offered as suggestions; free text is allowed too. */
export const PIA_LOCATIONS = [
  "US East", "US West", "US California", "US Texas", "US Florida",
  "US Chicago", "US New York", "US Seattle", "US Las Vegas", "US Atlanta",
  "US Denver", "US Houston", "US Washington DC",
  "UK London", "UK Manchester", "UK Southampton",
  "Germany Berlin", "Germany Frankfurt",
  "Netherlands", "France", "Switzerland", "Sweden", "Norway", "Denmark",
  "Spain", "Italy", "Belgium", "Austria", "Poland", "Czech Republic",
  "Ireland", "Finland", "Romania",
  "Canada Toronto", "Canada Vancouver", "Canada Montreal",
  "Australia Sydney", "Australia Melbourne", "Australia Perth",
  "Japan", "Singapore", "Hong Kong", "South Korea", "India",
  "Brazil", "Mexico", "South Africa", "Israel", "Turkey", "UAE",
  "New Zealand",
];

// Chrome extension handling for Connect: download the official CRX
// from Google's update service, unpack it for CDP
// Extensions.loadUnpacked, and detect installed extensions in a
// profile's Preferences. Used for PIA and Muse only — there is no
// general browser-control feature in this app anymore.
import fs from "node:fs";
import path from "node:path";
import AdmZip from "adm-zip";
import { crxToZip, idFromManifestKey, installedExtensions } from "./pia.js";

export function crxDownloadUrl(extensionId) {
  return (
    "https://clients2.google.com/service/update2/crx?response=redirect" +
    "&prodversion=131.0.6778.86&acceptformat=crx2,crx3" +
    `&x=id%3D${extensionId}%26installsource%3Dondemand%26uc`
  );
}

/**
 * Ensure an unpacked copy of an extension exists under
 * <baseDir>/extensions/<slug>. Returns { dir, manifest, pagePath,
 * version, extensionId }. Throws with the HTTP status if Google's
 * update service refuses the download (observed 403 for Muse from
 * some networks) — the caller then falls back to the official Web
 * Store page + one manual "Add to Chrome" click, detected after.
 */
export async function ensureExtensionUnpacked(baseDir, { id, slug, label }, log = () => {}) {
  const dir = path.join(baseDir, "extensions", slug);
  const manifestPath = path.join(dir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    log(`Downloading ${label} extension from the Chrome Web Store…`);
    const res = await fetch(crxDownloadUrl(id), {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      redirect: "follow",
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`${label} extension download failed: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.mkdirSync(dir, { recursive: true });
    new AdmZip(crxToZip(buf)).extractAllTo(dir, true);
    log(`${label} extension downloaded and unpacked.`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  return {
    dir,
    manifest,
    pagePath: extensionPagePath(manifest),
    version: manifest.version || "?",
    extensionId: manifest.key ? idFromManifestKey(manifest.key) : null,
  };
}

/** Best page to open for an extension: side panel, popup, options. */
export function extensionPagePath(manifest = {}) {
  return (
    manifest.side_panel?.default_path ||
    manifest.action?.default_popup ||
    manifest.browser_action?.default_popup ||
    manifest.options_ui?.page ||
    manifest.options_page ||
    "popup.html"
  );
}

/**
 * Find an extension in a profile's Preferences files by exact store
 * ID or manifest name pattern. Prefer an enabled entry. Null if absent.
 * Entry: { id, name, popupPath, enabled, path } (popupPath here is the
 * manifest's popup; for side-panel extensions the caller may prefer
 * the unpacked manifest's pagePath when available).
 */
export function detectExtensionInProfile(userDataDir, profileDir, { id, nameRe }) {
  for (const file of ["Secure Preferences", "Preferences"]) {
    try {
      const raw = fs.readFileSync(path.join(userDataDir, profileDir, file), "utf8");
      const all = installedExtensions(JSON.parse(raw));
      const matches = all.filter(
        (e) => e.id === id || (nameRe && nameRe.test(e.name))
      );
      const found = matches.find((e) => e.enabled) || matches[0];
      if (found) return found;
    } catch {}
  }
  return null;
}

// Browser automation with Stagehand (v4): launches the user's real Chrome
// with a chosen profile + the PIA extension loaded, logs in, connects to
// the chosen location, and verifies the public IP.
//
// Deterministic DOM steps are used first (fast, free, no API key needed).
// If the user configured an LLM API key in Settings, Stagehand's act()
// is used as a fallback when a step can't find its element.
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";
import fs from "node:fs";
import path from "node:path";
import { PIA_EXTENSION_ID, discoverExtensionId } from "./pia.js";
import { runFacebookWorkflow } from "./facebook.js";
import { researchRegion, regionNameFor } from "./research.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Install/load the unpacked PIA extension via CDP Extensions.loadUnpacked.
 * Branded Chrome 137+ ignores --load-extension; this is the officially
 * supported replacement (needs --enable-unsafe-extension-debugging).
 * Returns the extension ID Chrome reports.
 */
async function loadExtensionViaCdp(cdpUrl, extensionDir, log) {
  if (!cdpUrl) throw new Error("No CDP URL available from Stagehand browser.");
  // cdpUrl may be http://127.0.0.1:port — resolve the websocket endpoint.
  let wsUrl = cdpUrl;
  if (/^https?:\/\//.test(cdpUrl)) {
    const res = await fetch(new URL("/json/version", cdpUrl));
    const info = await res.json();
    wsUrl = info.webSocketDebuggerUrl;
  }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("Extensions.loadUnpacked timed out after 30s"));
    }, 30000);
    ws.onopen = () => {
      ws.send(JSON.stringify({
        id: 1,
        method: "Extensions.loadUnpacked",
        params: { path: extensionDir },
      }));
    };
    ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id !== 1) return;
        clearTimeout(timer);
        try { ws.close(); } catch {}
        if (msg.error) reject(new Error(`Extensions.loadUnpacked: ${msg.error.message || JSON.stringify(msg.error)}`));
        else resolve(msg.result?.id);
      } catch {}
    };
    ws.onerror = (e) => {
      clearTimeout(timer);
      reject(new Error(`CDP websocket error: ${e.message || "unknown"}`));
    };
  });
}

export async function runProfile({
  profile, // { dir, name }
  userDataDir,
  chromeExe,
  extension, // { dir, popupPath, version }
  credentials, // { username, password }
  location,
  model, // optional { modelName, apiKey }
  savedCdpUrl, // CDP URL of this profile's automation Chrome from a prior run
  facebookPageUrl = "", // optional Facebook Page to open after VPN connects
  log = () => {},
}) {
  log(`Launching Chrome profile "${profile.name}" (${profile.dir})…`);

  // If this profile's automation Chrome is already open (previous run left
  // it open), reconnect to it instead of launching a second copy — a second
  // launch against the same User Data dir just opens an about:blank tab in
  // the running window and exits with code 0.
  let browser = null;
  const candidates = [];
  if (savedCdpUrl) candidates.push(savedCdpUrl);
  try {
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const [port] = fs.readFileSync(portFile, "utf8").trim().split("\n");
    if (port) candidates.push(`http://127.0.0.1:${port.trim()}`);
  } catch {}
  for (const cdpUrl of [...new Set(candidates)]) {
    try {
      const res = await fetch(`${cdpUrl}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      if (!res.ok) continue;
      log("Profile already open under automation — reconnecting to it.");
      browser = await localBrowser.connect({ cdpUrl });
      break;
    } catch (e) {
      log(`Reconnect via ${cdpUrl} failed (${e.message}); will launch fresh if needed.`);
    }
  }

  if (!browser) {
    browser = await localBrowser.launch({
      headless: false,
      executablePath: chromeExe || undefined,
      userDataDir,
      preserveUserDataDir: true,
      args: [
        `--profile-directory=${profile.dir}`,
        `--load-extension=${extension.dir}`,
        // Branded Chrome 137+ ignores --load-extension unless this is set.
        "--disable-features=DisableLoadExtensionCommandLineSwitch",
        "--enable-unsafe-extension-debugging",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-crash-restore-bubble",
        "--disable-session-crashed-bubble",
        "--noerrdialogs",
      ],
    });
  }

  let stagehand = null;
  let succeeded = false;
  try {
    log("Chrome launched. Connecting Stagehand…");
    try {
      stagehand = await Stagehand.create({
        browser,
        ...(model?.apiKey ? { model } : {}),
      });
    } catch (e) {
      log(`Stagehand connect failed (${e.message}); retrying once…`);
      await sleep(3000);
      stagehand = await Stagehand.create({
        browser,
        ...(model?.apiKey ? { model } : {}),
      });
    }
    log("Stagehand connected.");

    // Load the PIA extension into this profile (Chrome 137+ ignores
    // --load-extension, so use CDP Extensions.loadUnpacked).
    log("Loading PIA extension into the profile…");
    const loadedId = await loadExtensionViaCdp(browser.cdpUrl, extension.dir, log);
    log(`PIA extension loaded (ID: ${loadedId || "?"}).`);
    await sleep(1500);

    // Work out the extension's real ID in this profile. Prefer the ID
    // derived from the manifest key; otherwise ask Chrome's profile data
    // (it registers unpacked extensions a moment after launch).
    let extensionId = loadedId || extension.extensionId || PIA_EXTENSION_ID;
    if (!loadedId && !extension.extensionId) {
      for (let i = 0; i < 10; i++) {
        const found = discoverExtensionId(userDataDir, profile.dir, extension.dir);
        if (found) { extensionId = found; break; }
        await sleep(1000);
      }
    }
    log(`PIA extension ID: ${extensionId}`);

    const popupUrl = `chrome-extension://${extensionId}/${extension.popupPath}`;
    log(`Opening PIA extension (v${extension.version}): ${popupUrl}`);
    const page = await browser.context.newPage();
    await page.goto(popupUrl).catch((e) => log(`Popup navigation note: ${e.message}`));
    await page.waitForTimeout(3000);

    // Verify the extension UI actually rendered; a blank page means the
    // extension did not load in this profile.
    const probe = await page.evaluate(() => ({
      url: location.href,
      title: document.title,
      text: (document.body?.innerText || "").slice(0, 200),
      inputs: document.querySelectorAll("input").length,
    })).catch(() => null);
    log(`Extension page: title="${probe?.title ?? "?"}" inputs=${probe?.inputs ?? "?"} text="${(probe?.text || "").replace(/\s+/g, " ").slice(0, 80)}"`);
    if (!probe || probe.inputs === 0 && (!probe.text.trim() || /is blocked|ERR_BLOCKED/i.test(probe.text))) {
      throw new Error(
        "The PIA extension page did not load (blocked/blank). " +
        "Check chrome://extensions in that Chrome window and tell me what it shows for Private Internet Access."
      );
    }

    await loginIfNeeded(page, stagehand, credentials, model, log);
    await selectRegion(page, stagehand, location, model, log);
    await connect(page, stagehand, model, log);

    // Poll for the extension to show a VPN IP (proxy connect can take
    // well over a few seconds) instead of a fixed short wait that
    // reports "not connected" while it is still connecting.
    log("Waiting for the VPN connection to settle…");
    for (let i = 0; i < 30; i++) {
      const t = await page
        .evaluate(() => document.body.innerText || "")
        .catch(() => "");
      if (/VPN IP\s*\d{1,3}(?:\.\d{1,3}){3}/i.test(t)) {
        log("PIA shows a VPN IP — connected.");
        break;
      }
      await sleep(1000);
    }

    const ipInfo = await verifyIp(browser, log);
    log(
      `Verified public IP: ${ipInfo.ip} — ${ipInfo.city || "?"}, ` +
        `${ipInfo.country || "?"}`
    );

    // Honest completion: the extension itself must show a VPN IP.
    // "VPN IP -" means the proxy never connected, whatever the IP
    // check returned (it would just be the user's local IP).
    const extText = await page
      .evaluate(() => document.body.innerText || "")
      .catch(() => "");
    const vpnConnected = /VPN IP\s*\d{1,3}(?:\.\d{1,3}){3}/i.test(extText);
    if (!vpnConnected) {
      log(
        "Warning: PIA still shows no VPN IP, so the VPN is NOT connected " +
          "yet — the IP above is likely your local IP."
      );
    }

    // Facebook page-management step, only once the VPN is actually up so
    // the account is seen from the intended region.
    let facebook = null;
    if (vpnConnected) {
      facebook = await runFacebookWorkflow(browser, {
        pageUrl: facebookPageUrl,
        region: regionNameFor(location),
        log,
      }).catch((e) => {
        log(`Facebook step error: ${e.message}`);
        return { status: "error", error: e.message };
      });
    }

    let research = null;
    if (vpnConnected && location) {
      research = await researchRegion(location, log).catch((e) => {
        log(`Research error: ${e.message}`);
        return null;
      });
    }

    succeeded = true;
    return {
      ok: vpnConnected,
      vpnConnected,
      cdpUrl: browser.cdpUrl,
      facebook,
      research,
      ...ipInfo,
    };
  } finally {
    try { await stagehand?.close(); } catch {}
    if (succeeded) {
      // Leave Chrome open for the user; only detach the automation.
      try { await browser.disconnect(); } catch {}
    } else {
      // Close ONLY this profile's automation Chrome. Leaving it running
      // holds the launcher-dir lock, so the automatic retry (and the
      // next click) just hands off to that window and exits with
      // "Chrome exited before its debugging port was ready".
      log("Closing this profile's automation Chrome window after the failure…");
      try { await browser.close(); } catch {}
    }
  }
}

// ---------------------------------------------------------------- login ---
/** Dismiss PIA first-install onboarding (GET STARTED -> SKIP) if present. */
async function dismissOnboarding(page, log) {
  for (let i = 0; i < 6; i++) {
    const clicked = await page.evaluate(() => {
      // Visibility via rect, not offsetParent: fixed-position elements
      // (common in extension popups) have offsetParent === null.
      const els = [...document.querySelectorAll("button, a, [role='button']")]
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
      const target =
        els.find((e) => /^get started$/i.test((e.textContent || "").trim())) ||
        els.find((e) => /^skip$/i.test((e.textContent || "").trim()));
      if (!target) return null;
      const label = target.textContent.trim();
      target.click();
      return label;
    }).catch(() => null);
    if (!clicked) return;
    log(`Dismissed PIA onboarding step ("${clicked}").`);
    await page.waitForTimeout(1200);
  }
}

async function loginIfNeeded(page, stagehand, credentials, model, log) {
  await dismissOnboarding(page, log);
  // Poll via evaluate (Stagehand's waitForSelector proved unreliable here).
  let hasPassword = false;
  for (let i = 0; i < 16 && !hasPassword; i++) {
    hasPassword = await page
      .evaluate(() => !!document.querySelector('input[type="password"]'))
      .catch(() => false);
    if (!hasPassword) await sleep(500);
  }

  if (!hasPassword) {
    log("Already logged in to PIA.");
    return;
  }
  if (!credentials?.username || !credentials?.password) {
    throw new Error("PIA username/password are empty. Fill them in at the top first.");
  }

  log("Logging in to PIA…");
  const filled = await page.evaluate(({ username, password }) => {
    const setValue = (el, value) => {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      setter ? setter.call(el, value) : (el.value = value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    };
    const inputs = [...document.querySelectorAll("input")].filter(
      (i) => i.offsetParent !== null
    );
    const pw = inputs.find((i) => i.type === "password");
    const user =
      inputs.find((i) => ["text", "email", ""].includes(i.type) && i !== pw) ||
      inputs.find((i) => i !== pw);
    if (!pw || !user) return false;
    user.focus(); setValue(user, username);
    pw.focus(); setValue(pw, password);
    return true;
  }, credentials);

  if (!filled && model?.apiKey) {
    await stagehand.act(
      `Fill the username field with "${credentials.username}" and the password field with the provided password, using variables`,
      { page, variables: { password: credentials.password } }
    ).catch(() => {});
  }

  await clickByText(page, /^(log ?in|sign ?in)$/i) ||
    (await page.evaluate(() => {
      document.querySelector('button[type="submit"], input[type="submit"]')?.click();
    }));

  // Wait for the password field to disappear = logged in.
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const stillThere = await page.evaluate(
      () => !!document.querySelector('input[type="password"]')
    );
    if (!stillThere) {
      log("PIA login successful.");
      await page.waitForTimeout(1500);
      await dismissOnboarding(page, log);
      return;
    }
    await sleep(1000);
  }
  const errText = await page.evaluate(() => document.body.innerText.slice(0, 300));
  throw new Error(`PIA login did not complete. Extension says: ${errText.replace(/\s+/g, " ")}`);
}

// --------------------------------------------------------------- region ---
async function dumpUi(page, log, label) {
  const text = await page
    .evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").slice(0, 400))
    .catch(() => "");
  log(`${label} UI text: "${text}"`);
  const buttons = await page
    .evaluate(() =>
      // Include icon-only controls: the power button / region row may be
      // plain divs with an SVG and cursor:pointer, no button semantics.
      [...document.querySelectorAll("button, [role='button'], [role='switch'], a, div, span")]
        .filter(
          (e) =>
            e.offsetParent !== null &&
            (e.tagName === "BUTTON" ||
              e.tagName === "A" ||
              e.getAttribute("role") ||
              getComputedStyle(e).cursor === "pointer")
        )
        .map((e) => {
          const r = e.getBoundingClientRect();
          return [
            e.tagName.toLowerCase(),
            (e.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30),
            e.getAttribute("aria-label") || "",
            e.getAttribute("title") || "",
            (typeof e.className === "string" ? e.className : "").slice(0, 40),
            e.querySelector("svg") ? "svg" : "",
            `${Math.round(r.width)}x${Math.round(r.height)}`,
          ].join("|");
        })
        .slice(0, 30)
    )
    .catch(() => []);
  log(`${label} buttons: ${JSON.stringify(buttons)}`);
}

async function selectRegion(page, stagehand, location, model, log) {
  if (!location) return;
  log(`Selecting location: ${location}…`);
  await dumpUi(page, log, "Before region select");

  // Open the region picker. The main screen shows "Current Region <name>";
  // the whole row is clickable. Click ONE candidate at a time (label,
  // then each ancestor) and stop as soon as the picker opens — clicking
  // label + ancestors in a row can toggle the picker open and shut again.
  const pickerOpen = () =>
    page
      .evaluate(() => {
        const text = document.body.innerText || "";
        const hasSearch = [...document.querySelectorAll("input")].some(
          (i) => i.offsetParent !== null && i.type !== "password"
        );
        // Picker is open when a search box appears, or the text grows
        // well past the main screen's short "Current Region … IP …
        // VPN IP …" summary (~70 chars). Do not require "Current
        // Region" to disappear: the picker may render as an overlay
        // that keeps the main-screen header in the DOM, and treating
        // that as closed makes the loop click the row again and
        // toggle the picker shut.
        return hasSearch || text.length > 200;
      })
      .catch(() => false);

  for (let depth = 0; depth < 5 && !(await pickerOpen()); depth++) {
    const clicked = await page
      .evaluate((d) => {
        const els = [...document.querySelectorAll("button, a, [role='button'], div, span, li")];
        const label = els
          .filter((e) => /current region/i.test(e.textContent || ""))
          .sort((a, b) => (a.textContent || "").length - (b.textContent || "").length)[0];
        let el = label;
        for (let i = 0; el && i < d; i++) el = el.parentElement;
        if (!el) return false;
        el.click();
        return true;
      }, depth)
      .catch(() => false);
    if (!clicked) break;
    await page.waitForTimeout(1200);
  }
  log(`Region picker open: ${await pickerOpen()}`);
  await dumpUi(page, log, "After region-row click");

  // Type into the search box if the picker has one.
  await page.evaluate((loc) => {
    const search = [...document.querySelectorAll("input")].find(
      (i) => i.offsetParent !== null && i.type !== "password"
    );
    if (!search) return;
    const setter = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(search), "value"
    )?.set;
    setter ? setter.call(search, loc) : (search.value = loc);
    search.dispatchEvent(new Event("input", { bubbles: true }));
    search.dispatchEvent(new Event("change", { bubbles: true }));
  }, location);
  await page.waitForTimeout(1200);

  if (!(await pickerOpen())) {
    // Picker never opened. If the main screen already shows the wanted
    // region, that is success; otherwise do NOT text-click on the main
    // screen — clicking the current-region label there can open the
    // picker and leave the connect step staring at the list.
    const mainText = await page
      .evaluate(() => document.body.innerText || "")
      .catch(() => "");
    const current = mainText.match(/current region\s*\n?\s*([^\n]+)/i)?.[1]?.trim();
    const wanted = [location, location.split(" - ").pop(),
      location.match(/\(([^)]+)\)/)?.[1]].filter(Boolean);
    if (current && wanted.some(
      (w) => w.toLowerCase() === current.toLowerCase())) {
      log(`Location already set to ${current}.`);
      return;
    }
    log(`Warning: region picker did not open (current region: ${current || "?"}); keeping current region.`);
    await dumpUi(page, log, "Region picker (not open)");
    return;
  }

  let clicked = await clickRegionByText(page, location);
  if (!clicked) {
    // Search filtering can hide the row (e.g. typing "Miami" left an empty
    // list). Clear the search and scroll the full list, retrying the click.
    log(`"${location}" not visible after search — clearing search and scrolling the list…`);
    await page.evaluate(() => {
      const search = [...document.querySelectorAll("input")].find(
        (i) => i.offsetParent !== null && i.type !== "password"
      );
      if (!search) return;
      const setter = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(search), "value"
      )?.set;
      setter ? setter.call(search, "") : (search.value = "");
      search.dispatchEvent(new Event("input", { bubbles: true }));
      search.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.waitForTimeout(1000);
    for (let i = 0; i < 12 && !clicked; i++) {
      clicked = await clickRegionByText(page, location);
      if (clicked) break;
      await page.evaluate(() => {
        const scrollers = [...document.querySelectorAll("div, ul")]
          .filter((e) => e.scrollHeight > e.clientHeight + 50);
        const target = scrollers.sort(
          (a, b) => b.scrollHeight - a.scrollHeight
        )[0];
        if (target) target.scrollTop += target.clientHeight * 0.8;
        else window.scrollBy(0, 400);
      });
      await page.waitForTimeout(600);
    }
  }
  if (clicked) {
    log(`Location set to ${location}.`);
    await page.waitForTimeout(1500);
    return;
  }
  if (model?.apiKey) {
    log("Region not found by text — trying Stagehand act()…");
    await stagehand.act(
      `In the PIA extension, open the region/location list and select "${location}"`,
      { page }
    );
    await page.waitForTimeout(1500);
    return;
  }
  log(`Warning: could not find "${location}" in the region list; keeping current region.`);
  await dumpUi(page, log, "Region picker");
}

async function clickRegionByText(page, location) {
  // Try the full label first, then the distinctive part
  // ("Germany - Frankfurt" -> "Frankfurt", "India (Mumbai)" -> "Mumbai").
  const candidates = [
    location,
    location.split(" - ").pop(),
    location.match(/\(([^)]+)\)/)?.[1],
    location.split(" - ")[0],
  ].filter(Boolean);
  for (const candidate of candidates) {
    const clicked = await page.evaluate((loc) => {
      const norm = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");
      const want = norm(loc);
      const els = [...document.querySelectorAll("button, a, li, [role='option'], [role='button'], div, span")]
        .filter((e) => e.offsetParent !== null && norm(e.textContent).includes(want))
        // Prefer the element with the shortest text = the actual list row.
        .sort((a, b) => norm(a.textContent).length - norm(b.textContent).length);
      if (!els.length) return false;
      els[0].click();
      return true;
    }, candidate);
    if (clicked) return true;
  }
  return false;
}

// -------------------------------------------------------------- connect ---
async function connect(page, stagehand, model, log) {
  const state = await page.evaluate(() => {
    const text = document.body.innerText || "";
    return {
      connected: /\bconnected\b/i.test(text) && !/not connected|disconnected/i.test(text),
      text: text.slice(0, 200),
    };
  });
  if (state.connected) {
    log("PIA already connected.");
    return;
  }

  log("Connecting…");
  await dumpUi(page, log, "Before connect");
  const clicked = await page.evaluate(() => {
    const els = [...document.querySelectorAll("button, [role='switch'], [role='button'], input[type='checkbox'], a, div, span")]
      .filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    const hint = (e) =>
      `${e.getAttribute("aria-label") || ""} ${e.getAttribute("title") || ""} ${e.className || ""} ${e.id || ""}`;
    let target =
      els.find((e) => /power|connect|toggle/i.test(hint(e))) ||
      els.find((e) => /^(connect|turn on|on|off)$/i.test((e.textContent || "").trim())) ||
      els.find((e) => e.getAttribute("role") === "switch");
    if (!target) {
      // Fallback from the real main screen: the power control is one
      // large circular icon-only element near the top, with no text
      // and possibly no power/connect hint in its class. Take the
      // smallest visible clickable SVG element at least 80x80 in the
      // upper part of the popup (ancestors are bigger; the region
      // row below is wide and short, so it does not qualify).
      target = els
        .filter((e) => {
          const r = e.getBoundingClientRect();
          return (
            e.querySelector("svg") &&
            r.width >= 80 && r.height >= 80 &&
            r.top < 400 &&
            getComputedStyle(e).cursor === "pointer"
          );
        })
        .sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return ra.width * ra.height - rb.width * rb.height;
        })[0];
    }
    if (!target) return false;
    target.click();
    return true;
  });

  if (!clicked && model?.apiKey) {
    await stagehand.act(
      "Click the power/connect button in the PIA extension to turn the VPN on",
      { page }
    ).catch(() => {});
  } else if (!clicked) {
    log("Warning: connect button not found; check the extension window.");
    await dumpUi(page, log, "Connect step");
  }
}

// ------------------------------------------------------------------ IP ----
async function verifyIp(browser, log) {
  log("Verifying public IP…");
  const page = await browser.context.newPage("https://ipapi.co/json/");
  try {
    await page.waitForTimeout(3000);
    const text = await page.evaluate(() => document.body.innerText);
    const data = JSON.parse(text);
    return {
      ip: data.ip,
      city: data.city,
      region: data.region,
      country: data.country_name,
      org: data.org,
    };
  } catch {
    // Fallback: ipify (IP only).
    await page.goto("https://api.ipify.org?format=json");
    await page.waitForTimeout(2000);
    const text = await page.evaluate(() => document.body.innerText);
    return { ip: JSON.parse(text).ip, city: "", country: "" };
  }
}

// -------------------------------------------------------------- helpers ---
async function clickByText(page, regex) {
  return page.evaluate((src) => {
    const re = new RegExp(src, "i");
    const el = [...document.querySelectorAll("button, a, [role='button']")].find(
      (e) => re.test((e.textContent || "").trim())
    );
    if (!el) return false;
    el.click();
    return true;
  }, regex.source);
}

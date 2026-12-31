// Minimal Chrome DevTools Protocol client for the Connect flow only:
// launch/reconnect ONE profile's isolated Chrome instance, open
// extension pages, evaluate deterministic DOM scripts in them, and
// load unpacked extensions. This replaces Stagehand/Playwright —
// there is no general browser agent anymore, only PIA/Muse setup.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.ws = null;
  }

  async connect(timeoutMs = 15000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("CDP websocket connect timed out")),
        timeoutMs
      );
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => { clearTimeout(timer); resolve(); };
      this.ws.onerror = (e) => {
        clearTimeout(timer);
        reject(new Error(`CDP websocket error: ${e.message || "unknown"}`));
      };
      this.ws.onmessage = (event) => {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
      };
      this.ws.onclose = () => {
        for (const entry of this.pending.values()) {
          entry.reject(new Error("CDP connection closed"));
        }
        this.pending.clear();
      };
    });
    return this;
  }

  send(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}

async function fetchJson(url, opts = {}, timeoutMs = 5000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

/** Browser-level CDP client from an http://127.0.0.1:port endpoint. */
export async function browserClient(cdpHttp) {
  const info = await fetchJson(`${cdpHttp}/json/version`);
  if (!info.webSocketDebuggerUrl) throw new Error("No browser websocket in /json/version");
  return new CdpClient(info.webSocketDebuggerUrl).connect();
}

/** Extensions.loadUnpacked — the supported way to add an unpacked
 * extension in branded Chrome 137+ (needs
 * --enable-unsafe-extension-debugging at launch). Returns the ID
 * Chrome reports. Note: this registers the extension from its folder
 * in this profile; it is not a Web Store install, so Chrome may
 * treat it as a developer extension in normal windows. */
export async function loadUnpacked(cdpHttp, extensionDir) {
  const client = await browserClient(cdpHttp);
  try {
    const result = await client.send("Extensions.loadUnpacked", { path: extensionDir });
    return result?.id || null;
  } finally {
    client.close();
  }
}

/** A page target wrapper: evaluate DOM scripts, navigate, read text. */
export class CdpPage {
  constructor(target) {
    this.target = target;
    this.client = null;
  }

  async connect() {
    if (!this.client) {
      this.client = await new CdpClient(this.target.webSocketDebuggerUrl).connect();
      await this.client.send("Page.enable").catch(() => {});
      await this.client.send("Runtime.enable").catch(() => {});
    }
    return this;
  }

  /** Evaluate an expression string; arg is JSON-embedded. Returns value. */
  async evaluate(expression, arg) {
    await this.connect();
    const expr = arg === undefined
      ? `(${expression})()`
      : `(${expression})(${JSON.stringify(arg)})`;
    const result = await this.client.send("Runtime.evaluate", {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      const text =
        result.exceptionDetails.exception?.description ||
        result.exceptionDetails.text ||
        "evaluate failed";
      throw new Error(text.slice(0, 300));
    }
    return result.result?.value;
  }

  async navigate(url) {
    await this.connect();
    await this.client.send("Page.navigate", { url });
    await sleep(1500);
  }

  async text() {
    return this.evaluate(`() => document.body?.innerText || ""`).catch(() => "");
  }

  async probe() {
    return this.evaluate(`() => ({
      url: location.href,
      title: document.title,
      text: (document.body?.innerText || "").slice(0, 2000),
      inputs: document.querySelectorAll("input").length,
      hasPassword: !!document.querySelector('input[type="password"]'),
    })`).catch(() => null);
  }

  close() {
    this.client?.close();
    this.client = null;
  }
}

export async function listPages(cdpHttp) {
  const targets = await fetchJson(`${cdpHttp}/json/list`);
  return targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
}

/** Open a new tab at url (or reuse an existing tab with same origin). */
export async function openPage(cdpHttp, url, { reuseOrigin = true } = {}) {
  if (reuseOrigin) {
    try {
      const origin = new URL(url).origin;
      const existing = (await listPages(cdpHttp)).find((t) => {
        try { return new URL(t.url).origin === origin; } catch { return false; }
      });
      if (existing) {
        const page = await new CdpPage(existing).connect();
        if (existing.url !== url) await page.navigate(url);
        return page;
      }
    } catch {}
  }
  let target = null;
  try {
    target = await fetchJson(
      `${cdpHttp}/json/new?${encodeURIComponent(url)}`,
      { method: "PUT" }
    );
  } catch {
    const client = await browserClient(cdpHttp);
    try {
      const { targetId } = await client.send("Target.createTarget", { url });
      target = (await listPages(cdpHttp)).find((t) => t.id === targetId);
    } finally {
      client.close();
    }
  }
  if (!target?.webSocketDebuggerUrl) throw new Error(`Could not open tab for ${url}`);
  const page = await new CdpPage(target).connect();
  await sleep(1500);
  return page;
}

/**
 * Launch (or reconnect to) this profile's isolated Connect Chrome.
 * The launcher dir junctions to the real profile folder, so cookies,
 * extensions and settings are the real profile's; other profiles and
 * the main Chrome instance are untouched. The window is left open.
 * Returns { cdpHttp, reconnected }.
 */
export async function launchConnectChrome({
  chromeExe,
  launcherDir,
  profileDir,
  log = () => {},
  shouldStop = () => false,
}) {
  const portFile = path.join(launcherDir, "DevToolsActivePort");
  const readPort = () => {
    try {
      const [port] = fs.readFileSync(portFile, "utf8").trim().split("\n");
      return port?.trim() ? `http://127.0.0.1:${port.trim()}` : null;
    } catch {
      return null;
    }
  };
  const existing = readPort();
  if (existing) {
    try {
      await fetchJson(`${existing}/json/version`, {}, 2500);
      log(`Connect Chrome already open for this profile — reconnecting via ${existing}.`);
      return { cdpHttp: existing, reconnected: true };
    } catch {}
  }
  if (!chromeExe) throw new Error("Chrome executable not found.");
  log(`Launching Connect Chrome for profile ${profileDir}…`);
  const child = spawn(
    chromeExe,
    [
      `--user-data-dir=${launcherDir}`,
      `--profile-directory=${profileDir}`,
      "--remote-debugging-port=0",
      "--enable-unsafe-extension-debugging",
      "--no-first-run",
      "--no-default-browser-check",
      "--hide-crash-restore-bubble",
      "--disable-session-crashed-bubble",
      "--noerrdialogs",
      "about:blank",
    ],
    { detached: true, stdio: "ignore" }
  );
  child.unref();
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (shouldStop()) throw Object.assign(new Error("Connect stopped by user during Chrome launch."), { code: "stopped" });
    const cdpHttp = readPort();
    if (cdpHttp) {
      try {
        await fetchJson(`${cdpHttp}/json/version`, {}, 2500);
        log(`Connect Chrome ready (${cdpHttp}). Window will stay open.`);
        return { cdpHttp, reconnected: false };
      } catch {}
    }
    await sleep(750);
  }
  throw new Error(
    "Connect Chrome did not become ready in 60s. Common causes: this profile is still open in normal Chrome, antivirus scanning the profile, or a very heavy profile. Send the full log if it repeats."
  );
}

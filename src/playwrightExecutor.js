// Tier-0 deterministic executor: predictable browser operations with
// ZERO AI calls. Uses Playwright (playwright-core) connected over CDP
// to the SAME Chrome session Stagehand launched; if Playwright cannot
// connect, falls back to deterministic DOM operations via the Stagehand
// page's evaluate() — still no AI. Generic/reusable across websites:
// navigate, scroll, click known element, type/fill, wait, read DOM,
// screenshot. Element lookup: CSS selector, or role + accessible name
// (validated: element must exist, be visible, and name must match).

import { scrollMovement } from "./hybridLogic.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function connectPlaywright(cdpUrl, log = () => {}) {
  if (!cdpUrl) return null;
  try {
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(cdpUrl);
    const context = browser.contexts()[0];
    const page = context?.pages()[0] || (await context.newPage());
    log(`Playwright connected over CDP (${cdpUrl}) — same Chrome session as Stagehand.`);
    return { browser, context, page };
  } catch (e) {
    log(`Playwright CDP connect failed (${e.message}); Tier-0 will use deterministic DOM executor.`);
    return null;
  }
}

// DOM helpers run inside the page (shared by both paths).
const FIND_FN = `
  function findEl(selector, role, name) {
    const norm = (s) => (s || "").replace(/\\s+/g, " ").trim().toLowerCase();
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const st = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
    };
    if (selector) {
      const el = document.querySelector(selector);
      return el && visible(el) ? el : null;
    }
    const roleSel = {
      button: "button, [role=button], input[type=submit], input[type=button]",
      link: "a, [role=link]",
      textbox: "input:not([type=checkbox]):not([type=radio]):not([type=submit]), textarea, [role=textbox]",
      checkbox: "input[type=checkbox], [role=checkbox]",
      combobox: "select, [role=combobox]",
    }[String(role || "").toLowerCase()] ||
      "button, a, input, textarea, select, [role=button], [role=link]";
    const want = norm(name);
    const candidates = [...document.querySelectorAll(roleSel)].filter(visible);
    const labelOf = (el) => norm(
      el.getAttribute("aria-label") || el.innerText || el.value ||
      el.placeholder || el.name || el.id || "");
    return candidates.find((el) => labelOf(el) === want) ||
           candidates.find((el) => want && labelOf(el).includes(want)) || null;
  }
  function selectorFor(el) {
    if (!el) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const name = el.getAttribute("name");
    if (name) return el.tagName.toLowerCase() + "[name=\\"" + name + "\\"]";
    const aria = el.getAttribute("aria-label");
    if (aria) return el.tagName.toLowerCase() + "[aria-label=\\"" + aria.replace(/"/g, "") + "\\"]";
    return "";
  }
`;

export function createDeterministicExecutor({ page, pwPage = null, log = () => {} }) {
  const evalInPage = async (fnBody, arg) => {
    const target = pwPage || page;
    return target.evaluate(new Function("arg", `${FIND_FN}\nreturn (${fnBody})(arg);`), arg);
  };

  async function validate(action) {
    // Validation before cached-locator reuse: element exists, visible,
    // and (when name given) accessible name still matches.
    try {
      return await evalInPage(`({selector, role, name}) => {
        const el = findEl(selector, role, name);
        if (!el) return { ok: false };
        const label = (el.getAttribute("aria-label") || el.innerText || el.value || el.placeholder || "").replace(/\\s+/g," ").trim();
        if (name && label && !label.toLowerCase().includes(name.toLowerCase().slice(0, 40)) &&
            !name.toLowerCase().includes(label.toLowerCase().slice(0, 40)))
          return { ok: false, label };
        return { ok: true, label, selector: selectorFor(el) };
      }`, action);
    } catch { return { ok: false }; }
  }


  // Deterministic DOM probe for verification gates — no AI call.
  async function probe(verify = {}, action = {}) {
    try {
      const snap = await evalInPage(`({verify, action}) => {
        const text = (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 6000);
        let selectorExists = false, selectorVisible = false, selectorText = "", count = 0;
        if (verify.selector) {
          const els = [...document.querySelectorAll(verify.selector)];
          count = els.length;
          const el = els[0];
          if (el) { selectorExists = true; const r = el.getBoundingClientRect();
            selectorVisible = r.width > 0 && r.height > 0;
            selectorText = (el.innerText || el.value || "").replace(/\s+/g, " ").trim().slice(0, 500); }
        }
        // Input value: explicit selector, else role/name field, else
        // any visible textbox/contenteditable (composer regression:
        // empty composer must be detectable).
        let inputEl = verify.selector ? document.querySelector(verify.selector) : null;
        if (!inputEl || !("value" in inputEl)) inputEl = findEl(action.selector, action.role, action.name);
        if (!inputEl) inputEl = [...document.querySelectorAll("textarea, input:not([type=hidden]), [contenteditable=true]")]
          .find((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; }) || null;
        const inputValue = inputEl ? (inputEl.value ?? inputEl.innerText ?? "") : "";
        const submitBtn = [...document.querySelectorAll("button, [role=button], input[type=submit]")]
          .find((e) => /post|submit|publish|send|share|save|create/i.test(
            (e.getAttribute("aria-label") || "") + " " + (e.innerText || e.value || "")));
        // Visible-content sample: text of elements actually in the
        // viewport. Unlike body text (header never changes), this
        // changes when a scroll really moves the view.
        const visibleText = (() => {
          const seen = new Set(); const parts = [];
          for (const fx of [0.25, 0.5, 0.75]) for (const fy of [0.2, 0.5, 0.8]) {
            let el = document.elementFromPoint(innerWidth * fx, innerHeight * fy);
            for (let d = 0; el && d < 4 && !(el.innerText || "").trim(); d++) el = el.parentElement;
            const t = (el?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120);
            if (t && !seen.has(t)) { seen.add(t); parts.push(t); }
          }
          return parts.join(" | ").slice(0, 600);
        })();
        const docEl = document.documentElement;
        return { url: location.href, title: document.title, text, visibleText,
          scrollY: window.scrollY || docEl.scrollTop || 0,
          maxScroll: Math.max(0, (docEl.scrollHeight || 0) - innerHeight),
          viewportHeight: innerHeight,
          selectorExists, selectorVisible, selectorText, count,
          inputValue: String(inputValue), submitDisabled: !!(submitBtn && (submitBtn.disabled || submitBtn.getAttribute("aria-disabled") === "true")) };
      }`, { verify, action });
      return snap || { url: "", text: "" };
    } catch { return { url: "", text: "" }; }
  }

  // Poll a condition instead of sleeping a fixed time: returns as
  // soon as fn() is truthy, or after timeoutMs (last value).
  async function pollUntil(fn, timeoutMs = 1500, intervalMs = 100) {
    const deadline = Date.now() + timeoutMs;
    let last = await fn().catch(() => null);
    while (!last && Date.now() < deadline) {
      await sleep(intervalMs);
      last = await fn().catch(() => null);
    }
    return last;
  }

  async function scrollSnapshot() {
    const p = await probe({}, {});
    return { scrollY: p.scrollY || 0, visibleText: p.visibleText || "",
      maxScroll: p.maxScroll || 0, viewportHeight: p.viewportHeight || 0, url: p.url || "" };
  }

  // Wait (polling) until the scroll position/visible content moves.
  async function waitForScrollMovement(before, direction, timeoutMs = 900) {
    let after = await scrollSnapshot();
    const deadline = Date.now() + timeoutMs;
    while (!scrollMovement(before, after, direction).moved && Date.now() < deadline) {
      await sleep(100);
      after = await scrollSnapshot();
    }
    return after;
  }

  async function execute(action) {
    switch (action.type) {
      case "navigate": {
        // chrome-extension:// popup pages are legitimate Tier-0
        // navigations over CDP (old automation opened the PIA popup
        // exactly this way); rejecting them wasted a Tier-1 AI repair
        // call on every VPN task. chrome:// pages likewise.
        if (!/^(https?|chrome-extension|chrome):\/\//i.test(action.url))
          throw new Error(`Invalid URL: ${action.url}`);
        const target = pwPage || page;
        // Navigation errors FAIL the action. Previously goto errors
        // were swallowed as a "note" and marked ✓ — a hallucinated
        // extension URL (ERR_BLOCKED_BY_CLIENT) looked successful
        // and the next click silently did nothing (2026-12-25).
        let navError = null;
        await target.goto(action.url).catch((e) => { navError = e; });
        // goto already waits for load; poll briefly for body content
        // instead of a fixed 1200ms sleep on every navigation.
        const probe = await pollUntil(async () => {
          const p = await target.evaluate(() => ({
            url: location.href,
            text: (document.body?.innerText || "").slice(0, 300),
          })).catch(() => null);
          return p && (p.text.trim() || /^chrome(-extension)?:/i.test(p.url)) ? p : null;
        }, 1500) || await target.evaluate(() => ({
          url: location.href,
          text: (document.body?.innerText || "").slice(0, 300),
        })).catch(() => null);
        const blocked =
          (navError && /ERR_|net::/i.test(navError.message || "")) ||
          /^chrome-error:/i.test(probe?.url || "") ||
          /ERR_BLOCKED_BY_CLIENT|ERR_NAME_NOT_RESOLVED|is blocked/i.test(probe?.text || "");
        if (blocked)
          throw new Error(
            `Navigation failed: ${action.url}` +
            (navError ? ` (${String(navError.message).split("\n")[0]})` : "") +
            ` — page did not load (landed on ${probe?.url || "?"}).`);
        if (navError) log(`Navigation note: ${navError.message}`);
        // Extension pages: landed URL must be the requested extension.
        if (/^chrome-extension:\/\//i.test(action.url) && probe?.url &&
            !probe.url.toLowerCase().startsWith(action.url.toLowerCase().split("/").slice(0, 3).join("/")))
          throw new Error(`Navigation failed: requested ${action.url} but landed on ${probe.url}`);
        return { ok: true };
      }
      case "scroll": {
        // Verified scroll: snapshot before, try window scroll, then
        // the main scrollable container, then a real mouse wheel
        // over the content area. Success ONLY if position/visible
        // content actually moved — previously scrollBy returned ok
        // unconditionally even when nothing moved (2026-12-29).
        const direction = action.direction === "up" ? "up" : "down";
        const dy = (direction === "up" ? -1 : 1) * (action.amount || 600);
        const before = await scrollSnapshot();
        log(`[Tier0] scroll ${direction} ${Math.abs(dy)}px: before scrollY=${before.scrollY} maxScroll=${before.maxScroll} url=${before.url}`);
        let after = before, method = "";
        const attempts = [
          ["window.scrollBy", async () => {
            await evalInPage(`({dy}) => { window.scrollBy({top: dy, behavior: "instant"}); return true; }`, { dy });
          }],
          ["scrollable-container", async () => {
            await evalInPage(`({dy}) => {
              const els = [...document.querySelectorAll("*")].filter((el) => {
                const st = getComputedStyle(el);
                return el.scrollHeight > el.clientHeight + 50 &&
                  /(auto|scroll)/.test(st.overflowY) && el.clientHeight > innerHeight * 0.4;
              }).sort((a, b) => b.clientHeight - a.clientHeight);
              if (els[0]) { els[0].scrollBy({top: dy, behavior: "instant"}); return true; }
              return false;
            }`, { dy });
          }],
          ["mouse-wheel", async () => {
            if (!pwPage?.mouse) throw new Error("no Playwright page for mouse wheel");
            const vp = pwPage.viewportSize?.() || { width: 1280, height: 800 };
            await pwPage.mouse.move(Math.floor(vp.width / 2), Math.floor(vp.height / 2));
            await pwPage.mouse.wheel(0, dy);
          }],
        ];
        for (const [name, attempt] of attempts) {
          try { await attempt(); } catch (e) {
            log(`[Tier0] scroll attempt ${name} unavailable: ${e.message}`);
            continue;
          }
          after = await waitForScrollMovement(before, direction);
          if (scrollMovement(before, after, direction).moved) { method = name; break; }
          log(`[Tier0] scroll attempt ${name}: no movement (scrollY=${after.scrollY}), trying next method…`);
        }
        const m = scrollMovement(before, after, direction);
        log(`[Tier0] scroll ${direction}: ${before.scrollY} -> ${after.scrollY} (delta ${m.delta}${method ? `, via ${method}` : ""}${m.contentMoved ? ", visible content changed" : ""})`);
        if (!m.moved) {
          const atEdge = direction === "down"
            ? before.maxScroll > 0 && before.scrollY >= before.maxScroll - 2
            : before.scrollY <= 2;
          throw new Error(
            `Scroll did not move: scrollY ${before.scrollY} -> ${after.scrollY} ` +
            `(maxScroll=${before.maxScroll}, url=${before.url})` +
            (atEdge ? ` — already at the ${direction === "down" ? "bottom" : "top"} of the page.` :
              before.maxScroll === 0 ? " — page has no scrollable height (content fits viewport or inner container)." :
              " — window, container and mouse-wheel attempts all failed to move it."));
        }
        return { ok: true, data: `scrolled ${direction}: ${before.scrollY} -> ${after.scrollY}` };
      }
      case "wait":
        await sleep(action.ms || 1000);
        return { ok: true };
      case "click": {
        const v = await validate(action);
        if (!v.ok) throw new Error(`Element not found/changed: ${action.role} "${action.name}" ${action.selector}`);
        if (pwPage && v.selector) {
          await pwPage.click(v.selector, { timeout: 5000 });
        } else {
          await evalInPage(`(a) => { const el = findEl(a.selector, a.role, a.name);
            el.scrollIntoView({block:"center"}); el.click(); return true; }`, action);
        }
        // Settle on readyState instead of a fixed 900ms sleep.
        await pollUntil(() => evalInPage(`() => document.readyState === "complete"`, {}), 900);
        return { ok: true, selector: v.selector };
      }
      case "type": {
        const v = await validate(action);
        if (!v.ok) throw new Error(`Field not found/changed: ${action.role} "${action.name}" ${action.selector}`);
        if (pwPage && v.selector) {
          await pwPage.fill(v.selector, action.value, { timeout: 5000 });
        } else {
          await evalInPage(`(a) => { const el = findEl(a.selector, a.role, a.name);
            el.scrollIntoView({block:"center"}); el.focus();
            const setter = Object.getOwnPropertyDescriptor(
              el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")?.set;
            if (setter) setter.call(el, a.value); else el.value = a.value;
            el.dispatchEvent(new Event("input", {bubbles:true}));
            el.dispatchEvent(new Event("change", {bubbles:true}));
            return true; }`, action);
        }
        await pollUntil(async () => {
          const p = await probe({}, action);
          return String(p.inputValue ?? "") === String(action.value ?? "");
        }, 500);
        return { ok: true, selector: v.selector };
      }
      case "read": {
        const text = await evalInPage(`({selector}) => {
          const el = selector ? document.querySelector(selector) : document.body;
          return (el?.innerText || "").replace(/\\s+/g, " ").slice(0, 4000);
        }`, action);
        return { ok: true, data: text };
      }
      case "screenshot": {
        const target = pwPage || page;
        if (target.screenshot) await target.screenshot({ type: "png" }).catch(() => null);
        return { ok: true, data: "screenshot taken (not analyzed — no AI call)" };
      }
      default:
        throw new Error(`Tier-0 cannot execute: ${action.type}`);
    }
  }
  return { execute, validate, probe };
}

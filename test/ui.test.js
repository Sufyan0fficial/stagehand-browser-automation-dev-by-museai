// UI changes 2026-12-31: row-click selection toggle (buttons / VPN
// dropdown / inputs excluded), selected-row highlight, Edit button
// and edit panel removed. Renderer is a plain script (no DOM in
// tests), so these pin the source contract.
import { test } from "node:test";
import assert from "node:assert";
import fs from "node:fs";

const renderer = fs.readFileSync(new URL("../src/renderer/renderer.js", import.meta.url), "utf8");
const styles = fs.readFileSync(new URL("../src/renderer/styles.css", import.meta.url), "utf8");

test("row click toggles selection, interactive elements excluded", () => {
  assert.match(renderer, /row\.onclick = \(event\) => \{/);
  assert.match(renderer, /event\.target\.closest\("button, select, input, textarea, a, label"\)/);
  assert.match(renderer, /selectedDirs\.delete\(p\.dir\)/);
  assert.match(renderer, /check\.checked = selectedDirs\.has\(p\.dir\)/);
  assert.match(renderer, /row\.classList\.toggle\("selected", check\.checked\)/);
});

test("selected row has a visible highlight style", () => {
  assert.match(styles, /\.row\.selected \{[^}]*background:/);
  assert.match(styles, /\.row\.selectable \{ cursor: pointer; \}/);
});

test("no Edit button or edit panel in renderer", () => {
  assert.doesNotMatch(renderer, /editBtn|editPanel|expandedDirs/);
  assert.doesNotMatch(renderer, /"Edit"/);
  assert.doesNotMatch(styles, /\.edit-panel/);
  // VPN location dropdown stays in the row.
  assert.match(renderer, /vpnSelect\.className = "vpn-location"/);
  assert.match(renderer, /row\.append\(openBtn, closeBtn, vpnSelect, connectBtn, removeBtn\)/);
});

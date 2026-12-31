// Chrome profile portal: Open (disabled "Opened" while open), Close
// (only that profile's window; enabled whenever it is open, Connect
// aside), Batch Open/Close, Remove (portal-only), Removed tab +
// Recover, per-profile location / primary location / note fields.
let profiles = [];
let removedProfiles = [];
let tab = "profiles";
let connectingDirs = [];
let connectRunningDir = null;
let piaLocationGroups = [];
let piaCredentialsLoaded = false;
const openingDirs = new Set();
const closingDirs = new Set();
// Batch selection: module-level Set so polling refreshes / re-renders
// never lose checkboxes. Pruned on refresh to profiles still listed
// (removed profiles are excluded from batch).
const selectedDirs = new Set();
let shownDirs = []; // dirs currently shown after the search filter
let batchRunning = null; // "open" | "close" | null
const justOpenedDirs = new Map();
const expandedDirs = new Set();

const $ = (id) => document.getElementById(id);
const listEl = $("list"), metaEl = $("meta"), searchEl = $("search");
const tabProfiles = $("tab-profiles"), tabRemoved = $("tab-removed");
const removedCountEl = $("removed-count");
const logEl = $("app-log");

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function appendLog(line) {
  logEl.classList.remove("hidden");
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

// Close result banner above the profile list. The log panel is below
// the fold, so a failure logged only there read as a silent no-op
// (2026-12-31 live report); the result must show where he clicked.
function showCloseStatus(kind, text) {
  const banner = $("close-status");
  banner.className = `close-status ${kind}`;
  banner.textContent = text;
}

// Batch bar: Select all (respects search filter) / Clear / count /
// Batch Open / Batch Close / Stop. Visible above the list, no
// scrolling needed. Hidden on the Removed tab (removed profiles are
// excluded from batch).
function updateBatchBar() {
  const bar = $("batch-bar");
  if (!bar) return;
  bar.classList.toggle("hidden", tab !== "profiles");
  $("batch-count").textContent = `${selectedDirs.size} selected`;
  const none = selectedDirs.size === 0;
  $("batch-open").disabled = none || !!batchRunning;
  $("batch-close").disabled = none || !!batchRunning;
  $("batch-open").textContent = batchRunning === "open" ? "Opening…" : "Batch Open";
  $("batch-close").textContent = batchRunning === "close" ? "Closing…" : "Batch Close";
  $("batch-select-all").disabled = !!batchRunning;
  $("batch-clear").disabled = none || !!batchRunning;
  $("batch-stop").classList.toggle("hidden", !batchRunning);
}

async function runBatch(kind) {
  if (batchRunning || !selectedDirs.size) return;
  batchRunning = kind;
  updateBatchBar();
  render();
  showCloseStatus("pending",
    `Batch ${kind === "open" ? "Open" : "Close"}: ${selectedDirs.size} selected profile(s)…`);
  try {
    const res = kind === "open"
      ? await window.api.batchOpen({ profileDirs: [...selectedDirs] })
      : await window.api.batchClose({ profileDirs: [...selectedDirs] });
    if (res.summary) {
      const diag = kind === "close" && res.diagnosticsPath && (res.failed?.length)
        ? ` Diagnostics file: ${res.diagnosticsPath} — send this file if it still fails.`
        : "";
      showCloseStatus(res.ok ? "ok" : "error", `${res.ok ? "✓ " : "✗ "}${res.summary}${diag}`);
      appendLog(res.summary);
      if (kind === "open") {
        for (const dir of res.opened || []) justOpenedDirs.set(dir, Date.now());
      } else {
        for (const dir of res.closed || []) justOpenedDirs.delete(dir);
      }
    } else {
      showCloseStatus("error", `✗ Batch ${kind}: ${res.message || "failed"}`);
      appendLog(`✗ Batch ${kind}: ${res.message || "failed"}`);
    }
  } catch (e) {
    showCloseStatus("error", `✗ Batch ${kind}: ${e.message || e}`);
    appendLog(`✗ Batch ${kind}: ${e.message || e}`);
  } finally {
    batchRunning = null;
    lastSignature = "";
    updateBatchBar();
    render();
    await refresh();
  }
}

function fieldsSummary(p) {
  const f = p.fields || {};
  const bits = [];
  if (f.location) bits.push(`📍 ${f.location}${f.primaryLocation ? " (primary)" : ""}`);
  else if (f.primaryLocation) bits.push("📍 primary location");
  if (p.vpnLocation) bits.push(`VPN: ${p.vpnLocation}`);
  if (f.note) bits.push(f.note);
  return bits.join(" · ");
}

function editPanel(p) {
  const f = p.fields || {};
  const panel = el("div", "edit-panel");

  const loc = document.createElement("input");
  loc.type = "text"; loc.placeholder = "Location (type manually)";
  loc.value = f.location || "";
  const primaryWrap = el("label", "check");
  const primary = document.createElement("input");
  primary.type = "checkbox"; primary.checked = !!f.primaryLocation;
  primaryWrap.append(primary, document.createTextNode(" Primary location"));
  const note = document.createElement("input");
  note.type = "text"; note.placeholder = "Note";
  note.value = f.note || "";

  const save = el("button", "open", "Save");
  const status = el("span", "muted small");
  save.onclick = async () => {
    await window.api.saveProfileFields({
      profileDir: p.dir,
      fields: {
        location: loc.value,
        primaryLocation: primary.checked,
        note: note.value,
      },
    });
    status.textContent = "Saved ✓";
    lastSignature = "";
    await refresh();
  };
  const row1 = el("div", "settings-row");
  row1.append(loc, primaryWrap);
  const row2 = el("div", "settings-row");
  row2.append(note, save, status);
  panel.append(row1, row2);
  return panel;
}

function profileRow(p) {
  const wrap = el("div", "row-wrap");
  const row = el("div", "row");
  if (tab === "profiles") {
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "batch-check";
    check.checked = selectedDirs.has(p.dir);
    check.disabled = !!batchRunning;
    check.title = `Select ${p.name} for Batch Open / Batch Close`;
    check.onchange = () => {
      if (check.checked) selectedDirs.add(p.dir);
      else selectedDirs.delete(p.dir);
      updateBatchBar();
    };
    row.append(check);
  }
  const info = el("div", "info");
  info.append(
    el("div", "name", p.name),
    el("div", "muted small", [p.email, p.dir].filter(Boolean).join(" · ")),
    el("div", "muted small", fieldsSummary(p))
  );
  row.append(info);

  if (tab === "profiles") {
    const isOpen = p.open || Date.now() - (justOpenedDirs.get(p.dir) || 0) < 20000;
    const openBtn = el("button", "open");
    openBtn.dataset.dir = p.dir;
    if (openingDirs.has(p.dir)) { openBtn.textContent = "Opening…"; openBtn.disabled = true; }
    else if (isOpen) {
      openBtn.textContent = "Opened"; openBtn.disabled = true;
      openBtn.title = "This Chrome profile is already open";
    } else {
      openBtn.textContent = "Open";
      if (batchRunning) {
        openBtn.disabled = true;
        openBtn.title = `Batch ${batchRunning} in progress — wait for it to finish`;
      }
    }
    openBtn.onclick = async () => {
      openingDirs.add(p.dir); render();
      const res = await window.api.openProfile({ profileDir: p.dir });
      openingDirs.delete(p.dir);
      if (res.ok) { justOpenedDirs.set(p.dir, Date.now()); render(); refresh(); }
      else {
        render();
        const btn = listEl.querySelector(`button.open[data-dir="${CSS.escape(p.dir)}"]`);
        if (btn) { btn.textContent = "Failed"; btn.title = res.error || ""; setTimeout(render, 2000); }
      }
    };

    // Close: enabled for every detected-open profile except while its
    // Connect runs (main decides closeable; the hint explains the method,
    // e.g. closing only this profile's window in shared main Chrome).
    const closeBtn = el("button", "close-profile");
    closeBtn.dataset.dir = p.dir;
    if (closingDirs.has(p.dir)) {
      closeBtn.textContent = "Closing…"; closeBtn.disabled = true;
    } else {
      closeBtn.textContent = "Close";
      closeBtn.disabled = !(p.open && p.closeable) || !!batchRunning;
      closeBtn.title = batchRunning
        ? `Batch ${batchRunning} in progress — wait for it to finish`
        : p.open
          ? (p.closeHint || "Close this profile")
          : "Profile is not open";
    }
    closeBtn.onclick = async () => {
      // Per-row state only: this row shows Closing…; other rows keep
      // their own state. Main ignores a second close while one is in
      // flight (logged there), and finally guarantees this row's
      // button resets even if the IPC call itself throws.
      closingDirs.add(p.dir); render();
      showCloseStatus("pending", `Closing ${p.name} (${p.dir})…`);
      try {
        const res = await window.api.closeProfile({ profileDir: p.dir });
        if (res.ok) {
          justOpenedDirs.delete(p.dir);
          showCloseStatus("ok", `✓ ${p.name} closed and verified. Other profiles untouched.`);
        } else {
          const diag = res.diagnosticsPath
            ? ` Diagnostics file: ${res.diagnosticsPath} — send this file if it still fails.`
            : "";
          showCloseStatus("error", `✗ ${p.name}: ${res.message || "close failed"}${diag}`);
          if (res.code !== "close-in-progress") {
            appendLog(`✗ Close ${p.name} (${p.dir}): ${res.message || "failed"}`);
          }
        }
      } catch (e) {
        showCloseStatus("error", `✗ ${p.name}: ${e.message || e}`);
        appendLog(`✗ Close ${p.name} (${p.dir}): ${e.message || e}`);
      } finally {
        closingDirs.delete(p.dir);
        lastSignature = "";
        render();
        await refresh();
      }
    };

    // VPN location dropdown: ONLY the PIA extension's own locations,
    // grouped by country. Saved per profile on change.
    const vpnSelect = document.createElement("select");
    vpnSelect.className = "vpn-location";
    vpnSelect.title = `VPN location for ${p.name} (PIA extension locations)`;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "VPN location…";
    vpnSelect.append(placeholder);
    for (const group of piaLocationGroups) {
      const og = document.createElement("optgroup");
      og.label = group.country;
      for (const loc of group.locations) {
        const o = document.createElement("option");
        o.value = loc;
        o.textContent = loc;
        og.append(o);
      }
      vpnSelect.append(og);
    }
    vpnSelect.value = p.vpnLocation || "";
    vpnSelect.disabled = connectRunningDir === p.dir || !!batchRunning;
    vpnSelect.onchange = async () => {
      if (!vpnSelect.value) return;
      const res = await window.api.saveVpnLocation(
        { profileDir: p.dir, location: vpnSelect.value });
      if (res.ok) {
        p.vpnLocation = res.vpnLocation;
        appendLog(`VPN location for ${p.name}: ${res.vpnLocation} (saved)`);
      } else {
        showCloseStatus("error", `✗ ${res.error || "Could not save VPN location"}`);
      }
      lastSignature = "";
      await refresh();
    };

    const connectBtn = el("button", "connect",
      connectRunningDir === p.dir ? "Connecting…" : "Connect");
    connectBtn.disabled = !!connectRunningDir || !!batchRunning;
    connectBtn.title = "1) Location site setting Block  2) PIA login + connect to selected VPN location + verify  3) Muse extension add + login";
    connectBtn.onclick = async () => {
      if (!vpnSelect.value) {
        showCloseStatus("error", `✗ ${p.name}: pehle VPN location select karo.`);
        vpnSelect.focus();
        return;
      }
      connectRunningDir = p.dir;
      connectingDirs = [p.dir];
      $("connect-controls").classList.remove("hidden");
      $("resume-connect").classList.add("hidden");
      $("connect-status").textContent = `Connecting ${p.name}…`;
      showCloseStatus("pending", `Connect ${p.name}: location off → PIA ${vpnSelect.value} → Muse…`);
      appendLog(`▶ Connect ${p.name} (${p.dir}) → ${vpnSelect.value}`);
      render();
      try {
        const res = await window.api.connectProfile(
          { profileDir: p.dir, location: vpnSelect.value });
        showCloseStatus(res.ok ? "ok" : "error",
          `${res.ok ? "✓" : "✗"} ${p.name}: ${res.summary || res.status || "Connect finished"}`);
        appendLog(`■ Connect ${p.name}: ${res.summary || res.status}`);
        if (res.ok) justOpenedDirs.set(p.dir, Date.now());
      } catch (e) {
        showCloseStatus("error", `✗ ${p.name}: ${e.message || e}`);
        appendLog(`✗ Connect ${p.name}: ${e.message || e}`);
      } finally {
        connectRunningDir = null;
        connectingDirs = [];
        $("connect-controls").classList.add("hidden");
        lastSignature = "";
        render();
        await refresh();
      }
    };

    const editBtn = el("button", "remove",
      expandedDirs.has(p.dir) ? "Done" : "Edit");
    editBtn.title = "Location, primary location, note";
    editBtn.onclick = () => {
      expandedDirs.has(p.dir) ? expandedDirs.delete(p.dir) : expandedDirs.add(p.dir);
      render();
    };

    const removeBtn = el("button", "remove", "Remove");
    removeBtn.title = "Remove from this list only — does not delete the Chrome profile";
    removeBtn.onclick = async () => {
      await window.api.removeProfile({ profileDir: p.dir });
      lastSignature = "";
      await refresh();
    };

    row.append(openBtn, closeBtn, vpnSelect, connectBtn, editBtn, removeBtn);
    wrap.append(row);
    if (expandedDirs.has(p.dir)) wrap.append(editPanel(p));
  } else {
    const recoverBtn = el("button", "open", "Recover");
    recoverBtn.title = "Bring this profile back to the main list";
    recoverBtn.onclick = async () => {
      await window.api.restoreProfile({ profileDir: p.dir });
      lastSignature = "";
      await refresh();
    };
    row.append(recoverBtn);
    wrap.append(row);
  }
  return wrap;
}

function render() {
  tabProfiles.classList.toggle("active", tab === "profiles");
  tabRemoved.classList.toggle("active", tab === "removed");
  removedCountEl.textContent = removedProfiles.length ? `(${removedProfiles.length})` : "";
  const source = tab === "profiles" ? profiles : removedProfiles;
  metaEl.textContent = tab === "profiles"
    ? `${profiles.length} profile(s)`
    : `${removedProfiles.length} removed profile(s) — recover any of them back to the main list.`;
  const q = searchEl.value.trim().toLowerCase();
  const shown = source.filter((p) =>
    !q || p.name.toLowerCase().includes(q) ||
    (p.email || "").toLowerCase().includes(q) ||
    p.dir.toLowerCase().includes(q) ||
    (p.fields?.location || "").toLowerCase().includes(q) ||
    (p.fields?.note || "").toLowerCase().includes(q));
  shownDirs = shown.map((p) => p.dir);
  updateBatchBar();
  listEl.innerHTML = "";
  if (!shown.length) {
    listEl.innerHTML = `<p class="muted">${tab === "removed" ? "No removed profiles." : "No profiles to show."}</p>`;
    return;
  }
  for (const p of shown) listEl.append(profileRow(p));
}


let lastSignature = "";
async function refresh() {
  const state = await window.api.getState();
  profiles = state.profiles;
  removedProfiles = state.removedProfiles;
  connectingDirs = state.connectingDirs || [];
  if (!connectRunningDir) connectRunningDir = state.connectRunningDir || null;
  piaLocationGroups = state.piaLocationGroups || piaLocationGroups;
  if (!piaCredentialsLoaded && state.piaCredentials) {
    piaCredentialsLoaded = true;
    $("pia-username").value = state.piaCredentials.username || "";
    $("pia-credentials-status").textContent = state.piaCredentials.hasPassword
      ? `PIA credentials saved ✓ (${state.piaCredentials.passwordHint})`
      : "PIA credentials not saved yet";
  }
  const listedDirs = new Set(profiles.map((p) => p.dir));
  for (const dir of [...selectedDirs]) {
    if (!listedDirs.has(dir)) selectedDirs.delete(dir);
  }
  const signature = JSON.stringify(
    [...profiles, ...removedProfiles].map((p) =>
      [p.dir, p.name, !!p.open, p.openKind, !!p.closeable, p.fields, p.vpnLocation, connectingDirs, connectRunningDir])
  );
  const editing = document.activeElement?.closest?.(".edit-panel, #connect-panel");
  if (signature !== lastSignature && !editing) {
    lastSignature = signature;
    render();
  }
}

window.api.onLog(({ line }) => appendLog(line));

$("save-pia-credentials").onclick = async () => {
  const username = $("pia-username").value.trim();
  const password = $("pia-password").value;
  if (!username || !password) {
    $("pia-credentials-status").textContent = "Username aur password dono likho.";
    return;
  }
  const res = await window.api.savePiaCredentials({ username, password });
  $("pia-password").value = "";
  $("pia-credentials-status").textContent =
    `PIA credentials saved ✓ (${res.piaCredentials.passwordHint})`;
  appendLog("PIA credentials saved (password encrypted).");
};
$("clear-pia-credentials").onclick = async () => {
  await window.api.clearPiaCredentials();
  $("pia-username").value = "";
  $("pia-password").value = "";
  $("pia-credentials-status").textContent = "PIA credentials cleared.";
  appendLog("PIA credentials cleared.");
};
$("stop-connect").onclick = async () => {
  await window.api.stopConnect();
  appendLog("⏹ Connect stop requested.");
  showCloseStatus("pending", "Stopping Connect…");
};
$("resume-connect").onclick = async () => {
  await window.api.resumeConnect();
  $("resume-connect").classList.add("hidden");
  appendLog("▶ Resume clicked — re-checking manual step.");
};
window.api.onConnectProgress(({ text, paused }) => {
  if (connectRunningDir) {
    showCloseStatus("pending", text);
    $("connect-status").textContent = text;
    $("resume-connect").classList.toggle("hidden", !paused);
  }
});

$("batch-select-all").onclick = () => {
  // Respects the current search filter: only shown profiles.
  for (const dir of shownDirs) selectedDirs.add(dir);
  updateBatchBar();
  render();
};
$("batch-clear").onclick = () => {
  selectedDirs.clear();
  updateBatchBar();
  render();
};
$("batch-open").onclick = () => runBatch("open");
$("batch-close").onclick = () => runBatch("close");
$("batch-stop").onclick = async () => {
  await window.api.batchStop();
  showCloseStatus("pending", "Stopping batch after the current profile finishes…");
  appendLog("⏹ Batch stop requested — takes effect after the current profile finishes.");
};
window.api.onBatchProgress(({ text }) => {
  if (batchRunning) showCloseStatus("pending", text);
});

tabProfiles.onclick = () => { tab = "profiles"; render(); };
tabRemoved.onclick = () => { tab = "removed"; render(); };
searchEl.addEventListener("input", render);

refresh();
setInterval(refresh, 4000);

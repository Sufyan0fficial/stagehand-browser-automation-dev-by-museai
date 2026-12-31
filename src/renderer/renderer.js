// Chrome profile portal + AI task agent.
// Profiles: Open (disabled "Opened" while open), Close (only that
// profile's window; enabled whenever it is open, agent run aside),
// Remove (portal-only), Removed tab + Recover. Agent: global instruction, optional per-profile
// instruction (wins over global), per-profile location / primary
// location / note fields, Run Agent with live log, stop/resume. No approval prompts — assigned task has full approval.
let profiles = [];
let removedProfiles = [];
let tab = "profiles";
let agentRunningDir = null;
let agentRunningDirs = [];
let agentQueuedDirs = [];
let agentPaused = false;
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
const logEl = $("agent-log");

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
  if (f.note) bits.push(f.note);
  bits.push(
    p.instructionSource === "profile" ? "Instruction: per-profile"
    : p.instructionSource === "global" ? "Instruction: global"
    : "Instruction: none set"
  );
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
  const instr = document.createElement("textarea");
  instr.rows = 3;
  instr.placeholder = "Per-profile instruction (optional — overrides global for this profile)";
  instr.value = f.instruction || "";

  const save = el("button", "open", "Save");
  const status = el("span", "muted small");
  save.onclick = async () => {
    await window.api.saveProfileFields({
      profileDir: p.dir,
      fields: {
        location: loc.value,
        primaryLocation: primary.checked,
        note: note.value,
        instruction: instr.value,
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
  panel.append(row1, row2, instr);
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
    // agent runs (main decides closeable; the hint explains the method,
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

    const runBtn = el("button", "agent",
      agentRunningDir === p.dir ? "Agent Running…" : "Run Agent");
    runBtn.disabled = agentRunningDir === p.dir;
    runBtn.title = "Run the AI agent in this profile with its instruction";
    runBtn.onclick = async () => {
      logEl.textContent = "";
      appendLog(`▶ Agent starting on ${p.name} (${p.dir})`);
      $("agent-controls").classList.remove("hidden");
      $("agent-status").textContent = `Running on ${p.name}…`;
      const res = await window.api.runAgent({ profileDir: p.dir });
      if (!res.ok && res.error) appendLog(`✗ ${res.error}`);
      $("agent-controls").classList.add("hidden");
      lastSignature = "";
      await refresh();
    };

    const editBtn = el("button", "remove",
      expandedDirs.has(p.dir) ? "Done" : "Edit");
    editBtn.title = "Location, primary location, note, per-profile instruction";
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

    row.append(openBtn, closeBtn, runBtn, editBtn, removeBtn);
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

function renderHistory(history) {
  const wrap = $("history");
  wrap.innerHTML = "";
  if (!history?.length) { wrap.append(el("p", "muted small", "No runs yet.")); return; }
  for (const h of history) {
    const item = el("div", "history-item");
    item.append(el("div", "small",
      `${new Date(h.at).toLocaleString()} · ${h.profileName} · ${h.status} · ${h.source} instruction`));
    if (h.summary) item.append(el("div", "muted small", h.summary));
    if (h.usage) item.append(el("div", "muted small",
      `API calls: ${h.usage.calls} · Tier0 free actions: ${h.usage.tier0Actions}`));
    if (h.output) {
      const pre = el("pre", "log", h.output);
      item.append(pre);
    }
    wrap.append(item);
  }
}


function renderWorkflows(workflows, stats) {
  const wrap = $("workflows");
  if (!wrap) return;
  $("cache-stats").textContent = stats
    ? `locator cache: ${stats.total} (${stats.confirmed} confirmed, ${stats.trial} trial)`
    : "";
  wrap.innerHTML = "";
  if (!workflows?.length) {
    wrap.append(el("p", "muted small", "No workflows yet — pehla successful task auto-record ho jayega."));
    return;
  }
  for (const w of workflows) {
    const item = el("div", "history-item");
    item.append(el("div", "small",
      `${w.name} · ${w.actions} actions · replays: ${w.replays}` +
      (w.variables?.length ? ` · variables: ${w.variables.join(", ")}` : "")));
    const row = el("div", "settings-row");
    const sel = document.createElement("select");
    for (const p of profiles) {
      const o = document.createElement("option");
      o.value = p.dir; o.textContent = p.name;
      sel.append(o);
    }
    const vars = document.createElement("input");
    vars.type = "text"; vars.placeholder = 'variables JSON (optional)';
    const replay = el("button", "agent", "Replay (0 AI)");
    replay.onclick = async () => {
      let variables = {};
      try { variables = vars.value.trim() ? JSON.parse(vars.value) : {}; }
      catch { appendLog("✗ Variables JSON invalid hai."); return; }
      logEl.textContent = "";
      appendLog(`▶ Replaying "${w.name}" on ${sel.selectedOptions[0]?.textContent}…`);
      $("agent-controls").classList.remove("hidden");
      const res = await window.api.replayWorkflow(
        { workflowId: w.id, profileDir: sel.value, variables });
      if (!res.ok && res.error) appendLog(`✗ ${res.error}`);
      $("agent-controls").classList.add("hidden");
      lastSignature = ""; await refresh();
    };
    const del = el("button", "remove", "Delete");
    del.onclick = async () => {
      await window.api.deleteWorkflow({ workflowId: w.id });
      lastSignature = ""; await refresh();
    };
    row.append(sel, vars, replay, del);
    item.append(row);
    wrap.append(item);
  }
}
$("clear-cache").onclick = async () => {
  await window.api.clearLocatorCache();
  appendLog("Locator cache cleared (global).");
  lastSignature = ""; await refresh();
};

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


// Gemini model dropdown: optgroups by category (free-friendly first),
// plus a Custom option that reveals a free-text model id field.
function buildModelDropdown(groups, selected) {
  const sel = $("gemini-model");
  sel.innerHTML = "";
  const known = new Set();
  for (const g of groups || []) {
    const og = document.createElement("optgroup");
    og.label = g.label;
    for (const m of g.models) {
      known.add(m.id);
      const o = document.createElement("option");
      o.value = m.id;
      o.textContent = m.label;
      og.append(o);
    }
    sel.append(og);
  }
  const custom = document.createElement("option");
  custom.value = "__custom__";
  custom.textContent = "Custom model id…";
  sel.append(custom);
  if (selected && known.has(selected)) {
    sel.value = selected;
    $("gemini-model-custom").classList.add("hidden");
  } else if (selected) {
    sel.value = "__custom__";
    $("gemini-model-custom").value = selected;
    $("gemini-model-custom").classList.remove("hidden");
  }
  updateModelHint();
}
// Warn when the selected model has low/no free quota (e.g. an old saved
// gemini-2.5-flash-lite = only 20/day) and point to the 500/day models.
function updateModelHint() {
  const hint = $("model-hint");
  if (!hint) return;
  const model = selectedModel();
  const lowQuota = ["gemini-2.5-flash-lite", "gemini-3-flash-preview",
    "gemini-3.5-flash", "gemini-2.5-flash"];
  const noQuota = ["gemini-2.0-flash", "gemini-2.0-flash-lite",
    "gemini-3.1-pro-preview", "gemini-2.5-pro"];
  if (lowQuota.includes(model)) {
    hint.innerHTML = `⚠ <b>${model}</b> ki free quota sirf <b>~20 requests/day</b> hai — agent ek task mein hi khatam kar sakta hai. Free key ke liye <b>gemini-3.5-flash-lite</b> (500/day) select karke Save karo.`;
  } else if (noQuota.includes(model)) {
    hint.innerHTML = `⚠ <b>${model}</b> ka free quota <b>0/day</b> hai (paid only) — free key par 429 error ayega. <b>gemini-3.5-flash-lite</b> (500/day free) select karke Save karo.`;
  } else {
    hint.innerHTML = `Free API key par <b>gemini-3.5-flash-lite</b> ya <b>gemini-3.1-flash-lite</b> rakho — dono ki free quota <b>500 requests/day</b> hai. Purana gemini-2.5-flash-lite sirf 20/day hai. Agent har step par 2+ API calls karta hai. Exact limit AI Studio ke rate-limit page par dikhti hai (reset dopahar ~1 baje PKT).`;
  }
}
function selectedModel() {
  const sel = $("gemini-model");
  return sel.value === "__custom__"
    ? $("gemini-model-custom").value.trim()
    : sel.value;
}
$("gemini-model").onchange = () => {
  $("gemini-model-custom").classList.toggle(
    "hidden", $("gemini-model").value !== "__custom__");
  updateModelHint();
};


// Saved Gemini keys: masked only (Key #n ••••last4), add/remove.
// Plaintext never reaches the renderer.
let geminiKeys = [];
function renderKeys() {
  const wrap = $("gemini-keys");
  wrap.innerHTML = "";
  if (!geminiKeys.length) {
    wrap.append(el("p", "muted small", "No Gemini API key saved yet — neeche add karo."));
    return;
  }
  for (const k of geminiKeys) {
    const row = el("div", "settings-row");
    row.append(el("span", "small", `🔑 Key #${k.n}  ••••${k.hint}`));
    const rm = el("button", "remove", "Remove");
    rm.onclick = async () => {
      const res = await window.api.removeGeminiKey({ id: k.id });
      geminiKeys = res.geminiKeys || [];
      renderKeys();
    };
    row.append(rm);
    wrap.append(row);
  }
}
$("add-gemini-key").onclick = async () => {
  const v = $("gemini-key").value.trim();
  if (!v) return;
  const res = await window.api.addGeminiKey({ apiKey: v });
  $("gemini-key").value = "";
  geminiKeys = res.geminiKeys || [];
  renderKeys();
  $("agent-settings-status").textContent = res.added
    ? `Key #${geminiKeys.length} saved ✓ (encrypted)` : "Ye key pehle se saved hai";
};

let lastSignature = "";
let settingsLoaded = false;
async function refresh() {
  const state = await window.api.getState();
  profiles = state.profiles;
  removedProfiles = state.removedProfiles;
  // Selection survives refreshes; only drop dirs no longer listed
  // (removed profiles are excluded from batch).
  const listedDirs = new Set(profiles.map((p) => p.dir));
  for (const dir of [...selectedDirs]) {
    if (!listedDirs.has(dir)) selectedDirs.delete(dir);
  }
  agentRunningDir = state.agentRunningDir;
  agentRunningDirs = state.agentRunningDirs || [];
  agentQueuedDirs = state.agentQueuedDirs || [];
  if (!settingsLoaded) {
    settingsLoaded = true;
    $("global-instruction").value = state.globalInstruction || "";
    buildModelDropdown(state.geminiModelGroups, state.geminiModel || "gemini-3.5-flash-lite");
    $("agent-max-steps").value = state.agentMaxSteps ?? 100;
    updateMaxStepsWarning();
    geminiKeys = state.geminiKeys || [];
    renderKeys();
    $("agent-settings-status").textContent = state.hasGeminiKey
      ? `${geminiKeys.length} Gemini key(s) saved ✓` : "No Gemini key saved yet";
  }
  if (JSON.stringify(state.geminiKeys || []) !== JSON.stringify(geminiKeys)) {
    geminiKeys = state.geminiKeys || [];
    renderKeys();
  }
  renderHistory(state.runHistory);
  renderWorkflows(state.workflows, state.cacheStats);
  const signature = JSON.stringify(
    [...profiles, ...removedProfiles].map((p) =>
      [p.dir, p.name, !!p.open, p.openKind, !!p.closeable, p.fields,
       p.instructionSource, agentRunningDir, agentRunningDirs, agentQueuedDirs])
  );
  // Don't re-render while user is editing a panel (would lose typing).
  const editing = document.activeElement?.closest?.(".edit-panel, #agent-panel");
  if (signature !== lastSignature && !editing) {
    lastSignature = signature;
    render();
  }
}

function updateMaxStepsWarning() {
  $("max-steps-warning").classList.toggle(
    "hidden", Number($("agent-max-steps").value) !== 0);
}
$("agent-max-steps").addEventListener("input", updateMaxStepsWarning);

$("save-agent-settings").onclick = async () => {
  await window.api.saveGlobalInstruction({
    instruction: $("global-instruction").value,
  });
  const res = await window.api.saveGeminiSettings({
    model: selectedModel(),
    maxSteps: Number($("agent-max-steps").value),
  });
  geminiKeys = res.geminiKeys || geminiKeys;
  renderKeys();
  if (res.agentMaxSteps !== undefined) {
    $("agent-max-steps").value = res.agentMaxSteps;
    updateMaxStepsWarning();
  }
  $("agent-settings-status").textContent = res.hasGeminiKey
    ? `Saved ✓ (max steps: ${res.agentMaxSteps === 0 ? "unlimited" : res.agentMaxSteps})`
    : "Saved — but no Gemini key yet (Add Key se add karo)";
  lastSignature = "";
  await refresh();
};

$("stop-agent").onclick = () => window.api.stopAgent();
$("resume-agent").onclick = async () => {
  await window.api.resumeAgent();
  $("resume-agent").classList.add("hidden");
  agentPaused = false;
};

window.api.onAgentLog(({ line }) => appendLog(line));
window.api.onAgentState(({ state }) => {
  agentPaused = state === "paused";
  $("resume-agent").classList.toggle("hidden", !agentPaused);
  $("agent-status").textContent =
    state === "paused" ? "Paused — do the manual step in Chrome, then Resume."
    : state === "running" ? "Running…" : "";
});

window.api.onAgentDone((r) => {
  appendLog(`■ ${r.status}${r.summary ? ": " + r.summary : ""}`);
  if (r.output) appendLog(`Output:\n${r.output}`);
  $("agent-controls").classList.add("hidden");
  lastSignature = "";
  refresh();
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

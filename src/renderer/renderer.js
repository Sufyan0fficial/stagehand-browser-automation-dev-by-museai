const $ = (id) => document.getElementById(id);
const logEl = $("log");

function addLog(message, isError = false) {
  const line = document.createElement("div");
  if (isError || /^Error:/.test(message)) line.className = "err";
  line.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

window.api.onLog(({ message }) => addLog(message));

async function refresh() {
  const state = await window.api.getState();

  $("pia-username").value = state.piaUsername || "";
  if (state.hasPassword) $("pia-password").placeholder = "•••••••• (saved)";
  $("llm-model").value = state.llmModel || "";
  if (state.hasLlmKey) $("llm-key").placeholder = "•••••••• (saved)";

  $("chrome-info").textContent =
    `Chrome data: ${state.userDataDir}` +
    (state.chromeExe ? "" : "  ⚠ Chrome executable not found!") +
    (state.chromeRunning ? "  • Chrome is currently running" : "");

  const dl = $("pia-locations");
  dl.innerHTML = "";
  for (const loc of state.locations) {
    const opt = document.createElement("option");
    opt.value = loc;
    dl.appendChild(opt);
  }

  const wrap = $("profiles");
  wrap.innerHTML = "";
  if (!state.profiles.length) {
    wrap.innerHTML = '<div class="empty">No Chrome profiles found. Open Chrome once and create a profile, then Refresh.</div>';
    return;
  }

  for (const profile of state.profiles) {
    const status = state.statuses[profile.dir];
    const row = document.createElement("div");
    row.className = "profile";
    row.innerHTML = `
      <div class="avatar">${escapeHtml((profile.name || "?")[0].toUpperCase())}</div>
      <div class="meta">
        <div class="name">${escapeHtml(profile.name)}</div>
        <div class="email">${escapeHtml(profile.email || profile.dir)}</div>
        <div class="status ${status ? "ok" : ""}">${
          status
            ? `IP ${escapeHtml(status.ip)} — ${escapeHtml(status.city || "")}, ${escapeHtml(status.country || "")}`
            : "Not set up yet"
        }</div>
      </div>
      <label>Location
        <input list="pia-locations" placeholder="e.g. US East"
               value="${escapeHtml(state.profileLocations[profile.dir] || "")}" />
      </label>
      <button class="setup">Setup</button>
      <button class="start primary">Start</button>
    `;

    const locInput = row.querySelector("input");
    locInput.addEventListener("change", () =>
      window.api.saveLocation({ profileDir: profile.dir, location: locInput.value.trim() })
    );

    const setupBtn = row.querySelector(".setup");
    const startBtn = row.querySelector(".start");
    const run = async (btn, fn, label) => {
      await window.api.saveLocation({
        profileDir: profile.dir,
        location: locInput.value.trim(),
      });
      setupBtn.disabled = startBtn.disabled = true;
      const old = btn.textContent;
      btn.textContent = "Working…";
      addLog(`${label} started for "${profile.name}"…`);
      const res = await fn(profile.dir);
      btn.textContent = old;
      setupBtn.disabled = startBtn.disabled = false;
      if (!res.ok) addLog(res.error, true);
      refresh();
    };
    setupBtn.onclick = () => run(setupBtn, window.api.setupProfile, "Setup");
    startBtn.onclick = () => run(startBtn, window.api.startProfile, "Start");

    wrap.appendChild(row);
  }
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

$("save-creds").onclick = async () => {
  await window.api.saveCredentials({
    username: $("pia-username").value,
    password: $("pia-password").value,
  });
  $("pia-password").value = "";
  addLog("PIA credentials saved (encrypted on this computer).");
  refresh();
};

$("save-llm").onclick = async () => {
  await window.api.saveLlm({ model: $("llm-model").value, apiKey: $("llm-key").value });
  $("llm-key").value = "";
  addLog("Stagehand AI fallback settings saved.");
  refresh();
};

$("refresh").onclick = refresh;
refresh();

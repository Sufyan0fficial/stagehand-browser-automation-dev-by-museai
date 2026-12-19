const $ = (id) => document.getElementById(id);
const logEl = $("log");
let state = null;

function addLog(message, isError = false) {
  const line = document.createElement("div");
  if (isError || /^Error:/.test(message)) line.className = "err";
  line.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  logEl.appendChild(line);
  logEl.scrollTop = logEl.scrollHeight;
}

window.api.onLog(({ message }) => addLog(message));

async function refresh() {
  state = await window.api.getState();

  $("pia-username").value = state.piaUsername || "";
  if (state.hasPassword) $("pia-password").placeholder = "•••••••• (saved)";
  $("llm-model").value = state.llmModel || "";
  if (state.hasLlmKey) $("llm-key").placeholder = "•••••••• (saved)";

  $("chrome-info").textContent =
    `Chrome data: ${state.userDataDir}` +
    (state.chromeExe ? "" : "  ⚠ Chrome executable not found!") +
    (state.chromeRunning ? "  • Chrome is currently running" : "");

  renderProfiles();
}

function renderProfiles() {
  const query = $("profile-search").value.trim().toLowerCase();
  const wrap = $("profiles");
  wrap.innerHTML = "";

  const profiles = state.profiles.filter(
    (p) =>
      !query ||
      p.name.toLowerCase().includes(query) ||
      (p.email || "").toLowerCase().includes(query) ||
      p.dir.toLowerCase().includes(query)
  );

  if (!state.profiles.length) {
    wrap.innerHTML = '<div class="empty">No Chrome profiles found. Open Chrome once and create a profile, then Refresh.</div>';
    return;
  }
  if (!profiles.length) {
    wrap.innerHTML = `<div class="empty">No profiles match "${escapeHtml(query)}".</div>`;
    return;
  }

  for (const profile of profiles) {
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
        <span class="combo">
          <input type="text" placeholder="Type to search locations…"
                 value="${escapeHtml(state.profileLocations[profile.dir] || "")}" />
          <span class="dropdown"></span>
        </span>
      </label>
      <button class="setup">Setup</button>
      <button class="start primary">Start</button>
    `;

    const locInput = row.querySelector(".combo input");
    attachLocationCombobox(locInput, row.querySelector(".dropdown"), (value) => {
      state.profileLocations[profile.dir] = value;
      window.api.saveLocation({ profileDir: profile.dir, location: value });
    });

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
      let res = await fn({ profileDir: profile.dir });
      if (!res.ok && res.code === "CHROME_RUNNING") {
        const yes = confirm(
          "Chrome is already open.\n\n" +
          "To automate this profile, the app must close all Chrome windows first " +
          "(Chrome restores your tabs/session afterwards).\n\nClose Chrome and continue?"
        );
        if (yes) {
          res = await fn({ profileDir: profile.dir, closeChromeFirst: true });
        } else {
          addLog("Cancelled — Chrome left open.", true);
          res = { ok: true }; // already explained; avoid duplicate error line
        }
      }
      btn.textContent = old;
      setupBtn.disabled = startBtn.disabled = false;
      // Errors are already logged by the main process.
      refresh();
    };
    setupBtn.onclick = () => run(setupBtn, window.api.setupProfile, "Setup");
    startBtn.onclick = () => run(startBtn, window.api.startProfile, "Start");

    wrap.appendChild(row);
  }
}

/** Searchable location dropdown: filters as you type, click or Enter to pick. */
function attachLocationCombobox(input, dropdown, onPick) {
  let activeIndex = -1;
  let current = [];

  const close = () => {
    dropdown.classList.remove("open");
    activeIndex = -1;
  };

  const render = () => {
    const q = input.value.trim().toLowerCase();
    current = state.locations.filter((loc) => loc.toLowerCase().includes(q));
    dropdown.innerHTML = "";
    if (!current.length) {
      dropdown.innerHTML = '<div class="option">No matching location</div>';
    }
    current.forEach((loc, i) => {
      const opt = document.createElement("div");
      opt.className = "option" + (i === activeIndex ? " active" : "");
      opt.innerHTML = highlight(loc, q);
      opt.onmousedown = (e) => {
        e.preventDefault();
        input.value = loc;
        onPick(loc);
        close();
      };
      dropdown.appendChild(opt);
    });
    dropdown.classList.add("open");
  };

  input.addEventListener("focus", render);
  input.addEventListener("input", () => {
    activeIndex = -1;
    render();
  });
  input.addEventListener("blur", () => {
    setTimeout(close, 150);
    onPick(input.value.trim());
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      activeIndex =
        e.key === "ArrowDown"
          ? Math.min(activeIndex + 1, current.length - 1)
          : Math.max(activeIndex - 1, 0);
      render();
      dropdown.children[activeIndex]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter" && activeIndex >= 0 && current[activeIndex]) {
      input.value = current[activeIndex];
      onPick(input.value);
      close();
    } else if (e.key === "Escape") {
      close();
    }
  });
}

function highlight(text, query) {
  if (!query) return escapeHtml(text);
  const i = text.toLowerCase().indexOf(query);
  if (i < 0) return escapeHtml(text);
  return (
    escapeHtml(text.slice(0, i)) +
    "<mark>" + escapeHtml(text.slice(i, i + query.length)) + "</mark>" +
    escapeHtml(text.slice(i + query.length))
  );
}

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

$("profile-search").addEventListener("input", renderProfiles);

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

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
  renderDashboard();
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
            ? `IP ${escapeHtml(status.ip)}${status.facebook ? ` • FB: ${escapeHtml(status.facebook.status)}` : ""}`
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
      <label>Facebook Page URL
        <input type="text" class="page-url" placeholder="facebook.com/YourPage"
               value="${escapeHtml((state.profilePageUrls || {})[profile.dir] || "")}" />
      </label>
      <button class="start primary">Start</button>
    `;

    const locInput = row.querySelector(".combo input");
    attachLocationCombobox(locInput, row.querySelector(".dropdown"), (value) => {
      state.profileLocations[profile.dir] = value;
      window.api.saveLocation({ profileDir: profile.dir, location: value });
    });

    row.querySelector(".name").style.cursor = "pointer";
    row.querySelector(".name").onclick = () => {
      selectedProfileDir = profile.dir;
      renderDashboard();
    };

    const pageUrlInput = row.querySelector(".page-url");
    pageUrlInput.addEventListener("change", () => {
      window.api.savePageUrl({ profileDir: profile.dir, pageUrl: pageUrlInput.value.trim() });
    });

    const startBtn = row.querySelector(".start");
    const run = async (btn, fn, label) => {
      await window.api.saveLocation({
        profileDir: profile.dir,
        location: locInput.value.trim(),
      });
      await window.api.savePageUrl({
        profileDir: profile.dir,
        pageUrl: pageUrlInput.value.trim(),
      });
      startBtn.disabled = true;
      const old = btn.textContent;
      btn.textContent = "Working…";
      addLog(`${label} started for "${profile.name}"…`);
      let res = await fn({ profileDir: profile.dir });
      btn.textContent = old;
      startBtn.disabled = false;
      // Errors are already logged by the main process.
      refresh();
    };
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
    current = [];
    dropdown.innerHTML = "";
    // Grouped by country, exactly like the extension's region picker.
    // Filtering matches the country name or the location name.
    for (const group of state.locationGroups || []) {
      const matches = group.locations.filter(
        (loc) =>
          !q ||
          loc.toLowerCase().includes(q) ||
          group.country.toLowerCase().includes(q)
      );
      if (!matches.length) continue;
      const header = document.createElement("div");
      header.className = "group-header";
      header.textContent = group.country;
      dropdown.appendChild(header);
      for (const loc of matches) {
        const i = current.length;
        current.push(loc);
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
      }
    }
    if (!current.length) {
      dropdown.innerHTML = '<div class="option">No matching location</div>';
    }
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
      dropdown.querySelectorAll(".option")[activeIndex]?.scrollIntoView({ block: "nearest" });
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

// ---------------------------------------------------------- dashboard ---
// Simplified per user: Start verifies the VPN location, opens Facebook,
// and stops. The dashboard only reports that actual status — no
// notifications, news, ads, research, or approvals.
function renderDashboard() {
  const el = $("dashboard");
  const profile = state?.profiles.find((p) => p.dir === selectedProfileDir);
  if (!profile) {
    el.innerHTML = '<div class="empty">No profile selected yet.</div>';
    return;
  }
  const status = state.statuses[profile.dir] || {};
  const fb = status.facebook || {};
  const fbLabel = {
    open: "open — over to you for manual work",
    not_logged_in: "login form shown — log in manually in that window",
    verification_required: "verification asked — complete it manually in that window",
    not_loaded: "did not load — check that window manually",
    error: `error${fb.error ? `: ${fb.error}` : ""}`,
  }[fb.status] || "not opened yet";
  el.innerHTML = `
    <h3>${escapeHtml(profile.name)} — ${escapeHtml(state.profileLocations[profile.dir] || "no location set")}</h3>
    <ul class="dash-summary">
      <li>VPN connected: <strong>${status.vpnConnected ? "yes" : status.at ? "no" : "not run yet"}</strong></li>
      <li>Verified public IP: <strong>${status.ip ? escapeHtml(`${status.ip}${status.city || status.country ? ` — ${[status.city, status.country].filter(Boolean).join(", ")}` : ""}`) : "—"}</strong></li>
      <li>Facebook: <strong>${escapeHtml(fbLabel)}</strong></li>
      <li>Last run: <strong>${status.at ? escapeHtml(new Date(status.at).toLocaleString()) : "—"}</strong></li>
    </ul>
  `;
}

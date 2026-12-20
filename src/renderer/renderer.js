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
let selectedProfileDir = null;

function renderDashboard() {
  const el = $("dashboard");
  const profile = state?.profiles.find((p) => p.dir === selectedProfileDir);
  if (!profile) {
    el.innerHTML = '<div class="empty">No profile selected yet.</div>';
    return;
  }
  const status = state.statuses[profile.dir] || {};
  const fb = status.facebook || {};
  const research = (state.research || {})[profile.dir];

  const item = (i, extra = "") => `
    <div class="dash-item">
      <div><strong>${escapeHtml(i.title)}</strong></div>
      <div class="hint">${escapeHtml(i.source || "")}${i.date ? " • " + escapeHtml(new Date(i.date).toLocaleDateString()) : ""}</div>
      ${i.summary ? `<div>${escapeHtml(i.summary)}</div>` : ""}
      <button data-open="${escapeHtml(i.url)}">Open in profile</button> ${extra}
    </div>`;

  const approvals = research?.approvals || [];
  const approvalFor = (url) => approvals.find((a) => a.url === url)?.state || "pending";

  el.innerHTML = `
    <h3>${escapeHtml(profile.name)} — ${escapeHtml(research?.region || state.profileLocations[profile.dir] || "no location set")}</h3>
    <ul class="dash-summary">
      <li>Facebook login: <strong>${escapeHtml(fb.status || "not checked yet")}</strong>${fb.accountName ? ` (${escapeHtml(fb.accountName)})` : ""}</li>
      <li>Notifications: <strong>${fb.notifications ?? "—"}</strong> unread</li>
      <li>Page access: <strong>${fb.canManage ? "management access detected" : fb.status === "page_open" ? "page open, management not confirmed" : "—"}</strong></li>
      <li>Account restriction: <strong>${fb.restriction ? "⚠ appears restricted" : "none detected"}</strong></li>
      <li>Regional news researched: <strong>${research?.news?.length ?? 0}</strong> items</li>
      <li>Food/restaurant results: <strong>${research?.food?.length ?? 0}</strong></li>
      <li>Advertisements discovered: <strong>${research?.ads?.length ?? 0}</strong> (discovery only — never clicked)</li>
      <li>Awaiting your approval: <strong>${approvals.filter((a) => a.state === "pending").length}</strong></li>
    </ul>
    ${fb.execution ? `
    <h4>Facebook workflow execution (actual)</h4>
    <ul class="dash-summary">
      <li>Account verified: <strong>${fb.execution.accountVerified ? "yes" : "no"}</strong></li>
      <li>Notifications reviewed: <strong>${fb.execution.notificationsReviewed ? `yes (${fb.execution.notifications?.length ?? 0} items)` : "no"}</strong></li>
      <li>Facebook news search completed: <strong>${fb.execution.newsSearchCompleted ? "yes" : "no"}</strong></li>
      <li>Recent posts reviewed: <strong>${fb.execution.recentPostsReviewed ?? 0}</strong></li>
      <li>News recommendations generated: <strong>${fb.execution.recommendationsGenerated ?? 0}</strong></li>
      <li>Relevant ads detected (actual Facebook ads): <strong>${fb.execution.adsChecked ? (fb.execution.adsDetected?.length ?? 0) : "not checked"}</strong></li>
      <li>Regional news video opened: <strong>${fb.execution.newsVideoOpened ? "yes" : "no"}</strong></li>
      <li>Errors/blocked: <strong>${escapeHtml((fb.execution.errors || []).join("; ") || "none")}</strong></li>
    </ul>
    ${(fb.execution.notifications || []).length ? `<h4>Recent notifications</h4>${fb.execution.notifications.map((n) => `<div class="dash-item">${escapeHtml(n.text)}</div>`).join("")}` : ""}
    ${(fb.execution.recentPosts || []).length ? `<h4>Recent Facebook posts (regional news search)</h4>${fb.execution.recentPosts.map((i) => item(i)).join("")}` : ""}
    ${(fb.execution.recommendations || []).length ? `<h4>Sharing recommendations from Facebook posts (your approval required — nothing published)</h4>${fb.execution.recommendations.map((i) => item(i)).join("")}` : ""}
    ${(fb.execution.adsDetected || []).length ? `<h4>Sponsored ads observed (not clicked)</h4>${fb.execution.adsDetected.map((a) => `<div class="dash-item">${escapeHtml(a.snippet)}</div>`).join("")}` : ""}
    ` : ""}
    ${research ? `
      <h4>Recommended to share (max 3/day — your approval required)</h4>
      ${research.recommendations.map((i) => item(i, `
        <span class="hint">Status: ${escapeHtml(approvalFor(i.url))}</span>
        <button data-approve="${escapeHtml(i.url)}">Approve &amp; open share dialog</button>
        <button data-reject="${escapeHtml(i.url)}">Reject</button>`)).join("")}
      <h4>Regional news</h4>
      ${research.news.map((i) => item(i)).join("")}
      <h4>Food &amp; restaurants</h4>
      ${research.food.map((i) => item(i)).join("")}
      <h4>Regional news videos (watch manually)</h4>
      ${research.videos.map((i) => item(i)).join("")}
    ` : '<div class="empty">No research yet — click Start for this profile.</div>'}
  `;

  el.querySelectorAll("[data-open]").forEach((b) => {
    b.onclick = async () => {
      const res = await window.api.openUrlInProfile({ profileDir: profile.dir, url: b.dataset.open });
      if (!res.ok) addLog(res.error, true);
    };
  });
  el.querySelectorAll("[data-approve]").forEach((b) => {
    b.onclick = async () => {
      await window.api.setApproval({ profileDir: profile.dir, url: b.dataset.approve, state: "approved" });
      // Opens Facebook's own share dialog; you review and publish manually.
      const shareUrl = "https://www.facebook.com/sharer/sharer.php?u=" + encodeURIComponent(b.dataset.approve);
      const res = await window.api.openUrlInProfile({ profileDir: profile.dir, url: shareUrl });
      if (!res.ok) addLog(res.error, true);
      refresh();
    };
  });
  el.querySelectorAll("[data-reject]").forEach((b) => {
    b.onclick = async () => {
      await window.api.setApproval({ profileDir: profile.dir, url: b.dataset.reject, state: "rejected" });
      refresh();
    };
  });
}

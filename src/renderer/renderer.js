// Simple portal: list Chrome profiles, Open one, or Remove it from
// this list (the Chrome profile itself is never deleted). Removed
// profiles live in the Removed tab, where each can be recovered.
let profiles = [];
let removedProfiles = [];
let tab = "profiles"; // "profiles" | "removed"
const openingDirs = new Set(); // click in flight
const justOpenedDirs = new Map(); // dir -> ts, until detection confirms

const listEl = document.getElementById("list");
const metaEl = document.getElementById("meta");
const searchEl = document.getElementById("search");
const tabProfiles = document.getElementById("tab-profiles");
const tabRemoved = document.getElementById("tab-removed");
const removedCountEl = document.getElementById("removed-count");

function profileRow(p) {
  const row = document.createElement("div");
  row.className = "row";

  const info = document.createElement("div");
  info.className = "info";
  const name = document.createElement("div");
  name.className = "name";
  name.textContent = p.name;
  const sub = document.createElement("div");
  sub.className = "muted small";
  sub.textContent = [p.email, p.dir].filter(Boolean).join(" · ");
  info.append(name, sub);
  row.append(info);

  if (tab === "profiles") {
    const openBtn = document.createElement("button");
    openBtn.className = "open";
    openBtn.dataset.dir = p.dir;
    // Open profiles stay disabled with text "Opened" while their Chrome
    // window is open; polling re-enables the button once it closes.
    const isOpen =
      p.open || Date.now() - (justOpenedDirs.get(p.dir) || 0) < 20000;
    if (openingDirs.has(p.dir)) {
      openBtn.textContent = "Opening…";
      openBtn.disabled = true;
    } else if (isOpen) {
      openBtn.textContent = "Opened";
      openBtn.disabled = true;
      openBtn.title = "This Chrome profile is already open";
    } else {
      openBtn.textContent = "Open";
      openBtn.disabled = false;
    }
    openBtn.onclick = async () => {
      openingDirs.add(p.dir);
      render();
      const res = await window.api.openProfile({ profileDir: p.dir });
      openingDirs.delete(p.dir);
      if (res.ok) {
        justOpenedDirs.set(p.dir, Date.now());
        render();
        refresh();
// Keep button states live: a profile opened/closed outside the portal
// (or closed after opening here) updates its button within seconds.
setInterval(refresh, 4000); // confirm via detection on the next poll cycle
      } else {
        render();
        const btn = listEl.querySelector(
          `button.open[data-dir="${CSS.escape(p.dir)}"]`
        );
        if (btn) {
          btn.textContent = "Failed";
          btn.title = res.error || "Could not open Chrome";
          setTimeout(render, 2000);
        }
      }
    };

    const removeBtn = document.createElement("button");
    removeBtn.className = "remove";
    removeBtn.textContent = "Remove";
    removeBtn.title = "Remove from this list only — does not delete the Chrome profile";
    removeBtn.onclick = async () => {
      await window.api.removeProfile({ profileDir: p.dir });
      await refresh();
// Keep button states live: a profile opened/closed outside the portal
// (or closed after opening here) updates its button within seconds.
setInterval(refresh, 4000);
    };

    row.append(openBtn, removeBtn);
  } else {
    const recoverBtn = document.createElement("button");
    recoverBtn.className = "open";
    recoverBtn.textContent = "Recover";
    recoverBtn.title = "Bring this profile back to the main list";
    recoverBtn.onclick = async () => {
      await window.api.restoreProfile({ profileDir: p.dir });
      await refresh();
// Keep button states live: a profile opened/closed outside the portal
// (or closed after opening here) updates its button within seconds.
setInterval(refresh, 4000);
    };
    row.append(recoverBtn);
  }
  return row;
}

function render() {
  tabProfiles.classList.toggle("active", tab === "profiles");
  tabRemoved.classList.toggle("active", tab === "removed");
  removedCountEl.textContent = removedProfiles.length
    ? `(${removedProfiles.length})`
    : "";

  const source = tab === "profiles" ? profiles : removedProfiles;
  metaEl.textContent =
    tab === "profiles"
      ? `${profiles.length} profile(s)`
      : `${removedProfiles.length} removed profile(s) — recover any of them back to the main list.`;

  const q = searchEl.value.trim().toLowerCase();
  const shown = source.filter(
    (p) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      (p.email || "").toLowerCase().includes(q) ||
      p.dir.toLowerCase().includes(q)
  );
  listEl.innerHTML = "";
  if (!shown.length) {
    listEl.innerHTML = `<p class="muted">${
      tab === "removed" ? "No removed profiles." : "No profiles to show."
    }</p>`;
    return;
  }
  for (const p of shown) listEl.append(profileRow(p));
}

let lastSignature = "";
async function refresh() {
  const state = await window.api.getState();
  profiles = state.profiles;
  removedProfiles = state.removedProfiles;
  // Re-render only when something visible changed (profile list or any
  // open/closed state), so polling doesn't disturb typing or clicks.
  const signature = JSON.stringify(
    [...profiles, ...removedProfiles].map((p) => [p.dir, p.name, !!p.open])
  );
  if (signature !== lastSignature) {
    lastSignature = signature;
    render();
  }
}

tabProfiles.onclick = () => { tab = "profiles"; render(); };
tabRemoved.onclick = () => { tab = "removed"; render(); };
searchEl.addEventListener("input", render);

refresh();
// Keep button states live: a profile opened/closed outside the portal
// (or closed after opening here) updates its button within seconds.
setInterval(refresh, 4000);

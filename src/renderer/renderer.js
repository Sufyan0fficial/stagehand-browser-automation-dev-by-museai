// Simple portal: list Chrome profiles, Open one, or Remove it from
// this list (the Chrome profile itself is never deleted). Removed
// profiles live in the Removed tab, where each can be recovered.
let profiles = [];
let removedProfiles = [];
let tab = "profiles"; // "profiles" | "removed"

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
    openBtn.textContent = "Open";
    openBtn.onclick = async () => {
      openBtn.disabled = true;
      openBtn.textContent = "Opening…";
      const res = await window.api.openProfile({ profileDir: p.dir });
      openBtn.textContent = res.ok ? "Opened ✓" : "Failed";
      setTimeout(() => {
        openBtn.disabled = false;
        openBtn.textContent = "Open";
      }, 2000);
    };

    const removeBtn = document.createElement("button");
    removeBtn.className = "remove";
    removeBtn.textContent = "Remove";
    removeBtn.title = "Remove from this list only — does not delete the Chrome profile";
    removeBtn.onclick = async () => {
      await window.api.removeProfile({ profileDir: p.dir });
      await refresh();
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

async function refresh() {
  const state = await window.api.getState();
  profiles = state.profiles;
  removedProfiles = state.removedProfiles;
  render();
}

tabProfiles.onclick = () => { tab = "profiles"; render(); };
tabRemoved.onclick = () => { tab = "removed"; render(); };
searchEl.addEventListener("input", render);

refresh();

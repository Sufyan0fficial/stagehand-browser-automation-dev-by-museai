// Simple portal: list Chrome profiles, Open one, or Remove it from
// this list (the Chrome profile itself is never deleted).
let profiles = [];

const listEl = document.getElementById("list");
const metaEl = document.getElementById("meta");
const searchEl = document.getElementById("search");
const restoreEl = document.getElementById("restore");
const hiddenCountEl = document.getElementById("hidden-count");

function render() {
  const q = searchEl.value.trim().toLowerCase();
  const shown = profiles.filter(
    (p) =>
      !q ||
      p.name.toLowerCase().includes(q) ||
      (p.email || "").toLowerCase().includes(q) ||
      p.dir.toLowerCase().includes(q)
  );
  listEl.innerHTML = "";
  if (!shown.length) {
    listEl.innerHTML = '<p class="muted">No profiles to show.</p>';
    return;
  }
  for (const p of shown) {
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

    row.append(info, openBtn, removeBtn);
    listEl.append(row);
  }
}

async function refresh() {
  const state = await window.api.getState();
  profiles = state.profiles;
  metaEl.textContent = `${profiles.length} profile(s) · ${state.userDataDir}`;
  restoreEl.hidden = !state.hiddenCount;
  hiddenCountEl.textContent = state.hiddenCount;
  render();
}

searchEl.addEventListener("input", render);
document.getElementById("restore-btn").onclick = async () => {
  await window.api.restoreProfiles();
  await refresh();
};

refresh();

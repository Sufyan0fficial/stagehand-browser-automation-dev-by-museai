// Editable per-profile portal fields. VPN region is separate
// (settings.vpnLocations) so manual location text is never confused
// with the PIA extension location selected for Connect.
export function normalizeProfileFields(raw = {}) {
  return {
    location: String(raw.location || "").trim(),
    primaryLocation: raw.primaryLocation === true,
    note: String(raw.note || "").trim(),
  };
}

export function applyProfileFields(profileFields, profileDir, patch) {
  const next = { ...(profileFields || {}) };
  next[profileDir] = normalizeProfileFields({
    ...(next[profileDir] || {}),
    ...(patch || {}),
  });
  return next;
}

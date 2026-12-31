// Pure settings shape/migration logic (no Electron imports, so it is
// unit-testable). Legacy AI-agent keys are stripped so removed
// features leave no secrets/data behind in settings.json.
export const SETTINGS_DEFAULTS = {
  hiddenProfiles: [],
  profileFields: {}, // profileDir -> { location, primaryLocation, note }
  piaUsername: "",
  piaPasswordEnc: "",
  vpnLocations: {}, // profileDir -> PIA extension location name
};

const LEGACY_KEYS = [
  "locations", "pageUrls", "research", "statuses", "llmModel",
  "llmApiKeyEnc", "globalInstruction", "geminiModel", "geminiApiKeyEnc",
  "geminiApiKeysEnc", "agentMaxSteps", "agentMaxStepsVersion",
  "runHistory", "locatorCache", "workflows",
];

export function sanitizeSettings(raw = {}) {
  const next = { ...SETTINGS_DEFAULTS, ...(raw || {}) };
  for (const k of LEGACY_KEYS) delete next[k];
  if (next.profileFields && typeof next.profileFields === "object") {
    for (const fields of Object.values(next.profileFields)) {
      if (fields && typeof fields === "object") delete fields.instruction;
    }
  }
  return next;
}

/** What the renderer may see about saved PIA credentials: username and
 * whether a password is saved (masked hint only, never plaintext). */
export function maskedPiaCredentials(settings, decrypt = () => "") {
  const plain = settings?.piaPasswordEnc ? decrypt(settings.piaPasswordEnc) : "";
  return {
    username: settings?.piaUsername || "",
    hasPassword: !!settings?.piaPasswordEnc,
    passwordHint: plain ? `••••${plain.slice(-2)}` : settings?.piaPasswordEnc ? "••••" : "",
  };
}

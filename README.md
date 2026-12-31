# Chrome Profiles

Electron desktop app for managing Chrome profiles: list/search, Open,
Close, Batch Open/Close, Remove/Recover, and per-profile Connect
(location site setting off, PIA VPN extension login/connect, then
Muse extension). No AI task agent, no Facebook interaction, and no
general browser-control feature.

## Run it (development)

Requirements: Node.js 22.18+ and Google Chrome installed.

```bash
npm install
npm start
```

## Portal behaviour

- **Open** opens only that profile; the button reads disabled
  "Opened" while it is open.
- **Close** is enabled for every open profile (except while Connect
  runs on it) and closes only that profile: a Connect instance via
  CDP; a profile open in normal Chrome by closing only its own
  window(s), identified by the window's per-profile AppUserModelID or
  exact profile name/email in the window title / toolbar profile
  button. Other profiles sharing that Chrome process stay open and
  the shared process is never killed. If a window cannot be
  identified confidently, nothing closes; the result shows in a
  banner above the list and every attempt is appended to
  `close-diagnostics.log` in the app's userData folder.
- **Batch Open / Batch Close**: tick profiles (Select all respects
  the search filter). Batch Open launches sequentially with a stagger
  and verifies each; Batch Close identifies all selected windows in
  one enumeration, closes them in one pass, and verifies in one
  polling loop. Stop Batch stops after the current profile/phase.
- **Remove** hides a profile from this list only (never deletes the
  Chrome profile); the Removed tab recovers it.
- Per-profile manual Location text / Primary location / Note fields
  are separate from the PIA VPN location dropdown used by Connect.

## Connect

Save PIA credentials in the Connect panel, pick each profile's VPN
location from the dropdown (PIA extension locations only), click
**Connect**: location site setting Block → PIA login/connect/verify
→ Muse extension add/login (manual sign-in pause; Muse password is
never stored). Full mechanism and limits: `docs/CONNECT.md`.

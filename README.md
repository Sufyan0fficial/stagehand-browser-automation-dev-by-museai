# PIA Profile Manager

A desktop app (Electron) that uses [Stagehand](https://stagehand.dev)
(Browserbase's open-source browser-automation SDK, v4) to manage the
Private Internet Access (PIA) VPN extension across all your Chrome profiles.

## What it does

1. On launch it finds your Chrome **User Data** folder and lists every
   Chrome profile (name + signed-in email).
2. You enter your **PIA username and password** once at the top
   (stored encrypted on your computer via the OS keychain — never sent
   anywhere except to PIA's own extension login).
3. Against each profile you pick a **location** (e.g. `US East`,
   `UK London`, `Germany Frankfurt` — suggestions included, free text OK).
4. **Setup** button, per profile:
   - downloads the official PIA extension from the Chrome Web Store
     (first time only) and loads it into that profile,
   - opens the profile in Chrome and logs in to PIA with your saved
     credentials,
   - selects your chosen location and connects,
   - verifies the public IP (ipapi.co) and shows IP + city + country.
5. **Start** button, per profile: same flow for everyday use — opens the
   profile with PIA loaded, makes sure it's logged in, connected to the
   chosen location, and verifies the IP. Chrome stays open for you.

## Run it (development)

Requirements: Node.js 22.18+ and Google Chrome installed.

```bash
npm install
npm start
```

## Build an installer

```bash
npm run dist
```

Produces an NSIS installer on Windows, a DMG on macOS, an AppImage on
Linux (via electron-builder).

## Notes & limitations

- **Close the profile's Chrome window before Setup/Start.** Chrome locks
  a profile while it's running; the app needs to launch it itself.
- The extension is loaded with Chrome's `--load-extension` switch
  (plus `--disable-features=DisableLoadExtensionCommandLineSwitch`, which
  branded Chrome 137+ requires). That means PIA is present in sessions
  launched by this app. If you open the profile manually, use **Start**
  from the app so the extension is loaded and connected.
- The PIA extension is a browser-level proxy: it changes the IP for
  Chrome traffic in that profile only, not for the whole computer.
- **Optional Stagehand AI fallback:** deterministic automation is used by
  default (no API key, no cost). If PIA changes its extension UI and a
  step can't find its button, add an LLM API key under
  *Advanced* in the app and Stagehand's `act()` will take over that step.
- Multiple profiles can run at the same time (one Chrome window each),
  each with its own location/IP.

## Profile portal (current)

The portal lists Chrome profiles with search. **Open** opens that one
profile (button reads disabled "Opened" while it is open). **Close**
is enabled for every open profile (except while its agent runs) and
closes only that profile: an automation/agent instance via CDP; a
profile open in normal Chrome by closing only its own window(s)
(identified by the window's per-profile AppUserModelID, or exact
profile name/email in the window title / toolbar profile button),
even when other profiles share that Chrome process — they stay open,
and the shared process is never killed. If a window cannot be
identified confidently, nothing closes; the result (success or the
specific failure reason) shows in a banner above the profile list,
and every attempt is appended to `close-diagnostics.log` in the
app's userData folder (path shown in the banner) for diagnosis. Closing is fully async with stage-by-stage
log progress and a hard deadline — the app stays responsive while a
close runs, and only one close runs at a time. **Batch Open / Batch
Close**: tick profiles (or **Select all**, which respects the search
filter), then batch-open the closed ones (sequential, ~1s stagger,
each verified detected-open) or batch-close the open ones (one
window enumeration identifies all selected windows, one WM_CLOSE
pass, one verification loop — not a per-profile re-scan). Progress
and a final summary (opened/closed, already open/closed,
failed/skipped with names and reasons) show in the banner + log;
**Stop Batch** stops after the current profile. **Remove** hides a profile from this list only
(never deletes the Chrome profile); the Removed tab recovers it.

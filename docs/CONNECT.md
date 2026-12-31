# Connect flow

Per profile: pick a **VPN location** (dropdown = only the PIA
extension's own locations, grouped by country) and click **Connect**.
PIA credentials are saved once in the Connect panel (password
encrypted with Electron safeStorage; renderer sees a masked hint
only). Stages run in this exact order, with live stage logging and a
banner; SUCCESS only when all three stages verify.

1. **Disable Chrome location site setting.** If the profile is open
   (normal Chrome or its Connect window), Connect first closes ONLY
   that profile's window (explicitly logged, verified close; other
   profiles untouched), because the isolated Connect instance shares
   the real profile folder and Chrome locks it while running. Then it
   edits that profile's `Preferences`:
   `profile.default_content_setting_values.geolocation = 2` (Block)
   and removes per-site geolocation exceptions, launches the
   profile's isolated Connect Chrome (junction launcher dir, CDP),
   and verifies the Block value survived launch.
2. **PIA VPN.** If the PIA extension is already installed/enabled in
   the profile it is used as-is. Otherwise the official CRX is
   downloaded from Google's update service, unpacked under the app's
   userData, and added with CDP `Extensions.loadUnpacked`. If that
   download/load fails, the official Web Store page opens and Connect
   pauses for one manual "Add to Chrome" click, then detects the
   installed extension and continues. Login uses the saved
   credentials (CAPTCHA/2FA pauses for manual completion), the
   selected region is chosen in the picker, connect is clicked, and
   success requires the popup to show Connected + a VPN IP + the
   selected region. A click alone never counts.
3. **Muse extension — only after VPN verified.** Same
   already-installed / loadUnpacked / Web-Store-manual-pause logic
   for the official "Muse from Meta" extension
   (`jnakhhjmpmoohbjgfccbccfoifnmbdjd`). Its page is opened; if
   already signed in that is verified from positive page signals,
   otherwise Connect pauses for manual sign-in in that window (the
   Muse password is never stored in this app) and re-checks.
   Extension present but sign-in unverified = PARTIAL, not SUCCESS.

## Honest limits

- `loadUnpacked` registers the extension from its folder in this
  profile; it is not a Web Store install, so Chrome may treat it as a
  developer extension in normal windows. The Connect window is left
  open with the extension loaded and VPN connected.
- Direct CRX download can be refused by Google's update service
  (HTTP 403 observed for Muse from some networks); the Web Store
  manual-click fallback covers that.
- PIA/Muse popup DOM automation is deterministic and based on the
  previously live-proven PIA flow; if either extension changes its
  UI, the log dumps the visible text + control inventory for repair.
- Stop works during pauses/polling; the Chrome window is left open
  for inspection on failure/partial.

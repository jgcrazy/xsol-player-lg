# Samsung Tizen build

A separate build of the same app for Samsung Smart TVs. The webOS app is left
untouched: `build.mjs` takes the desktop (preview) bundle, where the player runs
on the bundled MSE engines instead of the webOS native pipeline, and adds
`config.xml` plus `tizen-shim.js`.

**Status: runs on the Tizen TV emulator (opens, navigates, keeps its data across
launches, plays a channel). Never run on a real Samsung TV.** Store material and
the state of the Seller Office entry are in `store/samsung-submission.md`.

```bash
npm run tizen:build   # writes Tizen/dist/, the folder to package
npm run tizen:test    # shim unit test (key codes, exit)
```

## What the shim covers

- Registers the colour, channel, media and number keys (Tizen delivers only
  arrows / OK / Return otherwise).
- Renames Return, Channel Up/Down and the single Play/Pause key to the codes in
  `CONFIG.KEYS`, so `KeyHandler` is unchanged.
- `window.close()` exits the application (Return on the start screen).
- Turns the screensaver off while a video plays.
- Raises Samsung's network state changes as `online` / `offline` events, which
  the app answers with its "no network" pop-up.

Off webOS the app already degrades by itself: no Luna bus means no program
reminders at all (their entry points hide themselves), and the device identity for activation falls back to a
per-install code.

## Packaging and installing

Needs Tizen Studio with the *TV Extensions* and *Samsung Certificate Extension*
packages (not installed on this machine), and a Samsung certificate profile that
lists the test TV's DUID.

```bash
tizen package -t wgt -s <certificate-profile> -- Tizen/dist
sdb connect <tv-ip>
tizen install -n "XSol Player.wgt" -t <device-name> -- Tizen/dist
```

On the TV: Apps, type `12345`, turn Developer Mode on and enter the PC's IP.

`config.xml` holds the package id `XSolPlayer`. Once the app is published the id
and the author certificate must stay the same for every update, and the version
must go up.

## Samsung checklist: what is still open

Checked against Samsung's submission checklist. "To verify" means the app has
the feature but it was never exercised on Tizen.

| Requirement | State |
|---|---|
| Return on the first page leaves to Smart Hub; on a sub-page goes back | To verify (shim maps Return and exit) |
| Exit key returns to TV | System-handled; to verify |
| Screensaver off during playback | Shim; to verify on a real TV |
| Network loss shows a pop-up, also during playback, and the app recovers on reconnect | Pop-up added (shared code); to verify. During playback the player still skips to the next channel after its retries |
| Language follows the TV menu language | To verify (`navigator.language`) |
| Unassigned keys do nothing | To verify |
| Play / Pause / Stop / FF / RW keys and on-screen controls | Live playback starts on the emulator; the keys are still to verify |
| Volume and mute | System-handled; to verify |
| Multitasking: resume after Smart Hub and back | To verify (`visibilitychange` handling exists) |
| First screen within 10 s | To measure on a TV |
| Single, clearly visible focus on every page | To verify |
| Program reminders | Removed on Tizen: `ReminderService.supported` hides every entry point |
| Package file names: no special characters except space and `_` | OK: the Seller Office upload pre-test passes with the `-` names |
| Allowed privileges only | OK (internet, tv.inputdevice, application.launch, network.public) |

## Store submission material (TV Seller Office)

- Icons: 1920x1080 foreground (PNG) and background (PNG/JPG), and 512x423 PNG
  with the mark centred within 423x423; 300 kB each.
- Screenshots: 1280x720 or 1920x1080 JPG, 500 kB each.
- App description document (Samsung template) and UI description (PPTX)
  matching every menu.
- Test access valid for at least 5 years; at least 10 accounts if an account is
  limited by device. For this app: a way for the tester to activate the device
  and a demo playlist that keeps working.
- Samsung's test-lab IP addresses allowed on every server the app talks to
  (activation panel and the demo streams).
- Title and description in the language of each release country.

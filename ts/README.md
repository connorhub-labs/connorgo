# ConnorGo in TypeScript

The next ConnorGo: **one core that every platform runs**, so Windows, Mac, Linux, Android, iPhone and iPad stay in
step. It does everything the Python version in `connorgo/` does; the Python version keeps shipping until the switch.

```
ts/packages/core      the shared core: Go server adapters, game logic, SGF, the page protocol, the /api endpoints,
                      game logs, problem reports, the update check. No Node or browser APIs: everything outside goes
                      through the Platform interfaces (platform.ts): Http, WebSockets, Sockets (raw TCP for IGS),
                      Storage, Logger.
ts/packages/desktop   Windows/Mac/Linux: runs the core as a local server for the same page (connorgo/static/index.html),
                      with the same guard, same-origin rule and ~/.connorgo files as the Python version, plus the
                      command line, start at login, tray icons and self-update.
ts/packages/mobile    Android and iPhone/iPad (Capacitor): the same page and core inside the app. The ConnorNet plugin
                      (Java / Swift) gives the core HTTP, WebSockets and TCP.
ts/installer          Windows (Inno Setup), Mac (.pkg) and Linux (.tar.gz + get-connorgo.sh), each with its own Node.
```

The page talks to the core with the same messages as before (`{id, op}` requests, `{ev}` events; see hub.ts), over
the /ws WebSocket on desktop and in-process in the app (mobile/src/bridge.ts). `status` carries `protocol`.

## Run and test

```
cd ts
npm ci
npm test                    # builds (core, desktop, mobile type check), then runs every test
npm start                   # the desktop server on http://localhost:8101 (stop the Python one first, or set CONNORGO_PORT)
npm run bundle              # build/app (connorgo.js + the page + tray scripts) and build/connorgo-app.tar.gz
npm run mobile              # build the app's web part and copy it into the Android and Xcode projects
```

Parity with the Python version is tested, not assumed: `python ts/tools/make_fixtures.py` writes what the Python code
outputs for the same inputs (every adapter, game logs, report redaction, version checks), and the tests require exactly
that. CI regenerates the fixtures, so a Python change that isn't mirrored here fails the build.

CI (`.github/workflows/`): `ts.yml` tests on Windows/Mac/Linux × Node 20/22; `ts-installers.yml` builds each
installer, installs it, checks login items, tray icon and restart, **updates it to a newer release served locally**,
and uninstalls it; `ts-mobile.yml` builds the APK and the iOS simulator app and starts each one.

## Where it's at

| Part | Status |
| --- | --- |
| Core: platform interfaces, page protocol (hub), /api endpoints | done |
| OGS, KGS, IGS, DGS | ported, parity-tested |
| PlayGo, Fox, Tygem (watching, AI games, playing people), opt-in switch | ported, parity-tested |
| Game logs, problem reports, update check | ported, parity-tested |
| Desktop: server, guard, CLI, start at login, tray, self-update | done |
| Copy to another device (QR; app scans, computers paste) | done, format shared with Python |
| Installers: Windows, Mac (universal), Linux x64/ARM64 | built and install-tested in CI |
| Android app | APK built and started on an emulator in CI |
| iPhone/iPad app | built and started on the simulator in CI; real devices need signing (below) |

### Still needed from a person

- **Android signing key.** Without one, each build is signed with a throwaway key and can't update an earlier install.
  Add `ANDROID_KEYSTORE_B64`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`, `ANDROID_KEY_PASSWORD` as repo secrets.
- **Apple Developer account** ($99/year) to sign the iPhone/iPad app for TestFlight or the App Store; until then it
  runs on the simulator, or on your own device from Xcode with a free account (7-day signing).
- **The switch:** point the release job at these installers, so new downloads and updates are the TypeScript version.

## Phones: what's different

- Everything runs on the phone; no computer needed. Logins stay in the app's private storage.
- In the background, Android keeps games connected with a notification; iOS gives the app about 30 seconds, then the
  connection drops and comes back when you reopen it.
- Updates come from the store (or a new APK); OGS's OAuth sign-in returns to the app through `com.connorgo.app://`.

Keep the rules in CLAUDE.md here too: no password-less exposure to the internet, the page only accepts its own origin,
logins never leave the device, experimental servers stay opt-in, no automated play.

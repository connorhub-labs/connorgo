# ConnorGo in TypeScript (work in progress)

The next ConnorGo: **one core that every platform runs**, so Windows, Mac, Linux, Android, iPhone and iPad stay in
step. The Python version in `connorgo/` keeps shipping until this one does everything it does.

```
ts/packages/core      the shared core: Go server adapters, game logic, SGF, the page protocol, the /api endpoints.
                      No Node or browser APIs: everything outside goes through the Platform interfaces (platform.ts):
                      Http, WebSockets, Sockets (raw TCP for IGS/Fox/Tygem), Storage, Logger.
ts/packages/desktop   Windows/Mac/Linux: runs the core as a local server for the same page (connorgo/static/index.html),
                      with the same guard, same-origin rule and ~/.connorgo files as the Python version.
(later) ts/packages/mobile   Android/iPhone/iPad with Capacitor: the core runs inside the app with the page.
```

The page talks to the core with the same messages as today (`{id, op}` requests, `{ev}` events; see hub.ts), over
the /ws WebSocket on desktop and as plain calls in the phone app. `status` carries `protocol` so a phone app and a
desktop on different releases can tell what the other supports.

## Run and test

```
cd ts
npm ci
npm test                    # builds, then runs every test
npm start                   # the desktop server on http://localhost:8101 (stop the Python one first, or set CONNORGO_PORT)
```

Parity with the Python version is tested, not assumed: `python ts/tools/make_fixtures.py` writes what the Python code
outputs for the same inputs, and the core's tests require exactly that. CI regenerates the fixtures, so a change to the
Python code that isn't mirrored here fails the build.

## Where it's at

| Part | Status |
| --- | --- |
| Core: platform interfaces, page protocol (hub), /api endpoints | done |
| OGS (play, watch, seeks, bots, history, profile, SGF replay, OAuth sign-in) | ported |
| Desktop server: guard, same-origin, logins 0600, /ws, phone access (Tailscale), QR code | done |
| KGS, IGS (guest watching too), DGS | ported |
| PlayGo, Fox, Tygem (experimental) | next |
| Game logs, problem reports, self-update, tray, installers | still Python only |
| Phone and tablet app (Capacitor) | after the desktop matches the Python version |

Keep the rules in CLAUDE.md here too: no password-less exposure to the internet, the page only accepts its own origin,
logins never leave the device, experimental servers stay opt-in, no automated play.

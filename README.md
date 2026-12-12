# Gobana

*Formerly ConnorGo.* Desktop copies update themselves to Gobana, keep running, and move their data folder
(`~/.connorgo`, with your logins) to `~/.gobana` on first start. The Android app has a new id, so it's a new app: copy
your logins to it with **Me → Copy to another device**.

A self-hosted web client for the online Go (baduk / weiqi) servers. One page in your browser for playing, watching and
keeping track of your games on:

| Server | Status | How Gobana connects |
|---|---|---|
| [OGS](https://online-go.com) | ✅ Supported | Official REST + realtime API. Password or OGS OAuth sign-in. |
| [KGS](https://www.gokgs.com) | ✅ Supported | Official JSON API. |
| [IGS / Pandanet](https://www.pandanet-igs.com) | ✅ Supported | Published telnet protocol. |
| [DGS](https://www.dragongoserver.net) | ✅ Supported | Official quick-suite API (turn-based). |
| [PlayGo](https://www.playgo.gg) | ⚠️ Experimental | The website's own API. |
| [Fox / 野狐](https://www.foxwq.com) | ⚠️ Experimental | Worked out from the Fox app. |
| [Tygem](https://www.tygem.com) | ⚠️ Experimental | Worked out from the Tygem web client. |

Gobana runs on **your own computer** (or an always-on box like a Raspberry Pi). Your server logins are saved only
there and only ever sent to their own Go server. The only other things Gobana contacts: GitHub, about once a day, to
see whether there's an update (two plain file downloads, no account, nothing about you), and the report service, only
when you send a problem report after seeing it.

## Features

- **Home**: your games on every server, the ones where it's your move first.
- **Play**: challenge people, accept challenges, post open games, automatch, or play the servers' bots.
  Shows your rank on each server, with a "within 2 ranks of me" filter.
- **Watch**: live games on every server in one list ("All live"), filtered by stage (opening, early or late middle
  game, endgame, finished) with how many games each server has going on.
- **Game screen** with clocks, move navigation, scoring and sounds (stone, capture, pass, start, end).
- **Me**: rank and record on every server, logins, phone access, settings.
- Works on phones and tablets (the page is built mobile-first).

## Install

Download Gobana for your device from the [latest release](https://github.com/connorhub-labs/gobana/releases/latest).
Everything it needs is in the download, so installing takes a moment. Your logins and game history stay on your device.
The downloads aren't signed by Apple or Microsoft yet, so the first time your device asks whether to trust them; the
steps below show what to tap.

### Windows

1. Download [Gobana-Setup.exe](https://github.com/connorhub-labs/gobana/releases/latest/download/Gobana-Setup.exe) and open it.
2. If you see "Windows protected your PC", click **More info**, then **Run anyway**.
3. Click through the setup. No administrator password is needed.

Gobana opens in its own window, starts by itself when you log in, and has a Go stone icon in the tray. Open it later
from the Start menu. To remove it: Settings → Apps → Gobana → Uninstall.

### Mac

1. Download [Gobana.pkg](https://github.com/connorhub-labs/gobana/releases/latest/download/Gobana.pkg) (Apple silicon and Intel) and open it.
2. If the Mac says it can't verify the installer, open **System Settings → Privacy & Security**, scroll down to the
   message about Gobana.pkg, click **Open Anyway**, and confirm. (On older macOS, right-click the file and choose
   **Open**.)
3. Click through the installer; it asks for your Mac password once.

Gobana opens in its own window, starts by itself when you log in, and has a Go stone in the menu bar. It's also in
your Applications folder. To remove it, run `gobana uninstall` in Terminal.

### Linux (x64 or ARM64, including a Raspberry Pi)

1. Download [gobana-linux-x64.tar.gz](https://github.com/connorhub-labs/gobana/releases/latest/download/gobana-linux-x64.tar.gz)
   (most PCs) or [gobana-linux-arm64.tar.gz](https://github.com/connorhub-labs/gobana/releases/latest/download/gobana-linux-arm64.tar.gz)
   (Raspberry Pi and other ARM computers).
2. Unpack it, then run `gobana/install.sh` from the unpacked folder. It installs for your account only (no `sudo`).

Gobana starts now and when you log in, and appears in your app menu. On a Raspberry Pi with no one logged in, run
`sudo loginctl enable-linger $USER` once so it also starts at boot. To remove it, run `gobana uninstall`.

### Android

1. On the phone, open [Gobana.apk](https://github.com/connorhub-labs/gobana/releases/latest/download/Gobana.apk)
   to download it.
2. Open the download (tap the notification, or find it in **Files → Downloads**).
3. If Android says your browser or Files app isn't allowed to install apps, tap **Settings**, turn on
   **Allow from this source**, and go back.
4. Tap **Install**. If Google Play Protect warns that it doesn't recognise the app, tap **More details**, then
   **Install anyway**.
5. Open Gobana and add your server logins under **Me → Manage logins**.

Everything runs on the phone; no computer is needed. A game keeps its connection when you switch to another app.
The app updates itself: it checks for a new version at start and every few hours, downloads it, and installs it while
Gobana is in the background, never during a game. The first time, Android asks you to allow Gobana to install apps
and to confirm the update; after that, on Android 12 and newer, updates install without asking. **Me → Updates**
shows what it's doing and has **Check now** and an **Update automatically** switch. It keeps your logins. To remove
it, uninstall it like any app (this deletes the logins saved in it).

### iPhone and iPad

Not in the App Store yet. Until it is, use Gobana on your iPhone or iPad through a computer running it (see
[Using it on your phone or tablet](#using-it-on-your-phone-or-tablet)).

### After installing

Add your Go server logins under **Me → Manage logins**. If something goes wrong, **Me → Report a problem** sends the
developers a report (shown to you first, with personal details removed). Coming from the older Python version? Install
over it: your logins, settings and game history carry over.

### Settings

All optional, as environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `GOBANA_PORT` | `8101` | Port to listen on |
| `GOBANA_HOST` | `127.0.0.1` | Address to listen on. Keep it local; use the phone app for your phone. |
| `GOBANA_HOME` | `~/.gobana` | Where logins, game logs and settings are kept |

## Signing in to each server

Open **Me → Manage logins**. Saved logins live in `~/.gobana/logins/` (readable only by you) and are never shown
again in the page.

- **OGS**: username and password, or, if you signed up with Google, GitHub or Facebook, **Connect with OGS**:
  1. On OGS go to *Settings → OAuth applications* (https://online-go.com/oauth2/applications/) and register an app:
     any name, client type **Public**, grant type **Authorization code**, redirect URI exactly as Gobana shows it
     (for example `http://localhost:8101/oauth/ogs/callback`; the phone app shows its own). If you use Gobana in
     more than one place, add each one's redirect URI.
  2. Paste the Client ID into Gobana and tap **Connect with OGS**.
- **KGS, IGS, DGS**: username and password (free accounts; KGS needs one even to watch).
- **PlayGo** *(experimental)*: email/username and password. If you signed up with Google, paste your PlayGo session
  instead: sign in at playgo.gg on a computer, open the developer tools (F12) → Application → Local Storage →
  playgo.gg, and copy the value of the key ending in `.refreshToken`. Treat it like a password.
- **Fox** *(experimental)*: an account with email or phone and a password. If you signed up with WeChat, QQ or Apple,
  set a password in the Fox app first. Watching works without an account.
- **Tygem** *(experimental)*: user ID and password from Tygem's international site. Tygem allows one sign-in per
  account, so the Tygem app can't sign in while Gobana is online (Gobana signs out after 20 idle minutes).

## Copying your logins to another device

Your logins live only on the device where you saved them. To put them on your phone (or another computer) without
typing them again:

1. On the computer that has them, open **Me → Copy to another device → Show copy code**. It shows a QR code.
2. In the Gobana app on your phone, open **Me → Receive from another device → Scan code**, and point it at the QR
   code. (On another computer, use **Copy code as text** and paste it there instead.)

Both devices must be on the same home network. The copy is encrypted, works once, and expires after 5 minutes; the key
is only in the code, so the network never sees your logins. It includes your saved logins and settings, not your game
history (that stays on the Go servers). Windows may ask whether Gobana can use your network the first time: allow it
on private networks.

**From the phone app** (to another phone, a computer, or another Gobana app on the same phone; no computer or network
needed): open **Me → Copy to another device → Make copy code**. It shows a code (as a QR code and **Copy code as
text**) and a passphrase. On the other device, paste or scan the code in **Me → Receive from another device**, then
type the passphrase. The passphrase is only shown on screen, never copied; the code is encrypted with it and expires
after 15 minutes.

## Experimental servers

PlayGo, Fox and Tygem don't offer a public way for other apps to connect, so Gobana talks to them the way their own
apps and websites do. They are **off by default**; turn them on under **Me → Experimental servers**. Before you do:

- They can stop working at any time when those services change their apps.
- **Those services may suspend accounts that sign in through an unofficial client.** Use them only if you accept that
  risk for your account.
- **Fox and Tygem connections aren't encrypted** (their own apps connect the same way). Your Tygem password and Fox's
  session token travel in readable form, so someone on the same network could see them. Use a password you don't use
  anywhere else. PlayGo uses an encrypted connection. Watching as a guest sends no login at all.
- Gobana never works around paid features or limits, and it doesn't automate play. Please keep it that way in forks.

## Updates

Gobana checks GitHub once a day for a new version (just two file downloads, no account or tracking; you can turn it
off in Me → Updates). When one is out, the Me tab shows a dot and **Me → Updates** lists what changed with an
**Update now** button. Updating downloads the new version, checks it, and restarts Gobana, which takes a few seconds.
The phone app updates like any app; with Docker, pull the new image instead.

## Reporting a problem

In the app, open **Me → Report a problem**, describe what happened, tap **Preview** to see exactly what will be sent
(saved logins, emails, IP addresses, account names and passwords are removed automatically; check the preview for
anything else private, like a name you typed, before you send), then **Send report**. No GitHub account needed. Reports go to
a private repo that only the developers can read, through a small relay in `worker/`. If you do have GitHub, you can
also open an issue here.

## Security

- Gobana has **no password of its own**. Anyone who can open the page can use your accounts, so it only listens on
  this computer by default and refuses requests that arrive through public tunnels and proxies (Cloudflare Tunnel,
  ngrok, or an nginx/Caddy proxy passing a public client address). On your phone, use the app.
- **Copy to another device** is the one way logins leave a device, and only when you start it: an encrypted, one-time
  copy that expires in 5 minutes, served only to your home network.
- It only accepts its own page: other websites open in your browser can't talk to it. It also only answers to names a
  website can't take over (localhost, IP addresses, `.local` names, this computer's name), which
  stops "DNS rebinding" tricks.
- **Using your own domain** through a reverse proxy on your home network? Add the name to
  `GOBANA_HOSTS` (comma-separated, for example `GOBANA_HOSTS=go.example.com`). Your proxy must pass the real client
  address in `X-Forwarded-For` (Caddy and nginx do by default).
- If you really want a public address, put your own sign-in (for example a reverse proxy with authentication) in front
  of it and start it with `GOBANA_ALLOW_PUBLIC=1`, plus `GOBANA_HOSTS` with its name.
- Found a security problem? Please use **Me → Report a problem** rather
  than a public issue.

## How it works

One TypeScript core (`ts/packages/core`) runs everywhere: on a computer inside a small local server, on a phone inside
the app. The page talks only to that core, over a WebSocket (`/ws`) on a computer and directly in the app. Each server has an adapter that signs in,
keeps that server's connection and turns its protocol into common events (`games`, `game`, `move`, `clock`, `phase`,
...), so the page doesn't care which server a game is on. Every game you play is logged to
`~/.gobana/gamelogs/` (one JSON-lines file per game) for history and debugging.

## License

GPL-3.0-or-later (see `LICENSE`). You can use, change and share Gobana freely; if you share a changed version, it has to stay
open source under the same license. Versions published before December 2026 were MIT. This project is not affiliated with any of the
Go servers above.

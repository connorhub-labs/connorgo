# ConnorGo

A self-hosted web client for the online Go (baduk / weiqi) servers. One page in your browser for playing, watching and
keeping track of your games on:

| Server | Status | How ConnorGo connects |
|---|---|---|
| [OGS](https://online-go.com) | ✅ Supported | Official REST + realtime API. Password or OGS OAuth sign-in. |
| [KGS](https://www.gokgs.com) | ✅ Supported | Official JSON API. |
| [IGS / Pandanet](https://www.pandanet-igs.com) | ✅ Supported | Published telnet protocol. |
| [DGS](https://www.dragongoserver.net) | ✅ Supported | Official quick-suite API (turn-based). |
| [PlayGo](https://www.playgo.gg) | ⚠️ Experimental | The website's own API. |
| [Fox / 野狐](https://www.foxwq.com) | ⚠️ Experimental | Worked out from the Fox app. |
| [Tygem](https://www.tygem.com) | ⚠️ Experimental | Worked out from the Tygem web client. |

ConnorGo runs on **your own computer** (or an always-on box like a Raspberry Pi). Your server logins are saved only
there and only ever sent to their own Go server. The only other things ConnorGo contacts: GitHub, about once a day, to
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

### Download

- **Windows:** [ConnorGo-Setup.exe](https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo-Setup.exe)
- **Mac:** [ConnorGo.pkg](https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo.pkg) (Apple silicon and Intel)
- **Linux** (x64 or ARM64, e.g. a Raspberry Pi): `curl -fsSL https://github.com/connorhub-labs/connorgo/releases/latest/download/get-connorgo.sh | sh`
- **Android:** [ConnorGo.apk](https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo.apk), when the latest release lists it
- **iPhone and iPad:** coming through TestFlight; until then use the page from a computer running ConnorGo (below)

Open it and follow the steps. On a computer it sets ConnorGo up for your account (no administrator password on
Windows or Linux), starts it now and every time you log in, puts a Go stone icon in the tray / menu bar, and opens it
in its own window (or **http://localhost:8101**). Everything it needs is in the download, so it only takes a moment.
On a phone, ConnorGo runs inside the app itself: no computer needed.

The installers aren't signed yet, so the first time your device asks whether to trust them:

- **Windows** shows "Windows protected your PC": click **More info**, then **Run anyway**.
- **Mac** says it can't verify the installer: open **System Settings → Privacy & Security**, scroll down to the
  message about ConnorGo.pkg, click **Open Anyway**, and confirm. (On older macOS, right-click the file and choose
  **Open**.)
- **Android** asks to allow installing apps from your browser or Files app: allow it for this install.

To remove it: **Windows** Settings → Apps → ConnorGo → Uninstall; **Mac and Linux** run `connorgo uninstall` in a
terminal; **Android** like any app. Your logins and game logs stay in the `.connorgo` folder in your home folder until
you delete it.

Coming from the Python version? Install over it, or use **Me → Updates → Update now**: it moves to this version with
your logins, settings and game logs.

### Ask an AI assistant

Any AI assistant can install it for you. Say:

> Install ConnorGo from https://github.com/connorhub-labs/connorgo on this computer by following its INSTALL_WITH_AI.md,
> set it to start automatically, and help me use it on my phone.

- **Assistants that can use your computer** do it all themselves: [Claude Code](https://claude.com/claude-code) or the
  Claude desktop app, OpenAI Codex, Gemini CLI, GitHub Copilot in agent mode, Cursor and similar.
- **Chat assistants** (ChatGPT, Claude or Gemini in a browser or on your phone) can't run anything on your computer, so
  they walk you through it instead: one command at a time to paste into Terminal or PowerShell. If one says it can't
  open the link, give it the plain-text guide:
  `https://raw.githubusercontent.com/connorhub-labs/connorgo/main/INSTALL_WITH_AI.md`

Either way it follows [INSTALL_WITH_AI.md](INSTALL_WITH_AI.md): installs it (no admin rights needed), sets it to start
when you log in, opens it, and sets up phone access with Tailscale if you want. You then add your server logins yourself
in the page; the instructions tell the assistant never to handle your passwords. If something goes wrong, it offers to
send a problem report for you, showing it to you first, with personal details removed.

### One command

On Linux (and any Mac or Linux terminal), the line under Download installs it for your account. Then:

```sh
connorgo status          # is it running?
connorgo open            # open it in its own window
connorgo autostart off   # stop starting it at login (on: connorgo autostart on)
connorgo doctor          # diagnostics for a bug report (no passwords, usernames or tokens)
connorgo report "what went wrong"   # send a problem report, shown to you first
connorgo uninstall
```

To work on the code: `cd ts && npm ci && npm start` (see [ts/README.md](ts/README.md)).

### Docker

```sh
docker build -t connorgo .
docker run -d --name connorgo --restart unless-stopped -p 127.0.0.1:8101:8101 -v connorgo-data:/data connorgo
```

Publish the port to `127.0.0.1` as shown: ConnorGo has no password of its own (see [Security](#security)).
To keep it running on a Linux box or Raspberry Pi without Docker, `connorgo autostart on` works there too
(add `sudo loginctl enable-linger $USER` so it starts at boot), or see `deploy/connorgo.service`.

### Settings

All optional, as environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `CONNORGO_PORT` | `8101` | Port to listen on |
| `CONNORGO_HOST` | `127.0.0.1` | Address to listen on. Keep it local and use Tailscale for other devices. |
| `CONNORGO_HOME` | `~/.connorgo` | Where logins, game logs and settings are kept |

## Signing in to each server

Open **Me → Manage logins**. Saved logins live in `~/.connorgo/logins/` (readable only by you) and are never shown
again in the page.

- **OGS**: username and password, or, if you signed up with Google, GitHub or Facebook, **Connect with OGS**:
  1. On OGS go to *Settings → OAuth applications* (https://online-go.com/oauth2/applications/) and register an app:
     any name, client type **Public**, grant type **Authorization code**, redirect URI exactly as ConnorGo shows it
     (for example `http://localhost:8101/oauth/ogs/callback`). If you also open ConnorGo through Tailscale, add that
     address's `/oauth/ogs/callback` too.
  2. Paste the Client ID into ConnorGo and tap **Connect with OGS**.
- **KGS, IGS, DGS**: username and password (free accounts; KGS needs one even to watch).
- **PlayGo** *(experimental)*: email/username and password. If you signed up with Google, paste your PlayGo session
  instead: sign in at playgo.gg on a computer, open the developer tools (F12) → Application → Local Storage →
  playgo.gg, and copy the value of the key ending in `.refreshToken`. Treat it like a password.
- **Fox** *(experimental)*: an account with email or phone and a password. If you signed up with WeChat, QQ or Apple,
  set a password in the Fox app first. Watching works without an account.
- **Tygem** *(experimental)*: user ID and password from Tygem's international site. Tygem allows one sign-in per
  account, so the Tygem app can't sign in while ConnorGo is online (ConnorGo signs out after 20 idle minutes).

## Using it on your phone or tablet

At home, open `http://<your-computer's-address>:8101` only if you've set `CONNORGO_HOST` to listen on your network.
The recommended way, at home and away, is **Tailscale** (free for personal use):

1. Install [Tailscale](https://tailscale.com/download) on the computer running ConnorGo and on your phone, and sign in
   to both with the same account (Google works).
2. In ConnorGo open **Me → Phone or tablet → Turn on phone access** (or run `tailscale serve --bg 8101` yourself).
3. Open the `https://<computer>.<your-tailnet>.ts.net` link it shows on your phone.

Only your own Tailscale devices can reach it; nothing is opened to the internet. The computer has to stay on and awake.

## Experimental servers

PlayGo, Fox and Tygem don't offer a public way for other apps to connect, so ConnorGo talks to them the way their own
apps and websites do. They are **off by default**; turn them on under **Me → Experimental servers**. Before you do:

- They can stop working at any time when those services change their apps.
- **Those services may suspend accounts that sign in through an unofficial client.** Use them only if you accept that
  risk for your account.
- **Fox and Tygem connections aren't encrypted** (their own apps connect the same way). Your Tygem password and Fox's
  session token travel in readable form, so someone on the same network could see them. Use a password you don't use
  anywhere else. PlayGo uses an encrypted connection. Watching as a guest sends no login at all.
- ConnorGo never works around paid features or limits, and it doesn't automate play. Please keep it that way in forks.

## Updates

ConnorGo checks GitHub once a day for a new version (just two file downloads, no account or tracking; you can turn it
off in Me → Updates). When one is out, the Me tab shows a dot and **Me → Updates** lists what changed with an
**Update now** button. Updating downloads the new version, checks it, and restarts ConnorGo, which takes a few seconds.
The phone app updates like any app; with Docker, pull the new image instead.

## Reporting a problem

In the app, open **Me → Report a problem**, describe what happened, tap **Preview** to see exactly what will be sent
(saved logins, emails, IP addresses, account names and passwords are removed automatically; check the preview for
anything else private, like a name you typed, before you send), then **Send report**. No GitHub account needed. Reports go to
a private repo that only the developers can read, through a small relay in `worker/`. If you do have GitHub, you can
also open an issue here.

## Security

- ConnorGo has **no password of its own**. Anyone who can open the page can use your accounts, so it only listens on
  this computer by default and refuses requests that arrive through public tunnels and proxies (Tailscale Funnel,
  Cloudflare Tunnel, ngrok, or an nginx/Caddy proxy passing a public client address). Use `tailscale serve`, not
  `funnel`.
- It only accepts its own page: other websites open in your browser can't talk to it. It also only answers to names a
  website can't take over (localhost, IP addresses, Tailscale `.ts.net` and `.local` names, this computer's name), which
  stops "DNS rebinding" tricks.
- **Using your own domain** through a reverse proxy on your home network or Tailscale? Add the name to
  `CONNORGO_HOSTS` (comma-separated, for example `CONNORGO_HOSTS=go.example.com`). Your proxy must pass the real client
  address in `X-Forwarded-For` (Caddy and nginx do by default).
- If you really want a public address, put your own sign-in (for example a reverse proxy with authentication) in front
  of it and start it with `CONNORGO_ALLOW_PUBLIC=1`, plus `CONNORGO_HOSTS` with its name.
- Found a security problem? Please use **Me → Report a problem** rather
  than a public issue.

## How it works

One TypeScript core (`ts/packages/core`) runs everywhere: on a computer inside a small local server, on a phone inside
the app. The page talks only to that core, over a WebSocket (`/ws`) on a computer and directly in the app. Each server has an adapter that signs in,
keeps that server's connection and turns its protocol into common events (`games`, `game`, `move`, `clock`, `phase`,
...), so the page doesn't care which server a game is on. Every game you play is logged to
`~/.connorgo/gamelogs/` (one JSON-lines file per game) for history and debugging.

## License

MIT. This project is not affiliated with any of the Go servers above.

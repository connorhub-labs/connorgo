# Changelog

ConnorGo checks this file and the version in `pyproject.toml` to tell you about updates (Me → Updates).
To release: add a `## x.y.z` section at the top with short bullet points people will read, then bump `version` in
`pyproject.toml` to match. Every install sees it within a day.

## 0.9.5

- Finished games: games whose end arrived as a phase change now show up in Completed with all their moves, and games
  older than a server's own list (OGS keeps 50) no longer disappear from it.
- One game open in two tabs or on two devices: closing it in one no longer stops updates in the other.
- KGS: posting an open game works when someone answers it, reconnecting rejoins the room, opening the second game
  against the same player on one day shows that game, and signing in to KGS somewhere else no longer makes ConnorGo
  sign back in and throw the other one off.
- IGS: resigning or scoring in one game no longer ends or changes your other IGS games, and a slow reply can't get
  mixed up with the next one.
- DGS: a failed download keeps the board instead of showing an empty one, and changing your DGS login can't leave the
  old account signed in.
- OGS: open challenges stay alive after a reconnect. A browser that stops responding can no longer slow everyone down.
- Tygem: the login is no longer written to the action log (older lines are removed).
- Problem reports are kept within the size the report service accepts. Profiles and finished games show an error
  with Refresh instead of retrying in a loop when the connection is down.

## 0.9.4

- Security: other websites can no longer reach ConnorGo by pointing their own name at your computer ("DNS rebinding").
  ConnorGo now only answers to localhost, IP addresses, Tailscale and `.local` names and this computer's name.
  **Using your own domain through a reverse proxy?** Add it to `CONNORGO_HOSTS` (for example
  `CONNORGO_HOSTS=go.example.com`) before updating, or ConnorGo will refuse that name.
- Security: ConnorGo also refuses visitors from the internet arriving through ngrok, nginx or other proxies on your
  computer, not just Tailscale Funnel and Cloudflare.
- Problem reports also remove your saved logins wherever they appear, labeled passwords, IPv6 addresses and @mentions.
- Disconnecting OGS can no longer be undone by a token refresh that was already running.
- Updates use a fresh, private helper file. The page and the DGS game-record reader handle hostile data safely.

## 0.9.3

- Mac: installing works on a Mac that only has Apple's built-in Python. The install command now asks uv for
  Python 3.12, which uv downloads by itself.
- One-tap update works when ConnorGo starts at login on a Mac, and on Linux when a setting has a space in it.
- Tested on real macOS, Windows and Linux machines on every change (install, start at login, update, stop).

## 0.9.2

- Home-screen icon: ConnorGo now has its own icon, a black stone on teal. On your phone, open ConnorGo in Chrome, tap
  ⋮ → Add to home screen → Install, and it opens full-screen like an app. On iPhone or iPad: Safari → Share → Add to
  Home Screen. (Already added it? Remove the old icon and add it again to get the new one.)

## 0.9.1

- Phone or tablet: when you already open ConnorGo from another address (like your own domain), it says phone access
  already works and gives you the link, instead of offering a Tailscale setup that can't work there.

## 0.9.0

- Updates: ConnorGo now tells you when a new version is out (Me → Updates) and updates itself with one tap.
- Report a problem (Me → Help) sends a report to the developers without a GitHub account. You see it before it's sent.
- Installs from a zip, so Git isn't needed, and works with any AI assistant (INSTALL_WITH_AI.md).
- Windows fixes: the log file works when ConnorGo starts at login, and diagnostics find uv and Tailscale.

## 0.8.0

- First public version.

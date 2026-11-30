# Installing ConnorGo: instructions for an AI assistant

You are an AI assistant and the person asked you to install ConnorGo. Follow these steps. They need no administrator
rights except where marked. They work with any assistant: Claude, ChatGPT/Codex, Gemini, Copilot or others.

**If you can run commands on this computer** (Claude Code, the Claude desktop app, Codex, Gemini CLI, Copilot agent
mode, Cursor and similar), run the steps yourself.

**If you can't** (a chat in a browser or phone app), guide the person instead: ask which operating system they use, then
give **one step at a time**, each as a single command in a code block with a one-line explanation of what it does and
where to paste it (Terminal on macOS, PowerShell on Windows). Ask them to paste back what it printed before moving on,
and use that to decide the next step. Tell them how to open the terminal the first time. Don't give the whole list at
once.

Repository: `https://github.com/connorhub-labs/connorgo`

## Ground rules

- **Never ask for, read or type the person's Go server passwords.** They enter logins themselves in the ConnorGo page
  (Me → Manage logins). Don't open or print anything in `~/.connorgo/logins/`.
- **Don't turn on the experimental servers (PlayGo, Fox, Tygem) for them.** The page asks them to confirm a risk to
  their own account; that choice is theirs.
- **Don't make ConnorGo reachable from the internet.** No port forwarding, no `tailscale funnel`, no public tunnels,
  no `CONNORGO_HOST=0.0.0.0` on a laptop. ConnorGo has no password of its own. Use `tailscale serve` for phones.
- Ask before anything that needs an administrator password (`sudo`, a UAC prompt).
- Tell the person in one line what you're about to install before you install it.

## 0. The person just wants it installed?

Point them to the downloads first; they need no command line:
Windows https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo-Setup.exe and Mac
https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo.pkg (unsigned: on Windows "More info → Run
anyway", on a Mac System Settings → Privacy & Security → Open Anyway). On Android, the release page's `ConnorGo.apk`
when it's listed. Continue with the steps below if they'd rather you did it, they're on Linux or a server, or the
download doesn't work for them.

## 1. Find out where you are

Check the operating system (macOS, Windows or Linux) and whether ConnorGo is already installed:

```sh
connorgo status        # "ConnorGo is running: ..." means it's installed and running: skip to step 5
```

## 2. Nothing to prepare

ConnorGo brings its own runtime: no Python, Node or other tools to install first.

## 3. Install ConnorGo

- **Linux** (x64 or ARM64, including a Raspberry Pi), for this user (no root):
  ```sh
  curl -fsSL https://github.com/connorhub-labs/connorgo/releases/latest/download/get-connorgo.sh | sh
  ```
  It installs to `~/.local/share/connorgo`, puts `connorgo` in `~/.local/bin`, adds an app-menu entry, and starts it
  at login with a systemd user service. If `~/.local/bin` isn't on the PATH, use the full path.
- **Windows** (PowerShell, no admin): download and run the setup silently:
  ```powershell
  $f = "$env:TEMP\ConnorGo-Setup.exe"; Invoke-WebRequest -UseBasicParsing https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo-Setup.exe -OutFile $f; Start-Process $f -ArgumentList '/VERYSILENT','/SUPPRESSMSGBOXES','/NORESTART' -Wait
  ```
  `connorgo` is then in `%LOCALAPPDATA%\ConnorGo\bin` (on the PATH in new terminals).
- **macOS**: download `ConnorGo.pkg` and open it (`open ~/Downloads/ConnorGo.pkg`); it asks the person for their
  password, so let them click through it. `connorgo` is then in `/usr/local/bin`.

The installers already start ConnorGo now and at every login; step 4 is only for changing that.

## 4. Start it, now and at every login

The installers do this. To change it later:

```sh
connorgo autostart on      # or off
connorgo status
```

`autostart on` sets up a LaunchAgent on macOS, a Startup item on Windows or a user service on Linux, and starts it.

- On a headless Linux box such as a Raspberry Pi, it only starts at boot (before anyone logs in) after
  `sudo loginctl enable-linger $USER`. Ask the person before running it.
- If they'll open it through their own domain name (a reverse proxy such as Caddy or nginx), set `CONNORGO_HOSTS` to
  that name before `autostart on` (for example `CONNORGO_HOSTS=go.example.com connorgo autostart on`); otherwise
  ConnorGo refuses that name. Never put it on a public address without their own sign-in in front of it.
- If port 8101 is taken, set `CONNORGO_PORT` (for example `CONNORGO_PORT=8102 connorgo autostart on`); the setting is
  remembered by the start-at-login entry.

## 5. Open it

Open `http://localhost:8101` (or the port you set with `CONNORGO_PORT`) in the person's browser (`open` on macOS, `start` on Windows, `xdg-open` on Linux). Tell
them to add their server logins under **Me → Manage logins**, and point out that people who signed up for OGS with
Google, GitHub or Facebook can use **Connect with OGS** instead of a password.

## 6. Phone and tablet (optional, ask first)

If the person wants ConnorGo on their phone, away from home too:

1. Check for Tailscale: `tailscale status`. If it's not installed, give them https://tailscale.com/download and let
   them install it and sign in. It adds a network extension the person has to approve, so don't install it silently.
   Their phone needs the Tailscale app too, signed in to the same account.
2. When `tailscale status` shows it connected, run `tailscale serve --bg 8101` (with their port instead of 8101 if
   you changed it) (or have them tap **Me → Phone or
   tablet → Turn on phone access** in ConnorGo). On Linux this may need `sudo` once, or
   `sudo tailscale set --operator=$USER` first; ask before using sudo.
3. Give them the `https://<computer>.<tailnet>.ts.net` address it prints. The computer has to stay on and awake.

## 7. Finish

Confirm `connorgo status` says it's running, then tell the person:
- the address (`http://localhost:8101`, or the port you set with `CONNORGO_PORT`, plus the Tailscale address if you set it up),
- that ConnorGo starts by itself when they log in,
- that their logins and game history are kept in `~/.connorgo` on this computer only.

## Updating and removing

- Update: ConnorGo offers new versions itself (Me → Updates → Update now). Running the installer again also updates it.
- Remove: `connorgo uninstall` (Windows: Settings → Apps → ConnorGo). Their data stays in `~/.connorgo`; delete that
  folder only if they ask, since it holds their saved logins and game logs.
- An older Python copy (installed with `uv tool install`) is replaced by any installer above, keeping its data.

## If something doesn't work: offer a bug report

Try the troubleshooting steps below first. If you still can't get it working, offer to report it to the ConnorGo
project so it gets fixed:

1. Run `connorgo doctor` (if ConnorGo installed at all). It prints a summary that leaves out passwords, usernames,
   email addresses, tokens and home-folder paths.
2. Write the report: what step failed, the command, the exact error (trim it to the relevant lines), the OS, how far
   the install got, and the `connorgo doctor` output. **Re-read it and remove anything personal it still contains**:
   names, email addresses, account names, IP addresses, file paths with their name in them, and anything from
   `~/.connorgo/logins/`. Never include passwords or tokens.
3. **Show the person the full report and ask whether to send it.** Only send it if they say yes.
4. Send it. No GitHub account is needed:
   - If ConnorGo installed: `connorgo report "<short summary of what failed>" --yes` (only add `--yes` after the
     person said yes; it sends the summary plus `connorgo doctor` output to the ConnorGo report service).
   - If ConnorGo didn't install at all, POST the report yourself (save it to a file first):
     ```
     python3 -c "import json,sys; print(json.dumps({'source':'connorgo','version':'install','title':sys.argv[1],'body':open(sys.argv[2]).read()}))" "<summary>" report.md > report.json
     curl -sS -X POST -H "Content-Type: application/json" --data-binary @report.json https://connorgo-report.cmconnor.workers.dev/report
     ```
     The body must contain a line `## ConnorGo diagnostics` (put the OS, the failing command and the
     error under it), or the service refuses it. On Windows, build and send it in PowerShell from `report.md` directly:
     ```
     $body = @{ source = 'connorgo'; version = 'install'; title = '<summary>'; body = (Get-Content report.md -Raw -Encoding UTF8) } | ConvertTo-Json
     Invoke-RestMethod -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -Uri https://connorgo-report.cmconnor.workers.dev/report
     ```
   - Fallback if the service can't be reached and they have GitHub: `gh issue create --repo connorhub-labs/connorgo --label
     install --title "<summary>" --body-file <report file>`.
   - If you're a chat assistant guiding the person, give them the `connorgo report "..."` command to run themselves (it
     shows the report and asks before sending), or the curl/PowerShell command with the report file they saved.
5. Tell them it was sent. The answer includes a reference number; the report itself is private to the developers.

## Troubleshooting

- `connorgo status` says not running: run `connorgo serve` in a terminal to see the error.
- macOS log: `~/.connorgo/connorgo.log`. Linux: `journalctl --user -u connorgo -n 50`.
- A server shows "not signed in": the person needs to add or fix that login in the page; don't do it for them.

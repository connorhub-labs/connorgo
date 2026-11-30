# Installing ConnorGo: instructions for an AI assistant

You are an AI assistant and the person asked you to install ConnorGo. Follow these steps. They need no administrator
rights except where marked. They work with any assistant: Claude, ChatGPT/Codex, Gemini, Copilot or others.

**If you can run commands on this computer** (Claude Code, the Claude desktop app, Codex, Gemini CLI, Copilot agent
mode, Cursor and similar), run the steps yourself.

**If you can't** (a chat in a browser or phone app), guide the person instead: ask which device they use, then give
**one step at a time** (which link to open, what to click or tap) and ask what they see before moving on. Don't give the
whole list at once.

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

## 1. Find out where you are

Ask (or check) which device they're installing on: Windows, Mac, Linux (x64 or ARM64), Android, or iPhone/iPad. On a
computer, check whether ConnorGo is already there:

```sh
connorgo status        # "ConnorGo is running: ..." means it's installed and running: skip to step 3
```

## 2. Install it with the download

ConnorGo is installed only from its downloads on the latest release
(https://github.com/connorhub-labs/connorgo/releases/latest). Each one carries everything it needs. Walk the person
through the steps for their device (the README's Install section has the same steps):

- **Windows:** download https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo-Setup.exe and open
  it. On "Windows protected your PC": **More info → Run anyway**. No administrator password.
- **Mac:** download https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo.pkg and open it. If
  macOS can't verify it: **System Settings → Privacy & Security → Open Anyway**. The installer asks for their Mac
  password: let them type it.
- **Linux:** download `connorgo-linux-x64.tar.gz` (most PCs) or `connorgo-linux-arm64.tar.gz` (Raspberry Pi) from
  https://github.com/connorhub-labs/connorgo/releases/latest/download/, unpack it, and run `connorgo/install.sh` (no
  sudo). On a Pi that should start at boot with no one logged in, `sudo loginctl enable-linger $USER` (ask first).
- **Android:** on the phone, open https://github.com/connorhub-labs/connorgo/releases/latest/download/ConnorGo.apk,
  open the download, allow installing from that app if asked (**Settings → Allow from this source**), tap **Install**,
  and if Play Protect warns, **More details → Install anyway**. Then skip to step 5; steps 3 and 4 are for computers.
- **iPhone/iPad:** there's no app yet. Install ConnorGo on one of their computers and set up step 4.

If you can run commands on their computer, you may download the file and open it for them, but the person clicks
through any security prompt and types any password themselves.

The computer installers start ConnorGo now and at every login, so there's nothing more to set up.

## 3. Open it

The installers open ConnorGo in its own window when they finish; later, it's ConnorGo in the Start menu, Applications
or the app menu (or `connorgo open`, or `http://localhost:8101` in a browser). Tell them to add their server logins under **Me → Manage logins**, and point out that people who signed up for OGS with
Google, GitHub or Facebook can use **Connect with OGS** instead of a password.

## 4. Phone and tablet through this computer (optional, ask first)

If the person wants ConnorGo on their phone, away from home too:

1. Check for Tailscale: `tailscale status`. If it's not installed, give them https://tailscale.com/download and let
   them install it and sign in. It adds a network extension the person has to approve, so don't install it silently.
   Their phone needs the Tailscale app too, signed in to the same account.
2. When `tailscale status` shows it connected, run `tailscale serve --bg 8101` (or have them tap **Me → Phone or
   tablet → Turn on phone access** in ConnorGo). On Linux this may need `sudo` once, or
   `sudo tailscale set --operator=$USER` first; ask before using sudo.
3. Give them the `https://<computer>.<tailnet>.ts.net` address it prints. The computer has to stay on and awake.

## 5. Finish

Confirm `connorgo status` says it's running, then tell the person:
- how to open it (and the Tailscale address if you set it up),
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

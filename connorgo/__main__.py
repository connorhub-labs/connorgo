"""ConnorGo command line.

    connorgo                 run ConnorGo (open http://localhost:8101)
    connorgo --open          run it and open the page in your browser
    connorgo autostart on    start ConnorGo now and every time you log in (Mac, Windows, Linux)
    connorgo autostart off   stop starting it at login (and stop the running copy)
    connorgo autostart       show whether it starts at login
    connorgo status          is ConnorGo running? prints its address
    connorgo doctor          a diagnostic summary for bug reports (no passwords, usernames or tokens)
    connorgo --version
"""
import json
import os
import pathlib
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("CONNORGO_PORT", "8101"))
URL = f"http://localhost:{PORT}"
LABEL = "com.connorgo"


def run(open_browser=False):
    # the server modules import each other by plain name (server, kgs, igs, ...)
    sys.path.insert(0, HERE)
    if open_browser:
        import threading
        import webbrowser
        threading.Timer(2.0, lambda: webbrowser.open(URL)).start()
    import server
    server.main()


def running():
    try:
        with urllib.request.urlopen(URL + "/api/settings", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


# ---------- start at login ----------
def _python(windowless=False):
    exe = pathlib.Path(sys.executable)
    if windowless and os.name == "nt":
        w = exe.with_name("pythonw.exe")
        if w.exists():
            return str(w)
    return str(exe)


def _env_lines():
    keep = {k: v for k, v in os.environ.items() if k.startswith("CONNORGO_")}
    return keep


def autostart(action):
    if sys.platform == "darwin":
        return _mac(action)
    if os.name == "nt":
        return _windows(action)
    return _linux(action)


def _mac(action):
    plist = pathlib.Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
    log = pathlib.Path.home() / ".connorgo" / "connorgo-stdout.log"
    if action == "status":
        print("on" if plist.exists() else "off")
        return 0
    if action == "off":
        subprocess.run(["launchctl", "unload", "-w", str(plist)], capture_output=True)
        plist.unlink(missing_ok=True)
        print("ConnorGo will no longer start at login.")
        return 0
    log.parent.mkdir(parents=True, exist_ok=True)
    env = "".join(f"<key>{k}</key><string>{v}</string>" for k, v in _env_lines().items())
    plist.parent.mkdir(parents=True, exist_ok=True)
    plist.write_text(f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>{LABEL}</string>
<key>ProgramArguments</key><array><string>{_python()}</string><string>-m</string><string>connorgo</string></array>
<key>EnvironmentVariables</key><dict>{env}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>{log}</string>
<key>StandardErrorPath</key><string>{log}</string>
</dict></plist>
""")
    subprocess.run(["launchctl", "unload", "-w", str(plist)], capture_output=True)
    r = subprocess.run(["launchctl", "load", "-w", str(plist)], capture_output=True, text=True)
    if r.returncode != 0:
        print("Couldn't start it with launchctl:", r.stderr.strip())
        return 1
    print(f"ConnorGo is running and will start at login. Open {URL}")
    return 0


def _windows(action):
    startup = pathlib.Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    vbs = startup / "ConnorGo.vbs"
    if action == "status":
        print("on" if vbs.exists() else "off")
        return 0
    if action == "off":
        vbs.unlink(missing_ok=True)
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-m connorgo*' } | "
                        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], capture_output=True)
        print("ConnorGo will no longer start at login, and the running copy was stopped.")
        return 0
    startup.mkdir(parents=True, exist_ok=True)
    env = "".join(f'sh.Environment("Process")("{k}") = "{v}"\r\n' for k, v in _env_lines().items())
    vbs.write_text('Set sh = CreateObject("WScript.Shell")\r\n' + env +
                   f'sh.Run """{_python(windowless=True)}"" -m connorgo", 0, False\r\n', encoding="utf-8")
    if not running():
        subprocess.run(["wscript", str(vbs)])
    print(f"ConnorGo is running and will start at login. Open {URL}")
    return 0


def _linux(action):
    unit = pathlib.Path.home() / ".config" / "systemd" / "user" / "connorgo.service"
    if action == "status":
        print("on" if unit.exists() else "off")
        return 0
    if action == "off":
        subprocess.run(["systemctl", "--user", "disable", "--now", "connorgo"], capture_output=True)
        unit.unlink(missing_ok=True)
        subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)
        print("ConnorGo will no longer start at login, and the running copy was stopped.")
        return 0
    env = "".join(f"Environment={k}={v}\n" for k, v in _env_lines().items())
    unit.parent.mkdir(parents=True, exist_ok=True)
    unit.write_text(f"""[Unit]
Description=ConnorGo web client for online Go servers
After=network-online.target

[Service]
{env}ExecStart={_python()} -m connorgo
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
""")
    for cmd in (["daemon-reload"], ["enable", "--now", "connorgo"]):
        r = subprocess.run(["systemctl", "--user", *cmd], capture_output=True, text=True)
        if r.returncode != 0:
            print("systemctl failed:", r.stderr.strip())
            return 1
    print(f"ConnorGo is running and will start at login. Open {URL}")
    print("On a headless machine (like a Raspberry Pi) it only starts at boot after: sudo loginctl enable-linger $USER")
    return 0


# ---------- diagnostics for bug reports ----------
def redact(text):
    """Strip things a public bug report must not contain: home folder paths, emails, tokens, login names."""
    import re
    home = str(pathlib.Path.home())
    text = text.replace(home, "~")
    user = os.environ.get("USER") or os.environ.get("USERNAME") or ""
    if len(user) > 2:
        text = re.sub(re.escape(user), "<user>", text, flags=re.I)
    text = re.sub(r"[\w.+-]+@[\w-]+\.[\w.-]+", "<email>", text)
    text = re.sub(r"\b(eyJ[\w-]+\.[\w-]+\.[\w-]+|[A-Za-z0-9_\-]{40,})\b", "<token>", text)
    text = re.sub(r"\(user [^)]*\)", "(user <name>)", text)
    text = re.sub(r"(?i)\b(signed in as|logged in as|connected as|watching as)\s+[^\s,;)]+", r"\1 <name>", text)
    text = re.sub(r"(?i)\b(username|user|login|uid)\s*[:=]\s*[^\s,;)]+", r"\1=<name>", text)
    text = re.sub(r"(?i)\buid\s+\d+", "uid <n>", text)
    text = re.sub(r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b", lambda m: m.group(0) if m.group(0).startswith(("127.", "0.")) else "<ip>", text)
    return text


def doctor():
    import platform
    import shutil
    lines = ["## ConnorGo diagnostics", ""]
    try:
        from importlib.metadata import version
        v = version("connorgo")
    except Exception:
        v = "unknown"
    lines += [f"- ConnorGo: {v}", f"- OS: {platform.platform()}", f"- Python: {platform.python_version()} ({sys.executable})",
              f"- Port: {PORT}", f"- Running: {'yes' if running() else 'no'}"]
    try:
        print_ = sys.stdout
        import io
        buf = io.StringIO()
        sys.stdout = buf
        autostart("status")
        sys.stdout = print_
        lines.append(f"- Autostart: {buf.getvalue().strip()}")
    except Exception as e:
        sys.stdout = print_
        lines.append(f"- Autostart: unknown ({e})")
    lines.append(f"- uv: {'yes' if shutil.which('uv') else 'no'} · Tailscale: {'yes' if shutil.which('tailscale') else 'no'}")
    if running():
        try:
            with urllib.request.urlopen(URL + "/api/settings", timeout=3) as r:
                lines.append(f"- Experimental servers on: {', '.join(json.load(r).get('experimental') or []) or 'none'}")
        except Exception:
            pass
    log = pathlib.Path.home() / ".connorgo" / "connorgo.log"
    tail = []
    for p in (log, log.with_name("connorgo-stdout.log")):
        if p.exists():
            tail = p.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]
            break
    lines += ["", "### Last log lines", "```", *(tail or ["(no log yet)"]), "```"]
    print(redact("\n".join(lines)))
    return 0


def main():
    args = sys.argv[1:]
    if args[:1] in (["-h"], ["--help"], ["help"]):
        print(__doc__)
        return 0
    if args[:1] == ["--version"]:
        try:
            from importlib.metadata import version
            print(version("connorgo"))
        except Exception:
            print("unknown")
        return 0
    if args[:1] == ["status"]:
        if running():
            print(f"ConnorGo is running: {URL}")
            return 0
        print("ConnorGo is not running")
        return 1
    if args[:1] == ["doctor"]:
        return doctor()
    if args[:1] == ["autostart"]:
        action = args[1] if len(args) > 1 else "status"
        if action not in ("on", "off", "status"):
            print("usage: connorgo autostart [on|off]")
            return 2
        return autostart(action)
    run(open_browser="--open" in args)
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)

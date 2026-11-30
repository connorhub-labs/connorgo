"""ConnorGo command line.

    connorgo                 run ConnorGo (open http://localhost:8101)
    connorgo --open          run it and open the page in your browser
    connorgo autostart on    start ConnorGo now and every time you log in (Mac, Windows, Linux)
    connorgo autostart off   stop starting it at login (and stop the running copy)
    connorgo autostart       show whether it starts at login
    connorgo status          is ConnorGo running? prints its address
    connorgo doctor          a diagnostic summary for bug reports (no passwords, usernames or tokens)
    connorgo report "what went wrong"
                             show that summary with your note, and send it to the ConnorGo developers if you agree
                             (no GitHub account needed)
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
# the modules import each other by plain name (server, kgs, igs, diag, ...)
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def run(open_browser=False):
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
    from xml.sax.saxutils import escape
    env = "".join(f"<key>{escape(k)}</key><string>{escape(v)}</string>" for k, v in _env_lines().items())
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
    # quoted, so a value with spaces stays whole; systemd also reads % and \ specially
    esc = lambda s: s.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    env = "".join(f'Environment="{esc(k)}={esc(v)}"\n' for k, v in _env_lines().items())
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
def _diagnostics():
    import io
    import diag
    buf = io.StringIO()
    old = sys.stdout
    try:
        sys.stdout = buf
        autostart("status")
    except Exception as e:
        buf.write(f"unknown ({e})")
    finally:
        sys.stdout = old
    exp = servers = None
    if running():
        try:
            with urllib.request.urlopen(URL + "/api/settings", timeout=3) as r:
                exp = json.load(r).get("experimental") or []
            with urllib.request.urlopen(URL + "/api/report/status", timeout=3) as r:
                servers = json.load(r).get("servers")
        except Exception:
            pass
    return diag.summary(running=running(), autostart=buf.getvalue().strip(), servers=servers, experimental=exp, port=PORT)


def doctor():
    print(_diagnostics())
    return 0


def report(args):
    """connorgo report "what went wrong" [--yes]: show the report, then send it to the ConnorGo report service."""
    import diag
    yes = "--yes" in args
    what = " ".join(a for a in args if a != "--yes").strip()
    if not what:
        print('Usage: connorgo report "what went wrong" [--yes]')
        return 2
    title, body = diag.build_report(what, _diagnostics())
    print(body)
    print("\n---\nThis is everything that will be sent. Names, emails, IP addresses and tokens are already removed.")
    if not yes:
        try:
            if input("Send it? [y/N] ").strip().lower() not in ("y", "yes"):
                print("Not sent.")
                return 1
        except EOFError:
            print("Not sent (no answer). Add --yes once the person has agreed.")
            return 1
    print("Sending…")
    try:
        url = diag.send_report(title, body)
    except RuntimeError as e:
        print(f"Failed: {e}")
        return 1
    print(f"Sent. Report: {url}" if url else "Sent.")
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
    if args[:1] == ["report"]:
        return report(args[1:])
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

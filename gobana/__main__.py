"""Gobana command line.

    gobana                 run Gobana (open http://localhost:8101)
    gobana --open          run it and open the page
    gobana open            open Gobana in its own app window (Edge/Chrome), or a browser tab
    gobana autostart on    start Gobana now and every time you log in (Mac, Windows, Linux)
    gobana autostart off   stop starting it at login (and stop the running copy)
    gobana autostart       show whether it starts at login
    gobana status          is Gobana running? prints its address
    gobana doctor          a diagnostic summary for bug reports (no passwords, usernames or tokens)
    gobana report "what went wrong"
                             show that summary with your note, and send it to the Gobana developers if you agree
                             (no GitHub account needed)
    gobana tray            the tray / menu-bar icon (starts at login with Gobana when it's installed)
    gobana uninstall       stop it, remove it from login, and uninstall it (your data in ~/.gobana stays)
    gobana --version
"""
import json
import os
import pathlib
import subprocess
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("GOBANA_PORT", "8101"))
URL = f"http://localhost:{PORT}"
# checks go to 127.0.0.1: the server is IPv4-only and Windows tries ::1 first for "localhost" (~2 s delay)
PROBE = f"http://127.0.0.1:{PORT}"
LABEL = "com.gobana"
TRAY_LABEL = "com.gobana.tray"


def _tray_ok():
    import tray
    return tray.available()
# the modules import each other by plain name (server, kgs, igs, diag, ...)
if HERE not in sys.path:
    sys.path.insert(0, HERE)


def run(open_browser=False):
    if open_browser:
        import threading
        from appwindow import open_app
        threading.Timer(2.0, lambda: open_app(URL)).start()
    import server
    server.main()


def running():
    try:
        with urllib.request.urlopen(PROBE + "/api/settings", timeout=3) as r:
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
    keep = {k: v for k, v in os.environ.items() if k.startswith("GOBANA_")}
    return keep


def autostart(action):
    if sys.platform == "darwin":
        return _mac(action)
    if os.name == "nt":
        return _windows(action)
    return _linux(action)


def _mac(action):
    plist = pathlib.Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"
    log = pathlib.Path.home() / ".gobana" / "gobana-stdout.log"
    if action == "status":
        print("on" if plist.exists() else "off")
        return 0
    tray_plist = plist.with_name(f"{TRAY_LABEL}.plist")
    if action == "off":
        for p in (tray_plist, plist):
            subprocess.run(["launchctl", "unload", "-w", str(p)], capture_output=True)
            p.unlink(missing_ok=True)
        print("Gobana will no longer start at login.")
        return 0
    log.parent.mkdir(parents=True, exist_ok=True)
    import plistlib
    plist.parent.mkdir(parents=True, exist_ok=True)
    with open(plist, "wb") as f:              # plistlib escapes every value, whatever the paths contain
        plistlib.dump({"Label": LABEL, "ProgramArguments": [_python(), "-m", "gobana"],
                       "EnvironmentVariables": dict(_env_lines()), "RunAtLoad": True, "KeepAlive": True,
                       "StandardOutPath": str(log), "StandardErrorPath": str(log)}, f)
    subprocess.run(["launchctl", "unload", "-w", str(plist)], capture_output=True)
    r = subprocess.run(["launchctl", "load", "-w", str(plist)], capture_output=True, text=True)
    if r.returncode != 0:
        print("Couldn't start it with launchctl:", r.stderr.strip())
        return 1
    if _tray_ok():
        # the menu-bar icon: only in a logged-in desktop session, and not restarted if the person hides it
        with open(tray_plist, "wb") as f:
            plistlib.dump({"Label": TRAY_LABEL, "ProgramArguments": [_python(), "-m", "gobana", "tray"],
                           "EnvironmentVariables": dict(_env_lines()), "RunAtLoad": True, "KeepAlive": False,
                           "LimitLoadToSessionType": "Aqua", "StandardOutPath": str(log),
                           "StandardErrorPath": str(log)}, f)
        subprocess.run(["launchctl", "unload", "-w", str(tray_plist)], capture_output=True)
        subprocess.run(["launchctl", "load", "-w", str(tray_plist)], capture_output=True)
    print(f"Gobana is running and will start at login. Open {URL}")
    return 0


def _windows(action):
    startup = pathlib.Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    vbs = startup / "Gobana.vbs"
    if action == "status":
        print("on" if vbs.exists() else "off")
        return 0
    tray_vbs = startup / "Gobana Tray.vbs"
    if action == "off":
        vbs.unlink(missing_ok=True)
        tray_vbs.unlink(missing_ok=True)
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-m gobana*' } | "
                        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], capture_output=True)
        print("Gobana will no longer start at login, and the running copy was stopped.")
        return 0
    startup.mkdir(parents=True, exist_ok=True)
    env = "".join(f'sh.Environment("Process")("{k}") = "{v}"\r\n' for k, v in _env_lines().items())
    vbs.write_text('Set sh = CreateObject("WScript.Shell")\r\n' + env +
                   f'sh.Run """{_python(windowless=True)}"" -m gobana", 0, False\r\n', encoding="utf-8")
    if not running():
        subprocess.run(["wscript", str(vbs)])
    if _tray_ok():
        tray_vbs.write_text('Set sh = CreateObject("WScript.Shell")\r\n' + env +
                            f'sh.Run """{_python(windowless=True)}"" -m gobana tray", 0, False\r\n', encoding="utf-8")
        tray_running = subprocess.run(["powershell", "-NoProfile", "-Command",
                                       "@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*gobana tray*' "
                                       "-and $_.CommandLine -notlike '*Get-CimInstance*' }).Count"],
                                      capture_output=True, text=True).stdout.strip()
        if tray_running in ("", "0"):
            subprocess.run(["wscript", str(tray_vbs)])
    print(f"Gobana is running and will start at login. Open {URL}")
    return 0


def _linux(action):
    unit = pathlib.Path.home() / ".config" / "systemd" / "user" / "gobana.service"
    if action == "status":
        print("on" if unit.exists() else "off")
        return 0
    if action == "off":
        subprocess.run(["systemctl", "--user", "disable", "--now", "gobana"], capture_output=True)
        unit.unlink(missing_ok=True)
        subprocess.run(["systemctl", "--user", "daemon-reload"], capture_output=True)
        print("Gobana will no longer start at login, and the running copy was stopped.")
        return 0
    # quoted, so a value with spaces stays whole; systemd also reads % and \ specially
    esc = lambda s: s.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%")
    env = "".join(f'Environment="{esc(k)}={esc(v)}"\n' for k, v in _env_lines().items())
    unit.parent.mkdir(parents=True, exist_ok=True)
    unit.write_text(f"""[Unit]
Description=Gobana web client for online Go servers
After=network-online.target

[Service]
{env}ExecStart="{esc(_python())}" -m gobana
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
""")
    for cmd in (["daemon-reload"], ["enable", "--now", "gobana"]):
        r = subprocess.run(["systemctl", "--user", *cmd], capture_output=True, text=True)
        if r.returncode != 0:
            print("systemctl failed:", r.stderr.strip())
            return 1
    print(f"Gobana is running and will start at login. Open {URL}")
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
            with urllib.request.urlopen(PROBE + "/api/settings", timeout=3) as r:
                exp = json.load(r).get("experimental") or []
            with urllib.request.urlopen(PROBE + "/api/report/status", timeout=3) as r:
                servers = json.load(r).get("servers")
        except Exception:
            pass
    return diag.summary(running=running(), autostart=buf.getvalue().strip(), servers=servers, experimental=exp, port=PORT)


def doctor():
    print(_diagnostics())
    return 0


def report(args):
    """gobana report "what went wrong" [--yes]: show the report, then send it to the Gobana report service."""
    import diag
    yes = "--yes" in args
    what = " ".join(a for a in args if a != "--yes").strip()
    if not what:
        print('Usage: gobana report "what went wrong" [--yes]')
        return 2
    title, body = diag.build_report(what, _diagnostics())
    print(body)
    print("\n---\nThis is everything that will be sent. Saved logins, emails, IP addresses, account names and tokens are"
          " removed automatically, but check it: if you see anything private (a name in your description, say), answer"
          " no and run it again without it.")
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


def uninstall():
    """Stop Gobana, remove it from login, then uninstall the tool. ~/.gobana (logins, game logs) stays."""
    autostart("off")
    import updater
    uv = updater.find_uv()
    if not uv:
        print("Removed from login. uv wasn't found, so remove the program the way you installed it.")
        return 1
    print("Uninstalling Gobana… (your logins and game logs in ~/.gobana stay; delete that folder to remove them)")
    if os.name == "nt":
        # this program's own files are in use until it exits: uninstall from a separate process a moment later
        cmd = f'Start-Sleep 2; & "{uv}" tool uninstall gobana'
        subprocess.Popen(["powershell", "-NoProfile", "-WindowStyle", "Hidden", "-Command", cmd],
                         creationflags=0x00000008 | 0x00000200, close_fds=True)
        return 0
    os.execv(uv, [uv, "tool", "uninstall", "gobana"])


def main():
    args = sys.argv[1:]
    # once: ~/.connorgo (before the rename) becomes ~/.gobana, so the logins stay (not for a quick question)
    if args[:1] not in (["-h"], ["--help"], ["help"], ["--version"], ["status"]):
        from home import migrate_home
        if migrate_home():
            print(f"Gobana (formerly ConnorGo): your logins and settings are now in {pathlib.Path.home() / '.gobana'}")
    if args[:1] in (["-h"], ["--help"], ["help"]):
        print(__doc__)
        return 0
    if args[:1] == ["--version"]:
        try:
            from importlib.metadata import version
            print(version("gobana"))
        except Exception:
            print("unknown")
        return 0
    if args[:1] == ["status"]:
        if running():
            print(f"Gobana is running: {URL}")
            return 0
        print("Gobana is not running")
        return 1
    if args[:1] == ["open"]:
        from appwindow import open_app
        open_app(URL)
        return 0
    if args[:1] == ["doctor"]:
        return doctor()
    if args[:1] == ["report"]:
        return report(args[1:])
    if args[:1] == ["tray"]:
        import tray
        return tray.check() if "--check" in args else tray.main()
    if args[:1] == ["uninstall"]:
        return uninstall()
    if args[:1] == ["autostart"]:
        action = args[1] if len(args) > 1 else "status"
        if action not in ("on", "off", "status"):
            print("usage: gobana autostart [on|off]")
            return 2
        return autostart(action)
    run(open_browser="--open" in args)
    return 0


if __name__ == "__main__":
    sys.exit(main() or 0)

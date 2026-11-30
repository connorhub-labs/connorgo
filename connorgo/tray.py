"""The ConnorGo icon in the Windows tray / Mac menu bar: open the page, see whether it's running, restart it.

A separate small process (`connorgo tray`), started at login next to ConnorGo itself, so a problem in the tray can
never take the server down. Needs the optional "tray" extra (pystray + Pillow), which the setup apps install.
"""
import os
import pathlib
import subprocess
import sys
import threading
import time
import urllib.request

HERE = pathlib.Path(__file__).resolve().parent
PORT = int(os.environ.get("CONNORGO_PORT", "8101"))
URL = f"http://localhost:{PORT}"
# checks go to 127.0.0.1: the server is IPv4-only and Windows tries ::1 first for "localhost" (~2 s delay)
PROBE = f"http://127.0.0.1:{PORT}"


def running():
    try:
        with urllib.request.urlopen(PROBE + "/api/settings", timeout=3) as r:
            return r.status == 200
    except Exception:
        return False


def restart_server():
    """Restart ConnorGo the way it was started at login."""
    if os.name == "nt":
        flags = 0x08000000                                       # no console window
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-m connorgo*' -and "
                        "$_.CommandLine -notlike '*connorgo tray*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"],
                       capture_output=True, creationflags=flags)
        vbs = pathlib.Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup" / "ConnorGo.vbs"
        if vbs.exists():
            subprocess.Popen(["wscript", str(vbs)], creationflags=flags)
    elif sys.platform == "darwin":
        subprocess.run(["launchctl", "kickstart", "-k", f"gui/{os.getuid()}/com.connorgo"], capture_output=True)
    else:
        subprocess.run(["systemctl", "--user", "restart", "connorgo"], capture_output=True)


def icon_image():
    from PIL import Image
    return Image.open(HERE / "static" / "icon-192.png")


def check():
    """`connorgo tray --check`: can the tray run here? (used by the installer tests)"""
    import pystray  # noqa: F401
    icon_image().load()
    print("tray ok")
    return 0


def main():
    import pystray
    state = {"up": running()}

    def open_page(icon=None, item=None):
        from appwindow import open_app
        open_app(URL)

    def restart(icon, item):
        threading.Thread(target=restart_server, daemon=True).start()

    def hide(icon, item):
        icon.stop()                                              # until the next login

    menu = pystray.Menu(
        pystray.MenuItem("Open ConnorGo", open_page, default=True),
        pystray.MenuItem(lambda item: "ConnorGo is running" if state["up"] else "ConnorGo isn't running", None,
                         enabled=False),
        pystray.Menu.SEPARATOR,
        pystray.MenuItem("Restart ConnorGo", restart),
        pystray.MenuItem("Hide this icon", hide),
    )
    icon = pystray.Icon("ConnorGo", icon_image(), "ConnorGo", menu)

    def watch():
        while True:
            up = running()
            if up != state["up"]:
                state["up"] = up
                icon.title = "ConnorGo" if up else "ConnorGo (not running)"
                try:
                    icon.update_menu()
                except Exception:
                    pass
            time.sleep(10)

    if sys.platform == "darwin":
        try:                                     # a menu-bar item only: no Dock icon for this helper
            import AppKit
            AppKit.NSApplication.sharedApplication().setActivationPolicy_(1)   # Accessory
        except Exception:
            pass
    threading.Thread(target=watch, daemon=True).start()
    icon.run()
    return 0


def available():
    try:
        import pystray  # noqa: F401
        import PIL  # noqa: F401
        return True
    except Exception:
        return False

"""Open ConnorGo in its own app window (no address bar, ConnorGo's icon) instead of a browser tab.

Uses the --app mode of a Chromium browser: Edge (on every Windows 10/11 PC), Chrome, Brave or Chromium. Without one
(e.g. a Mac with only Safari) it opens a normal tab; in Safari, File > Add to Dock gives the same app window.
"""
import os
import pathlib
import shutil
import subprocess
import sys
import webbrowser


def _windows_browsers():
    roots = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
    rel = [r"Microsoft\Edge\Application\msedge.exe", r"Google\Chrome\Application\chrome.exe",
           r"BraveSoftware\Brave-Browser\Application\brave.exe"]
    return [pathlib.Path(r, p) for p in rel for r in roots if r]


MAC_APPS = ["Google Chrome", "Microsoft Edge", "Brave Browser", "Chromium"]
LINUX_BINS = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"]


def open_app(url):
    """Open url as an app window when a Chromium browser is available, else in the default browser. Returns how."""
    try:
        if os.name == "nt":
            for exe in _windows_browsers():
                if exe.exists():
                    subprocess.Popen([str(exe), f"--app={url}"], close_fds=True,
                                     creationflags=0x00000008 | 0x00000200)      # detached, own process group
                    return "app"
        elif sys.platform == "darwin":
            for app in MAC_APPS:
                if pathlib.Path("/Applications", app + ".app").exists() or \
                        pathlib.Path.home().joinpath("Applications", app + ".app").exists():
                    subprocess.Popen(["open", "-na", app, "--args", f"--app={url}"])
                    return "app"
        else:
            for b in LINUX_BINS:
                exe = shutil.which(b)
                if exe:
                    subprocess.Popen([exe, f"--app={url}"], start_new_session=True,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    return "app"
    except Exception:
        pass
    webbrowser.open(url)
    return "tab"

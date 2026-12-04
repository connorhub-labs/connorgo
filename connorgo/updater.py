"""Update check and one-click update.

A release is a version bump in pyproject.toml on the main branch, with notes under a matching "## x.y.z" heading in
CHANGELOG.md. ConnorGo checks those two files about once a day (no account, no tracking: two plain HTTPS GETs to
GitHub). Update now runs `uv tool install --force --refresh <spec>` from a small helper process and restarts ConnorGo
the way it was started (Startup item on Windows, LaunchAgent on macOS, systemd service on Linux, or a plain process).
"""
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time

REPO = os.environ.get("CONNORGO_UPDATE_REPO", "connorhub-labs/connorgo")
RAW = os.environ.get("CONNORGO_UPDATE_RAW", f"https://raw.githubusercontent.com/{REPO}/main")
SOURCE = f"https://github.com/{REPO}/archive/refs/heads/main.zip"


def installed_extras():
    """The extras this copy was installed with (uv writes them to uv-receipt.toml), so an update keeps them:
    an update without "tray" would quietly remove the tray icon's libraries."""
    try:
        text = (pathlib.Path(sys.prefix) / "uv-receipt.toml").read_text(encoding="utf-8")
        m = re.search(r'name\s*=\s*"connorgo"[^}\n]*?extras\s*=\s*\[([^\]]*)\]', text)
        if m:
            found = [x.strip().strip('"').strip("'") for x in m.group(1).split(",") if x.strip()]
            return sorted(set(found) | {"playgo"})
    except Exception:
        pass
    return ["playgo"]


def spec():
    if os.environ.get("CONNORGO_UPDATE_SPEC"):
        return os.environ["CONNORGO_UPDATE_SPEC"]
    return f"connorgo[{','.join(installed_extras())}] @ {SOURCE}"


SPEC = os.environ.get("CONNORGO_UPDATE_SPEC", f"connorgo[playgo] @ {SOURCE}")   # kept for older callers
CHECK_EVERY = 24 * 3600


def parse_version(v):
    nums = re.findall(r"\d+", v or "")
    return tuple(int(n) for n in nums[:3]) + (0,) * (3 - len(nums[:3]))


def remote_version(pyproject_text):
    m = re.search(r'(?m)^version\s*=\s*"([^"]+)"', pyproject_text or "")
    return m.group(1) if m else None


def notes_between(changelog, current, latest, limit=12):
    """Bullet lines from CHANGELOG.md sections newer than `current`, up to `latest`."""
    out, take = [], False
    for line in (changelog or "").splitlines():
        h = re.match(r"^##\s*\[?v?(\d+\.\d+(?:\.\d+)?)", line)
        if h:
            v = parse_version(h.group(1))
            take = parse_version(current) < v <= parse_version(latest)
            continue
        if take and line.strip().startswith(("-", "*")):
            out.append(line.strip().lstrip("-* ").strip())
    return out[:limit]


def find_uv():
    if os.environ.get("UV") and pathlib.Path(os.environ["UV"]).exists():
        return os.environ["UV"]
    w = shutil.which("uv")
    if w:
        return w
    exe = "uv.exe" if os.name == "nt" else "uv"
    for d in (pathlib.Path.home() / ".local" / "bin", pathlib.Path.home() / ".cargo" / "bin",
              pathlib.Path("/usr/local/bin"), pathlib.Path("/opt/homebrew/bin")):
        if (d / exe).exists():
            return str(d / exe)
    return None


def how_installed():
    """(can_update, reason). One-click update only works for `uv tool install` copies."""
    if not (pathlib.Path(sys.prefix) / "uv-receipt.toml").exists():
        if os.path.exists("/.dockerenv"):
            return False, "running in Docker: pull the new image instead"
        return False, "not installed with uv: update the way you installed it"
    if not find_uv():
        return False, "uv wasn't found on this computer"
    return True, ""


def restart_mode():
    if os.name == "nt":
        return "windows"
    if os.environ.get("INVOCATION_ID"):          # started by systemd (user or system service)
        return "managed"
    if sys.platform == "darwin" and os.environ.get("XPC_SERVICE_NAME", "").startswith("com.connorgo"):
        return "managed"                         # LaunchAgent with KeepAlive
    return "plain"


HELPER = r'''
import os, subprocess, sys, time, json
a = json.loads(sys.argv[1])
log = open(a["log"], "a", encoding="utf-8")
def say(m):
    log.write(time.strftime("%Y-%m-%d %H:%M:%S ") + m + "\n"); log.flush()
def alive(pid):
    if os.name == "nt":
        import ctypes
        h = ctypes.windll.kernel32.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
        if not h:
            return False
        r = ctypes.windll.kernel32.WaitForSingleObject(h, 0)
        ctypes.windll.kernel32.CloseHandle(h)
        return r == 0x102                                                # WAIT_TIMEOUT: still running
    try:
        os.kill(pid, 0); return True
    except OSError:
        return False
def stop(pid):
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True)
    else:
        import signal
        try: os.kill(pid, signal.SIGTERM)
        except OSError: pass
    for _ in range(60):
        if not alive(pid): return
        time.sleep(0.5)
def install():
    say("installing " + a["spec"])
    flags = 0x08000000 if os.name == "nt" else 0                         # CREATE_NO_WINDOW
    # --python: keep the Python ConnorGo runs on now. Started at login, PATH is bare, and on a Mac uv would
    # otherwise pick Apple's /usr/bin/python3 (3.9, too old) and the update would fail
    r = subprocess.run([a["uv"], "tool", "install", "--force", "--refresh", "--python", a["python"], a["spec"]],
                       capture_output=True, text=True, creationflags=flags)
    say("uv exit %d: %s" % (r.returncode, (r.stdout + r.stderr).strip()[-1500:]))
    return r.returncode == 0
def stop_tray():
    # the tray icon runs from the same Python: on Windows it would keep the files locked and the update would fail
    if os.name == "nt":
        subprocess.run(["powershell", "-NoProfile", "-Command",
                        "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*-m connorgo tray*' } | "
                        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force }"], capture_output=True,
                       creationflags=0x08000000)
def start_tray():
    flags = (0x00000008 | 0x00000200 | 0x08000000) if os.name == "nt" else 0
    if a.get("tray_vbs") and os.path.exists(a["tray_vbs"]):
        subprocess.Popen(["wscript", a["tray_vbs"]], creationflags=flags, close_fds=True, cwd=a.get("cwd"))
    elif a.get("tray_plist") and os.path.exists(a["tray_plist"]):
        subprocess.run(["launchctl", "kickstart", "-k", "gui/%d/com.connorgo.tray" % os.getuid()], capture_output=True)
def launch():
    flags = (0x00000008 | 0x00000200 | 0x08000000) if os.name == "nt" else 0
    if a.get("vbs") and os.path.exists(a["vbs"]):
        subprocess.Popen(["wscript", a["vbs"]], creationflags=flags, close_fds=True, cwd=a.get("cwd"))
    else:
        out = open(a["stdout"], "a")
        # from the data folder: `python -m connorgo` would load a connorgo/ folder in the current directory
        subprocess.Popen(a["argv"], stdout=out, stderr=out, stdin=subprocess.DEVNULL, cwd=a.get("cwd"),
                         creationflags=flags, close_fds=True, start_new_session=(os.name != "nt"))
    say("started ConnorGo again")
pid = a["pid"]
try:
    if a["mode"] == "windows":
        # Windows locks the running program's files, so stop first, then install, then start again
        for _ in range(40):
            if not alive(pid): break
            time.sleep(0.5)
        stop(pid)
        stop_tray()
        ok = install()
        launch()
        start_tray()
        say("done" if ok else "update FAILED, started the old version again")
    else:
        ok = install()
        if not ok:
            say("update FAILED, ConnorGo keeps running the old version")
        elif a["mode"] == "managed":
            say("restarting (the service manager starts it again)")
            stop(pid)
            start_tray()
        else:
            stop(pid); launch(); start_tray(); say("done")
except Exception as e:
    say("helper error: %r" % (e,))
'''


# ---------- moving to the TypeScript version ----------
# From the release that publishes them, ConnorGo's downloads are the TypeScript version. "Update now" then installs
# that instead of a newer Python copy: the installer stops this copy, removes the uv tool and starts the new one, with
# the same data folder (~/.connorgo: logins, settings, game logs) and the same login items.
def ts_installer(version):
    """(file name, URL) of the TypeScript version's installer for this computer in release v<version>, or None."""
    if not version:
        return None
    name = "ConnorGo-Setup.exe" if os.name == "nt" else "ConnorGo.pkg" if sys.platform == "darwin" else "get-connorgo.sh"
    url = f"https://github.com/{REPO}/releases/download/v{version}/{name}"
    import urllib.request
    try:
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "ConnorGo"})
        with urllib.request.urlopen(req, timeout=8) as r:
            return (name, url) if r.status == 200 else None
    except Exception:
        return None


MIGRATE_HELPER = r'''
import json, os, subprocess, sys, tempfile, time, urllib.request
a = json.loads(sys.argv[1])
log = open(a["log"], "a", encoding="utf-8")
def say(m):
    log.write(time.strftime("%Y-%m-%d %H:%M:%S ") + m + "\n"); log.flush()
try:
    d = tempfile.mkdtemp(prefix="connorgo-next-")
    path = os.path.join(d, a["name"])
    say("downloading " + a["url"])
    req = urllib.request.Request(a["url"], headers={"User-Agent": "ConnorGo"})
    with urllib.request.urlopen(req, timeout=300) as r, open(path, "wb") as f:
        f.write(r.read())
    if a["name"].endswith(".exe"):
        # per-user setup, no admin prompt: it stops this copy, installs the new one and starts it
        r = subprocess.run([path, "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART"], creationflags=0x08000000)
        say("setup exit %d" % r.returncode)
    elif a["name"].endswith(".pkg"):
        # the Mac installer needs the person's password: open it for them
        dest = os.path.join(os.path.expanduser("~/Downloads"), "ConnorGo.pkg")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        os.replace(path, dest)
        subprocess.run(["open", dest])
        say("opened the installer: " + dest)
    else:
        if a.get("pid"):
            try: os.kill(a["pid"], 15)
            except OSError: pass
            time.sleep(2)
        env = dict(os.environ, CONNORGO_DOWNLOAD=a["url"].rsplit("/", 1)[0])
        r = subprocess.run(["sh", path], env=env, capture_output=True, text=True)
        say("install exit %d: %s" % (r.returncode, (r.stdout + r.stderr).strip()[-1500:]))
except Exception as e:
    say("moving to the new version FAILED: %r" % (e,))
'''


def start_migration(home, version, found):
    name, url = found
    home = pathlib.Path(home)
    home.mkdir(parents=True, exist_ok=True)
    fd, script = tempfile.mkstemp(prefix="connorgo-migrate-", suffix=".py")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(MIGRATE_HELPER)
    args = {"name": name, "url": url, "log": str(home / "update.log"), "pid": os.getpid() if os.name != "nt" else None}
    with open(home / "update.log", "a", encoding="utf-8") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + f"moving to the TypeScript version {version} ({name})\n")
    base = getattr(sys, "_base_executable", None) or sys.executable
    flags = (0x00000008 | 0x00000200 | 0x08000000) if os.name == "nt" else 0
    env = dict(os.environ)
    env.pop("PYTHONHOME", None)
    env.pop("VIRTUAL_ENV", None)
    subprocess.Popen([base, "-I", script, json.dumps(args)], creationflags=flags, close_fds=True, stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env, start_new_session=(os.name != "nt"))
    # Windows: quit so the setup can replace things; Mac: keep running until the person finishes the installer
    return True, "", os.name == "nt"


def start_update(home, latest=None):
    """Spawn the helper. Returns (ok, error, exit_self) — exit_self means the caller should quit so files unlock."""
    can, why = how_installed()
    if not can:
        return False, why, False
    found = None if os.environ.get("CONNORGO_STAY_PYTHON") == "1" else ts_installer(latest)
    if found:
        return start_migration(home, latest, found)
    mode = restart_mode()
    home = pathlib.Path(home)
    home.mkdir(parents=True, exist_ok=True)
    # a fresh, unpredictable file: with a fixed name in a shared /tmp, another account could plant its own code
    fd, name = tempfile.mkstemp(prefix="connorgo-update-helper-", suffix=".py")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(HELPER)
    script = pathlib.Path(name)
    vbs = None
    if os.name == "nt":
        vbs = str(pathlib.Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs"
                  / "Startup" / "ConnorGo.vbs")
    exe = pathlib.Path(sys.executable)
    if os.name == "nt" and exe.name.lower() == "python.exe" and exe.with_name("pythonw.exe").exists():
        exe = exe.with_name("pythonw.exe")
    startup = pathlib.Path(os.environ.get("APPDATA", "")) / "Microsoft" / "Windows" / "Start Menu" / "Programs" / "Startup"
    tray_vbs = str(startup / "ConnorGo Tray.vbs") if os.name == "nt" else None
    tray_plist = str(pathlib.Path.home() / "Library" / "LaunchAgents" / "com.connorgo.tray.plist") \
        if sys.platform == "darwin" else None
    args = {"pid": os.getpid(), "uv": find_uv(), "spec": spec(), "mode": mode, "log": str(home / "update.log"),
            "tray_vbs": tray_vbs, "tray_plist": tray_plist,
            "python": "%d.%d" % sys.version_info[:2], "cwd": str(home),
            "stdout": str(home / "connorgo-stdout.log"), "vbs": vbs, "argv": [str(exe), "-m", "connorgo"]}
    # run the helper with the base Python, outside the tool's own environment (which the update replaces)
    base = getattr(sys, "_base_executable", None) or sys.executable
    if os.name == "nt":
        b = pathlib.Path(base)
        if b.name.lower() == "python.exe" and b.with_name("pythonw.exe").exists():
            base = str(b.with_name("pythonw.exe"))
    flags = (0x00000008 | 0x00000200 | 0x08000000) if os.name == "nt" else 0
    env = dict(os.environ)
    env.pop("PYTHONHOME", None)
    env.pop("VIRTUAL_ENV", None)
    with open(home / "update.log", "a", encoding="utf-8") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + f"update requested ({mode})\n")
    subprocess.Popen([base, "-I", str(script), json.dumps(args)], creationflags=flags, close_fds=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
                     start_new_session=(os.name != "nt"))
    return True, "", mode == "windows"

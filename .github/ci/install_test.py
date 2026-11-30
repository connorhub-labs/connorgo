"""Install test, run on GitHub's macOS, Windows and Linux machines (.github/workflows/install-test.yml).

Does what a person does, the way the install guides say, and checks each step:
  1. uv tool install from a zip of this commit (like the GitHub main.zip in the README)
  2. connorgo autostart on  (LaunchAgent on macOS, Startup item on Windows, user service on Linux)
  3. the page, home-screen icons and API answer, and the running version is this commit's
  4. one-tap update: a fake 99.0.0 release served from this machine, checked, installed, restarted
  5. connorgo autostart off, and ConnorGo stops

Only the test's own fake release is used; nothing is published. Logs go to ci-logs/ for the workflow to upload.
Run it with any Python 3.9+: python .github/ci/install_test.py
"""
import functools
import http.server as httpserver
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
PORT = 8101
URL = f"http://127.0.0.1:{PORT}"
FAKE_PORT = 8766
FAKE_VERSION = "99.0.0"
WORK = pathlib.Path(tempfile.mkdtemp(prefix="connorgo-ci-"))
DATA = pathlib.Path.home() / ".connorgo"
LOGS = ROOT / "ci-logs"
results = []


# ---------- helpers ----------
def say(msg):
    print(msg, flush=True)


def run(cmd, check=True, **kw):
    say("$ " + " ".join(str(c) for c in cmd))
    r = subprocess.run([str(c) for c in cmd], capture_output=True, text=True, **kw)
    out = (r.stdout + r.stderr).strip()
    if out:
        say(out[-3000:])
    if check and r.returncode != 0:
        raise RuntimeError(f"exit {r.returncode}")
    return r


def fetch(path, method="GET", body=None, headers=None):
    data = json.dumps(body or {}).encode() if method == "POST" else None
    req = urllib.request.Request(URL + path, data=data, method=method)
    if method == "POST":
        req.add_header("Origin", URL)            # ConnorGo only accepts its own page's requests
        req.add_header("Content-Type", "application/json")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, r.headers.get("Content-Type", ""), r.read()


def status_of(path, method="GET", body=None, headers=None):
    try:
        return fetch(path, method, body, headers)[0]
    except urllib.error.HTTPError as e:
        return e.code


def api(path, method="GET", body=None):
    return json.loads(fetch(path, method, body)[2])


def up():
    try:
        return fetch("/api/settings")[0] == 200
    except Exception:
        return False


def wait(what, test, timeout):
    end = time.time() + timeout
    while time.time() < end:
        try:
            v = test()
            if v:
                return v
        except Exception:
            pass
        time.sleep(2)
    raise RuntimeError(f"timed out after {timeout}s waiting for {what}")


def step(name):
    def deco(fn):
        @functools.wraps(fn)
        def inner():
            say(f"\n=== {name}")
            t = time.time()
            try:
                fn()
            except Exception as e:
                results.append((name, False, f"{e}"))
                say(f"FAIL {name}: {e}")
                return False
            results.append((name, True, f"{time.time() - t:.0f}s"))
            say(f"ok   {name} ({time.time() - t:.0f}s)")
            return True
        return inner
    return deco


def find_uv():
    w = shutil.which("uv")
    if w:
        return w
    exe = "uv.exe" if os.name == "nt" else "uv"
    p = pathlib.Path.home() / ".local" / "bin" / exe
    if p.exists():
        return str(p)
    raise RuntimeError("uv isn't installed (the workflow installs it with the guide's command)")


def version_in(pyproject):
    return re.search(r'(?m)^version\s*=\s*"([^"]+)"', pathlib.Path(pyproject).read_text(encoding="utf-8")).group(1)


def make_zip(src_dir, zip_path, top):
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(src_dir.rglob("*")):
            if f.is_file():
                z.write(f, f"{top}/{f.relative_to(src_dir).as_posix()}")


# ---------- setup ----------
UV = find_uv()
CURRENT = version_in(ROOT / "pyproject.toml")
SRC = WORK / "src"
FAKE = WORK / "fake"


def prepare():
    """A zip of this commit, plus a fake newer release (same code, version 99.0.0) served over HTTP."""
    shutil.copytree(ROOT, SRC, ignore=shutil.ignore_patterns(".git", "ci-logs", "build", "*.egg-info",
                                                              "__pycache__", ".venv", "venv"))
    make_zip(SRC, WORK / "current.zip", "connorgo-main")
    shutil.copytree(SRC, FAKE)
    pp = FAKE / "pyproject.toml"
    pp.write_text(re.sub(r'(?m)^version\s*=\s*"[^"]+"', f'version = "{FAKE_VERSION}"',
                         pp.read_text(encoding="utf-8")), encoding="utf-8")
    cl = FAKE / "CHANGELOG.md"
    text = cl.read_text(encoding="utf-8")
    i = text.index("\n## ")
    cl.write_text(text[:i] + f"\n## {FAKE_VERSION}\n\n- Install test release.\n" + text[i:], encoding="utf-8")
    make_zip(FAKE, WORK / "fake.zip", "connorgo-main")
    handler = functools.partial(httpserver.SimpleHTTPRequestHandler, directory=str(FAKE))
    srv = httpserver.ThreadingHTTPServer(("127.0.0.1", FAKE_PORT), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    # these reach the started ConnorGo: `autostart on` copies CONNORGO_* settings into the login item
    os.environ["CONNORGO_UPDATE_RAW"] = f"http://127.0.0.1:{FAKE_PORT}"
    os.environ["CONNORGO_UPDATE_SPEC"] = f"connorgo[playgo] @ {(WORK / 'fake.zip').as_uri()}"
    if sys.platform.startswith("linux"):
        # a CI machine has no logged-in desktop session; this gives the user one so systemctl --user works
        uid = os.getuid()
        run(["sudo", "loginctl", "enable-linger", os.environ.get("USER") or os.getlogin()])
        rt = f"/run/user/{uid}"
        wait("the user service manager", lambda: os.path.exists(f"{rt}/bus"), 60)
        os.environ["XDG_RUNTIME_DIR"] = rt
        os.environ["DBUS_SESSION_BUS_ADDRESS"] = f"unix:path={rt}/bus"
    bindir = run([UV, "tool", "dir", "--bin"]).stdout.strip()
    os.environ["PATH"] = bindir + os.pathsep + os.environ["PATH"]


def connorgo(*args, check=True):
    exe = shutil.which("connorgo")
    if not exe:
        raise RuntimeError("the connorgo command isn't on PATH after installing")
    return run([exe, *args], check=check)


# ---------- the steps ----------
@step("0. (Mac) README install on a fresh Mac's PATH, only Apple's Python 3.9")
def s_fresh_mac():
    """The test machine has newer Pythons on PATH; a new Mac has only /usr/bin/python3 (3.9). The README's command
    (with --python 3.12, which uv downloads) must still work there. Uninstalls afterwards; the steps below don't depend on this one."""
    env = dict(os.environ, PATH=os.pathsep.join([str(pathlib.Path(UV).parent), "/usr/bin", "/bin", "/usr/sbin", "/sbin"]))
    for k in ("UV_PYTHON", "PYTHONHOME", "VIRTUAL_ENV", "pythonLocation"):
        env.pop(k, None)
    run(["/usr/bin/python3", "--version"], check=False, env=env)
    try:
        run([UV, "tool", "install", "--python", "3.12", f"connorgo[playgo] @ {(WORK / 'current.zip').as_uri()}"],
            env=env)
    finally:
        run([UV, "tool", "uninstall", "connorgo"], check=False, env=env)


@step("1. install with uv from a zip, like the README")
def s_install():
    run([UV, "tool", "install", "--python", "3.12", f"connorgo[playgo] @ {(WORK / 'current.zip').as_uri()}"])
    connorgo("status", check=False)


@step("2. connorgo autostart on (start now and at login)")
def s_autostart_on():
    connorgo("autostart", "on")
    wait("ConnorGo to answer on port 8101", up, 90)
    st = connorgo("autostart").stdout.strip()
    if "on" not in st:
        raise RuntimeError(f"autostart status says {st!r}")


@step("3. page, home-screen icons and version")
def s_serve():
    status, ctype, body = fetch("/")
    if status != 200 or b'rel="manifest"' not in body:
        raise RuntimeError("the page didn't load or has no manifest link")
    want = {"/static/manifest.webmanifest": "manifest+json", "/static/icon-192.png": "image/png",
            "/static/icon-512.png": "image/png", "/static/icon-maskable-512.png": "image/png",
            "/static/apple-touch-icon.png": "image/png", "/static/icon.svg": "image/svg"}
    for path, kind in want.items():
        status, ctype, _ = fetch(path)
        if status != 200 or kind not in ctype:
            raise RuntimeError(f"{path}: {status} {ctype}")
    u = api("/api/update")
    if u.get("current") != CURRENT:
        raise RuntimeError(f"running version {u.get('current')}, expected {CURRENT}")
    if not u.get("can_update"):
        raise RuntimeError(f"one-tap update not offered: {u.get('why_not')}")


@step("3b. refuses other websites and public links")
def s_guard():
    checks = [
        ("its own page", 200, "/api/settings", "GET", {}),
        ("localhost name", 200, "/api/settings", "GET", {"Host": f"localhost:{PORT}"}),
        ("a website's own name pointed at this computer (DNS rebinding)", 403, "/api/settings", "GET",
         {"Host": f"rebind.example.com:{PORT}"}),
        ("a proxy passing a public client address (ngrok, nginx)", 403, "/api/settings", "GET",
         {"X-Forwarded-For": "8.8.8.8"}),
        ("Tailscale Funnel", 403, "/api/settings", "GET", {"Tailscale-Funnel-Request": "?1"}),
        ("a proxy passing a home-network address", 200, "/api/settings", "GET", {"X-Forwarded-For": "192.168.1.20"}),
        ("a change sent from another website", 403, "/api/settings", "POST", {"Origin": "http://evil.example.com"}),
        ("a change with no Origin", 403, "/api/settings", "POST", {"Origin": ""}),
        ("a live connection from another website", 403, "/ws", "GET", {"Origin": "http://evil.example.com"}),
        ("a live connection with no Origin", 403, "/ws", "GET", {}),
    ]
    bad = []
    for what, want, path, method, hdr in checks:
        body = {"update_check": True} if method == "POST" else None
        got = status_of(path, method, body, hdr)
        say(f"  {'ok  ' if got == want else 'FAIL'} {what}: {got} (want {want})")
        if got != want:
            bad.append(what)
    if bad:
        raise RuntimeError("not refused/allowed as expected: " + "; ".join(bad))


@step("4. one-tap update to a fake 99.0.0 and restart")
def s_update():
    u = api("/api/update/check", "POST")
    if not u.get("available") or u.get("latest") != FAKE_VERSION:
        raise RuntimeError(f"update check didn't find {FAKE_VERSION}: {u}")
    if "Install test release." not in u.get("notes", []):
        raise RuntimeError(f"release notes missing: {u.get('notes')}")
    r = api("/api/update/run", "POST")
    if not r.get("ok"):
        raise RuntimeError(f"Update now refused: {r}")
    wait(f"ConnorGo to come back on {FAKE_VERSION}", lambda: api("/api/update").get("current") == FAKE_VERSION, 240)
    if "on" not in connorgo("autostart").stdout:
        raise RuntimeError("start at login was lost by the update")
    if fetch("/static/icon-512.png")[0] != 200:
        raise RuntimeError("icons missing after the update")


@step("5. connorgo autostart off (and it stops)")
def s_autostart_off():
    connorgo("autostart", "off")
    wait("ConnorGo to stop", lambda: not up(), 60)
    if "off" not in connorgo("autostart").stdout:
        raise RuntimeError("autostart status still on")


MAIN_STEPS = (s_install, s_autostart_on, s_serve, s_guard, s_update, s_autostart_off)


def save_logs():
    LOGS.mkdir(exist_ok=True)
    for f in ("connorgo.log", "update.log", "connorgo-stdout.log"):
        p = DATA / f
        if p.exists():
            shutil.copy(p, LOGS / f)
    if sys.platform.startswith("linux"):
        r = subprocess.run(["journalctl", "--user", "-u", "connorgo", "--no-pager", "-n", "200"],
                           capture_output=True, text=True)
        (LOGS / "journal.log").write_text(r.stdout + r.stderr, encoding="utf-8")


def main():
    say(f"ConnorGo {CURRENT} install test on {sys.platform}, uv at {UV}")
    os.chdir(WORK)        # never from the checkout: `python -m connorgo` there would load its source folder
    try:
        prepare()
        if sys.platform == "darwin":
            s_fresh_mac()                     # reported on its own; the rest runs either way
        for s in MAIN_STEPS:
            if not s():
                break
    finally:
        if up():
            connorgo("autostart", "off", check=False)
        save_logs()
    say("\n=== summary")
    for name, ok, info in results:
        say(f"{'ok  ' if ok else 'FAIL'} {name}  ({info})")
    ran_all = sum(1 for r in results if not r[0].startswith("0.")) == len(MAIN_STEPS)
    ok = ran_all and all(r[1] for r in results)
    if not ok:
        for f in sorted(LOGS.glob("*.log")):
            say(f"\n--- {f.name} (last lines)")
            say("\n".join(f.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

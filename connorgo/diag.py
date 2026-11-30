"""Diagnostics and problem reports.

`connorgo doctor`, the Me > Report a problem button and `connorgo report` all build the same summary: versions, OS,
what is running, which servers are connected, and the last log lines, with personal details removed. A report is
only sent when the person confirms it, to the ConnorGo report relay (a small Cloudflare Worker that files it as an
issue in the project's private reports repo), so nobody needs a GitHub account.
"""
import json
import os
import pathlib
import platform
import re
import shutil
import sys
import urllib.request

REPORT_URL = os.environ.get("CONNORGO_REPORT_URL", "https://connorgo-report.cmconnor.workers.dev/report")
HOME_DIR = pathlib.Path(os.environ.get("CONNORGO_HOME", pathlib.Path.home() / ".connorgo")).expanduser()
MARKER = "## ConnorGo diagnostics"


def redact(text):
    """Strip things a bug report must not contain: home folder paths, emails, tokens, account names, IP addresses."""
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
    text = re.sub(r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b",
                  lambda m: m.group(0) if m.group(0).startswith(("127.", "0.")) else "<ip>", text)
    return text


def version():
    try:
        from importlib.metadata import version as v
        return v("connorgo")
    except Exception:
        return "unknown"


def _have(tool):
    # the autostart copy may run with an older PATH than a fresh terminal, so also look where installers put tools
    if shutil.which(tool):
        return True
    exe = tool + (".exe" if os.name == "nt" else "")
    return any((d / exe).exists() for d in (pathlib.Path.home() / ".local" / "bin", pathlib.Path.home() / ".cargo" / "bin",
                                             pathlib.Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Tailscale",
                                             pathlib.Path("/Applications/Tailscale.app/Contents/MacOS")))


def summary(running=None, autostart=None, servers=None, experimental=None, port=None):
    """The redacted diagnostics block (markdown)."""
    lines = [MARKER, "",
             f"- ConnorGo: {version()}",
             f"- OS: {platform.platform()}",
             f"- Python: {platform.python_version()} ({sys.executable})"]
    if port is not None:
        lines.append(f"- Port: {port}")
    if running is not None:
        lines.append(f"- Running: {'yes' if running else 'no'}")
    if autostart is not None:
        lines.append(f"- Autostart: {autostart}")
    lines.append(f"- uv: {'yes' if _have('uv') else 'no'} · Tailscale: {'yes' if _have('tailscale') else 'no'}")
    if experimental is not None:
        lines.append(f"- Experimental servers on: {', '.join(experimental) or 'none'}")
    if servers:
        lines += ["", "### Servers"]
        for k, st in servers.items():
            state = "signed in" if st.get("signed_in") else "connected (guest)" if st.get("connected") else "not connected"
            err = st.get("error")
            lines.append(f"- {st.get('label') or k}: {state}" + (f" — {str(err)[:160]}" if err else ""))
    tail = []
    for p in (HOME_DIR / "connorgo.log", HOME_DIR / "connorgo-stdout.log"):
        if p.exists():
            tail = p.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]
            break
    lines += ["", "### Last log lines", "```", *(tail or ["(no log yet)"]), "```"]
    up = HOME_DIR / "update.log"
    if up.exists():
        lines += ["", "### Last update", "```", *up.read_text(encoding="utf-8", errors="replace").splitlines()[-12:], "```"]
    return redact("\n".join(lines))


def build_report(what, diagnostics):
    what = redact((what or "").strip())[:4000]
    title = (what.splitlines()[0] if what else "Problem report")[:100]
    body = f"### What happened\n\n{what or '(no description)'}\n\n{diagnostics}"
    return title, body[:30000]


def send_report(title, body, timeout=20):
    """Send a confirmed report to the relay. Returns the issue URL, or raises RuntimeError with a readable reason."""
    if "REPORT_RELAY_URL" in REPORT_URL:
        raise RuntimeError("this copy of ConnorGo has no report address set up yet")
    data = json.dumps({"title": title, "body": body, "version": version(), "source": "connorgo"}).encode()
    req = urllib.request.Request(REPORT_URL, data=data, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": f"ConnorGo/{version()}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            out = json.load(r)
    except urllib.error.HTTPError as e:
        try:
            msg = json.load(e).get("error")
        except Exception:
            msg = None
        raise RuntimeError(msg or f"the report service answered {e.code}")
    except Exception as e:
        raise RuntimeError(f"couldn't reach the report service ({e.__class__.__name__})")
    if not out.get("ok"):
        raise RuntimeError(out.get("error") or "the report service refused it")
    return out.get("url")

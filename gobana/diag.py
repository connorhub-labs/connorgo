"""Diagnostics and problem reports.

`gobana doctor`, the Me > Report a problem button and `gobana report` all build the same summary: versions, OS,
what is running, which servers are connected, and the last log lines, with personal details removed. A report is
only sent when the person confirms it, to the Gobana report relay (a small Cloudflare Worker that files it as an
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

REPORT_URL = os.environ.get("GOBANA_REPORT_URL", "https://connorgo-report.cmconnor.workers.dev/report")
HOME_DIR = pathlib.Path(os.environ.get("GOBANA_HOME", pathlib.Path.home() / ".gobana")).expanduser()
MARKER = "## ConnorGo diagnostics"   # the relay (worker/) keeps the old name: it requires this marker and source "connorgo"


CRED_DIR = pathlib.Path(os.environ.get("GOCLIENT_CRED_DIR", HOME_DIR / "logins"))


def _saved_secrets():
    """The saved Go server logins and OGS tokens, so a report can remove them by value wherever they appear."""
    out = set()
    try:
        for f in CRED_DIR.glob("*.cred"):
            for line in f.read_text(encoding="utf-8", errors="replace").splitlines()[:2]:
                if len(line.strip()) >= 3:
                    out.add(line.strip())
        o = CRED_DIR / "ogs.oauth.json"
        if o.exists():
            d = json.loads(o.read_text())
            out.update(str(d.get(k)) for k in ("access_token", "refresh_token") if d.get(k))
    except Exception:
        pass
    return sorted(out, key=len, reverse=True)       # longest first, so a password containing a username goes whole


def _v6(m):
    import ipaddress
    try:
        a = ipaddress.IPv6Address(m.group(0).split("%")[0])
    except ValueError:
        return m.group(0)              # a clock time like 12:30:45, not an address
    return m.group(0) if a.is_loopback else "<ip>"


_HELD = r"<[A-Za-z][A-Za-z ]{0,29}>"      # a placeholder put in earlier: <saved login>, <user>, <email>, <secret>


def _held(value):
    return re.fullmatch(_HELD, value) is not None


def redact(text):
    """Strip things a bug report must not contain: saved logins and tokens, passwords, home folder paths, emails,
    account names, IP addresses, and @mentions (which would ping people on GitHub)."""
    text = text.replace(MARKER, "\0MARKER\0")       # the relay requires this heading verbatim
    for secret in _saved_secrets():
        text = text.replace(secret, "<saved login>")
    home = str(pathlib.Path.home())
    text = text.replace(home, "~")
    user = os.environ.get("USER") or os.environ.get("USERNAME") or ""
    if len(user) > 2:
        # whole words only: a user named "connor" must not turn "Gobana" into "<user>Go"
        text = re.sub(r"(?<![A-Za-z0-9])" + re.escape(user) + r"(?![A-Za-z0-9])", "<user>", text, flags=re.I)
    # bounded repeats keep these fast on hostile text (CodeQL: polynomial regex)
    text = re.sub(r"[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63}){1,8}", "<email>", text)
    text = re.sub(r"(?i)\b(password|passwd|pwd|pass|secret|token|api[_-]?key)\s*[:=]\s*\S+", r"\1=<secret>", text)
    text = re.sub(r"\b(eyJ[\w-]+\.[\w-]+\.[\w-]+|[A-Za-z0-9_\-]{40,})\b", "<token>", text)
    text = re.sub(r"\(user [^)\n]{0,200}\)", "(user <name>)", text)
    # a value that is already a placeholder ("connected as <saved login>") stays as it is (as report.ts)
    text = re.sub(r"(?i)\b(signed in as|logged in as|connected as|watching as)\s+(" + _HELD + r"|[^\s,;)]+)",
                  lambda m: m.group(0) if _held(m.group(2)) else m.group(1) + " <name>", text)
    text = re.sub(r"(?i)\b(username|user|login|uid)\s*[:=]\s*(" + _HELD + r"|[^\s,;)]+)",
                  lambda m: m.group(0) if _held(m.group(2)) else m.group(1) + "=<name>", text)
    text = re.sub(r"(?i)\buid\s+\d+", "uid <n>", text)
    text = re.sub(r"\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b",
                  lambda m: m.group(0) if m.group(0).startswith(("127.", "0.")) else "<ip>", text)
    text = re.sub(r"(?<![\w:])[0-9A-Fa-f:]{2,39}(?:%\w{1,16})?(?![\w:])", _v6, text)
    text = re.sub(r"(?<![\w`])@(?=[A-Za-z0-9])", "@\u200b", text)     # "@name" won't notify anyone on GitHub
    return text.replace("\0MARKER\0", MARKER)


def version():
    try:
        from importlib.metadata import version as v
        return v("gobana")
    except Exception:
        return "unknown"


def _have(tool):
    # the autostart copy may run with an older PATH than a fresh terminal, so also look where installers put tools
    if shutil.which(tool):
        return True
    exe = tool + (".exe" if os.name == "nt" else "")
    return any((d / exe).exists() for d in (pathlib.Path.home() / ".local" / "bin", pathlib.Path.home() / ".cargo" / "bin"))


def summary(running=None, autostart=None, servers=None, experimental=None, port=None):
    """The redacted diagnostics block (markdown)."""
    lines = [MARKER, "",
             f"- Gobana: {version()}",
             f"- OS: {platform.platform()}",
             f"- Python: {platform.python_version()} ({sys.executable})"]
    if port is not None:
        lines.append(f"- Port: {port}")
    if running is not None:
        lines.append(f"- Running: {'yes' if running else 'no'}")
    if autostart is not None:
        lines.append(f"- Autostart: {autostart}")
    lines.append(f"- uv: {'yes' if _have('uv') else 'no'}")
    if experimental is not None:
        lines.append(f"- Experimental servers on: {', '.join(experimental) or 'none'}")
    if servers:
        lines += ["", "### Servers"]
        for k, st in servers.items():          # every known server: running ones' state, the others off (as report.ts)
            if st.get("off"):
                why = "experimental: off until turned on" if st.get("experimental") else "turned off"
                lines.append(f"- {st.get('label') or k}: off ({why} in Me > Servers)")
                continue
            state = "signed in" if st.get("signed_in") else "connected (guest)" if st.get("connected") else "not connected"
            extra = ", ".join(x for x in ("watching only" if st.get("mode") == "watch" else "",
                                          "experimental" if st.get("experimental") else "") if x)
            err = st.get("error")
            lines.append(f"- {st.get('label') or k}: {state}" + (f" ({extra})" if extra else "") + (f" — {str(err)[:160]}" if err else ""))
    tail = []
    for p in (HOME_DIR / "gobana.log", HOME_DIR / "gobana-stdout.log"):
        tail = _tail(p, 40)
        if tail:
            break
    lines += ["", "### Last log lines", "```", *(tail or ["(no log yet)"]), "```"]
    up = _tail(HOME_DIR / "update.log", 12)
    if up:
        lines += ["", "### Last update", "```", *up, "```"]
    return redact("\n".join(lines))


def _tail(path, n, budget=64 * 1024):
    """The last n lines of a log, reading at most `budget` bytes from its end; [] if it can't be read."""
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - budget))
            data = f.read()
    except OSError:
        return []
    lines = data.decode("utf-8", errors="replace").splitlines()
    if size > budget and lines:
        lines = lines[1:]                 # the first line is probably cut off
    return lines[-n:]


PAYLOAD_MAX = 36000       # bytes; the relay refuses requests over 40,000


def payload(title, body):
    return json.dumps({"title": title, "body": body, "version": version(), "source": "connorgo"},
                      ensure_ascii=False).encode("utf-8")


def build_report(what, diagnostics):
    what = redact((what or "").strip())[:4000]
    title = (what.splitlines()[0] if what else "Problem report")[:100]
    body = f"### What happened\n\n{what or '(no description)'}\n\n{diagnostics}"[:30000]
    # measured as the bytes actually sent: non-English text takes several bytes per character. Trim from the end
    # (the oldest-first log tail), so the description and the diagnostics heading stay; the preview shows the result
    note = "\n\n(trimmed to fit)"
    while len(payload(title, body)) > PAYLOAD_MAX and len(body) > 200:
        body = body[:int(len(body) * 0.9)]
        if not body.endswith(note):
            body = body.rstrip() + note
    return title, body


def send_report(title, body, timeout=20):
    """Send a confirmed report to the relay. Returns the issue URL, or raises RuntimeError with a readable reason."""
    if "REPORT_RELAY_URL" in REPORT_URL:
        raise RuntimeError("this copy of Gobana has no report address set up yet")
    data = payload(title, body)
    if len(data) > PAYLOAD_MAX + 4000:
        raise RuntimeError("the report is too long to send; shorten the description")
    req = urllib.request.Request(REPORT_URL, data=data, method="POST",
                                 headers={"Content-Type": "application/json", "User-Agent": f"Gobana/{version()}"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            out = json.load(r)
        if not isinstance(out, dict):
            raise ValueError("not an object")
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

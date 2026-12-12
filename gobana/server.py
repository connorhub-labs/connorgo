#!/usr/bin/env python3
"""Gobana - one self-hosted web client for several Go servers.

The browser talks only to this process (WebSocket /ws). Each Go server gets an adapter that logs in,
keeps its own connection and turns that server's protocol into the common events below, so the page
doesn't care which server a game is on.

Browser -> server:  {"id": n, "op": "...", "server": "ogs", ...}   answered with {"re": n, "ok": bool, "error"?, "data"?}
Server -> browser:  {"ev": "status"|"games"|"game"|"move"|"clock"|"phase"|"removed"|"seeks"|"bots"|"gameerror"|"notice", "server": ...}

Adapters: OGS (here), KGS (kgs.py, JSON API), IGS/Pandanet (igs.py, telnet), DGS (dgs.py, quick-suite), PlayGo (playgo.py, REST + WebSocket),
Fox (fox.py, reverse-engineered gateway protocol; watching only).
Your data lives in GOBANA_HOME (default ~/.gobana): logins/<server>.cred (line 1 username, line 2 password,
mode 0600), logins/ogs.oauth.json, gamelogs/, settings.json. Logins only ever go to their own Go server. The only other
network use: the update check (two file downloads from GitHub about once a day, nothing about you) and problem reports
the person has seen and agreed to send (to the report relay, see diag.py).
"""
import asyncio, json, logging, math, mimetypes, os, re, sys, time, pathlib
import aiohttp
from aiohttp import web

mimetypes.add_type("application/manifest+json", ".webmanifest")   # home-screen install

HERE = pathlib.Path(__file__).resolve().parent
HOME_DIR = pathlib.Path(os.environ.get("GOBANA_HOME", pathlib.Path.home() / ".gobana")).expanduser()
CRED_DIR = pathlib.Path(os.environ.get("GOCLIENT_CRED_DIR", HOME_DIR / "logins"))
os.environ.setdefault("GAMELOG_DIR", str(HOME_DIR / "gamelogs"))
SETTINGS = HOME_DIR / "settings.json"
HOST = os.environ.get("GOBANA_HOST", "127.0.0.1")
PORT = int(os.environ.get("GOBANA_PORT", os.environ.get("GOCLIENT_PORT", "8101")))
def _version():
    try:
        from importlib.metadata import version
        return version("gobana")
    except Exception:
        return "0.0.0-dev"


VERSION = _version()
# Servers Gobana reaches by copying how their own apps talk to them (no official API). Off until the user turns them
# on in Me > Experimental servers, with a warning: they can break without notice and the server may suspend accounts.
EXPERIMENTAL = {"playgo": "PlayGo", "fox": "Fox", "tygem": "Tygem"}
CORRESPONDENCE_ONLY = {"dgs", "littlegolem"}
# servers whose game ids stay that game's own (the server can say what became of one); the others reuse them
STABLE_IDS = {"ogs", "dgs", "littlegolem", "fox", "playgo"}
ENDED_AWAY = "Ended while Gobana was closed"
INVITE_KEEP_S, INVITE_KEEP_CORR_S = 6 * 3600, 7 * 24 * 3600   # an open invitation offered to pages connecting later
GIVE_UP_S = 6 * 3600      # a live game on such a server that it can't tell about is closed after this long

# Every server: what kind of Go it has, whether Gobana can play and watch there, and (settings "server_modes") what
# the person chose: play, watch or hidden. Same rules as ts/packages/core/src/servers.ts.
CATALOG = {
    "ogs":    {"label": "OGS",    "kinds": ["live", "correspondence"], "play": True, "watch": True, "guest": True, "experimental": False},
    "kgs":    {"label": "KGS",    "kinds": ["live"],                   "play": True, "watch": True, "guest": False, "experimental": False},
    "igs":    {"label": "IGS",    "kinds": ["live"],                   "play": True, "watch": True, "guest": True, "experimental": False},
    "dgs":    {"label": "DGS",    "kinds": ["correspondence"],         "play": True, "watch": True, "guest": False, "experimental": False},
    "playgo": {"label": "PlayGo", "kinds": ["live"],                   "play": True, "watch": True, "guest": True, "experimental": True},
    "fox":    {"label": "Fox",    "kinds": ["live"],                   "play": True, "watch": True, "guest": True, "experimental": True},
    "tygem":  {"label": "Tygem",  "kinds": ["live"],                   "play": True, "watch": True, "guest": True, "experimental": True},
}
MODES = ("play", "watch", "hidden")


def fit_mode(k, want):
    c = CATALOG.get(k)
    if not c or want == "hidden":
        return "hidden"
    can_watch = c["watch"] and c["guest"]          # watching is as a guest
    if want == "play":
        return "play" if c["play"] else "watch" if can_watch else "hidden"
    return "watch" if can_watch else "play" if c["play"] else "hidden"


def mode_of(st, k):
    c = CATALOG.get(k)
    if not c:
        return "hidden"
    saved = (st.get("server_modes") or {}).get(k)
    if saved in MODES:
        return fit_mode(k, saved)
    if c["experimental"]:
        return fit_mode(k, "play") if k in (st.get("experimental") or []) else "hidden"
    return fit_mode(k, "play")


def set_modes(st, want):
    modes = dict(st.get("server_modes") or {})
    for k, v in want.items():
        if k in CATALOG and v in MODES:
            modes[k] = fit_mode(k, v)
    st["server_modes"] = modes
    st["experimental"] = [k for k in CATALOG if CATALOG[k]["experimental"] and mode_of(st, k) != "hidden"]


def make_adapter(hub, k):
    if k == "ogs":
        return OGS(hub)
    mod = __import__(k)
    cls = {"kgs": "KGS", "igs": "IGS", "dgs": "DGS", "playgo": "PlayGo", "fox": "Fox", "tygem": "Tygem"}[k]
    return getattr(mod, cls)(hub, login_for)


def load_settings():
    try:
        return json.loads(SETTINGS.read_text())
    except (FileNotFoundError, ValueError):
        return {}


def save_settings(d):
    HOME_DIR.mkdir(parents=True, exist_ok=True)
    tmp = SETTINGS.with_suffix(".tmp")
    tmp.write_text(json.dumps(d, indent=2))
    os.replace(tmp, SETTINGS)
log = logging.getLogger("goclient")


class Hub:
    def __init__(self):
        import gamelog
        self.clients = set()
        self.adapters = {}
        self.viewers = {}       # (server, game id) -> browser sockets that have it open
        self.invites = {}       # "server|challenge_id" -> (invite message, until): open invitations to the person
        self.gamelog = gamelog.GameLog()
        self.update = {"current": VERSION, "latest": None, "available": False, "notes": [], "checked": None,
                       "error": None, "can_update": False, "why_not": ""}

    unfinished_grace_s = 120

    async def settle_unfinished(self, server):
        """Games that ended while Gobana wasn't running (or was cut off): their log still says they're going but the
        server no longer lists them among the person's games. Where the id is the game's own the server is asked;
        elsewhere the game is closed as "Ended while Gobana was closed", dated at its last news (as hub.ts)."""
        a = self.adapters.get(server)
        if a is None:
            return 0
        st = a.status()
        if not st.get("connected") or not st.get("signed_in"):
            return 0
        ongoing = {str(g.get("id")) for g in (getattr(a, "overview", None) or [])}
        settled = 0
        for u in self.gamelog.unfinished(server):
            if u["id"] in ongoing:
                continue
            quiet = float("inf") if u["t"] is None else time.time() - u["t"]
            if quiet < self.unfinished_grace_s or (u["game"].get("clock") or {}).get("adjourned"):
                continue                # (news just now; or adjourned on KGS / IGS: it can still be resumed)
            corr = u["game"].get("speed") == "correspondence" or server in CORRESPONDENCE_ONLY
            end, at = None, (u["t"], u["iso"])
            if server in STABLE_IDS:
                still = False
                try:
                    g = await asyncio.wait_for(a.act("open", {"game_id": u["game"].get("id")}), 20)
                    if isinstance(g, dict) and str(g.get("id")) == u["id"]:
                        if g.get("phase") == "finished":
                            end, at = dict(g, me=g.get("me") or u["game"].get("me")), (None, None)
                        else:
                            still = True
                except Exception:
                    pass
                try:
                    await a.act("close", {"game_id": u["game"].get("id")})
                except Exception:
                    pass
                if still or (end is None and (corr or quiet < GIVE_UP_S)):
                    continue
            if end is None:
                end = dict(u["game"], phase="finished", winner=None, outcome=ENDED_AWAY, undo=None)
            self.gamelog.close_logged(u["log"], end, at)
            log.info("%s game %s: ended while Gobana was away (in Completed)", server, u["id"])
            settled += 1
        if settled:
            await self.broadcast({"ev": "history_stale", "server": server})
        return settled

    async def settle_loop(self):
        await asyncio.sleep(20)
        while True:
            for k in list(self.adapters):
                try:
                    await self.settle_unfinished(k)
                except Exception as e:
                    log.warning("settling %s: %r", k, e)
            await asyncio.sleep(60)

    def note_invite(self, msg):
        """Invitations to the person still open, so a page that connects later gets them too (as hub.ts invites)."""
        if not isinstance(msg, dict):
            return
        if msg.get("ev") == "invite":
            for k in [k for k, v in self.invites.items() if v[0].get("server") == msg.get("server") and msg.get("from") and v[0].get("from") == msg.get("from")]:
                del self.invites[k]
            now = time.time()
            keep = INVITE_KEEP_CORR_S if msg.get("speed") == "correspondence" else INVITE_KEEP_S
            self.invites[f"{msg.get('server')}|{msg.get('challenge_id')}"] = (msg, now + float(msg["secs"]) if msg.get("secs") else now + keep)
            while len(self.invites) > 50:
                del self.invites[next(iter(self.invites))]
        elif msg.get("ev") == "invite_gone":
            self.drop_invite(msg.get("server"), msg.get("challenge_id"))

    def drop_invite(self, server, cid):
        self.invites.pop(f"{server}|{cid}", None)

    def pending_invites(self, now=None):
        """The open invitations as a page gets them on connecting: quiet, with the seconds left."""
        now = time.time() if now is None else now
        out = []
        for k, (msg, until) in list(self.invites.items()):
            if until <= now:
                del self.invites[k]
                continue
            out.append(dict(msg, silent=True, replay=True, **({"secs": max(1, round(until - now))} if msg.get("secs") else {})))
        return out

    async def broadcast(self, msg):
        self.note_invite(msg)
        try:
            self.gamelog.on_broadcast(msg)
        except Exception:
            log.exception("game log")
        data = json.dumps(msg)
        for ws in list(self.clients):
            try:
                # a browser that stopped reading must not hold up everyone else (or the server's own messages)
                await asyncio.wait_for(ws.send_str(data), 5)
            except Exception:
                self.clients.discard(ws)
                if not ws.closed:
                    asyncio.create_task(ws.close())

    def status(self):
        servers = {}
        for k, a in self.adapters.items():
            st = a.status()
            if k in EXPERIMENTAL:
                st["experimental"] = True
            servers[k] = st
        st = load_settings()
        catalog = [dict(key=k, **c, mode=mode_of(st, k), on=k in self.adapters) for k, c in CATALOG.items()]
        return {"ev": "status", "version": VERSION, "servers": servers, "update": self.update,
                "experimental": {k: {"label": v, "on": k in self.adapters} for k, v in EXPERIMENTAL.items()},
                "catalog": catalog}


def login_for(name):
    """The login a server signs in with: none while it's set to Watch (watching is as a guest)."""
    return None if mode_of(load_settings(), name) == "watch" else read_cred(name)


def read_cred(name):
    p = CRED_DIR / f"{name}.cred"
    try:
        lines = p.read_text(encoding="utf-8").splitlines()
        if len(lines) >= 2 and lines[0].strip():
            return lines[0].strip(), lines[1]
    except FileNotFoundError:
        pass
    except Exception as e:           # unreadable (permissions, not UTF-8): report it and keep the adapter alive
        log.warning("can't read the saved %s login: %r", name, e.__class__.__name__)
    return None


def enc(x, y):
    """OGS packed coordinate: 'dd' style, pass = '..'"""
    if x < 0 or y < 0:
        return ".."
    return chr(97 + x) + chr(97 + y)


def ogs_group(b, x, y):
    """The stones connected to (x, y) of the same colour, and how many liberties they have."""
    h = len(b)
    w = len(b[0]) if h else 0
    if not (0 <= x < w and 0 <= y < h) or not b[y][x]:
        return [], 0
    c = b[y][x]
    seen, libs, stones, todo = {(x, y)}, set(), [], [(x, y)]
    while todo:
        px, py = todo.pop()
        stones.append((px, py))
        for nx, ny in ((px + 1, py), (px - 1, py), (px, py + 1), (px, py - 1)):
            if not (0 <= nx < w and 0 <= ny < h):
                continue
            v = b[ny][nx]
            if v == 0:
                libs.add((nx, ny))
            elif v == c and (nx, ny) not in seen:
                seen.add((nx, ny))
                todo.append((nx, ny))
    return stones, len(libs)


def ogs_board(g):
    """The board now (0 empty, 1 black, 2 white) from OGS gamedata: the initial stones, then each move with its
    captures. With free handicap placement Black places all the handicap stones first; a pass is a turn."""
    g = g or {}
    w, h = int(g.get("width") or 19), int(g.get("height") or 19)
    b = [[0] * w for _ in range(h)]
    init = g.get("initial_state") or {}
    for c, key in ((1, "black"), (2, "white")):
        for x, y in dec_list(init.get(key) or ""):
            if 0 <= x < w and 0 <= y < h:
                b[y][x] = c
    free_h = max(0, int(g.get("handicap") or 0)) if g.get("free_handicap_placement") else 0
    first = 2 if free_h or g.get("initial_player") == "white" else 1
    for i, mv in enumerate(g.get("moves") or []):
        if not isinstance(mv, list) or len(mv) < 2:
            continue
        x, y = int(mv[0]), int(mv[1])
        if not (0 <= x < w and 0 <= y < h):
            continue                                        # a pass
        c = 1 if i < free_h else first if (i - free_h) % 2 == 0 else 3 - first
        b[y][x] = c
        for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1)):
            if 0 <= nx < w and 0 <= ny < h and b[ny][nx] == 3 - c:
                stones, libs = ogs_group(b, nx, ny)
                if not libs:
                    for px, py in stones:
                        b[py][px] = 0
        stones, libs = ogs_group(b, x, y)
        if not libs:                                        # suicide
            for px, py in stones:
                b[py][px] = 0
    return b


class OGS:
    name = "ogs"
    label = "OGS"
    base = "https://online-go.com"
    ws_url = "wss://online-go.com/"

    def __init__(self, hub):
        self.hub = hub
        self.session = None
        self.ws = None
        self.connected = False
        self.user = None          # {"id", "username", "ranking"}
        self.jwt = ""
        self.csrf = ""
        self.error = None
        self.games = {}           # game_id -> gamedata (OGS shape)
        self.watching = set()
        self.seeks = {}           # challenge_id -> seek
        self.bots = {}
        self.overview = []
        self.req_id = 0
        self.pending = {}         # req id -> future
        self.keepalive = {}       # challenge_id -> (game_id, until)
        self.task = None

    def status(self):
        return {"label": self.label, "connected": self.connected,
                "user": self.user, "error": self.error, "signed_in": bool(self.user)}

    # ---------- connection ----------
    async def relogin(self):
        self.login_gen = getattr(self, "login_gen", 0) + 1
        self.overview = []
        if self.ws:
            await self.ws.close()

    async def start(self):
        self.task = asyncio.create_task(self.run())
        asyncio.create_task(self.keepalive_loop())

    async def login(self):
        cred = login_for(self.name)
        self.user, self.jwt, self.error = None, "", None
        if cred:
            async with self.session.post(f"{self.base}/api/v0/login",
                                         json={"username": cred[0], "password": cred[1]},
                                         headers={"Referer": self.base + "/"}) as r:
                if r.status != 200:
                    body = (await r.text())[:200]
                    self.error = f"login failed ({r.status}): {body}"
                    log.warning("OGS %s", self.error)
        async with self.session.get(f"{self.base}/api/v1/ui/config") as r:
            cfg = await r.json()
        self.csrf = cfg.get("csrf_token", "")
        u = cfg.get("user") or {}
        tok = getattr(self, "tok", None)
        if (cred or tok) and u.get("id") and not u.get("anonymous"):
            self.jwt = cfg.get("user_jwt", "")
            self.user = {"id": u["id"], "username": u.get("username"), "ranking": u.get("ranking")}
            if tok and not self.jwt:
                self.error = "signed in with OGS OAuth, but OGS sent no live-game token — playing may not work"
        elif tok:
            self.error = "OGS didn't accept the saved OAuth sign-in — connect again from Me > Logins"
        elif not cred:
            self.error = "not signed in (no OGS login saved yet)"

    async def run(self):
        backoff = 2
        while True:
            try:
                if self.session:
                    await self.session.close()
                hdr = {"User-Agent": f"Gobana/{VERSION}"}
                self.tok = None if login_for(self.name) or mode_of(load_settings(), self.name) == "watch" else await ogs_token()
                if self.tok:
                    hdr["Authorization"] = f"Bearer {self.tok}"
                self.session = aiohttp.ClientSession(headers=hdr)
                gen = getattr(self, "login_gen", 0)
                await self.login()
                async with self.session.ws_connect(self.ws_url, heartbeat=None, max_msg_size=0) as ws:
                    self.ws = ws
                    if gen != getattr(self, "login_gen", 0):
                        continue          # the login was changed while this one connected: start over with it
                    await self.send("authenticate", {"jwt": self.jwt, "client": "gobana",
                                                     "client_version": VERSION, "device_id": "gobana"})
                    self.connected = True
                    backoff = 2
                    await self.send("seek_graph/connect", {"channel": "global"})
                    for gid in list(self.watching):
                        await self.send("game/connect", {"game_id": gid, "chat": False})
                    await self.hub.broadcast(self.hub.status())
                    if self.user:
                        asyncio.create_task(self.refresh_overview())
                    pinger = asyncio.create_task(self.ping_loop())
                    try:
                        async for m in ws:
                            if m.type == aiohttp.WSMsgType.TEXT:
                                try:
                                    await self.on_message(json.loads(m.data))
                                except Exception:
                                    log.exception("OGS message")
                            elif m.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSED):
                                break
                    finally:
                        pinger.cancel()
            except Exception as e:
                log.warning("OGS connection: %r", e)
                self.error = f"connection: {e!r}"[:200]
            self.connected = False
            self.ws = None
            await self.hub.broadcast(self.hub.status())
            if self.keepalive:
                # OGS drops a live challenge a few seconds after its keepalives stop: come back at once while one waits
                log.info("OGS reconnecting in 0.5 s: %d live challenge(s) waiting", len(self.keepalive))
                await asyncio.sleep(0.5)
                continue
            await asyncio.sleep(backoff)
            backoff = min(backoff * 2, 60)

    async def ping_loop(self):
        while True:
            await self.send("net/ping", {"client": int(time.time() * 1000), "drift": 0, "latency": 0})
            await asyncio.sleep(10)

    async def keepalive_loop(self):
        # Live challenges we created must be kept alive about once a second until accepted.
        while True:
            await asyncio.sleep(1)
            now = time.time()
            for cid, (gid, until) in list(self.keepalive.items()):
                if now > until:
                    self.drop_keepalive(cid, "expired")
                elif self.connected:
                    try:
                        await self.send("challenge/keepalive", {"challenge_id": cid, "game_id": gid})
                    except Exception as e:      # the socket dropped mid-send: keep the loop for after reconnect
                        log.info("OGS keepalive: %r", e)

    def drop_keepalive(self, cid, why):
        kept = self.keepalive.pop(cid, None)
        if kept:
            log.info("OGS challenge %s (game %s): keepalive stopped, %s", cid, kept[0], why)
        return kept

    def challenge_game_started(self, gid, why):
        """The game started for real (gamedata or phase "play", as the official ChallengeModal waits for gamedata)."""
        for cid, (g, _) in list(self.keepalive.items()):
            if g is not None and str(g) == str(gid):
                self.drop_keepalive(cid, why)

    async def send(self, cmd, data=None, want_reply=False, timeout=8):
        if not self.ws:
            raise RuntimeError("OGS is not connected")
        if isinstance(data, dict) and data.get("game_id") is not None:
            self.hub.gamelog.raw(self.name, data["game_id"], "out", cmd=cmd, data=data)
        if want_reply:
            self.req_id += 1
            rid = self.req_id
            fut = asyncio.get_running_loop().create_future()
            self.pending[rid] = fut
            try:
                await self.ws.send_str(json.dumps([cmd, data, rid]))
                return await asyncio.wait_for(fut, timeout)
            finally:
                self.pending.pop(rid, None)
        await self.ws.send_str(json.dumps([cmd, data] if data is not None else [cmd]))

    async def history(self):
        if not self.user:
            return []
        d = await self.rest("GET", f"/api/v1/players/{self.user['id']}/games/?ended__isnull=false&ordering=-ended&page_size=50")
        out = []
        for g in d.get("results", []):
            pl = g.get("players") or {}
            me = "black" if (pl.get("black") or {}).get("id") == self.user["id"] else "white"
            opp = pl.get("white" if me == "black" else "black") or {}
            lost = g.get("black_lost") if me == "black" else g.get("white_lost")
            other_lost = g.get("white_lost") if me == "black" else g.get("black_lost")
            res = "lost" if lost and not other_lost else "won" if other_lost and not lost else ""
            try:
                tc = json.loads(g.get("time_control_parameters") or "{}")
            except ValueError:
                tc = {}
            out.append({"server": self.name, "id": g.get("id"), "ended": (g.get("ended") or "")[:19].replace("T", " "),
                        "t": None, "color": me, "opponent": opp.get("username"), "opponent_rank": rank_str(opp.get("ranking")),
                        "result": res, "size": f"{g.get('width')}x{g.get('height')}",
                        # "W+Resign", "B+12.5" (a cancelled game has no winner and keeps OGS's word) (as ogs.ts)
                        "outcome": __import__("sgf").result_code(
                            None if "cancel" in str(g.get("outcome") or "").lower() else me if res == "won"
                            else ("white" if me == "black" else "black") if res == "lost" else None, g.get("outcome") or ""),
                        "moves": None, "ranked": g.get("ranked"), "speed": tc.get("speed", ""), "name": g.get("name"),
                        "utc": True})
        return out

    async def profile(self):
        d = await self.rest("GET", f"/api/v1/players/{self.user['id']}/")
        ov = (d.get("ratings") or {}).get("overall") or {}
        out = {"username": d.get("username") or self.user["username"], "rank": rank_str(d.get("ranking")),
               "url": f"{self.base}/player/{self.user['id']}", "extra": []}
        if ov.get("rating"):
            out["rating"] = f"{round(ov['rating'])} ± {round(ov.get('deviation') or 0)}"
        if d.get("country"):
            out["extra"].append(["Country", str(d["country"]).upper()])
        return out

    async def history_game(self, gid):
        import sgf
        async with self.session.get(f"{self.base}/api/v1/games/{int(gid)}/sgf") as r:
            if r.status != 200:
                raise RuntimeError(f"OGS has no record of game {gid}")
            text = await r.text()
        return sgf.to_snapshot(text, self.name, int(gid), (self.user or {}).get("username"), f"{self.base}/game/{int(gid)}")

    async def rest(self, method, path, body=None):
        headers = {"X-CSRFToken": self.csrf, "Referer": self.base + "/"}
        async with self.session.request(method, self.base + path, json=body, headers=headers) as r:
            txt = await r.text()
            try:
                data = json.loads(txt) if txt else {}
            except ValueError:
                data = {"raw": txt[:300]}
            if r.status >= 400:
                if isinstance(data, dict):
                    msg = data.get("error") or data.get("detail") or data.get("raw") or txt[:200]
                else:
                    msg = txt[:200]
                raise RuntimeError(f"OGS said {r.status}: {msg}")
            return data

    # ---------- incoming ----------
    async def on_message(self, msg):
        if not isinstance(msg, list) or not msg:
            return
        head = msg[0]
        if isinstance(head, str) and head.startswith("game/"):
            parts = head.split("/")
            if len(parts) > 2 and parts[1].isdigit():
                self.hub.gamelog.raw(self.name, int(parts[1]), "in", ev=head, data=msg[1] if len(msg) > 1 else None)
        if isinstance(head, int):  # reply to a request
            fut = self.pending.get(head)
            if fut and not fut.done():
                err = msg[2] if len(msg) > 2 else None
                if err:
                    fut.set_exception(RuntimeError(str(err.get("message", err) if isinstance(err, dict) else err)))
                else:
                    fut.set_result(msg[1] if len(msg) > 1 else None)
            return
        ev, data = head, (msg[1] if len(msg) > 1 else None)
        if ev == "seekgraph/global":
            changed = False
            for s in data or []:
                cid = s.get("challenge_id")
                if s.get("delete") or s.get("game_started"):
                    if s.get("game_started"):
                        self.drop_keepalive(cid, "game started (seek graph)")
                    changed |= self.seeks.pop(cid, None) is not None
                elif cid:
                    self.seeks[cid] = s
                    changed = True
            if changed:
                await self.hub.broadcast(self.seeks_msg())
        elif ev == "active-bots":
            self.bots = data or {}
            await self.hub.broadcast(self.bots_msg())
        elif ev == "active_game":
            asyncio.create_task(self.refresh_overview(delay=1))
            # active_game is "an active game, or a change to an existing game": OGS can send it for a challenge's game
            # before anyone accepted. Only a game in play with both players is a start.
            d = data if isinstance(data, dict) else {}
            gid = d.get("id")
            def pid(side):
                v = d.get(side)
                return v.get("id") if isinstance(v, dict) else v or ((d.get("players") or {}).get(side) or {}).get("id")
            started = d.get("phase") == "play" and bool(pid("black")) and bool(pid("white"))
            for cid, (g, _) in list(self.keepalive.items()):
                if g is not None and str(g) == str(gid):
                    log.info("OGS active_game %s (phase %s) for our challenge %s: %s", gid, d.get("phase"), cid,
                             "started" if started else "keepalive continues")
                    if started:
                        self.drop_keepalive(cid, "game started (active_game in play)")
        elif ev == "notification":
            pass
        elif ev.startswith("game/"):
            parts = ev.split("/")
            if len(parts) < 3 or not parts[1].isdigit():
                return
            gid, kind = int(parts[1]), "/".join(parts[2:])
            g = self.games.get(gid)
            if kind == "gamedata":
                self.games[gid] = data
                if isinstance(data, dict) and data.get("phase") in ("play", "stone removal", "finished"):
                    self.challenge_game_started(gid, f"game started (gamedata, phase {data.get('phase')})")
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
            elif g is None:
                return
            elif kind == "move":
                mv = data.get("move") or []
                g.setdefault("moves", []).append(mv)
                await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid,
                                          "move_number": data.get("move_number"),
                                          "x": mv[0] if mv else -1, "y": mv[1] if len(mv) > 1 else -1})
            elif kind == "clock":
                g["clock"] = data
                await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.norm_clock(data)})
            elif kind == "phase":
                g["phase"] = data
                g.pop("accepted_marks", None)        # (a new scoring round needs a new accept)
                if data == "play":
                    self.challenge_game_started(gid, "game started (phase play)")
                await self.hub.broadcast({"ev": "phase", "server": self.name, "game_id": gid, "phase": data})
            elif kind == "removed_stones":
                if isinstance(data, dict) and "strict_seki_mode" in data:
                    g["strict_seki_mode"] = bool(data["strict_seki_mode"])
                if isinstance(data, dict) and "all_removed" in data:
                    g["removed"] = data["all_removed"]
                    await self.hub.broadcast({"ev": "removed", "server": self.name, "game_id": gid,
                                              "removed": dec_list(data["all_removed"])})
            elif kind == "removed_stones_accepted":
                pass
            elif kind == "error":
                await self.hub.broadcast({"ev": "gameerror", "server": self.name, "game_id": gid, "error": str(data)})

    # ---------- normalising ----------
    def norm_clock(self, c):
        if not c:
            return None
        cur = c.get("current_player")
        def side(t):
            if isinstance(t, (int, float)):
                return {"main": t, "periods": 0, "period_time": 0}
            t = t or {}
            return {"main": t.get("thinking_time", 0), "periods": t.get("periods", 0),
                    "period_time": t.get("period_time", 0), "moves_left": t.get("moves_left")}
        to_move = "black" if cur == c.get("black_player_id") else "white" if cur == c.get("white_player_id") else None
        paused = bool(c["pause"].get("paused")) if isinstance(c.get("pause"), dict) else bool(c.get("paused_since"))
        # OGS stopped the clock by itself (a weekend, a vacation): said instead of "Either player can resume it" (as ogs.ts)
        pc = c["pause"].get("pause_control") if isinstance(c.get("pause"), dict) else None
        why = None
        if paused and isinstance(pc, dict) and not pc.get("paused"):
            if any(str(k).startswith("vacation") for k in pc):
                why = "On vacation: OGS has paused the clocks"
            elif pc.get("weekend"):
                why = "Weekend: OGS stops this game's clocks until Monday"
            elif pc.get("moderator_paused"):
                why = "Paused by an OGS moderator"
        return {"to_move": to_move, "black": side(c.get("black_time")), "white": side(c.get("white_time")),
                "last_move": c.get("last_move"), "paused": paused, **({"pause_text": why} if why else {}),
                # seconds the player to move has used since their clock was last set
                "elapsed": max(0.0, ((c.get("now") or time.time() * 1000) - (c.get("last_move") or time.time() * 1000)) / 1000)}

    def norm(self, gid):
        g = self.games.get(gid) or {}
        players = g.get("players") or {}
        def pl(color):
            p = players.get(color) or {}
            return {"id": p.get("id"), "name": p.get("username"), "rank": rank_str(p.get("ranking") or p.get("rank"))}
        init = g.get("initial_state") or {}
        tcp = g.get("time_control") or {}
        # (OGS names a "winner" of a cancelled game too: a cancelled game has none)
        winner = None if "cancel" in str(g.get("outcome") or "").lower() else (
            "black" if g.get("winner") is not None and g.get("winner") == players.get("black", {}).get("id")
            else "white" if g.get("winner") is not None and g.get("winner") == players.get("white", {}).get("id") else None)
        return {
            "server": self.name, "id": gid, "name": g.get("game_name"),
            "width": g.get("width", 19), "height": g.get("height", 19),
            "black": pl("black"), "white": pl("white"),
            "initial": {"black": dec_list(init.get("black", "")), "white": dec_list(init.get("white", ""))},
            "initial_player": g.get("initial_player", "black"),
            "handicap": g.get("handicap", 0), "free_handicap": bool(g.get("free_handicap_placement")),
            "komi": g.get("komi"), "rules": g.get("rules"),
            "moves": [[m[0], m[1]] for m in g.get("moves", []) if isinstance(m, list) and len(m) >= 2],
            "phase": g.get("phase"), "removed": dec_list(g.get("removed") or ""),
            # "W+Resign", "B+12.5" (as ogs.ts)
            "outcome": __import__("sgf").result_code(winner, g.get("outcome") or "") if winner else g.get("outcome"),
            "winner": winner,
            "clock": self.norm_clock(g.get("clock")),
            "speed": tcp.get("speed"), "time": tc_str(tcp),
            "me": ("black" if self.user and players.get("black", {}).get("id") == self.user["id"]
                   else "white" if self.user and players.get("white", {}).get("id") == self.user["id"] else None),
            "url": f"{self.base}/game/{gid}", "can_mark": True,
            **({"accepted": True} if g.get("phase") == "stone removal" and g.get("accepted_marks") is not None
               and g.get("accepted_marks") == (g.get("removed") or "") else {}),
        }

    def seeks_msg(self):
        out = []
        for s in self.seeks.values():
            tcp = s.get("time_control_parameters") or {}
            out.append({"id": s.get("challenge_id"), "user": s.get("username"), "rank": rank_str(s.get("rank")),
                        "size": f"{s.get('width')}x{s.get('height')}", "width": s.get("width"),
                        "ranked": s.get("ranked"), "handicap": s.get("handicap"), "rules": s.get("rules"),
                        "speed": tcp.get("speed"), "time": tc_str(tcp), "min_rank": s.get("min_rank"),
                        "max_rank": s.get("max_rank"), "mine": bool(self.user and s.get("user_id") == self.user["id"]),
                        "name": s.get("name"), "color": s.get("challenger_color")})
        return {"ev": "seeks", "server": self.name, "seeks": out}

    def bots_msg(self):
        out = []
        for b in self.bots.values():
            cfg = b.get("config") or {}
            out.append({"id": b.get("id"), "name": b.get("username"), "rank": rank_str(b.get("ranking")),
                        "sizes": cfg.get("allowed_board_sizes"), "ranking": b.get("ranking"),
                        "speeds": cfg.get("allowed_time_control_speeds") or cfg.get("allowed_speeds")})
        out.sort(key=lambda b: -(b["ranking"] or 0))
        return {"ev": "bots", "server": self.name, "bots": out}

    async def refresh_overview(self, delay=0):
        if delay:
            await asyncio.sleep(delay)
        if not self.user:
            return
        try:
            ov = await self.rest("GET", "/api/v1/ui/overview")
        except Exception as e:
            log.warning("overview: %r", e)
            return
        games = []
        for e in ov.get("active_games", []):
            gid = e.get("id")
            j = e.get("json") or {}
            if gid and j:
                # keep a summary; full state arrives via game/connect
                games.append(self.summary(gid, e, j))
        self.overview = games
        await self.hub.broadcast({"ev": "games", "server": self.name, "games": games})

    def summary(self, gid, e, j):
        players = j.get("players") or {}
        clock = j.get("clock") or {}
        me_color = None
        if self.user:
            if (players.get("black") or {}).get("id") == self.user["id"]:
                me_color = "black"
            elif (players.get("white") or {}).get("id") == self.user["id"]:
                me_color = "white"
        my_turn = bool(self.user and clock.get("current_player") == self.user["id"] and j.get("phase") == "play")
        opp = players.get("white" if me_color == "black" else "black") or {}
        return {"server": self.name, "id": gid, "name": e.get("name") or j.get("game_name"),
                "size": f"{j.get('width')}x{j.get('height')}", "opponent": opp.get("username"),
                "opponent_rank": rank_str(opp.get("ranking") or opp.get("rank")),
                "color": me_color, "my_turn": my_turn, "phase": j.get("phase"),
                "speed": (j.get("time_control") or {}).get("speed"), "moves": len(j.get("moves") or [])}

    async def watchlist(self, m):
        """Games other people are playing right now (OGS gamelist, strongest first)."""
        where = {}
        size = str(m.get("size", "all"))
        if size != "all":
            for n in ("9x9", "13x13", "19x19", "other"):
                where["hide_" + n] = (n != size)
        if m.get("hide_bots", True):
            where["hide_bot_games"] = True
        lst = "corr" if m.get("list") == "corr" else "live"
        r = await self.send("gamelist/query", {"list": lst, "sort_by": "rank", "where": where,
                                               "from": int(m.get("from", 0)), "limit": min(100, int(m.get("limit", 50)))},
                            want_reply=True, timeout=10) or {}
        out = []
        for g in r.get("results", []):
            b, w = g.get("black") or {}, g.get("white") or {}
            def pl(p):
                return {"name": p.get("username"), "rank": "pro" if p.get("professional") else rank_str(p.get("rank")),
                        "id": p.get("id")}
            out.append({"id": g.get("id"), "name": g.get("name"), "size": f"{g.get('width')}x{g.get('height')}",
                        "black": pl(b), "white": pl(w), "moves": g.get("move_number"), "bot": bool(g.get("bot_game")),
                        "ranked": bool(g.get("ranked")), "handicap": g.get("handicap") or 0,
                        "stage": "opening" if g.get("in_beginning") else "middle game" if g.get("in_middle") else "endgame" if g.get("in_end") else ""})
        return {"total": r.get("size", len(out)), "games": out}

    # ---------- actions ----------
    async def act(self, op, m):
        if op in ("move", "pass", "resign", "accept_score", "reject_score", "cancel_game", "mark_dead") and not self.user:
            raise RuntimeError("Sign in to OGS first")
        gid = m.get("game_id")
        if op == "open":
            gid = int(gid)
            self.watching.add(gid)
            await self.send("game/connect", {"game_id": gid, "chat": False})
            if gid in self.games:
                return self.norm(gid)
            return None
        if op == "close":
            self.watching.discard(int(gid))
            await self.send("game/disconnect", {"game_id": int(gid)})
            return None
        if op == "move":
            await self.send("game/move", {"game_id": int(gid), "move": enc(int(m["x"]), int(m["y"]))})
            return None
        if op == "pass":
            await self.send("game/move", {"game_id": int(gid), "move": ".."})
            return None
        if op == "conditional_moves":
            gid = int(gid)
            g = self.games.get(gid)
            if not g or g.get("phase") != "play" or not self.norm(gid).get("me"):
                raise RuntimeError("Plan moves only in a game you're playing")
            line = m.get("line") if isinstance(m.get("line"), list) else []
            if len(line) % 2 or len(line) > 40:
                raise RuntimeError("Each move of theirs needs your reply")
            w, h = int(g.get("width") or 19), int(g.get("height") or 19)
            pts = []
            for p in line:
                x, y = int(p[0]), int(p[1])
                if not (0 <= x < w and 0 <= y < h):
                    raise RuntimeError("A planned move is off the board")
                pts.append(enc(x, y))
            tree = {}
            for i in range(len(pts) - 2, -1, -2):
                tree = {pts[i]: [pts[i + 1], tree]}
            await self.send("game/conditional_moves/set", {"game_id": gid, "move_number": len(g.get("moves") or []),
                                                          "conditional_moves": [None, tree]})
            return None
        if op == "resign":
            await self.send("game/resign", {"game_id": int(gid)})
            return None
        if op == "cancel_game":
            await self.send("game/cancel", {"game_id": int(gid)})
            return None
        if op == "accept_score":
            g = self.games.get(int(gid)) or {}
            # strict_seki_mode as OGS has it for this game, or our accept may not match the opponent's
            await self.send("game/removed_stones/accept", {"game_id": int(gid), "stones": g.get("removed") or "",
                                                           "strict_seki_mode": bool(g.get("strict_seki_mode"))})
            # accepted these marks: the scoring panel says so until they change (as ogs.ts)
            if int(gid) in self.games:
                self.games[int(gid)]["accepted_marks"] = g.get("removed") or ""
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(int(gid))})
            return None
        if op == "reject_score":
            await self.send("game/removed_stones/reject", {"game_id": int(gid)})
            return None
        if op == "mark_dead":
            # the whole group of the tapped stone, as the official client does (toggleSingleGroupRemoval)
            g = self.games.get(int(gid)) or {}
            x, y = int(m["x"]), int(m["y"])
            pt = enc(x, y)
            cur = g.get("removed") or ""
            is_dead = any(cur[i:i + 2] == pt for i in range(0, len(cur) - 1, 2))
            grp = ogs_group(ogs_board(g), x, y)[0]
            stones = "".join(enc(a, b) for a, b in grp) if grp else pt
            await self.send("game/removed_stones/set", {"game_id": int(gid), "removed": not is_dead, "stones": stones})
            return None
        if op == "games":
            await self.refresh_overview()
            return self.overview
        if op == "watchlist":
            return await self.watchlist(m)
        if op == "seeks":
            return self.seeks_msg()["seeks"]
        if op == "bots":
            return self.bots_msg()["bots"]
        if op == "accept_seek":
            if not self.user:
                raise RuntimeError("Sign in to OGS first")
            r = await self.rest("POST", f"/api/v1/challenges/{int(m['challenge_id'])}/accept", {})
            asyncio.create_task(self.refresh_overview(delay=1))
            return {"game_id": (r or {}).get("game") or (r or {}).get("game_id")}
        if op in ("create_seek", "challenge_bot"):
            if not self.user:
                raise RuntimeError("Sign in to OGS first")
            body = challenge_body(m)
            path = "/api/v1/challenges" if op == "create_seek" else f"/api/v1/players/{int(m['bot_id'])}/challenge"
            r = await self.rest("POST", path, body)
            # OGS may send the game as an object with its id inside (the official ChallengeModal unwraps it the same way)
            cid, g = r.get("challenge"), r.get("game")
            cid = cid.get("id") if isinstance(cid, dict) else cid
            g = g.get("id") if isinstance(g, dict) else g
            if cid and body["game"]["time_control_parameters"].get("speed") != "correspondence":
                self.keepalive[cid] = (g, time.time() + 900)
                log.info("OGS challenge %s (game %s): keepalive started", cid, g)
                if g:   # OGS keeps a live challenge only while the challenger is connected to its game
                    await self.send("game/connect", {"game_id": g, "chat": True})
            asyncio.create_task(self.refresh_overview(delay=2))
            return {"challenge_id": cid, "game_id": g}
        if op == "cancel_seek":
            cid = int(m["challenge_id"])
            kept = self.drop_keepalive(cid, "cancelled")
            if kept and kept[0] and kept[0] not in self.watching and self.connected:
                await self.send("game/disconnect", {"game_id": kept[0]})
            await self.rest("DELETE", f"/api/v1/challenges/{cid}")
            return None
        if op == "relogin":
            if self.ws:
                await self.ws.close()
            return None
        raise RuntimeError(f"unknown op {op}")


TIME_PRESETS = {
    # name: (speed, OGS time_control_parameters)
    "blitz": ("blitz", {"system": "byoyomi", "time_control": "byoyomi", "main_time": 30, "period_time": 5, "periods": 5}),
    "live": ("live", {"system": "byoyomi", "time_control": "byoyomi", "main_time": 600, "period_time": 30, "periods": 5}),
    "live_fast": ("live", {"system": "fischer", "time_control": "fischer", "initial_time": 300, "time_increment": 10, "max_time": 600}),
    "correspondence": ("correspondence", {"system": "fischer", "time_control": "fischer", "initial_time": 259200,
                                          "time_increment": 86400, "max_time": 604800}),
}


def challenge_body(m):
    size = int(m.get("size", 19))
    speed, tcp = TIME_PRESETS.get(m.get("time", "live"), TIME_PRESETS["live"])
    tcp = dict(tcp, speed=speed, pause_on_weekends=speed == "correspondence")
    ranked = bool(m.get("ranked", False)) and size in (9, 13, 19)
    return {
        "initialized": False, "min_ranking": -1000, "max_ranking": 1000,
        "challenger_color": m.get("color", "automatic"),
        "game": {"name": m.get("name") or "Friendly game", "rules": m.get("rules", "japanese"), "ranked": ranked,
                 "width": size, "height": size, "handicap": int(m.get("handicap", 0)) if not ranked else -1,
                 "komi_auto": "automatic", "komi": None, "disable_analysis": False, "initial_state": None,
                 "private": False, "time_control": tcp["system"], "time_control_parameters": tcp,
                 "pause_on_weekends": tcp["pause_on_weekends"]},
    }


def dec_list(s):
    if not s or not isinstance(s, str):
        return []
    out = []
    for i in range(0, len(s) - 1, 2):
        a, b = s[i], s[i + 1]
        if a == "." or b == ".":
            continue
        out.append([ord(a) - 97, ord(b) - 97])
    return out


def rank_str(r):
    if r is None:
        return ""
    try:
        r = float(r)
    except (TypeError, ValueError):
        return str(r)
    if r < 30:
        # OGS rankings: 30 = 1d, 29 = 1k; between whole numbers OGS shows the weaker kyu (25.6 = 4.4 kyu -> 5k)
        return f"{max(1, math.ceil(30 - r))}k"
    return f"{min(9, int(r - 29))}d"


def tc_str(t):
    if not t:
        return ""
    sysn = t.get("system") or t.get("time_control")
    def d(s):
        s = int(s or 0)
        if s >= 86400 and s % 86400 == 0:
            return f"{s // 86400}d"
        if s >= 3600:
            return f"{s // 3600}h"
        if s >= 60:
            return f"{s // 60}m"
        return f"{s}s"
    if sysn == "byoyomi":
        return f"{d(t.get('main_time'))} + {t.get('periods')}x{d(t.get('period_time'))}"
    if sysn == "fischer":
        return f"{d(t.get('initial_time'))} +{d(t.get('time_increment'))}"
    if sysn == "simple":
        return f"{d(t.get('per_move'))}/move"
    if sysn == "absolute":
        return d(t.get("total_time"))
    if sysn == "canadian":
        return f"{d(t.get('main_time'))} + {t.get('stones_per_period')}/{d(t.get('period_time'))}"
    return sysn or ""


# ---------- web ----------
async def ws_handler(request):
    hub = request.app["hub"]
    if not same_origin(request):
        raise web.HTTPForbidden(text="Gobana only accepts its own page")   # stops other websites using your accounts
    ws = web.WebSocketResponse(heartbeat=25)
    await ws.prepare(request)
    hub.clients.add(ws)
    await ws.send_str(json.dumps(hub.status()))
    for a in hub.adapters.values():
        if hasattr(a, "seeks_msg"):
            await ws.send_str(json.dumps(a.seeks_msg()))
            await ws.send_str(json.dumps(a.bots_msg()))
        await ws.send_str(json.dumps({"ev": "games", "server": a.name, "games": a.overview}))
    for inv in hub.pending_invites():
        if inv.get("server") in hub.adapters:
            await ws.send_str(json.dumps(inv))
    try:
        async for m in ws:
            if m.type != aiohttp.WSMsgType.TEXT:
                continue
            try:
                req = json.loads(m.data)
            except ValueError:
                continue
            asyncio.create_task(handle_req(hub, ws, req))
    finally:
        hub.clients.discard(ws)
        for v in hub.viewers.values():      # forget this tab; the subscription itself stays as before
            v.discard(ws)
    return ws


async def merged_profiles(hub):
    """Your account on every server: name, rank, rating and record where the server tells us.
    Only server data: servers without a stats call get their record from their own game history (recent games)."""
    async def one(name, a):
        st = a.status()
        u = st.get("user") or {}
        p = {"server": name, "label": a.label, "signed_in": bool(st.get("signed_in")), "connected": bool(st.get("connected")),
             "username": u.get("username") or "", "rank": u.get("rank") or rank_str(u.get("ranking")) if u else "",
             "extra": []}
        if not p["signed_in"]:
            p["note"] = st.get("note") or st.get("error") or "not signed in"
            return p
        if hasattr(a, "profile"):
            try:
                got = await asyncio.wait_for(a.profile(), 20)
                p.update({k: v for k, v in (got or {}).items() if v not in (None, "")})
            except Exception as e:
                p["error"] = str(e) or e.__class__.__name__
        if p.get("wins") is None and hasattr(a, "history"):
            try:
                games = await asyncio.wait_for(a.history(), 20)
                won = sum(1 for g in games if g.get("result") == "won")
                lost = sum(1 for g in games if g.get("result") == "lost")
                p["recent"] = {"games": len(games), "won": won, "lost": lost}
            except Exception:
                pass
        return p
    return await asyncio.gather(*[one(n, a) for n, a in hub.adapters.items()])


def _row_ms(s, utc):
    import datetime
    try:
        dt = datetime.datetime.strptime(str(s or "")[:19].replace("T", " "), "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None
    if utc:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    return dt.timestamp() * 1000


def same_game(row, logged):
    """Is this server history row the same game as this logged one? Same opponent, and the server's time (KGS
    gives the start, others the end) falls within the logged game, give or take a quarter of an hour."""
    if str(row.get("opponent") or "").lower() != str(logged.get("opponent") or "").lower():
        return False
    at = _row_ms(row.get("ended"), bool(row.get("utc")))
    frm = _row_ms(logged.get("started"), False) or _row_ms(logged.get("ended"), False)
    t = logged.get("t")
    to = t * 1000 if isinstance(t, (int, float)) else _row_ms(logged.get("ended"), False)
    if at is None or frm is None or to is None:
        return True                       # can't tell: trust the server's list
    slack = 15 * 60000
    return frm - slack <= at <= to + slack


async def merged_history(hub):
    """Completed games: from each server's own history where we can read it, plus Gobana's game logs
    for servers that don't offer one (or games the server list doesn't cover)."""
    out, from_server, errors = [], set(), {}
    async def one(name, a):
        try:
            return name, await asyncio.wait_for(a.history(), 20)
        except Exception as e:
            errors[name] = str(e) or e.__class__.__name__
            return name, None
    jobs = [one(n, a) for n, a in hub.adapters.items() if hasattr(a, "history")]
    server_rows = {}
    for name, games in await asyncio.gather(*jobs):
        if games is not None:
            from_server.add(name)
            for g in games:
                g["source"] = "server"
            server_rows[name] = games
            out += games
    for g in hub.gamelog.history():
        srv = g["server"]
        if srv not in from_server:
            g["source"] = "log"
            out.append(g)
            continue
        # the server's own list is only its most recent games (OGS: 50). Keep logged games older than all of
        # them, and newer ones the list doesn't have (yet): a server can take a while to file a game it has just
        # finished (KGS), and KGS lists it under another id than the live channel, so look for the same game
        rows = server_rows.get(srv) or []
        ids = {str(r.get("id")) for r in rows}
        oldest = min((r.get("ended") or "" for r in rows), default="")
        # the server lists this game itself, unless the id is all they share (a reused game number): then both stay
        if str(g.get("id")) in ids and any(str(r.get("id")) == str(g.get("id")) and same_game(r, g) for r in rows):
            continue
        if not rows or (g.get("ended") or "") < oldest[:19].replace("T", " ") or not any(same_game(r, g) for r in rows):
            g["source"] = "log"
            out.append(g)
    import datetime
    for g in out:                       # server lists are in UTC; show everything in this computer's local time
        if g.pop("utc", False) and g.get("ended"):
            try:
                dt = datetime.datetime.strptime(g["ended"][:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=datetime.timezone.utc)
                g["ended"] = dt.astimezone().strftime("%Y-%m-%d %H:%M:%S")
            except ValueError:
                pass
    out.sort(key=lambda g: g.get("ended") or "", reverse=True)
    return {"games": out, "errors": errors, "from_server": sorted(from_server)}


# ---------- watching: all servers, filtered by how far the game has got ----------
# where each phase starts on 19x19 (a pro game there runs about 200-280 moves): opening 0-39, early middle 40-99,
# late middle 100-149, endgame 150+; other boards scale these by area (phase_cutoffs)
PHASE_START_19 = {"early": 40, "late": 100, "end": 150}
WATCH_CAP = 400                         # games fetched per server for a filtered or all-servers list
_watch_cache = {}


def phase_cutoffs(width, height=None):
    """The move numbers where the early middle game, late middle game and endgame start on a width x height board:
    the 19x19 ones times the board's area / 361, rounded half up (9x9: 9 / 22 / 34, 13x13: 19 / 47 / 70)."""
    w = width if isinstance(width, int) and width > 0 else 19
    h = height if isinstance(height, int) and height > 0 else w
    return {k: max(1, math.floor(c * w * h / 361 + 0.5)) for k, c in PHASE_START_19.items()}


def _board_of(g):
    m = re.match(r"^(\d+)\s*[x×]\s*(\d+)$", str(g.get("size") or "").strip())
    w = g.get("width") if isinstance(g.get("width"), int) and g["width"] > 0 else int(m[1]) if m else 19
    h = g.get("height") if isinstance(g.get("height"), int) and g["height"] > 0 else int(m[2]) if m else w
    return w, h


def phase_of(g):
    if g.get("finished"):
        return "finished"
    n = g.get("moves")
    if not isinstance(n, int) or isinstance(n, bool):
        return None                     # this server's list doesn't say how many moves have been played
    c = phase_cutoffs(*_board_of(g))
    return "opening" if n < c["early"] else "early" if n < c["late"] else "late" if n < c["end"] else "end"


async def fetch_watch(a, m):
    """A server's watch list: (how many games it has going, the games fetched, its recently finished ones when it
    lists those apart, as Yike's adapter in the TypeScript version does)."""
    games, total, frm, recent = [], None, 0, []
    while len(games) < WATCH_CAP:
        r = await asyncio.wait_for(a.act("watchlist", dict(m, **{"from": frm, "limit": 100})), 20) or {}
        got = r.get("games") or []
        if total is None:
            total = r.get("total", len(got))
            recent = r.get("recent") if isinstance(r.get("recent"), list) else []
        if not got:
            break
        games += got
        frm += len(got)
        if total is not None and frm >= total:
            break
    return (total if total is not None and total >= 0 else len(games)), games, recent


async def watch_filtered(hub, req):
    """Watch list across all servers and/or filtered by phase (opening / early or late middle game / endgame /
    finished), with how many games each server has going on."""
    srv = req.get("server")
    # "All live": every server except DGS (correspondence only), and OGS's live list
    names = [k for k in LOGIN_SERVERS if k in hub.adapters and k != "dgs"] if srv == "all" else \
        ([srv] if srv in hub.adapters else [])
    phase = req.get("phase") or "all"
    base = {"size": req.get("size", "all"), "hide_bots": req.get("hide_bots", True),
            "list": "live" if srv == "all" else req.get("list", "live")}
    key = json.dumps([names, phase, base])
    frm, limit = int(req.get("from", 0)), int(req.get("limit", 50))
    hit = _watch_cache.get(key)
    if frm == 0 or not hit or time.time() - hit[0] > 120:
        res = await asyncio.gather(*(fetch_watch(hub.adapters[k], base) for k in names), return_exceptions=True)
        per, counts, errors = {}, {}, {}
        for k, r in zip(names, res):
            if isinstance(r, BaseException):
                errors[k] = str(r) or r.__class__.__name__
                continue
            total, games, recent = r
            keep = []
            # a server that lists its finished games apart from the live ones offers them under "Finished" only
            for g in (games + recent if phase == "finished" else games):
                g = dict(g, server=k)
                ph = phase_of(g)
                if phase == "all" or ph == phase:
                    keep.append(g)
            per[k] = keep
            counts[k] = {"total": total, "fetched": len(games), "match": len(keep),
                         "moves_known": any(isinstance(g.get("moves"), int) for g in games) or not games}
        # mix the servers' lists (each is strongest first) so every server shows near the top
        merged, i = [], 0
        while any(i < len(v) for v in per.values()):
            merged += [v[i] for v in per.values() if i < len(v)]
            i += 1
        hit = (time.time(), merged, counts, errors)
        _watch_cache[key] = hit
        for k in [k for k, v in _watch_cache.items() if time.time() - v[0] > 600]:
            _watch_cache.pop(k, None)
    _, merged, counts, errors = hit
    return {"total": len(merged), "games": merged[frm:frm + limit], "counts": counts, "errors": errors}


async def handle_req(hub, ws, req):
    rid = req.get("id")
    t0 = time.time()
    res, err = None, None
    try:
        if req.get("op") == "clientlog":
            hub.gamelog.client(req.get("server"), req.get("game_id"), str(req.get("text", ""))[:500], req.get("extra"))
            res = None
        elif req.get("op") == "status":
            res = hub.status()
        elif req.get("op") == "history":
            res = await merged_history(hub)
        elif req.get("op") == "profiles":
            res = await merged_profiles(hub)
        elif req.get("op") == "history_game":
            a = hub.adapters.get(req.get("server"))
            res = None
            if isinstance(req.get("log"), str) and req.get("log"):   # the file the Completed row came from (as hub.ts)
                try:
                    res = hub.gamelog.snapshot(req.get("server"), req.get("game_id"), req.get("log"))
                except Exception:
                    res = None
            if res is None and a and hasattr(a, "history_game"):
                try:
                    res = await a.history_game(req.get("game_id"))
                except Exception as e:
                    log.info("history_game %s %s: %r", req.get("server"), req.get("game_id"), e)
            if res is None:
                res = hub.gamelog.snapshot(req.get("server"), req.get("game_id"))
        elif req.get("op") == "connection_log":
            # what Gobana itself sent and got for one game (from its game log), secrets taken out
            res = {"frames": hub.gamelog.frames(req.get("server"), req.get("game_id"), int(req.get("limit") or 200))}
        elif req.get("op") == "ogs_public":
            res = await ogs_public(req.get("path"))
        elif req.get("op") == "watchlist" and (req.get("server") == "all" or (req.get("phase") or "all") != "all"):
            res = await watch_filtered(hub, req)
        else:
            a = hub.adapters.get(req.get("server", "ogs"))
            if not a:
                raise RuntimeError(f"unknown server {req.get('server')}")
            op, key = req.get("op"), (req.get("server", "ogs"), str(req.get("game_id")))
            if op == "close":
                v = hub.viewers.get(key, set())
                v.discard(ws)
                for other in list(v):                       # drop sockets that went away without closing
                    if other.closed:
                        v.discard(other)
                if v:
                    res = None                              # another tab still watches it: keep the subscription
                else:
                    hub.viewers.pop(key, None)
                    res = await a.act(op, req)
            else:
                res = await a.act(op, req)
                # answered here: the invitation isn't offered again to a page that connects later
                if op in ("accept_seek", "decline_invite") and req.get("challenge_id") is not None:
                    hub.drop_invite(req.get("server"), req.get("challenge_id"))
                if op == "open":
                    hub.viewers.setdefault(key, set()).add(ws)
        out = {"re": rid, "ok": True, "data": res}
    except Exception as e:
        log.info("op %s failed: %r", req.get("op"), e)
        err = str(e) or e.__class__.__name__
        out = {"re": rid, "ok": False, "error": err}
    if req.get("op") not in ("status", "clientlog", "history", "history_game", "connection_log", "profiles", "player_info"):
        try:
            hub.gamelog.on_action(dict(req, server=req.get("server") or "ogs"), err is None, res, err,
                                  int((time.time() - t0) * 1000))
        except Exception:
            log.exception("game log action")
    try:
        await ws.send_str(json.dumps(out))
    except Exception:
        pass


# Read-only public OGS pages any user may browse without an account (problems, joseki, ladders, tournaments,
# rating history). Same list as ts/packages/core/src/public.ts. GET only, small cache.
import re as _re
_PUBLIC_OK = [_re.compile(r) for r in (
    r"^/api/v1/puzzles/collections/(\d+/)?(\?[\w=&%.+-]*)?$",
    r"^/api/v1/puzzles/\d+(/collection_summary)?/?$",
    r"^/api/v1/puzzles/\?[\w=&%.+-]*$",
    r"^/oje/positions\?id=(root|\d+)&mode=0$",
    r"^/api/v1/ladders/(\d+/)?(\?[\w=&%.+-]*)?$",
    r"^/api/v1/ladders/\d+/players/?(\?[\w=&%.+-]*)?$",
    r"^/api/v1/tournaments/(\d+/)?(\?[\w=&%.+-]*)?$",
    r"^/api/v1/players/?\?username=[\w%.+-]{1,40}$",
    r"^/termination-api/player/\d+/v5-rating-history\?speed=(overall|blitz|live|correspondence)&size=(0|9|13|19)$",
)]
_public_cache = {}


def public_path_ok(path):
    return isinstance(path, str) and len(path) <= 300 and any(r.match(path) for r in _PUBLIC_OK)


def rating_rows(text):
    """OGS sends rating history as tab-separated text, newest first: keep the columns the page draws."""
    lines = [ln for ln in str(text or "").split("\n") if ln.strip()]
    head = (lines.pop(0) if lines else "").split("\t")
    idx = {n: (head.index(n) if n in head else -1) for n in ("ended", "rating", "deviation", "outcome", "annulled", "game_id")}
    rows = []
    for ln in lines[:2000]:
        c = ln.split("\t")
        g = lambda n: c[idx[n]] if 0 <= idx[n] < len(c) else ""
        try:
            rows.append({"t": float(g("ended")), "rating": float(g("rating")), "deviation": float(g("deviation") or 0),
                         "won": g("outcome") == "1", "annulled": g("annulled") == "1", "game_id": int(float(g("game_id") or 0))})
        except ValueError:
            continue
    return {"rows": rows}


async def ogs_public(path):
    if not public_path_ok(path):
        raise RuntimeError("that isn't one of the public OGS pages Gobana reads")
    hit = _public_cache.get(path)
    if hit and time.time() - hit[0] < 120:
        return hit[1]
    timeout = aiohttp.ClientTimeout(total=20)
    async with aiohttp.ClientSession(timeout=timeout, headers={"User-Agent": "Gobana"}) as s:
        async with s.get("https://online-go.com" + path) as r:
            if r.status != 200:
                raise RuntimeError(f"OGS answered {r.status}")
            v = rating_rows(await r.text()) if path.startswith("/termination-api/") else await r.json(content_type=None)
    if len(_public_cache) > 300:
        _public_cache.clear()
    _public_cache[path] = (time.time(), v)
    return v


LOGIN_SERVERS = ("ogs", "kgs", "igs", "dgs", "playgo", "fox", "tygem")


def same_origin(request):
    """Requests that change something must come from Gobana's own page. The guard has already refused unknown
    host names (DNS rebinding), so matching the Origin's host to the request's host is enough here. The scheme isn't
    compared: behind an https proxy the page is https while Gobana itself sees http."""
    origin = request.headers.get("Origin", "")
    return bool(origin) and origin.split("://", 1)[-1] == request.host and host_allowed(request.host)


async def api_logins(request):
    """List which servers have a saved login (usernames only, never passwords)."""
    out = {}
    for k in LOGIN_SERVERS:
        c = read_cred(k)
        out[k] = {"saved": bool(c), "username": c[0] if c else None}
    return web.json_response(out, headers={"Cache-Control": "no-store"})


async def api_login(request):
    """Save, replace or remove one server's login, then make that adapter sign in again."""
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    try:
        body = await request.json()
    except ValueError:
        return web.json_response({"ok": False, "error": "bad request"}, status=400)
    srv = str(body.get("server", "")).lower()
    if srv not in LOGIN_SERVERS:
        return web.json_response({"ok": False, "error": "unknown server"}, status=400)
    path = CRED_DIR / f"{srv}.cred"
    if body.get("remove"):
        try:
            path.unlink()
        except FileNotFoundError:
            pass
        log.info("login for %s removed", srv)
    else:
        user = str(body.get("username", "")).strip()
        pw = str(body.get("password", ""))
        if (not user or not pw or any(c in user + pw for c in "\r\n\x0b\x0c\x1c\x1d\x1e\x85\u2028\u2029")
                or len(user) > 100 or len(pw) > 4000):   # PlayGo refresh tokens are long; no line breaks of any kind
            return web.json_response({"ok": False, "error": "enter a username and password"}, status=400)
        tmp = path.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(user + "\n" + pw + "\n")
        os.replace(tmp, path)
        log.info("login for %s saved", srv)
    a = request.app["hub"].adapters.get(srv)
    if a and hasattr(a, "relogin"):
        await a.relogin()
    return web.json_response({"ok": True})



# ---------- safety: only this computer and the home network ----------
PUBLIC_HEADERS = ("Tailscale-Funnel-Request", "Cf-Connecting-Ip", "Cf-Ray", "Fly-Client-Ip", "True-Client-Ip")
PUBLIC_PAGE = """<!doctype html><meta name=viewport content="width=device-width"><title>Gobana</title>
<body style="font:16px system-ui;background:#14171c;color:#e8ebef;padding:24px;max-width:560px;margin:auto">
<h2>Gobana is private</h2><p>This page was opened through a public link (for example a Cloudflare Tunnel). Gobana
has no password of its own and holds your Go server logins, so it only answers on this computer and your home network.
</p><p>On your phone, use the Gobana app instead. If you really want a public link, put your own sign-in in front of it and start Gobana with
<code>GOBANA_ALLOW_PUBLIC=1</code>.</p></body>"""


def private_ip(ip):
    import ipaddress
    try:
        a = ipaddress.ip_address((ip or "").split("%")[0])
    except ValueError:
        return False
    return a.is_loopback or a.is_private or a.is_link_local or a in ipaddress.ip_network("100.64.0.0/10")


HOST_PAGE = """<!doctype html><meta name=viewport content="width=device-width"><title>Gobana</title>
<body style="font:16px system-ui;background:#14171c;color:#e8ebef;padding:24px;max-width:560px;margin:auto">
<h2>Gobana doesn't know this address</h2><p>Gobana only answers to addresses it knows: localhost, IP addresses,
Tailscale names, <code>.local</code> names and this computer's name. That stops other websites from reaching it by
pointing their own name at your computer.</p><p>If you opened it through your own domain (for example a reverse proxy),
add that name to <code>GOBANA_HOSTS</code> (comma-separated, like <code>GOBANA_HOSTS=go.example.com</code>) and
restart Gobana.</p></body>"""

FORWARD_HEADERS = ("X-Forwarded-For", "X-Real-Ip", "Forwarded")


def _hostname(host):
    """'name:port', '[v6]:port' or 'name' -> lowercase name without port or trailing dot."""
    h = (host or "").strip().lower()
    if h.startswith("["):
        h = h[1:h.find("]")] if "]" in h else h[1:]
    elif h.count(":") == 1:
        h = h.split(":", 1)[0]
    return h.rstrip(".")


def allowed_hosts():
    return {_hostname(h) for h in os.environ.get("GOBANA_HOSTS", "").split(",") if h.strip()}


def host_allowed(host):
    """DNS rebinding guard: a website can point its own name at 127.0.0.1, and the browser then treats Gobana as
    that site. So answer only to names a website can't control: IP addresses, localhost, Tailscale (.ts.net) and
    .local names, this computer's own name, and names listed in GOBANA_HOSTS."""
    import ipaddress, socket
    h = _hostname(host)
    if not h:
        return False
    try:
        ipaddress.ip_address(h.split("%")[0])
        return True
    except ValueError:
        pass
    if h == "localhost" or h.endswith((".localhost", ".ts.net", ".local")):
        return True
    me = {socket.gethostname().lower(), socket.getfqdn().lower()}
    if h in me or h in {m.split(".")[0] for m in me}:
        return True
    return h in allowed_hosts()


def forwarded_ips(request):
    """Client addresses a proxy on this computer passed along (ngrok, nginx, Caddy, localtunnel...)."""
    out = []
    for name in FORWARD_HEADERS:
        for part in request.headers.getall(name, []):
            for item in part.split(","):
                item = item.strip()
                if name == "Forwarded":
                    for kv in item.split(";"):
                        k, _, v = kv.strip().partition("=")
                        if k.lower() == "for":
                            item = v.strip('"')
                            break
                    else:
                        continue
                if item.startswith("["):
                    item = item[1:item.find("]")] if "]" in item else item[1:]
                elif item.count(":") == 1 and "." in item:
                    item = item.split(":", 1)[0]
                if item:
                    out.append(item)
    return out


def from_internet(request):
    if any(h in request.headers for h in PUBLIC_HEADERS) or not private_ip(request.remote):
        return True
    # a proxy on this computer makes everything look local; what it says about the real client decides
    import ipaddress
    for ip in forwarded_ips(request):
        try:
            ipaddress.ip_address(ip.split("%")[0])
        except ValueError:
            continue          # "unknown" or an obfuscated name: nothing to judge
        if not private_ip(ip):
            return True
    return False


@web.middleware
async def guard(request, handler):
    if os.environ.get("GOBANA_ALLOW_PUBLIC") != "1" and from_internet(request):
        return web.Response(status=403, text=PUBLIC_PAGE, content_type="text/html")
    if not host_allowed(request.host):
        log.warning("refused a request for unknown host %r", _hostname(request.host)[:80])
        return web.Response(status=403, text=HOST_PAGE, content_type="text/html")
    return await handler(request)


def public_base(request):
    proto = request.headers.get("X-Forwarded-Proto") or request.scheme
    host = request.headers.get("X-Forwarded-Host") or request.host
    return f"{proto}://{host}"


# ---------- settings: experimental servers ----------
async def api_settings(request):
    hub = request.app["hub"]
    st = load_settings()
    if request.method == "POST":
        if not same_origin(request):
            return web.json_response({"ok": False, "error": "bad origin"}, status=403)
        body = await request.json()
        if "update_check" in body:
            st["update_check"] = bool(body["update_check"])
        want = {}
        if isinstance(body.get("experimental_set"), dict):
            for k, v in body["experimental_set"].items():
                if k in EXPERIMENTAL:
                    want[k] = "play" if v else "hidden"
        if "experimental" in body:
            on = body.get("experimental") or []
            for k in EXPERIMENTAL:
                want[k] = "play" if k in on else "hidden"
        if isinstance(body.get("server_modes"), dict):
            for k, v in body["server_modes"].items():
                if k not in CATALOG:
                    return web.json_response({"ok": False, "error": f"unknown server: {k}"}, status=400)
                if v not in MODES:
                    return web.json_response({"ok": False, "error": f"{k}: the choice is play, watch or hidden"}, status=400)
                want[k] = v
        if not want:
            save_settings(st)
            return web.json_response({"ok": True})
        before = {k: mode_of(load_settings(), k) for k in CATALOG}
        set_modes(st, want)
        save_settings(st)
        started, switched = [], []
        for k, a in list(hub.adapters.items()):   # play <-> watch: sign in with the saved login, or go back to guest
            m = mode_of(st, k)
            if m != "hidden" and before.get(k) not in (m, "hidden") and hasattr(a, "relogin"):
                switched.append(k)
                await a.relogin()
        for k in CATALOG:                 # showing one takes effect now; hiding one needs a restart here
            if mode_of(st, k) != "hidden" and k not in hub.adapters:
                hub.adapters[k] = make_adapter(hub, k)
                await hub.adapters[k].start()
                started.append(k)
        await hub.broadcast(hub.status())
        off_running = [k for k in hub.adapters if mode_of(st, k) == "hidden"]
        return web.json_response({"ok": True, "started": started, "stopped": [], "switched": switched, "restart_needed": off_running,
                                  "server_modes": {k: mode_of(st, k) for k in CATALOG}})
    return web.json_response({"experimental": st.get("experimental", []), "update_check": st.get("update_check", True),
                              "server_modes": {k: mode_of(st, k) for k in CATALOG}},
                             headers={"Cache-Control": "no-store"})


# ---------- OGS sign-in with OGS's own OAuth (for accounts made with Google, GitHub or Facebook) ----------
OGS_OAUTH = "https://online-go.com/oauth2/"
_oauth_pending = {}                       # state -> {"verifier", "client_id", "redirect", "t"}


def oauth_file():
    return CRED_DIR / "ogs.oauth.json"


def read_oauth():
    try:
        return json.loads(oauth_file().read_text())
    except (FileNotFoundError, ValueError, PermissionError):
        return None


def write_oauth(d):
    CRED_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = oauth_file().with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(d, f)
    os.replace(tmp, oauth_file())


async def ogs_token(session=None):
    """The saved OGS OAuth access token, refreshed when it is within a few days of expiring (tokens last 30 days)."""
    d = read_oauth()
    if not d or not d.get("access_token"):
        return None
    if d.get("refresh_token") and time.time() > d.get("expires_at", 0) - 3 * 86400:
        own = session is None
        s = session or aiohttp.ClientSession()
        try:
            async with s.post(OGS_OAUTH + "token/", data={"grant_type": "refresh_token", "refresh_token": d["refresh_token"],
                                                          "client_id": d["client_id"]}) as r:
                if r.status == 200:
                    t = await r.json()
                    old_refresh = d["refresh_token"]
                    d.update(access_token=t["access_token"], refresh_token=t.get("refresh_token", old_refresh),
                             expires_at=time.time() + int(t.get("expires_in", 2592000)))
                    # only if still connected: a "Disconnect" that happened during the refresh must stay disconnected
                    cur = read_oauth()
                    if cur and cur.get("refresh_token") == old_refresh:
                        write_oauth(d)
                    else:
                        return None
                else:
                    log.warning("OGS token refresh failed: %s %s", r.status, (await r.text())[:200])
        finally:
            if own:
                await s.close()
    return d["access_token"]


async def api_ogs_oauth(request):
    d = read_oauth() or {}
    return web.json_response({"connected": bool(d.get("access_token")), "client_id": d.get("client_id"),
                              "redirect_uri": public_base(request) + "/oauth/ogs/callback"},
                             headers={"Cache-Control": "no-store"})


async def api_ogs_oauth_start(request):
    import base64, hashlib, secrets, urllib.parse
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    body = await request.json()
    cid = str(body.get("client_id", "")).strip()
    if not cid or len(cid) > 200:
        return web.json_response({"ok": False, "error": "paste the Client ID from your OGS application"}, status=400)
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(32)).rstrip(b"=").decode()
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = secrets.token_urlsafe(24)
    redirect = public_base(request) + "/oauth/ogs/callback"
    for k in [k for k, v in _oauth_pending.items() if time.time() - v["t"] > 900]:
        _oauth_pending.pop(k, None)
    _oauth_pending.clear()     # only the newest attempt may finish
    _oauth_pending[state] = {"verifier": verifier, "client_id": cid, "redirect": redirect, "t": time.time()}
    q = urllib.parse.urlencode({"client_id": cid, "response_type": "code", "redirect_uri": redirect, "scope": "read write",
                                "state": state, "code_challenge": challenge, "code_challenge_method": "S256"})
    return web.json_response({"ok": True, "url": OGS_OAUTH + "authorize/?" + q})


async def ogs_oauth_callback(request):
    state = request.query.get("state", "")
    p = _oauth_pending.pop(state, None)
    if not p or time.time() - p["t"] > 900:
        raise web.HTTPFound("/#ogs-oauth=expired")
    if any(v["t"] > p["t"] for v in _oauth_pending.values()):
        raise web.HTTPFound("/#ogs-oauth=expired")   # a newer "Connect with OGS" was started: that one counts
    if request.query.get("error") or not request.query.get("code"):
        raise web.HTTPFound("/#ogs-oauth=denied")
    async with aiohttp.ClientSession() as s:
        async with s.post(OGS_OAUTH + "token/", data={"grant_type": "authorization_code", "code": request.query["code"],
                                                      "redirect_uri": p["redirect"], "client_id": p["client_id"],
                                                      "code_verifier": p["verifier"]}) as r:
            if r.status != 200:
                log.warning("OGS token exchange failed: %s %s", r.status, (await r.text())[:300])
                raise web.HTTPFound("/#ogs-oauth=failed")
            t = await r.json()
    write_oauth({"client_id": p["client_id"], "access_token": t["access_token"], "refresh_token": t.get("refresh_token"),
                 "expires_at": time.time() + int(t.get("expires_in", 2592000))})
    a = request.app["hub"].adapters.get("ogs")
    if a:
        await a.relogin()
    raise web.HTTPFound("/#ogs-oauth=ok")


async def api_ogs_oauth_remove(request):
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    try:
        oauth_file().unlink()
    except FileNotFoundError:
        pass
    a = request.app["hub"].adapters.get("ogs")
    if a:
        await a.relogin()
    return web.json_response({"ok": True})


# ---------- copy to another device (copyout.py) ----------
def opened_remotely(request):
    """True when this page was opened through some other address (a reverse proxy or a LAN name)."""
    host = request.host.rsplit(":", 1)[0].strip("[]").lower()
    return host not in ("localhost", "127.0.0.1", "::1")


async def api_copy_start(request):
    import copyout
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    if not opened_remotely(request):
        return web.json_response({"ok": False, "error": "your phone can't reach localhost: open Gobana at the address "
                                  "other devices use (for example your own domain name), then try again"})
    b = copyout.bundle(CRED_DIR, SETTINGS, VERSION)
    oid, key = copyout.offer(b)
    code = f"{public_base(request)}/api/copy/{oid}#k={key}"
    import segno
    svg = segno.make(code, error="m").svg_inline(scale=4, border=2, dark="#000", light="#fff")
    servers = sorted(n[len("logins/"):-len(".cred")] for n in b["files"] if n.endswith(".cred"))
    log.info("copy to another device offered (%d files)", len(b["files"]))
    return web.json_response({"ok": True, "code": code, "svg": svg, "expires_in": copyout.TTL, "servers": servers,
                              "ogs_oauth": "logins/ogs.oauth.json" in b["files"]}, headers={"Cache-Control": "no-store"})


async def api_copy_get(request):
    import copyout
    blob = copyout.take(request.match_info["oid"])
    if blob is None:
        return web.Response(status=404, text="this copy code was used or has expired", headers={"Cache-Control": "no-store"})
    log.info("copy to another device collected")
    return web.Response(text=blob, content_type="text/plain", headers={"Cache-Control": "no-store"})


async def api_copy_receive(request):
    return web.json_response({"ok": False, "error": "receiving a copy needs the new Gobana (1.0 or later)"})


def _report_servers(hub):
    """Every server Gobana knows: running ones with their state (and whether they only watch), the others as off;
    state and error only, no usernames (as report.ts)."""
    running = hub.status()["servers"]
    modes = {k: mode_of(load_settings(), k) for k in CATALOG}
    out = {}
    for k in list(CATALOG) + [k for k in running if k not in CATALOG]:
        st, c = running.get(k), CATALOG.get(k) or {}
        if st:
            out[k] = {"label": st.get("label") or c.get("label") or k, "connected": bool(st.get("connected")),
                      "signed_in": bool(st.get("signed_in")), "error": st.get("error"),
                      **({"mode": "watch"} if modes.get(k) == "watch" else {}),
                      **({"experimental": True} if c.get("experimental") else {})}
        elif c:
            out[k] = {"label": c["label"], "off": True, **({"experimental": True} if c.get("experimental") else {})}
    return out


def _report_diag(hub):
    import diag
    return diag.summary(running=True, servers=_report_servers(hub),
                        experimental=[k for k in EXPERIMENTAL if k in hub.adapters], port=PORT)


async def api_report_status(request):
    return web.json_response({"servers": _report_servers(request.app["hub"])})


async def api_report_preview(request):
    """Build the report the person will see before anything is sent."""
    import diag
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    try:
        what = str((await request.json()).get("what") or "")[:4000]
    except Exception:
        what = ""
    title, body = diag.build_report(what, _report_diag(request.app["hub"]))
    return web.json_response({"ok": True, "title": title, "body": body,
                              "configured": "REPORT_RELAY_URL" not in diag.REPORT_URL})


async def api_report_send(request):
    """Send exactly the report the person previewed (redacted again on the way out)."""
    import diag
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    try:
        raw = await request.read()
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            text = raw.decode("cp1252", errors="replace")  # Windows PowerShell 5.1 sends ANSI by default
        data = json.loads(text)
        title = diag.redact(str(data.get("title") or "Problem report"))[:100]
        body = diag.redact(str(data.get("body") or ""))[:30000]
    except Exception:
        return web.json_response({"ok": False, "error": "bad request"}, status=400)
    if diag.MARKER not in body:
        return web.json_response({"ok": False, "error": "the diagnostics section is missing"}, status=400)
    try:
        url = await asyncio.get_running_loop().run_in_executor(None, diag.send_report, title, body)
    except RuntimeError as e:
        return web.json_response({"ok": False, "error": str(e)})
    log.info("problem report sent")
    return web.json_response({"ok": True, "url": url})


async def index(request):
    return web.FileResponse(HERE / "static" / "index.html", headers={"Cache-Control": "no-cache"})


async def on_startup(app):
    hub = app["hub"]
    st = load_settings()
    for k in CATALOG:                     # every server the person hasn't hidden; experimental ones start hidden
        if mode_of(st, k) != "hidden":
            hub.adapters[k] = make_adapter(hub, k)
    for a in hub.adapters.values():
        await a.start()
    import updater
    hub.update["can_update"], hub.update["why_not"] = updater.how_installed()
    app["update_task"] = asyncio.ensure_future(update_loop(hub))
    app["settle_task"] = asyncio.ensure_future(hub.settle_loop())   # games that ended while Gobana was closed


# ---------- update check ----------
def update_checks_on():
    return os.environ.get("GOBANA_NO_UPDATE_CHECK") != "1" and load_settings().get("update_check", True)


async def check_update(hub):
    import updater
    u = hub.update
    try:
        timeout = aiohttp.ClientTimeout(total=15)
        hdr = {"User-Agent": f"Gobana/{VERSION}"}
        async with aiohttp.ClientSession(timeout=timeout, headers=hdr) as s:
            async with s.get(f"{updater.RAW}/pyproject.toml") as r:
                r.raise_for_status()
                latest = updater.remote_version(await r.text())
            notes = ""
            async with s.get(f"{updater.RAW}/CHANGELOG.md") as r:
                if r.status == 200:
                    notes = await r.text()
        if not latest:
            raise ValueError("no version in pyproject.toml")
        u.update(latest=latest, error=None, checked=int(time.time()),
                 available=updater.parse_version(latest) > updater.parse_version(VERSION),
                 notes=updater.notes_between(notes, VERSION, latest))
        if u["available"]:
            log.info("update available: %s -> %s", VERSION, latest)
    except Exception as e:
        u.update(error=f"couldn't check ({e.__class__.__name__})", checked=int(time.time()))
    await hub.broadcast(hub.status())


async def update_loop(hub):
    import updater
    await asyncio.sleep(30)
    while True:
        if update_checks_on():
            await check_update(hub)
        await asyncio.sleep(updater.CHECK_EVERY)


async def api_update(request):
    return web.json_response(dict(request.app["hub"].update, checks_on=update_checks_on()),
                             headers={"Cache-Control": "no-store"})


async def api_update_check(request):
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    hub = request.app["hub"]
    await check_update(hub)
    return web.json_response(dict(hub.update, ok=not hub.update["error"]))


async def api_update_run(request):
    import updater
    if not same_origin(request):
        return web.json_response({"ok": False, "error": "bad origin"}, status=403)
    ok, err, exit_self = await asyncio.get_running_loop().run_in_executor(
        None, updater.start_update, HOME_DIR, request.app["hub"].update.get("latest"))
    if not ok:
        return web.json_response({"ok": False, "error": err})
    log.info("update started")
    if exit_self:   # Windows: quit so the helper can replace our files
        asyncio.get_running_loop().call_later(1.0, os._exit, 0)
    return web.json_response({"ok": True})


def main():
    for d in (HOME_DIR, CRED_DIR):
        d.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass
    # log to the terminal and to ~/.gobana/gobana.log (read by `gobana doctor` for bug reports)
    from logging.handlers import RotatingFileHandler
    fh = RotatingFileHandler(HOME_DIR / "gobana.log", maxBytes=1_000_000, backupCount=1, encoding="utf-8")
    # pythonw (Windows autostart) has no console: sys.stderr is None there
    handlers = [fh] + ([logging.StreamHandler()] if sys.stderr is not None else [])
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=handlers, force=True)
    app = web.Application(middlewares=[guard])
    app["hub"] = Hub()
    app.router.add_get("/", index)
    app.router.add_get("/ws", ws_handler)
    app.router.add_post("/api/copy/start", api_copy_start)
    app.router.add_post("/api/copy/receive", api_copy_receive)
    app.router.add_get("/api/copy/{oid}", api_copy_get)
    app.router.add_get("/api/logins", api_logins)
    app.router.add_post("/api/login", api_login)
    app.router.add_route("*", "/api/settings", api_settings)
    app.router.add_get("/api/ogs-oauth", api_ogs_oauth)
    app.router.add_post("/api/ogs-oauth/start", api_ogs_oauth_start)
    app.router.add_post("/api/ogs-oauth/remove", api_ogs_oauth_remove)
    app.router.add_get("/oauth/ogs/callback", ogs_oauth_callback)
    app.router.add_get("/api/update", api_update)
    app.router.add_post("/api/update/check", api_update_check)
    app.router.add_post("/api/update/run", api_update_run)
    app.router.add_get("/api/report/status", api_report_status)
    app.router.add_post("/api/report/preview", api_report_preview)
    app.router.add_post("/api/report/send", api_report_send)
    app.router.add_static("/static/", HERE / "static")
    app.on_startup.append(on_startup)
    print(f"\n  Gobana {VERSION} is running: open http://localhost:{PORT}\n"
          f"  Your data: {HOME_DIR}\n", flush=True)
    web.run_app(app, host=HOST, port=PORT, access_log=None, print=None)


if __name__ == "__main__":
    main()

"""PlayGo (playgo.gg) adapter for ConnorGo.

REST:  https://api2.playgo.gg/api/v2   (Authorization: Bearer <Cognito id token>)
Live:  wss://ws.playgo.gg/ws?idToken=...  (or ?guestId=<uuid> to watch without an account)
Login: AWS Cognito (us-east-1) USER_SRP_AUTH via pycognito; tokens refreshed before they expire.
Games are scored automatically by PlayGo, so there is no dead-stone marking.
See research/NOTES.md for how the protocol was worked out.
"""
import asyncio, json, logging, math, re, time, uuid

import aiohttp
from urllib.parse import quote

log = logging.getLogger("goclient.playgo")
API = "https://api2.playgo.gg/api/v2"
WS = "wss://ws.playgo.gg/ws"
HEADERS = {"Origin": "https://www.playgo.gg", "Referer": "https://www.playgo.gg/", "User-Agent": "Mozilla/5.0 ConnorGo"}
COGNITO = {"user_pool_id": "us-east-1_OOZAsx4CY", "client_id": "3hvi0sjoj4ub0447rgnmcgq24l", "user_pool_region": "us-east-1"}
BOT_RANKS = [f"{n}k" for n in range(30, 0, -1)] + [f"{n}d" for n in range(1, 10)]
TIMES = {"blitz": (60, 10), "live_fast": (60, 10), "live": (300, 20), "correspondence": (300, 20)}
PAGE = 21   # spectate page size


# what a game against a person offers on the page (PlayGo allows undo and pausing only in games from a challenge)
PLAYGO_CAPS = {"undo": True, "pause": True, "cancel": True, "force_count": True}
# PlayGo's emotes (its web app's list). Everyone has the four free ones; the others are unlocked on PlayGo's Reward Track,
# some only with the paid pass, so ConnorGo offers only what's on the player's own emote wheel.
PLAYGO_EMOTES = ["wave_sheep", "confused_bunny", "sad_bear", "cheer_shiba", "wave_kimono_girl", "wave_mermaid",
                 "wave_reaper", "confused_jester", "confused_shadow", "confused_detective", "sad_dragon", "sad_robot", "sad_chick",
                 "sad_hella", "sad_omega", "cheer_medusa", "cheer_empress", "cheer_cat"]
PLAYGO_FREE_EMOTES = ["wave_sheep", "confused_jester", "cheer_medusa", "sad_dragon"]
EMOTE_KIND = {"wave": ("👋", "Wave"), "confused": ("😕", "Confused"), "sad": ("😢", "Sad"), "cheer": ("🎉", "Cheer")}
EMOTE_COOLDOWN = 10     # seconds between emotes (PlayGo's app)
EMOTE_AFTER_END = 15    # emotes still allowed this long after the game ends


def playgo_emote(eid):
    """"cheer_medusa" -> {id, icon: "🎉", label: "Cheer"}"""
    icon, label = EMOTE_KIND.get(str(eid).split("_")[0], ("💬", "Emote"))
    return {"id": eid, "icon": icon, "label": label}


def playgo_wheel(wheel):
    """The emotes a player can send: their own wheel, or the four free ones when they haven't set one."""
    own = [e for e in wheel if isinstance(e, str) and e in PLAYGO_EMOTES] if isinstance(wheel, list) else []
    return list(dict.fromkeys(own)) if own else list(PLAYGO_FREE_EMOTES)
ERRORS = {"too_many_moves_to_abort": "it's too late to cancel this game — only before the first moves",
          "game_not_found": "that game is gone", "challenge_not_pending": "that challenge isn't open any more"}


def err_words(e):
    return ERRORS.get(str(e), str(e).replace("_", " "))


def color_name(c):
    try:
        return {1: "black", 2: "white", "black": "black", "white": "white", "B": "black", "W": "white",
                "BLACK": "black", "WHITE": "white"}.get(c)
    except TypeError:           # (an unhashable value)
        return None


class PlayGo:
    name = "playgo"
    label = "PlayGo"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.session = None
        self.ws = None
        self.connected = False
        self.user = None            # {"id", "username"}
        self.id_token = None
        self.cognito = None
        self.token_exp = 0
        self.guest = str(uuid.uuid4())
        self.error = None
        self.games = {}             # gameId -> state from "joined" + updates
        self.watching = set()
        self.waiters = {}           # gameId -> [futures waiting for "joined"]
        self.overview = []
        self.seeking = None
        self.seek_attempt = None    # the search request in flight (a "matched" event retires it)
        self.received = {}          # challenges to us: gameId -> invitation
        self.emote_wheel = list(PLAYGO_FREE_EMOTES)
        self.sent_ch = {}           # our challenges waiting for an answer: gameId -> {to, text, at, checked}
        self.listed = {}            # our games as PlayGo's lists give them: gameId -> {size, color, opponent, active}
        self.list_seen = {}         # what each list answered last (the log line is written when it changes)
        self.lists_at = 0
        self.kick = asyncio.Event()

    def status(self):
        st = {"label": self.label, "connected": self.connected, "user": self.user,
              "error": self.error, "signed_in": bool(self.user)}
        if self.connected and not self.user:
            st["note"] = (self.error + " — watching as guest") if self.error else "watching as guest — save a PlayGo login to play"
        return st

    async def start(self):
        asyncio.create_task(self.run())

    async def relogin(self):
        self.login_gen = getattr(self, "login_gen", 0) + 1
        self.user = self.id_token = self.cognito = None
        self.overview = []
        if self.ws:
            await self.ws.close()
        self.kick.set()

    # ---------- login ----------
    def _cognito_login(self, user, pw):
        from pycognito import Cognito
        if user == "refresh-token":
            # Accounts made with "Sign in with Google" have no password: the user pastes the refresh token the PlayGo
            # website keeps in the browser (localStorage, key ending ".refreshToken"), and we renew from it.
            c = Cognito(COGNITO["user_pool_id"], COGNITO["client_id"], user_pool_region=COGNITO["user_pool_region"],
                        refresh_token=pw.strip())
            c.renew_access_token()
            return c
        c = Cognito(COGNITO["user_pool_id"], COGNITO["client_id"], user_pool_region=COGNITO["user_pool_region"],
                    username=user)
        c.authenticate(password=pw)
        return c

    def _claims(self, tok):
        import base64
        try:
            body = tok.split(".")[1]
            body += "=" * (-len(body) % 4)
            return json.loads(base64.urlsafe_b64decode(body))
        except Exception:
            return {}

    async def login(self):
        gen = getattr(self, "login_gen", 0)
        cred = self.read_cred(self.name)
        if not cred:
            self.user, self.id_token, self.error = None, None, None
            return
        loop = asyncio.get_running_loop()
        try:
            cognito = await loop.run_in_executor(None, self._cognito_login, cred[0], cred[1])
            if gen != getattr(self, "login_gen", 0):
                return                    # the login was changed while this one ran: don't publish the old account
            self.cognito = cognito
        except Exception as e:
            if gen != getattr(self, "login_gen", 0):
                return
            msg = str(e)
            if "NotAuthorized" in msg or "Incorrect" in msg:
                msg = "wrong email/username or password (try the email you signed up with)"
            elif "UserNotFound" in msg:
                msg = "no such PlayGo user"
            self.error = f"PlayGo login failed: {msg}"[:200]
            self.user = self.id_token = None
            log.warning(self.error)
            return
        self.id_token = self.cognito.id_token
        cl = self._claims(self.id_token)
        self.token_exp = cl.get("exp", time.time() + 3000)
        self.user = {"id": cl.get("sub"), "username": cl.get("preferred_username") or cl.get("cognito:username") or (cred[0] if cred[0] != "refresh-token" else "")}
        self.error = None
        if getattr(self, "owner_id", None) not in (None, self.user["id"]):
            # a different account: its games and search aren't ours any more (public watches stay)
            mine = [gid for gid, g in self.games.items() if g.get("color") in (1, 2)]
            for gid in mine:
                self.games.pop(gid, None)
                self.watching.discard(gid)
            self.overview, self.seeking = [], None
        self.owner_id = self.user["id"]
        try:
            me = await self.rest("GET", "/me")
            u = (me or {}).get("me") or (me or {}).get("user") or me or {}
            self.emote_wheel = playgo_wheel(u.get("emoteWheel"))
            nm = u.get("username") or u.get("displayName")
            if nm:
                self.user["username"] = nm
            if u.get("displayName"):
                self.user["display"] = u["displayName"]
            if u.get("rank"):
                self.user["rank"] = u["rank"]
        except Exception as e:
            log.info("PlayGo /me: %r", e)
        asyncio.create_task(self._load_challenges_quietly())

    async def _load_challenges_quietly(self):
        try:
            await self.load_challenges()
        except Exception as e:
            log.info("PlayGo challenges: %r", e)

    async def load_challenges(self):
        """Challenges sent to us while we were away, and ours still waiting."""
        r = await self.rest("GET", "/challenges/received")
        for c in r.get("challenges") or []:
            if c.get("gameId") and c["gameId"] not in self.received:
                await self.on_challenge(dict(c, challengerColor=None))
        await self.load_sent()

    async def load_sent(self):
        """Our challenges as PlayGo has them now (as playgo.ts loadSent): one it no longer lists isn't open any more."""
        s = await self.rest("GET", "/challenges/sent")
        self.note_list("/challenges/sent", s)
        if not isinstance(s.get("challenges"), list):
            return
        was = dict(self.sent_ch)
        self.sent_ch = {}
        for c in s["challenges"]:
            if not isinstance(c, dict) or not c.get("gameId"):
                continue
            gid = str(c["gameId"])
            old = was.get(gid) or {}
            to = (c.get("targetDisplayName") or c.get("toDisplayName") or c.get("targetUsername") or c.get("opponentDisplayName")
                  or c.get("displayName") or old.get("to") or "someone")
            at = c.get("createdAt")
            at = (at / 1000 if at > 1e12 else at) if isinstance(at, (int, float)) and not isinstance(at, bool) else old.get("at")
            self.sent_ch[gid] = {"to": to, "at": at, "text": self.challenge_text(c, c.get("challengerColor")), "checked": time.time()}
        for gid, c in was.items():
            if gid not in self.sent_ch and gid not in self.games:
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"PlayGo: your challenge to {c['to']} isn't open any more"})
        await self.hub.broadcast(self.seeks_msg())

    def note_list(self, path, answer):
        """One line in ConnorGo's log with what a PlayGo list answered (when it changed)."""
        import gamelog
        text = json.dumps(gamelog.redact(answer), ensure_ascii=False, separators=(",", ":"))[:1500]
        if self.list_seen.get(path) == text:
            return
        self.list_seen[path] = text
        log.info("PlayGo %s → %s", path, text)

    def is_me(self, name):
        if not self.user or not isinstance(name, str) or not name:
            return False
        return any(isinstance(x, str) and x.lower() == name.lower() for x in (self.user.get("username"), self.user.get("display")))

    def challenge_text(self, c, my_colour):
        ini = c.get("initialTime") or 0
        tm = (f"{ini // 60} min" if ini >= 60 else f"{ini}s") + f" +{c.get('increment') or 0}s" + (" per move" if c.get("perMoveTime") else "") if ini else ""
        col = f"you play {my_colour}" if my_colour in ("black", "white") else "colour by lot"
        hc = f"{c['handicap']} handicap stones" if c.get("handicap") else f"komi {c.get('komi') if c.get('komi') is not None else 6.5}"
        return " · ".join(x for x in (f"{c.get('size')}×{c.get('size')}", tm, col, hc) if x)

    async def on_challenge(self, c):
        """A challenge to us: show it as an invitation (accept or decline)."""
        cc = c.get("challengerColor")
        mine = c.get("yourColor") or ("white" if cc == "black" else "black" if cc == "white" else None)
        # (anywhere: a card at the top of Play whichever server is picked there)
        inv = {"from": c.get("fromDisplayName") or "someone", "challenge_id": c["gameId"], "text": self.challenge_text(c, mine),
               "anywhere": True}
        self.received[c["gameId"]] = inv
        await self.hub.broadcast({"ev": "invite", "server": self.name, **inv})
        await self.hub.broadcast(self.seeks_msg())

    async def profile(self):
        """PlayGo's public profile (what playgo.gg/profile/<name> shows): Elo per board size, record per size."""
        name = self.user["username"]
        d = await self.rest("GET", f"/users/{name}")
        out = {"username": d.get("username") or name, "extra": [], "url": f"https://www.playgo.gg/profile/{name}"}
        rec = d.get("record") or {}
        out["wins"] = sum((rec.get(k) or {}).get("wins", 0) for k in rec)
        out["losses"] = sum((rec.get(k) or {}).get("losses", 0) for k in rec)
        best = None
        for size in ("19", "13", "9"):
            elo = d.get(f"elo{size}")
            if elo is None:
                continue
            r = rec.get(size) or {}
            prov = " (provisional)" if size in [str(x) for x in (d.get("eloProvisional") or [])] else ""
            out["extra"].append([f"{size}×{size}", f"{elo} Elo · {playgo_rank(elo)}{prov} · {r.get('wins', 0)}–{r.get('losses', 0)}"])
            best = best or (size, elo)
        if best:
            out["rank"] = f"{playgo_rank(best[1])}" + ("" if best[0] == "19" else f" ({best[0]}×{best[0]})")
            out["rating"] = f"{best[1]} Elo"
        return out

    async def refresh_token(self):
        if not self.cognito or time.time() < self.token_exp - 300:
            return
        loop = asyncio.get_running_loop()
        try:
            await loop.run_in_executor(None, self.cognito.renew_access_token)
            self.id_token = self.cognito.id_token
            self.token_exp = self._claims(self.id_token).get("exp", time.time() + 3000)
        except Exception as e:
            log.warning("PlayGo token refresh failed: %r", e)
            await self.login()

    async def rest(self, method, path, body=None, auth=True):
        headers = {}
        if auth and self.id_token:
            await self.refresh_token()
            if not self.id_token:             # the refresh failed and signed us out
                raise RuntimeError("PlayGo: signed out — check the PlayGo login under Me → Manage logins")
            headers["Authorization"] = f"Bearer {self.id_token}"
        async with self.session.request(method, API + path, json=body, headers=headers) as r:
            txt = await r.text()
            try:
                data = json.loads(txt) if txt else {}
            except ValueError:
                data = {"raw": txt[:200]}
            if r.status >= 400 or (isinstance(data, dict) and data.get("ok") is False):
                err = data.get("error") or data.get("message") or data.get("raw") or f"HTTP {r.status}" if isinstance(data, dict) else txt[:200]
                raise RuntimeError(f"PlayGo: {err}")
            return data

    # ---------- connection ----------
    async def run(self):
        backoff = 3
        while True:
            try:
                if self.session:
                    await self.session.close()
                self.session = aiohttp.ClientSession(headers=HEADERS)
                gen = getattr(self, "login_gen", 0)
                await self.login()
                if gen != getattr(self, "login_gen", 0):
                    continue                  # the login changed while signing in: sign in again with the new one
                url = f"{WS}?idToken={self.id_token}" if self.id_token else f"{WS}?guestId={self.guest}"
                async with self.session.ws_connect(url, heartbeat=None, max_msg_size=0) as ws:
                    self.ws = ws
                    if self.id_token:
                        await self.send({"action": "authenticate", "idToken": self.id_token})
                    self.connected = True
                    backoff = 3
                    await self.hub.broadcast(self.hub.status())
                    for gid in list(self.watching):
                        await self.connect_game(gid)
                    if self.user:
                        asyncio.create_task(self.refresh_overview(full=True))
                    pinger = asyncio.create_task(self.ping_loop())
                    try:
                        async for m in ws:
                            if m.type == aiohttp.WSMsgType.TEXT:
                                try:
                                    await self.on_message(json.loads(m.data))
                                except Exception:
                                    log.exception("PlayGo message")
                            elif m.type in (aiohttp.WSMsgType.ERROR, aiohttp.WSMsgType.CLOSED):
                                break
                    finally:
                        pinger.cancel()
            except Exception as e:
                log.warning("PlayGo connection: %r", e)
                if not self.error:
                    self.error = f"connection: {e!r}"[:200]
            self.connected = False
            self.ws = None
            await self.hub.broadcast(self.hub.status())
            self.kick.clear()
            try:
                await asyncio.wait_for(self.kick.wait(), backoff)
                backoff = 3
            except asyncio.TimeoutError:
                backoff = min(backoff * 2, 120)

    async def ping_loop(self):
        while True:
            await asyncio.sleep(30)
            await self.send({"action": "ping"})
            if self.user and time.time() > self.token_exp - 300:
                await self.refresh_token()

    async def send(self, msg):
        if msg.get("gameId"):
            self.hub.gamelog.raw(self.name, msg["gameId"], "out", msg={k: v for k, v in msg.items() if k != "idToken"})
        if not self.ws:
            raise RuntimeError("PlayGo is not connected")
        await self.ws.send_str(json.dumps(msg))

    async def connect_game(self, gid):
        g = self.games.get(gid) or {}
        await self.send({"action": "subscribeToGames", "gameIds": [gid]})
        await self.send({"action": "connectToGame", "method": "game.connectToGame", "gameId": gid,
                         "size": g.get("size") or (self.listed.get(gid) or {}).get("size") or 19, "userId": (self.user or {}).get("id") or self.guest})

    # ---------- incoming ----------
    async def on_message(self, d):
        ty = d.get("type")
        gid = d.get("gameId")
        if gid and ty == "joined" and self.my_color(d):
            self.log_mine(gid, "PlayGo sent our game")     # logged from its first frame (the Connection log)
        if gid:
            self.hub.gamelog.raw(self.name, gid, "in", msg=d)
        if ty == "joined" and gid:
            d["_recv"] = time.time()
            old = self.games.get(gid) or {}
            for k in ("_undoDeclined", "_endedAt", "_emoteAt", "_emoteOff", "_resigned", "_result"):    # our own notes, not in PlayGo's state
                if old.get(k) is not None:
                    d[k] = old[k]
            if d.get("gameEnded") and old and not old.get("gameEnded") and d.get("_endedAt") is None:
                d["_endedAt"] = time.time()     # ended while we watched (resign comes this way)
            self.games[gid] = d
            for fut in self.waiters.pop(gid, []):
                if not fut.done():
                    fut.set_result(True)
            await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
            self.refresh_overview_soon()
        elif ty == "move" and gid in self.games:
            g = self.games[gid]
            mv = {"x": d.get("x", -1), "y": d.get("y", -1), "color": d.get("color")}
            if mv["x"] == -2:            # game-over marker
                return
            n = d.get("moveNumber")
            if isinstance(n, int) and n <= len(g.get("moves", [])):
                return                   # PlayGo sends each move twice (the reply to playMove + the broadcast)
            g.setdefault("moves", []).append(mv)
            for k in ("blackTime", "whiteTime", "capturedBlackByWhite", "capturedWhiteByBlack", "lastMoveTime", "serverTime",
                      "forceCountAvailable", "forceCountColor"):
                if k in d:
                    g[k] = d[k]
            g["_recv"] = time.time()
            g["turn"] = 1 if d.get("color") == 1 else 0
            await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid,
                                      "x": mv["x"] if mv["x"] >= 0 else -1, "y": mv["y"] if mv["y"] >= 0 else -1,
                                      # otherwise the page keeps the game snapshot's value and offers cancelling all game
                                      "can_cancel": bool(self.people_extras(g).get("can_cancel"))})
            await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.clock(gid)})
            if d.get("gameEnded"):
                g["gameEnded"] = True
                g.setdefault("_endedAt", time.time())
                asyncio.create_task(self.reload(gid))
            self.refresh_overview_soon()
        elif ty == "turn" and gid in self.games:
            self.games[gid]["turn"] = d.get("turn")
        elif ty == "turn" and not gid:
            for g in self.games.values():      # turn messages may come without a game id for the single open game
                if g.get("_open"):
                    g["turn"] = d.get("turn")
        elif ty in ("gameEnd", "gameOver") and gid in self.games:
            await self.end_game(gid, d)
            if ty == "gameOver" and not color_name(self.games[gid].get("winnerColor")):
                asyncio.create_task(self._fetch_quietly(gid, again=True))
        elif gid and d.get("gameEnded") is True and gid in self.games and not self.games[gid].get("gameEnded") and ty != "move":
            # any other message saying the game is over
            await self.end_game(gid, d)
            if not color_name(self.games[gid].get("winnerColor")):
                asyncio.create_task(self._fetch_quietly(gid, again=True))
        elif ty in ("gamePaused", "gameResumed") and gid in self.games:
            g = self.games[gid]
            g["isPaused"] = ty == "gamePaused"
            g.update({k: d[k] for k in ("blackTime", "whiteTime", "lastMoveTime", "serverTime") if k in d})
            g["_recv"] = time.time()
            was = g.get("pendingUndo")
            g["pendingUndo"] = d.get("undoRequest") if ty == "gamePaused" else None
            if ty == "gameResumed" and was and d.get("undoOutcome") == "declined":
                g["_undoDeclined"] = {"by": was.get("by"), "until": time.time() + 30}   # PlayGo ignores another ask for 30 s
            if ty == "gameResumed" and was and d.get("undoOutcome") == "declined" and was.get("by") == (self.user or {}).get("id"):
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "PlayGo: your opponent declined the undo"})
            await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        elif ty == "emote" and gid:
            col = d.get("color") if d.get("color") in ("black", "white") else None
            if col and isinstance(d.get("emoteId"), str) and d["emoteId"]:
                await self.hub.broadcast({"ev": "emote", "server": self.name, "game_id": gid, "color": col,
                                          "emote": playgo_emote(d["emoteId"])})
        elif ty == "emoteMuteState" and gid in self.games:
            # a player who hides emotes stops both sides sending them (PlayGo's app does the same)
            self.games[gid]["_emoteOff"] = isinstance(d.get("off"), list) and len(d["off"]) > 0
            await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        elif ty == "gameReverted" and gid:
            g = self.games.get(gid)
            if g is not None and isinstance(d.get("moves"), list):
                # an undo was allowed: PlayGo sends the moves left
                g["moves"] = [{"x": mv.get("x", -1), "y": mv.get("y", -1), "color": mv.get("color")} for mv in d["moves"]]
                g["pendingUndo"] = g["_undoDeclined"] = None
                g.update({k: d[k] for k in ("blackTime", "whiteTime", "lastMoveTime", "capturedBlackByWhite", "capturedWhiteByBlack") if k in d})
                g["turn"] = d.get("playerTurn", d.get("turn", g.get("turn")))
                g["_recv"] = time.time()
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
            else:
                asyncio.create_task(self.reload(gid))
        elif ty == "challengeReceived" and gid:
            await self.on_challenge(d)
        elif ty == "challengeRevoked" and gid:
            inv = self.received.pop(gid, None)
            if inv:
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"PlayGo: {inv['from']} withdrew their challenge"})
            await self.hub.broadcast(self.seeks_msg())
        elif ty in ("challengeAccepted", "challengeDeclined") and gid:
            out = self.sent_ch.pop(gid, None)
            who = d.get("fromDisplayName") or (out or {}).get("to") or "Your opponent"
            if ty == "challengeAccepted":
                self.log_mine(gid, "our challenge was accepted")
                self.watching.add(gid)
                await self.connect_game(gid)
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"PlayGo: {who} accepted — the game is on Home"})
                self.refresh_overview_soon()
            else:
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"PlayGo: {who} declined your challenge"})
            await self.hub.broadcast(self.seeks_msg())
        elif ty == "matched" and gid:
            self.seeking = None
            self.seek_attempt = None
            await self.hub.broadcast(self.seeks_msg())
            self.log_mine(gid, "automatch found a game")
            self.watching.add(gid)
            await self.connect_game(gid)
            await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "PlayGo found you a game — it's on Home"})
            self.refresh_overview_soon()
        elif ty == "error":
            text = err_words(d.get("message") or d.get("error"))
            await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "PlayGo: " + text})
            if gid:
                await self.hub.broadcast({"ev": "gameerror", "server": self.name, "game_id": gid, "error": text})

    def log_mine(self, gid, why):
        """Our own game: its game log starts now (as playgo.ts logMine)."""
        try:
            mark = getattr(self.hub.gamelog, "mark", None)
            if mark:
                mark(self.name, str(gid), why)
        except Exception:
            log.exception("PlayGo game log")

    resign_checks = (2, 4, 8)

    async def after_resign(self, gid):
        """After our resign PlayGo may not send this connection the end: read the game back (as playgo.ts afterResign)."""
        for i, s in enumerate(self.resign_checks):
            await asyncio.sleep(s)
            if (self.games.get(gid) or {}).get("gameEnded"):
                return
            try:
                if await self.fetch_record(gid):
                    return
            except Exception as e:
                log.info("PlayGo /games/%s: %r", gid, e)
            if i == 0:
                try:
                    await self.connect_game(gid)
                except Exception:
                    pass

    async def _fetch_quietly(self, gid, again=False):
        try:
            await self.fetch_record(gid, again)
        except Exception as e:
            log.info("PlayGo /games/%s: %r", gid, e)

    async def fetch_record(self, gid, again=False):
        """PlayGo's own record of a game (GET /games/<id>): over there means over here, with that result."""
        g = self.games.get(gid)
        if g is None:
            return False
        if g.get("gameEnded") and not again:
            return True
        d = await self.rest("GET", f"/games/{quote(gid)}")
        self.hub.gamelog.raw(self.name, gid, "in", rest=f"/games/{gid}", msg=d)
        r = d.get("game") if isinstance(d.get("game"), dict) else d
        if not isinstance(r, dict) or not r.get("gameEnded"):
            return False
        await self.end_game(gid, r)
        return True

    async def end_game(self, gid, d):
        """The game is over (gameEnd, gameOver or its record): its result into our state, and everyone told."""
        g = self.games.get(gid)
        if g is None:
            return
        for k in ("winner", "winnerColor", "winReason", "score", "autoscored_removed", "blackTime", "whiteTime"):
            if d.get(k) is not None:
                g[k] = d[k]
        if not g.get("winReason") and isinstance(d.get("reason"), str):
            g["winReason"] = d["reason"]
        if isinstance(d.get("result"), str) and re.match(r"^[BW]\+", d["result"], re.I):
            g["_result"] = d["result"]
        if g.get("score") is None and isinstance(d.get("margin"), (int, float)):
            g["score"] = d["margin"]
        if not color_name(g.get("winnerColor")):
            pl = g.get("players") or {}
            w = d.get("winner")
            col = next((c for c in ("black", "white") if w not in (None, "") and w in
                        [(pl.get(c) or {}).get(k) for k in ("username", "userId", "id", "displayName")]), None)
            me = self.my_color(g)
            if col:
                g["winnerColor"] = col
            elif isinstance(d.get("won"), bool) and me:
                g["winnerColor"] = me if d["won"] else ("white" if me == "black" else "black")
        if not g.get("gameEnded"):
            g["_endedAt"] = time.time()
        g["gameEnded"] = True
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        self.refresh_overview_soon()

    async def reload(self, gid):
        await asyncio.sleep(1)
        try:
            await self.connect_game(gid)
        except Exception:
            pass

    # ---------- normalising ----------
    def my_color(self, g):
        c = g.get("color")
        if c in (1, 2):
            return color_name(c)
        if self.user:
            pl = g.get("players") or {}
            for col in ("black", "white"):
                if self.is_me((pl.get(col) or {}).get("username")):
                    return col
            lst = self.listed.get(str(g.get("gameId"))) if g.get("gameId") is not None else None
            if lst and lst.get("color"):
                return lst["color"]
        return None

    def clock(self, gid):
        g = self.games[gid]
        turn = g.get("turn")
        to_move = None
        if not g.get("gameEnded"):
            if turn in (0, 1):
                to_move = "black" if turn == 0 else "white"
            else:
                mv = g.get("moves") or []
                if mv:
                    to_move = "white" if mv[-1].get("color") == 1 else "black"
                else:
                    to_move = "white" if g.get("initialPlayerTurn") == 1 else "black"   # handicap: White first
        elapsed = 0
        if g.get("serverTime") and g.get("lastMoveTime"):
            elapsed = max(0, g["serverTime"] - g["lastMoveTime"])
        elapsed += max(0, time.time() - g.get("_recv", time.time()))
        return {"to_move": to_move, "black": {"main": g.get("blackTime") or 0, "periods": 0, "period_time": 0},
                "white": {"main": g.get("whiteTime") or 0, "periods": 0, "period_time": 0},
                "elapsed": elapsed, "last_move": 1 if to_move else None, "paused": bool(g.get("isPaused"))}

    def norm(self, gid):
        g = self.games[gid]
        size = g.get("size", 19)
        pl = g.get("players") or {}
        def p(col):
            u = pl.get(col) or {}
            nm = u.get("username") or ("PlayGo bot " + (g.get("botRank") or "") if u.get("isBot") else None)
            return {"id": nm, "name": nm, "rank": u.get("rank") or (f"Elo {u['elo']}" if u.get("elo") else "")}
        init = {"black": [], "white": []}
        for s in g.get("initialStones") or []:
            if isinstance(s, dict) and color_name(s.get("color")) in init:
                init[color_name(s["color"])].append([s.get("x"), s.get("y")])
        moves = g.get("moves") or []
        first = color_name(moves[0].get("color")) if moves else ("white" if init["black"] else "black")
        removed = []
        for r in g.get("autoscored_removed") or []:
            if isinstance(r, dict):
                removed.append([r.get("x"), r.get("y")])
            elif isinstance(r, (list, tuple)) and len(r) >= 2:
                removed.append([r[0], r[1]])
        winner = color_name(g.get("winnerColor")) or (g.get("winner") if g.get("winner") in ("black", "white") else None)
        sc = g.get("score")
        outcome = g.get("winReason") or ""
        if isinstance(sc, dict) and isinstance(sc.get("margin"), (int, float)) and outcome in ("territory", "score", ""):
            outcome = f"{abs(sc['margin'])} points"
        elif isinstance(sc, (int, float)) and outcome in ("territory", "score", ""):
            outcome = f"{abs(sc)} points"
        # no reason given (the record read back after our resign has only the winner): PlayGo's result line, or our resign
        if not outcome and g.get("gameEnded") and isinstance(g.get("_result"), str):
            outcome = g["_result"]
        if not outcome and g.get("gameEnded") and g.get("_resigned") and winner and winner != g.get("_resigned"):
            outcome = "resign"
        if g.get("gameEnded"):
            import sgf as _sgf
            outcome = _sgf.result_code(winner, outcome)     # "W+Resign", "B+Time", "W+12.5" (as playgo.ts)
        tc = f"{g.get('initialTime', 0) // 60 if g.get('initialTime', 0) >= 60 else g.get('initialTime')}{'m' if g.get('initialTime', 0) >= 60 else 's'} +{g.get('increment')}s" if g.get("initialTime") else ""
        return {"server": self.name, "id": gid, "name": None, "width": size, "height": size,
                "black": p("black"), "white": p("white"), "initial": init, "initial_player": first,
                "handicap": g.get("handicap") or 0, "free_handicap": False, "komi": g.get("komi"), "rules": "",
                "moves": [[m.get("x", -1) if m.get("x", -1) >= 0 else -1, m.get("y", -1) if m.get("y", -1) >= 0 else -1] for m in moves],
                "phase": "finished" if g.get("gameEnded") else "play", "removed": removed,
                "outcome": outcome, "winner": winner, "clock": self.clock(gid), "speed": "live", "time": tc,
                "me": self.my_color(g), "url": f"https://www.playgo.gg/play/game/{gid}", "can_mark": False,
                **self.people_extras(g)}

    def undo_blocked(self, g):
        dd = g.get("_undoDeclined")
        return bool(dd and dd.get("by") == (self.user or {}).get("id") and time.time() < dd.get("until", 0))

    def people_extras(self, g):
        """Undo, pausing, cancelling and force count, for games against a person."""
        me = self.my_color(g)
        pl = g.get("players") or {}
        if not me or g.get("botRank") or (pl.get("black") or {}).get("isBot") or (pl.get("white") or {}).get("isBot"):
            return {}
        friend = bool(g.get("isFriendGame"))
        caps = dict(PLAYGO_CAPS, undo=friend and not self.undo_blocked(g), pause=friend, cancel=not friend)
        pu, undo = g.get("pendingUndo"), None
        if pu:
            mine = pu.get("by") == (self.user or {}).get("id")
            opp = "white" if me == "black" else "black"
            undo = {"role": me if mine else opp, "by": (self.user or {}).get("username") if mine else (pl.get(opp) or {}).get("username"),
                    "state": "asked"}
        fcc = g.get("forceCountColor")
        return {"caps": caps, "undo": undo, "can_cancel": not g.get("gameEnded") and len(g.get("moves") or []) < 2,
                **self.emote_info(g),
                "force_count": not g.get("gameEnded") and bool(g.get("forceCountAvailable")) and (not fcc or color_name(fcc) == me)}

    def emote_info(self, g):
        """Emotes for a game against a person: what can be sent, and whether sending is open now."""
        ended = g.get("_endedAt")
        is_open = not g.get("_emoteOff") and (not g.get("gameEnded") or (ended is not None and time.time() < ended + EMOTE_AFTER_END))
        wait = max(0, math.ceil((g.get("_emoteAt") or 0) + EMOTE_COOLDOWN - time.time()))
        return {"emotes": [playgo_emote(e) for e in self.emote_wheel] if is_open else [], "emote_wait": wait,
                "emotes_off": bool(g.get("_emoteOff"))}

    def refresh_overview_soon(self):
        if self.user:
            asyncio.create_task(self.refresh_overview(delay=1))

    async def refresh_overview(self, delay=0, full=False):
        """full: also the player's game list and our sent challenges (Refresh, a new connection, else once a minute)."""
        if delay:
            await asyncio.sleep(delay)
        if not self.user:
            return
        ids = set()
        try:
            d = await self.rest("GET", "/me/active-game")
            self.note_list("/me/active-game", d)
            gid = d.get("gameId") or (d.get("game") or {}).get("gameId")
            if gid:
                ids.add(gid)
        except Exception as e:
            log.info("PlayGo me/active-game: %r", e)
        # what PlayGo's own web client loads: games where the opponent has moved (games from a challenge included) ...
        our_move = set()
        try:
            d = await self.rest("GET", "/me/correspondence-games")
            self.note_list("/me/correspondence-games", d)
            for it in d.get("games") or []:
                if isinstance(it, dict) and it.get("gameId"):
                    gid = str(it["gameId"])
                    ids.add(gid)
                    our_move.add(gid)
                    if isinstance(it.get("size"), int):
                        old = self.listed.get(gid) or {}
                        self.listed[gid] = dict(old, size=it["size"], opponent=it.get("fromDisplayName") or old.get("opponent"))
        except Exception as e:
            log.info("PlayGo me/correspondence-games: %r", e)
        # ... and the player's own game list, unfinished games (the app's "Currently Playing", whoever is to move)
        do_lists = full or time.time() - self.lists_at > 60
        if do_lists:
            self.lists_at = time.time()
            name = self.user.get("display") or self.user.get("username")
            if name:
                try:
                    d = await self.rest("GET", f"/users/{quote(name)}/games?limit=50")
                    gl = d.get("games")
                    self.note_list("/users/<you>/games", [
                        {"gameId": g.get("gameId"), "size": g.get("size"), "black": g.get("playerBlackName"), "white": g.get("playerWhiteName"),
                         "gameEnded": g.get("gameEnded"), "moves": len(g["moves"]) if isinstance(g.get("moves"), list) else g.get("moveCount")}
                        if isinstance(g, dict) else g for g in gl] if isinstance(gl, list) else d)
                    if isinstance(gl, list):
                        for v in self.listed.values():
                            v["active"] = False
                    for it in gl if isinstance(gl, list) else []:
                        if not isinstance(it, dict) or not it.get("gameId"):
                            continue
                        if it.get("gameEnded"):
                            # over on PlayGo but not here (an end we never got): read its result
                            had = self.games.get(str(it["gameId"]))
                            if had and not had.get("gameEnded"):
                                await self._fetch_quietly(str(it["gameId"]))
                            continue
                        color = "black" if self.is_me(it.get("playerBlackName")) else "white" if self.is_me(it.get("playerWhiteName")) else None
                        if not color:
                            continue
                        gid = str(it["gameId"])
                        ids.add(gid)
                        old = self.listed.get(gid) or {}
                        self.listed[gid] = dict(old, active=True, color=color,
                                                size=it["size"] if isinstance(it.get("size"), int) else old.get("size"),
                                                opponent=it.get("playerWhiteName") if color == "black" else it.get("playerBlackName"))
                except Exception as e:
                    log.info("PlayGo users/games: %r", e)
        # ... and our challenges accepted while we were away (not marked seen: that's the PlayGo app's own notice)
        try:
            d = await self.rest("GET", "/challenges/accepted")
            was = False
            for it in d.get("challenges") or []:
                if isinstance(it, dict) and it.get("gameId"):
                    ids.add(str(it["gameId"]))
                    was = self.sent_ch.pop(str(it["gameId"]), None) is not None or was
            if was:
                await self.hub.broadcast(self.seeks_msg())
        except Exception as e:
            log.info("PlayGo challenges/accepted: %r", e)
        if do_lists:      # (after the accepted ones: one accepted is gone from the sent list too)
            try:
                await self.load_sent()
            except Exception as e:
                log.info("PlayGo challenges/sent: %r", e)
        for gid in ids:
            self.log_mine(gid, "in PlayGo's list of our games")
            if gid not in self.games:
                self.watching.add(gid)
                try:
                    await self.connect_game(gid)
                except Exception:
                    pass
        games = []
        listed_active = {k for k, v in self.listed.items() if v.get("active")}
        for gid in ids | listed_active | {k for k, g in self.games.items() if self.my_color(g) and not g.get("gameEnded")}:
            g = self.games.get(gid)
            lst = self.listed.get(gid)
            if not g and lst and (lst.get("active") or gid in our_move):
                # PlayGo hasn't sent the game itself yet: a line from its lists, so the game is on Home anyway
                games.append({"server": self.name, "id": gid, "size": f"{lst['size']}x{lst['size']}" if lst.get("size") else "",
                              "opponent": lst.get("opponent"), "opponent_rank": "", "color": lst.get("color"),
                              "my_turn": gid in our_move, "phase": "play", "speed": "live", "moves": None})
                continue
            if not g or g.get("gameEnded"):
                continue
            n = self.norm(gid)
            me = n["me"]
            if not me:
                continue
            opp = n["white" if me == "black" else "black"]
            games.append({"server": self.name, "id": gid, "size": f"{n['width']}x{n['width']}", "opponent": opp["name"],
                          "opponent_rank": opp["rank"], "color": me, "my_turn": n["clock"]["to_move"] == me,
                          "phase": "play", "speed": "live", "moves": len(n["moves"])})
        if games != self.overview:
            self.overview = games
            await self.hub.broadcast({"ev": "games", "server": self.name, "games": games})

    def seeks_msg(self):
        out = []
        for gid, c in self.sent_ch.items():
            age = max(0, time.time() - c["at"]) if c.get("at") else None
            ago = "" if age is None else f"{max(1, round(age / 60))} min" if age < 3600 else f"{round(age / 3600)} h" if age < 172800 else f"{round(age / 86400)} days"
            when = (f"challenge sent {ago} ago — still open on PlayGo" if ago else "challenge sent — still open on PlayGo") if c.get("checked") else "challenge sent"
            out.append({"id": f"ch:{gid}", "user": f"Waiting for {c['to']} to answer…", "rank": "", "size": c["text"], "width": None,
                        "ranked": False, "handicap": 0, "rules": "", "speed": "live", "time": when, "mine": True, "name": ""})
        if self.seeking:
            out.append({"id": "seek", "user": "Searching for an opponent…", "rank": "", "size": self.seeking, "width": None,
                        "ranked": True, "handicap": 0, "rules": "", "speed": "live", "time": "automatch", "mine": True, "name": ""})
        return {"ev": "seeks", "server": self.name, "seeks": out}

    def bots_msg(self):
        return {"ev": "bots", "server": self.name,
                "bots": [{"id": r, "name": f"PlayGo AI {r}", "rank": r, "sizes": [9, 13, 19], "ranking": i}
                         for i, r in enumerate(BOT_RANKS)][::-1]}

    async def invite(self, name, m):
        """Challenge a player by their PlayGo name."""
        if not name:
            raise RuntimeError("Enter their PlayGo name")
        r = await self.rest("GET", f"/users/search?q={quote(name)}&limit=10")
        users = r.get("users") or []
        u = next((x for x in users if str(x.get("displayName")).lower() == name.lower()), None)
        if not u:
            raise RuntimeError(f"No PlayGo player called {name}" + (f" (did you mean {', '.join(x.get('displayName') for x in users[:3])}?)" if users else ""))
        if u.get("userId") == (self.user or {}).get("id"):
            raise RuntimeError("That's you")
        size = int(m.get("size", 19))
        tdef = TIMES.get(m.get("time", "live"), TIMES["live"])
        ini = int(m["main_time"]) if m.get("main_time") is not None else tdef[0]
        inc = int(m["increment"]) if m.get("increment") is not None else tdef[1]
        color = m.get("color", "automatic")
        if color not in ("black", "white"):
            color = "black" if int(time.time()) % 2 else "white"
        hc = int(m.get("handicap") or 0)
        body = {"targetUserId": u["userId"], "size": size, "initialTime": ini, "increment": inc, "challengerColor": color,
                "handicap": hc if hc > 1 else 0, "komi": float(m["komi"]) if m.get("komi") is not None else (0.5 if hc > 1 else 6.5)}
        d = await self.rest("POST", "/challenges/send", body)
        if d.get("gameId"):
            self.sent_ch[d["gameId"]] = {"to": u.get("displayName"), "text": self.challenge_text(body, color)}
        await self.hub.broadcast(self.seeks_msg())
        return {"status": "sent", "challenge_id": d.get("gameId")}

    # ---------- actions ----------
    async def act(self, op, m):
        if not self.connected and op not in ("watchlist",):
            raise RuntimeError(self.error or "PlayGo is not connected")
        if op in ("move", "pass", "resign", "challenge_bot", "create_seek", "cancel_seek", "accept_score", "accept_seek", "decline_invite",
                  "undo_request", "undo_accept", "undo_decline", "pause", "resume", "cancel_game", "force_count", "emote") and not self.user:
            raise RuntimeError("Save a PlayGo login first (Me → Manage logins)")
        gid = m.get("game_id")
        if op == "open":
            gid = str(gid)
            was_watching = gid in self.watching
            self.watching.add(gid)
            self.open_seq = getattr(self, "open_seq", 0) + 1
            seq = self.open_seq
            fut = asyncio.get_running_loop().create_future()
            self.waiters.setdefault(gid, []).append(fut)
            try:
                await self.connect_game(gid)
                await asyncio.wait_for(fut, 12)
            except Exception as e:
                if not was_watching and gid not in self.games:
                    self.watching.discard(gid)        # nothing else wanted it: don't keep asking for it
                if isinstance(e, asyncio.TimeoutError):
                    raise RuntimeError("PlayGo didn't send the game")
                raise
            finally:
                if fut in self.waiters.get(gid, []):
                    self.waiters[gid].remove(fut)
            if seq == self.open_seq:              # only the game opened last gets turn messages without an id
                for g in self.games.values():
                    g.pop("_open", None)
                self.games[gid]["_open"] = True
            return self.norm(gid)
        if op == "close":
            gid = str(gid)
            g = self.games.get(gid)
            if g and not (self.my_color(g) and not g.get("gameEnded")):
                self.watching.discard(gid)
                try:
                    await self.send({"action": "unsubscribeFromGames", "gameIds": [gid]})
                except Exception:
                    pass
            return None
        if op in ("move", "pass"):
            gid = str(gid)
            g = self.games.get(gid) or {}
            me = self.my_color(g)
            x, y = (int(m["x"]), int(m["y"])) if op == "move" else (-1, -1)
            now = int(time.time() * 1000)
            await self.send({"action": "playMove", "method": "game.playMove", "gameId": gid, "x": x, "y": y,
                             "color": 1 if me == "black" else 2, "userId": self.user["id"], "idToken": self.id_token,
                             "moveSubmittedAt": now,
                             "clientElapsed": int(max(0, time.time() - g.get("_recv", time.time())) * 1000)})
            return None
        if op == "resign":
            rg = self.games.get(str(gid))
            await self.send({"action": "resign", "gameId": str(gid)})
            if rg is not None:
                rg["_resigned"] = self.my_color(rg)     # so the end reads "W+Resign" when PlayGo gives no reason
            asyncio.create_task(self.after_resign(str(gid)))
            return None
        if op in ("mark_dead", "accept_score", "reject_score"):
            raise RuntimeError("PlayGo scores games automatically")
        if op == "games":
            await self.refresh_overview(full=True)
            return self.overview
        if op == "seeks":
            return self.seeks_msg()["seeks"]
        if op == "bots":
            return self.bots_msg()["bots"]
        if op == "challenge_bot":
            rank = str(m.get("bot_id") or "10k")
            color = m.get("color", "automatic")
            if color not in ("black", "white"):
                color = "black" if int(time.time()) % 2 else "white"
            size = int(m.get("size", 19))
            body = {"size": size, "botRank": rank, "playerColor": color, "komi": 6.5 if size >= 13 else 5.5}
            d = await self.rest("POST", "/games/create-bot", body)
            gid = d.get("gameId")
            if gid:
                self.log_mine(gid, "game with PlayGo's AI")
                self.watching.add(gid)
                try:
                    await self.connect_game(gid)
                except Exception as e:      # the game exists: return it; opening it again subscribes
                    log.info("PlayGo: created %s but couldn't subscribe yet: %r", gid, e)
                self.refresh_overview_soon()
            return {"game_id": gid}
        if op == "undo_request":
            gid = str(gid)
            g = self.games.get(gid) or {}
            if not g.get("isFriendGame"):
                raise RuntimeError("PlayGo allows undo only in games from a challenge")
            if g.get("pendingUndo"):
                raise RuntimeError("There's already an undo request open")
            if self.undo_blocked(g):
                raise RuntimeError(f"Your opponent declined — PlayGo lets you ask again in {int(g['_undoDeclined']['until'] - time.time()) + 1} s")
            mv, c = g.get("moves") or [], 1 if self.my_color(g) == "black" else 2
            # like PlayGo's own button: back to before your last move (it must be one of the last two)
            target = next((i for i in range(len(mv) - 1, max(len(mv) - 3, -1), -1) if mv[i].get("color") == c), -1)
            if target < 0:
                raise RuntimeError("You have no move to take back")
            await self.send({"action": "requestUndo", "gameId": gid, "targetMoveNumber": target})
            return None
        if op in ("undo_accept", "undo_decline"):
            gid = str(gid)
            if not (self.games.get(gid) or {}).get("pendingUndo"):
                raise RuntimeError("No undo request to answer")
            await self.send({"action": "respondUndo", "gameId": gid, "accept": op == "undo_accept"})
            return None
        if op in ("pause", "resume"):
            await self.send({"action": "pauseGame" if op == "pause" else "resumeGame", "gameId": str(gid)})
            return None
        if op == "cancel_game":
            await self.send({"action": "abort", "gameId": str(gid)})
            return None
        if op == "force_count":
            await self.send({"action": "forceCount", "gameId": str(gid)})
            return None
        if op == "emote":
            g = self.games.get(str(gid))
            if not g or not self.my_color(g):
                raise RuntimeError("You can only send emotes in your own games")
            info = self.emote_info(g)
            if info["emotes_off"]:
                raise RuntimeError("Emotes are turned off in this game")
            if not info["emotes"]:
                raise RuntimeError("The game is over")
            if str(m.get("emote")) not in self.emote_wheel:
                raise RuntimeError("That emote isn't on your PlayGo emote wheel")
            if info["emote_wait"] > 0:
                raise RuntimeError(f"PlayGo allows one emote every {EMOTE_COOLDOWN} s — wait {info['emote_wait']} s")
            g["_emoteAt"] = time.time()
            await self.send({"action": "emote", "gameId": str(gid), "emoteId": str(m.get("emote"))})
            return None
        if op == "decline_invite":
            cid = str(m.get("challenge_id"))
            self.received.pop(cid, None)
            try:
                await self.rest("POST", "/challenges/decline", {"gameId": cid})
            except RuntimeError as e:
                if "not_found" not in str(e) and "not_pending" not in str(e):
                    raise
            await self.hub.broadcast(self.seeks_msg())
            return None
        if op == "create_seek" and m.get("opponent"):
            return await self.invite(str(m["opponent"]).strip(), m)
        if op == "create_seek":
            size = int(m.get("size", 19))
            ini, inc = TIMES.get(m.get("time", "live"), TIMES["live"])
            body = {"rank": (self.user or {}).get("rank") or "10k", "size": size, "initialTime": ini, "increment": inc}
            attempt = self.seek_attempt = object()
            d = await self.rest("POST", "/matchmaking/join", body)
            if self.seek_attempt is not attempt:
                return {"status": "matched"}      # PlayGo already found a game while this request was out
            self.seeking = f"{size}×{size}, {ini // 60 or ini}{'m' if ini >= 60 else 's'} +{inc}s"
            await self.hub.broadcast(self.seeks_msg())
            return {"status": d.get("status")}
        if op == "cancel_seek" and str(m.get("challenge_id") or "").startswith("ch:"):
            cid = str(m["challenge_id"])[3:]
            await self.rest("POST", "/challenges/revoke", {"gameId": cid})
            self.sent_ch.pop(cid, None)
            await self.hub.broadcast(self.seeks_msg())
            return None
        if op == "cancel_seek":
            await self.rest("POST", "/matchmaking/cancel", {})   # on failure the search stays visible to retry
            self.seeking = None
            await self.hub.broadcast(self.seeks_msg())
            return None
        if op == "accept_seek":
            cid = str(m.get("challenge_id") or "")
            if cid not in self.received:
                raise RuntimeError("That challenge isn't open any more")
            self.received.pop(cid)
            await self.hub.broadcast(self.seeks_msg())
            try:
                d = await self.rest("POST", "/challenges/accept", {"gameId": cid})
            except RuntimeError as e:
                raise RuntimeError(err_words(str(e).replace("PlayGo: ", "")))
            game = d.get("gameId") or cid
            self.log_mine(game, "we accepted a challenge")
            self.watching.add(game)
            await self.connect_game(game)
            self.refresh_overview_soon()
            return {"game_id": game}
        if op == "watchlist":
            if int(m.get("from", 0)) > 0:
                return {"total": 0, "games": []}
            raw, page = [], 1
            while page <= 6:
                d = await self.rest("GET", f"/spectate?page={page}", auth=False)
                raw += d.get("games", [])
                if page >= (d.get("totalPages") or 1):
                    break
                page += 1
            out = []
            size = str(m.get("size", "all"))
            for g in raw:
                sz = f"{g.get('size')}x{g.get('size')}"
                if size == "other":
                    if g.get("size") in (9, 13, 19):
                        continue
                elif size != "all" and sz != size:
                    continue
                be, we = g.get("playerBlackElo") or 0, g.get("playerWhiteElo") or 0
                ini = g.get("initialTime") or 0
                out.append({"id": g["gameId"], "size": sz, "moves": len(g.get("moves") or []), "_e": max(be, we),
                            "black": {"name": g.get("playerBlackName"), "rank": f"Elo {be}" if be else ""},
                            "white": {"name": g.get("playerWhiteName"), "rank": f"Elo {we}" if we else ""},
                            "bot": False, "ranked": True, "handicap": 0,
                            "stage": (f"{ini // 60}m +{g.get('increment')}s" if ini >= 60 else f"{ini}s +{g.get('increment')}s") if ini else ""})
            out.sort(key=lambda x: -x.pop("_e"))
            return {"total": len(out), "games": out}
        raise RuntimeError(f"{op} isn't available on PlayGo")


def pick_stats(d, out):
    """Copy rank / rating / win-loss style fields out of an account record (field names vary by server)."""
    import re as _re
    if not isinstance(d, dict):
        return out
    for k, v in d.items():
        if isinstance(v, dict):
            pick_stats(v, out)
            continue
        if isinstance(v, (list, tuple, bool)) or v in (None, ""):
            continue
        kl = k.lower()
        if kl in SKIP:
            continue
        if not _re.search(r"rank|rating|elo|win|los|lost|games|played|draw", kl):
            continue
        if kl in ("rank", "rankname", "rank_name") and not out.get("rank"):
            out["rank"] = str(v)
        elif kl in ("rating", "elo", "rating2") and not out.get("rating"):
            out["rating"] = str(round(v) if isinstance(v, float) else v)
        elif kl in ("wins", "won", "games_won", "gameswon") and out.get("wins") is None:
            out["wins"] = v
        elif kl in ("losses", "lost", "games_lost", "gameslost") and out.get("losses") is None:
            out["losses"] = v
        else:
            out.setdefault("extra", []).append([LABELS.get(kl, k), str(v)])
    return out


LABELS = {"games_running": "Games running", "games_finished": "Games finished", "games_rated": "Rated games",
          "elo9": "9×9 rating", "elo13": "13×13 rating", "elo19": "19×19 rating", "rating_status": "Rating status"}
SKIP = {"hero_games_next", "diff_opps_games_all", "games_mpg", "elogamepuzzleprovisional"}


def playgo_rank(elo):
    """PlayGo's own Elo -> rank conversion (from its web app): 100 Elo per stone, 3100+ is dan."""
    n = max(100, min(3900, round(elo)))
    return f"{min(9, (n - 3100) // 100 + 1)}d" if n >= 3100 else f"{max(1, min(30, 30 - (n - 100) // 100))}k"

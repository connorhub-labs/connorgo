"""KGS adapter for ConnorGo, using the KGS JSON protocol (https://www.gokgs.com/json/).

One long-poll GET is kept open at all times; upstream messages are POSTed. Games are SGF trees that change
through sgfEvents; the main line is the path from the root to the ACTIVATED node.
KGS has no guest access over JSON, so an account is needed (saved from the Me tab).
"""
import asyncio, json, logging, time

import aiohttp

log = logging.getLogger("goclient.kgs")
URL = "https://www.gokgs.com/json/access"


class Tree:
    """Minimal KGS SGF tree: nodes with props, parent links and the active node."""

    def __init__(self):
        self.props = {}      # nodeId -> list of props
        self.parent = {}     # nodeId -> parentId
        self.root = None
        self.active = None

    def apply(self, events):
        for e in events or []:
            nid = e.get("nodeId")
            if self.root is None:
                self.root = nid
            ty = e.get("type")
            p = self.props.setdefault(nid, [])
            if ty == "PROP_ADDED":
                p.append(e["prop"])
            elif ty == "PROP_GROUP_ADDED":
                p.extend(e.get("props") or [])
            elif ty in ("PROP_REMOVED", "PROP_GROUP_REMOVED"):
                rm = [e["prop"]] if ty == "PROP_REMOVED" else (e.get("props") or [])
                for r in rm:
                    for i, q in enumerate(p):
                        if q.get("name") == r.get("name") and q.get("loc") == r.get("loc"):
                            p.pop(i)
                            break
            elif ty == "PROP_CHANGED":
                r = e["prop"]
                for i, q in enumerate(p):
                    if q.get("name") == r.get("name") and (q.get("loc") == r.get("loc") or "loc" not in r):
                        p[i] = r
                        break
                else:
                    p.append(r)
            elif ty == "CHILD_ADDED":
                self.parent[e["childNodeId"]] = nid
                self.props.setdefault(e["childNodeId"], [])
            elif ty == "ACTIVATED":
                self.active = nid

    def path(self):
        n = self.active if self.active is not None else self.root
        out = []
        seen = set()
        while n is not None and n not in seen:
            seen.add(n)
            out.append(n)
            n = self.parent.get(n)
        return list(reversed(out))

    def find(self, name):
        for nid in self.path():
            for q in self.props.get(nid, []):
                if q.get("name") == name:
                    return q
        return None


def is_bot(u):
    u = u or {}
    return u.get("authLevel") == "robot_ranked" or "r" in (u.get("flags") or "") or "bot" in (u.get("name") or "").lower()


def loc_xy(loc):
    if not isinstance(loc, dict):
        return -1, -1
    return loc.get("x", -1), loc.get("y", -1)


class KGS:
    name = "kgs"
    label = "KGS"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.session = None
        self.connected = False
        self.user = None
        self.error = None
        self.games = {}        # channelId -> {"tree", "summary", "state", "players"}
        self.watching = set()
        self.actives = {}      # channelId -> game channel (global ACTIVES list)
        self.rejoining = set()  # our games we asked to join again after signing in
        self.challenges = {}   # channelId -> challenge channel (global CHALLENGES list)
        self.fan_games = {}    # channelId -> game channel (global FANS list: games of players we follow)
        self.list_channels = {}
        self.rooms = {}        # channelId -> name
        self.room_id = None    # room we post challenges in
        self.my_challenge = None
        self.pending_accept = {}   # challenge channelId -> future (game channelId)
        self.waiters = {}          # message type -> [futures]   (one-off requests like the game archive)
        self.archive = {}          # history id -> archive game summary
        self.overview = []
        self.kick = asyncio.Event()

    def status(self):
        return {"label": self.label, "connected": self.connected, "user": self.user,
                "error": self.error, "signed_in": bool(self.user)}

    async def relogin(self):
        self.kick.set()
        if self.connected and self.session:
            try:
                await self.post({"type": "LOGOUT"})
            except Exception:
                pass

    async def start(self):
        asyncio.create_task(self.run())

    async def history(self):
        if not self.user:
            return []
        loop = asyncio.get_running_loop()
        futs = {t: loop.create_future() for t in ("ARCHIVE_JOIN", "ARCHIVE_NONEXISTANT", "ARCHIVE_JOIN_FAILED")}
        for t, f in futs.items():
            self.waiters.setdefault(t, []).append(f)
        try:
            await self.post({"type": "JOIN_ARCHIVE_REQUEST", "name": self.user["username"]})
            done, _ = await asyncio.wait(futs.values(), timeout=15, return_when=asyncio.FIRST_COMPLETED)
        finally:
            for t, f in futs.items():
                if f in self.waiters.get(t, []):
                    self.waiters[t].remove(f)
        if not done:
            raise RuntimeError("KGS didn't send the game archive")
        m = done.pop().result()
        if m.get("type") != "ARCHIVE_JOIN":
            return []
        if m.get("channelId") is not None:
            asyncio.create_task(self.post({"type": "UNJOIN_REQUEST", "channelId": m["channelId"]}))
        me_name = self.user["username"].lower()
        out = []
        for g in m.get("games", []):
            if g.get("inPlay"):
                continue
            # an unfinished game KGS dropped (score "UNFINISHED") didn't end: not a Completed row (as kgs.ts)
            sc = g.get("score")
            if not isinstance(sc, (int, float)) and "UNFINISHED" in str(sc or "").upper():
                continue
            pl = g.get("players") or {}
            w, b = (pl.get("white") or {}), (pl.get("black") or {})
            if not w.get("name") or not b.get("name"):
                continue                       # reviews, demos, rengo
            me = "white" if w.get("name", "").lower() == me_name else "black" if b.get("name", "").lower() == me_name else None
            if not me:
                continue
            opp = b if me == "white" else w
            score = g.get("score")
            winner, outcome = None, ""
            if isinstance(score, (int, float)):
                winner = "black" if score > 0 else "white" if score < 0 else None
                outcome = f"{abs(score):g} points" if score else "Jigo"
            elif isinstance(score, str):
                s = score.upper()
                winner = "black" if s.startswith("B+") else "white" if s.startswith("W+") else None
                outcome = {"RESIGN": "Resignation", "TIME": "Time", "FORFEIT": "Forfeit"}.get(s[2:], s.title())
            ts = g.get("timestamp") or ""
            hid = f"{ts}|{w.get('name')}|{b.get('name')}"
            self.archive[hid] = g
            out.append({"server": self.name, "id": hid, "ended": ts[:19].replace("T", " "), "t": None, "color": me,
                        "opponent": opp.get("name"), "opponent_rank": opp.get("rank", ""),
                        "result": "won" if winner == me else "lost" if winner else "",
                        "outcome": __import__("sgf").result_code(winner, outcome),          # "W+Resign", "B+12.5" (as kgs.ts)
                        "size": f"{g.get('size', 19)}x{g.get('size', 19)}", "moves": None,
                        "ranked": g.get("gameType") == "ranked", "speed": "", "name": g.get("gameType"), "utc": True})
        out.sort(key=lambda x: x["ended"], reverse=True)
        return out

    async def profile(self):
        r = (self.user or {}).get("rank")
        name = self.user["username"]
        return {"rank": r if r and r != "?" else "unranked (KGS shows ?)",
                "url": f"https://www.gokgs.com/gameArchives.jsp?user={name}"}

    async def history_game(self, gid):
        import sgf, datetime
        if "|" not in str(gid):
            return None  # a live channel id from the game log, not an archive entry
        ts, w, b = str(gid).split("|", 2)
        d = datetime.datetime.strptime(ts[:19], "%Y-%m-%dT%H:%M:%S")
        base = f"https://files.gokgs.com/games/{d.year}/{d.month}/{d.day}/{w}-{b}"
        try:
            rev = int((self.archive.get(str(gid)) or {}).get("revision") or 0)
        except (TypeError, ValueError):
            rev = 0
        if rev > 1:                       # KGS numbers repeat games -2, -3...: open this one, not the first
            async with self.session.get(f"{base}-{rev}.sgf") as r:
                if r.status == 200:
                    return sgf.to_snapshot(await r.text(), self.name, gid, (self.user or {}).get("username"),
                                           f"{base}-{rev}.sgf")
        for suffix in ("", "-2", "-3", "-4", "-5"):
            async with self.session.get(base + suffix + ".sgf") as r:
                if r.status != 200:
                    break
                text = await r.text()
            # (several games with the same opponent on one day are -2, -3...: this returns the first one)
            return sgf.to_snapshot(text, self.name, gid, (self.user or {}).get("username"), base + suffix + ".sgf")
        raise RuntimeError("KGS archive file not found")

    async def post(self, msg):
        if isinstance(msg, dict) and msg.get("channelId") is not None:
            self.hub.gamelog.raw(self.name, msg["channelId"], "out", msg=msg)
        for attempt in (1, 2, 3):
            try:
                async with self.session.post(URL, data=json.dumps(msg),
                                             headers={"Content-Type": "application/json;charset=UTF-8"}) as r:
                    if r.status != 200:
                        body = await r.text()
                        import re as _re
                        mm = _re.search(r"Message</b> (.*?)</p>", body)
                        raise RuntimeError(f"KGS said {r.status}: {(mm.group(1) if mm else body[:200])}")
                    return
            except (aiohttp.ServerDisconnectedError, aiohttp.ClientOSError) as e:
                # a kept-alive connection KGS had already closed: try again on a fresh one
                log.info("KGS post %s attempt %d: %r", msg.get("type"), attempt, e)
                if attempt == 3:
                    raise
                await asyncio.sleep(0.3)

    async def run(self):
        backoff = 5
        while True:
            cred = self.read_cred(self.name)
            if not cred:
                self.error = "no KGS login saved yet"
                self.connected = False
                self.kick.clear()
                try:
                    await asyncio.wait_for(self.kick.wait(), 30)
                except asyncio.TimeoutError:
                    pass
                continue
            try:
                self.session = aiohttp.ClientSession()
                self.games.clear(); self.actives.clear(); self.challenges.clear(); self.rejoining.clear()
                self.fan_games.clear()
                self.room_id, self.my_challenge = None, None    # room membership and challenges end with a session
                # no timer keeps the account awake: KGS's idle sign-out is the server's rule (IDLE_WARNING asks the person)
                try:
                    await self.post({"type": "LOGIN", "name": cred[0], "password": cred[1], "locale": "en_US"})
                except Exception:
                    await self.session.close()
                    raise
                try:
                    while True:
                        async with self.session.get(URL, timeout=aiohttp.ClientTimeout(total=90)) as r:
                            if r.status != 200:
                                break
                            txt = await r.text()
                        d = json.loads(txt) if txt.strip() else {}
                        stop = False
                        for m in d.get("messages", []):
                            try:
                                if await self.on_message(m) == "logout":
                                    stop = True
                            except Exception:
                                log.exception("KGS message %s", m.get("type"))
                        if stop:
                            break
                finally:
                    await self.session.close()
            except Exception as e:
                log.warning("KGS connection: %r", e)
                self.error = f"connection: {e!r}"[:200]
            was = self.connected
            self.connected = False
            self.user = None
            if was:
                await self.hub.broadcast(self.hub.status())
            if getattr(self, "displaced", False):
                # wait for the person to ask (saving the login calls relogin), not a timer
                self.displaced = False
                self.kick.clear()
                await self.kick.wait()
                continue
            if getattr(self, "kept_out", False):
                # KGS's admins blocked this account: never try again by itself, only when the login is saved again
                self.kept_out = False
                self.kick.clear()
                await self.kick.wait()
                continue
            if getattr(self, "login_failed", False):
                # don't hammer KGS with a bad password; wait for the login file to change
                self.login_failed = False
                cred = self.read_cred(self.name)
                for _ in range(120):
                    await asyncio.sleep(10)
                    if self.read_cred(self.name) != cred:
                        break
                continue
            self.kick.clear()
            try:
                await asyncio.wait_for(self.kick.wait(), backoff)
                backoff = 5
            except asyncio.TimeoutError:
                backoff = min(backoff * 2, 300)

    # ---------- incoming ----------
    async def on_message(self, m):
        ty = m.get("type")
        cid = m.get("channelId")
        if cid is not None and self.hub.gamelog.is_mine(self.name, cid):
            self.hub.gamelog.raw(self.name, cid, "in", msg=m)
        if ty in self.waiters:
            for fut in self.waiters.pop(ty):
                if not fut.done():
                    fut.set_result(m)
        if cid in self.pending_accept or ty.startswith("CHALLENGE") or ty in ("GAME_NOTIFY", "JOIN_COMPLETE", "PRIVATE_KEEP_OUT"):
            log.info("KGS %s %s", ty, json.dumps(m)[:700])
        if ty == "LOGIN_SUCCESS":
            you = m.get("you") or {}
            self.user = {"id": you.get("name"), "username": you.get("name"), "rank": you.get("rank")}
            self.connected, self.error = True, None
            rooms = [r["channelId"] for r in m.get("rooms", []) if r.get("category") == "MAIN"]
            if rooms:
                await self.post({"type": "ROOM_NAMES_REQUEST", "rooms": rooms})
            await self.post({"type": "GLOBAL_LIST_JOIN_REQUEST", "list": "ACTIVES"})
            await self.post({"type": "GLOBAL_LIST_JOIN_REQUEST", "list": "CHALLENGES"})
            await self.post({"type": "GLOBAL_LIST_JOIN_REQUEST", "list": "FANS"})    # games of players we follow, for Watch
            await self.hub.broadcast(self.hub.status())
        elif ty in ("LOGIN_FAILED_NO_SUCH_USER", "LOGIN_FAILED_BAD_PASSWORD"):
            self.error = "KGS login failed: " + ("no such user" if "USER" in ty else "wrong password")
            self.user = None
            self.login_failed = True
            await self.hub.broadcast(self.hub.status())
            return "logout"
        elif ty == "LOGIN_FAILED_KEEP_OUT":
            # an admin blocked this account: say so with KGS's reason, and don't keep trying
            why = str(m.get("text") or "").strip()[:160]
            self.error = (f"KGS has blocked this account from signing in: {why}" if why
                          else "KGS has blocked this account from signing in")
            self.user = None
            self.kept_out = True
            await self.hub.broadcast(self.hub.status())
            return "logout"
        elif ty == "IDLE_WARNING":
            # KGS will sign us out in 10 minutes for doing nothing: ask the person (the page's "Stay signed in")
            await self.hub.broadcast({"ev": "idle_warning", "server": self.name, "minutes": 10})
        elif ty in ("LOGOUT", "RECONNECT"):
            if m.get("text"):
                self.error = m["text"][:200]
            if ty == "RECONNECT":
                # another client signed in with this account; signing in again would throw that one off
                self.displaced = True
                self.error = ("Signed in to KGS somewhere else, so ConnorGo stepped aside. "
                              "To use KGS here again, save the KGS login again under Me → Manage logins.")
            return "logout"
        elif ty == "ROOM_NAMES":
            for r in m.get("rooms", []):
                self.rooms[r["channelId"]] = r.get("name")
            if self.room_id is None:
                for rid, nm in self.rooms.items():
                    if nm and "english" in nm.lower():
                        self.room_id = rid
                if self.room_id is None and self.rooms:
                    self.room_id = next(iter(self.rooms))
                await self.post({"type": "JOIN_REQUEST", "channelId": self.room_id})
        elif ty == "GLOBAL_GAMES_JOIN":
            kind = m.get("containerType")
            self.list_channels[cid] = kind
            target = self.list_of(kind)
            if target is not None:
                for g in m.get("games", []):
                    target[g["channelId"]] = g
                if kind == "ACTIVES":
                    await self.rejoin_mine(m.get("games", []))
                if kind == "CHALLENGES":
                    await self.hub.broadcast(self.seeks_msg())
                    await self.hub.broadcast(self.bots_msg())
        elif ty == "GAME_LIST":
            kind = self.list_channels.get(cid)
            target = self.list_of(kind)
            for g in m.get("games", []):
                if target is not None:
                    target[g["channelId"]] = g
                if g["channelId"] in self.games:
                    self.games[g["channelId"]]["summary"].update(g)
            # our own games: the active list only has some of KGS's games, so one of ours that's still going is
            # found in its room's list
            if kind == "ACTIVES" or target is None:
                await self.rejoin_mine([g for g in m.get("games", []) if g.get("gameType") != "challenge"])
            if kind == "CHALLENGES":
                await self.hub.broadcast(self.seeks_msg())
        elif ty == "GAME_CONTAINER_REMOVE_GAME":
            kind = self.list_channels.get(cid)
            gid = m.get("gameId")
            if kind == "ACTIVES":
                self.actives.pop(gid, None)
            elif kind == "FANS":
                self.fan_games.pop(gid, None)
            elif kind == "CHALLENGES":
                if self.challenges.pop(gid, None) is not None:
                    await self.hub.broadcast(self.seeks_msg())
        elif ty == "GAME_JOIN":
            g = self.games.setdefault(cid, {"tree": Tree(), "summary": {}, "state": {}})
            g["tree"] = Tree()
            g["tree"].apply(m.get("sgfEvents"))
            gs = m.get("gameSummary") or {}
            g["summary"].update({"players": gs.get("players") or {}, "gameType": gs.get("gameType")})
            if cid in self.actives:
                g["summary"].update(self.actives[cid])
            g["joined_at"] = time.time()
            if isinstance(m.get("users"), list):     # a player not among the channel's users has left (as kgs.ts)
                here = {str(u.get("name") if isinstance(u, dict) else u) for u in m["users"]}
                pl = gs.get("players") or {}
                g["away"] = {n for n in (str((pl.get(r) or {}).get("name") or "") for r in ("black", "white")) if n and n not in here}
            self.update_state(g, m)
            await self.game_changed(cid, full=True)
            self.refresh_overview()
        elif ty in ("USER_REMOVED", "USER_ADDED") and cid in self.games:
            # a player left the game's channel (disconnected, closed the game) or came back (as kgs.ts)
            g, name = self.games[cid], str((m.get("user") or {}).get("name") or "")
            pl = g["summary"].get("players") or {}
            if name and name != (self.user or {}).get("username") and any((pl.get(r) or {}).get("name") == name for r in ("black", "white")):
                away, told = g.setdefault("away", set()), g.setdefault("told_away", set())
                was = name in away
                (away.add if ty == "USER_REMOVED" else away.discard)(name)
                if was != (name in away) and self.phase(g) != "finished":
                    await self.game_changed(cid, full=True)
                    # only real changes once the game has settled; "is back" only after "left" was said (as kgs.ts)
                    settled = time.time() - g.get("joined_at", 0) >= 5
                    if ty == "USER_REMOVED" and settled:
                        told.add(name)
                    say = settled if ty == "USER_REMOVED" else (name in told)
                    if ty == "USER_ADDED":
                        told.discard(name)
                    if say:
                        await self.hub.broadcast({"ev": "notice", "server": self.name,
                                                  "text": f"{name} left your KGS game" if ty == "USER_REMOVED" else f"{name} is back in your KGS game"})
        elif ty == "GAME_UPDATE" and cid in self.games:
            before = self.moves(cid)
            self.games[cid]["tree"].apply(m.get("sgfEvents"))
            mv = self.moves(cid)
            if len(mv) == len(before) + 1 and mv[:-1] == before:
                await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": cid,
                                          "x": mv[-1][0], "y": mv[-1][1]})
                await self.hub.broadcast({"ev": "removed", "server": self.name, "game_id": cid,
                                          "removed": self.dead(cid)})
            else:
                await self.game_changed(cid, full=True)
            self.refresh_overview()
        elif ty == "GAME_STATE" and cid in self.games:
            g = self.games[cid]
            old_phase = self.phase(g)
            was_halted = bool(g["state"].get("adjourned") or g["state"].get("paused"))
            done_sent = lambda: (bool(g["state"].get("whiteDoneSent")), bool(g["state"].get("blackDoneSent")))
            old_sent = done_sent()
            self.update_state(g, m)
            halted = bool(g["state"].get("adjourned") or g["state"].get("paused"))
            # (an accepted score, or KGS clearing it after a re-mark: the view's "You accepted" changes)
            if self.phase(g) != old_phase or halted != was_halted or done_sent() != old_sent:
                await self.game_changed(cid, full=True)
            else:
                await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": cid,
                                          "clock": self.clock(cid)})
            self.refresh_overview()
        elif ty == "GAME_OVER" and cid in self.games:
            self.games[cid]["state"]["over"] = True
            self.games[cid]["score"] = m.get("score")
            await self.game_changed(cid, full=True)
            self.refresh_overview()
        elif ty == "GAME_TIME_EXPIRED":
            await self.post({"type": "GAME_TIME_EXPIRED", "channelId": cid})
        elif ty == "CHALLENGE_JOIN":
            self.challenges.setdefault(cid, {}).update(m.get("gameSummary") or {})
            fut = self.pending_accept.get(cid)
            if fut and not fut.done():
                prop = (self.challenges.get(cid) or {}).get("initialProposal") or m.get("initialProposal")
                if not prop:
                    fut.set_exception(RuntimeError("challenge has no proposal"))
                else:
                    log.info("KGS submitting %s", json.dumps(self.fill_me(prop)))
                    await self.post(dict({"type": "CHALLENGE_SUBMIT", "channelId": cid}, **self.fill_me(prop)))
        elif ty == "CHALLENGE_CREATED" and m.get("callbackKey") == getattr(self, "create_key", None):
            self.my_challenge = (m.get("game") or {}).get("channelId")
            log.info("KGS our challenge is channel %s", self.my_challenge)
        elif ty == "CHALLENGE_SUBMIT" and cid == self.my_challenge:
            # someone answered our open game: offer them the game as proposed (KGS then asks them to accept)
            prop = m.get("proposal") or {}
            await self.post(dict({"type": "CHALLENGE_PROPOSAL", "channelId": cid}, **upstream(prop)))
            await self.hub.broadcast({"ev": "notice", "server": self.name,
                                      "text": f"{(m.get('user') or {}).get('name')} answered your KGS game — starting"})
        elif ty == "CHALLENGE_PROPOSAL" and cid in self.pending_accept:
            # the owner offered us their final proposal: accept it
            await self.post(dict({"type": "CHALLENGE_ACCEPT", "channelId": cid}, **upstream(m.get("proposal") or {})))
        elif ty == "CHALLENGE_DECLINE":
            fut = self.pending_accept.pop(cid, None)
            if fut and not fut.done():
                fut.set_exception(RuntimeError("the challenge owner declined"))
        elif ty == "CHALLENGE_FINAL":
            gid = m.get("gameChannelId")
            fut = self.pending_accept.pop(cid, None)
            if fut and not fut.done():
                fut.set_result(gid)
            if cid == self.my_challenge:
                self.my_challenge = None
            if gid:
                self.watching.add(gid)
            self.refresh_overview()
        elif ty in ("UNJOIN", "CLOSE"):
            if cid in self.games and cid not in self.watching:
                self.games.pop(cid, None)

    def list_of(self, kind):
        """The global game list kept for a list channel's kind."""
        return {"ACTIVES": self.actives, "CHALLENGES": self.challenges, "FANS": self.fan_games}.get(kind)

    def update_state(self, g, m):
        st = g["state"]
        for k in ("actions", "clocks", "doneId", "whiteDoneSent", "blackDoneSent", "over", "adjourned", "paused", "score"):
            if k in m:
                st[k] = m[k]
        if m.get("type") in ("GAME_STATE", "GAME_JOIN"):
            # a full state: KGS leaves a flag out when it's false, so a missing flag has cleared (an adjourned
            # game that's running again, a pause that's over). "over" stays: a finished game doesn't start again.
            for k in ("adjourned", "paused", "whiteDoneSent", "blackDoneSent"):
                st[k] = bool(m.get(k))
        if "score" in m:
            g["score"] = m["score"]

    # ---------- normalising ----------
    def phase(self, g):
        st = g["state"]
        if st.get("over") or g.get("score") is not None:
            return "finished"
        if any(a.get("action") == "SCORE" for a in st.get("actions") or []):
            return "stone removal"
        return "play"

    def moves(self, cid):
        t = self.games[cid]["tree"]
        out = []
        for nid in t.path():
            for q in t.props.get(nid, []):
                if q.get("name") == "MOVE":
                    out.append(list(loc_xy(q.get("loc"))) + [q.get("color")])
        return out

    def dead(self, cid):
        t = self.games[cid]["tree"]
        path = t.path()
        if not path:
            return []
        return [list(loc_xy(q.get("loc"))) for q in t.props.get(path[-1], []) if q.get("name") == "DEAD"]

    async def rejoin_mine(self, games):
        """Our unfinished games in KGS's active list that we haven't joined (after a restart): join them."""
        for g in games:
            cid = g.get("channelId")
            if not cid or g.get("over") or cid in self.games or cid in self.rejoining or not self.me_role(g.get("players")):
                continue
            self.rejoining.add(cid)
            self.watching.add(cid)
            log.info("KGS rejoining our game %s", cid)
            await self.post({"type": "JOIN_REQUEST", "channelId": cid})

    def me_role(self, players):
        if not self.user:
            return None
        for role, u in (players or {}).items():
            if (u or {}).get("name") == self.user["username"] and role in ("black", "white"):
                return role
        return None

    def to_move(self, g):
        players = g["summary"].get("players") or {}
        for a in g["state"].get("actions") or []:
            if a.get("action") == "MOVE":
                nm = (a.get("user") or {}).get("name")
                for role, u in players.items():
                    if (u or {}).get("name") == nm and role in ("black", "white"):
                        return role
        for role, c in (g["state"].get("clocks") or {}).items():
            if c.get("running"):
                return role
        return None

    def clock(self, cid):
        g = self.games[cid]
        rules = self.rules(cid)
        def side(c):
            c = c or {}
            per = c.get("periodsLeft")
            # KGS sends periodsLeft 0 (or nothing) while main time lasts; in byo-yomi it counts down from the full number
            if not per and rules.get("timeSystem") == "byo_yomi" and (c.get("time") or 0) > 0:
                per = rules.get("byoYomiPeriods", 0)
            pt = rules.get("byoYomiTime", 0) if per else 0
            # a timed game's clock with nothing left (after a loss on time) ran out: 0:00, not "No time limit" (as kgs.ts)
            if rules.get("timeSystem") not in (None, "none") and (c.get("time") or 0) <= 0 and not per:
                return {"main": 0, "periods": 0, "period_time": rules.get("byoYomiTime", 0), "out": True}
            return {"main": c.get("time", 0), "periods": per or 0, "period_time": pt}
        cl = g["state"].get("clocks") or {}
        if not cl:
            return {"to_move": self.to_move(g), "black": None, "white": None, "elapsed": 0}
        running = any(c.get("running") for c in cl.values())
        stopped = bool(self.opp_away(g)) and not running     # the opponent out, KGS's clocks stopped (as kgs.ts)
        return {"to_move": self.to_move(g), "black": side(cl.get("black")), "white": side(cl.get("white")),
                "elapsed": 0, "paused": bool(g["state"].get("paused") or g["state"].get("adjourned") or stopped),
                "last_move": 1 if running else None}

    def opp_away(self, g):
        """The opponent's name while they're out of a game of ours still going, else None."""
        me = self.me_role(g["summary"].get("players"))
        if not me or self.phase(g) == "finished":
            return None
        opp = str(((g["summary"].get("players") or {}).get("white" if me == "black" else "black") or {}).get("name") or "")
        return opp if opp and opp in (g.get("away") or set()) else None

    def rules(self, cid):
        q = self.games[cid]["tree"].find("RULES")
        return q or {}

    def norm(self, cid):
        g = self.games[cid]
        t = g["tree"]
        rules = self.rules(cid)
        size = rules.get("size") or g["summary"].get("size") or 19
        init = {"black": [], "white": []}
        root = t.root
        for q in t.props.get(root, []):
            if q.get("name") == "ADDSTONE" and q.get("color") in ("black", "white"):
                init[q["color"]].append(list(loc_xy(q.get("loc"))))
        players = g["summary"].get("players") or {}
        def pl(role):
            u = players.get(role) or {}
            return {"id": u.get("name"), "name": u.get("name"), "rank": u.get("rank", "")}
        mv = self.moves(cid)
        hc = rules.get("handicap", 0) or 0
        # KGS handicap stones are placed as Black's first moves
        free_hc = hc > 1 and len(mv) >= 1 and all(m[2] == "black" for m in mv[:min(hc, len(mv))])
        first = mv[0][2] if mv else ("white" if hc and not free_hc else "black")
        score = g.get("score")
        winner, outcome = None, None
        if isinstance(score, (int, float)):
            winner = "black" if score > 0 else "white" if score < 0 else None
            outcome = f"{abs(score)} points"
        elif isinstance(score, str) and "+" in score:
            winner = "black" if score.startswith("B") else "white"
            # the same words as the archive and the other servers ("Resignation"), not KGS's code ("resign")
            code = score.split("+", 1)[1]
            outcome = {"RESIGN": "Resignation", "TIME": "Time", "FORFEIT": "Forfeit"}.get(code.upper(), code.lower())
        return {
            "server": self.name, "id": cid, "name": g["summary"].get("name"),
            "width": size, "height": size, "black": pl("black"), "white": pl("white"),
            "initial": init, "initial_player": first, "handicap": hc, "free_handicap": free_hc,
            "komi": rules.get("komi"), "rules": rules.get("rules"),
            "moves": [[m[0], m[1]] for m in mv], "phase": self.phase(g), "removed": self.dead(cid),
            "outcome": None if outcome is None else __import__("sgf").result_code(winner, outcome),   # "W+Resign" (as kgs.ts)
            "winner": winner, "clock": self.clock(cid),
            "speed": g["summary"].get("gameType"), "time": kgs_time(rules),
            "me": self.me_role(players), "url": "", "can_mark": True,
            "done_id": g.get("state", {}).get("doneId", 0),       # which dead-stone marks this board shows
            # we accepted these marks (KGS's whiteDoneSent / blackDoneSent; cleared when the marks change)
            "accepted": self.phase(g) == "stone removal" and bool(self.me_role(players))
                        and bool(g.get("state", {}).get(f"{self.me_role(players)}DoneSent")),
            **self._away_fields(g),
        }

    def _away_fields(self, g):
        """The opponent out of the game: said on the game screen (an adjourned game says it its own way; as kgs.ts)."""
        opp = self.opp_away(g)
        if not opp:
            return {}
        out = {"opp_away": opp}
        if not g["state"].get("adjourned"):
            running = any(c.get("running") for c in (g["state"].get("clocks") or {}).values())
            mine = self.to_move(g) == self.me_role(g["summary"].get("players"))
            out["status_note"] = ("{0} left — KGS stopped the clocks. Wait, or find the game later under Home → Active" if not running
                                  else "{0} left — your move still counts: play it, and KGS adjourns the game after it" if mine
                                  else "{0} left — waiting for them (KGS adjourns the game if they don't come back)")
            out["status_vars"] = [opp]
        return out

    async def game_changed(self, cid, full=True):
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(cid)})

    def refresh_overview(self):
        games = []
        for cid, g in self.games.items():
            players = g["summary"].get("players") or {}
            me = self.me_role(players)
            if not me:
                continue
            ph = self.phase(g)
            if ph == "finished":
                continue
            opp = players.get("white" if me == "black" else "black") or {}
            games.append({"server": self.name, "id": cid, "name": g["summary"].get("name"),
                          "size": f"{self.rules(cid).get('size', 19)}x{self.rules(cid).get('size', 19)}",
                          "opponent": opp.get("name"), "opponent_rank": opp.get("rank", ""), "color": me,
                          "my_turn": ph == "play" and self.to_move(g) == me, "phase": ph,
                          "speed": g["summary"].get("gameType"), "moves": len(self.moves(cid))})
        if games != self.overview:
            self.overview = games
            asyncio.create_task(self.hub.broadcast({"ev": "games", "server": self.name, "games": games}))

    def seeks_msg(self, robots=False):
        out = []
        for cid, c in self.challenges.items():
            prop = c.get("initialProposal") or {}
            rules = prop.get("rules") or {}
            owner = (c.get("players") or {}).get("challengeCreator") or {}
            if robots != is_bot(owner):
                continue
            out.append({"id": cid, "user": owner.get("name"), "rank": owner.get("rank", ""),
                        "size": f"{rules.get('size', 19)}x{rules.get('size', 19)}", "width": rules.get("size", 19),
                        "ranked": prop.get("gameType") == "ranked", "handicap": rules.get("handicap", 0),
                        "rules": rules.get("rules"), "speed": kgs_speed(rules), "time": kgs_time(rules),
                        "mine": bool(self.user and owner.get("name") == self.user["username"]),
                        "name": c.get("name"), "min_rank": None, "max_rank": None})
        return {"ev": "seeks" if not robots else "bots", "server": self.name, ("seeks" if not robots else "bots"): out}

    def bots_msg(self):
        m = self.seeks_msg(robots=True)
        # bots tab expects id/name/rank; accepting a bot is accepting its open challenge
        m["bots"] = [{"id": b["id"], "name": b["user"], "rank": b["rank"], "sizes": [b["width"]],
                      "detail": f"{b['size']} · {b['time']} · {b['rules']}", "challenge": True} for b in m["bots"]]
        return m

    def fill_me(self, prop):
        prop = upstream(prop)
        for p in prop.get("players", []):
            if not p.get("name") and p.get("role") in ("black", "white"):
                p["name"] = self.user["username"]
                break
        return prop

    # ---------- actions ----------
    async def act(self, op, m):
        if not self.connected:
            raise RuntimeError(self.error or "KGS is not connected")
        gid = m.get("game_id")
        if op == "wake_up":            # "Stay signed in" on the page's idle notice
            await self.post({"type": "WAKE_UP"})
            return None
        if op == "open":
            gid = int(gid)
            self.watching.add(gid)
            if gid in self.games:
                return self.norm(gid)
            await self.post({"type": "JOIN_REQUEST", "channelId": gid})
            return None
        if op == "close":
            gid = int(gid)
            self.watching.discard(gid)
            g = self.games.get(gid)
            if g and not self.me_role(g["summary"].get("players")):
                await self.post({"type": "UNJOIN_REQUEST", "channelId": gid})
                self.games.pop(gid, None)
            return None
        if op == "move":
            await self.post({"type": "GAME_MOVE", "channelId": int(gid), "loc": {"x": int(m["x"]), "y": int(m["y"])}})
            return None
        if op == "pass":
            await self.post({"type": "GAME_MOVE", "channelId": int(gid), "loc": "PASS"})
            return None
        if op == "resign":
            await self.post({"type": "GAME_RESIGN", "channelId": int(gid)})
            return None
        if op == "mark_dead":
            gid = int(gid)
            dead = {tuple(d) for d in self.dead(gid)}
            await self.post({"type": "GAME_MARK_LIFE", "channelId": gid, "x": int(m["x"]), "y": int(m["y"]),
                             "alive": (int(m["x"]), int(m["y"])) in dead})
            return None
        if op == "accept_score":
            g = self.games.get(int(gid)) or {}
            now = g.get("state", {}).get("doneId", 0)
            seen = m.get("done_id")
            if seen is not None and int(seen) != now:
                # the marks changed after this board was drawn: approving now would approve marks not reviewed
                await self.game_changed(int(gid), full=True)
                raise RuntimeError("The dead stones just changed — check the board and Accept again")
            await self.post({"type": "GAME_SCORING_DONE", "channelId": int(gid), "doneId": now})
            return None
        if op == "reject_score":
            raise RuntimeError("On KGS, tap stones to change which are dead, then Accept")
        if op == "games":
            self.refresh_overview()
            return self.overview
        if op == "seeks":
            return self.seeks_msg()["seeks"]
        if op == "bots":
            return self.bots_msg()["bots"]
        if op in ("accept_seek", "challenge_bot"):
            cid = int(m.get("challenge_id") or m.get("bot_id"))
            old = self.pending_accept.get(cid)
            if old is not None and not old.done():
                raise RuntimeError("Already answering that game — wait a moment")
            fut = asyncio.get_running_loop().create_future()
            self.pending_accept[cid] = fut
            try:
                await self.post({"type": "JOIN_REQUEST", "channelId": cid})
                game = await asyncio.wait_for(fut, 45)
            except asyncio.TimeoutError:
                raise RuntimeError("no answer from the challenge owner yet — try another game")
            finally:
                if self.pending_accept.get(cid) is fut:
                    self.pending_accept.pop(cid, None)
            return {"game_id": game}
        if op == "create_seek":
            if not self.room_id:
                raise RuntimeError("not in a KGS room yet, try again in a moment")
            size = int(m.get("size", 19))
            preset = KGS_TIMES.get(m.get("time", "live"), KGS_TIMES["live"])
            ranked = bool(m.get("ranked")) and size == 19
            color = m.get("color", "automatic")
            me_role = "black" if color == "black" else "white"
            prop = {"gameType": "ranked" if ranked else "free", "nigiri": color == "automatic",
                    "rules": dict({"rules": "japanese", "size": size, "komi": 6.5}, **preset),
                    "players": [{"role": me_role, "name": self.user["username"]},
                                {"role": "white" if me_role == "black" else "black"}]}
            self.create_key = getattr(self, "create_key", 0) + 1
            fut = asyncio.get_running_loop().create_future()
            self.waiters.setdefault("CHALLENGE_CREATED", []).append(fut)
            await self.post({"type": "CHALLENGE_CREATE", "channelId": self.room_id, "callbackKey": self.create_key,
                             "global": True, "text": m.get("name") or "ConnorGo game", "proposal": prop})
            try:
                await asyncio.wait_for(asyncio.shield(fut), 10)
            except asyncio.TimeoutError:
                raise RuntimeError("KGS didn't confirm the game was posted")
            finally:
                if fut in self.waiters.get("CHALLENGE_CREATED", []):
                    self.waiters["CHALLENGE_CREATED"].remove(fut)
            return {"challenge_id": self.my_challenge} if self.my_challenge else {}
        if op == "cancel_seek":
            await self.post({"type": "UNJOIN_REQUEST", "channelId": int(m["challenge_id"])})
            return None
        if op == "watchlist":
            return self.watchlist(m)
        raise RuntimeError(f"{op} isn't available on KGS yet")

    def watchlist(self, m):
        size = str(m.get("size", "all"))
        out = []
        # the active list, then games of players we follow (FANS) that it doesn't have
        games = dict(self.actives)
        for cid, g in self.fan_games.items():
            games.setdefault(cid, g)
        for cid, g in games.items():
            review = g.get("gameType") in REVIEW_TYPES     # demonstrations and reviews: watched like any game
            if not review and g.get("gameType") not in ("ranked", "free", "tournament", "rengo", "teaching", "simul"):
                continue
            sz = g.get("size", 19)
            if size != "all" and (f"{sz}x{sz}" != size if size != "other" else sz in (9, 13, 19)):
                continue
            players = g.get("players") or {}
            bot = any(is_bot(players.get(r)) for r in ("black", "white"))
            if m.get("hide_bots", True) and bot:
                continue
            b = players.get("black") or (players.get("owner") if review else None) or {}
            w = players.get("white") or {}
            e = {"id": cid, "name": g.get("name"), "size": f"{sz}x{sz}",
                 "black": {"name": b.get("name"), "rank": b.get("rank", "")},
                 "white": {"name": w.get("name"), "rank": w.get("rank", "")},
                 "moves": g.get("moveNum", 0), "bot": bot, "ranked": g.get("gameType") == "ranked",
                 "handicap": g.get("handicap", 0), "stage": "review" if review else g.get("gameType"),
                 "finished": bool(g.get("over")),
                 "_r": max(rank_val(b.get("rank")), rank_val(w.get("rank"))) + (100 if g.get("event") else 0)}
            if cid in self.fan_games:
                e["fan"] = True
            out.append(e)
        out.sort(key=lambda x: -x.pop("_r"))
        start = int(m.get("from", 0))
        return {"total": len(out), "games": out[start:start + int(m.get("limit", 50))]}


REVIEW_TYPES = ("demonstration", "review", "rengo_review")   # no players to move: a viewer is enough

KGS_TIMES = {
    "blitz": {"timeSystem": "byo_yomi", "mainTime": 60, "byoYomiTime": 10, "byoYomiPeriods": 5},
    "live": {"timeSystem": "byo_yomi", "mainTime": 600, "byoYomiTime": 30, "byoYomiPeriods": 5},
    "live_fast": {"timeSystem": "byo_yomi", "mainTime": 300, "byoYomiTime": 20, "byoYomiPeriods": 5},
    "correspondence": {"timeSystem": "byo_yomi", "mainTime": 1800, "byoYomiTime": 60, "byoYomiPeriods": 5},
}


def upstream(prop):
    """Downstream proposals carry 'user' objects; upstream ones need 'name'."""
    p = json.loads(json.dumps(prop))
    for pl in p.get("players", []):
        u = pl.pop("user", None)
        if u and not pl.get("name"):
            pl["name"] = u.get("name")
    return p


def rank_val(r):
    if not r or not isinstance(r, str):
        return -50
    try:
        n = int(r.rstrip("?").rstrip("kdp"))
    except ValueError:
        return -50
    if "p" in r:
        return 20 + n
    if "d" in r:
        return n
    return -n


def kgs_time(r):
    ts = r.get("timeSystem")
    def d(s):
        s = int(s or 0)
        return f"{s // 60}m" if s >= 60 and s % 60 == 0 else f"{s}s"
    if ts == "byo_yomi":
        return f"{d(r.get('mainTime'))} + {r.get('byoYomiPeriods')}x{d(r.get('byoYomiTime'))}"
    if ts == "canadian":
        return f"{d(r.get('mainTime'))} + {r.get('byoYomiStones')}/{d(r.get('byoYomiTime'))}"
    if ts == "absolute":
        return d(r.get("mainTime"))
    return "no clock" if ts == "none" else (ts or "")


def kgs_speed(r):
    total = (r.get("mainTime") or 0) + (r.get("byoYomiTime") or 0) * 10
    if r.get("timeSystem") == "none":
        return "untimed"
    return "blitz" if total < 400 else "live"

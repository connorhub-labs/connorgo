"""Dragon Go Server (DGS) adapter for ConnorGo — turn-based (correspondence) games over the DGS quick-suite.

DGS has no push channel, so the adapter polls: your games every 2 minutes, an open game every 20 seconds.
Needs an account (saved from the Me tab). The quick suite can't post game offers or invitations: those go through
DGS's own web forms (new_game.php, message.php).
"""
import asyncio, logging, re, time

import aiohttp

log = logging.getLogger("goclient.dgs")
BASE = "https://www.dragongoserver.net/"


def sgf_xy(s):
    if not s or len(s) < 2 or s == "tt":
        return -1, -1
    return ord(s[0]) - 97, ord(s[1]) - 97


def parse_sgf(txt):
    """DGS game record: the root info and the main line only (variations are skipped, not mixed into the moves)."""
    import sgf as _sgf
    root, moves = {}, []
    for node in _sgf._nodes(txt):        # the shared reader walks only the main line, one escape at a time
        for k, vs in node.items():
            if k in ("B", "W"):
                moves.append((k, sgf_xy(vs[0]) if vs else (-1, -1)))
            elif not moves:
                root.setdefault(k, []).extend(vs)
    return root, moves


def rk(v):
    """DGS rating like '3k (-7%)' -> '3k'; numbers or empty -> ''."""
    return str(v).split(" ")[0] if isinstance(v, str) and v else ""


def untable(d):
    """DGS lists come as rows + a 'list_header' of dotted field names; turn them back into nested dicts."""
    hdr = d.get("list_header")
    rows = d.get("list_result")
    if hdr and isinstance(rows, list) and rows and isinstance(rows[0], list):
        out = []
        for row in rows:
            obj = {}
            for key, val in zip(hdr, row):
                cur = obj
                parts = key.split(".")
                for part in parts[:-1]:
                    cur = cur.setdefault(part, {})
                cur[parts[-1]] = val
            out.append(obj)
        d["list_result"] = out
    for k in ("list_totals", "list_size", "list_has_next"):
        try:
            d[k] = int(d[k])
        except (KeyError, TypeError, ValueError):
            pass
    return d


def _num(v, dflt):
    if v is None or v == "":
        return dflt
    try:
        f = float(v)
    except (TypeError, ValueError):
        return float("nan")
    return int(f) if f.is_integer() else f


def _is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def dgs_game_form(m, invite):
    """The web form DGS's own pages send to post a waiting-room offer (new_game.php, "Add Game") or an invitation
    (message.php, mode=Invite): the quick suite can't do either. Same fields and checks as dgsGameForm in dgs.ts."""
    size = _num(m.get("size"), 19)
    if not _is_int(size) or not 5 <= size <= 25:
        raise ValueError("DGS boards are 5×5 to 25×25")
    rules = str(m.get("rules") or "japanese").lower()
    if rules not in ("japanese", "chinese"):
        raise ValueError("DGS plays Japanese or Chinese rules")
    main = _num(m.get("main_days"), 30)
    if not _is_int(main) or not 1 <= main <= 90:
        raise ValueError("Main time on DGS is 1 to 90 days")
    byo = str(m.get("byo_type") or "fischer").lower()
    if byo not in ("fischer", "japanese", "canadian"):
        raise ValueError("Choose the extra time after the main time")
    byo_days = _num(m.get("byo_days"), 1)
    if not _is_int(byo_days) or not 0 <= byo_days <= 30:
        raise ValueError("Extra time on DGS is 0 to 30 days")
    if byo == "fischer" and byo_days > main:
        raise ValueError("The time added per move can't be more than the main time")
    periods = _num(m.get("byo_periods"), 15 if byo == "canadian" else 10)
    if byo != "fischer" and (not _is_int(periods) or not 1 <= periods <= 200):
        raise ValueError("Byo-yomi stones on DGS are 1 to 200" if byo == "canadian" else "Byo-yomi periods on DGS are 1 to 200")
    cat = {"conventional": "conv", "proper": "proper", "manual": "manual"}.get(str(m.get("handicap_type") or "manual").lower())
    if not cat:
        raise ValueError("Choose conventional, proper or manual handicap")
    color = str(m.get("color") or "nigiri").lower()
    if color in ("automatic", "auto", "either"):
        color = "nigiri"
    if color not in ("nigiri", "black", "white", "double"):
        raise ValueError("Choose a colour: nigiri, black, white or double")
    hc = _num(m.get("handicap"), 0) if cat == "manual" else 0
    if not _is_int(hc) or hc < 0 or hc == 1 or hc > 21:
        raise ValueError("Handicap on DGS is none or 2 to 21 stones")
    komi = _num(m.get("komi"), 6.5)
    if komi != komi or abs(komi) > 200 or not float(komi * 2).is_integer():
        raise ValueError("Komi must be a whole or half number")
    f = {}
    if invite:
        to = str(m.get("opponent") or "").strip()
        if not to:
            raise ValueError("Enter their DGS name")
        if re.search(r"[\s,]", to):
            raise ValueError("Enter one DGS name")
        msg = m.get("message") if m.get("message") is not None else m.get("comment")
        f.update(mode="Invite", type="INVITATION", mid="0", subject="Game invitation", to=to,
                 message=str(msg if msg is not None else "").strip()[:2000])
    else:
        f.update(view="0", nrGames="1")
    j, c, fi = byo == "japanese", byo == "canadian", byo == "fischer"
    f.update(gsc="1", ruleset=rules.upper(), size=str(size), cat_htype=cat, color_m=color, handicap_m=str(hc),
             komi_m=str(komi), stdhandicap="Y", adj_handicap="0", min_handicap="0", max_handicap="-1", adj_komi="0",
             jigo_mode="KEEP_KOMI", timevalue=str(main), timeunit="days",
             byoyomitype="JAP" if j else "CAN" if c else "FIS",
             byotimevalue_jap=str(byo_days if j else 1), timeunit_jap="days", byoperiods_jap=str(periods if j else 10),
             byotimevalue_can=str(byo_days if c else 15), timeunit_can="days", byoperiods_can=str(periods if c else 15),
             byotimevalue_fis=str(byo_days if fi else 1), timeunit_fis="days", weekendclock="Y")
    if m.get("rated"):
        f["rated"] = "Y"
    if invite:
        f["send_message"] = "Send Invitation"
    else:
        f.update(min_rated_games="", min_hero_ratio="", same_opp="0",
                 comment=str(m.get("comment") or "").strip()[:40], add_game="Add Game")
    return f


FORM_ERRORS = {
    "not_allowed_for_guest": "Guests can't start games on DGS",
    "max_games": "You have as many games as DGS allows",
    "max_games_opp": "They have as many games as DGS allows",
    "no_initial_rating": "Conventional and proper handicap need a DGS rating (for an invitation, both players')",
    "handicap_range": "Handicap on DGS is none or 2 to 21 stones",
    "komi_range": "Komi must be a whole or half number up to 200",
    "time_limits_exceeded": "That's more time than DGS allows (main time up to 90 days, extra time up to 30 days)",
    "time_limit_too_small": "That's less time than DGS allows: give at least an hour",
    "unknown_ruleset": "DGS plays Japanese or Chinese rules",
    "feature_disabled": "DGS doesn't allow that setting",
    "rank_not_rating": "DGS didn't understand that rank range",
    "invite_self": "You can't invite yourself",
    "receiver_not_found": "There's no DGS player by that name",
    "invalid_args": "DGS didn't accept those game settings",
}


def dgs_form_result(status, url, text):
    """What DGS answered a new_game.php / message.php post with (redirects followed). Same as dgsFormResult in dgs.ts."""
    import html as _html
    from urllib.parse import urlsplit, parse_qs
    u = urlsplit(url)
    path, q = u.path, parse_qs(u.query, keep_blank_values=True)
    if path.endswith("/error.php"):
        code = (q.get("err") or [""])[0]
        if "not_logged_in" in code:
            return {"ok": False, "login": True, "error": "DGS wants a login for that"}
        return {"ok": False, "error": FORM_ERRORS.get(code, f"DGS refused it ({code or 'no reason given'})")}
    if "sysmsg" in q and (path.endswith("/waiting_room.php") or path.endswith("/status.php")):
        return {"ok": True}
    if status != 200:
        return {"ok": False, "error": f"DGS isn't answering properly ({status})"}
    at = text.find('<span class="ErrorMsg">')
    if at >= 0:
        ul = text.find("<ul>", at)
        end = text.find("</ul>", ul) if ul >= 0 else -1
        msgs, i = [], ul
        while 0 <= i < end:
            a = text.find('<span class="TWarning">', i)
            if a < 0 or a > end:
                break
            b = text.find("</span>", a)
            if b < 0:
                break
            t = re.sub(r"\s+", " ", _html.unescape(re.sub(r"<[^>]*>", "", text[a + 23:b]))).strip()
            if t:
                msgs.append(t)
            i = b + 7
        if msgs:
            return {"ok": False, "error": "DGS: " + " · ".join(msgs[:4])}
        return {"ok": False, "error": "DGS found a problem with those settings"}
    return {"ok": False, "error": "DGS didn't confirm it: check on dragongoserver.net before trying again"}


class DGS:
    name = "dgs"
    label = "DGS"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.session = None
        self.connected = False
        self.user = None
        self.error = None
        self.games = {}
        self.watching = set()
        self.overview = []
        self.wroom = []

    def status(self):
        return {"label": self.label, "connected": self.connected, "user": self.user,
                "error": self.error, "signed_in": bool(self.user)}

    async def start(self):
        self.kick = asyncio.Event()
        asyncio.create_task(self.run())
        asyncio.create_task(self.watch_loop())

    async def relogin(self):
        self.login_gen = getattr(self, "login_gen", 0) + 1
        self.connected, self.user, self.overview = False, None, []
        self.kick.set()

    async def login(self):
        gen = getattr(self, "login_gen", 0)
        cred = self.read_cred(self.name)
        if not cred:
            self.error, self.user, self.connected = "no DGS login saved yet", None, False
            return False
        if self.session:
            await self.session.close()
        self.session = aiohttp.ClientSession(headers={"User-Agent": "ConnorGo/0.3"})
        async with self.session.get(BASE + "login.php", params={"quick_mode": "1", "userid": cred[0], "passwd": cred[1]}) as r:
            txt = await r.text()
            status = r.status
        if gen != getattr(self, "login_gen", 0):
            return None                   # the login was changed meanwhile: this result is for the old account
        if status != 200:
            self.error, self.user, self.connected = f"DGS isn't answering properly ({status})", None, False
            return False
        if "Error" in txt[:200] or "#Error" in txt:
            self.error, self.user, self.connected = f"DGS login failed: {txt.strip()[:120]}", None, False
            return False
        self.user, self.error, self.connected = {"id": cred[0], "username": cred[0]}, None, True
        return True

    async def profile(self):
        out = {"extra": [], "url": "https://www.dragongoserver.net/userinfo.php"}
        d = await self.q(obj="user", cmd="info", uid="mine")
        pick_stats(d, out)
        if not out.get("rank") and any(x == ["Rating status", "NONE"] for x in out["extra"]):
            out["rank"] = "not rated yet"
            out["extra"] = [x for x in out["extra"] if x[0] != "Rating status"]
        out["extra"] = out["extra"][:8]
        return out

    async def q(self, **params):
        gid = params.get("gid")
        if gid is not None:
            self.hub.gamelog.raw(self.name, gid, "out", params={k: v for k, v in params.items() if k not in ("passwd", "password")})
        for attempt in (1, 2):
            async with self.session.get(BASE + "quick_do.php", params=params) as r:
                d = await r.json(content_type=None)
            if gid is not None:
                self.hub.gamelog.raw(self.name, gid, "in", resp=d)
            if d.get("error") == "not_logged_in" and attempt == 1:
                await self.login()
                continue
            if d.get("error"):
                raise RuntimeError(f"DGS: {d.get('error_msg') or d.get('error')}")
            return untable(d)

    async def run(self):
        while True:
            try:
                if not self.connected:
                    ok = await self.login()
                    if ok is None:
                        continue          # superseded by relogin(): sign in again right away with the new login
                    await self.hub.broadcast(self.hub.status())
                    if not ok:
                        self.kick.clear()
                        try:
                            await asyncio.wait_for(self.kick.wait(), 120)
                        except asyncio.TimeoutError:
                            pass
                        continue
                await self.refresh_overview()
            except Exception as e:
                log.warning("DGS: %r", e)
                self.error = f"connection: {e!r}"[:200]
                self.connected = False
                await self.hub.broadcast(self.hub.status())
                self.kick.clear()
                try:
                    await asyncio.wait_for(self.kick.wait(), 15)    # a network error: try again soon
                except asyncio.TimeoutError:
                    pass
                continue
            self.kick.clear()
            try:
                await asyncio.wait_for(self.kick.wait(), 120)
            except asyncio.TimeoutError:
                pass

    async def watch_loop(self):
        while True:
            await asyncio.sleep(20)
            for gid in list(self.watching):
                try:
                    await self.load(gid, push=True)
                except Exception as e:
                    log.info("DGS load %s: %r", gid, e)

    async def refresh_overview(self):
        d = await self.q(obj="game", cmd="list", view="running", uid="mine", **{"with": "user_id"}, limit="all")
        games = []
        for g in d.get("list_result", []):
            me = "black" if g.get("black_user", {}).get("id") == g.get("my_id") else "white"
            opp = g.get("white_user" if me == "black" else "black_user") or {}
            games.append({"server": self.name, "id": g["id"], "size": f"{g.get('size')}x{g.get('size')}",
                          "opponent": opp.get("handle"), "opponent_rank": rk(opp.get("rating")),
                          "color": me, "my_turn": g.get("move_uid") == g.get("my_id") and g.get("status") == "PLAY",
                          "phase": "stone removal" if g.get("status") in ("SCORE", "SCORE2") else "play",
                          "speed": "correspondence", "moves": g.get("move_count", 0)})
        if games != self.overview:
            self.overview = games
            await self.hub.broadcast({"ev": "games", "server": self.name, "games": games})

    async def load(self, gid, push=False):
        info = await self.q(obj="game", cmd="info", gid=str(gid), **{"with": "user_id"})
        async with self.session.get(BASE + "sgf.php", params={"gid": str(gid), "quick_mode": "1", "no_cache": "1",
                                                               "owned_comments": "N"}) as r:
            sgf = await r.text()
            status = r.status
        if status != 200 or not re.match(r"\(\s*;", sgf.lstrip()):     # DGS writes "(" and ";" on separate lines
            # an error page instead of a game record: keep what we had rather than show an empty board
            if gid in self.games:
                return self.games[gid]
            raise RuntimeError(f"DGS didn't send the game record ({status})")
        root, moves = parse_sgf(sgf)
        old = self.games.get(gid)
        g = {"info": info, "root": root, "moves": moves}
        if info.get("status") in ("SCORE", "SCORE2"):
            try:
                g["score"] = await self.q(obj="game", cmd="status_score", gid=str(gid), move_id=str(info.get("move_id")))
            except Exception:
                g["score"] = None
        self.games[gid] = g
        if push and old:
            if len(moves) == len(old["moves"]) + 1 and info.get("status") == old["info"].get("status"):
                x, y = moves[-1][1]
                await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid, "x": x, "y": y})
                await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.clock(gid)})
            elif moves != old["moves"] or info.get("status") != old["info"].get("status") or g.get("score") != old.get("score"):
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        return g

    def clock(self, gid):
        info = self.games[gid]["info"]
        to_move = {"B": "black", "W": "white"}.get(info.get("move_color"))
        def side(c):
            rt = ((info.get(c + "_gameinfo") or {}).get("remtime") or "")
            return {"main": 0, "periods": 0, "period_time": 0, "text": rt}
        return {"to_move": to_move, "black": side("black"), "white": side("white"), "elapsed": 0, "last_move": None,
                "paused": True}

    def norm(self, gid):
        g = self.games[gid]
        info, root, moves = g["info"], g["root"], g["moves"]
        size = int((root.get("SZ") or [info.get("size", 19)])[0])
        init = {"black": [list(sgf_xy(v)) for v in root.get("AB", [])], "white": [list(sgf_xy(v)) for v in root.get("AW", [])]}
        st = info.get("status")
        phase = "finished" if st == "FINISHED" else "stone removal" if st in ("SCORE", "SCORE2") else "play"
        me = None
        if info.get("black_user", {}).get("id") == info.get("my_id"):
            me = "black"
        elif info.get("white_user", {}).get("id") == info.get("my_id"):
            me = "white"
        removed = []
        sc = g.get("score") or {}
        for k in ("black_dead", "white_dead"):
            s = sc.get(k) or ""
            removed += [list(sgf_xy(s[i:i + 2])) for i in range(0, len(s) - 1, 2)]
        score = info.get("score") or ""
        winner = "black" if str(score).startswith("B+") else "white" if str(score).startswith("W+") else None
        def pl(c):
            u = info.get(c + "_user") or {}
            return {"id": u.get("id"), "name": u.get("handle"), "rank": rk(u.get("rating"))}
        return {"server": self.name, "id": gid, "name": None, "width": size, "height": size,
                "black": pl("black"), "white": pl("white"), "initial": init,
                "initial_player": moves[0][0] == "W" and "white" or "black" if moves else ("white" if init["black"] else "black"),
                "handicap": info.get("handicap", 0), "free_handicap": False, "komi": info.get("komi"),
                "rules": (info.get("ruleset") or "").lower(), "moves": [list(m[1]) for m in moves],
                "phase": phase, "removed": removed, "outcome": score.split("+", 1)[1] if "+" in str(score) else str(score),
                "winner": winner, "clock": self.clock(gid), "speed": "correspondence", "time": info.get("time_limit"),
                "me": me, "url": f"{BASE}game.php?gid={gid}", "can_mark": True}

    # ---------- actions ----------
    async def act(self, op, m):
        if not self.connected:
            raise RuntimeError(self.error or "DGS is not connected")
        gid = m.get("game_id")
        if op == "open":
            gid = int(gid)
            await self.load(gid)
            self.watching.add(gid)            # after a successful load: no polling for games that won't open
            return self.norm(gid)
        if op == "close":
            self.watching.discard(int(gid))
            return None
        if op in ("move", "pass", "resign", "mark_dead", "accept_score"):
            gid = int(gid)
            info = (await self.load(gid))["info"]
            mid = str(info.get("move_id"))
            if op == "move":
                await self.q(obj="game", cmd="move", gid=str(gid), move_id=mid,
                             move=chr(97 + int(m["x"])) + chr(97 + int(m["y"])))
            elif op == "pass":
                await self.q(obj="game", cmd="move", gid=str(gid), move_id=mid, move="pass")
            elif op == "resign":
                await self.q(obj="game", cmd="resign", gid=str(gid), move_id=mid)
            elif op == "mark_dead":
                await self.q(obj="game", cmd="score", gid=str(gid), move_id=mid, toggle="uniq",
                             move=chr(97 + int(m["x"])) + chr(97 + int(m["y"])))
            elif op == "accept_score":
                await self.q(obj="game", cmd="score", gid=str(gid), move_id=mid, move="", agree="1")
            try:
                await self.load(gid)
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
            except Exception as e:            # DGS took the action; the board catches up on the next poll
                log.info("DGS %s %s done, but the refresh failed: %r", op, gid, e)
            asyncio.create_task(self.refresh_overview())
            return None
        if op == "reject_score":
            raise RuntimeError("On DGS, tap stones to toggle them, then Accept")
        if op == "games":
            await self.refresh_overview()
            return self.overview
        if op == "seeks":
            d = await self.q(obj="wroom", cmd="list", **{"with": "user_id"}, limit="50")
            out = []
            for w in d.get("list_result", []):
                u = w.get("user") or {}
                out.append({"id": w.get("id"), "user": u.get("handle"), "rank": rk(u.get("rating")),
                            "size": f"{w.get('size')}x{w.get('size')}", "width": w.get("size"),
                            "ranked": bool(w.get("rated")), "handicap": w.get("handicap", 0),
                            "rules": (w.get("ruleset") or "").lower(), "speed": "correspondence",
                            "time": w.get("time_limit"), "mine": not w.get("join") and u.get("handle") == self.user["username"],
                            "can": bool(w.get("join")), "name": w.get("comment")})
            # our own offers (with Cancel), also when DGS leaves them out of the offers that suit us
            try:
                own = (await self.q(obj="wroom", cmd="list", filter_suitable="2", **{"with": "user_id"}, limit="50")).get("list_result", [])
            except Exception:
                own = []
            for w in own:
                hit = next((s for s in out if str(s["id"]) == str(w.get("id"))), None)
                if hit:
                    hit["mine"], hit["can"] = True, False
                    continue
                u = w.get("user") or {}
                out.insert(0, {"id": w.get("id"), "user": u.get("handle") or self.user["username"], "rank": rk(u.get("rating")),
                               "size": f"{w.get('size')}x{w.get('size')}", "width": w.get("size"),
                               "ranked": bool(w.get("rated")), "handicap": w.get("handicap", 0),
                               "rules": (w.get("ruleset") or "").lower(), "speed": "correspondence",
                               "time": w.get("time_limit"), "mine": True, "can": False, "name": w.get("comment")})
            self.wroom = out
            return out
        if op == "accept_seek":
            await self.q(obj="wroom", cmd="join", wrid=str(m["challenge_id"]))
            await asyncio.sleep(1)
            await self.refresh_overview()
            return {}
        if op == "cancel_seek":
            await self.q(obj="wroom", cmd="delete", wrid=str(m["challenge_id"]))
            return None
        if op == "create_seek":
            invite = bool(str(m.get("opponent") or "").strip())
            try:
                form = dgs_game_form(m, invite)
            except ValueError as e:
                raise RuntimeError(str(e))
            if invite and form["to"].lower() == str(self.user["username"]).lower():
                raise RuntimeError("You can't invite yourself")
            if invite:
                await self.post_form("message.php", form)
                return {}

            async def mine():
                try:
                    d = await self.q(obj="wroom", cmd="list", filter_suitable="2", limit="50")
                except Exception:
                    return []
                return [int(w["id"]) for w in d.get("list_result", []) if str(w.get("id", "")).isdigit()]
            before = set(await mine())
            await self.post_form("new_game.php", form)
            fresh = [n for n in await mine() if n not in before]
            return {"seek_id": max(fresh) if fresh else None}
        if op == "bots":
            return []
        if op == "watchlist":
            try:
                return await self.all_running(m)
            except Exception as e:
                log.info("DGS all running games page: %r — falling back to the observed list", e)
            d = await self.q(obj="game", cmd="list", view="observe", uid="all", **{"with": "user_id"}, limit="50",
                             off=str(int(m.get("from", 0))))
            out = []
            for g in d.get("list_result", []):
                b, w = g.get("black_user") or {}, g.get("white_user") or {}
                sz = g.get("size")
                want = str(m.get("size", "all"))
                if want == "other" and sz in (9, 13, 19):
                    continue
                if want not in ("all", "other", f"{sz}x{sz}"):
                    continue
                out.append({"id": g["id"], "size": f"{sz}x{sz}", "moves": g.get("move_count"),
                            "black": {"name": b.get("handle"), "rank": rk(b.get("rating"))},
                            "white": {"name": w.get("handle"), "rank": rk(w.get("rating"))},
                            "bot": False, "ranked": bool(g.get("rated")), "handicap": g.get("handicap", 0),
                            "stage": "being watched"})
            tot = d.get("list_totals", -1)
            return {"total": tot if tot >= 0 else len(out) + (50 if d.get("list_has_next") else 0), "games": out}
        raise RuntimeError(f"{op} isn't available on DGS")

    async def post_form(self, path, form):
        """POST one of DGS's own web forms with the session's cookies; once more after a fresh login if DGS asks for one."""
        for attempt in (1, 2):
            async with self.session.post(BASE + path, data=form) as r:
                txt = (await r.read()).decode("utf-8", "replace")
                res = dgs_form_result(r.status, str(r.url), txt)
            if res["ok"]:
                return
            if res.get("login") and attempt == 1 and await self.login():
                continue
            raise RuntimeError(res["error"])

    async def page(self, path, params):
        for attempt in (1, 2):
            async with self.session.get(BASE + path, params=params) as r:
                html = (await r.read()).decode("utf-8", "replace")
                url = str(r.url)
            if "not_logged_in" in url:
                if attempt == 1 and await self.login():
                    continue
                raise RuntimeError("DGS wants a login for that page")
            return html
        raise RuntimeError("DGS: not signed in")

    async def all_running(self, m):
        """Every game on DGS with a move in the last day (the site's "All running games" page), newest move first.
        The quick API won't list other people's games, so this reads the page ConnorGo's session can see."""
        frm, limit = int(m.get("from", 0)), min(100, int(m.get("limit", 50)))
        html = await self.page("show_games.php", dict(ALL_GAMES_PARAMS, maxrows=str(limit), from_row=str(frm)))
        rows, last_from = parse_all_games(html)
        if not rows and frm == 0 and "All running games" not in html:
            raise RuntimeError("unexpected page")
        if frm >= last_from:
            total = frm + len(rows)
        else:
            c = getattr(self, "_all_total", None)
            if c and time.time() - c[0] < 300 and c[1] == limit:
                total = c[2]
            else:                               # read the last page once to get the exact count
                tail, _ = parse_all_games(await self.page("show_games.php", dict(ALL_GAMES_PARAMS, maxrows=str(limit),
                                                                                 from_row=str(last_from))))
                total = last_from + len(tail)
                self._all_total = (time.time(), limit, total)
        size = str(m.get("size", "all"))
        if size == "other":
            rows = [g for g in rows if g["width"] not in (9, 13, 19)]
        elif size != "all":
            rows = [g for g in rows if g["size"] == size]
        return {"total": total, "games": rows}


ALL_GAMES_PARAMS = {"uid": "all", "sort1": "13", "rsf13": "1", "rsf13tu": "16"}   # last move within a day, newest first


def _cell(html):
    import html as _h
    return _h.unescape(re.sub(r"<[^>]+>", "", html)).replace("\xa0", " ").strip()


def dgs_rank(text):
    m = re.match(r"(\d+)\s*(kyu|dan|pro)", text or "")
    return f"{m.group(1)}{m.group(2)[0]}" if m else ""


def local_time(t):
    """DGS page times are UTC ('2026-11-29 21:30'); show them in this computer's time zone."""
    import datetime
    try:
        dt = datetime.datetime.strptime(t, "%Y-%m-%d %H:%M").replace(tzinfo=datetime.timezone.utc)
        return dt.astimezone().strftime("%b %d %H:%M")
    except ValueError:
        return t


def parse_all_games(html):
    rows = []
    for tr in re.findall(r'<tr class="Row\d+"[^>]*>(.*?)</tr>', html, re.S):
        td = [_cell(x) for x in re.findall(r"<td[^>]*>(.*?)</td>", tr, re.S)]
        if len(td) < 21 or not td[0].isdigit():
            continue
        def num(v, f=int):
            try:
                return f(v)
            except ValueError:
                return 0
        sz = num(td[14])
        rows.append({"id": int(td[0]), "size": f"{sz}x{sz}", "width": sz, "moves": num(td[17]),
                     "black": {"name": td[5] or td[4], "rank": dgs_rank(td[6])},
                     "white": {"name": td[9] or td[8], "rank": dgs_rank(td[10])},
                     "bot": False, "ranked": td[18] == "Yes", "handicap": num(td[15]),
                     "stage": f"last move {local_time(td[20])}" if td[20] else ""})
    last = [int(x) for x in re.findall(r"from_row=(\d+)", html)]
    return rows, max(last) if last else 0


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

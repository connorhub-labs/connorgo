"""IGS / Pandanet adapter for Gobana, over the classic telnet protocol in 'client' mode.

Every line starts with a numeric code: 1 = prompt, 7 = game list, 9 = info, 15 = game/move lines,
27 = who list, 5 = error, 49 = stone removal, 20 = score. Commands are serialised; a command's output is
everything up to the next prompt ("1 N"). Observed and own games push "15" lines at any time.
Watching works as guest; playing needs a registered account (saved from the Me tab).
"""
import asyncio, logging, re, time

log = logging.getLogger("goclient.igs")
HOST, PORT = "igs.joyjoy.net", 6969
LET = "ABCDEFGHJKLMNOPQRST"

GAMELINE = re.compile(r"^7 \[\s*(\d+)\]\s+(\S+) \[\s*([^\]]*?)\s*\] vs\.\s+(\S+) \[\s*([^\]]*?)\s*\] "
                      r"\(\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?[\d.]+)\s+(-?\d+)\s+(\w+)\)\s*\(\s*(\d+)\)")
IGS_BYO_STONES = 25        # IGS's overtime is Canadian: this many stones in each period
GAMEHDR = re.compile(r"^15 Game (\d+) I: (\S+) \((-?\d+) (-?\d+) (-?\d+)\) vs (\S+) \((-?\d+) (-?\d+) (-?\d+)\)")
MOVELINE = re.compile(r"^15\s+(\d+)\((B|W)\): (.+)$")
MATCHREQ = re.compile(r"Use <(n?match [^>]+)> or <decline (\S+)> to respond")   # nmatch: handicap / nigiri offers
WATCHED_UNDO = re.compile(r"^28 Undo in game (\d+):(.*)$")
MATCHDESC = re.compile(r"Match\[(\d+)x\d+\] in (\d+) minutes requested with (\S+) as (White|Black)")
RESULT = re.compile(r"^9 \{Game (\d+): (\S+) vs (\S+) : (.+)\}")
# IGS's information lines (code 5, like its errors) around a match request that aren't failures
MATCH_INFO = re.compile(r"^(setting you open for matches|requesting match|match \[\d+x\d+\] in \d+ minutes requested)", re.I)


def match_errors(out):
    """IGS's errors in the answer to a match request, without its information lines ("Setting you open for matches.")."""
    return [l[2:] for l in out if l.startswith("5 ") and not MATCH_INFO.match(l[2:].strip())]


def coord_to_xy(c, size):
    c = c.strip().upper()
    m = re.match(r"^([A-HJ-T])(\d+)$", c)
    if not m:
        return None
    return LET.index(m.group(1)), size - int(m.group(2))


def xy_to_coord(x, y, size):
    return f"{LET[x]}{size - y}"


def igs_line(text):
    """One command line as IGS gets it: control characters (CR, LF, tab, DEL, ...) and anything latin-1 has no byte
    for become "?", so nothing typed can end the line early and add a command of its own (and it never throws)."""
    return re.sub(r"[\x00-\x1f\x7f]|[^\x00-\xff]", "?", text)


def no_ctl(s):
    return re.sub(r"[\x00-\x1f\x7f]", "", s)


def retry_delay(attempt, live):
    """Seconds before reconnect attempt n (0 = the first). IGS forfeits a game whose player is away for 5 minutes, so
    while a game of ours is in play the tries stay short (2, 5, 10, 20, then every 30 s); otherwise 5 s doubling to 5 min."""
    attempt = max(attempt, 0)
    if live:
        return [2, 5, 10, 20, 30][min(attempt, 4)]
    return min(5 * 2 ** min(attempt, 10), 300)


def match_desc(cmd):
    """What a match request asks for, from its answer: "match bob B 19 1 10" -> "19×19, 1 min, you play Black"."""
    p = cmd.split()
    def num(s, d):
        return int(s) if s.isdigit() and int(s) else d
    if len(p) >= 8 and p[0] == "nmatch":
        # nmatch <opp> <B|W|N> <handicap> <size> <main secs> <byo secs> <stones> ...
        c, hc, size, stones = p[2].upper(), num(p[3], 0), num(p[4], 19), num(p[7], 0)
        mins, byo = round(num(p[5], 600) / 60), max(1, round(num(p[6], 600) / 60))
        parts = [f"{size}×{size}", f"{mins} min", f"{stones} stones / {byo} min" if stones > 0 else f"{byo} min byo-yomi",
                 f"handicap {hc}" if hc > 1 else "", "Nigiri (random)" if c == "N" else f"you play {'White' if c == 'W' else 'Black'}"]
        return ", ".join(x for x in parts if x)
    if len(p) < 6 or p[0] != "match":
        return ""
    size, mins = num(p[3], 19), num(p[4], 10)
    return f"{size}×{size}, {mins} min, you play {'White' if p[2].upper() == 'W' else 'Black'}"


class IGS:
    name = "igs"
    label = "IGS"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.r = self.w = None
        self.connected = False
        self.user = None
        self.guest = True
        self.error = None
        self.lock = asyncio.Lock()
        self.collect = None          # list collecting lines for the running command
        self.prompt = None           # future set on the next prompt
        self.info = {}               # game number -> parsed games-list entry
        self.games = {}              # game number -> state
        self.watching = set()
        self.mine = set()
        self.requests = {}           # opponent -> {"cmd", "desc"}
        self.players = []
        self.overview = []
        self.looking = False         # our 'toggle looking' flag: shows '!' to other players

    def status(self):
        st = {"label": self.label, "connected": self.connected, "user": self.user,
              "error": self.error, "signed_in": bool(self.user) and not self.guest}
        if self.connected and self.guest:
            st["note"] = "watching as guest — save an IGS login to play"
        return st

    async def start(self):
        asyncio.create_task(self.run())

    async def relogin(self):
        self.mine.clear(); self.requests.clear(); self.overview = []
        try:
            self.w and self.w.close()
        except Exception:
            pass

    # ---------- connection ----------
    def live_game(self):
        """A game of ours still in play: IGS forfeits it if we stay away 5 minutes."""
        return any((self.games.get(gid) or {}).get("phase", "finished") != "finished" for gid in self.mine)

    async def run(self):
        attempt = 0
        while True:
            keep = reader = None
            try:
                self.r, self.w = await asyncio.open_connection(HOST, PORT)
                await self.login()
                self.connected = True
                attempt = 0
                await self.hub.broadcast(self.hub.status())
                reader = asyncio.create_task(self.read_loop())
                await self.cmd("toggle client true")
                await self.cmd("toggle quiet true")
                if not self.guest:
                    await self.cmd("toggle nmatch on")   # match requests with handicap / nigiri
                    await self.cmd("toggle open true")
                    if self.looking:
                        await self.cmd("toggle looking true")
                for g in list(self.watching):
                    await self.cmd(f"observe {g}")
                keep = asyncio.create_task(self.keepalive())
                await reader
            except Exception as e:
                log.warning("IGS connection: %r", e)
                self.error = f"connection: {e!r}"[:200]
            for t in (keep, reader):          # this connection's tasks end with it
                if t is not None and not t.done():
                    t.cancel()
            self.connected = False
            try:
                self.w and self.w.close()
            except Exception:
                pass
            await self.hub.broadcast(self.hub.status())
            await asyncio.sleep(retry_delay(attempt, self.live_game()))
            attempt += 1

    async def read_until(self, pats, timeout=15):
        buf = ""
        end = time.time() + timeout
        while time.time() < end:
            try:
                d = await asyncio.wait_for(self.r.read(4096), 1)
            except asyncio.TimeoutError:
                continue
            if not d:
                raise ConnectionError("closed")
            buf += d.decode("latin-1")
            for p in pats:
                if p in buf:
                    return p, buf
        raise TimeoutError(f"waiting for {pats}")

    async def login(self):
        cred = self.read_cred(self.name)
        await self.read_until(["Login:"])
        if cred:
            self.w.write((no_ctl(cred[0]) + "\r\n").encode())
            # in client mode IGS asks for the password with a bare "1 1" prompt
            p, buf = await self.read_until(["Password:", "1 1", "#>", "1 5", "Invalid"])
            if p in ("Password:", "1 1"):
                self.w.write((no_ctl(cred[1]) + "\r\n").encode())
                p, buf = await self.read_until(["#>", "1 5", "Invalid password", "Login:"])
                if p in ("Invalid password", "Login:"):
                    self.error = "IGS login failed: wrong password"
                    raise ConnectionError("bad password")
            self.user = {"id": cred[0], "username": cred[0]}
            self.guest = False
            self.error = None
        else:
            self.w.write(b"guest\r\n")
            await self.read_until(["#>", "1 5"])
            self.user, self.guest = None, True
            self.error = None

    async def keepalive(self):
        while True:
            await asyncio.sleep(240)
            try:
                await self.cmd("ayt")
            except Exception:
                pass

    async def read_loop(self):
        pending = ""
        while True:
            d = await self.r.read(65536)
            if not d:
                return
            pending += d.decode("latin-1").replace("\r", "")
            *lines, pending = pending.split("\n")
            for line in lines:
                try:
                    await self.on_line(line)
                except Exception:
                    log.exception("IGS line %r", line[:120])

    async def cmd(self, text, timeout=12, gid=None):
        """Send a command and return its output lines (up to the next prompt). gid: the game it's for, for the log."""
        if gid is not None:
            self.hub.gamelog.raw(self.name, gid, "out", cmd=text)
        else:
            for (srv, g) in list(self.hub.gamelog.mine):
                if srv == self.name and re.search(r"\b%s\b" % re.escape(str(g)), text):
                    self.hub.gamelog.raw(self.name, g, "out", cmd=text)
        async with self.lock:
            self.collect = []
            self.prompt = asyncio.get_running_loop().create_future()
            self.w.write((igs_line(text) + "\r\n").encode("latin-1"))
            await self.w.drain()
            try:
                await asyncio.wait_for(asyncio.shield(self.prompt), timeout)
            except asyncio.TimeoutError:
                # keep the slot a little longer: the reply (and its prompt) may still come, and a late prompt
                # would otherwise end the NEXT command and hand it this one's output
                try:
                    await asyncio.wait_for(asyncio.shield(self.prompt), 10)
                except asyncio.TimeoutError:
                    # still nothing: the connection is stuck, and anything it sends now could be mistaken for the
                    # next command's reply. Drop it; the connection loop reconnects with a clean slate
                    log.warning("IGS %r got no reply in %ds: reconnecting", text.split()[0] if text else "", timeout + 10)
                    try:
                        self.w.close()
                    except Exception:
                        pass
            out, self.collect = self.collect, None
            return out

    # ---------- incoming ----------
    async def on_line(self, line):
        if line.startswith("1 ") and line[2:].strip().isdigit():
            if self.prompt and not self.prompt.done():
                self.prompt.set_result(True)
            return
        if self.collect is not None:
            self.collect.append(line)
        if line.startswith("15 ") or "{Game " in line or line.startswith("9 "):
            mg = GAMEHDR.match(line) or re.search(r"Game (\d+)", line)
            gid = int(mg.group(1)) if mg else getattr(self, "_rawgid", None)
            if mg:
                self._rawgid = gid
            if gid is not None:
                self.hub.gamelog.raw(self.name, gid, "in", line=line)
        m = GAMEHDR.match(line)
        if m:
            gid = int(m.group(1))
            had = self.games.get(gid)
            if had and had.get("white") and had.get("black") and (had["white"], had["black"]) != (m.group(2), m.group(6)):
                # IGS gives a finished game's number to the next game: someone else's game now, not ours
                self.games.pop(gid, None)
                self.info.pop(gid, None)
                if gid in self.mine:
                    self.mine.discard(gid)
                    self.refresh_overview()
            g = self.games.setdefault(gid, {"moves": {}, "removed": set(), "phase": "play"})
            g["white"], g["black"] = m.group(2), m.group(6)
            g["wtime"] = (int(m.group(4)), int(m.group(5)))
            g["btime"] = (int(m.group(8)), int(m.group(9)))
            g["clock_ts"] = time.time()
            g["last_hdr"] = gid
            self.current = gid
            if self.user and self.user["username"] in (g["white"], g["black"]):
                if gid not in self.mine:
                    self.mine.add(gid)
                    self.watching.add(gid)
                    asyncio.create_task(self.fetch_info(gid))
            return
        m = MOVELINE.match(line)
        if m and getattr(self, "current", None) in self.games:
            gid = self.current
            g = self.games[gid]
            n, color, rest = int(m.group(1)), m.group(2), m.group(3).strip()
            new = n not in g["moves"]
            g["moves"][n] = (color, rest)
            if new and g.get("loaded") and gid in self.watching:
                size = self.size(gid)
                parts = rest.split()
                xy = coord_to_xy(parts[0], size) if parts else None
                if parts and parts[0].lower().startswith("handicap"):
                    await self.push_game(gid)
                else:
                    await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid,
                                              "x": xy[0] if xy else -1, "y": xy[1] if xy else -1})
                    await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.clock(gid)})
                self.refresh_overview()
            elif new and gid in self.mine:
                # my game, not open on the page: whose move it is still changes Home (and the "your move" notification)
                self.refresh_overview()
            return
        m = re.match(r"^49 Game (\d+) (\S+) is removing @ (\S+)", line)
        if m:
            gid = int(m.group(1))
            if gid in self.games:
                self.games[gid]["phase"] = "stone removal"
                xy = coord_to_xy(m.group(3), self.size(gid))
                if xy:
                    self.games[gid]["removed"] ^= {xy}
                self.games[gid]["accepted"] = False     # a stone changed: IGS wants 'done' again
                await self.hub.broadcast({"ev": "removed", "server": self.name, "game_id": gid,
                                          "removed": [list(p) for p in self.games[gid]["removed"]]})
            return
        if line.startswith("9 You can check your score"):
            playing = [gid for gid in self.mine if (self.games.get(gid) or {}).get("phase") == "play"]
            cur = getattr(self, "current", None)
            # with several games going, only the one whose moves just arrived; the others switch when their own
            # "Game N ... is removing" lines arrive
            target = playing if len(playing) == 1 else [cur] if cur in playing else []
            for gid in target:
                self.games[gid]["phase"] = "stone removal"
                await self.push_game(gid)
            return
        # with 'toggle quiet' on, IGS doesn't announce results ({Game N: ...}); the players still get these lines
        m = re.match(r"^9 (\S+) has (resigned the game|run out of time)", line)
        if m:
            who, how = m.group(1), ("Resign" if "resign" in m.group(2) else "Time")
            cands = [gid for gid in self.mine if (g := self.games.get(gid)) and g["phase"] != "finished"
                     and who in (g.get("black"), g.get("white"))]
            cur = getattr(self, "current", None)
            if len(cands) == 1 or cur in cands:
                await self.finish(cands[0] if len(cands) == 1 else cur, who, how)
            elif cands:
                # several games with that player: ask IGS which one is gone instead of ending them all
                asyncio.create_task(self.settle_result(cands, who, how))
            return
        m = RESULT.match(line)
        if m and re.search(r"adjourn", m.group(4), re.I):
            return   # "{Game 12: opp vs chris : has adjourned.}": put away, not over
        if m:
            gid = int(m.group(1))
            g = self.games.get(gid)
            if g:
                g["phase"] = "finished"
                g["result"] = m.group(4)
                self.freeze_clock(gid)
                await self.push_game(gid)
                self.refresh_overview()
            return
        m = WATCHED_UNDO.match(line)
        if m:
            # a game we watch: its last move came off (the move played instead has the same number)
            gid = int(m.group(1))
            last = (m.group(2).split() or [""])[-1].strip("().").upper()
            g = self.games.get(gid)
            if g and g["moves"]:
                n = max(g["moves"])
                had = (g["moves"][n][1].split() or [""])[0].upper()
                pt = last if re.fullmatch(r"[A-HJ-T]\d{1,2}", last) else ""
                if not (pt and re.fullmatch(r"[A-HJ-T]\d{1,2}", had) and had != pt):
                    del g["moves"][n]
                    if g.get("loaded") and gid in self.watching:
                        await self.push_game(gid)
            return
        m = re.match(r"^9 (\S+) withdraws the match offer", line)
        if m:
            if self.requests.pop(m.group(1), None):
                await self.hub.broadcast(self.seeks_msg())
            return
        m = re.match(r"^9 (\S+) declines your request for a match", line)
        if m:
            await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"{m.group(1)} declined your IGS match request"})
            return
        m = MATCHDESC.search(line)
        if m:
            self._last_desc = f"{m.group(1)}×{m.group(1)}, {m.group(2)} min, you play {'Black' if m.group(4) == 'White' else 'White'}"
            return
        m = MATCHREQ.search(line)
        if m:
            opp = m.group(2)
            # the terms come from the command that answers the request (the "Match[...]" line before it isn't
            # always there or in that form, and an earlier one must not describe this request)
            self.requests[opp] = {"cmd": m.group(1), "desc": match_desc(m.group(1)) or getattr(self, "_last_desc", "")}
            await self.hub.broadcast(self.seeks_msg())
            await self.hub.broadcast({"ev": "notice", "server": self.name, "text": f"{opp} wants to play you on IGS — see Play"})
            return
        m = re.match(r"^9 Creating match \[(\d+)\] with ([^\s.]+)", line)   # "with bob." : no full stop
        if m:
            gid = int(m.group(1))
            self.requests.pop(m.group(2), None)
            self.mine.add(gid)
            self.watching.add(gid)
            asyncio.create_task(self.fetch_info(gid))
            if self.looking:
                asyncio.create_task(self.set_looking(False))
            await self.hub.broadcast(self.seeks_msg())
            return
        if line.startswith("5 ") and self.collect is None:
            await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "IGS: " + line[2:].strip()})

    # ---------- game state ----------
    async def finish(self, gid, who, how):
        g = self.games[gid]
        g["phase"] = "finished"
        g["result"] = f"{'W' if who == g.get('black') else 'B'}+{how}"
        self.freeze_clock(gid)
        await self.push_game(gid)
        self.refresh_overview()

    def byo_secs(self, gid):
        """IGS's overtime (Canadian) in seconds, from the game list's "By" minutes; 0 if unknown."""
        e = self.info.get(gid) or {}
        return e["byo"] * 60 if (e.get("byo") or 0) > 0 else 0

    def freeze_clock(self, gid):
        """The game is over: its clocks as they stand now, kept from here on; the loser on time at 0:00 (as igs.ts)."""
        g = self.games.get(gid)
        if not g or g.get("final"):
            return
        bs = self.byo_secs(gid)
        elapsed = max(0, int(time.time() - g.get("clock_ts", time.time())))
        mover = self.to_move(gid) if (g["moves"] or g.get("btime")) else None
        mm = re.match(r"^([BW])\+T", g.get("result") or "", re.I)
        loser = ("white" if mm.group(1).upper() == "B" else "black") if mm else None
        def side(c):
            if c == loser:
                return {"main": 0, "periods": 0, "period_time": bs, "moves_left": None, "out": True}
            secs, stones = g.get("btime" if c == "black" else "wtime") or (0, -1)
            if c == mover:
                secs -= elapsed
                if stones <= 0 and secs < 0 and bs:
                    secs, stones = secs + bs, IGS_BYO_STONES
            return {"main": max(0, secs), "periods": 0, "period_time": bs if stones > 0 else 0,
                    "moves_left": stones if stones > 0 else None}
        g["final"] = {"black": side("black"), "white": side("white")}

    async def settle_result(self, cands, who, how):
        for gid in cands:
            try:
                still = any((e := self.parse_gameline(l)) and e["id"] == gid for l in await self.cmd(f"games {gid}"))
            except Exception:
                continue
            if not still and self.games.get(gid, {}).get("phase") != "finished":
                await self.finish(gid, who, how)

    async def fetch_info(self, gid):
        for line in await self.cmd(f"games {gid}"):
            self.parse_gameline(line)
        for line in await self.cmd(f"moves {gid}"):
            pass
        if gid in self.games:
            self.games[gid]["loaded"] = True
            await self.push_game(gid)
        self.refresh_overview()

    def parse_gameline(self, line):
        m = GAMELINE.match(line)
        if not m:
            return None
        e = {"id": int(m.group(1)), "white": m.group(2), "wrank": m.group(3), "black": m.group(4),
             "brank": m.group(5), "moves": int(m.group(6)), "size": int(m.group(7)), "handicap": int(m.group(8)),
             "komi": float(m.group(9)), "byo": int(m.group(10)), "flags": m.group(11), "observers": int(m.group(12))}
        self.info[e["id"]] = e
        return e

    def size(self, gid):
        return (self.info.get(gid) or {}).get("size", 19)

    def ordered_moves(self, gid):
        g = self.games[gid]
        size = self.size(gid)
        init_black, moves = [], []
        for n in sorted(g["moves"]):
            color, rest = g["moves"][n]
            parts = rest.split()
            if parts and parts[0].lower() == "handicap":
                hc = int(parts[1]) if len(parts) > 1 and parts[1].isdigit() else 0
                init_black += handicap_points(size, hc)
                continue
            xy = coord_to_xy(parts[0], size) if parts else None
            moves.append(list(xy) if xy else [-1, -1])
        return init_black, moves

    def to_move(self, gid):
        g = self.games[gid]
        if not g["moves"]:
            return "white" if (self.info.get(gid) or {}).get("handicap") else "black"
        last = g["moves"][max(g["moves"])][0]
        return "white" if last == "B" else "black"

    def clock(self, gid):
        g = self.games[gid]
        if g["phase"] == "finished" and g.get("final"):
            return {"to_move": None, "black": g["final"]["black"], "white": g["final"]["white"], "elapsed": 0,
                    "last_move": None, "paused": False}
        bs = self.byo_secs(gid)
        def side(t):
            # with the overtime's length known, a clock in the main time carries it, so the page rolls into it (as igs.ts)
            secs, stones = t if t else (0, -1)
            if stones > 0:
                return {"main": secs, "periods": 0, "period_time": bs, "moves_left": stones}
            if bs:
                return {"main": secs, "periods": 1, "period_time": bs, "moves_left": None, "stones": IGS_BYO_STONES}
            return {"main": secs, "periods": 0, "period_time": 0, "moves_left": None}
        return {"to_move": self.to_move(gid) if g["phase"] == "play" else None,
                "black": side(g.get("btime")), "white": side(g.get("wtime")),
                "elapsed": max(0, time.time() - g.get("clock_ts", time.time())), "last_move": 1, "paused": False}

    def norm(self, gid):
        g = self.games[gid]
        e = self.info.get(gid) or {}
        size = e.get("size", 19)
        init_black, moves = self.ordered_moves(gid)
        me = None
        if self.user and not self.guest:
            me = "black" if g.get("black") == self.user["username"] else "white" if g.get("white") == self.user["username"] else None
        res = g.get("result") or ""
        winner = None
        if "W+" in res or res.lower().startswith("white"):
            winner = "white"
        elif "B+" in res or res.lower().startswith("black"):
            winner = "black"
        if "resigns" in res.lower():
            winner = "white" if res.lower().startswith("black") else "black"
        return {"server": self.name, "id": gid, "name": None, "width": size, "height": size,
                "black": {"id": g.get("black"), "name": g.get("black"), "rank": e.get("brank", "")},
                "white": {"id": g.get("white"), "name": g.get("white"), "rank": e.get("wrank", "")},
                "initial": {"black": init_black, "white": []},
                "initial_player": "white" if init_black else "black",
                "handicap": e.get("handicap", 0), "free_handicap": False, "komi": e.get("komi"), "rules": "japanese",
                "moves": moves, "phase": g["phase"], "removed": [list(p) for p in g["removed"]],
                "outcome": res, "winner": winner, "clock": self.clock(gid), "speed": "live",
                "time": f"{e.get('byo', '')} min byo-yomi" if e else "", "me": me, "url": "", "can_mark": True,
                **({"accepted": True} if g["phase"] == "stone removal" and g.get("accepted") else {})}

    async def push_game(self, gid):
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})

    def refresh_overview(self):
        games = []
        for gid in self.mine:
            g = self.games.get(gid)
            if not g or g["phase"] == "finished":
                continue
            n = self.norm(gid)
            me = n["me"]
            if not me:
                continue
            opp = n["white" if me == "black" else "black"]
            games.append({"server": self.name, "id": gid, "size": f"{n['width']}x{n['width']}",
                          "opponent": opp["name"], "opponent_rank": opp["rank"], "color": me,
                          "my_turn": g["phase"] == "play" and self.to_move(gid) == me, "phase": g["phase"],
                          "speed": "live", "moves": len(n["moves"])})
        if games != self.overview:
            self.overview = games
            asyncio.create_task(self.hub.broadcast({"ev": "games", "server": self.name, "games": games}))

    def seeks_msg(self):
        out = [{"id": opp, "user": opp, "rank": "", "size": r["desc"] or r["cmd"], "width": None, "ranked": True,
                "handicap": 0, "rules": "", "speed": "live", "time": r["cmd"], "mine": False, "request": True,
                "name": "wants to play you"} for opp, r in self.requests.items()]
        if self.looking:
            out.append({"id": "looking", "user": (self.user or {}).get("username", "you"), "rank": "", "size": "looking",
                        "width": None, "ranked": False, "handicap": 0, "rules": "", "speed": "live", "mine": True,
                        "time": "You're marked as looking for a game (!) — challenges will show here"})
        for p in self.players:
            out.append({"id": "player:" + p["name"], "user": p["name"], "rank": p["rank"], "size": "challenge",
                        "width": None, "ranked": False, "handicap": 0, "rules": "", "speed": "live",
                        "time": f"idle {p['idle']}" + (" · looking for a game" if p.get("looking") else ""),
                        "mine": False, "player": True, "name": "", "looking": p.get("looking", False)})
        return {"ev": "seeks", "server": self.name, "seeks": out}

    def bots_msg(self):
        return {"ev": "bots", "server": self.name, "bots": []}

    async def load_players(self):
        """Everyone online who accepts match requests and isn't in a game. 'who' columns per half-line:
        Info (Q/S/X/! flags, may be blank) | observing game or -- | playing game or -- | Name | Idle | Rank."""
        out = []
        for line in await self.cmd("who", timeout=20):
            if not line.startswith("27 ") or "Name" in line or "Players" in line:
                continue
            for half in line[3:].split("|"):
                parts = half.split()
                if len(parts) < 5:
                    continue
                rank, idle, name, playing = parts[-1], parts[-2], parts[-3], parts[-4]
                info = parts[0] if len(parts) >= 6 else ""
                if "X" in info or playing != "--":
                    continue  # closed to matches, or already playing
                if name.lower().startswith(("guest", "livegw", "observ", "zz0", "staff", "admin", "isfadm", "nhadmin", "vmachine")):
                    continue
                if self.user and name == self.user["username"]:
                    continue
                out.append({"name": name, "rank": rank, "idle": idle, "looking": "!" in info})
        out.sort(key=lambda p: (not p["looking"], -rank_val(p["rank"])))
        self.players = out[:600]   # the app filters and shows up to 200

    async def profile(self):
        out = {"extra": [], "url": "https://www.pandanet-igs.com/"}
        for line in await self.cmd(f"stats {self.user['username']}"):
            m = re.match(r"^9 ([A-Za-z ()]+?):\s+(.*)$", line)
            if not m:
                continue
            k, v = m.group(1).strip(), m.group(2).strip()
            if k == "Rating":
                out["rank"] = v.split()[0]
            elif k == "Rated Games":
                out["extra"].append(["Rated games", v])
            elif k == "Wins":
                out["wins"] = int(v) if v.isdigit() else v
            elif k == "Losses":
                out["losses"] = int(v) if v.isdigit() else v
            elif k == "Country" and v not in ("-", ""):
                out["extra"].append(["Country", v])
        if out.get("rank") in ("NR", "0"):
            out["rank"] = "NR (not ranked yet)"
        return out

    async def set_looking(self, on):
        out = await self.cmd(f"toggle looking {'true' if on else 'false'}")
        err = [l[2:] for l in out if l.startswith("5 ")]
        if err:
            raise RuntimeError(err[0].strip())
        self.looking = on
        await self.hub.broadcast(self.seeks_msg())

    # ---------- actions ----------
    async def act(self, op, m):
        if not self.connected:
            raise RuntimeError(self.error or "IGS is not connected")
        need_account = op in ("move", "pass", "resign", "mark_dead", "accept_score", "accept_seek", "create_seek")
        if need_account and self.guest:
            raise RuntimeError("IGS guests can only watch — save an IGS login to play")
        gid = m.get("game_id")
        if op == "open":
            gid = int(gid)
            if gid not in self.mine:
                out = await self.cmd(f"observe {gid}", gid=gid)
                err = [l[2:] for l in out if l.startswith("5 ")]
                if err:
                    raise RuntimeError(err[0].strip() or "IGS wouldn't let you watch that game")
            self.watching.add(gid)
            self.games.setdefault(gid, {"moves": {}, "removed": set(), "phase": "play"})
            asyncio.create_task(self.fetch_info(gid))
            return None
        if op == "close":
            gid = int(gid)
            self.watching.discard(gid)
            if gid not in self.mine:
                await self.cmd(f"unobserve {gid}")
                self.games.pop(gid, None)
            return None
        if op in ("move", "pass", "mark_dead"):
            gid = int(gid)
            if op == "pass":
                text = "pass"
            else:
                text = xy_to_coord(int(m["x"]), int(m["y"]), self.size(gid))
            g = self.games.get(gid) or {}
            if g.get("phase") == "finished":
                raise RuntimeError("This game is over")
            out = await self.cmd(f"{text} {gid}" if len(self.mine) > 1 else text, gid=gid)
            err = [l[2:] for l in out if l.startswith("5 ")]
            if err:
                if re.search(r"unknown command|not (playing|in a game)|no game", err[0], re.I):
                    # the "move" was read as a command: we're not in that game any more
                    raise RuntimeError("IGS says you're not in this game any more: it ended or was put away while you were offline. Gobana is checking what happened.")
                raise RuntimeError(err[0].strip())
            return None
        if op in ("resign", "accept_score"):
            word = "resign" if op == "resign" else "done"
            out = await self.cmd(f"{word} {int(gid)}" if len(self.mine) > 1 else word, gid=int(gid))
            err = [l[2:] for l in out if l.startswith("5 ")]
            if err:
                raise RuntimeError(err[0].strip())
            g = self.games.get(int(gid))
            if op == "accept_score" and g and g["phase"] == "stone removal":
                g["accepted"] = True          # the scoring panel says so until the result or a changed stone (as igs.ts)
                await self.push_game(int(gid))
            return None
        if op == "reject_score":
            raise RuntimeError("On IGS, tap stones to toggle them dead or alive, then Accept")
        if op == "games":
            self.refresh_overview()
            return self.overview
        if op == "seeks":
            await self.load_players()
            return self.seeks_msg()["seeks"]
        if op == "bots":
            return []
        if op == "accept_seek":
            sid = str(m["challenge_id"])
            if sid.startswith("player:"):
                opp = sid.split(":", 1)[1]
                if not re.fullmatch(r"[A-Za-z0-9_.\-]{1,20}", opp):
                    raise RuntimeError("That isn't a valid IGS player name")
                size = int(m.get("size", 19))
                mins = {"blitz": 1, "live_fast": 5, "live": 10, "correspondence": 30}.get(m.get("time", "live"), 10)
                color = {"black": "B", "white": "W"}.get(m.get("color"), "B")
                out = await self.cmd(f"match {opp} {color} {size} {mins} 10")
                err = match_errors(out)
                if err:
                    raise RuntimeError(err[0].strip())
                return {"sent": True}
            r = self.requests.get(sid)
            if not r:
                raise RuntimeError("that request has gone")
            out = await self.cmd(r["cmd"])
            err = match_errors(out)
            if err:
                raise RuntimeError(err[0].strip())
            return {}
        if op == "cancel_seek":
            sid = str(m["challenge_id"])
            if sid == "looking":
                await self.set_looking(False)
                return None
            if sid in self.requests:
                await self.cmd(f"decline {sid}")
                self.requests.pop(sid, None)
                await self.hub.broadcast(self.seeks_msg())
            return None
        if op == "create_seek":
            # IGS has no open-game board: 'looking' puts a ! by your name so others know to challenge you
            await self.set_looking(True)
            return {"looking": True}
        if op == "watchlist":
            return await self.watchlist(m)
        raise RuntimeError(f"{op} isn't available on IGS yet")

    async def watchlist(self, m):
        size = str(m.get("size", "all"))
        rows = []
        for line in await self.cmd("games", timeout=15):
            e = self.parse_gameline(line)
            if not e:
                continue
            sz = f"{e['size']}x{e['size']}"
            if size != "all" and (sz != size if size != "other" else e["size"] in (9, 13, 19)):
                continue
            rows.append({"id": e["id"], "name": None, "size": sz,
                         "black": {"name": e["black"], "rank": e["brank"]},
                         "white": {"name": e["white"], "rank": e["wrank"]}, "moves": e["moves"], "bot": False,
                         "ranked": "*" in e["brank"] + e["wrank"], "handicap": e["handicap"],
                         "stage": f"{e['observers']} watching" if e["observers"] else "",
                         "_r": max(rank_val(e["brank"]), rank_val(e["wrank"]))})
        rows.sort(key=lambda x: -x.pop("_r"))
        start = int(m.get("from", 0))
        return {"total": len(rows), "games": rows[start:start + int(m.get("limit", 50))]}


def rank_val(r):
    r = (r or "").strip().rstrip("*?+ ")
    mm = re.match(r"^(\d+)([kdp])$", r)
    if not mm:
        return -50
    n, k = int(mm.group(1)), mm.group(2)
    return 20 + n if k == "p" else n if k == "d" else -n


def handicap_points(size, n):
    if n < 2:
        return []
    e = 3 if size >= 13 else 2
    lo, hi, mid = e, size - 1 - e, size // 2
    pts = [(hi, lo), (lo, hi), (hi, hi), (lo, lo)]       # top-right, bottom-left, bottom-right, top-left
    if n >= 5 and n % 2 == 1:
        extra = [(mid, mid)]
    else:
        extra = []
    sides = [(lo, mid), (hi, mid), (mid, lo), (mid, hi)]
    out = pts[:min(n, 4)]
    if n >= 6:
        out += sides[:2]
    if n >= 8:
        out += sides[2:]
    out += extra
    return [list(p) for p in out[:n]]

"""Playing Tygem's KataGo AI from Gobana.

How the Tygem app does it (see research/TYGEM.md, "Playing the AI"):
- The game is not run by a Tygem game server. The app opens a WebSocket to the KataGo AI server
  (ws://121.189.9.18:12430), logs in with the account (same LOGIN_REQ as the lobby, mode 1), and then talks
  GTP to it in PK_GTP_REQ (222) / PK_GTP_RSP (223) packets: u16 length (little-endian) + text.
- The server only accepts a few GTP commands: boardsize <n> <level>, komi, play, genmove, undo, hint.
  "boardsize" is where Tygem checks the account may use the AI ("? item is none" for guests).
- The app keeps the clock, decides time losses, counts the score itself, and at the end sends a
  GAME_DONE_IND (114) with the result to the AI server.
Gobana does the same: this module holds the board, the clock and the scoring.
"""
import asyncio, logging, random, struct, time

import aiohttp

log = logging.getLogger("goclient.tygem")
AI_URL = "ws://121.189.9.18:12430"
LETTERS = "ABCDEFGHJKLMNOPQRST"
# Tygem result codes (Nnn.WINCODE_*)
WIN = {"black": 0, "white": 1, "draw": 2, "black_resign": 3, "white_resign": 4, "black_time": 7, "white_time": 8}
LEVELS = list(range(0, 18))            # Tygem grades 0 = 18k ... 17 = 1k: what the English client offers
TIMES = {"5m": (300, 30, 3), "10m": (600, 30, 3), "20m": (1200, 30, 3), "30m": (1800, 60, 3), "byo": (0, 10, 3)}


def grade_rank(g):
    return f"{18 - g}k" if g < 18 else f"{g - 17}d"


def neighbours(x, y, n):
    if x > 0: yield x - 1, y
    if x < n - 1: yield x + 1, y
    if y > 0: yield x, y - 1
    if y < n - 1: yield x, y + 1


class Board:
    def __init__(self, n):
        self.n = n
        self.b = [[0] * n for _ in range(n)]      # 0 empty, 1 black, 2 white
        self.caps = {1: 0, 2: 0}                   # stones captured BY colour
        self.ko = None

    def group(self, x, y):
        c = self.b[y][x]
        seen, st, libs = {(x, y)}, [(x, y)], set()
        while st:
            px, py = st.pop()
            for nx, ny in neighbours(px, py, self.n):
                v = self.b[ny][nx]
                if v == 0:
                    libs.add((nx, ny))
                elif v == c and (nx, ny) not in seen:
                    seen.add((nx, ny)); st.append((nx, ny))
        return seen, libs

    def play(self, x, y, c):
        """Place a stone; returns an error string or None."""
        if not (0 <= x < self.n and 0 <= y < self.n):
            return "off the board"
        if self.b[y][x]:
            return "that point is taken"
        if self.ko == (x, y):
            return "ko — you can't retake yet"
        self.b[y][x] = c
        opp = 3 - c
        taken = []
        for nx, ny in neighbours(x, y, self.n):
            if self.b[ny][nx] == opp:
                g, libs = self.group(nx, ny)
                if not libs:
                    taken += list(g)
                    for gx, gy in g:
                        self.b[gy][gx] = 0
        g, libs = self.group(x, y)
        if not libs:
            self.b[y][x] = 0
            return "suicide isn't allowed"
        self.caps[c] += len(taken)
        self.ko = taken[0] if len(taken) == 1 and len(g) == 1 and len(libs) == 1 else None
        return None

    def score(self, dead, komi, dead_points=True):
        """Territory scoring (Tygem's default, Korean rules): territory + prisoners (+ komi for White).
        dead: set of (x, y) stones marked dead. dead_points: whether the points the dead stones stood on count as
        territory; Tygem's own count of a game with a person counts a dead stone once (False). Returns both totals."""
        b = [row[:] for row in self.b]
        pris = dict(self.caps)
        dead_at = set()
        for (x, y) in dead:
            c = b[y][x]
            if c:
                pris[3 - c] += 1
                b[y][x] = 0
                dead_at.add((x, y))
        terr = {1: 0, 2: 0}
        seen = set()
        for y in range(self.n):
            for x in range(self.n):
                if b[y][x] or (x, y) in seen:
                    continue
                region, border, st = {(x, y)}, set(), [(x, y)]
                while st:
                    px, py = st.pop()
                    for nx, ny in neighbours(px, py, self.n):
                        v = b[ny][nx]
                        if v:
                            border.add(v)
                        elif (nx, ny) not in region:
                            region.add((nx, ny)); st.append((nx, ny))
                seen |= region
                if len(border) == 1:
                    terr[border.pop()] += len(region) - (0 if dead_points else len(region & dead_at))
        return {"black": terr[1] + pris[1], "white": terr[2] + pris[2] + komi,
                "black_terr": terr[1], "white_terr": terr[2], "black_pris": pris[1], "white_pris": pris[2]}


def gtp_vertex(x, y, n):
    return "pass" if x < 0 else f"{LETTERS[x]}{n - y}"


def parse_vertex(s, n):
    s = s.strip().upper()
    if s == "PASS":
        return -1, -1
    if s == "RESIGN":
        return None
    col = LETTERS.index(s[0])
    return col, n - int(s[1:])


class AIGame:
    """One game against Tygem's KataGo, with its own connection to the AI server."""

    def __init__(self, owner, gid, size, level, my_color, time_key):
        self.o, self.id, self.n, self.level = owner, gid, size, level
        self.me = my_color                      # "black" / "white"
        self.ai = "white" if my_color == "black" else "black"
        self.komi = 6.5
        self.board = Board(size)
        self.moves = []                         # [x, y] in play order, black first
        self.phase = "starting"
        self.removed = set()
        self.outcome, self.winner, self.score = "", None, None
        main, per, cnt = TIMES.get(time_key, TIMES["10m"])
        self.time_key = time_key
        self.tc = (main, per, cnt)
        self.main_left, self.periods_left = float(main), cnt
        self.turn_start = None                  # when my clock started running
        self.ws, self.key = None, 0
        self.rsp = asyncio.Queue()
        self.lock = asyncio.Lock()
        self.timer = None
        self.reader = None
        self.started = time.time()
        self.error = None

    # ---------- connection ----------
    async def send(self, cmd, body=b""):
        from tygem import add_crc
        pkt = struct.pack(">HBB", 4 + len(body), 19, cmd) + body
        await self.ws.send_bytes(add_crc(pkt, self.key))

    async def connect(self):
        from tygem import login_body
        cred = self.o.read_cred(self.o.name)
        if not cred:
            raise RuntimeError("Save your Tygem login first (Me → Manage logins)")
        self.session = aiohttp.ClientSession()
        self.ws = await self.session.ws_connect(AI_URL, headers={"Origin": "http://localhost"}, heartbeat=None, timeout=10)
        self.login_wait = asyncio.get_running_loop().create_future()
        self.reader = asyncio.create_task(self.read_loop())
        await self.send(165, login_body(cred[0], cred[1], mode=1))
        ok, reason = await asyncio.wait_for(self.login_wait, 10)
        if ok != 1:
            raise RuntimeError(f"Tygem's AI server refused the login (reason {reason})")

    async def read_loop(self):
        from tygem import pong_value
        buf = b""
        try:
            async for m in self.ws:
                if m.type != aiohttp.WSMsgType.BINARY:
                    break
                d, p = buf + m.data, 0
                while p + 4 <= len(d):
                    size = struct.unpack_from(">H", d, p)[0]
                    if size < 4 or p + size > len(d):
                        break
                    pk, p = d[p:p + size], p + size
                    cmd = pk[3]
                    if cmd == 152:
                        self.key = struct.unpack_from("<I", pk, 8)[0]
                        if not self.login_wait.done():
                            self.login_wait.set_result((pk[4], pk[5]))
                    elif cmd == 223:
                        ln = struct.unpack_from("<H", pk, 4)[0]
                        txt = pk[6:6 + ln].decode("utf-8", "replace").strip()
                        self.o.hub.gamelog.raw(self.o.name, self.id, "in", gtp=txt)
                        await self.rsp.put(txt)
                    elif cmd == 77:
                        await self.send(78, struct.pack(">I", pong_value(struct.unpack_from(">I", pk, 4)[0])))
                buf = d[p:]
        except Exception as e:
            log.info("Tygem AI connection: %r", e)
        finally:
            await self.rsp.put(None)
            if self.phase in ("play", "starting", "stone removal"):
                self.error = "Tygem's AI server closed the connection"
                await self.finish(None, "AI disconnected", report=False)

    async def gtp(self, text, timeout=60):
        async with self.lock:
            while not self.rsp.empty():
                self.rsp.get_nowait()
            b = (text + "\n\n").encode()
            self.o.hub.gamelog.raw(self.o.name, self.id, "out", gtp=text)
            await self.send(222, struct.pack("<H", len(b)) + b)
            r = await asyncio.wait_for(self.rsp.get(), timeout)
            if r is None:
                raise RuntimeError("Tygem's AI server disconnected")
            return r

    async def close(self):
        try:
            if self.ws:
                await self.ws.close()
            if getattr(self, "session", None):
                await self.session.close()
        except Exception:
            pass

    # ---------- game flow ----------
    async def start(self):
        await self.connect()
        r = await self.gtp(f"boardsize {self.n} {self.level}")
        if not r.startswith("="):
            raise RuntimeError(self.gtp_error(r))
        r = await self.gtp(f"komi {self.komi}")
        if not r.startswith("="):
            raise RuntimeError(self.gtp_error(r))
        self.phase = "play"
        if self.ai == "black":
            asyncio.create_task(self.ai_turn())
        else:
            self.start_my_clock()

    def gtp_error(self, r):
        t = r.lstrip("?= ").strip()
        if "item is none" in t:
            return "Tygem says your account has no AI games left (\"item is none\")"
        if "no cash" in t:
            return "Tygem says this needs Tygem cash"
        if "not available" in t:
            return "Tygem's AI isn't available right now"
        return "Tygem's AI: " + (t or "error")

    def to_move(self):
        return "black" if len(self.moves) % 2 == 0 else "white"

    async def play_mine(self, x, y):
        if not hasattr(self, "move_lock"):
            self.move_lock = asyncio.Lock()
        async with self.move_lock:      # a second tap waits, then sees the first move and is refused
            await self._play_mine(x, y)

    async def _play_mine(self, x, y):
        if self.phase != "play":
            raise RuntimeError("The game isn't in play")
        if self.to_move() != self.me:
            raise RuntimeError("It's the AI's turn")
        c = 1 if self.me == "black" else 2
        if x >= 0:
            test = Board(self.n)
            test.b = [row[:] for row in self.board.b]
            test.ko, test.caps = self.board.ko, dict(self.board.caps)
            err = test.play(x, y, c)
            if err:
                raise RuntimeError(err)
        if not self.stop_my_clock():
            raise RuntimeError("Your time ran out")
        try:
            r = await self.gtp(f"play {self.me[0]} {gtp_vertex(x, y, self.n)}")
        except Exception as e:
            if self.phase == "play":
                self.error = f"lost touch with Tygem's AI ({e})"
                await self.finish(None, "AI stopped answering", report=False)
            raise RuntimeError("Tygem's AI stopped answering — the game was ended without a result")
        if not r.startswith("="):
            self.start_my_clock(resume=True)
            raise RuntimeError(self.gtp_error(r))
        if x >= 0:
            self.board.play(x, y, c)
        else:
            self.board.ko = None
        self.moves.append([x, y])
        await self.o.push_move(self, x, y)
        asyncio.create_task(self.ai_turn())

    async def ai_turn(self):
        try:
            r = await self.gtp(f"genmove {self.ai[0]}", timeout=120)
        except Exception as e:
            if self.phase == "play":
                self.error = str(e)
                await self.finish(None, "AI disconnected", report=False)
            return
        if self.phase != "play":
            return
        if not r.startswith("="):
            self.error = self.gtp_error(r)
            await self.o.notice(self.error)
            await self.finish(None, "AI error", report=False)
            return
        try:
            v = parse_vertex(r[1:], self.n)
        except Exception:
            self.error = f"Tygem's AI sent a move Gobana couldn't read ({r[:40]!r})"
            await self.finish(None, "AI error", report=False)
            return
        if v is None:                                       # the AI resigned
            await self.finish(self.me, "resignation")
            return
        x, y = v
        c = 1 if self.ai == "black" else 2
        if x >= 0:
            err = self.board.play(x, y, c)
            if err:
                log.warning("Tygem AI move %s rejected locally: %s", r, err)
                self.error = "Gobana's board and Tygem's AI disagree"
                await self.finish(None, "board out of sync", report=False)
                return
        else:
            self.board.ko = None
        self.moves.append([x, y])
        self.start_my_clock()
        await self.o.push_move(self, x, y)
        if x < 0:
            # Like the Tygem app: when the AI passes, the game goes to counting.
            self.phase = "stone removal"
            self.stop_timer()
            await self.o.push_game(self)

    # ---------- my clock ----------
    def start_my_clock(self, resume=False):
        self.turn_start = time.time()
        self.stop_timer()
        self.timer = asyncio.create_task(self.watch_clock(len(self.moves)))

    def stop_timer(self):
        if self.timer and not self.timer.done() and self.timer is not asyncio.current_task():
            self.timer.cancel()
        self.timer = None

    def remaining(self, now=None):
        """(left in main time or the current period, periods left, ran out, still in main time)
        after the time used on the current turn."""
        main, per, cnt = self.tc
        used = (now or time.time()) - self.turn_start if self.turn_start else 0
        m, p = self.main_left, self.periods_left
        if m > 0:
            if used <= m:
                return m - used, p, False, True
            used -= m
        if not per:
            return 0, 0, True, False
        lost = int(used // per)                 # each period that runs out completely is gone
        if lost >= p:
            return 0, 0, True, False
        return per - (used - lost * per), p - lost, False, False

    def stop_my_clock(self):
        """My move is in: settle the clock. False if I had already run out."""
        if not self.turn_start:
            return True
        left, periods, out, in_main = self.remaining()
        self.stop_timer()
        self.turn_start = None
        if out:
            asyncio.create_task(self.finish(self.ai, "time"))
            return False
        if in_main:
            self.main_left = left
        else:
            self.main_left = 0
            self.periods_left = periods          # the period resets after a move made in time
        return True

    async def watch_clock(self, at_move):
        while self.phase == "play" and len(self.moves) == at_move and self.turn_start:
            left, periods, out, _ = self.remaining()
            if out:
                self.turn_start = None
                await self.finish(self.ai, "time")
                return
            await asyncio.sleep(min(max(left, 0.05), 1.0))

    def clock(self):
        tm = self.to_move() if self.phase == "play" else None
        main, per, cnt = self.tc
        # in byo-yomi marked byo (the page shows the periods left); over: as it stood at the end (as tygem_ai.ts)
        final = getattr(self, "final_clock", None)
        if final:
            mine = {"period_time": per, **final}
        elif self.main_left > 0:
            mine = {"main": self.main_left, "periods": self.periods_left, "period_time": per}
        else:
            mine = {"main": per, "periods": max(self.periods_left - 1, 0), "period_time": per, "byo": True}
        elapsed = time.time() - self.turn_start if (self.turn_start and tm == self.me) else 0
        ai = {"text": "AI — no clock"}
        return {"to_move": tm, "elapsed": elapsed, "last_move": 1 if tm == self.me else None, "paused": False,
                self.me: mine, self.ai: ai}

    # ---------- the end ----------
    async def resign(self):
        if self.phase not in ("play", "stone removal"):
            raise RuntimeError("The game is over")
        if self.phase == "play" and not self.stop_my_clock():
            return
        await self.finish(self.ai, "resignation")

    def toggle_dead(self, x, y):
        if self.phase != "stone removal":
            raise RuntimeError("Not counting yet")
        if not (0 <= x < self.n and 0 <= y < self.n):    # -1 would wrap to the far edge
            raise RuntimeError("That point isn't on the board")
        if not self.board.b[y][x]:
            raise RuntimeError("Tap a stone")
        g, _ = self.board.group(x, y)
        if (x, y) in self.removed:
            self.removed -= g
        else:
            self.removed |= g

    async def accept_score(self):
        if self.phase != "stone removal":
            raise RuntimeError("Not counting yet")
        s = self.board.score(self.removed, self.komi)
        self.score = s
        diff = s["black"] - s["white"]
        if diff == 0:
            await self.finish(None, "draw", margin=0)
        else:
            await self.finish("black" if diff > 0 else "white", f"{abs(diff):g} points", margin=abs(diff))

    async def finish(self, winner, how, margin=0, report=True):
        if self.phase == "finished":
            return
        self.finished_at = time.time()
        was = self.phase
        self.phase = "finished"
        self.winner, self.outcome = winner, how
        # my clock as it stood at the end: out of time at 0:00, or what was left when I resigned on my turn (as tygem_ai.ts)
        if how == "time" and winner == self.ai:
            self.final_clock = {"main": 0, "periods": 0, "out": True}
        elif self.turn_start:
            left, periods, out, in_main = self.remaining()
            self.final_clock = ({"main": 0, "periods": 0, "out": True} if out else {"main": left, "periods": self.periods_left} if in_main
                                else {"main": left, "periods": max(periods - 1, 0), "byo": True})
        self.turn_start = None
        self.stop_timer()
        if report and was in ("play", "stone removal"):
            try:
                await self.report(winner, how, margin)
            except Exception as e:
                log.info("Tygem AI result report: %r", e)
        await self.o.push_game(self)
        await asyncio.sleep(1)
        await self.close()

    async def report(self, winner, how, margin):
        """GAME_DONE_IND (114) to the AI server, as the Tygem app sends it."""
        if how == "resignation":
            code = WIN[f"{winner}_resign"]
        elif how == "time":
            code = WIN[f"{winner}_time"]
        elif winner is None:
            code = WIN["draw"]
        else:
            code = WIN[winner]
        owner = 0 if winner == self.me else 1
        main, per, cnt = self.tc
        body = (struct.pack(">HBB", 0, owner, 1) + b"AI_KataGo".ljust(15, b"\0") +
                struct.pack(">BBBHHBBII", self.level, code, 0, int(margin * 10), len(self.moves), 0, 0, 0, 0))
        await self.send(114, body)
        try:
            r = await asyncio.wait_for(self.rsp.get(), 3)
            if r:
                log.info("Tygem AI after result: %s", r)
        except asyncio.TimeoutError:
            pass

    def time_text(self):
        main, per, cnt = self.tc
        return (f"{main // 60} min + " if main else "") + f"{cnt}×{per}s"

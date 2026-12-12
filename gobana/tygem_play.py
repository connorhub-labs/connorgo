"""Playing people on Tygem from Gobana (room-server protocol, from the Tygem web client; see research/TYGEM.md).

The whole game runs on a room server (Gobana uses Global, ws://101.33.79.65:12420) with an account session:
- Players online: WHO_REQ 20 (top of the list) and USER_WHO_REQ 29 (a grade range) -> WHO_RSP 21 / USER_WHO_RSP 30,
  updates in WHO_EVENT_RSP 22.
- Challenge: INVITE_REQ 67 (pos 1 = 19x19, 12 = 13x13, 10 = 9x9). The other side answers INVITE_RSP 68
  (response 1 = accepts). The challenger then creates a room (CREATE_REQ 54 -> CREATE_RSP 55), invites the other
  player into it (INVITE_REQ pos 2 = "join my room"), and the other player joins (JOIN_REQ 56 -> JOIN_RSP 57).
- Game settings: the room's host sends MATCH_REQ 69; the other side answers MATCH_RSP 70 (response 1 = agree,
  sender/receiver swapped and dolsel flipped); the host then sends MATCH_IND 113, which starts the game for both.
- Moves: MOVE_IND_EX 124 (compact stone), MOVE_IND 104 (gibo text, used for "SKI" passes), PASS_IND 105, clocks in
  TIME_IND 125. Resign: LOSE_IND 112, after which the WINNER's client sends DONE_IND 114 with the result. A time loss
  is also reported by the winner. Counting: each client asks the server to count (COUNTING_REQ 246 -> RSP 247), each
  confirms that count (STORE_INFO 131 type 170 + USER_IND 123 CHILD_RESULT_RSP), and then DONE_IND.
Tygem allows one session per account: while this session is on, the Tygem app can't sign in with the same account.
"""
import asyncio, logging, math, random, struct, time

import aiohttp

import tygem_ai

log = logging.getLogger("goclient.tygem")
PLAY_URL = "ws://ga-ph1bmfwk-intl.tencentcloudga024.cn:12420"   # Global (tygem.SERVERS[3]; was 101.33.79.65)


def _play_url():
    """the Global room server's address now (it follows Tygem's config.js: tygem.refresh_servers)"""
    import tygem
    return tygem.room_url(tygem.GLOBAL)
P = {"PING": 77, "PONG": 78, "LOGIN_REQ": 165, "LOGIN_RSP": 152, "SINFO": 88, "WHO_REQ": 20, "WHO_RSP": 21,
     "WHO_EVENT": 22, "USER_WHO_REQ": 29, "USER_WHO_RSP": 30, "INVITE_REQ": 67, "INVITE_RSP": 68, "CREATE_REQ": 54,
     "CREATE_RSP": 55, "JOIN_REQ": 56, "JOIN_RSP": 57, "UNJOIN_REQ": 61, "MATCH_REQ": 69, "MATCH_RSP": 70,
     "MATCH_IND": 113, "MOVE": 104, "MOVE_EX": 124, "PASS": 105, "DEAD_REQ": 106, "DEAD_RSP": 107, "LOSE": 112,
     "DONE": 114, "TIME": 125, "USER_IND": 123, "STORE_INFO": 131, "USERINFO_REQ": 145, "USERINFO_RSP": 146,
     "COUNTING_REQ": 246, "COUNTING_RSP": 247}
POS_GAMEJOIN = 2
POS_FOR_SIZE = {19: 1, 13: 12, 9: 10}
SIZE_FOR_POS = {v: k for k, v in POS_FOR_SIZE.items()}
# invitation kinds Gobana can't take: 11 = 11×11; 100-104 = Tygem's separate Go Server games
POS_OTHER = {11: "an 11×11 game", 100: "a Go Server game", 101: "a 9-line Go Server game", 102: "a Go Server score game",
             103: "an omok game", 104: "a renju game"}
REQUEST_WAIT_S = 14                               # the requesting Tygem client keeps its request 15 s (TIME_WAITREQ)
OFFER_WAIT_S = 120                                # how long a host's game settings can be answered here
LINE_SETUP = {9: 2, 13: 8, 19: 0}                 # ROOMSETUP_LINE9 / LINE13
# main seconds, byo-yomi seconds, periods (Tygem's lists: main 0/60/300/600/..., byo 15/20/30/40/60, periods 1/3/5)
TIMES = {"live": (600, 30, 3), "live_fast": (300, 30, 3), "blitz": (60, 20, 3), "correspondence": (3600, 60, 3)}
WIN = {"black": 0, "white": 1, "draw": 2, "black_resign": 3, "white_resign": 4, "black_time": 7, "white_time": 8}
CHILD_WITHDRAW_REQ, CHILD_WITHDRAW_RSP, CHILD_EQUAL_REQ, CHILD_EQUAL_RSP, CHILD_RESULT_RSP = 193, 194, 195, 196, 198
TYPE_PROCESS = 170
START_DEADSTONE, WHITE_RESULT, BLACK_RESULT, SHOW_AUTOGEGA = 1, 4, 5, 8
AGREE_SECONDS = 20                                # the Tygem client's agree box closes after 20 s and then answers no
COUNT_ACTION = 2                                  # PK_COUNTING_REQ: count a game in a room (from the server's record)
CB_BLACK_DEAD, CB_WHITE_DEAD = 3, 4               # board codes in PK_COUNTING_RSP (19 × 19, index 19·x + y)


def pad(b, n):
    return (b or b"")[:n].ljust(n, b"\0")


def round1(x):
    """to one decimal, halves up (as Math.round in tygem_play.ts)"""
    return math.floor(x * 10 + 0.5) / 10


def tygem_count_score(b_zip, w_zip, b_dead, w_dead, gongje, dum):
    """Tygem's count as a score: margin = Black's territory + White's dead − White's territory − Black's dead, minus
    the even-game komi (gongje, tenths) or plus the handicap game's dum, as the Tygem client works it out."""
    zip10 = 10 * (b_zip + w_dead + dum - (w_zip + b_dead)) - gongje
    return {"black": b_zip + w_dead + dum, "white": w_zip + b_dead + gongje / 10, "black_terr": b_zip, "white_terr": w_zip,
            "black_pris": w_dead, "white_pris": b_dead, "komi": gongje / 10 if gongje else -dum, "margin": zip10 / 10,
            "source": "tygem"}


def fmt_result(s):
    """B+2.5, W+0.5 or a draw"""
    d = round1(s["black"] - s["white"])
    return f"B+{d:g}" if d > 0 else f"W+{-d:g}" if d < 0 else "a draw"


def estimate_dead(board):
    """Gobana's own guess at the dead stones, for when Tygem's count doesn't come (as tygem_play.ts): a group is dead
    when, counting its own colour as open space, its area is walled in by the other colour alone, under half the
    board, and holds only a few of its stones."""
    n, b, seen, out = board.n, board.b, set(), []
    for y in range(n):
        for x in range(n):
            c = b[y][x]
            if not c or (x, y) in seen:
                continue
            area, stones, border, st = {(x, y)}, [], set(), [(x, y)]
            while st:
                px, py = st.pop()
                if b[py][px] == c:
                    stones.append((px, py))
                for nx, ny in ((px - 1, py), (px + 1, py), (px, py - 1), (px, py + 1)):
                    if not (0 <= nx < n and 0 <= ny < n):
                        continue
                    v = b[ny][nx]
                    if v and v != c:
                        border.add(v)
                    elif (nx, ny) not in area:
                        area.add((nx, ny)); st.append((nx, ny))
            seen.update(stones)
            if len(border) == 1 and len(area) * 2 < n * n and len(stones) <= 6 and len(stones) * 4 <= len(area):
                out += stones
    return sorted(out)


def enc_time(seconds, periods, in_byo, black):
    s = max(0, int(seconds))
    w = ((s // 3600) & 31) << 24 | ((s % 3600) // 60) << 16 | (s % 60) << 8 | (periods & 255)
    if in_byo:
        w |= 1 << 29
    if black:
        w |= 1 << 30
    return w


def dec_time(w):
    """-> (seconds, periods, in_byo, is_black)"""
    v = w & ((1 << 29) - 1)
    return ((v >> 24) & 31) * 3600 + ((v >> 16) & 255) * 60 + ((v >> 8) & 255), v & 255, bool(w & (1 << 29)), bool(w & (1 << 30))


class Person:
    """A player as the server names them: raw id bytes (15), grade, login nick, text code."""
    def __init__(self, raw, geuk, nick, scode):
        self.raw, self.geuk, self.nick, self.scode = pad(raw, 15), geuk, nick, scode

    def block(self):
        """id[15] geuk nick[10] rsvd sCode (the layout used by invites, passes, resigns ...)"""
        return self.raw + bytes([self.geuk]) + pad(self.nick.encode(), 10) + bytes([0, self.scode])


def parse_person(d, p):
    from tygem import text, text_sc
    return Person(d[p:p + 15], d[p + 15], text(d[p + 16:p + 26]), d[p + 27]), text_sc(d[p:p + 15], d[p + 27])


class Clock:
    """One player's clock: main time, then byo-yomi periods (or Fischer / absolute)."""
    def __init__(self, main, per, cnt, fischer=0):
        self.main, self.per, self.cnt, self.fischer = float(main), per, cnt, fischer
        self.periods = cnt
        self.start = None
        self.limited = main > 0 or per > 0
        self.final = None    # the clock as it stood at the game's end (or when it ran out), as tygem_play.ts

    def left(self, now=None):
        """(seconds left in main or the current period, periods left, out of time, in byo-yomi)"""
        if self.final:
            return self.final
        used = ((now or time.time()) - self.start) if self.start else 0
        if self.main > 0 or self.fischer:
            if used <= self.main:
                return self.main - used, self.periods, False, False
            used -= self.main
            if self.fischer or not self.per:
                return 0, 0, True, False
        if not self.per:
            return 0, 0, True, False
        lost = int(used // self.per)
        if lost >= self.periods:
            return 0, 0, True, True
        return self.per - (used - lost * self.per), self.periods - lost, False, True

    def run(self):
        self.start = time.time()

    def freeze(self, out=False):
        """The game is over: keep the clock as it stands now; out of time shows 0:00."""
        l = self.left()
        self.start = None
        if not self.limited:
            return
        self.final = (0, 0, True, l[3] or bool(self.per)) if out or l[2] else l

    def stop(self):
        if not self.start:
            return True
        left, periods, out, byo = self.left()
        self.start = None
        if out:
            self.final = (0, 0, True, byo)
            return False
        if byo:
            self.main, self.periods = 0, periods
        else:
            self.main = left + (self.per if self.fischer == 1 else 0)
        return True

    def word(self, black):
        left, periods, out, byo = self.left()
        return enc_time(left, periods, byo, black)


class HumanGame:
    def __init__(self, sess, room, match, me_color, opp, host):
        self.s, self.room, self.m = sess, room, match
        self.id = f"r{room}"
        self.me, self.opp_color = me_color, "white" if me_color == "black" else "black"
        self.opp, self.host = opp, host
        self.owner = 0 if host else 1
        self.n = match.get("boardsize") or 19
        from tygem import handicap_points
        self.hcap = match["rule"] if 1 < match.get("rule", 0) <= 9 else 0   # Black's stones are placed; White moves first
        self.stones = handicap_points(self.n, self.hcap)
        self.board = self.fresh_board()
        self.moves = []
        self.phase = "play"
        self.removed = set()
        self.outcome, self.winner, self.score = "", None, None
        t, sec, cnt, fis = match["time"], match["sec"], match["seccnt"], match.get("fischer", 0)
        self.clocks = {"black": Clock(t, sec, cnt, fis), "white": Clock(t, sec, cnt, fis)}
        self.komi = match.get("komi", 6.5)
        self.result_mine = self.result_partner = None
        self.done_sent = False
        self.tygem_count = None         # Tygem's count of this position (COUNTING_RSP): the count both players agree to
        self.tygem_dead = set()         # the dead stones in Tygem's count
        self.count_asked = 0            # when we asked the server to count (0 = not waiting)
        self.agree_by = 0               # when the time to agree runs out (0 = not running)
        self.count_req = 0
        self.timers = set()
        self.started = time.time()
        self.run_clock()
        self.watch = asyncio.create_task(self.clock_watch())

    def later(self, secs, fn):
        """Run fn after secs (as tygem_play.ts's later); fn checks the game is still where it was."""
        async def run():
            await asyncio.sleep(secs)
            try:
                await fn()
            except Exception as e:
                log.info("Tygem game %s: %r", self.room, e)
        t = asyncio.create_task(run())
        self.timers.add(t)
        t.add_done_callback(self.timers.discard)

    def removed_sorted(self):
        return [list(p) for p in sorted(self.removed)]

    # ---------- helpers ----------
    def colour_at(self, i):
        return "black" if (i % 2 == 0) == (self.hcap == 0) else "white"

    def to_move(self):
        return self.colour_at(len(self.moves))

    def fresh_board(self):
        b = tygem_ai.Board(self.n)
        for x, y in self.stones:
            b.b[y][x] = 1
        return b

    def run_clock(self):
        """As on Tygem: no clock runs before the first move is on the board."""
        for ck in self.clocks.values():
            if ck.start:
                ck.stop()
        if self.moves and self.phase == "play":
            self.clocks[self.to_move()].run()

    def last_two_passes(self):
        return len(self.moves) >= 2 and self.moves[-1][0] < 0 and self.moves[-2][0] < 0

    def clock_msg(self):
        tm = self.to_move() if self.phase == "play" else None
        out = {"to_move": tm, "elapsed": 0, "last_move": 1 if tm and self.clocks[tm].start else None, "paused": self.phase == "stone removal"}  # not in a finished game
        for c in ("black", "white"):
            ck = self.clocks[c]
            left, periods, outt, byo = ck.left()
            if outt and ck.final:
                out[c] = {"main": 0, "periods": 0, "period_time": ck.per, "out": True}
            elif byo:      # left = what's left of the current period (the page shows "0:17 ×3")
                out[c] = {"main": left, "periods": max(periods - 1, 0), "period_time": ck.per, "byo": True}
            else:
                out[c] = {"main": left, "periods": ck.periods if (ck.per and not ck.fischer) else 0,
                          "period_time": ck.per if not ck.fischer else 0}
        return out

    # ---------- sending ----------
    async def send_time(self):
        mine = self.clocks[self.me].word(self.me == "black")
        theirs = self.clocks[self.opp_color].word(self.opp_color == "black")
        # clock words are little-endian on the wire (the Tygem client byte-swaps them before writing)
        await self.s.send(P["TIME"], struct.pack(">HBB", self.room, self.owner, 1) + struct.pack("<II", mine, theirs))

    async def play(self, x, y):
        if self.phase != "play":
            raise RuntimeError("The game isn't in play")
        # (no check of Gobana's own clock: Tygem decides a time loss)
        if getattr(self, "sending", False):
            raise RuntimeError("Your last move is still being sent")
        if self.to_move() != self.me:
            raise RuntimeError("It's your opponent's turn")
        self.sending = True             # claim the turn before any network wait, so a second tap can't send too
        try:
            await self._play(x, y)
        finally:
            self.sending = False

    async def _play(self, x, y):
        c = 1 if self.me == "black" else 2
        if x >= 0:
            test = tygem_ai.Board(self.n)
            test.b = [row[:] for row in self.board.b]
            test.ko, test.caps = self.board.ko, dict(self.board.caps)
            err = test.play(x, y, c)
            if err:
                raise RuntimeError(err)
        was_running = bool(self.clocks[self.me].start)
        self.clocks[self.me].stop()
        num = len(self.moves) + 1
        try:
            if x >= 0:
                data = (0 if c == 1 else 1) << 15 | 1024 | (x & 31) << 5 | (y & 31)
                await self.s.send(P["MOVE_EX"], struct.pack(">HHIHH", self.room, data, self.s.unique.get(self.room, 0), num - 1, num + 1))
            else:
                txt = f"SKI 0 {num + 1}\n".encode()
                await self.s.send(P["MOVE"], struct.pack(">HBBIHH", self.room, self.owner, 1, self.s.unique.get(self.room, 0), num - 1, 0) + txt + b"\0")
        except Exception:
            if was_running:
                self.clocks[self.me].run()  # nothing went out: it's still your turn
            raise
        if x >= 0:
            self.board.play(x, y, c)
        else:
            try:
                await self.s.send(P["PASS"], self.cvn(self.opp))
            except Exception as e:      # the pass itself (SKI) went out; this is only the notice to the opponent
                log.warning("Tygem game %s: pass notice not sent: %r", self.room, e)
            self.board.ko = None
        self.moves.append([x, y])
        self.run_clock()
        await self.send_time()
        await self.s.push(self)
        if self.last_two_passes():
            await self.start_counting()

    def cvn(self, who, response=0, subcmd=0, zipcnt=0, broad=1):
        return struct.pack(">HBB", self.room, self.owner, broad) + who.block() + struct.pack(">BBH", response, subcmd, zipcnt)

    async def resign(self):
        if self.phase not in ("play", "stone removal"):
            raise RuntimeError("The game is over")
        await self.s.send(P["LOSE"], self.cvn(self.opp))
        self.phase = "ending"
        await self.s.push(self)
        asyncio.create_task(self.fallback_done(self.opp_color, "resignation", 10))

    async def fallback_done(self, winner, how, after):
        """If the other client never reports the result, report it ourselves (as the Tygem app does when the
        opponent has left)."""
        await asyncio.sleep(after)
        if self.phase != "finished":
            await self.send_done(winner, how)

    async def send_done(self, winner, how, margin=0):
        if self.done_sent:
            return
        self.done_sent = True
        try:
            await self._send_done(winner, how, margin)
        except Exception:
            self.done_sent = False      # didn't go out: a later notice or the fallback can try again
            raise

    async def _send_done(self, winner, how, margin=0):
        if how == "resignation":
            code = WIN[f"{winner}_resign"]
        elif how == "time":
            code = WIN[f"{winner}_time"]
        elif winner is None:
            code = WIN["draw"]
        else:
            code = WIN[winner]
        w = self.s.me if winner == self.me else self.opp
        wt = self.clocks["white"].word(False)
        bt = self.clocks["black"].word(True)
        body = (struct.pack(">HBB", self.room, self.owner, 1) + w.raw + bytes([w.geuk]) +
                struct.pack(">BBHHBB", code, 0, int(round(margin * 10)), len(self.moves), w.scode, 0) + struct.pack("<II", wt, bt))
        await self.s.send(P["DONE"], body)

    # ---------- counting ----------
    # As the Tygem client (and tygem_play.ts): after two passes the host announces counting, EACH client asks the
    # server to count (PK_COUNTING_REQ), and the server answers with the territory, the dead stones and a board map of
    # them (PK_COUNTING_RSP). That count, with its dead stones marked, is what both agree to (20 s, then it's a no) and
    # the only one reported. Only if it doesn't come does Gobana mark its own guess for the person to check.
    async def start_counting(self):
        if self.phase != "play":
            return
        self.phase = "stone removal"
        for c in self.clocks.values():
            c.stop()
        self.result_mine = self.result_partner = None
        self.score, self.tygem_count, self.tygem_dead, self.removed, self.agree_by = None, None, set(), set(), 0
        if self.host:
            await self.process(START_DEADSTONE, 1)
            await self.process(SHOW_AUTOGEGA, 1)
        await self.ask_tygem_count()
        await self.s.push(self)

    def count_komi(self):
        """Tygem's komi for its count -> (gongje, dum): an even game has 6.5 (7.5 Chinese) taken from Black's side
        (gongje, tenths); a handicap game has dum points added to Black's."""
        if self.m.get("rule", 0) == 0:
            return (75 if self.m.get("china") else 65), 0
        return 0, self.m.get("dum", 0)

    async def ask_tygem_count(self):
        """PK_COUNTING_REQ: room, client mode, module 1, action, board size, rule, komi byte, our board id, an empty
        board (the server uses its own record), 3 reserved bytes, no SGF."""
        gongje, dum = self.count_komi()
        rule = self.m.get("rule", 0)
        self.count_req = (self.count_req + 1) & 0xFF
        bid = ((self.room & 0xFFFF) << 8) | self.count_req
        self.count_asked = time.time()
        try:
            await self.s.send(P["COUNTING_REQ"], struct.pack(">HBBBBBBI", self.room, 0, 1, COUNT_ACTION, self.n, rule,
                                                             gongje if rule == 0 else dum, bid) + bytes(361 + 3 + 4))
        except Exception as e:
            log.info("Tygem game %s: count request not sent: %r", self.room, e)
            await self.count_failed()
            return
        asked = self.count_asked

        async def check():
            if self.phase == "stone removal" and self.count_asked == asked and not self.tygem_count:
                await self.count_failed()
        self.later(self.s.count_wait, check)

    async def on_count_rsp(self, d):
        """PK_COUNTING_RSP: room, error, mode, action, size, rule, komi, Chinese rule, 3 reserved, then (signed 16-bit)
        White's territory, Black's territory, White's dead, Black's dead, the captures, our board id, and a 19 × 19
        map (index 19·x + y): 3 = a dead black stone, 4 = a dead white stone. A dead stone counts once."""
        if self.phase != "stone removal" or self.result_mine or len(d) < 32:
            return
        if d[6] != 0:
            log.info("Tygem game %s: Tygem couldn't count (error %s)", self.room, d[6])
            await self.count_failed()
            return
        w_zip, b_zip, w_dead, b_dead = struct.unpack_from(">hhhh", d, 16)
        dead, odd = set(), 0
        if len(d) >= 32 + 361:
            for x in range(self.n):
                for y in range(self.n):
                    code = d[32 + 19 * x + y]
                    if code not in (CB_BLACK_DEAD, CB_WHITE_DEAD):
                        continue
                    if self.board.b[y][x] == (1 if code == CB_BLACK_DEAD else 2):
                        dead.add((x, y))
                    else:
                        odd += 1
        if odd:
            log.info("Tygem game %s: %s dead stones in Tygem's count aren't on Gobana's board", self.room, odd)
        self.tygem_count = tygem_count_score(b_zip, w_zip, b_dead, w_dead, *self.count_komi())
        self.tygem_dead = set(dead)
        self.removed = dead
        self.score = self.tygem_count
        self.count_asked = 0
        self.start_agree_time()
        await self.s.push(self)

    async def count_failed(self):
        """Tygem's count didn't come: mark what Gobana thinks is dead, for the person to check before accepting."""
        if self.phase != "stone removal" or self.tygem_count or self.result_mine:
            return
        self.count_asked = 0
        self.removed = set(estimate_dead(self.board))
        self.score = None
        self.start_agree_time()
        await self.s.notice("Tygem didn't send its count, so Gobana marked the stones it thinks are dead. Check them "
                            "(tap a stone to change it) before you accept: Accept reports the score your marks give")
        await self.s.push(self)

    def start_agree_time(self):
        """As long as the Tygem app's agree box: then it's a no, and play continues."""
        self.agree_by = by = time.time() + AGREE_SECONDS

        async def over():
            if self.phase != "stone removal" or self.agree_by != by:
                return
            if not self.result_mine:
                await self.reject_score(f"You didn't accept within {AGREE_SECONDS} seconds, so (as in the Tygem app) "
                                        "that counts as no — play continues")
            elif not self.result_partner:
                await self.s.notice(f"{self.opp.nick} hasn't answered the count yet. If they don't agree, play continues")
        self.later(self.s.agree_wait, over)

    def marks_score(self):
        """The score the current marks give, Tygem's way (a dead stone counts once)."""
        return self.board.score(self.removed, self.komi, False)

    def marks_match_tygem(self):
        return self.removed == self.tygem_dead

    async def process(self, progress, result):
        white = self.me == "white"
        mine = self.clocks[self.me].word(not white)
        theirs = self.clocks[self.opp_color].word(white)
        wt, bt = (mine, theirs) if white else (theirs, mine)
        data = struct.pack("<BBBBII", progress, 2 if white else 1, result, 0, wt, bt)
        await self.s.send(P["STORE_INFO"], struct.pack(">HBB", self.room, TYPE_PROCESS, 1) + data)

    def toggle_dead(self, x, y):
        if self.phase != "stone removal":
            raise RuntimeError("Not counting yet")
        if not (0 <= x < self.n and 0 <= y < self.n):
            raise RuntimeError("That point isn't on the board")
        if self.result_mine:
            raise RuntimeError("You've already accepted this count — reject it first to change the dead stones")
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
        if self.result_mine:
            return
        if not self.tygem_count and self.count_asked:
            raise RuntimeError("Tygem is still counting — wait a moment")
        if self.tygem_count and not self.marks_match_tygem():
            # the other player's app agrees to Tygem's count and reports it: Gobana never reports a different one
            raise RuntimeError("Your marks aren't Tygem's count, and Tygem's count is what both players agree to: tap the "
                               "stones back to match it, or tap Don't accept to play on. Tygem's count: "
                               + fmt_result(self.tygem_count))
        self.score = self.tygem_count or self.marks_score()
        self.result_mine = True
        try:
            await self.process(WHITE_RESULT if self.me == "white" else BLACK_RESULT, 1)
            await self.s.send(P["USER_IND"], self.cvn(self.opp, response=1, subcmd=CHILD_RESULT_RSP, broad=0))
        except Exception:
            self.result_mine = None
            raise
        await self.check_both()
        # (no fallback that reports our count alone: a result is only sent once both players agreed)

    async def reject_score(self, why="You didn't accept the count — play continues"):
        if self.phase != "stone removal":
            raise RuntimeError("Not counting")
        # as the Tygem client's No: its result progress with 0, then the answer to the other player
        try:
            await self.process(WHITE_RESULT if self.me == "white" else BLACK_RESULT, 0)
        except Exception as e:
            log.info("Tygem game %s: %r", self.room, e)
        await self.s.send(P["USER_IND"], self.cvn(self.opp, response=0, subcmd=CHILD_RESULT_RSP, broad=0))
        await self.back_to_play(why)

    async def check_both(self):
        """Both agreed: report the agreed count (only ever after both said yes, and only the count both saw)."""
        if self.result_mine and self.result_partner and self.phase == "stone removal" and self.score:
            await asyncio.sleep(self.s.check_both_delay)   # usually the other client's DONE_IND arrives first; it decides
            # look again after the wait: a rejection and a new count may have happened meanwhile
            if self.phase == "stone removal" and self.result_mine and self.result_partner and self.score:
                diff = round1(self.score["black"] - self.score["white"])
                winner = None if diff == 0 else ("black" if diff > 0 else "white")
                await self.send_done(winner, "score", abs(diff))

    async def back_to_play(self, why):
        if self.phase == "stone removal":
            # as the Tygem client going back to the game (RemoveDeadStoneReturnDaekuk): SHOW_AUTOGEGA off
            try:
                await self.process(SHOW_AUTOGEGA, 0)
            except Exception:
                pass
        self.phase = "play"
        self.removed = set()
        self.score, self.tygem_count, self.tygem_dead, self.count_asked, self.agree_by = None, None, set(), 0, 0
        self.result_mine = self.result_partner = None
        self.run_clock()
        await self.s.notice(why)
        await self.s.push(self)

    # ---------- clock watch: report the opponent's time loss ----------
    async def clock_watch(self):
        try:
            while self.phase in ("play", "stone removal", "ending"):
                await asyncio.sleep(1)
                if self.phase != "play":
                    continue
                # our own turn: TIME every second while our clock runs, as the Tygem client does (capture
                # 2026-12-04); the other app sets our clock from it
                if (self.to_move() == self.me and self.clocks[self.me].start and not getattr(self, "sending", False)
                        and self.s.time_every_second):
                    try:
                        await self.send_time()
                    except Exception:
                        pass
                    continue
                ck = self.clocks[self.opp_color]
                if self.to_move() == self.opp_color and ck.start:
                    left, periods, out, byo = ck.left(time.time() - 3)     # 3 s grace for lag
                    if out:
                        self.phase = "ending"
                        await self.send_done(self.me, "time")
                        asyncio.create_task(self.s.push(self))
        except asyncio.CancelledError:
            pass

    # ---------- receiving ----------
    async def on_move(self, num, col, x, y):
        """col 1 = black, 2 = white; num = move number (1-based); x < 0 = pass"""
        if self.phase not in ("play", "stone removal"):
            return
        if num <= len(self.moves):
            return                             # our own move echoed, or a repeat
        if num != len(self.moves) + 1:
            log.warning("Tygem game %s: move %s arrived, expected %s", self.room, num, len(self.moves) + 1)
        colour = "black" if col == 1 else "white"
        if colour == self.me:
            return
        if self.phase == "stone removal":
            await self.back_to_play("Your opponent played on — counting cancelled")
        self.clocks[colour].stop()
        if x >= 0:
            err = self.board.play(x, y, col)
            if err:
                # Gobana's board and Tygem's disagree: playing on would show a wrong board and count it wrong
                log.warning("Tygem game %s: opponent move %s,%s rejected locally: %s", self.room, x, y, err)
                await self.s.notice("Gobana lost track of this Tygem board — please finish the game in the Tygem app")
                self.phase, self.outcome, self.winner = "finished", "board out of sync — see the Tygem app", None
                self.watch.cancel()
                await self.s.push(self)
                return
        else:
            self.board.ko = None
        self.moves.append([x, y])
        self.run_clock()
        await self.s.push(self)
        if self.last_two_passes():
            await self.start_counting()

    def on_time(self, w1, w2):
        """TIME_IND from the opponent: their clock (we keep our own). Words for our colour are ignored. As in the Tygem
        client, the first word's Black bit says whose word is whose (set: Black's then White's)."""
        now = time.time()
        first_black = dec_time(w1)[3]
        for w, colour in ((w1, "black" if first_black else "white"), (w2, "white" if first_black else "black")):
            secs, periods, byo, _black = dec_time(w)
            if colour == self.me:
                continue
            c = self.clocks[colour]
            if byo:
                c.main, c.periods = 0, max(periods, 1)
                if c.start:
                    c.start = now - max(0, c.per - secs)
            else:
                c.main = float(secs)
                if c.start:
                    c.start = now

    async def on_done(self, response, zipcnt):
        from tygem import RESULTS
        winner, how = RESULTS.get(response, (None, ""))
        if response in (0, 1):
            how = f"{zipcnt / 10:g} points" if zipcnt else "points"
            # Tygem's count is the result; drop Gobana's own breakdown if it came out differently, and say so (as
            # tygem_play.ts: the marks that counted were the other player's)
            if self.score:
                mine, theirs = self.score["black"] - self.score["white"], (1 if response == 0 else -1) * zipcnt / 10
                if abs(mine - theirs) > 0.01:
                    self.score = None
                    tygem_says = f"{'B' if theirs > 0 else 'W'}+{abs(theirs):g}"
                    marks_say = f"{'B' if mine > 0 else 'W'}+{abs(mine):g}" if mine else "0"
                    if self.phase in ("stone removal", "ending"):
                        await self.s.notice(f"Tygem's count ({tygem_says}) isn't what your marks gave ({marks_say}) — "
                                            f"the marks made by {self.opp.nick} were counted")
        self.phase, self.winner, self.outcome = "finished", winner, how or ("" if winner else "draw")
        time_loser = ("white" if winner == "black" else "black") if how == "time" and winner else None
        for col, c in self.clocks.items():
            c.freeze(col == time_loser)    # the loser on time shows 0:00, not the time at the turn's start
        self.watch.cancel()
        await self.s.push(self)

    async def on_lose(self):
        """The opponent resigned: the winner reports the result."""
        if self.phase in ("finished",):
            return
        self.phase = "ending"
        await self.send_done(self.me, "resignation")
        await self.s.push(self)


class PlaySession:
    def __init__(self, owner):
        self.o = owner
        self.ws = None
        self.key = 0
        self.ready = None
        self.task = None
        self.me = None                      # Person
        self.me_id = ""
        self.users = {}                     # nick -> dict (+ "person")
        self.requests = {}                  # nick -> {"person", "pos", "room", "t"}
        self.offers = {}                    # nick -> {"d", "t", "text", "room"}: host's game settings to accept
        self.fixed_size = 19
        self.outgoing = {}                  # nick -> {"settings", "t", "person"}
        self.fixed = None                   # nick of the opponent we're setting up a game with
        self.pending_settings = {}          # room -> settings (as host)
        self.unique = {}                    # room -> my unique id in that room
        self.host_rooms = set()
        self.left_rooms = set()     # finished games' rooms we've left
        self.joined = {}                    # room -> Event: the invited player has entered my room
        self.games = {}                     # room -> HumanGame
        self.last_use = time.time()
        self.error = None
        self.info_wait = None
        self.check_both_delay = 1.5         # seconds; as tygem_play.ts (tests shorten these)
        self.count_wait = 10                # how long Tygem's count may take before Gobana marks its own guess
        self.agree_wait = AGREE_SECONDS + 1  # the agree time, plus a second for the other app's answer
        self.time_every_second = True       # TIME every second on our turn, as the Tygem client

    @property
    def online(self):
        return self.ws is not None and not self.ws.closed and self.me is not None

    # ---------- connection ----------
    async def ensure(self):
        self.last_use = time.time()
        if self.online:
            return
        if not (self.task and not self.task.done()):
            self.error = None
            self.ready = asyncio.get_running_loop().create_future()
            self.task = asyncio.create_task(self.run())
        try:
            await asyncio.wait_for(asyncio.shield(self.ready), 15)
        except asyncio.TimeoutError:
            raise RuntimeError("Tygem didn't sign you in")

    async def send(self, cmd, body=b""):
        from tygem import add_crc
        pkt = struct.pack(">HBB", 4 + len(body), 19, cmd) + body
        if cmd == P["LOGIN_REQ"]:
            self.o.hub.gamelog.write_actions(server=self.o.name, op="tygem_out", cmd=cmd, hex="(login: not logged)")
        elif cmd not in (P["PONG"],):
            self.o.hub.gamelog.write_actions(server=self.o.name, op="tygem_out", cmd=cmd, hex=body[:240].hex())
        await self.ws.send_bytes(add_crc(pkt, self.key))

    async def run(self):
        from tygem import login_body
        cred = self.o.read_cred(self.o.name)
        try:
            if not cred:
                raise RuntimeError("Save your Tygem login first (Me → Manage logins)")
            async with aiohttp.ClientSession() as s:
                async with s.ws_connect(_play_url(), headers={"Origin": "http://localhost"}, heartbeat=None, timeout=10) as ws:
                    self.ws, self.key = ws, 0
                    await self.send(P["LOGIN_REQ"], login_body(cred[0], cred[1]))
                    idle = asyncio.create_task(self.idle_loop())
                    buf = b""
                    try:
                        async for m in ws:
                            if m.type != aiohttp.WSMsgType.BINARY:
                                break
                            d, p = buf + m.data, 0
                            while p + 4 <= len(d):
                                size = struct.unpack_from(">H", d, p)[0]
                                if size < 4 or p + size > len(d):
                                    break
                                pk, p = d[p:p + size], p + size
                                try:
                                    await self.on_packet(pk[3], pk)
                                except Exception:
                                    log.exception("Tygem play packet %s", pk[3])
                            buf = d[p:]
                    finally:
                        idle.cancel()
        except Exception as e:
            self.error = str(e)
            log.info("Tygem play session: %r", e)
        finally:
            self.ws, self.me = None, None
            if self.ready and not self.ready.done():
                self.ready.set_exception(RuntimeError(self.error or "Tygem closed the connection"))
            for g in list(self.games.values()):
                if g.phase in ("play", "stone removal", "ending"):
                    # Gobana can't rejoin a Tygem room, so end it here; Tygem decides the real result
                    # TODO(capture): resume packets 0x8e/0x86/0x8d/0x81 (qGo) have unknown bodies on the WebSocket
                    # servers; see the same note in ts/packages/core/src/tygem_play.ts for the capture needed.
                    g.phase, g.outcome, g.winner = "finished", "connection lost — see the Tygem app for the result", None
                    g.watch.cancel()
                    await self.notice("Lost the connection to Tygem during your game. Gobana can't rejoin it: "
                                      "finish it in the Tygem app if it's still going")
                    try:
                        await self.push(g)
                    except Exception:
                        pass
            await self.o.hub.broadcast(self.o.seeks_msg())

    async def idle_loop(self):
        while True:
            await asyncio.sleep(60)
            busy = any(g.phase in ("play", "stone removal", "ending") for g in self.games.values())
            if not busy and not self.outgoing and time.time() - self.last_use > 20 * 60:
                log.info("Tygem play session idle: signing out")
                await self.ws.close()
                return

    async def close(self):
        if self.ws:
            await self.ws.close()

    async def find(self, uid):
        """FIND_REQ 163 (id[15] geuk) -> FIND_RSP 72: is this player online, and where."""
        if not hasattr(self, "find_lock"):
            self.find_lock = asyncio.Lock()
        async with self.find_lock:        # replies don't say whom they're about: one lookup at a time
            self.find_wait = asyncio.get_running_loop().create_future()
            await self.send(163, pad(uid.encode(), 15) + b"\0")
            try:
                d = await asyncio.wait_for(self.find_wait, 8)
            finally:
                self.find_wait = None
        from tygem import text, text_sc, rank
        return {"id": text_sc(d[4:19], d[31]), "rank": rank(d[19]), "nick": text(d[20:30]), "pos": d[32], "hex": d[4:80].hex()}

    async def userinfo(self):
        """USERINFO_RSP for my account over this session (used by the profile while we're online)."""
        self.info_wait = asyncio.get_running_loop().create_future()
        await self.send(P["USERINFO_REQ"], pad(self.me.nick.encode(), 15) + b"\0")
        return await asyncio.wait_for(self.info_wait, 10)

    # ---------- packets ----------
    async def on_packet(self, cmd, d):
        from tygem import pong_value, text, text_sc, rank, parse_match
        if cmd not in (P["PING"], P["WHO_EVENT"], P["WHO_RSP"], P["USER_WHO_RSP"]):
            self.o.hub.gamelog.write_actions(server=self.o.name, op="tygem_in", cmd=cmd, hex=d[4:240].hex())
        if cmd == P["LOGIN_RSP"]:
            if d[4] != 1:
                self.error = ("you're signed in to Tygem somewhere else (the Tygem app?) — Tygem allows one sign-in"
                              if d[5] == 255 else f"Tygem refused the login (reason {d[5]})")
                await self.ws.close()
                return
            self.key = struct.unpack_from("<I", d, 8)[0]
            self.o.acct_ok, self.o.acct_error = True, None
        elif cmd == P["PING"]:
            await self.send(P["PONG"], struct.pack(">I", pong_value(struct.unpack_from(">I", d, 4)[0])))
        elif cmd == 220:
            # PK_GAME_IMMEDIATE_IND: the server's auto-match offers us as someone's partner (Type 0). The Tygem client
            # answers with the same packet: Type 1, Response 1/0, bAutoReject, RecvID := SendID (at 52). Gobana
            # can't follow an auto-match through: a no at once, as the client with game invitations turned off.
            body = bytearray(d[4:])
            if len(body) >= 67 and body[0] == 0:
                body[0], body[2], body[3] = 1, 0, 1
                body[4:19] = body[52:67]
                await self.send(220, bytes(body))
        elif cmd == P["SINFO"] and self.me is None:
            cred = self.o.read_cred(self.o.name)
            await self.send(P["USERINFO_REQ"], pad(cred[0].encode(), 15) + b"\0")
        elif cmd == P["USERINFO_RSP"]:
            nick = text(d[20:30])
            if self.me is None:
                self.me = Person(d[4:19], d[19], nick, d[31])
                self.me_id = text(d[4:19])
                await self.send(P["WHO_REQ"])
                # type 1 = a grade range (the plain WHO list only has the first 100 people)
                await self.send(P["USER_WHO_REQ"], bytes([0, 1, max(0, self.me.geuk - 6), min(40, self.me.geuk + 6)]))
                if self.ready and not self.ready.done():
                    self.ready.set_result(True)
            if self.info_wait and not self.info_wait.done():
                self.info_wait.set_result(d)
        elif cmd in (P["WHO_RSP"], P["WHO_EVENT"], P["USER_WHO_RSP"]):
            n = struct.unpack_from(">H", d, 4)[0]
            q = 8 + (4 if cmd == P["USER_WHO_RSP"] else 0)
            for _ in range(n):
                if q + 20 > len(d):
                    break
                if d[q] == 0 and q + 56 <= len(d):
                    e = d[q:q + 56]
                    nick = text(e[20:30])
                    person = Person(e[4:19], e[19], nick, e[31])
                    win, lose = struct.unpack_from(">II", e, 36)
                    self.users[nick] = {"nick": nick, "name": text_sc(e[4:19], e[31]), "geuk": e[19], "rank": rank(e[19]),
                                        "win": win, "lose": lose, "pos": e[53], "platform": e[54], "person": person}
                    q += 56
                else:
                    raw = d[q + 4:q + 19]
                    for k, u in list(self.users.items()):
                        if u["person"].raw == pad(raw, 15):
                            self.users.pop(k, None)
                    q += 20
            if cmd != P["WHO_EVENT"]:
                await self.o.hub.broadcast(self.o.seeks_msg())
        elif cmd == 72:
            if getattr(self, "find_wait", None) and not self.find_wait.done():
                self.find_wait.set_result(d)
        elif cmd == P["INVITE_REQ"]:
            await self.on_invite(d)
        elif cmd == P["INVITE_RSP"]:
            await self.on_invite_rsp(d)
        elif cmd == P["CREATE_RSP"]:
            room, bok, _ch, uid = struct.unpack_from(">HBBI", d, 4) if len(d) >= 12 else (0, 0, 0, 0)
            who, self.creating = getattr(self, "creating", None), None      # the room is for this player
            if bok != 1:
                await self.notice("Tygem couldn't create the game room")
                self.fixed = None
                return
            self.unique[room] = uid
            self.host_rooms.add(room)
            opp = self.outgoing.get(who or self.fixed or "")
            if not opp:
                await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
                return
            self.pending_settings[room] = opp
            self.joined[room] = asyncio.Event()
            await self.send(101, struct.pack(">HBB", room, 0, 0))          # GAME_WHO_REQ: who is in my room
            await self.send(P["INVITE_REQ"], self.invite_body(opp["person"], POS_GAMEJOIN, room))
            asyncio.create_task(self.offer_settings_soon(room))
        elif cmd == P["JOIN_RSP"]:
            room, bok = struct.unpack_from(">HB", d, 4)
            if bok == 1:
                self.unique[room] = struct.unpack_from(">I", d, 4 + 4 + 15 + 1 + 10 + 2)[0]
                await self.send(101, struct.pack(">HBB", room, 0, 0))
            else:
                await self.notice(f"Couldn't join the game room (code {bok})")
                self.fixed = None
        elif cmd in (102, 103):                                           # GAME_WHO_RSP / _EVENT_RSP
            room = struct.unpack_from(">H", d, 4)[0]
            out = self.pending_settings.get(room)
            ev = self.joined.get(room)
            if out and ev and out["person"].raw.rstrip(b"\0") in d:
                if len(d) > 12 and d[12] == 1 and cmd == 103:                    # entry mode 1: they left my room
                    self.pending_settings.pop(room, None)
                    self.outgoing.pop(out["person"].nick, None)
                    self.fixed = None
                    await self.notice(f"{out['person'].nick} left the game room")
                    await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
                    await self.o.hub.broadcast(self.o.seeks_msg())
                else:
                    ev.set()
        elif cmd == P["MATCH_REQ"]:
            await self.on_match_req(d)
        elif cmd == P["MATCH_RSP"]:
            await self.on_match_rsp(d)
        elif cmd == P["MATCH_IND"]:
            await self.on_match_ind(d)
        else:
            room = struct.unpack_from(">H", d, 4)[0] if len(d) >= 6 else -1
            g = self.games.get(room)
            if g is None:
                return
            if cmd == P["MOVE_EX"]:
                _room, data, uid, cnt, seq = struct.unpack_from(">HHIHH", d, 4)
                col = 2 if data >> 15 else 1
                await g.on_move(seq - 1 if seq else cnt + 1, col, (data >> 5) & 31, data & 31)
            elif cmd == P["MOVE"]:
                _room, _own, _br, uid, cnt, _r = struct.unpack_from(">HBBIHH", d, 4)
                for line in d[16:].split(b"\0")[0].decode("latin-1").splitlines():
                    parts = line.split()
                    if len(parts) >= 6 and parts[0] == "STO":
                        await g.on_move(int(parts[2]) - 1, int(parts[3]), int(parts[4]), int(parts[5]))
                    elif len(parts) >= 3 and parts[0] == "SKI":
                        n = int(parts[2]) - 1
                        await g.on_move(n, 1 if g.colour_at(n - 1) == "black" else 2, -1, -1)
            elif cmd == P["TIME"]:
                _room, owner, _br = struct.unpack_from(">HBB", d, 4)
                w1, w2 = struct.unpack_from("<II", d, 8)
                if owner != g.owner:
                    g.on_time(w1, w2)
                    await self.push(g, clock_only=True)
            elif cmd == P["LOSE"]:
                if d[6] != g.owner:
                    await g.on_lose()
            elif cmd == P["DONE"]:
                p = 8 + 15
                _geuk, response, _sub, zipcnt = struct.unpack_from(">BBBH", d, p)
                await g.on_done(response, zipcnt)
                await self.o.refresh_overview()
            elif cmd == P["DEAD_REQ"]:
                if d[6] != g.owner:
                    enough = 10 if g.n == 9 else 100                 # Tygem's own minimum (SUSUN_ENABLE_GEGA_9 / _GEGA)
                    ok = g.phase == "play" and (g.last_two_passes() or len(g.moves) >= enough)
                    await self.send(P["DEAD_RSP"], g.cvn(g.opp, response=1 if ok else 0))
                    if ok:
                        await g.start_counting()
                    else:
                        await self.notice(f"{g.opp.nick} asked to count — Gobana said not yet (pass twice to count)")
            elif cmd == P["DEAD_RSP"]:
                if d[6] != g.owner and d[36] == 1:
                    await g.start_counting()
            elif cmd == P["USER_IND"]:
                if d[6] == g.owner:
                    return
                response, subcmd = d[36], d[37]
                if subcmd == CHILD_RESULT_RSP:
                    if response == 1:
                        g.result_partner = True
                        await g.check_both()
                    elif g.phase == "stone removal":
                        # their app leaves counting only once it has BOTH answers: if we haven't answered, our no
                        # goes too, or it stays in counting and ignores every later request to count
                        why = f"{g.opp.nick} didn't agree with the count — play continues"
                        if not g.result_mine:
                            await g.reject_score(why)
                        else:
                            await g.back_to_play(why)
                elif subcmd in (CHILD_WITHDRAW_REQ, CHILD_EQUAL_REQ):
                    await self.send(P["USER_IND"], g.cvn(g.opp, response=0, subcmd=subcmd + 1, broad=0))
                    await self.notice(f"{g.opp.nick} asked for an {'undo' if subcmd == CHILD_WITHDRAW_REQ else 'draw'} — declined")
            elif cmd == P["COUNTING_RSP"]:
                await g.on_count_rsp(d)
            elif cmd == P["STORE_INFO"]:
                typ = d[6]
                if typ == TYPE_PROCESS and len(d) >= 20:
                    progress, dc2, result = d[8], d[9], d[10]
                    if progress == START_DEADSTONE and g.phase == "play":
                        await g.start_counting()
                    elif progress in (WHITE_RESULT, BLACK_RESULT) and (progress == WHITE_RESULT) != (g.me == "white"):
                        if result == 1:
                            g.result_partner = True
                            await g.check_both()

    # ---------- challenges ----------
    def invite_body(self, to, pos, room=0):
        me = self.me
        return (to.raw + bytes([to.geuk]) + pad(to.nick.encode(), 10) + bytes([0, to.scode]) +
                me.raw + bytes([me.geuk]) + pad(me.nick.encode(), 10) + bytes([0, me.scode]) +
                struct.pack(">BBHIIIBBH", pos, 0, room, 0, 0, 0, 15, 0, 0))

    def parse_invite(self, d):
        to, _ = parse_person(d, 4)
        frm, frm_name = parse_person(d, 32)
        pos, response, room = struct.unpack_from(">BBH", d, 60)
        return to, frm, frm_name, pos, response, room

    async def challenge(self, nick, settings):
        await self.ensure()
        u = self.users.get(nick)
        if not u:
            raise RuntimeError(f"{nick} isn't in the player list any more")
        if any(g.phase in ("play", "stone removal", "ending") for g in self.games.values()):
            raise RuntimeError("Finish your current Tygem game first")
        size = settings.get("size", 19)
        if size not in POS_FOR_SIZE:
            raise RuntimeError("Tygem games are 19×19, 13×13 or 9×9")
        self.outgoing[nick] = {"person": u["person"], "settings": settings, "t": time.time()}
        await self.send(P["INVITE_REQ"], self.invite_body(u["person"], POS_FOR_SIZE[size]))
        await self.o.hub.broadcast(self.o.seeks_msg())

    async def on_invite(self, d):
        to, frm, name, pos, response, room = self.parse_invite(d)
        if pos == POS_GAMEJOIN:
            # "join my room": only from someone whose challenge we just accepted
            if self.fixed == frm.nick:
                await self.leave_finished()
                await self.send(P["JOIN_REQ"], struct.pack(">HBB", room, 0, 0) + bytes(12))
            return
        if pos not in SIZE_FOR_POS:
            # a kind of game Gobana can't play (the Tygem app's "9-Line Request" is a Go Server game, pos 101):
            # REJECT_SETUP, not REJECT_OTHERINVITE (the Tygem app shows that as "negotiating another game")
            await self.send(P["INVITE_RSP"], self.rsp_body(frm, pos, room, 12))
            what = POS_OTHER.get(pos, f"a kind of game Gobana doesn't know ({pos})")
            await self.notice(f"{frm.nick} asked for {what}, which Gobana can't play — Tygem told them you don't take "
                              "that kind of request. A regular game request (9×9, 13×13 or 19×19) works")
            return
        busy = any(g.phase in ("play", "stone removal", "ending") for g in self.games.values())
        if busy:
            await self.send(P["INVITE_RSP"], self.rsp_body(frm, pos, room, 10))       # REJECT_ONDAEKUK
            return
        u = self.users.get(frm.nick) or {}
        self.requests[frm.nick] = {"person": frm, "pos": pos, "room": room, "t": time.time(), "name": name,
                                   "rank": u.get("rank") or ""}
        from tygem import rank
        self.requests[frm.nick]["rank"] = rank(frm.geuk)
        await self.notice(f"{frm.nick} ({rank(frm.geuk)}) wants to play you ({SIZE_FOR_POS[pos]}×{SIZE_FOR_POS[pos]}) — answer in the Play tab within {REQUEST_WAIT_S} seconds")
        # the page's invitation card (Accept / Decline with a countdown); the notice above is its toast
        await self.o.hub.broadcast({"ev": "invite", "server": self.o.name, "from": frm.nick, "challenge_id": "req:" + frm.nick,
                                    "direct": True, "text": f"{SIZE_FOR_POS[pos]}×{SIZE_FOR_POS[pos]} · {rank(frm.geuk)}",
                                    "secs": REQUEST_WAIT_S, "silent": True,
                                    "accepted": "Accepted ✓ — their game settings come next"})
        await self.o.hub.broadcast(self.o.seeks_msg())
        req = self.requests[frm.nick]

        async def expire():
            # not answered while the Tygem app still waits (15 s): close it as the Tygem client's request box does when
            # it runs out, INVITE_RSP 0 (no client sends REJECT_TIMEOUT 19)
            await asyncio.sleep(REQUEST_WAIT_S)
            if self.requests.get(frm.nick) is req:
                del self.requests[frm.nick]
                try:
                    await self.send(P["INVITE_RSP"], self.rsp_body(frm, pos, room, 0))
                except Exception:
                    pass
                await self.invite_gone(frm.nick)
                await self.o.hub.broadcast(self.o.seeks_msg())
        asyncio.create_task(expire())

    async def invite_gone(self, nick):
        """The request is over (answered, ran out): its card goes from the page."""
        await self.o.hub.broadcast({"ev": "invite_gone", "server": self.o.name, "challenge_id": "req:" + nick})

    def rsp_body(self, to, pos, room, response):
        body = bytearray(self.invite_body(to, pos, room))
        body[57] = response
        return bytes(body)

    async def answer(self, nick, accept):
        r = self.requests.pop(nick, None)
        await self.invite_gone(nick)
        if not r:
            raise RuntimeError("That request has expired")
        if accept:
            if time.time() - r["t"] > REQUEST_WAIT_S:
                await self.send(P["INVITE_RSP"], self.rsp_body(r["person"], r["pos"], r["room"], 0))   # as a run-out box
                raise RuntimeError("That request has expired")
            self.fixed = nick
            self.fixed_size = SIZE_FOR_POS.get(r["pos"], 19)
        await self.send(P["INVITE_RSP"], self.rsp_body(r["person"], r["pos"], r["room"], 1 if accept else 0))
        await self.o.hub.broadcast(self.o.seeks_msg())

    async def on_invite_rsp(self, d):
        to, frm, name, pos, response, room = self.parse_invite(d)
        out = self.outgoing.get(frm.nick)
        if not out:
            return
        if response != 1:
            self.outgoing.pop(frm.nick, None)
            # the Tygem app's challenge box closes after 7 s and then sends the same answer as No
            if (response == 0 and time.time() - out["t"] >= 5.5) or response == 19:
                await self.notice(f"{frm.nick} didn't answer in time (Tygem gives about 7 seconds)")
                await self.o.hub.broadcast(self.o.seeks_msg())
                return
            why = {0: "declined", 10: "is already playing", 11: "is busy with another request", 12: "doesn't take challenges",
                   13: "doesn't accept those settings", 14: "has blocked you", 19: "didn't answer", 15: "can't play: the game needs a fee", 20: "isn't on Tygem's Global server right now (the Tygem Pro app and Tygem's other servers can't be reached from here)", 21: "can't take more games right now"}.get(response, f"said no ({response})")
            await self.notice(f"{frm.nick} {why}")
            await self.o.hub.broadcast(self.o.seeks_msg())
            return
        if getattr(self, "creating", None) and self.creating != frm.nick and time.time() - self.creating_t < 30:
            self.outgoing.pop(frm.nick, None)
            await self.notice(f"{frm.nick} also accepted, but you're already starting a game with {self.creating}")
            return
        self.fixed = self.creating = frm.nick
        self.creating_t = time.time()
        await self.leave_finished()     # Tygem won't make a new room while we're still in a finished game's room
        size = out["settings"].get("size", 19)
        setup = LINE_SETUP.get(size, 0)
        userdef = (0 | setup << 8) << 16
        body = (bytes([0, setup]) + bytes(12) + bytes([0, 255]) + struct.pack(">H", 0) + bytes([0, 0, 0, 0]) +
                struct.pack(">HI", 0, userdef) + bytes([0, 0, size, 0]))
        await self.send(P["CREATE_REQ"], body)

    async def leave_finished(self):
        """Leave the rooms of finished games (the game stays in the list)."""
        for room, g in list(self.games.items()):
            if g.phase != "finished" or room in self.left_rooms:
                continue
            self.left_rooms.add(room)
            try:
                await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
            except Exception as e:
                log.info("Tygem room %s: not left: %s", room, e)

    def live_game(self, room):
        """a game still being played in this room (room numbers come round again)"""
        g = self.games.get(room)
        return g is not None and g.phase != "finished"

    async def offer_settings_soon(self, room):
        """As the room's host, send the game settings once the other player is in the room; give up (and leave
        the room) if they never come or never agree."""
        ev = self.joined.get(room)
        try:
            await asyncio.wait_for(ev.wait(), 20)
        except asyncio.TimeoutError:
            log.info("Tygem room %s: partner never joined", room)
        for wait in (30, 60):
            if self.live_game(room) or room not in self.pending_settings:
                return
            await self.send_match_req(room)
            for _ in range(wait):
                await asyncio.sleep(1)
                if self.live_game(room) or room not in self.pending_settings:
                    return
        out = self.pending_settings.pop(room, None)
        self.fixed = None
        if out:
            self.outgoing.pop(out["person"].nick, None)
            await self.notice(f"{out['person'].nick} didn't start the game — room closed")
        await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
        await self.o.hub.broadcast(self.o.seeks_msg())

    def match_body(self, room, sender, receiver, st, response=0):
        size = st.get("size", 19)
        main, per, cnt = TIMES.get(st.get("time", "live"), TIMES["live"])
        color = st.get("color", "automatic")
        if "_dolsel" not in st:                                                  # pick once per offer
            st["_dolsel"] = {"black": 0, "white": 1}.get(color, random.choice((0, 1)))
        # in MATCH_REQ / MATCH_RSP / MATCH_IND: 1 = the packet's sender plays WHITE (the Tygem client; confirmed live
        # 2026-12-04: the Tygem app hosting as White sent 1). Gobana used to read 1 as "the sender plays Black".
        dolsel = st["_dolsel"]
        kind = 0 if st.get("ranked") else 1                                     # UPDOWN (rated) / FRIEND
        return (receiver.raw + bytes([receiver.geuk]) + sender.raw + bytes([sender.geuk]) +
                struct.pack(">HHBBBBBBBB", room, main, per, cnt, 0, 0, dolsel, 0, kind, response) +
                struct.pack(">II", 0, 0) + bytes([0, 0, 0, 0, 0, 0, 0, 0]) +
                pad(receiver.nick.encode(), 10) + bytes([0, receiver.scode]) +
                pad(sender.nick.encode(), 10) + bytes([0, sender.scode]) +
                struct.pack(">HHBBBBHHBBBBI", 0, 0, 0, 15, 15, 0, 0, 0, 0, 0, 0, 0, 0))

    async def send_match_req(self, room):
        out = self.pending_settings.get(room)
        if not out or out.get("modifies"):           # after a counter-offer, only answer theirs
            return
        await self.send(P["MATCH_REQ"], self.match_body(room, self.me, out["person"], out["settings"]))

    def parse_qcn(self, d):
        from tygem import text
        p = 4
        m = {"recv_raw": d[p:p + 15], "r_geuk": d[p + 15], "send_raw": d[p + 16:p + 31], "s_geuk": d[p + 31]}
        p += 32
        (m["room"], m["time"], m["sec"], m["seccnt"], m["rule"], m["dum"], m["dolsel"], m["back"], m["kind"],
         m["response"]) = struct.unpack_from(">HHBBBBBBBB", d, p)
        p += 12 + 8 + 8
        m["r_nick"] = text(d[p:p + 10]); m["r_scode"] = d[p + 11]; p += 12
        m["s_nick"] = text(d[p:p + 10]); m["s_scode"] = d[p + 11]; p += 12
        m["fischer"] = d[p + 4] if p + 4 < len(d) else 0
        return m

    async def on_match_req(self, d):
        """The host offers settings. Agree (the Tygem app shows them; Gobana accepts what you agreed to play)."""
        m = self.parse_qcn(d)
        if self.fixed != m["s_nick"]:
            return
        if m["response"] == 3:                                                  # host gave up
            self.offers.pop(m["s_nick"], None)
            self.fixed = None
            await self.offer_gone(m["s_nick"])
            await self.notice(f"{m['s_nick']} cancelled the game")
            await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", m["room"], 0, 0))
            await self.o.hub.broadcast(self.o.seeks_msg())
            return
        # Show the host's settings and let you decide (Accept / Decline in the Play tab).
        size = self.fixed_size
        # dolsel 1 = the host (the sender) plays White, so we (the receiver) play Black; handicap stones are Black's
        mine = {1: "black", 0: "white"}.get(m["dolsel"])
        colour = {"black": "you play Black", "white": "you play White"}.get(mine, "colours by lot")
        stones_for = {"black": " for you", "white": f" for {m['s_nick']}"}.get(mine, "")
        if m["rule"] > 1:
            extra = f"{m['rule']} handicap stones{stones_for}" + (" (Gobana plays 2 to 9: Accept asks for an even game instead)" if m["rule"] > 9 else "")
        else:
            extra = f"komi {6.5 - m['dum']:g}"
        mins = m["time"] // 60
        text = (f"{size}×{size} · {mins} min + {m['seccnt']}×{m['sec']}s · {'rated' if m['kind'] == 0 else 'friendly'} · "
                f"{colour} · {extra}")
        o = {"d": bytes(d), "t": time.time(), "text": text, "room": m["room"]}
        self.offers[m["s_nick"]] = o
        await self.notice(f"{m['s_nick']}'s game settings: {text} — Accept or Decline in the Play tab")
        # the page's card (whatever server Play shows), with how long is left
        await self.o.hub.broadcast({"ev": "invite", "server": self.o.name, "from": m["s_nick"], "challenge_id": "set:" + m["s_nick"],
                                    "direct": True, "kind": "settings", "text": text, "secs": OFFER_WAIT_S, "silent": True,
                                    "accepted": "Accepted ✓ — the game starts when Tygem opens it"})
        await self.o.hub.broadcast(self.o.seeks_msg())

        async def expire():
            await asyncio.sleep(OFFER_WAIT_S)
            await self.expire_offer(m["s_nick"], o)
        asyncio.create_task(expire())

    async def offer_gone(self, nick):
        """The settings offer is over: its card goes from the page."""
        await self.o.hub.broadcast({"ev": "invite_gone", "server": self.o.name, "challenge_id": "set:" + nick})

    async def expire_offer(self, nick, o):
        if self.offers.get(nick) is o:    # still the same offer (not a newer one from that player)
            try:
                await self.answer_offer(nick, False)
            except Exception:
                pass

    async def answer_offer(self, nick, accept):
        off = self.offers.pop(nick, None)
        await self.offer_gone(nick)
        if not off:
            raise RuntimeError("Those settings are no longer on offer")
        d = off["d"]
        m = self.parse_qcn(d)
        # more than 9 handicap stones: accepting sends the settings back without the stones, at komi 6.5
        even = accept and m["rule"] > 9
        body = bytearray(d[4:])
        # swap sender and receiver: id+geuk blocks and nick blocks, flip the colour, response 1
        body[0:16], body[16:32] = d[4 + 16:4 + 32], d[4:4 + 16]
        nick_at = 32 + 12 + 8 + 8
        r_blk, s_blk = bytes(body[nick_at:nick_at + 12]), bytes(body[nick_at + 12:nick_at + 24])
        body[nick_at:nick_at + 12], body[nick_at + 12:nick_at + 24] = s_blk, r_blk
        ds_at = 32 + 2 + 2 + 4
        if body[ds_at] in (0, 1):
            body[ds_at] ^= 1
        body[ds_at + 3] = (2 if even else 1) if accept else 0
        if even:
            body[ds_at - 2] = 0     # no handicap stones
            body[ds_at - 1] = 0     # komi 6.5
        await self.send(P["MATCH_RSP"], bytes(body))
        if even:
            await self.notice(f"Asked {nick} for an even game (no handicap stones, komi 6.5) — waiting for them to agree")
        if not accept:
            self.fixed = None
            await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", m["room"], 0, 0))
        await self.o.hub.broadcast(self.o.seeks_msg())

    async def on_match_rsp(self, d):
        m = self.parse_qcn(d)
        room = m["room"]
        out = self.pending_settings.get(room)
        if not out:
            return
        if m["response"] == 2 and out.get("modifies", 0) < 3:
            # MATCH_RSP_MODIFY: they changed the conditions (often the colours). Take theirs and offer them back,
            # the way the Tygem app's "retry" does: names swapped back, colour flipped, response 2.
            out["modifies"] = out.get("modifies", 0) + 1
            st = out["settings"]
            st["_dolsel"] = 1 - m["dolsel"] if m["dolsel"] in (0, 1) else m["dolsel"]   # theirs is from their side
            st["_time"] = (m["time"], m["sec"], m["seccnt"])
            st["ranked"] = m["kind"] == 0
            b = bytearray(d[4:])
            b[0:16], b[16:32] = d[4 + 16:4 + 32], d[4:4 + 16]
            b[60:72], b[72:84] = d[4 + 72:4 + 84], d[4 + 60:4 + 72]
            b[40] = st["_dolsel"]
            b[43] = 2
            log.info("Tygem room %s: %s changed the settings (dolsel %s, %ss+%sx%s, kind %s); offering them back",
                     room, out["person"].nick, m["dolsel"], m["time"], m["sec"], m["seccnt"], m["kind"])
            await self.send(P["MATCH_REQ"], bytes(b))
            return
        if m["response"] != 1:
            self.pending_settings.pop(room, None)
            self.outgoing.pop(out["person"].nick, None)
            self.fixed = None
            await self.notice(f"{out['person'].nick} didn't agree to the game settings")
            await self.send(P["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
            await self.o.hub.broadcast(self.o.seeks_msg())
            return
        # MATCH_IND: sender = host (me), receiver = partner, our dolsel
        st = out["settings"]
        size = st.get("size", 19)
        main, per, cnt = st.get("_time") or TIMES.get(st.get("time", "live"), TIMES["live"])
        dolsel = st.get("_dolsel", 0)                   # as in our settings: 1 = the host (me) plays White
        kind = 0 if st.get("ranked") else 1
        rcv, snd = out["person"], self.me
        body = (struct.pack(">HBB", room, 0, 1) + rcv.raw + bytes([rcv.geuk]) + snd.raw + bytes([snd.geuk]) +
                struct.pack(">HBBBBBBBBBB", main, per, cnt, 0, 0, dolsel, 0, 1, kind, 0, 0) +
                struct.pack(">II", 0, 0) + bytes([0, 0, 0, 0]) +
                pad(rcv.nick.encode(), 10) + bytes([0, rcv.scode]) + pad(snd.nick.encode(), 10) + bytes([0, snd.scode]) +
                struct.pack(">HHIBBBBHHBBBBI", 0, 0, 0, 0, 15, 15, size, 0, 0, 0, 0, 0, 0, 0))
        await self.send(P["MATCH_IND"], body)

    async def on_match_ind(self, d):
        from tygem import parse_match
        m = parse_match(d)
        room = m["room"]
        if room in self.games and self.games[room].phase != "finished":
            return
        me = self.me.nick
        if me not in (m["r_nick"], m["s_nick"]):
            return
        if m["rule"] > 9:
            self.fixed = None
            self.pending_settings.pop(room, None)
            await self.notice(f"The Tygem game in room {room} has {m['rule']} handicap stones, more than Gobana can play — please play it in the Tygem app")
            return
        i_am_sender = m["s_nick"] == me
        sender_white = m["dolsel"] == 1
        my_color = "white" if (i_am_sender == sender_white) else "black"
        opp_nick = m["r_nick"] if i_am_sender else m["s_nick"]
        opp_off = 4 + 4 if i_am_sender else 4 + 4 + 16
        opp = Person(d[opp_off:opp_off + 15], d[opp_off + 15], opp_nick, 0)
        out = self.outgoing.pop(opp_nick, None)
        if out:
            opp.scode = out["person"].scode
        else:
            u = self.users.get(opp_nick)
            if u:
                opp.scode = u["person"].scode
        # MATCH_IND: ... r_avatanum u16 s_avatanum u16 savetime u32 m_fischer r_platform s_platform boardsize
        m["fischer"] = d[96] if len(d) > 99 else 0
        m["boardsize"] = d[99] if len(d) > 99 else 19
        if m["boardsize"] not in (9, 13, 19):
            m["boardsize"] = (self.pending_settings.get(room) or {}).get("settings", {}).get("size", 19)
        if m["fischer"] not in (0, 1, 2):
            m["fischer"] = 0
        self.pending_settings.pop(room, None)
        self.fixed = None
        g = HumanGame(self, room, m, my_color, opp, host=room in self.host_rooms)
        self.games[room] = g
        self.left_rooms.discard(room)
        await self.o.hub.broadcast(self.o.seeks_msg())
        await self.push(g)
        await self.o.refresh_overview()

    # ---------- to the browser ----------
    async def push(self, g, clock_only=False):
        if clock_only:
            await self.o.hub.broadcast({"ev": "clock", "server": self.o.name, "game_id": g.id, "clock": g.clock_msg()})
            return
        await self.o.hub.broadcast({"ev": "game", "server": self.o.name, "game": self.o.norm_human(g)})
        await self.o.refresh_overview()

    async def notice(self, text):
        await self.o.notice(text)

    def seeks(self):
        out = []
        now = time.time()
        for nick, r in list(self.requests.items()):
            if now - r["t"] > REQUEST_WAIT_S + 2:
                self.requests.pop(nick, None)
                continue
            out.append({"id": "req:" + nick, "user": nick, "rank": r["rank"], "request": True,
                        "size": f"{SIZE_FOR_POS[r['pos']]}×{SIZE_FOR_POS[r['pos']]}", "time": "", "width": SIZE_FOR_POS[r["pos"]]})
        for nick, o in list(self.offers.items()):
            if now - o["t"] > 120:
                if not o.get("expiring"):
                    o["expiring"] = True
                    asyncio.create_task(self.expire_offer(nick, o))
                continue
            out.append({"id": "set:" + nick, "user": nick, "rank": "", "request": True, "offer": True,
                        "size": o["text"], "time": "", "width": None})
        for nick, o in list(self.outgoing.items()):
            if now - o["t"] > 90:
                self.outgoing.pop(nick, None)
                continue
            st = o["settings"]
            out.append({"id": "out:" + nick, "user": f"Waiting for {nick} to answer…", "rank": "", "mine": True,
                        "size": f"{st.get('size', 19)}×{st.get('size', 19)}", "time": "challenge sent", "width": st.get("size", 19)})
        myname = self.me.nick if self.me else ""
        mine = self.me.geuk if self.me else 10
        # nearest ranks first, people waiting for a game before people playing
        for nick, u in sorted(self.users.items(), key=lambda kv: (abs(kv[1]["geuk"] - mine), kv[1]["pos"] != 0, -kv[1]["geuk"])):
            if nick == myname:
                continue
            state = {0: "waiting", 1: "playing"}.get(u["pos"], "busy")
            out.append({"id": nick, "user": nick + (f" ({u['name']})" if u["name"] and u["name"] != nick else ""),
                        "rank": u["rank"], "player": True, "looking": u["pos"] == 0,
                        "time": f"{u['win']}–{u['lose']} · {state}", "width": None})
        return out

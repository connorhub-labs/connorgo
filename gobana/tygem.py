"""Tygem adapter for Gobana (watching), over Tygem's WebSocket lobby protocol.

Reverse-engineered from the Tygem web client (see research/TYGEM.md). Summary:
- ws://<room server>:12420 with an Origin header. One binary WS message may hold several packets.
- Packet: u16 size (BE) | u8 version (19) | u8 command | body.  Numbers in bodies are big-endian.
- Every client packet carries an XOR/CRC trailer (add_crc) keyed with 0 before login and with the login
  reply's key (read little-endian) afterwards.
- The server pings (77) with a value we must transform and send back in a pong (78).
- Guests log in with id "+". Watching works on the Championship ("live") server; the Global / Premium
  lists answer "no such room" to guest joins.
- Joining a room (56) streams the game so far as move packets (104) whose text is
  "STO 0 <n> <colour 1=B 2=W> <x> <y>" (0-based, top-left origin), then live moves the same way.
"""
import asyncio, logging, random, re, struct, time

import aiohttp

import tygem_ai
import tygem_play


def _result_code(winner, outcome):
    """"W+Resign", "B+6.5" for the page, as KGS and IGS say it (sgf.result_code; the internal words stay)."""
    import sgf as _sgf
    return _sgf.result_code(winner, outcome)

log = logging.getLogger("goclient.tygem")
# Tygem's room servers by the web client's server number (SERVER[n] in config.js): 7 Championship (live), 3 Global
# (sign-in, playing, profile), 1 Premium. Reached through Tencent Cloud's accelerator names; their own addresses
# (150.109.82.29, 101.33.79.65, 43.131.232.62) stopped taking connections in Dec 2026 (gobana-reports#26). As tygem.ts.
SERVERS = {7: "ga-ntc4g2qy-intl.tencentcloudga014.cn", 3: "ga-ph1bmfwk-intl.tencentcloudga024.cn",
           1: "ga-4ijrhheu-intl.tencentcloudga010.cn"}
SERVER_PORT = 12420
CONFIG_URL = "http://web.tygem.com/app/config.js"
LIVE, GLOBAL, PREMIUM = 7, 3, 1


def room_url(n):
    return f"ws://{SERVERS[n]}:{SERVER_PORT}"


def servers_from_config(text):
    """config.js's room servers: n -> its accelerator name (or address). Read as text, never run (as tygem.ts)."""
    import json as _json
    out = {}
    for line in str(text).splitlines():
        m = re.match(r"^\s*SERVER\[(\d+)\]\s*=\s*(\{.*\})\s*;?", line)
        if not m:
            continue
        try:
            o = _json.loads(m.group(2))
        except ValueError:
            continue
        host = str(o.get("domain") or o.get("ip") or "").strip() if isinstance(o, dict) else ""
        if re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9.-]{0,98}[A-Za-z0-9])?", host) and "." in host:
            out[int(m.group(1))] = host
    return out


_config_read_at = 0.0


async def refresh_servers():
    """A room server didn't answer: read config.js again (at most every 30 minutes); True when a name changed."""
    global _config_read_at
    if time.time() - _config_read_at < 30 * 60:
        return False
    _config_read_at = time.time()
    try:
        async with aiohttp.ClientSession() as s:
            async with s.get(CONFIG_URL, timeout=aiohttp.ClientTimeout(total=15)) as r:
                if r.status != 200:
                    return False
                got = servers_from_config(await r.text())
    except Exception as e:
        log.info("Tygem config.js: %r", e)
        return False
    changed = False
    for n in (LIVE, GLOBAL, PREMIUM):
        if got.get(n) and got[n] != SERVERS[n]:
            log.info("Tygem server %s: %s -> %s (from config.js)", n, SERVERS[n], got[n])
            SERVERS[n] = got[n]
            changed = True
    return changed


# More room servers with games to watch (same protocol, guest login); ids "g<room>" / "p<room>"
EXTRA_WATCH = (("g", GLOBAL, "Global"), ("p", PREMIUM, "Premium"))
ORIGIN = {"Origin": "http://localhost"}
VER = 19
PK = {"PING": 77, "PONG": 78, "LOGIN_REQ": 165, "LOGIN_RSP": 152, "SINFO": 88, "GAMES_REQ": 17, "GAMES_RSP": 18,
      "JOIN_REQ": 56, "JOIN_RSP": 57, "UNJOIN_REQ": 61, "MOVE": 104, "MOVE_EX": 124, "DONE": 114, "LOSE": 112,
      "MATCH": 113, "TIME": 125, "USERINFO_REQ": 145, "USERINFO_RSP": 146, "STORE_INFO": 131}
CLOCK_EVERY_S = 5          # a watched game's clocks to the page at most this often (Tygem sends them every second)
TYGEM_FINISHED = 4         # a room's status in the list: 1 not started, 2/3 being played, 4 finished, 6 halted
PREDICTION_ROOM = "That Tygem room is a result-prediction room, not a game: its board is a placeholder and doesn't change"
NOTHING_SENT = "Tygem sent nothing for that game (it may have ended, or not started yet)"


def tygem_prediction(g):
    """One of Tygem's "[사전승부예측]" result-prediction rooms (type 4: not started, or named by its day or a [PBT]
    football match): a placeholder board, no game to watch (as tygem.ts)."""
    if not g or g.get("type") != 4:
        return False
    c = str(g.get("comment") or "").strip()
    return g.get("status") == 1 or bool(re.fullmatch(r"\d{1,2}/\d{1,2}( \(\d+\))?", c)) or "[PBT]" in c
# GAME_DONE_IND result codes (Nnn.WINCODE_*): winner and how
RESULTS = {0: ("black", ""), 1: ("white", ""), 2: (None, "draw"), 3: ("black", "resignation"), 4: ("white", "resignation"),
           5: ("black", "disconnection"), 6: ("white", "disconnection"), 7: ("black", "time"), 8: ("white", "time"),
           9: (None, "cancelled"), 10: ("white", "judgement"), 11: ("black", "judgement")}


def login_body(uid, pw, mode=0):
    """PK_LOGIN_REQ body: id[15] mode force sCode platform(15 = web PC) UseCompress pw[13] rsvd[2] storeCode."""
    return (uid.encode()[:15].ljust(15, b"\0") + bytes([mode, 0, 0, 15, 0]) +
            pw.encode()[:13].ljust(13, b"\0") + bytes(2) + bytes([0]))
EVALXOR = [[52, 127, 16, 100], [185, 42, 247, 254]]
EVALTRAN = [[1, 3, 0, 2], [3, 0, 2, 1]]
EVALADD = [[84, 38, 133, 83], [19, 1, 164, 154]]
JOIN_ERRORS = {0: "bad packet", 2: "that game has ended", 3: "the room has a password", 4: "the room is full",
               10: "too many people watching"}


def add_crc(pkt, key=0, hdr=4):
    n = len(pkt) - hdr
    words = (n + 3) // 4
    total = words * 4 + hdr + 4
    a = bytearray(pkt) + bytes(total - len(pkt))
    struct.pack_into(">H", a, 0, total)
    l = struct.unpack_from("<I", a, 0)[0] ^ key
    crc = 0
    for h in range(words):
        o = hdr + h * 4
        u = struct.unpack_from("<I", a, o)[0]
        crc ^= u
        struct.pack_into("<I", a, o, u ^ l)
    struct.pack_into("<I", a, hdr + words * 4, crc)
    return bytes(a)


def _val(v, t, enc):
    a = bytearray(struct.pack("<I", v & 0xffffffff))
    if enc:
        for s in range(4): a[s] ^= EVALXOR[t][s]
        h = bytes(a)
        for s in range(4): a[s] = h[EVALTRAN[t][s]]
        for s in range(4): a[s] = (a[s] + EVALADD[t][s]) & 0xff
    else:
        for s in range(4): a[s] = (a[s] - EVALADD[t][s]) & 0xff
        h = bytes(a)
        for s in range(4): a[EVALTRAN[t][s]] = h[s]
        for s in range(4): a[s] ^= EVALXOR[t][s]
    return struct.unpack("<I", bytes(a))[0]


def pong_value(v):
    return _val(_val(v, 0, False), 1, True)


def rank(g):
    if g is None:
        return ""
    if g >= 27:
        return f"{g - 26}p"
    if g >= 18:
        return f"{g - 17}d"
    return f"{18 - g}k"


def text(b):
    """Names come in Korean (EUC-KR) or Chinese (GBK) without a reliable marker: pick the clean decoding."""
    b = b.split(b"\0", 1)[0]
    if not b:
        return ""
    if all(c < 0x80 for c in b):
        return b.decode("ascii")
    got = {}
    for enc in ("euc-kr", "gbk", "shift_jis"):
        try:
            got[enc] = b.decode(enc)
        except UnicodeDecodeError:
            pass
    if "euc-kr" in got and all("가" <= ch <= "힣" or ch < "\x80" for ch in got["euc-kr"]):
        return got["euc-kr"]
    for enc in ("gbk", "euc-kr", "shift_jis"):
        if enc in got:
            return got[enc]
    return b.decode("latin-1")


SCODE_ENC = {0: "euc-kr", 1: "shift_jis", 2: "gbk", 4: "big5", 5: "gbk", 6: "gbk"}


def text_sc(b, scode):
    """Decode a name with the player's text code (sCode: 0 Korea, 1 Japan, 2/5/6 China, 4 Taiwan)."""
    enc = SCODE_ENC.get(scode)
    raw = b.split(b"\0", 1)[0]
    if enc and raw and not all(c < 0x80 for c in raw):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return text(b)


def parse_userinfo(d):
    """PK_USERINFO_RSP (146). Records are [total, wins, losses, draws]."""
    p = 4
    r = {"id": text(d[p:p + 15])}; p += 15
    r["geuk"] = d[p]; p += 1
    r["nick"] = text(d[p:p + 10]); p += 12
    for k in ("tot", "up", "eq", "dn", "cu"):
        r[k] = struct.unpack_from(">4I", d, p); p += 16
    r["rank_no"] = struct.unpack_from(">I", d, p)[0]; p += 4 + 24
    r["point"] = struct.unpack_from(">i", d, p)[0]; p += 4 + 16 + 2 + 2 + 4 + 1 + 1
    r["rp9"], r["w9"], r["l9"], r["cash"] = struct.unpack_from("<HIII", d, p)     # this block is little-endian
    return r


def parse_games(d):
    p = 4
    cnt, total = struct.unpack_from(">HH", d, p)
    p += 4
    games = []
    for _ in range(cnt):
        if p + 4 > len(d):
            break
        if d[p + 2] != 0:
            p += 4
            continue
        g = {}
        (g["room"], g["mode"], g["setup"], g["type"], g["dolcolor"], g["watchers"], g["hidden"],
         g["channel"], g["notify"]) = struct.unpack_from(">HBBBBHHBB", d, p)
        p += 12
        g["white_id"] = text_sc(d[p:p + 15], d[p + 27]); p += 15
        g["white_rank"] = d[p]; p += 1
        g["white_nick"] = text(d[p:p + 10]); p += 10
        p += 2
        g["black_id"] = text_sc(d[p:p + 15], d[p + 27]); p += 15
        g["black_rank"] = d[p]; p += 1
        g["black_nick"] = text(d[p:p + 10]); p += 10
        p += 2 + 5
        g["status"], g["board"], csz = d[p], d[p + 1], d[p + 2]
        p += 3
        g["comment"] = re.sub(r"^\d{11}", "", text(d[p:p + csz])).strip() if csz else ""   # drop the tournament code
        p += csz
        games.append(g)
    return total, games



_HCAP19 = [(3, 15), (15, 3), (3, 3), (15, 15), (3, 9), (15, 9), (9, 3), (9, 15)]


def handicap_points(n, h):
    """Tygem's handicap points (the Tygem client's own table for 19x19); smaller boards use the same pattern."""
    if h < 2 or h > 9:
        return []
    e, c = (3 if n >= 13 else 2), (n - 1) // 2
    f = n - 1 - e
    pts = _HCAP19[:4]
    if h == 5:
        pts = pts + [(9, 9)]
    elif h == 6:
        pts = _HCAP19[:6]
    elif h == 7:
        pts = _HCAP19[:6] + [(9, 9)]
    elif h == 8:
        pts = _HCAP19[:8]
    elif h == 9:
        pts = _HCAP19 + [(9, 9)]
    else:
        pts = pts[:h]
    m = lambda v: e if v == 3 else c if v == 9 else f
    return [[m(x), m(y)] for x, y in pts]

def parse_match(d):
    """PK_GAME_MATCH_IND (113): the game's settings. Receiver/sender; dolsel 0 = receiver plays White."""
    p = 4
    m = {}
    m["room"], m["bet"], m["broad"] = struct.unpack_from(">HBB", d, p); p += 4
    m["r_id"] = text(d[p:p + 15]); p += 15
    m["r_geuk"] = d[p]; p += 1
    m["s_id"] = text(d[p:p + 15]); p += 15
    m["s_geuk"] = d[p]; p += 1
    m["time"], m["sec"], m["seccnt"], m["rule"], m["dum"], m["dolsel"] = struct.unpack_from(">HBBBBB", d, p); p += 7
    p += 5 + 8
    p += 3
    m["china"] = d[p]; p += 1
    m["r_nick"] = text(d[p:p + 10]); p += 12
    m["s_nick"] = text(d[p:p + 10]); p += 12
    if m["rule"] == 0:
        m["komi"] = (7.5 if m["china"] else 6.5) - m["dum"]
        m["handicap"] = 0
    else:
        m["komi"], m["handicap"] = (0 if m["rule"] > 1 else 0.5) if m["dum"] == 0 else -m["dum"], m["rule"] if m["rule"] > 1 else 0  # handicap: no komi
    t, sec, cnt = m["time"], m["sec"], m["seccnt"]
    main = (f"{t // 60} min" if t >= 60 else f"{t}s") if t else ""
    byo = f"{cnt}×{sec}s" if sec and cnt else ""
    m["time_text"] = " + ".join(x for x in (main, byo) if x)
    m["rules"] = "Chinese" if m["china"] else "Korean"
    return m


class Tygem:
    name = "tygem"
    label = "Tygem"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.ws = None
        self.key = 0
        self.connected = False
        self.user = None
        self.guest = True
        self.error = None
        self.list = []            # latest games list (Championship server)
        self.total = 0
        self.games = {}           # room -> {"info", "moves": {n: (colour, x, y)}, "loaded", "phase"}
        self.watching = set()
        self.join_wait = {}       # room -> future for the join reply
        self.list_wait = None
        self.buf = b""
        self.overview = []        # my active games (games against Tygem's AI)
        self.ai_games = {}        # "ai<n>" -> tygem_ai.AIGame
        self.ai_seq = 0
        self.acct_ok = None       # None = not checked yet, True / False after an account login
        self.acct_error = None
        self.play = tygem_play.PlaySession(self)  # account session for games against people
        self.server, self.tag, self.room_label = LIVE, "", "Championship"
        self._acc = None                          # games list being assembled (it comes in several packets)
        self.lobbies = {}                         # tag -> TygemLobby (the other room servers, for watching)

    @property
    def url(self):
        return room_url(self.server)

    def gid(self, room):
        return f"{self.tag}{room}" if self.tag else room

    def status(self):
        # Watching always uses a guest session: account joins go unanswered on the broadcast server, and Tygem
        # allows one session per account (Gobana would kick you out of the Tygem app). The saved login is for
        # playing, once that is built.
        cred = self.read_cred(self.name)
        ok = bool(cred) and self.acct_ok is not False
        st = {"label": self.label, "connected": self.connected, "user": {"id": cred[0], "username": cred[0]} if cred else None,
              "error": self.error, "signed_in": ok and self.connected}
        if self.connected and ok and self.play.online:
            st["note"] = "online for games — the Tygem app can't sign in with this account meanwhile"
        if self.connected and not ok:
            st["note"] = ("watching as guest — Tygem refused your saved login" + (f" ({self.acct_error})" if self.acct_error else "")) \
                if cred else "watching as guest"
        return st

    async def start(self):
        self.kick = asyncio.Event()
        asyncio.create_task(self.run())
        for tag, server, label in (EXTRA_WATCH if not self.tag else ()):
            lob = TygemLobby(self.hub, self.read_cred, tag, server, label)
            self.lobbies[tag] = lob
            await lob.start()

    async def relogin(self):
        self.kick.set()
        if self.ws:
            await self.ws.close()

    async def send(self, cmd, body=b""):
        pkt = struct.pack(">HBB", 4 + len(body), VER, cmd) + body
        await self.ws.send_bytes(add_crc(pkt, self.key))

    # ---------- connection ----------
    async def run(self):
        backoff = 5
        while True:
            self.kick.clear()
            up_at = 0
            try:
                async with aiohttp.ClientSession() as s:
                    async with s.ws_connect(self.url, headers=ORIGIN, heartbeat=None, max_msg_size=8 << 20) as ws:
                        self.ws, self.key, self.buf = ws, 0, b""
                        up_at = time.time()
                        await self.send(PK["LOGIN_REQ"], login_body("+", ""))   # guest: see status()
                        refresher = asyncio.create_task(self.refresh_loop())
                        try:
                            async for m in ws:
                                if m.type != aiohttp.WSMsgType.BINARY:
                                    break
                                await self.on_data(m.data)
                        finally:
                            refresher.cancel()
            except Exception as e:
                log.warning("Tygem connection (%s): %r", self.url, e)
                self.error = f"connection: {e!r}"[:200]
                if await refresh_servers():         # the server moved: Tygem's own config says where to
                    backoff = 1
            self.connected, self.ws = False, None
            if up_at and time.time() - up_at > 60:   # it was up a while: a drop, not a server that's gone
                backoff = 5
            for g in self.games.values():           # the new connection hasn't joined these rooms
                if isinstance(g, dict):
                    g["loaded"] = False
            for fut in self.join_wait.values():
                if not fut.done():
                    fut.set_exception(RuntimeError("Tygem disconnected"))
            self.join_wait.clear()
            await self.hub.broadcast(self.hub.status())
            try:
                await asyncio.wait_for(self.kick.wait(), backoff)
                backoff = 5
            except asyncio.TimeoutError:
                backoff = min(backoff * 2, 300)

    async def refresh_loop(self):
        while True:
            await asyncio.sleep(60)
            if self.connected:
                try:
                    await self.fresh_list()
                except Exception:
                    pass

    async def on_data(self, data):
        d = self.buf + data
        p = 0
        while p + 4 <= len(d):
            size = struct.unpack_from(">H", d, p)[0]
            if size < 4:
                p = len(d)
                break
            if p + size > len(d):
                break
            pkt = d[p:p + size]
            p += size
            try:
                await self.on_packet(pkt[3], pkt)
            except Exception:
                log.exception("Tygem packet %s", pkt[3])
        self.buf = d[p:]

    async def on_packet(self, cmd, d):
        if cmd == PK["LOGIN_RSP"]:
            if d[4] != 1:
                self.error = f"Tygem login refused (reason {d[5]})"
                cred = self.read_cred(self.name)
                if cred:
                    log.warning("%s — falling back to guest", self.error)
                await self.ws.close()
                return
            self.key = struct.unpack_from("<I", d, 8)[0]
            self.guest, self.user = True, None
            self.connected, self.error = True, None
            log.info("Tygem %s connected (guest, for watching)", self.room_label)
            await self.hub.broadcast(self.hub.status())
        elif cmd == PK["SINFO"] and not self.list:
            await self.send(PK["GAMES_REQ"])
        elif cmd == PK["PING"]:
            v = struct.unpack_from(">I", d, 4)[0]
            await self.send(PK["PONG"], struct.pack(">I", pong_value(v)))
        elif cmd == PK["GAMES_RSP"]:
            # The list comes in several packets: uCnt entries each, uTotal in all
            cnt = struct.unpack_from(">H", d, 4)[0]
            total, games = parse_games(d)
            # (Global and Premium send two chunks — rooms 1-… and 5000-… — and their total also counts
            # rooms that are never sent, so a quiet gap also ends the list; see fresh_list.)
            if self._acc is None:
                self._acc = {"games": {}, "n": 0}
            for g in games:
                self._acc["games"][g["room"]] = g
            self._acc["n"] += cnt
            self._acc["t"] = time.time()
            self.total, self.list = total, list(self._acc["games"].values())
            if self._acc["n"] >= total or cnt == 0:
                if self.list_wait and not self.list_wait.done():
                    self.list_wait.set_result(True)
        elif cmd == PK["JOIN_RSP"]:
            room, bok = struct.unpack_from(">HB", d, 4)
            fut = self.join_wait.pop(room, None)
            if fut and not fut.done():
                fut.set_result(bok)
        elif cmd == PK["MOVE"]:
            room = struct.unpack_from(">H", d, 4)[0]
            txt = d[16:].split(b"\0")[0].decode("latin-1")
            for line in txt.splitlines():
                await self.on_move_text(room, line.strip())
        elif cmd == PK["MOVE_EX"]:
            # compact move: bit 15 = white, bits 5-9 = x, bits 0-4 = y; seq = move number
            room, data, _uid, _cnt, seq = struct.unpack_from(">HHIHH", d, 4)
            col = 2 if data >> 15 else 1
            await self.on_move_text(room, f"STO 0 {seq} {col} {(data >> 5) & 31} {data & 31}")
        elif cmd == PK["MATCH"]:
            room = struct.unpack_from(">H", d, 4)[0]
            g = self.games.get(room)
            if g is not None:
                g["match"] = parse_match(d)
                if g["loaded"] and room in self.watching:
                    await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(room)})
        elif cmd == PK["TIME"]:
            room = struct.unpack_from(">H", d, 4)[0]
            g = self.games.get(room)
            if g is not None:
                g["time_ind"] = d[4:].hex()
            # a watched game's clocks: both clock words (little-endian); the first word's Black bit says whose it is
            if g is not None and len(d) >= 16:
                w1, w2 = struct.unpack_from("<II", d, 8)
                first_black = tygem_play.dec_time(w1)[3]
                g["clk"] = {"black": tygem_play.dec_time(w1 if first_black else w2),
                            "white": tygem_play.dec_time(w2 if first_black else w1), "at": time.time()}
                if g["loaded"] and room in self.watching and time.time() - g.get("clk_sent", 0) >= CLOCK_EVERY_S:
                    g["clk_sent"] = time.time()
                    await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": self.gid(room), "clock": self.clock(room)})
        elif cmd == PK["STORE_INFO"]:
            g = self.games.get(struct.unpack_from(">H", d, 4)[0])
            if g is not None and len(d) > 8 and "승부예측" in d[6:].decode("euc-kr", "replace"):
                g["prediction"] = True
        elif cmd == PK["DONE"]:
            room = struct.unpack_from(">H", d, 4)[0]
            g = self.games.get(room)
            if g and g["phase"] != "finished":
                (room, _owner, _broad), p = struct.unpack_from(">HBB", d, 4), 8
                p += 15
                _geuk, response, _sub, zipcnt, _sucnt, _rsv, _inv, wtime, btime = struct.unpack_from(">BBBHHBBII", d, p)
                winner, how = RESULTS.get(response, (None, ""))
                if response in (0, 1) and zipcnt:
                    how = f"{zipcnt / 10:g} points"
                g["phase"], g["winner"], g["outcome"] = "finished", winner, how or ("" if winner else "game over")
                if room in self.watching:
                    await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(room)})
        elif cmd == PK["LOSE"]:
            room = struct.unpack_from(">H", d, 4)[0]
            g = self.games.get(room)
            if g:
                g["lose_ind"] = d[4:40].hex()     # a DONE_IND with the result follows

    async def on_move_text(self, room, line):
        parts = line.split()
        g = self.games.get(room)
        if g is None or not parts:
            return
        if parts[0] == "SKI" and len(parts) >= 3:          # pass: the colour isn't sent, so it's whoever's turn it was
            n = int(parts[2])
            prev = g["moves"].get(n - 1)
            col = 3 - prev[0] if prev and prev[0] in (1, 2) else (1 if n % 2 else 2)
            parts = ["STO", "0", parts[2], str(col), "-1", "-1"]
        elif parts[0] == "WIT" and len(parts) >= 4:        # takeback: undo back to the last move of that colour
            col = int(parts[3])
            while g["moves"]:
                last = max(g["moves"])
                c, _, _ = g["moves"].pop(last)
                if c == col or c == 0:
                    break
            if g["loaded"] and room in self.watching:
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(room)})
            return
        if len(parts) < 6 or parts[0] != "STO":
            return
        n, col, x, y = int(parts[2]), int(parts[3]), int(parts[4]), int(parts[5])
        new = n not in g["moves"]
        g["moves"][n] = (col, x, y)
        if new and g["loaded"] and room in self.watching:
            size = g["size"]
            xy = (x, y) if 0 <= x < size and 0 <= y < size else (-1, -1)
            await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": self.gid(room), "x": xy[0], "y": xy[1]})
            await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": self.gid(room), "clock": self.clock(room)})

    # ---------- game state ----------
    def clock(self, room):
        g = self.games[room]
        to_move = None
        if g["phase"] == "play":
            last = g["moves"][max(g["moves"])][0] if g["moves"] else 2
            to_move = "white" if last == 1 else "black"
        if not g.get("clk"):
            side = {"main": 0, "periods": 0, "period_time": 0, "text": "—"}
            return {"to_move": to_move, "elapsed": 0, "last_move": None, "paused": False,
                    "black": dict(side), "white": dict(side)}
        mt = g.get("match") or {}
        pt = mt.get("sec") or 0
        def side_of(c):
            secs, periods, byo, _b = g["clk"][c]
            if byo:
                return {"main": secs, "periods": max(periods - 1, 0), "period_time": pt, "byo": True}
            return {"main": secs, "periods": (mt.get("seccnt") or 0) if pt else 0, "period_time": pt}
        over = g["phase"] != "play"
        return {"to_move": None if over else to_move, "elapsed": time.time() - g["clk"]["at"],
                "last_move": 1 if not over and to_move else None, "paused": False,
                "black": side_of("black"), "white": side_of("white")}

    def norm(self, room):
        g = self.games[room]
        info, size = g["info"], g["size"]
        moves = []
        for n in sorted(g["moves"]):
            col, x, y = g["moves"][n]
            moves.append([x, y] if 0 <= x < size and 0 <= y < size else [-1, -1])
        mt = g.get("match") or {}
        def p(c):
            pl = {"id": info.get(f"{c}_nick"), "name": info.get(f"{c}_nick") or "?", "rank": rank(info.get(f"{c}_rank")),
                  "display": info.get(f"{c}_id")}
            if mt and not info:
                # dolsel 0: the receiver has White; 1: the sender has White
                side = ("r" if (c == "white") == (mt["dolsel"] == 0) else "s")
                pl = {"id": mt[side + "_nick"], "name": mt[side + "_nick"] or mt[side + "_id"], "rank": rank(mt[side + "_geuk"]),
                      "display": mt[side + "_id"]}
            return pl
        return {"server": self.name, "id": self.gid(room), "name": info.get("comment") or None, "width": size, "height": size,
                "black": p("black"), "white": p("white"), "initial": {"black": handicap_points(size, mt.get("handicap", 0)), "white": []},
                "initial_player": "white" if mt.get("handicap", 0) > 1 else "black", "handicap": mt.get("handicap", 0), "free_handicap": False,
                "komi": mt.get("komi"), "rules": mt.get("rules", ""),
                "moves": moves, "phase": g["phase"], "removed": [], "outcome": _result_code(g.get("winner"), g.get("outcome", "")),
                "winner": g.get("winner"),
                "clock": self.clock(room), "speed": "live", "time": mt.get("time_text", ""), "me": None,
                "url": "https://www.tygem.com/", "can_mark": False}

    # ---------- account: profile ----------
    async def account_call(self, build, want, timeout=15):
        """A short account session on the Global room server: log in, send one request, return the reply packet.
        Tygem allows one session per account, so this fails while you're signed in to the Tygem app."""
        cred = self.read_cred(self.name)
        if not cred:
            raise RuntimeError("no Tygem login saved")
        key = 0
        async with aiohttp.ClientSession() as s:
            async with s.ws_connect(room_url(GLOBAL), headers=ORIGIN, heartbeat=None, timeout=10) as ws:
                async def send(cmd, body=b""):
                    pkt = struct.pack(">HBB", 4 + len(body), VER, cmd) + body
                    await ws.send_bytes(add_crc(pkt, key))
                await send(PK["LOGIN_REQ"], login_body(cred[0], cred[1]))
                buf, sent = b"", False
                async def loop():
                    nonlocal key, buf, sent
                    async for msg in ws:
                        if msg.type != aiohttp.WSMsgType.BINARY:
                            raise RuntimeError("Tygem closed the connection")
                        d, p = buf + msg.data, 0
                        while p + 4 <= len(d):
                            size = struct.unpack_from(">H", d, p)[0]
                            if size < 4 or p + size > len(d):
                                break
                            pk, p = d[p:p + size], p + size
                            if pk[3] == PK["LOGIN_RSP"]:
                                if pk[4] != 1:
                                    self.acct_error = "signed in to Tygem somewhere else" if pk[5] == 255 else f"reason {pk[5]}"
                                    if pk[5] != 255:
                                        self.acct_ok = False
                                    raise RuntimeError("Tygem refused the login: " + self.acct_error)
                                key = struct.unpack_from("<I", pk, 8)[0]
                                self.acct_ok, self.acct_error = True, None
                            elif pk[3] == PK["PING"]:
                                await send(PK["PONG"], struct.pack(">I", pong_value(struct.unpack_from(">I", pk, 4)[0])))
                            elif pk[3] == PK["SINFO"] and not sent:
                                sent = True
                                await send(*build(cred[0]))
                            elif pk[3] == want:
                                return pk
                        buf = d[p:]
                    raise RuntimeError("Tygem closed the connection")
                return await asyncio.wait_for(loop(), timeout)

    async def profile(self):
        if self.play.online:
            pk = await self.play.userinfo()
        else:
            pk = await self.account_call(lambda uid: (PK["USERINFO_REQ"], uid.encode()[:15].ljust(15, b"\0") + b"\0"),
                                         PK["USERINFO_RSP"])
        u = parse_userinfo(pk)
        tot = u["tot"]
        out = {"rank": rank(u["geuk"]), "wins": tot[1], "losses": tot[2], "extra": []}
        if tot[3]:
            out["extra"].append(["Draws", tot[3]])
        cur = u["cu"]
        if cur[0]:
            out["extra"].append(["Current period", f"{cur[1]}–{cur[2]}" + (f"–{cur[3]}" if cur[3] else "")])
        if u["w9"] or u["l9"]:
            out["extra"].append(["9×9", f"{u['w9']}–{u['l9']} (rating {u['rp9']})"])
        if u["nick"]:
            out["username"] = u["nick"]
        if u["id"] and u["id"] != u["nick"]:
            out["extra"].append(["Name", u["id"]])
        return out

    # ---------- games against Tygem's AI ----------
    def bots(self):
        return [{"id": g, "name": f"KataGo {tygem_ai.grade_rank(g)}", "rank": tygem_ai.grade_rank(g), "sizes": [9, 19]}
                for g in reversed(tygem_ai.LEVELS)]

    def seeks_msg(self):
        return {"ev": "seeks", "server": self.name, "seeks": self.play.seeks() if self.play.online else []}

    def bots_msg(self):
        return {"ev": "bots", "server": self.name, "bots": self.bots()}

    def norm_ai(self, a):
        me_name = (self.read_cred(self.name) or ["you"])[0]
        players = {a.me: {"id": me_name, "name": me_name, "rank": ""},
                   a.ai: {"id": "AI_KataGo", "name": "Tygem KataGo", "rank": tygem_ai.grade_rank(a.level)}}
        outcome = _result_code(a.winner, a.outcome)
        if a.error and a.outcome == "AI disconnected":
            outcome = "AI disconnected — the game ended without a result"
        return {"server": self.name, "id": a.id, "name": "vs Tygem's KataGo AI", "width": a.n, "height": a.n,
                "black": players["black"], "white": players["white"], "initial": {"black": [], "white": []},
                "initial_player": "black", "handicap": 0, "free_handicap": False, "komi": a.komi, "rules": "Korean",
                "moves": [list(m) for m in a.moves], "phase": "play" if a.phase == "starting" else a.phase,
                "removed": [list(p) for p in sorted(a.removed)], "outcome": outcome, "winner": a.winner,
                "clock": a.clock(), "speed": "live", "time": a.time_text(), "me": a.me, "url": "https://www.tygem.com/",
                "can_mark": a.phase == "stone removal", "score": a.score}

    def norm_human(self, g):
        me = self.play.me
        mine = {"id": me.nick if me else "", "name": me.nick if me else "you", "rank": rank(me.geuk) if me else ""}
        opp = {"id": g.opp.nick, "name": g.opp.nick, "rank": rank(g.opp.geuk)}
        players = {g.me: mine, g.opp_color: opp}
        m = g.m
        tm = (f"{m['time'] // 60} min + " if m["time"] else "") + (f"{m['seccnt']}×{m['sec']}s" if m["sec"] else "")
        phase = {"ending": "play"}.get(g.phase, g.phase)
        return {"server": self.name, "id": g.id, "name": None, "width": g.n, "height": g.n,
                "black": players["black"], "white": players["white"], "initial": {"black": [list(p) for p in g.stones], "white": []},
                "initial_player": "white" if g.hcap else "black", "handicap": g.hcap, "free_handicap": False, "komi": g.komi,
                "rules": m.get("rules", "Korean"), "moves": [list(x) for x in g.moves], "phase": phase,
                "removed": [list(p) for p in sorted(g.removed)], "outcome": _result_code(g.winner, g.outcome), "winner": g.winner,
                "clock": g.clock_msg(), "speed": "live", "time": tm, "me": g.me, "url": "https://www.tygem.com/",
                "can_mark": g.phase == "stone removal", "score": g.score}

    async def act_human(self, op, gid, m):
        room = int(gid[1:])
        g = self.play.games.get(room)
        if g is None:
            raise RuntimeError("That Tygem game is gone (Gobana restarted or the connection dropped)")
        if op == "open":
            return self.norm_human(g)
        if op == "close":
            return None
        if not self.play.online:
            raise RuntimeError("Not connected to Tygem")
        if op == "move":
            await g.play(int(m["x"]), int(m["y"]))
        elif op == "pass":
            await g.play(-1, -1)
        elif op == "resign":
            await g.resign()
        elif op == "mark_dead":
            g.toggle_dead(int(m["x"]), int(m["y"]))
            await self.hub.broadcast({"ev": "removed", "server": self.name, "game_id": g.id,
                                      "removed": [list(p) for p in sorted(g.removed)]})
        elif op == "accept_score":
            await g.accept_score()
            return self.norm_human(g)
        else:
            raise RuntimeError(f"{op} isn't available on Tygem")
        return None

    async def push_move(self, a, x, y):
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm_ai(a)})
        await self.refresh_overview()

    async def push_game(self, a):
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm_ai(a)})
        await self.refresh_overview()

    async def notice(self, text):
        await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "Tygem: " + text})

    async def refresh_overview(self):
        games = []
        for a in self.ai_games.values():
            if a.phase in ("play", "stone removal"):
                games.append({"server": self.name, "id": a.id, "size": f"{a.n}x{a.n}", "opponent": "Tygem KataGo",
                              "opponent_rank": tygem_ai.grade_rank(a.level), "color": a.me,
                              "my_turn": a.phase == "stone removal" or a.to_move() == a.me,
                              "phase": a.phase, "speed": "live", "moves": len(a.moves)})
        for g in self.play.games.values():
            if g.phase in ("play", "stone removal", "ending"):
                games.append({"server": self.name, "id": g.id, "size": f"{g.n}x{g.n}", "opponent": g.opp.nick,
                              "opponent_rank": rank(g.opp.geuk), "color": g.me,
                              "my_turn": g.phase == "stone removal" or (g.phase == "play" and g.to_move() == g.me),
                              "phase": "play" if g.phase == "ending" else g.phase, "speed": "live", "moves": len(g.moves)})
        if games != self.overview:
            self.overview = games
            await self.hub.broadcast({"ev": "games", "server": self.name, "games": games})

    async def act_ai(self, op, gid, m):
        a = self.ai_games.get(gid)
        if a is None:
            raise RuntimeError("That AI game is gone (Gobana restarted?)")
        if op == "open":
            return self.norm_ai(a)
        if op == "close":
            return None
        if op == "move":
            await a.play_mine(int(m["x"]), int(m["y"]))
        elif op == "pass":
            await a.play_mine(-1, -1)
        elif op == "resign":
            await a.resign()
        elif op == "mark_dead":
            a.toggle_dead(int(m["x"]), int(m["y"]))
            await self.hub.broadcast({"ev": "removed", "server": self.name, "game_id": a.id,
                                      "removed": [list(p) for p in sorted(a.removed)]})
        elif op == "accept_score":
            await a.accept_score()
            return self.norm_ai(a)
        else:
            raise RuntimeError(f"{op} isn't available in games against the AI")
        return None

    async def challenge_ai(self, m):
        if not self.read_cred(self.name):
            raise RuntimeError("Save your Tygem login first (Me → Manage logins)")
        level = int(m.get("bot_id", 10))
        if level not in tygem_ai.LEVELS:
            raise RuntimeError("Pick a strength from 18k to 1k")
        size = int(m.get("size", 19))
        if size not in (9, 19):
            raise RuntimeError("Tygem's AI plays 9×9 and 19×19")
        color = m.get("color", "automatic")
        if color not in ("black", "white"):
            color = random.choice(("black", "white"))
        # keep finished AI games for an hour (so they can still be opened), then let them go
        for k, old in list(self.ai_games.items()):
            if old.phase == "finished" and time.time() - getattr(old, "finished_at", time.time()) > 3600:
                self.ai_games.pop(k, None)
        self.ai_seq += 1
        gid = f"ai{int(time.time()) % 100000}{self.ai_seq}"
        a = tygem_ai.AIGame(self, gid, size, level, color, m.get("time", "10m"))
        try:
            await a.start()
        except BaseException:             # including cancellation: don't leave a half-open session behind
            await asyncio.shield(a.close())
            raise
        self.ai_games[gid] = a
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm_ai(a)})
        await self.refresh_overview()
        return {"game_id": gid}

    # ---------- actions ----------
    async def act(self, op, m):
        gid = m.get("game_id")
        if isinstance(gid, str) and gid.startswith("ai"):
            return await self.act_ai(op, gid, m)
        if isinstance(gid, str) and gid[:1] == "r" and gid[1:].isdigit():
            return await self.act_human(op, gid, m)
        if isinstance(gid, str) and gid[:1] in self.lobbies and gid[1:].isdigit():
            return await self.lobbies[gid[:1]].act(op, dict(m, game_id=int(gid[1:])))
        if op == "games":
            await self.refresh_overview()
            return self.overview
        if op == "seeks":
            await self.play.ensure()
            return self.play.seeks()
        if op == "decline_invite":                  # the invitation card's Decline (a request to us)
            cid = str(m.get("challenge_id") or "")
            if cid.startswith("req:"):
                await self.play.answer(cid[4:], False)
            elif cid.startswith("set:"):                 # the settings card's Decline
                await self.play.answer_offer(cid[4:], False)
            return None
        if op in ("accept_seek", "cancel_seek"):
            await self.play.ensure()
            cid = str(m.get("challenge_id") or "")
            if op == "cancel_seek":
                if cid.startswith("req:"):
                    await self.play.answer(cid[4:], False)
                elif cid.startswith("set:"):
                    await self.play.answer_offer(cid[4:], False)
                else:
                    self.play.outgoing.pop(cid[4:] if cid.startswith("out:") else cid, None)
                    await self.hub.broadcast(self.seeks_msg())
                return None
            if cid.startswith("req:"):
                await self.play.answer(cid[4:], True)
                return {"status": "accepted"}
            if cid.startswith("set:"):
                await self.play.answer_offer(cid[4:], True)
                return {"status": "accepted"}
            settings = {"size": int(m.get("size", 19)), "time": m.get("time", "live"), "color": m.get("color", "automatic"),
                        "ranked": bool(m.get("ranked"))}
            await self.play.challenge(cid, settings)
            return {"status": "sent"}
        if op == "find":
            await self.play.ensure()
            return await self.play.find(str(m.get("uid") or ""))
        if op == "bots":
            return self.bots()
        if op == "challenge_bot":
            return await self.challenge_ai(m)
        if not self.connected:
            raise RuntimeError(self.error or "Tygem is not connected")
        if op == "watchlist":
            return await self.watchlist(m)
        if op == "open":
            return await self.open(int(m["game_id"]))
        if op == "close":
            room = int(m["game_id"])
            self.watching.discard(room)
            self.games.pop(room, None)
            try:
                await self.send(PK["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
            except Exception:
                pass
            return None
        raise RuntimeError(f"{op} isn't available on Tygem")

    async def fresh_list(self):
        # one refresh in flight per lobby: a second caller shares it instead of restarting the half-built list
        t = getattr(self, "_list_task", None)
        if t is None or t.done():
            t = self._list_task = asyncio.create_task(self._fresh_list())
        return await asyncio.shield(t)

    async def _fresh_list(self):
        if not self.connected:
            return []
        self.list_wait = asyncio.get_running_loop().create_future()
        self._acc = None
        await self.send(PK["GAMES_REQ"])
        t0 = time.time()
        while time.time() - t0 < 8 and not self.list_wait.done():
            await asyncio.sleep(0.2)
            a = self._acc
            if a and time.time() - a.get("t", t0) > 1.2:
                break                           # no more chunks coming
        return [(self, g) for g in self.list]

    async def watchlist(self, m):
        c = getattr(self, "_wl_cache", None)
        if c and time.time() - c[0] < 15 and int(m.get("from", 0)) > 0:
            got = c[1]                          # paging through the list just fetched
        else:
            got = await asyncio.gather(self.fresh_list(), *(l.fresh_list() for l in self.lobbies.values()),
                                       return_exceptions=True)
            self._wl_cache = (time.time(), got)
        size = str(m.get("size", "all"))
        rows = []
        for src, g in [x for r in got if isinstance(r, list) for x in r]:
            sz = f"{g['board']}x{g['board']}"
            if size != "all" and (sz != size if size != "other" else g["board"] in (9, 13, 19)):
                continue
            if tygem_prediction(g):
                continue                        # no game: a placeholder board
            row = {"id": src.gid(g["room"]), "name": g["comment"] or None, "size": sz,
                   "black": {"name": g["black_nick"], "rank": rank(g["black_rank"])},
                   "white": {"name": g["white_nick"], "rank": rank(g["white_rank"])},
                   "moves": None, "bot": False, "ranked": True, "handicap": 0,
                   "stage": " · ".join(x for x in (src.room_label + " server",
                                                   f"{g['watchers']} watching" if g["watchers"] else "") if x),
                   "_r": max(g["black_rank"], g["white_rank"])}
            if g.get("status") == TYGEM_FINISHED:
                row["finished"] = True          # finished games are in the list too: marked, after the live ones
            rows.append(row)
        rows.sort(key=lambda x: (bool(x.get("finished")), -x["_r"]))
        for r in rows:
            r.pop("_r")
        start = int(m.get("from", 0))
        return {"total": len(rows), "games": rows[start:start + int(m.get("limit", 50))]}

    async def open(self, room):
        if room in self.games and self.games[room]["loaded"]:
            self.watching.add(room)
            return self.norm(room)
        pending = self.join_wait.get(room)
        if pending is not None and not pending.done():
            entry, fut = self.games.get(room), pending          # another open is joining this room: wait with it
        else:
            info = next((g for g in self.list if g["room"] == room), {})
            if tygem_prediction(info):
                raise RuntimeError(PREDICTION_ROOM)
            entry = self.games[room] = {"info": info, "size": info.get("board") or 19, "moves": {}, "loaded": False,
                                        "phase": "play"}
            fut = asyncio.get_running_loop().create_future()
            self.join_wait[room] = fut
            await self.send(PK["JOIN_REQ"], struct.pack(">HBB", room, 0, 0) + bytes(12))
        def drop_mine():
            if self.games.get(room) is entry:                   # never another open's board
                self.games.pop(room, None)
        try:
            bok = await asyncio.wait_for(asyncio.shield(fut), 10)
        except asyncio.TimeoutError:
            drop_mine()
            raise RuntimeError("Tygem didn't answer the request to watch that game")
        if bok != 1:
            drop_mine()
            raise RuntimeError("Tygem: " + JOIN_ERRORS.get(bok, f"couldn't open that game (code {bok})"))
        await asyncio.sleep(2.5)            # the game so far streams in as move packets
        g = self.games.get(room)
        if g is None:
            raise RuntimeError("the game closed")
        # a result-prediction room, or a room that sent no game: say so, don't show a board that never moves (as tygem.ts)
        why = PREDICTION_ROOM if g.get("prediction") else NOTHING_SENT if not g["moves"] and not g.get("match") and g["phase"] == "play" else None
        if why:
            drop_mine()
            self.watching.discard(room)
            try:
                await self.send(PK["UNJOIN_REQ"], struct.pack(">HBB", room, 0, 0))
            except Exception:
                pass
            raise RuntimeError(why)
        if g["phase"] == "play" and (g.get("info") or {}).get("status") == TYGEM_FINISHED:
            g["phase"], g["outcome"] = "finished", g.get("outcome") or ""   # the list says it's over: not "being played" for ever
        g["loaded"] = True
        self.watching.add(room)
        return self.norm(room)


class TygemLobby(Tygem):
    """Another Tygem room server, only for watching its games (guest session, no playing)."""

    def __init__(self, hub, read_cred, tag, server, label):
        super().__init__(hub, read_cred)
        self.play = None
        self.server, self.tag, self.room_label = server, tag, label

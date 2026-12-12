"""Fox Weiqi (foxwq / 野狐) adapter for Gobana — watching live games, AI games and automatch.

How Fox works (worked out from the Android app, see research/NOTES.md):
- Config: POST {} to https://newframe.foxwq.com/cgi/FetchFoxwqCfg2 -> base64 JSON list of servers.
- HTTP login (JSON POST to https://newframe.foxwq.com/cgi/...):
    guest:    LoginByAccessToken {device_id_md5, client_type:64, client_version, account_type:3,
              access_token: md5("foxwq"+device_id_md5), openid: device_id_md5, channel_id, language, area_code}
    account:  LoginByPassword {user_identifier, password: md5(password), client_type:64, device_id_md5,
              client_version, channel_id}
  -> {result:0, uid, token(base64), fgw_ip, fgw_port}
- Gateway (FGW) TCP. Frame: u16 len (0x7fff,11,u32 len for big) | i16 msgtype | u8 flag | raw | adler32(body).
  FGW messages use msgtype 26200 and raw = u16 head_len | FGWHead protobuf | payload protobuf.
  FGW login: message_id 1, server_type 20001, LoginRequest{session: b64decode(token), client_session_id}.
  Heartbeat: message_id 5, server_type 20001, {client_time}.
- Broadcasts (live games): manager server_type 30016: 110 GetHomeRoomList{start_index,count,version},
  122 GetBroadCastSvrInfo{room_key}. Broadcast server (type/id from those answers): 100 EnterRoom{room_key},
  101 LeaveRoom, 107 HeartBeat{seq, entered_room_key[]}, pushes 103 OperationNotify{Operation}.
  Operation{room_key, op_type, data, seq}: op_type is a proto.game.GoGameMessageID —
  107 StartSetPieceNotify, 203 SetPieceNotify{x,y,color,countdown}, 206 SkipSetPieceNotify (pass),
  213 UndoSetPieceNotify{step}, 108 GameCountdownNotify, 402/403 game end/result.
"""
import asyncio, base64, hashlib, json, logging, re, socket, struct, time, zlib
from urllib.parse import quote

import aiohttp

log = logging.getLogger("goclient.fox")
HTTP = "https://newframe.foxwq.com"
CFG_URL = HTTP + "/cgi/FetchFoxwqCfg2"
CLIENT_VERSION = "6.9.9"
CLIENT_TYPE = 64            # Android
FGW_MSG = 26200
SVR_FGW, SVR_BCAST_MGR, SVR_GAME_MGR, SVR_AI = 20001, 30016, 30006, 30058
# server types the official app keeps alive during a game (msg 305 / msg 3, each {1: game key}); names are ours
SVR_GAME_STATE, SVR_GAME_PRESENCE = 20045, 30042
GAME_OPS = {107, 108, 203, 206, 213, 402, 403, 405}
# automatch "fields" (Chinese rules): (size, Gobana time preset) -> field id
FIELDS = {(19, "blitz"): 108, (19, "live_fast"): 108, (19, "live"): 100, (19, "correspondence"): 101,
          (13, "blitz"): 104, (13, "live_fast"): 104, (13, "live"): 123, (13, "correspondence"): 123,
          (9, "blitz"): 103, (9, "live_fast"): 103, (9, "live"): 103, (9, "correspondence"): 103}
FIELD_TEXT = {100: "19×19 · 5 min + 3×30s", 101: "19×19 · 20 min + 3×60s", 108: "19×19 · 1 min + 3×20s",
              103: "9×9 · 1 min + 3×20s", 104: "13×13 · 1 min + 3×20s", 123: "13×13 · 15 min + 3×30s"}
AI_MAX = {19: 26, 13: 20, 9: 18}    # strongest Fox AI grade per board size


def md5(s):
    return hashlib.md5(s.encode()).hexdigest()


# ---------- tiny protobuf ----------
def varint(n):
    if not -(1 << 63) <= n < (1 << 64):
        raise ValueError(f"number out of range for Fox: {n}")    # would never terminate below
    if n < 0:
        n += 1 << 64
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        if n:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)


def f_int(no, v):
    return varint(no << 3) + varint(int(v))


def f_bytes(no, v):
    if isinstance(v, str):
        v = v.encode()
    return varint(no << 3 | 2) + varint(len(v)) + v


def _rv(b, i):
    v = s = 0
    while True:
        c = b[i]
        i += 1
        v |= (c & 0x7F) << s
        s += 7
        if c < 0x80:
            return v, i


def parse(b):
    """protobuf bytes -> list of (field, value); varints as int, length-delimited as bytes."""
    i, out = 0, []
    while i < len(b):
        k, i = _rv(b, i)
        no, wt = k >> 3, k & 7
        if wt == 0:
            v, i = _rv(b, i)
        elif wt == 2:
            ln, i = _rv(b, i)
            v = b[i:i + ln]
            i += ln
        elif wt == 5:
            v = b[i:i + 4]
            i += 4
        elif wt == 1:
            v = b[i:i + 8]
            i += 8
        else:
            raise ValueError("wire type %d" % wt)
        out.append((no, v))
    return out


def pd(b):
    """parse to dict (last value wins); repeated fields via pl()."""
    return dict(parse(b)) if b else {}


def pl(b, no):
    return [v for k, v in parse(b) if k == no] if b else []


def s64(v):
    return v - (1 << 64) if v >= 1 << 63 else v


def txt(v):
    try:
        return v.decode("utf-8") if isinstance(v, bytes) else (v or "")
    except UnicodeDecodeError:
        return ""


def fox_name(u, fields=(3, 19)):
    """A player's name from a Fox user record: the first real name; a label in angle brackets ("<Afox>") is a
    placeholder, not a name."""
    names = [s for s in (str(txt(u.get(f))).strip() for f in fields) if s]
    real = [s for s in names if not (s.startswith("<") and s.endswith(">"))]
    return real[0] if real else (names[0][1:-1] if names else "")


def readable(b, depth=0):
    """Decode protobuf bytes into nested lists for the game log (best effort)."""
    out = []
    try:
        for k, v in parse(b):
            if isinstance(v, bytes):
                sub = None
                if depth < 4 and v:
                    try:
                        sub = readable(v, depth + 1)
                        if not sub or any(not isinstance(x, list) or not (0 < x[0] < 300) for x in sub):
                            sub = None
                    except Exception:
                        sub = None
                if sub is not None:
                    out.append([k, sub])
                else:
                    try:
                        out.append([k, v.decode("utf-8")])
                    except UnicodeDecodeError:
                        out.append([k, v.hex()])
            else:
                out.append([k, s64(v) if isinstance(v, int) else v])
    except Exception:
        return [[0, b.hex() if isinstance(b, bytes) else str(b)]]
    return out


def frame(msgtype, raw, flag=0):
    body = struct.pack(">hB", msgtype, flag) + raw
    body += struct.pack(">I", zlib.adler32(body))
    if len(body) > 0x7FFE:
        return struct.pack(">hhi", 0x7FFF, 11, len(body)) + body
    return struct.pack(">h", len(body)) + body


def rank(grade):
    if grade is None:
        return ""
    if 0 <= grade < 18:
        return f"{18 - grade}k"
    if 18 <= grade <= 35:
        return f"{grade - 17}d"
    if 100 <= grade <= 117:
        return f"{grade - 99}p"
    return ""


# Fox's public game records (no sign-in), as Fox's H5 pages and open SGF downloaders use them:
#   GET YHWQFetchChessList?srcuid=0&dstuid=<uid>&type=1&lastcode=0 -> {result: 0, chesslist: [{chessid, blackuid, blacknick,
#       blackenname, blackdan, whiteuid, …, winner (2 = White), boardsize, endtime "YYYY-MM-DD HH:MM:SS" (China time)}]}
#   GET YHWQFetchChess?chessid=<id> -> {result: 0, chess: SGF (KM in hundredths of a stone under Chinese rules)}
H5 = "https://h5.foxwq.com/yehuDiamond/chessbook_local"


def fox_json(text):
    """chessid is a 19-digit number: read it as text (the TypeScript version can't hold it as a number)."""
    try:
        return json.loads(re.sub(r'"chessid"\s*:\s*(\d+)', r'"chessid":"\1"', text))
    except ValueError:
        return None


def _num(v, dflt):
    try:
        return int(float(v)) if v is not None and v != "" and not isinstance(v, bool) else dflt
    except (TypeError, ValueError):
        return dflt


def fox_player_info(d, games):
    """QueryUserInfoPanel + the record list -> the shared player card."""
    uid = str(d.get("uid") or "")
    out = {"name": str(d.get("username") or d.get("englishname") or ""), "id": uid, "rank": rank(_num(d.get("dan"), None)),
           "wins": _num(d.get("totalwin"), 0), "losses": _num(d.get("totallost"), 0), "draws": _num(d.get("totalequal"), 0)}
    if isinstance(d.get("signature"), str) and d["signature"].strip():
        out["about"] = d["signature"].strip()
    recent = []
    for g in [g for g in games if isinstance(g, dict)][:20]:
        black = str(g.get("blackuid")) == uid
        side = "white" if black else "black"
        winner = _num(g.get("winner"), 0)
        won = {1: "B", 2: "W"}.get(winner, "")
        color = "B" if black else "W"
        e = {"opponent": str(g.get(side + "nick") or g.get(side + "enname") or ""), "opponent_rank": rank(_num(g.get(side + "dan"), None)),
             "color": color, "result": ("won" if won == color else "lost") if won else "", "utc": False,
             "game_id": str(g.get("chessid") or ""), "size": _num(g.get("boardsize"), 19)}
        if isinstance(g.get("endtime"), str) and re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d", g["endtime"]):
            e["ended"] = g["endtime"]
        recent.append(e)
    out["recent"] = recent
    return out


def fox_sgf_komi(km, rules):
    """Fox's SGF komi in points: KM[375] under Chinese rules is 3.75 stones = 7.5 points."""
    if km is None or km < 50:
        return km
    return km / 100 * (2 if re.search("chinese", rules, re.I) else 1)


def key_id(k):
    """RoomKey bytes -> game id string."""
    d = pd(k)
    return f"{d.get(1, 0)}-{d.get(2, 0)}-{d.get(3, 0)}-{d.get(4, 0)}"


def id_key(gid):
    a = [int(x) for x in str(gid).split("-")]
    return f_int(1, a[0]) + f_int(2, a[1]) + f_int(3, a[2]) + f_int(4, a[3])


class Fox:
    name = "fox"
    label = "Fox"

    def __init__(self, hub, read_cred):
        self.hub = hub
        self.read_cred = read_cred
        self.connected = False
        self.user = None            # set only for a real (non-guest) account
        self.guest = None
        self.error = None
        self.uid = 0
        self.writer = None
        self.seq = 0
        self.pending = {}           # (msg_id, server_type) -> [futures]
        self.games = {}             # game id -> state
        self.bsvr = {}              # game id -> (server_type, server_id) of its broadcast server
        self.brief = {}             # game id -> watch-list entry (players etc.)
        self.watching = set()
        self.overview = []
        self.mine = {}              # my game id -> (server_type, server_id) of its game server
        self.syn = {}               # my game id -> last check_syn sequence seen
        self.seeking = None
        self.kicked = False
        self.kick = asyncio.Event()
        self.dev = md5("connorgo-" + socket.gethostname())   # from before the rename to Gobana: not a new device to Fox

    def status(self):
        st = {"label": self.label, "connected": self.connected, "user": self.user,
              "error": self.error, "signed_in": bool(self.user)}
        if self.connected and not self.user:
            st["note"] = (self.error + " — watching as guest") if self.error else "watching as guest — save a Fox login to play"
        return st

    async def start(self):
        asyncio.create_task(self.run())

    async def relogin(self):
        self.user = None
        if self.writer:
            self.writer.close()
        self.kick.set()

    # ---------- HTTP login ----------
    async def http_login(self, session):
        base = {"client_type": CLIENT_TYPE, "client_version": CLIENT_VERSION, "device_id_md5": self.dev, "channel_id": "0"}
        cred = self.read_cred(self.name)
        self.error = None
        if cred:
            body = dict(base, user_identifier=cred[0], password=md5(cred[1]))
            async with session.post(HTTP + "/cgi/LoginByPassword", json=body) as r:
                d = json.loads(await r.text())
            if d.get("result") == 0:
                self.user = {"id": int(d["uid"]), "username": d.get("username") or cred[0]}
                return d
            self.error = "Fox login failed (%s)" % ({111228: "wrong username or password"}.get(d.get("result"), d.get("result")))
            log.warning(self.error)
        self.user = None
        body = dict(base, account_type=3, access_token=md5("foxwq" + self.dev), openid=self.dev, language=1, area_code="US")
        async with session.post(HTTP + "/cgi/LoginByAccessToken", json=body) as r:
            d = json.loads(await r.text())
        if d.get("result") != 0:
            raise RuntimeError("Fox guest login failed: %s" % d.get("result"))
        self.guest = d.get("username")
        return d

    # ---------- gateway ----------
    def fgw_packet(self, msg_id, server_type, payload, server_id=None):
        self.seq += 1
        head = (f_int(1, msg_id) + f_int(2, self.seq) + f_int(3, self.uid) + f_int(5, CLIENT_TYPE) + f_int(7, server_type)
                + (f_int(8, server_id) if server_id is not None else b"")
                + f_bytes(14, CLIENT_VERSION) + f_bytes(16, self.dev) + f_int(17, 0) + f_int(20, 1) + f_bytes(21, "US"))
        return frame(FGW_MSG, struct.pack(">H", len(head)) + head + payload)

    async def send(self, msg_id, server_type, payload=b"", server_id=None):
        if not self.writer:
            raise RuntimeError("Fox is not connected")
        self.writer.write(self.fgw_packet(msg_id, server_type, payload, server_id))
        await self.writer.drain()

    async def request(self, msg_id, server_type, payload=b"", server_id=None, timeout=12):
        fut = asyncio.get_running_loop().create_future()
        self.pending.setdefault((msg_id, server_type), []).append(fut)
        try:
            await self.send(msg_id, server_type, payload, server_id)
        except BaseException:
            lst = self.pending.get((msg_id, server_type), [])
            if fut in lst:
                lst.remove(fut)           # nothing went out, so no reply will come for this slot
            raise
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            lst = self.pending.get((msg_id, server_type), [])
            if fut in lst:
                lst.remove(fut)
            # its reply may still come and would be taken as the answer to the next request of this kind:
            # start a fresh connection instead (rare: Fox normally answers within a second)
            log.warning("Fox didn't answer message %s: reconnecting", msg_id)
            if self.writer:
                self.writer.close()
            raise RuntimeError("Fox didn't answer")

    async def read_frame(self, reader):
        (ln,) = struct.unpack(">h", await reader.readexactly(2))
        if ln == 0x7FFF:
            await reader.readexactly(2)
            (ln,) = struct.unpack(">i", await reader.readexactly(4))
        body = await reader.readexactly(ln)
        mt, _fl = struct.unpack(">hB", body[:3])
        return mt, body[3:-4]

    async def run(self):
        backoff = 5
        while True:
            try:
                async with aiohttp.ClientSession(headers={"User-Agent": "UnityPlayer"}) as session:
                    d = await self.http_login(session)
                if getattr(self, "uid", None) not in (None, int(d["uid"])):
                    # a different account: the previous one's games, sync state and search aren't ours
                    for gid in list(self.mine):
                        self.watching.discard(gid)
                        self.games.pop(gid, None)
                    self.mine.clear(); self.syn.clear()
                    self.overview, self.seeking = [], None
                self.uid = int(d["uid"])
                # keep the account fields of the login reply (never the tokens) for the Profile tab
                self.login_info = {k: v for k, v in d.items()
                                   if not any(x in k.lower() for x in ("token", "passw", "secret", "key", "sign", "ticket", "fgw"))}
                reader, self.writer = await asyncio.wait_for(asyncio.open_connection(d["fgw_ip"], int(d["fgw_port"])), 15)
                self.writer.write(self.fgw_packet(1, SVR_FGW, f_bytes(1, base64.b64decode(d["token"])) + f_int(2, 1)))
                mt, raw = await asyncio.wait_for(self.read_frame(reader), 15)
                (hl,) = struct.unpack(">H", raw[:2])
                resp = pd(raw[2 + hl:])
                if resp.get(1, 0) != 0:
                    raise RuntimeError("Fox gateway refused the login (%s)" % resp.get(1))
                self.connected = True
                backoff = 5
                log.info("Fox connected as %s (uid %s)", (self.user or {}).get("username") or self.guest, self.uid)
                await self.hub.broadcast(self.hub.status())
                for gid in list(self.watching):
                    if gid not in self.mine:
                        asyncio.create_task(self.enter(gid))
                if self.user:
                    asyncio.create_task(self.game_mgr_login())
                beat = asyncio.create_task(self.heartbeat())
                gbeat = asyncio.create_task(self.game_beat())
                try:
                    while True:
                        mt, raw = await self.read_frame(reader)
                        if mt != FGW_MSG:
                            continue
                        (hl,) = struct.unpack(">H", raw[:2])
                        head, payload = pd(raw[2:2 + hl]), raw[2 + hl:]
                        try:
                            await self.on_message(head.get(1), head.get(7), payload)
                        except Exception:
                            log.exception("Fox message %s/%s", head.get(1), head.get(7))
                finally:
                    beat.cancel()
                    gbeat.cancel()
            except (asyncio.IncompleteReadError, ConnectionError, OSError) as e:
                log.warning("Fox connection lost: %r", e)
            except Exception as e:
                log.warning("Fox: %r", e)
                self.error = str(e)[:200]
            self.connected = False
            if self.writer:
                try:
                    self.writer.close()
                except Exception:
                    pass
            self.writer = None
            for lst in self.pending.values():
                for f in lst:
                    if not f.done():
                        f.set_exception(RuntimeError("Fox disconnected"))
            self.pending.clear()
            await self.hub.broadcast(self.hub.status())
            self.kick.clear()
            if self.kicked:                     # someone else (the Fox app?) took the account: back off
                self.kicked = False
                backoff = max(backoff, 120)
            try:
                await asyncio.wait_for(self.kick.wait(), backoff)
            except asyncio.TimeoutError:
                backoff = min(backoff * 2, 300)

    async def heartbeat(self):
        n = 0
        while True:
            await asyncio.sleep(20)
            n += 1
            await self.send(5, SVR_FGW, f_int(1, int(time.time() * 1000)))
            by_svr = {}
            for gid in self.watching:
                if gid in self.bsvr:
                    by_svr.setdefault(self.bsvr[gid], []).append(gid)
            for (st, sid), gids in by_svr.items():
                gids = [g for g in gids if g not in self.mine]
                if gids:
                    await self.send(107, st, f_int(1, n) + b"".join(f_bytes(2, id_key(g)) for g in gids), sid)
            if self.user:
                await self.send(100010, SVR_GAME_MGR, f_int(1, int(time.time() * 1e6)))
            # (my games in play: game_beat, every second)

    async def game_beat(self):
        """The in-game keepalive, as the official Fox app sends it (capture 2026-12-04): msg 200 to the game server every
        second (the app: every 0.67 s, client time in ms), 305 to 20045 and 3 to 30042 every 5 s, 110 to the game server
        every 10 s. Without it Fox scored Gobana's time losses as losses by disconnection (402 reason 7)."""
        n = 0
        while True:
            await asyncio.sleep(1)
            n += 1
            for gid, (st, sid) in list(self.mine.items()):
                g = self.games.get(gid, {})
                if g.get("phase") != "play":
                    continue
                key = id_key(gid)
                try:
                    await self.send(200, st, f_int(1, int(time.time() * 1000)) + f_int(2, 1) + f_bytes(3, key), sid)
                    if g.get("ai"):
                        continue
                    if n % 5 == 0:
                        await self.send(305, SVR_GAME_STATE, f_bytes(1, key))
                        await self.send(3, SVR_GAME_PRESENCE, f_bytes(1, key))
                    if n % 10 == 0:
                        await self.send(110, st, f_bytes(1, key), sid)
                except Exception:
                    pass

    async def on_message(self, msg_id, svr, payload):
        if msg_id in (201, 204, 323, 301, 304) and svr not in (SVR_FGW, SVR_GAME_MGR, SVR_BCAST_MGR, SVR_AI):
            gid = next((g for g, s in self.mine.items() if s[0] == svr), None)
            if gid:
                self.hub.gamelog.raw(self.name, gid, "in", msg=msg_id, svr=svr, fields=readable(payload))
                d = pd(payload)
                if msg_id in (201, 204) and d.get(1, 0) != 0:
                    await self.hub.broadcast({"ev": "gameerror", "server": self.name, "game_id": gid,
                                              "error": f"Fox rejected that ({'move' if msg_id == 201 else 'pass'}, code {d.get(1)})"})
        lst = self.pending.get((msg_id, svr))
        if lst:
            fut = lst.pop(0)
            if not fut.done():
                fut.set_result(payload)
            return
        if msg_id == 100 and svr == SVR_FGW:   # kicked out: the account signed in somewhere else
            self.kicked = True
            self.error = "In use on another device (Fox allows one sign-in at a time)"
            if self.writer:
                self.writer.close()
            return
        if msg_id in GAME_OPS:                  # pushes from the game server of one of my games
            gid = next((g for g, s in self.mine.items() if s[0] == svr), None)
            if gid:
                self.hub.gamelog.raw(self.name, gid, "in", msg=msg_id, svr=svr, fields=readable(payload))
            if gid and gid in self.games:
                d = pd(payload)
                if msg_id == 203 and 5 in d:
                    self.syn[gid] = pd(d[5]).get(1, self.syn.get(gid, 0))
                if msg_id == 206 and 2 in d:
                    self.syn[gid] = pd(d[2]).get(1, self.syn.get(gid, 0))
                if msg_id == 213 and 4 in d:      # the undo counts as a step too
                    self.syn[gid] = pd(d[4]).get(1, self.syn.get(gid, 0))
                await self.apply_op(gid, {2: msg_id, 3: payload}, live=True)
                if msg_id in (402, 403, 405):
                    self.mine.pop(gid, None)
                    await self.push_overview()
                else:
                    await self.push_overview()
            return
        if msg_id == 200 and svr not in (SVR_FGW,):
            gid = next((g for g, s in self.mine.items() if s[0] == svr), None)
            d = pd(payload)
            if gid:
                self.hub.gamelog.raw(self.name, gid, "in", msg=200, svr=svr, fields=readable(payload))
            if gid and 3 in d:
                self.syn[gid] = pd(d[3]).get(1, self.syn.get(gid, 0))
            return
        if msg_id in (100132, 100135, 100140, 100141) or (msg_id and msg_id > 100000 and msg_id != 100010 and svr == SVR_GAME_MGR):
            self.hub.gamelog.write_actions(server=self.name, op="fox_push", msg=msg_id, svr=svr, fields=readable(payload))
        if msg_id == 100135:                    # automatch found someone: accept
            d = pd(payload)
            await self.send(100136, SVR_GAME_MGR, f_int(1, d.get(1, 0)) + f_int(2, 1) + f_int(3, d.get(8, 0)))
            return
        if msg_id == 100140:                    # entering a game room
            d = pd(payload)
            if d.get(1, 0) == 0 and d.get(2):
                gid = f"{d[2]}-{d.get(3, 0)}-{d.get(4, 0)}-{d.get(7, 0)}"
                self.seeking = None
                await self.hub.broadcast(self.seeks_msg())
                await self.start_my_game(gid, d[2], d.get(3, 0), users=pl(payload, 5))
                await self.hub.broadcast({"ev": "notice", "server": self.name, "text": "Your Fox game has started — it's on Home"})
            return
        if msg_id in (100132, 100141):          # automatch timed out / cancelled
            self.seeking = None
            await self.hub.broadcast(self.seeks_msg())
            return
        if msg_id == 103:                       # OperationNotify from a broadcast server
            op = pd(pd(payload).get(1, b""))
            gid = key_id(op.get(1, b""))
            if gid in self.games and gid not in self.mine:   # my games get their moves from the game server
                await self.apply_op(gid, op, live=True)

    # ---------- game state ----------
    def new_state(self, gid):
        b = self.brief.get(gid, {})
        return {"size": b.get("width", 19), "moves": [], "players": {"black": b.get("black") or {}, "white": b.get("white") or {}},
                "komi": None, "handicap": 0, "initial": {"black": [], "white": []}, "clock": {}, "phase": "play",
                "winner": None, "outcome": "", "title": b.get("title", ""), "period_time": 0, "main_time": 0, "periods": 0,
                "last_move": time.time(), "to_move_uid": None, "uids": {}}

    def set_clock(self, g, cd):
        c = pd(cd)
        col = g["uids"].get(c.get(5))
        if not col:
            return
        pt = c.get(4) or g["period_time"]          # 0 = the byo-yomi period was reset to full after a move
        # field 6 = the time bank once main time is gone. In Fox blitz it is ONE 30 s bank that does not reset
        # between moves (seen 30 -> 24 -> 21 -> 19 -> 15, then a time loss), while fields 3/4 never change.
        # In real byo-yomi field 6 is the byo-yomi time left, more than one period at first (3 x 30 = 90): from then on
        # periods, not a bank (Fox blitz's bank never exceeds one period) (as fox.ts)
        if (g.get("periods") or 0) > 1 and (g.get("period_time") or 0) > 0 and (c.get(6) or 0) > g["period_time"]:
            g["byo6"] = True
        byo = bool(g.get("byo6"))
        periods = c.get(3, 0)
        if byo and not periods and c.get(6):
            periods = max(1, round(c[6] / g["period_time"]))
        g["clock"][col] = {"main": c.get(2, 0), "periods": periods, "period_time": pt, "bank": None if byo else c.get(6)}
        if not byo and c.get(6):
            g["bank_max"] = max(g.get("bank_max", 0), c[6])
        g["last_move"] = time.time()

    async def apply_op(self, gid, op, live=False):
        g = self.games[gid]
        t, data = op.get(2), op.get(3, b"")
        if t == 107:                            # game start: rules, players, setup stones
            d = pd(data)
            rule = pd(d.get(1, b""))
            g["size"] = rule.get(1, g["size"])
            g["handicap"] = rule.get(3, 0)
            if 4 in rule:
                # Chinese rules (9 = 1, Fox's default) count in stones: komi 375 = 3.75 stones = 7.5 points
                g["chinese"] = rule.get(9, 1) != 2
                g["komi"] = rule[4] / 100 * (2 if g["chinese"] else 1)
            g["main_time"], g["period_time"], g["periods"] = rule.get(6, 0), rule.get(7, 0), rule.get(8, 0)
            for u in pl(data, 9):
                u = pd(u)
                col = {1: "black", 2: "white"}.get(u.get(6))
                if col:
                    g["players"][col] = {"id": u.get(1), "name": fox_name(u), "rank": rank(u.get(4))}
                    g["uids"][u.get(1)] = col
                    g["clock"][col] = {"main": u.get(7, g["main_time"]), "periods": u.get(8, g["periods"]),
                                       "period_time": u.get(9, g["period_time"])}
            for sm in pl(data, 18):
                sm = pd(sm)
                if sm.get(1) == 3:              # E_HANDICAP
                    g["initial"]["black" if sm.get(4) == 1 else "white"].append([sm.get(2), sm.get(3)])
        elif t == 203:                          # a move
            d = pd(data)
            if d.get(6) and d.get(6) not in g["uids"] and d.get(3) in (1, 2):
                g["uids"][d[6]] = "black" if d[3] == 1 else "white"
            g["moves"].append([d.get(1, 0), d.get(2, 0)])
            if 4 in d:
                self.set_clock(g, d[4])
            g["last_move"] = time.time()
            if live:
                await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid, "x": d.get(1, 0), "y": d.get(2, 0)})
                await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.clock(gid)})
                # whose move it is in my games changed: Home (and the "your move" notification) hear it
                if gid in self.mine:
                    await self.push_overview()
        elif t == 206:                          # pass
            d = pd(data)
            g["moves"].append([-1, -1])
            if 1 in d:
                self.set_clock(g, d[1])
            if live:
                await self.hub.broadcast({"ev": "move", "server": self.name, "game_id": gid, "x": -1, "y": -1})
                if gid in self.mine:
                    await self.push_overview()
        elif t == 213:                          # undo
            d = pd(data)
            # step = how many moves come off (a game against a person: 2, your move and the reply to it)
            step = d.get(2)
            n = step if step is not None and step > 0 else 1
            del g["moves"][max(0, len(g["moves"]) - n):]
            if live:
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        elif t == 108:                          # clock update
            self.set_clock(g, data)
            if live:
                await self.hub.broadcast({"ev": "clock", "server": self.name, "game_id": gid, "clock": self.clock(gid)})
        elif t in (402, 403, 405):              # game over
            d = pd(data)
            g["phase"] = "finished"
            g["winner"] = {1: "black", 2: "white"}.get(d.get(2))
            pts, reason = d.get(3), d.get(4)
            pts = s64(pts) if isinstance(pts, int) else None   # -1 (sent as 2^64-1) = no score, e.g. a resignation
            if pts and pts > 0:
                v = pts / 100 * (2 if g.get("chinese", True) else 1)
                g["outcome"] = f"{v:g} points" if pts > 50 else f"{pts} points"
            elif reason is not None:
                # 2 = lost on time; 7 = Fox scored it as a loss by disconnection (capture 2026-12-04)
                g["outcome"] = {1: "resignation", 2: "time", 3: "resignation", 7: "by disconnection (Fox)"}.get(reason, "")
            if reason == 4:
                g["winner"], g["outcome"] = None, "draw (agreed)"
            elif reason == 8:
                g["winner"], g["outcome"] = None, "no result (Fox voids very short games)"
            if live:
                await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})

    def clock(self, gid):
        g = self.games[gid]
        to_move = None
        if g["phase"] == "play":
            n = len(g["moves"])
            first_white = bool(g["initial"]["black"]) and g["handicap"] > 1
            to_move = ("white" if n % 2 == 0 else "black") if first_white else ("black" if n % 2 == 0 else "white")
        out = {"to_move": to_move, "elapsed": max(0, time.time() - g["last_move"]), "last_move": 1 if to_move else None, "paused": False}
        for col in ("black", "white"):
            c = g["clock"].get(col) or {"main": g["main_time"], "periods": g["periods"], "period_time": g["period_time"]}
            if c.get("bank") is not None:
                # show the real rule: main time, then one non-resetting bank (counts down after main runs out)
                if c.get("main", 0) > 0:
                    out[col] = {"main": c["main"], "periods": 1, "period_time": c["bank"], "bank": True}
                else:
                    out[col] = {"main": c["bank"], "periods": 0, "period_time": 0, "bank": True}
            else:
                out[col] = {"main": c.get("main", 0), "periods": c.get("periods", 0), "period_time": c.get("period_time", 0)}
        return out

    def norm(self, gid):
        g = self.games[gid]
        n = g["size"]
        tc = ""
        if g["main_time"] or g["period_time"]:
            tc = f"{g['main_time'] // 60}m" + (f" + {g['periods']}×{g['period_time']}s" if g["period_time"] else "")
            if g.get("bank_max"):
                tc = f"{g['main_time'] // 60}m + one {g['bank_max']}s bank (doesn't reset)"
        def p(col):
            x = g["players"].get(col) or {}
            return {"id": x.get("id"), "name": x.get("name") or "?", "rank": x.get("rank", "")}
        first = "white" if (g["initial"]["black"] and g["handicap"] > 1) else "black"
        import sgf as _sgf
        return {"server": self.name, "id": gid, "name": g["title"] or None, "width": n, "height": n,
                "black": p("black"), "white": p("white"), "initial": g["initial"], "initial_player": first,
                "handicap": g["handicap"], "free_handicap": False, "komi": g["komi"], "rules": "",
                "moves": list(g["moves"]), "phase": g["phase"], "removed": [], "outcome": _sgf.result_code(g["winner"], g["outcome"]),
                "winner": g["winner"], "clock": self.clock(gid), "speed": "live", "time": tc, "me": g["uids"].get(self.uid) if gid in self.mine or g.get("mine") else None,
                "url": "https://www.foxwq.com/", "can_mark": False}

    # ---------- my games ----------
    async def game_mgr_login(self):
        try:
            raw = await self.request(100008, SVR_GAME_MGR, f_int(2, 1))
        except Exception as e:
            log.info("Fox game manager login: %r", e)
            return
        lock = pd(pd(raw).get(2, b""))
        st, sid, room = lock.get(2), lock.get(3), lock.get(4)
        if lock.get(1, 1) == 0 and st and st < 1 << 32 and room is not None and room < 1 << 32:
            gid = f"{st}-{sid}-{room}-{lock.get(7, 0)}"
            if gid not in self.mine:
                log.info("Fox: resuming game %s", gid)
                await self.start_my_game(gid, st, sid)

    async def start_my_game(self, gid, st, sid, users=(), ai=None, color=None, size=None):
        self.mine[gid] = (st, sid)
        self.syn.setdefault(gid, 0)
        self.watching.add(gid)
        g = self.games.get(gid) or self.new_state(gid)
        g["mine"] = True
        if size:
            g["size"] = size
        for u in users:
            u = pd(u)
            col = {1: "black", 2: "white"}.get(u.get(6))
            if col:
                g["players"][col] = {"id": u.get(1), "name": fox_name(u), "rank": rank(u.get(4))}
                g["uids"][u.get(1)] = col
        if ai is not None:
            g["ai"] = True
        if ai is not None and color:
            other = "white" if color == "black" else "black"
            g["players"][color] = {"id": self.uid, "name": (self.user or {}).get("username", "me"), "rank": ""}
            g["players"][other] = {"id": None, "name": f"Fox AI {rank(ai)}", "rank": rank(ai)}
            g["uids"][self.uid] = color
        self.games[gid] = g
        try:
            await self.send(200, st, f_int(1, int(time.time() * 1000)) + f_int(2, 1) + f_bytes(3, id_key(gid)), sid)
        except Exception:
            pass
        await self.push_overview()
        await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
        if ai is None and not g["moves"] and not g["uids"]:
            # an automatch room: the match message has no board size or colours, so read the
            # game-start record (107) from the game's broadcast server, like watching does
            asyncio.create_task(self.fetch_setup(gid))

    async def fetch_setup(self, gid):
        for attempt in range(4):
            try:
                st, sid = await self.lookup_bsvr(gid)
                raw = await self.request(100, st, f_bytes(1, id_key(gid)), server_id=sid, timeout=10)
                d = pd(raw)
                det = pd(d.get(2, b""))
                ops = [pd(o) for o in pl(det.get(2, b""), 2)]
                self.hub.gamelog.raw(self.name, gid, "in", msg="setup", code=d.get(1), ops=[o.get(2) for o in ops])
                try:
                    await self.send(101, st, f_bytes(1, id_key(gid)), sid)   # leave the broadcast; moves come from the game server
                except Exception:
                    pass
                start = [o for o in ops if o.get(2) == 107]
                if start and gid in self.games:
                    await self.apply_op(gid, start[0])
                    await self.push_overview()
                    await self.hub.broadcast({"ev": "game", "server": self.name, "game": self.norm(gid)})
                    return
            except Exception as e:
                self.hub.gamelog.raw(self.name, gid, "in", msg="setup", error=repr(e)[:200])
                self.bsvr.pop(gid, None)
            await asyncio.sleep(1.5)

    async def profile(self):
        """Fox's own player panel (the one the Fox app shows): rank, win/loss totals, ranked vs friendly."""
        url = f"{HTTP}/cgi/QueryUserInfoPanel?srcuid=0&dstuid={self.uid}"
        async with aiohttp.ClientSession(headers={"User-Agent": "UnityPlayer"}) as s:
            async with s.get(url, timeout=aiohttp.ClientTimeout(total=15)) as r:
                d = json.loads(await r.text())
        if d.get("result") != 0:
            raise RuntimeError(f"Fox player panel said {d.get('result')}")
        out = {"username": d.get("englishname") or d.get("username"), "rank": rank(d.get("dan")),
               "wins": d.get("totalwin", 0), "losses": d.get("totallost", 0), "extra": [],
               "url": "https://www.foxwq.com/"}
        out["extra"].append(["Ranked games", f"{d.get('promotion_win', 0)}–{d.get('promotion_lost', 0)}"])
        out["extra"].append(["Friendly games", f"{d.get('friendly_win', 0)}–{d.get('friendly_lost', 0)}"])
        if d.get("totalequal"):
            out["extra"].append(["Draws", str(d["totalequal"])])
        recent = d.get("danrecentroundinfo") or ""
        if recent:   # Fox's recent-results string for rank progress: 1 = win, 0 = loss
            out["extra"].append(["Recent ranked results", " ".join("W" if c == "1" else "L" for c in recent)])
        if d.get("registertime"):
            out["extra"].append(["Joined", time.strftime("%b %Y", time.localtime(int(d["registertime"])))])
        return out

    async def _get_json(self, url, ua="Mozilla/5.0"):
        async with aiohttp.ClientSession(headers={"User-Agent": ua}) as s:
            async with s.get(url, timeout=aiohttp.ClientTimeout(total=15)) as r:
                return fox_json(await r.text())

    async def player_info(self, m):
        """The shared player card: Fox's player panel and the public list of their recent games."""
        name = str(m.get("name") or "").strip()
        if not name:
            raise RuntimeError("Name the Fox player")
        d = await self._get_json(f"{HTTP}/cgi/QueryUserInfoPanel?srcuid=0&dstuid=0&username={quote(name)}", "UnityPlayer")
        if not isinstance(d, dict) or d.get("result") != 0 or not str(d.get("uid") or "0").strip("0"):
            raise RuntimeError(f"No Fox player called {name}")
        games = []
        if not _num(d.get("hide_game_record"), 0):
            try:
                lst = await self._get_json(f"{H5}/YHWQFetchChessList?srcuid=0&dstuid={quote(str(d['uid']))}&type=1&lastcode=0")
                if isinstance(lst, dict) and lst.get("result") == 0 and isinstance(lst.get("chesslist"), list):
                    games = lst["chesslist"]
            except Exception as e:
                log.info("Fox game list: %r", e)
        return fox_player_info(d, games)

    async def open_record(self, chessid):
        """A finished game from Fox's public records (a player card's recent games), as a finished board."""
        d = await self._get_json(f"{H5}/YHWQFetchChess?chessid={chessid}")
        if not isinstance(d, dict) or d.get("result") != 0 or not isinstance(d.get("chess"), str) or not d["chess"]:
            raise RuntimeError("Fox doesn't have that game record")
        import sgf
        g = sgf.to_snapshot(d["chess"], self.name, chessid, (self.user or {}).get("username"), None)
        g["komi"] = fox_sgf_komi(g["komi"], str(g.get("rules") or ""))
        return g

    def my_overview(self):
        out = []
        for gid in self.mine:
            g = self.games.get(gid)
            if not g or g["phase"] != "play":
                continue
            n = self.norm(gid)
            me = n["me"] or "black"
            opp = n["white" if me == "black" else "black"]
            out.append({"server": self.name, "id": gid, "size": f"{n['width']}x{n['width']}", "opponent": opp["name"],
                        "opponent_rank": opp["rank"], "color": me, "my_turn": n["clock"]["to_move"] == me,
                        "phase": "play", "speed": "live", "moves": len(n["moves"])})
        return out

    async def push_overview(self):
        ov = self.my_overview()
        if ov != self.overview:
            self.overview = ov
            await self.hub.broadcast({"ev": "games", "server": self.name, "games": ov})

    def seeks_msg(self):
        out = []
        if self.seeking:
            out.append({"id": "seek", "user": "Searching for an opponent…", "rank": "", "size": self.seeking, "width": None,
                        "ranked": True, "handicap": 0, "rules": "", "speed": "live", "time": "automatch", "mine": True, "name": ""})
        return {"ev": "seeks", "server": self.name, "seeks": out}

    def bots_msg(self):
        return {"ev": "bots", "server": self.name,
                "bots": [{"id": gr, "name": f"Fox AI {rank(gr)}", "rank": rank(gr),
                          "sizes": [s for s in (9, 13, 19) if gr <= AI_MAX[s]]} for gr in range(26, -1, -1)]}

    def need_login(self):
        if not self.user:
            raise RuntimeError("Save a Fox login first (Me → Manage logins)")

    async def lookup_bsvr(self, gid):
        if gid in self.bsvr:
            return self.bsvr[gid]
        raw = await self.request(122, SVR_BCAST_MGR, f_bytes(1, id_key(gid)))
        infos = [pd(x) for x in pl(raw, 2)]
        if not infos:
            raise RuntimeError("Fox doesn't know that game (it may have ended)")
        self.bsvr[gid] = (infos[0].get(1), infos[0].get(2))
        return self.bsvr[gid]

    async def enter(self, gid):
        st, sid = await self.lookup_bsvr(gid)
        raw = await self.request(100, st, f_bytes(1, id_key(gid)), server_id=sid, timeout=20)
        d = pd(raw)
        if d.get(1, 0) != 0:
            raise RuntimeError("Fox wouldn't open that game (%s)" % d.get(1))
        self.games[gid] = self.new_state(gid)
        det = pd(d.get(2, b""))
        ops = sorted((pd(o) for o in pl(det.get(2, b""), 2)), key=lambda o: o.get(4, 0))
        for o in ops:
            await self.apply_op(gid, o)
        return self.norm(gid)

    # ---------- actions ----------
    async def act(self, op, m):
        gid = str(m.get("game_id") or "")
        # Fox's public web pages: no gateway needed
        if op == "player_info":
            return await self.player_info(m)
        if re.fullmatch(r"\d{12,}", gid) and op == "open":
            return await self.open_record(gid)
        if re.fullmatch(r"\d{12,}", gid) and op == "close":
            return None
        if not self.connected:
            raise RuntimeError(self.error or "Fox is not connected")
        if op == "watchlist":
            return await self.watchlist(m)
        if op == "open":
            self.watching.add(gid)
            if gid in self.mine and gid in self.games:
                return self.norm(gid)
            return await self.enter(gid)
        if op in ("move", "pass", "resign"):
            self.need_login()
            if gid not in self.mine:
                raise RuntimeError("That isn't one of your Fox games")
            st, sid = self.mine[gid]
            g = self.games[gid]
            key = id_key(gid)
            self.hub.gamelog.raw(self.name, gid, "out", op=op, x=m.get("x"), y=m.get("y"), syn=self.syn.get(gid, 0),
                                 my_color=g["uids"].get(self.uid), moves=len(g["moves"]), svr=st, sid=sid)
            if op == "move":
                n = int(g.get("size") or 19)
                if not (0 <= int(m["x"]) < n and 0 <= int(m["y"]) < n):
                    raise RuntimeError("That point isn't on the board")
                col = 1 if g["uids"].get(self.uid) == "black" else 2
                await self.send(201, st, f_int(1, int(m["x"])) + f_int(2, int(m["y"])) + f_int(3, col)
                                + f_bytes(4, f_int(1, self.syn.get(gid, 0))) + f_bytes(6, key), sid)
            elif op == "pass":
                await self.send(204, st, f_bytes(1, f_int(1, self.syn.get(gid, 0))) + f_bytes(2, key), sid)
            else:
                await self.send(323, st, f_bytes(1, key) + f_int(2, len(g["moves"])), sid)
            return None
        if op == "close":
            if gid in self.mine:
                return None                     # keep following my own games
            self.watching.discard(gid)
            if gid in self.bsvr:
                st, sid = self.bsvr[gid]
                try:
                    await self.send(101, st, f_bytes(1, id_key(gid)), sid)
                except Exception:
                    pass
            self.games.pop(gid, None)
            return None
        if op == "games":
            return self.my_overview()
        if op == "seeks":
            return self.seeks_msg()["seeks"]
        if op == "bots":
            return self.bots_msg()["bots"]
        if op == "challenge_bot":
            self.need_login()
            grade, size = int(m.get("bot_id", 0)), int(m.get("size", 19))
            if grade > AI_MAX.get(size, 26):
                raise RuntimeError(f"Fox's AI only goes up to {rank(AI_MAX[size])} on {size}×{size}")
            color = m.get("color")
            if color not in ("black", "white"):
                color = "black" if int(time.time()) % 2 else "white"
            body = (f_int(1, self.uid) + f_int(2, grade) + f_int(3, size) + f_int(4, 1 if color == "black" else 2)
                    + f_int(5, 0) + f_int(6, 1) + f_int(8, 1) + f_bytes(9, "US") + f_bytes(10, "0"))
            d = pd(await self.request(2, SVR_AI, body, timeout=20))
            if d.get(1, 0) != 0 or 2 not in d:
                raise RuntimeError("Fox wouldn't start an AI game (%s) — the free AI games may be used up for today" % d.get(1))
            gid = key_id(d[2])
            k = pd(d[2])
            await self.start_my_game(gid, k.get(1), k.get(2), ai=grade, color=color, size=size)
            return {"game_id": gid}
        if op == "create_seek":
            self.need_login()
            size = int(m.get("size", 19))
            field = FIELDS.get((size, m.get("time", "live")), 100)
            d = pd(await self.request(100130, SVR_GAME_MGR, f_int(1, field) + f_int(2, 0) + f_bytes(4, "en")))
            if d.get(1, 0) != 0:
                raise RuntimeError("Fox wouldn't start matching (%s)" % d.get(1))
            self.seeking = FIELD_TEXT.get(field, f"field {field}")
            await self.hub.broadcast(self.seeks_msg())
            return {"field": field}
        if op == "cancel_seek":
            await self.request(100139, SVR_GAME_MGR, b"")   # on failure the search stays visible to retry
            self.seeking = None
            await self.hub.broadcast(self.seeks_msg())
            return None
        if op in ("mark_dead", "accept_score", "reject_score"):
            raise RuntimeError("Scoring requests on Fox aren't supported yet — finish by resignation or let Fox count")
        raise RuntimeError(f"{op} isn't available on Fox")

    async def watchlist(self, m):
        # The home list (110) plus the "Game" room list (111, room_type 1). Fox's phone app has no list of ordinary
        # games: these are the featured broadcasts (room types: 0 live, 1 game, 2 records, 5 LAD).
        out, seen = [], set()
        for msg, rt in ((110, None), (111, 1)):
            await self.watch_rooms(msg, rt, out, seen)
        size = str(m.get("size", "all"))
        if size == "other":
            out = [g for g in out if g["width"] not in (9, 13, 19)]
        elif size != "all":
            out = [g for g in out if g["size"] == size]
        return {"total": len(out), "games": out}

    async def watch_rooms(self, msg, room_type, out, seen):
        start = 0
        while start < 300:
            if room_type is None:
                body = f_int(1, start) + f_int(2, 50) + f_bytes(3, CLIENT_VERSION)
            else:
                body = f_bytes(1, f_int(1, room_type) + f_int(2, start) + f_int(3, 50)) + f_bytes(2, CLIENT_VERSION)
            raw = await self.request(msg, SVR_BCAST_MGR, body)
            frb = pd(raw).get(2, b"")
            fr, rooms = pd(frb), pl(frb, 5)
            for r in rooms:
                r = pd(r)
                info = pd(r.get(2, b""))
                gid = key_id(info.get(1, b""))
                b = pd(r.get(3, b""))
                if b:
                    self.bsvr[gid] = (b.get(1), b.get(2))
                players = {}
                for u in pl(r.get(2, b""), 2):
                    u = pd(u)
                    col = {1: "black", 2: "white"}.get(u.get(8))
                    if col:
                        players[col] = {"id": u.get(1), "name": txt(u.get(16)) or txt(u.get(2)), "rank": rank(u.get(3))}
                size = pd(info.get(3, b"")).get(1, 19)
                show = pd(info.get(8, b""))
                state = info.get(4)
                entry = {"id": gid, "size": f"{size}x{size}", "width": size, "moves": info.get(16) or info.get(17) or 0,
                         "black": players.get("black") or {"name": "?", "rank": ""},
                         "white": players.get("white") or {"name": "?", "rank": ""},
                         "bot": False, "ranked": False, "handicap": 0, "title": txt(show.get(2)), "finished": state == 4,
                         "stage": " · ".join(x for x in (txt(show.get(2))[:60], f"{info.get(10, 0)} watching" if info.get(10) else "",
                                                        {1: "opening", 3: "endgame", 4: "finished", 6: "review"}.get(state, "")) if x)}
                self.brief[gid] = entry
                if gid not in seen:
                    seen.add(gid)
                    out.append(entry)
            total = fr.get(3, 0)
            start += 50
            if not rooms or start >= total:
                break

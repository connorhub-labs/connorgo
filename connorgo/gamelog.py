"""Close logging of the user's own games, for finding bugs.

One JSON-lines file per game in GAMELOG_DIR (default ~/.connorgo/gamelogs):
    <YYYYMMDD>-<server>-<game id>.jsonl
Every line: {"t": unix time, "iso": local time, "kind": ..., ...}
    kind "event"   - what the browser was sent (game snapshots, moves, clocks, phases, errors)
    kind "action"  - what the browser asked for (op + arguments), with ok/error/result and milliseconds
    kind "raw"     - adapter-level protocol traffic for the game (e.g. Fox messages in/out, decoded)
    kind "client"  - warnings/errors the page itself showed (toasts)
Actions that aren't tied to a game yet (posting a seek, starting a bot game) go to actions-<YYYYMM>.jsonl.
A game counts as "mine" once any adapter reports me = black/white for it, or it shows up on Home.
"""
import json, logging, os, pathlib, time

log = logging.getLogger("goclient.gamelog")
DIR = pathlib.Path(os.environ.get("GAMELOG_DIR", str(pathlib.Path.home() / ".connorgo" / "gamelogs")))
GAME_EVENTS = {"game", "move", "clock", "phase", "removed", "gameerror"}
GAME_OPS = {"move", "pass", "resign", "mark_dead", "accept_score", "reject_score", "open", "close"}
START_OPS = {"challenge_bot", "create_seek", "accept_seek", "cancel_seek"}


import re as _re

_SECRET_WORDS = {"password", "passwd", "pwd", "pw", "token", "secret", "auth", "authorization", "cookie",
                 "session", "sessionid", "sid", "jwt", "credential", "csrf", "xsrf", "apikey", "otp", "signature"}
_KEY_KINDS = {"private", "api", "secret", "access", "signing", "session", "auth"}
_JWT = _re.compile(r"\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}")


def secret_key(k):
    """Does this key name a secret? By its words, not any substring (as gamelog.ts secretKey)."""
    s = _re.sub(r"([A-Z]+)([A-Z][a-z])", r"\1 \2", _re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", str(k)))
    words = [w for w in _re.split(r"[^a-z0-9]+", s.lower()) if w]
    if any(w in _SECRET_WORDS or (w.endswith("s") and w[:-1] in _SECRET_WORDS)
           or _re.search(r"(token|secret|password|cookie|jwt)s?$", w) for w in words):
        return True
    if "key" not in words:
        return False
    i = len(words) - 1 - words[::-1].index("key")
    return len(words) == 1 or (i > 0 and words[i - 1] in _KEY_KINDS)


def redact(v, depth=0):
    """Secrets out of a logged frame, for showing it (as gamelog.ts redact)."""
    if depth > 8:
        return "…"
    if isinstance(v, str):
        if _JWT.search(v):
            return "[redacted]"
        return v[:400] + "…" if len(v) > 400 else v
    if isinstance(v, list):
        return [redact(x, depth + 1) for x in v[:200]]
    if isinstance(v, dict):
        return {k: "[redacted]" if secret_key(k) and x is not None and not isinstance(x, bool) else redact(x, depth + 1)
                for k, x in v.items()}
    return v


def _safe(s):
    return "".join(c if c.isalnum() or c in "-_" else "_" for c in str(s))[:80]


class GameLog:
    def __init__(self):
        self.mine = {}          # (server, id) -> file path
        try:
            DIR.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            log.warning("game log dir %s: %r", DIR, e)
        self._scrub_logins()

    def _scrub_logins(self):
        """Versions before 0.9.5 wrote Tygem's login packet (account name and password, in hex) to the action log.
        Remove those lines once."""
        mark = DIR / ".scrubbed-tygem-login"
        if mark.exists():
            return
        try:
            for p in DIR.glob("actions-*.jsonl"):
                lines = p.read_text(encoding="utf-8", errors="replace").splitlines(keepends=True)
                keep = [l for l in lines if not ('"tygem_out"' in l and '"cmd": 165,' in l)]
                if len(keep) != len(lines):
                    tmp = p.with_suffix(".tmp")
                    tmp.write_text("".join(keep), encoding="utf-8")
                    os.replace(tmp, p)
                    log.info("removed %d logged Tygem login packets from %s", len(lines) - len(keep), p.name)
            mark.write_text("done\n")
        except Exception as e:
            log.warning("scrubbing old Tygem login lines: %r", e)

    def _path(self, server, gid):
        key = (server, str(gid))
        if key not in self.mine:
            day = time.strftime("%Y%m%d")
            existing = sorted(DIR.glob(f"*-{_safe(server)}-{_safe(gid)}.jsonl"))
            self.mine[key] = existing[-1] if existing else DIR / f"{day}-{_safe(server)}-{_safe(gid)}.jsonl"
        return self.mine[key]

    def is_mine(self, server, gid):
        return (server, str(gid)) in self.mine

    def mark(self, server, gid, why="", game=None):
        if gid is None or self.is_mine(server, gid):
            return
        self._path(server, gid)
        self._reuse_check(server, gid, game)   # (so the note goes into a new game's own file too)
        self.write(server, gid, "note", text=f"started logging this game ({why})")

    def _fresh_path(self, server, gid):
        """A file name for this game that isn't taken: <day>-<server>-<id>.jsonl, else <day>.2-..., <day>.3-..."""
        day, tail = time.strftime("%Y%m%d"), f"-{_safe(server)}-{_safe(gid)}.jsonl"
        if not (DIR / (day + tail)).exists():
            return DIR / (day + tail)
        k = 2
        while (DIR / f"{day}.{k}{tail}").exists():
            k += 1
        return DIR / f"{day}.{k}{tail}"

    def write(self, server, gid, kind, **data):
        try:
            if kind == "event" and data.get("ev") == "game":
                self._reuse_check(server, gid, data.get("game"))
            p = self._path(server, gid)
            rec = {"t": round(time.time(), 3), "iso": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": kind, **data}
            with open(p, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
        except Exception as e:
            log.warning("game log write: %r", e)

    def _reuse_check(self, server, gid, g):
        # a game still going whose id already has the log of a FINISHED game: a server reusing ids (PlayOK's table
        # numbers, IGS's game numbers) started a new game under it — its own file, so the finished game's record
        # and Completed row are never overwritten (as gamelog.ts)
        key = (server, str(gid))
        if not hasattr(self, "_checked"):
            self._checked = set()
        if isinstance(g, dict) and g.get("phase") and g.get("phase") != "finished":
            if key not in self._checked:
                self._checked.add(key)
                was = self._path(server, gid)
                s = self._summary(was) if was.exists() else None
                if s and s.get("phase") == "finished":
                    self.mine[key] = self._fresh_path(server, gid)
        elif isinstance(g, dict) and g.get("phase") == "finished":
            self._checked.discard(key)   # (the id may come back for another game later in this run)

    def write_actions(self, **data):
        try:
            p = DIR / f"actions-{time.strftime('%Y%m')}.jsonl"
            rec = {"t": round(time.time(), 3), "iso": time.strftime("%Y-%m-%d %H:%M:%S"), **data}
            with open(p, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
        except Exception as e:
            log.warning("action log write: %r", e)

    # ---- hooks called by the hub ----
    def on_broadcast(self, msg):
        ev, server = msg.get("ev"), msg.get("server")
        if ev == "games":                                   # Home list: everything in it is mine
            for g in msg.get("games") or []:
                self.mark(server, g.get("id"), "listed on Home")
            return
        if ev not in GAME_EVENTS:
            return
        if ev == "game":
            g = msg.get("game") or {}
            gid = g.get("id")
            if g.get("me"):
                self.mark(server, gid, "I'm playing " + str(g.get("me")), g)
            if self.is_mine(server, gid):
                self.write(server, gid, "event", ev="game", game=g)
            return
        gid = msg.get("game_id")
        if self.is_mine(server, gid):
            self.write(server, gid, "event", **{k: v for k, v in msg.items() if k not in ("server",)})

    def on_action(self, req, ok, result, error, ms):
        server, op, gid = req.get("server"), req.get("op"), req.get("game_id")
        args = {k: v for k, v in req.items() if k not in ("id", "op", "server", "password")}
        if op == "open" and ok and isinstance(result, dict) and result.get("me"):
            self.mark(server, result.get("id", gid), "opened, I'm playing " + str(result.get("me")), result)
        if op in START_OPS:
            self.write_actions(server=server, op=op, args=args, ok=ok, error=error, result=result, ms=ms)
            new_id = (result or {}).get("game_id") if isinstance(result, dict) else None
            if ok and new_id:
                self.mark(server, new_id, f"created by {op}")
                self.write(server, new_id, "action", op=op, args=args, ok=ok, result=result, ms=ms)
            return
        if gid is not None and self.is_mine(server, gid) and (op in GAME_OPS or op not in ("watchlist", "seeks", "bots", "games")):
            res = result if op != "open" else {"snapshot": result}
            self.write(server, gid, "action", op=op, args=args, ok=ok, error=error, result=res, ms=ms)
            if op == "open" and ok and isinstance(result, dict) and result.get("moves") is not None:
                self.write(server, gid, "event", ev="game", game=result)   # so the game replays from the log

    # ---- completed games, read back from the logs ----
    @staticmethod
    def _read(path, gid=None):
        """(first iso, iso and time of the last record, game) from one log file. The game is the last full board
        for that game id, with the moves, phase changes and dead stones logged after it applied, so a game whose
        end arrived as a phase event still reads as finished with all its moves."""
        first, last_iso, last_t, game = None, None, None, None
        want = None if gid is None else str(gid)
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if first is None:
                    first = r.get("iso")
                if r.get("kind") != "event":
                    continue
                ev = r.get("ev")
                if ev == "game":
                    g = r.get("game") or {}
                    if want is not None and str(g.get("id")) != want:
                        continue                  # a different game that landed in this file
                    # the side we played stays ours when a later snapshot of the game lacks it (as gamelog.ts)
                    same = bool(game) and str(game.get("id")) == str(g.get("id"))
                    was = game.get("me") if same else None
                    # a finished game saved again ended when it first said so: its end time stays (as gamelog.ts)
                    done_already = same and game.get("phase") == "finished" and g.get("phase") == "finished"
                    game = dict(g)
                    if game.get("me") is None and was:
                        game["me"] = was
                    if not done_already:
                        last_iso, last_t = r.get("iso"), r.get("t")
                    continue
                if game is None or (r.get("game_id") is not None and str(r.get("game_id")) != str(game.get("id"))):
                    continue
                if game.get("phase") == "finished":     # later lines don't move a finished game's end
                    if ev == "removed" and "removed" in r:
                        game["removed"] = r["removed"]
                    elif ev == "phase" and isinstance(r.get("phase"), str) and r["phase"] != "finished":
                        game["phase"] = r["phase"]
                        last_iso, last_t = r.get("iso"), r.get("t")
                    continue
                if ev == "move":
                    game["moves"] = list(game.get("moves") or []) + [[r.get("x", -1), r.get("y", -1)]]
                elif ev == "phase" and isinstance(r.get("phase"), str):
                    game["phase"] = r["phase"]
                elif ev == "removed" and "removed" in r:
                    game["removed"] = r["removed"]
                else:
                    continue
                last_iso, last_t = r.get("iso"), r.get("t")
        return first, last_iso, last_t, game

    def _summary(self, path):
        first, last_iso, last_t, g = self._read(path)
        if not g:
            return None
        me = g.get("me")
        opp = (g.get("white") if me == "black" else g.get("black")) or {}
        mine = (g.get(me) if me in ("black", "white") else None) or {}
        res = "won" if g.get("winner") and g.get("winner") == me else "lost" if g.get("winner") else ""
        return {"server": g.get("server"), "id": g.get("id"), "started": first, "ended": last_iso, "t": last_t,
                "phase": g.get("phase"), "color": me, "opponent": opp.get("name"), "opponent_rank": opp.get("rank", ""),
                "my_name": mine.get("name"), "result": res, "outcome": g.get("outcome") or "", "winner": g.get("winner"),
                "size": f"{g.get('width')}x{g.get('height')}", "moves": len(g.get("moves") or []), "name": g.get("name")}

    def history(self, limit=300):
        if not hasattr(self, "_hcache"):
            self._hcache = {}
        out, files = [], []
        for p in DIR.glob("*.jsonl"):
            if p.name.startswith("actions-"):
                continue
            try:
                files.append((p.stat().st_mtime, p))
            except OSError:
                continue                  # removed while we were looking
        for mt, p in sorted(files, key=lambda x: x[0], reverse=True):
            c = self._hcache.get(p.name)
            if not c or c[0] != mt:
                try:
                    c = (mt, self._summary(p))
                except Exception as e:
                    log.warning("history %s: %r", p.name, e)
                    continue
                self._hcache[p.name] = c
            s = c[1]
            if s and s["phase"] == "finished" and s.get("color") and s.get("outcome") != "continued" and not (
                    s.get("moves") == 0 and not s.get("winner") and "closed before the game started" in str(s.get("outcome"))):
                out.append({**s, "log": p.name})      # which file: two games can share an id (as gamelog.ts)
            if len(out) >= limit:
                break
        return out

    def unfinished(self, server):
        """A server's games of the person's whose log still says they're going, with their last board and when the log
        last had news of them, newest first (as gamelog.ts)."""
        out = []
        for p in DIR.glob(f"*-{_safe(server)}-*.jsonl"):
            if p.name.startswith("actions-"):
                continue
            try:
                _first, iso, t, g = self._read(p)
            except Exception:
                continue
            if not g or str(g.get("server") or server) != server or not g.get("phase") or g.get("phase") == "finished":
                continue
            if g.get("me") not in ("black", "white") or not p.name.endswith(f"-{_safe(server)}-{_safe(g.get('id'))}.jsonl"):
                continue
            out.append({"id": str(g.get("id")), "log": p.name, "t": t, "iso": iso, "game": g})
        return sorted(out, key=lambda u: -(u["t"] or 0))

    def close_logged(self, log_name, game, at):
        """Finish a game in its own log file, dated `at` = (t, iso) (its last news), or now when that's unknown."""
        p = DIR / log_name
        if "/" in log_name or "\\" in log_name or not p.exists():
            return
        t, iso = at
        rec = {"t": t if t is not None else round(time.time(), 3), "iso": iso or time.strftime("%Y-%m-%d %H:%M:%S"),
               "kind": "event", "ev": "game", "game": game}
        with open(p, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")

    def snapshot(self, server, gid, log_name=None):
        tail = f"-{_safe(server)}-{_safe(gid)}.jsonl"
        if isinstance(log_name, str) and log_name.endswith(tail) and "/" not in log_name and "\\" not in log_name and (DIR / log_name).exists():
            p = DIR / log_name                    # the file a Completed row came from (as gamelog.ts)
        else:
            p = self._path(server, gid) if self.is_mine(server, gid) else next(iter(sorted(DIR.glob(f"*{tail}"))), None)
        if not p or not p.exists():
            raise RuntimeError("No record of that game")
        g = self._read(p, gid)[3]
        if not g:
            raise RuntimeError("That game's record has no board in it")
        return g

    def frames(self, server, gid, limit=200):
        """The last frames exchanged with the server for one game ("raw" lines and the actions asked for), newest last,
        secrets taken out: the page's Connection log."""
        p = self._path(server, gid) if self.is_mine(server, gid) else next(iter(sorted(DIR.glob(f"*-{_safe(server)}-{_safe(gid)}.jsonl"))), None)
        if not p or not p.exists():
            return []
        out = []
        for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
            try:
                r = json.loads(line)
            except ValueError:
                continue
            if r.get("kind") == "raw":
                rest = {k: v for k, v in r.items() if k not in ("t", "iso", "kind", "dir")}
                out.append({"iso": r.get("iso"), "dir": r.get("dir"), "data": redact(rest)})
            elif r.get("kind") == "action":
                out.append({"iso": r.get("iso"), "dir": "op", "data": redact({"op": r.get("op"), "args": r.get("args"),
                                                                              "ok": r.get("ok"), "error": r.get("error")})})
        return out[-max(1, min(1000, int(limit))):]

    def raw(self, server, gid, direction, **data):
        """Adapters call this for protocol traffic of the user's own games."""
        if self.is_mine(server, gid):
            self.write(server, gid, "raw", dir=direction, **data)

    def client(self, server, gid, text, extra=None):
        if gid is not None and server and self.is_mine(server, gid):
            self.write(server, gid, "client", text=text, extra=extra)
        elif gid is not None and server:
            self.write_actions(op="client", server=server, game_id=gid, text=text, extra=extra)
        else:
            self.write_actions(op="client", server=server, text=text, extra=extra)

"""Close logging of the user's own games, for finding bugs.

One JSON-lines file per game in GAMELOG_DIR (default ~/.connorgo/gamelogs):
    <YYYYMMDD>-<server>-<game id>.jsonl
Every line: {"t": unix time, "iso": local time, "kind": ..., ...}
    kind "event"   - what the browser was sent (game snapshots, moves, clocks, phases, errors)
    kind "action"  - what the browser asked for (op + arguments), with ok/error/result and milliseconds
    kind "raw"     - adapter-level protocol traffic for the game (e.g. Fox messages in/out, decoded)
    kind "client"  - warnings/errors the page itself showed (toasts)
Actions that aren't tied to a game yet (posting a seek, starting a bot game) go to actions-<YYYYMM>.jsonl.
A game counts as "mine" once any adapter reports me = black/white for it, or it shows up in My games.
"""
import json, logging, os, pathlib, time

log = logging.getLogger("goclient.gamelog")
DIR = pathlib.Path(os.environ.get("GAMELOG_DIR", str(pathlib.Path.home() / ".connorgo" / "gamelogs")))
GAME_EVENTS = {"game", "move", "clock", "phase", "removed", "gameerror"}
GAME_OPS = {"move", "pass", "resign", "mark_dead", "accept_score", "reject_score", "open", "close"}
START_OPS = {"challenge_bot", "create_seek", "accept_seek", "cancel_seek"}


def _safe(s):
    return "".join(c if c.isalnum() or c in "-_" else "_" for c in str(s))[:80]


class GameLog:
    def __init__(self):
        self.mine = {}          # (server, id) -> file path
        try:
            DIR.mkdir(parents=True, exist_ok=True)
        except Exception as e:
            log.warning("game log dir %s: %r", DIR, e)

    def _path(self, server, gid):
        key = (server, str(gid))
        if key not in self.mine:
            day = time.strftime("%Y%m%d")
            existing = sorted(DIR.glob(f"*-{_safe(server)}-{_safe(gid)}.jsonl"))
            self.mine[key] = existing[-1] if existing else DIR / f"{day}-{_safe(server)}-{_safe(gid)}.jsonl"
        return self.mine[key]

    def is_mine(self, server, gid):
        return (server, str(gid)) in self.mine

    def mark(self, server, gid, why=""):
        if gid is None or self.is_mine(server, gid):
            return
        self._path(server, gid)
        self.write(server, gid, "note", text=f"started logging this game ({why})")

    def write(self, server, gid, kind, **data):
        try:
            p = self._path(server, gid)
            rec = {"t": round(time.time(), 3), "iso": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": kind, **data}
            with open(p, "a", encoding="utf-8") as f:
                f.write(json.dumps(rec, ensure_ascii=False, default=str) + "\n")
        except Exception as e:
            log.warning("game log write: %r", e)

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
        if ev == "games":                                   # My games list: everything in it is mine
            for g in msg.get("games") or []:
                self.mark(server, g.get("id"), "listed in My games")
            return
        if ev not in GAME_EVENTS:
            return
        if ev == "game":
            g = msg.get("game") or {}
            gid = g.get("id")
            if g.get("me"):
                self.mark(server, gid, "I'm playing " + str(g.get("me")))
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
            self.mark(server, result.get("id", gid), "opened, I'm playing " + str(result.get("me")))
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

    # ---- completed games, read back from the logs ----
    def _summary(self, path):
        first = last = None
        with open(path, encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if first is None:
                    first = r.get("iso")
                if r.get("kind") == "event" and r.get("ev") == "game":
                    last = r
        if not last:
            return None
        g = last["game"]
        me = g.get("me")
        opp = (g.get("white") if me == "black" else g.get("black")) or {}
        mine = (g.get(me) if me in ("black", "white") else None) or {}
        res = "won" if g.get("winner") and g.get("winner") == me else "lost" if g.get("winner") else ""
        return {"server": g.get("server"), "id": g.get("id"), "started": first, "ended": last.get("iso"), "t": last.get("t"),
                "phase": g.get("phase"), "color": me, "opponent": opp.get("name"), "opponent_rank": opp.get("rank", ""),
                "my_name": mine.get("name"), "result": res, "outcome": g.get("outcome") or "", "winner": g.get("winner"),
                "size": f"{g.get('width')}x{g.get('height')}", "moves": len(g.get("moves") or []), "name": g.get("name")}

    def history(self, limit=300):
        if not hasattr(self, "_hcache"):
            self._hcache = {}
        out = []
        for p in sorted(DIR.glob("*.jsonl"), key=lambda p: p.stat().st_mtime, reverse=True):
            if p.name.startswith("actions-"):
                continue
            mt = p.stat().st_mtime
            c = self._hcache.get(p.name)
            if not c or c[0] != mt:
                try:
                    c = (mt, self._summary(p))
                except Exception as e:
                    log.warning("history %s: %r", p.name, e)
                    continue
                self._hcache[p.name] = c
            s = c[1]
            if s and s["phase"] == "finished" and s.get("color"):
                out.append(s)
            if len(out) >= limit:
                break
        return out

    def snapshot(self, server, gid):
        p = self._path(server, gid) if self.is_mine(server, gid) else next(iter(sorted(DIR.glob(f"*-{_safe(server)}-{_safe(gid)}.jsonl"))), None)
        if not p or not p.exists():
            raise RuntimeError("No record of that game")
        last = None
        with open(p, encoding="utf-8") as f:
            for line in f:
                try:
                    r = json.loads(line)
                except ValueError:
                    continue
                if r.get("kind") == "event" and r.get("ev") == "game":
                    last = r["game"]
        if not last:
            raise RuntimeError("That game's record has no board in it")
        return last

    def raw(self, server, gid, direction, **data):
        """Adapters call this for protocol traffic of the user's own games."""
        if self.is_mine(server, gid):
            self.write(server, gid, "raw", dir=direction, **data)

    def client(self, server, gid, text, extra=None):
        if gid is not None and server:
            self.mark(server, gid, "page reported a problem")
            self.write(server, gid, "client", text=text, extra=extra)
        else:
            self.write_actions(op="client", server=server, text=text, extra=extra)

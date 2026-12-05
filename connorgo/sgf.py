"""Minimal SGF reader -> ConnorGo game snapshot (main line only), for replaying finished games."""
import re

def result_code(winner, outcome):
    """A result in the form KGS and IGS give it, for every server: "B+Resign", "W+Time", "B+Forfeit", "W+7.5".
    outcome is the server's own words ("resignation", "R", "time", "12.5 points", or a code already). Without a
    winner, or for other words (Fox's "by disconnection"), they stay. (as sgf.ts resultCode)"""
    o = str(outcome if outcome is not None else "").strip()
    c = "B" if winner == "black" else "W" if winner == "white" else None
    m = re.match(r"^([BW])\+(.*)$", o, re.I | re.S)
    if m:
        c, o = m.group(1).upper(), m.group(2).strip()
    if not c:
        return o
    how = o.lower()
    if re.fullmatch(r"r|res|resign|resigned|resignation|by resignation", how):
        return f"{c}+Resign"
    if re.fullmatch(r"t|time|timeout|on time|by time|time out|time-out", how):
        return f"{c}+Time"
    if re.fullmatch(r"f|forfeit|by forfeit", how):
        return f"{c}+Forfeit"
    n = re.fullmatch(r"(?:by\s+)?(\d+(?:\.\d+)?)(?:\s*points?)?", how)
    if n:
        return f"{c}+{n.group(1)}"
    return f"{c}+{o}" if m else o


_PROP = re.compile(r"([A-Z]+)((?:\s*\[(?:\\.|[^\]\\])*\])+)", re.S)
_VAL = re.compile(r"\[((?:\\.|[^\]\\])*)\]", re.S)


def _nodes(sgf):
    """Main-line nodes as dicts {prop: [values]}."""
    m = re.search(r"\(\s*;", sgf)              # "(;" — some servers (DGS) put a line break between them
    s = sgf[m.start() + 1:] if m else sgf
    # The main line is everything up to the first ')': SGF lists the main branch first at every fork,
    # so entering each '(' as we meet it and stopping at the first ')' walks exactly the main line.
    out_chars, in_val, j = [], False, 0
    while j < len(s):
        c = s[j]
        if in_val:
            out_chars.append(c)
            if c == "\\" and j + 1 < len(s):
                out_chars.append(s[j + 1])
                j += 2
                continue
            if c == "]":
                in_val = False
        elif c == "[":
            in_val = True
            out_chars.append(c)
        elif c == ")":
            break
        elif c == ";":
            out_chars.append("\x00")          # node separator outside values
        elif c != "(":
            out_chars.append(c)
        j += 1
    nodes = []
    for chunk in "".join(out_chars).split("\x00"):
        if not chunk.strip():
            continue
        node = {}
        for m in _PROP.finditer(chunk):
            node.setdefault(m.group(1), []).extend(v.replace("\\]", "]").replace("\\\\", "\\") for v in _VAL.findall(m.group(2)))
        nodes.append(node)
    return nodes


def _idx(ch):
    """SGF coordinate letter: a-z = 0-25, A-Z = 26-51 (boards over 26 lines)."""
    if "a" <= ch <= "z":
        return ord(ch) - 97
    if "A" <= ch <= "Z":
        return ord(ch) - 65 + 26
    return -1


def _pt(v, size, height=None):
    h = height or size
    if not v or len(v) < 2 or (v == "tt" and size <= 19 and h <= 19):
        return [-1, -1]
    x, y = _idx(v[0]), _idx(v[1])
    if not (0 <= x < size and 0 <= y < h):
        return [-1, -1]
    return [x, y]


def _pts(vals, w, h):
    """Setup points, expanding compressed ranges like AB[aa:bb] (four stones)."""
    out = []
    for v in vals:
        if ":" in v:
            a, b = v.split(":", 1)
            p, q = _pt(a, w, h), _pt(b, w, h)
            if p[0] < 0 or q[0] < 0:
                continue
            for x in range(min(p[0], q[0]), max(p[0], q[0]) + 1):
                for y in range(min(p[1], q[1]), max(p[1], q[1]) + 1):
                    out.append([x, y])
        else:
            pt = _pt(v, w, h)
            if pt[0] >= 0:
                out.append(pt)
    return out


INFO = ("RE", "PB", "PW", "BR", "WR", "KM", "RU", "DT", "GN", "HA", "TM")


def to_snapshot(sgf, server, gid, me_name=None, url=None):
    if not re.search(r"\(\s*;", sgf):
        raise ValueError("not an SGF game record")      # e.g. an error page: let the caller fall back to the log
    nodes = _nodes(sgf)
    if not nodes:
        raise ValueError("empty SGF")
    root = nodes[0]
    info = dict(root)
    for n in nodes[1:]:                  # game info may sit on a later main-line node
        for k in INFO:
            if k in n and k not in info:
                info[k] = n[k]
    g = lambda k, d="": (info.get(k) or [d])[0]
    try:
        dims = [int(x) for x in re.findall(r"\d+", g("SZ", "19"))[:2]] or [19]
        width, height = dims[0], dims[-1]            # SZ[19] or rectangular SZ[9:13]
    except Exception:
        width = height = 19
    size = width
    init = {"black": _pts(root.get("AB", []), width, height), "white": _pts(root.get("AW", []), width, height)}
    moves, first = [], None
    for i, n in enumerate(nodes):
        for col in ("B", "W"):
            if col in n:                 # a move in the root is legal too (rare)
                if first is None:
                    first = "black" if col == "B" else "white"
                moves.append(_pt(n[col][0], width, height))
        if i and ("AB" in n or "AW" in n) and not moves:
            # setup before the first move (e.g. KGS free handicap placed as setup). Setup edits after moves have
            # started (reviews) can't be shown in a replay of moves, so they're left out rather than misplaced
            init["black"] += _pts(n.get("AB", []), width, height)
            init["white"] += _pts(n.get("AW", []), width, height)
    re_ = g("RE")
    winner = "black" if re_[:1].upper() == "B" else "white" if re_[:1].upper() == "W" else None
    rest = re_[2:] if len(re_) > 2 else ""
    outcome = {"R": "Resignation", "RESIGN": "Resignation", "T": "Time", "TIME": "Time", "F": "Forfeit", "FORFEIT": "Forfeit"}.get(rest.upper(), f"{rest} points" if rest else "")
    pb, pw = g("PB", "Black"), g("PW", "White")
    me = None
    if me_name:
        me = "black" if pb.lower() == me_name.lower() else "white" if pw.lower() == me_name.lower() else None
    try:
        komi = float(g("KM", "0") or 0)
    except ValueError:
        komi = None
    tm = g("TM")
    return {"server": server, "id": gid, "name": g("GN") or None, "width": width, "height": height,
            "black": {"id": pb, "name": pb, "rank": g("BR")}, "white": {"id": pw, "name": pw, "rank": g("WR")},
            "initial": init, "initial_player": first or ("white" if init["black"] and not init["white"] else "black"),
            "handicap": int(g("HA", "0") or 0) if g("HA", "0").isdigit() else 0, "free_handicap": False,
            "komi": komi, "rules": g("RU"), "moves": moves, "phase": "finished", "removed": [], "outcome": outcome,
            "winner": winner, "clock": {"to_move": None, "black": {"main": 0}, "white": {"main": 0}, "elapsed": 0, "paused": True},
            "speed": "", "time": (f"{int(tm) // 60} min" if tm.isdigit() else ""), "me": me, "url": url, "can_mark": False,
            "date": g("DT"), "archived": True}

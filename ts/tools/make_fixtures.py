"""Write the expected outputs of the Python version for the TypeScript port's parity tests.

Run from the repo root:  python ts/tools/make_fixtures.py
The TypeScript tests (ts/packages/core/test) check that the port gives exactly these results.
"""
import json, pathlib, sys, time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "gobana"))
import server, sgf  # noqa: E402

OUT = ROOT / "ts" / "packages" / "core" / "test" / "fixtures"
OUT.mkdir(parents=True, exist_ok=True)

rank_in = [None, 0, 1, 5.5, 29.9, 30, 30.5, 35, 38.9, 45, "12", " 31 ", "abc", "", True]
tc_in = [None, {}, {"system": "byoyomi", "main_time": 600, "periods": 5, "period_time": 30},
         {"time_control": "fischer", "initial_time": 259200, "time_increment": 86400},
         {"system": "simple", "per_move": 86400 * 2}, {"system": "absolute", "total_time": 5400},
         {"system": "canadian", "main_time": 1200, "stones_per_period": 25, "period_time": 300},
         {"system": "none"}, {"system": "fischer", "initial_time": 59, "time_increment": 3601}]
dec_in = ["", "aabb", "dd..ppq", "..", None, 5, "abcdefg"]
enc_in = [[0, 0], [3, 15], [-1, -1], [18, 18]]
chal_in = [{}, {"size": 9, "time": "blitz", "ranked": True, "color": "black", "name": "x"},
           {"size": "13", "time": "correspondence", "handicap": "2"}, {"size": 7, "ranked": True, "time": "nope"},
           {"time": "live_fast", "rules": "chinese", "handicap": 3}]
util = {
    "rank": [[r, server.rank_str(r)] for r in rank_in],
    "tc": [[t, server.tc_str(t)] for t in tc_in],
    "dec": [[s, server.dec_list(s)] for s in dec_in],
    "enc": [[a, server.enc(*a)] for a in enc_in],
    "challenge": [[m, server.challenge_body(m)] for m in chal_in],
}
# Watch phases: every boundary on square and non-square boards, and the ways a watch-list game gives its size
phase_in = []
for wh in [(9, 9), (13, 13), (19, 19), (7, 7), (11, 11), (15, 15), (21, 21), (9, 13), (25, 25)]:
    c = server.phase_cutoffs(*wh)
    for n in sorted({0, c["early"] - 1, c["early"], c["late"] - 1, c["late"], c["end"] - 1, c["end"], 400}):
        phase_in.append({"size": "%dx%d" % wh, "moves": n})
phase_in += [{"width": 9, "moves": 22}, {"width": 9, "height": 13, "moves": 22}, {"moves": 39}, {"moves": 40},
             {"size": "", "moves": 150}, {"size": "13×13", "moves": 47}, {"moves": None}, {"finished": True, "moves": 3},
             {"size": "9x9", "moves": "12"}]
util["phase"] = [[g, server.phase_of(g)] for g in phase_in]
util["cutoffs"] = [[wh, server.phase_cutoffs(*wh)] for wh in [[9, 9], [13, 13], [19, 19], [7, 7], [9, 13], [2, 2]]]
(OUT / "util.json").write_text(json.dumps(util, indent=1))

SGFS = [
    "(;GM[1]FF[4]SZ[19]PB[alice]PW[bob]BR[3k]WR[2k]KM[6.5]RE[W+R]DT[2026-11-01]RU[Japanese]TM[600];B[pd];W[dp];B[pp];W[tt];B[dd])",
    "(;SZ[9:13]PB[Black]AB[aa:bb][cc]AW[ee]HA[2]KM[]RE[B+3.5];W[ff](;B[gg])(;B[hh]))",
    "(;SZ[13]C[comment with \\] bracket];AB[dd][jj];B[gg]TM[90x])",
    "(;GM[1]SZ[19];B[pd]PB[late];W[qq]RE[B+T])",
    "(\n;FF[4]GM[1]\nSZ[19]PB[Rolle]PW[aoeui1]\n;B[pd]\n;W[dd])\n",     # DGS: "(" and ";" on separate lines
    "not an sgf",
]
snaps = []
for s in SGFS:
    try:
        snaps.append([s, sgf.to_snapshot(s, "ogs", 123, "Alice", "https://x/game/123"), None])
    except Exception as e:
        snaps.append([s, None, str(e)])
(OUT / "sgf.json").write_text(json.dumps(snaps, indent=1))

# OGS normalising, from a recorded-shape gamedata
o = server.OGS(None)
o.user = {"id": 7, "username": "chris", "ranking": 25}
gd = {"game_id": 99, "game_name": "Friendly", "width": 19, "height": 19,
      "players": {"black": {"id": 7, "username": "chris", "ranking": 25.2}, "white": {"id": 8, "username": "opp", "rank": 31}},
      "initial_state": {"black": "dd", "white": ""}, "initial_player": "white", "handicap": 2, "free_handicap_placement": True,
      "komi": 0.5, "rules": "japanese", "moves": [[3, 3, 1000], [15, 15, 2000], [-1, -1, 10]], "phase": "play",
      "removed": "aa..bb", "outcome": "", "winner": 8,
      "clock": {"current_player": 7, "black_player_id": 7, "white_player_id": 8, "now": 1000000, "last_move": 994000,
                "black_time": {"thinking_time": 300, "periods": 5, "period_time": 30},
                "white_time": 120.5, "paused_since": None},
      "time_control": {"speed": "live", "system": "byoyomi", "main_time": 600, "periods": 5, "period_time": 30}}
o.games[99] = gd
seeks = {5: {"challenge_id": 5, "username": "s1", "rank": 28, "width": 19, "height": 19, "ranked": True, "handicap": 0,
             "rules": "japanese", "time_control_parameters": {"speed": "live", "system": "fischer", "initial_time": 300,
             "time_increment": 10}, "min_rank": 5, "max_rank": 35, "user_id": 7, "name": "g", "challenger_color": "automatic"}}
o.seeks = seeks
o.bots = {"1": {"id": 1, "username": "weak", "ranking": 10, "config": {"allowed_board_sizes": [9]}},
          "2": {"id": 2, "username": "strong", "ranking": 38, "config": {"allowed_speeds": ["live"]}}}
ov_e = {"id": 99, "name": "", "json": gd}
ogs = {"gamedata": gd, "user": o.user, "norm": o.norm(99), "seeks": o.seeks_msg(), "bots": o.bots_msg(),
       "summary": o.summary(99, ov_e, gd), "seeks_in": list(seeks.values()), "bots_in": o.bots}
(OUT / "ogs.json").write_text(json.dumps(ogs, indent=1))
print("fixtures written to", OUT)

# ---------- DGS ----------
import os, asyncio
os.environ["TZ"] = "America/Los_Angeles"
time.tzset()
import dgs  # noqa: E402

ALL_HTML = ('<html>All running games<table>'
            '<tr class="Row1"><td>1555001</td><td>x</td><td>x</td><td>x</td><td>Alice A.</td><td>alice</td><td>3 kyu (+5%)</td>'
            '<td>x</td><td>Bob</td><td></td><td>2 dan</td><td>x</td><td>x</td><td>x</td><td>19</td><td>2</td><td>x</td>'
            '<td>142</td><td>Yes</td><td>x</td><td>2026-11-29 21:30</td></tr>'
            '<tr class="Row2"><td>1555002</td>' + '<td>&amp;&nbsp;y</td>' * 13 + '<td>9</td><td>abc</td><td>x</td><td>7</td>'
            '<td>No</td><td>x</td><td></td></tr>'
            '<tr class="Row1"><td>nope</td></tr><tr class="Header"><td>1</td></tr>'
            '</table><a href="show_games.php?from_row=50">next</a><a href="show_games.php?from_row=250">last</a></html>')
GAME_SGF = "(;GM[1]SZ[13]PB[alice]PW[bob]HA[2]AB[dd][jj]KM[0.5];W[gg];B[];W[cc](;B[dj])(;B[ee]))"
info = {"status": "SCORE", "move_color": "W", "black_user": {"id": 11, "handle": "alice", "rating": "3k (-7%)"},
        "white_user": {"id": 12, "handle": "bob", "rating": 1234}, "my_id": 12, "handicap": 2, "komi": 0.5,
        "ruleset": "JAPANESE", "time_limit": "F: 7d + 1d", "score": "W+12.5", "move_id": 4,
        "black_gameinfo": {"remtime": "5d 3h"}, "white_gameinfo": {}}
d = dgs.DGS(None, None)
root, moves = dgs.parse_sgf(GAME_SGF)
d.games[77] = {"info": info, "root": root, "moves": moves, "score": {"black_dead": "aabb", "white_dead": "c"}}
info2 = dict(info, status="FINISHED", score="B+R", my_id=99)
d.games[78] = {"info": info2, "root": {"SZ": ["19"]}, "moves": [], "score": None}
user_info = {"id": 3, "handle": "chris", "rating": "5k (+0%)", "rating_status": "RATED", "games_running": 4,
             "stats": {"games_won": 10, "games_lost": "3", "elo19": 1501.6, "hero_games_next": 3, "games_finished": 20,
                       "flag": True, "rank": "5 kyu"}}
pick_out = dgs.pick_stats(user_info, {"extra": []})
table = {"list_header": ["id", "black_user.id", "black_user.handle", "size"], "list_result": [[1, 11, "a", 19], [2, 12, "b", 9]],
         "list_totals": "2", "list_size": 2, "list_has_next": "0"}
dgs_fx = {"parse_sgf": [GAME_SGF, [root, moves]], "rk": [[v, dgs.rk(v)] for v in ["3k (-7%)", "", None, 1200, "5d"]],
          "dgs_rank": [[v, dgs.dgs_rank(v)] for v in ["3 kyu (+5%)", "2 dan", "1pro", "", "x 3 kyu"]],
          "untable": [table, dgs.untable(json.loads(json.dumps(table)))],
          "all_games": [ALL_HTML, list(dgs.parse_all_games(ALL_HTML))],
          "games": {"77": d.games[77], "78": d.games[78]}, "norm77": d.norm(77), "norm78": d.norm(78),
          "pick_stats": [user_info, pick_out]}
# posting an offer / sending an invitation: the web form built, and how DGS's answers are read
FORM_IN = [
    [{"size": 19, "main_days": 30, "byo_type": "fischer", "byo_days": 1, "color": "nigiri", "handicap_type": "manual",
      "handicap": 0, "komi": 6.5, "rated": True, "comment": "  friendly game  "}, False],
    [{"opponent": "bob", "size": 13, "rules": "chinese", "main_days": 14, "byo_type": "japanese", "byo_days": 2,
      "byo_periods": 5, "color": "black", "handicap_type": "conventional", "message": "hi"}, True],
    [{"size": 9, "main_days": 7, "byo_type": "canadian", "byo_days": 3, "byo_periods": 20, "color": "automatic",
      "handicap_type": "manual", "handicap": 3, "komi": 0, "rated": False, "opponent": "x"}, False],
]
FORM_BAD = [[{"size": 26}, False], [{"main_days": 0}, False], [{"handicap": 1}, False], [{"komi": 6.3}, False],
            [{}, True], [{"main_days": 2, "byo_days": 3}, False], [{"opponent": "a b"}, True],
            [{"byo_type": "canadian", "byo_periods": 0}, False], [{"color": "green"}, False]]


def _bad(m, inv):
    try:
        dgs.dgs_game_form(m, inv)
    except ValueError as e:
        return str(e)
    return None


OK_ERR = ('<br>\n<table><tr><td colspan="1"><span class="ErrorMsg">There are some errors:<br>\n</span>\n<ul>'
          '<li><span class="TWarning">Unknown message receiver [nobody]</span>\n'
          '<li><span class="TWarning">Komi &amp; handicap don&#039;t fit</span>\n</ul>\n</td></tr></table>'
          '<table><tr><td><span class="WarnMsg">There are some warnings:<br></span><ul><li><span class="TWarning">ignored</span></ul>')
RESULTS = [
    [303, "https://www.dragongoserver.net/waiting_room.php?good=2&sysmsg=Game+added!", ""],
    [200, "https://www.dragongoserver.net/waiting_room.php?good=2&sysmsg=Game+added!", "<html>Waiting room</html>"],
    [200, "https://www.dragongoserver.net/status.php?sysmsg=Message+sent!", "<html>Status</html>"],
    [200, "https://www.dragongoserver.net/error.php?err=time_limit_too_small&debugmsg=x", "<html>Error</html>"],
    [200, "https://www.dragongoserver.net/error.php?err=login_if_not_logged_in&page=new_game.php", ""],
    [200, "https://www.dragongoserver.net/error.php?err=something_new", ""],
    [200, "https://www.dragongoserver.net/message.php", "<form>...</form>" + OK_ERR],
    [200, "https://www.dragongoserver.net/new_game.php", '<span class="ErrorMsg">Errors</span><p>no list</p>'],
    [200, "https://www.dragongoserver.net/new_game.php", "<html>the form again</html>"],
    [502, "https://www.dragongoserver.net/new_game.php", "Bad gateway"],
]
dgs_fx["game_form"] = [[m, inv, dgs.dgs_game_form(m, inv)] for m, inv in FORM_IN]
dgs_fx["game_form_bad"] = [[m, inv, _bad(m, inv)] for m, inv in FORM_BAD]
dgs_fx["form_result"] = [[s, u, t, dgs.dgs_form_result(s, u, t)] for s, u, t in RESULTS]
# Home cards (a game in PASS is ours to answer), finished games and a player's card, from quick-suite shaped rows
LIST_ROWS = [
    {"id": 5, "size": 19, "my_id": 11, "move_uid": 11, "status": "PASS", "move_count": 80,
     "black_user": {"id": 11, "handle": "chris"}, "white_user": {"id": 12, "handle": "bob", "rating": "4k (+3%)"}},
    {"id": 6, "size": 9, "my_id": 11, "move_uid": 12, "status": "PLAY", "move_count": 3,
     "black_user": {"id": 12, "handle": "bob", "rating": "4k"}, "white_user": {"id": 11, "handle": "chris"}},
    {"id": 7, "size": 13, "my_id": 11, "move_uid": 11, "status": "SCORE2",
     "black_user": {"id": 13, "handle": "ann", "rating": ""}, "white_user": {"id": 11, "handle": "chris"}},
]
FINISHED = [
    {"id": 90, "size": 19, "score": "B+12.5", "time_lastmove": "2026-11-30 10:00:00", "move_count": 201, "rated": 1,
     "black_user": {"id": 11, "handle": "chris", "rating": "5k"}, "white_user": {"id": 12, "handle": "bob", "rating": "4k (+3%)"}},
    {"id": 91, "size": 9, "score": "B+R", "time_lastmove": "2026-11-29 09:00:00", "move_count": 40, "rated": 0,
     "black_user": {"id": 13, "handle": "ann"}, "white_user": {"id": 11, "handle": "chris"}},
    {"id": 92, "size": 13, "score": 0, "time_lastmove": "2026-11-28 08:00:00",
     "black_user": {"id": 11, "handle": "chris"}, "white_user": {"id": 14, "handle": "dan", "rating": "1d"}},
    {"id": 93, "size": 19, "score": "VOID", "time_lastmove": "2026-11-27 07:00:00",
     "black_user": {"id": 12, "handle": "bob"}, "white_user": {"id": 11, "handle": "chris"}},
    {"id": 94, "size": 19, "score": "W+T", "black_user": {"id": 20}, "white_user": {"id": 21}},
]
USERS = [
    {"id": 11, "handle": "chris", "name": "Chris C.", "country": "us", "rating": "5k (+46%)", "rank": "4k <b>EGF</b>",
     "last_access": "2026-12-01 08:15:00", "games_won": "10", "games_lost": 3, "vacation_on": "2d 7h"},
    {"id": 12, "handle": "bob", "name": "bob", "rating": "", "rank": "", "games_won": "x"},
]
dgs_fx["overview_row"] = [[g, dgs.overview_row(g)] for g in LIST_ROWS]
dgs_fx["finished_rows"] = [FINISHED, 11, dgs.finished_rows(FINISHED, 11)]
dgs_fx["player_card"] = [[u, f, dgs.player_card(u, f)] for u, f in [(USERS[0], FINISHED), (USERS[1], None)]]
(OUT / "dgs.json").write_text(json.dumps(dgs_fx, indent=1))
print("dgs fixtures written")

# ---------- KGS: the same KGS messages in, everything the page is sent out ----------
import kgs  # noqa: E402


class FakeLog:
    def raw(self, *a, **k): pass
    def is_mine(self, *a): return False
    def on_broadcast(self, *a): pass


class FakeHub:
    def __init__(self):
        self.sent = []
        self.gamelog = FakeLog()
    async def broadcast(self, m):
        self.sent.append(json.loads(json.dumps(m)))
    def status(self):
        return {"ev": "status"}


def kgs_events():
    root = [{"type": "PROP_GROUP_ADDED", "nodeId": 0, "props": [
                {"name": "RULES", "size": 13, "komi": 0.5, "handicap": 2, "rules": "japanese", "timeSystem": "byo_yomi",
                 "mainTime": 600, "byoYomiTime": 30, "byoYomiPeriods": 5},
                {"name": "ADDSTONE", "color": "white", "loc": {"x": 9, "y": 9}}]}]
    ev = list(root)
    for i, (c, x, y) in enumerate([("black", 3, 3), ("black", 9, 3), ("white", 6, 6)], 1):
        ev += [{"type": "CHILD_ADDED", "nodeId": i - 1, "childNodeId": i},
               {"type": "PROP_ADDED", "nodeId": i, "prop": {"name": "MOVE", "color": c, "loc": {"x": x, "y": y}}}]
    ev += [{"type": "ACTIVATED", "nodeId": 3}]
    return ev


players = {"black": {"name": "chris", "rank": "5k"}, "white": {"name": "opp", "rank": "3k?"}}
KGS_IN = [
    {"type": "GLOBAL_GAMES_JOIN", "channelId": 900, "containerType": "ACTIVES", "games": [
        {"channelId": 501, "gameType": "ranked", "size": 19, "moveNum": 120, "players": {"black": {"name": "a", "rank": "2d"}, "white": {"name": "b", "rank": "1p"}}},
        {"channelId": 502, "gameType": "free", "size": 9, "players": {"black": {"name": "GnuBot", "rank": "5k", "authLevel": "robot_ranked"}, "white": {"name": "c", "rank": "10k"}}},
        {"channelId": 503, "gameType": "demonstration", "size": 19},
        {"channelId": 504, "gameType": "free", "size": 13, "event": True, "over": True, "players": {"black": {"name": "d", "rank": "?"}, "white": {"name": "e", "rank": "30k"}}},
        {"channelId": 77, "gameType": "ranked", "size": 13, "name": "my game", "players": players}]},
    {"type": "GLOBAL_GAMES_JOIN", "channelId": 901, "containerType": "CHALLENGES", "games": [
        {"channelId": 601, "name": "anyone?", "players": {"challengeCreator": {"name": "human", "rank": "4k"}},
         "initialProposal": {"gameType": "ranked", "rules": {"size": 19, "rules": "japanese", "timeSystem": "byo_yomi", "mainTime": 300, "byoYomiTime": 30, "byoYomiPeriods": 5}}},
        {"channelId": 602, "players": {"challengeCreator": {"name": "weakbot", "rank": "20k", "flags": "r"}},
         "initialProposal": {"gameType": "free", "rules": {"size": 9, "timeSystem": "absolute", "mainTime": 120}}},
        {"channelId": 603, "players": {"challengeCreator": {"name": "x", "rank": "1d"}}, "initialProposal": {"rules": {"timeSystem": "none"}}}]},
    {"type": "GAME_LIST", "channelId": 901, "games": [{"channelId": 604, "players": {"challengeCreator": {"name": "y", "rank": "2k"}},
        "initialProposal": {"gameType": "free", "rules": {"size": 13, "timeSystem": "canadian", "mainTime": 900, "byoYomiStones": 25, "byoYomiTime": 600}}}]},
    {"type": "GAME_CONTAINER_REMOVE_GAME", "channelId": 901, "gameId": 603},
    {"type": "GAME_JOIN", "channelId": 77, "sgfEvents": kgs_events(), "gameSummary": {"players": players, "gameType": "ranked"},
     "clocks": {"black": {"time": 512.5, "running": True}, "white": {"time": 600, "periodsLeft": 5}},
     "actions": [{"action": "MOVE", "user": {"name": "chris"}}]},
    {"type": "GAME_UPDATE", "channelId": 77, "sgfEvents": [{"type": "CHILD_ADDED", "nodeId": 3, "childNodeId": 4},
        {"type": "PROP_ADDED", "nodeId": 4, "prop": {"name": "MOVE", "color": "black", "loc": {"x": 2, "y": 10}}}, {"type": "ACTIVATED", "nodeId": 4}]},
    {"type": "GAME_STATE", "channelId": 77, "clocks": {"black": {"time": 500}, "white": {"time": 590, "running": True}},
     "actions": [{"action": "MOVE", "user": {"name": "opp"}}]},
    {"type": "GAME_UPDATE", "channelId": 77, "sgfEvents": [{"type": "PROP_CHANGED", "nodeId": 4, "prop": {"name": "MOVE", "color": "black", "loc": {"x": 3, "y": 10}}}]},
    {"type": "GAME_STATE", "channelId": 77, "actions": [{"action": "SCORE", "user": {"name": "chris"}}], "doneId": 3},
    {"type": "GAME_UPDATE", "channelId": 77, "sgfEvents": [{"type": "PROP_ADDED", "nodeId": 4, "prop": {"name": "DEAD", "loc": {"x": 6, "y": 6}}}]},
    {"type": "GAME_OVER", "channelId": 77, "score": "B+RESIGN"},
    {"type": "UNJOIN", "channelId": 77},
]
ARCHIVE = {"type": "ARCHIVE_JOIN", "channelId": 950, "games": [
    {"timestamp": "2026-11-20T03:04:05.123Z", "gameType": "ranked", "size": 19, "score": 6.5, "revision": 2,
     "players": {"white": {"name": "Chris", "rank": "5k"}, "black": {"name": "foe", "rank": "4k"}}},
    {"timestamp": "2026-11-21T10:00:00.000Z", "gameType": "free", "size": 9, "score": "W+TIME",
     "players": {"white": {"name": "foe2"}, "black": {"name": "chris", "rank": "5k"}}},
    {"timestamp": "2026-11-22T10:00:00.000Z", "gameType": "free", "score": 0, "players": {"white": {"name": "chris"}, "black": {"name": "z"}}},
    {"timestamp": "2026-11-23T10:00:00.000Z", "gameType": "free", "score": "b+3.5x", "players": {"white": {"name": "chris"}, "black": {"name": "z"}}},
    {"timestamp": "2026-11-24T10:00:00.000Z", "inPlay": True, "players": {"white": {"name": "chris"}, "black": {"name": "z"}}},
    {"timestamp": "2026-11-25T10:00:00.000Z", "gameType": "review", "players": {"owner": {"name": "chris"}}},
    {"timestamp": "2026-11-26T10:00:00.000Z", "players": {"white": {"name": "p"}, "black": {"name": "q"}}}]}


async def kgs_run():
    hub = FakeHub()
    k = kgs.KGS(hub, None)
    k.user = {"id": "chris", "username": "chris", "rank": "5k"}
    k.connected = True
    posted = []
    async def post(msg):
        posted.append(msg)
        if msg.get("type") == "JOIN_ARCHIVE_REQUEST":
            asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(k.on_message(ARCHIVE)))
    k.post = post
    per = []
    for m in KGS_IN:
        hub.sent.clear()
        await k.on_message(json.loads(json.dumps(m)))
        await asyncio.sleep(0)
        per.append(list(hub.sent))
    wl = [k.watchlist({}), k.watchlist({"size": "19x19", "hide_bots": False}), k.watchlist({"size": "other", "from": 0, "limit": 1})]
    hist = await k.history()
    return {"in": KGS_IN, "out": per, "watchlist": wl, "archive": ARCHIVE, "history": hist, "posted": posted,
            "rank_val": [[r, kgs.rank_val(r)] for r in ["3k", "2d?", "1p", "?", "", None, "10k?", "x"]],
            "kgs_time": [[r, kgs.kgs_time(r)] for r in [{"timeSystem": "byo_yomi", "mainTime": 90, "byoYomiTime": 30},
                         {"timeSystem": "none"}, {}, {"timeSystem": "absolute", "mainTime": 3600}]]}

(OUT / "kgs.json").write_text(json.dumps(asyncio.run(kgs_run()), indent=1))
print("kgs fixtures written")

# ---------- IGS: the same telnet lines in, everything the page is sent out ----------
import igs  # noqa: E402

GL = "7 [{id:>3}]  {w:>10} [{wr:>4}] vs.  {b:>10} [{br:>4}] ({mv:>3} {sz:>2}  {hc}  {k:>4} {byo:>2}  I) ({obs:>3})"
IGS_CMDS = {
    "games 12": [GL.format(id=12, w="opp", wr=" 3k*", b="chris", br=" 5k*", mv=2, sz=19, hc=0, k="6.5", byo=10, obs=3)],
    "games 15": [GL.format(id=15, w="bob", wr="NR", b="chris", br=" 5k*", mv=0, sz=13, hc=2, k="0.5", byo=10, obs=0)],
    "games": [GL.format(id=1, w="a", wr=" 2d*", b="b", br=" 1d*", mv=50, sz=19, hc=0, k="6.5", byo=10, obs=12),
              GL.format(id=2, w="c", wr=" 1p", b="d", br=" 9d", mv=10, sz=19, hc=0, k="6.5", byo=10, obs=40),
              GL.format(id=3, w="e", wr="NR", b="f", br="10k", mv=3, sz=9, hc=0, k="5.5", byo=5, obs=0),
              "7 nonsense", "9 something else"],
    "who": ["27  Info       Obs  Win        Idle  Rank |  Info       Obs  Win        Idle  Rank",
            "27   Q!   --   --  alice     1m   3k*  |   X    --   --  closed    2s   1d",
            "27        --   12  busy      0s   2k   |  !     --   --  bob       5s   NR",
            "27        --   --  guest123  1s   NR   |       --   --  chris     1s   5k*",
            "27        --   --  zed       9m   1d*  |"],
    "stats chris": ["9 Player:      chris", "9 Rating:      5k*  1234", "9 Rated Games:     42", "9 Wins:        20",
                    "9 Losses:      22", "9 Country:     USA", "9 Address:  hidden", "9 Bad:nospace"],
}
IGS_LINES = [
    "15 Game 12 I: opp (3 595 -1) vs chris (1 600 -1)",
    "15   0(B): Q16",
    "15   1(W): D4",
    "15 Game 12 I: opp (3 590 -1) vs chris (2 580 -1)",
    "15   2(B): R4",
    "9 You can check your score with the score command, type 'done' when finished.",
    "49 Game 12 chris is removing @ D4",
    "9 {Game 12: opp vs chris : W+ 6.5}",
    "9 Match[19x19] in 10 minutes requested with bob as White.",
    "9 Use <match bob B 19 10 10> or <decline bob> to respond.",
    "9 Creating match [15] with bob.",
    "15 Game 15 I: bob (0 600 -1) vs chris (0 600 -1)",
    "15   0(B): Handicap 2",
    "15   1(W): K10",
    "9 bob has resigned the game.",
    "5 That is not a valid command.",
]


def no_elapsed(x):
    if isinstance(x, dict):
        return {k: no_elapsed(v) for k, v in x.items() if k != "elapsed"}
    if isinstance(x, list):
        return [no_elapsed(v) for v in x]
    return x


async def igs_run():
    hub = FakeHub()
    hub.gamelog.mine = set()
    g = igs.IGS(hub, None)
    g.user, g.guest, g.connected = {"id": "chris", "username": "chris"}, False, True
    sent_cmds = []
    async def cmd(text, timeout=12, gid=None):
        sent_cmds.append(text)
        return list(IGS_CMDS.get(text, []))
    g.cmd = cmd
    per = []
    for line in IGS_LINES:
        hub.sent.clear()
        await g.on_line(line)
        for _ in range(5):
            await asyncio.sleep(0)
        per.append(no_elapsed(list(hub.sent)))
    wl = [await g.watchlist({}), await g.watchlist({"size": "9x9"}), await g.watchlist({"size": "other"})]
    await g.load_players()
    return {"lines": IGS_LINES, "cmds": IGS_CMDS, "out": per, "sent_cmds": sent_cmds, "watchlist": wl,
            "players": g.players, "seeks": no_elapsed(g.seeks_msg()), "profile": await g.profile(),
            "coord": [[c, s, igs.coord_to_xy(c, s)] for c, s in [("D4", 19), ("q16", 19), ("I5", 19), ("T19", 19), ("A1", 9), ("Z9", 9), ("pass", 19)]],
            "rank_val": [[r, igs.rank_val(r)] for r in ["3k*", "NR", "1d*", "9p", " 12k+ ", "", None, "2d?"]],
            "handicap": [[s, n, igs.handicap_points(s, n)] for s in (9, 13, 19) for n in range(0, 10)],
            "line": [[t, igs.igs_line(t)] for t in ["say hiĊresign", "tell bob ačb", "say caf\xe9", "say 你好",
                                                  "say a\rb\nc\td\x7fe\x00f", "match bob B 19 10 10"]],
            "retry": [[a, live, igs.retry_delay(a, live)] for a in range(8) for live in (False, True)],
            "desc": [[c, igs.match_desc(c)] for c in ["match bob B 19 10 10", "nmatch bob N 2 19 600 300 25 0 0 0",
                                                      "nmatch bob W 0 9 150 30 0 0 0 0", "nmatch bob B 1 13"]]}

(OUT / "igs.json").write_text(json.dumps(asyncio.run(igs_run()), indent=1))
print("igs fixtures written")

# ---------- PlayGo's Cognito sign-in: pycognito's own answers for fixed inputs ----------
try:
    from pycognito.aws_srp import AWSSRP, hex_to_long
    import base64 as _b64
    cases = []
    for i, (user, pw) in enumerate([("chris@example.com", "s3cret pass"), ("someone", "pässwörd-ü"), ("x", "y")]):
        srp = AWSSRP(username=user, password=pw, pool_id="us-east-1_OOZAsx4CY", client_id="3hvi0sjoj4ub0447rgnmcgq24l",
                     pool_region="us-east-1")
        srp.small_a_value = hex_to_long(f"{(i + 7) * 0x1F2E3D4C5B6A79881726354453627180:x}" * 7)
        srp.large_a_value = srp.calculate_a()
        params = {"USER_ID_FOR_SRP": f"uuid-{i}-abc", "SALT": f"{0xA1B2C3D4E5F60718293A4B5C6D7E8F90 * (i + 3):x}",
                  "SRP_B": f"{pow(5, 1000 + i, srp.big_n):x}", "SECRET_BLOCK": _b64.b64encode(bytes(range(i, i + 96))).decode(),
                  "USERNAME": f"internal-{i}"}
        srp.get_cognito_formatted_timestamp = lambda d, i=i: f"Mon Nov {i + 1} 08:0{i}:05 UTC 2026"
        resp = srp.process_challenge(params, {"USERNAME": user})
        cases.append({"user": user, "password": pw, "a": f"{srp.small_a_value:x}", "A": f"{srp.large_a_value:x}",
                      "params": params, "timestamp": f"Mon Nov {i + 1} 08:0{i}:05 UTC 2026", "response": resp})
    (OUT / "cognito.json").write_text(json.dumps(cases, indent=1))
    print("cognito fixtures written")
except ImportError:
    print("pycognito not installed: cognito fixtures left as they are")

# ---------- PlayGo: the same PlayGo messages in, everything the page is sent out ----------
import playgo  # noqa: E402

PG_IN = [
    {"type": "joined", "gameId": "g1", "size": 9, "color": 1, "komi": 5.5, "handicap": 0, "initialTime": 300, "increment": 20,
     "players": {"black": {"username": "chris", "elo": 1900}, "white": {"isBot": True}}, "botRank": "5k",
     "initialStones": [{"color": 2, "x": 4, "y": 4}, {"color": "black", "x": 2, "y": 2}, "junk"],
     "moves": [{"x": 2, "y": 6, "color": 1}, {"x": -1, "y": -1, "color": 2}], "blackTime": 280, "whiteTime": 300, "turn": 0},
    {"type": "move", "gameId": "g1", "x": 6, "y": 2, "color": 1, "moveNumber": 3, "blackTime": 270, "whiteTime": 300},
    {"type": "move", "gameId": "g1", "x": 6, "y": 2, "color": 1, "moveNumber": 3},
    {"type": "move", "gameId": "g1", "x": -2, "y": -2, "color": 2},
    {"type": "turn", "gameId": "g1", "turn": 1},
    {"type": "gamePaused", "gameId": "g1"},
    {"type": "gameResumed", "gameId": "g1"},
    {"type": "gameEnd", "gameId": "g1", "winnerColor": 2, "winReason": "", "score": -12.5, "autoscored_removed": [{"x": 1, "y": 1}, [3, 3]]},
    {"type": "joined", "gameId": "g2", "size": 19, "players": {"black": {"username": "a", "rank": "3d"}, "white": {"username": "b"}}, "initialTime": 45},
    {"type": "error", "gameId": "g2", "message": "Not your turn"},
    {"type": "error", "error": "oops"},
    {"type": "move", "gameId": "nope", "x": 1, "y": 1},
    {"type": "emote", "gameId": "g2", "color": "white", "emoteId": "cheer_medusa", "ts": 1},
    {"type": "emote", "gameId": "g2", "color": "red", "emoteId": "wave_sheep"},
    {"type": "emote", "gameId": "g2", "color": "black", "emoteId": "sad_robot"},
    {"type": "emoteMuteState", "gameId": "g2", "off": ["black"]},
]
SPECTATE = {1: {"games": [{"gameId": "s1", "size": 19, "playerBlackName": "x", "playerBlackElo": 2500, "playerWhiteName": "y",
                           "initialTime": 300, "increment": 5, "moves": [1, 2, 3]},
                          {"gameId": "s2", "size": 9, "playerBlackName": "p", "playerWhiteName": "q", "playerWhiteElo": 3300, "initialTime": 30, "increment": 3}],
                "totalPages": 2},
            2: {"games": [{"gameId": "s3", "size": 7}], "totalPages": 2}}
PROFILE = {"username": "chris", "elo19": 1950, "elo9": 2210, "eloProvisional": [9],
           "record": {"19": {"wins": 3, "losses": 4}, "9": {"wins": 10, "losses": 2}}}


async def playgo_run():
    hub = FakeHub()
    p = playgo.PlayGo(hub, None)
    p.connected = True
    sent = []
    class WS:
        async def send_str(self, s): sent.append(json.loads(s))
    p.ws = WS()
    async def rest(method, path, body=None, auth=True):
        if path.startswith("/spectate?page="):
            return SPECTATE[int(path.split("=")[1])]
        if path.startswith("/users/"):
            return PROFILE
        raise RuntimeError("PlayGo: not in this test")
    p.rest = rest
    per = []
    for m in PG_IN:
        hub.sent.clear()
        await p.on_message(json.loads(json.dumps(m)))
        await asyncio.sleep(0)
        per.append(no_elapsed(list(hub.sent)))
    p.user = {"id": "u1", "username": "chris"}
    return {"in": PG_IN, "out": per, "sent": sent, "spectate": {str(k): v for k, v in SPECTATE.items()}, "profile_in": PROFILE,
            "watchlist": [await p.act("watchlist", {}), await p.act("watchlist", {"size": "9x9"}), await p.act("watchlist", {"size": "other"}),
                          await p.act("watchlist", {"from": 5})],
            "profile": await p.profile(), "bots": p.bots_msg(),
            "ranks": [[e, playgo.playgo_rank(e)] for e in [0, 100, 150, 1050, 1950, 2950, 3099, 3100, 3150, 3250, 3850, 5000, 2250.5, 2350.5]]}

(OUT / "playgo.json").write_text(json.dumps(asyncio.run(playgo_run()), indent=1))
print("playgo fixtures written")

# ---------- Fox: bytes on the wire, and the same Fox messages in -> the same page messages out ----------
import fox  # noqa: E402
from fox import f_int as FI, f_bytes as FB  # noqa: E402


def fox_user(uid, color, name, grade, main=None):
    b = FI(1, uid) + FB(3, name) + FI(4, grade) + FI(6, color)
    return b + (FI(7, main) + FI(8, 3) + FI(9, 30) if main else b"")


def fox_op(t, data, seq=0):
    return FI(2, t) + FB(3, data) + FI(4, seq)


START = (FB(1, FI(1, 19) + FI(3, 2) + FI(4, 650) + FI(6, 600) + FI(7, 30) + FI(8, 3))
         + FB(9, fox_user(11, 1, "黑棋", 20, 600)) + FB(9, fox_user(22, 2, "white guy", 5))
         + FB(18, FI(1, 3) + FI(2, 3) + FI(3, 15) + FI(4, 1)) + FB(18, FI(1, 3) + FI(2, 15) + FI(3, 3) + FI(4, 1)))
CLOCK_B = FI(2, 590) + FI(3, 3) + FI(4, 0) + FI(5, 11)
CLOCK_W = FI(2, 0) + FI(3, 0) + FI(4, 30) + FI(5, 22) + FI(6, 24)
WATCH_OPS = [(107, START), (203, FI(1, 15) + FI(2, 15) + FI(3, 2) + FB(4, CLOCK_W) + FI(6, 22)),
             (203, FI(1, 3) + FI(2, 3) + FI(3, 1) + FB(4, CLOCK_B)), (206, FB(1, CLOCK_W)), (108, CLOCK_B),
             (213, FI(2, 3)), (203, FI(1, 9) + FI(2, 9) + FI(3, 2)), (403, FI(2, 2) + FI(3, 650) + FI(4, 0))]
END_RESIGN = FI(2, 1) + FI(3, (1 << 64) - 1) + FI(4, 1)

ROOM = lambda key, size, users, state, watchers, title, mv, bs: (
    FB(2, FB(1, key) + FB(3, FI(1, size)) + FI(4, state) + FB(8, FB(2, title)) + FI(10, watchers) + FI(16, mv) + b"".join(FB(2, u) for u in users))
    + (FB(3, FI(1, bs[0]) + FI(2, bs[1])) if bs else b""))
K1, K2, K3 = (FI(1, 7) + FI(2, 1) + FI(3, 100) + FI(4, 5)), (FI(1, 7) + FI(2, 1) + FI(3, 101) + FI(4, 0)), (FI(1, 8) + FI(2, 2) + FI(3, 9) + FI(4, 9))
U = lambda uid, nm, gr, col: FI(1, uid) + FB(2, nm) + FI(3, gr) + FI(8, col)
HOME_P1 = FI(1, 0) + FB(2, FI(3, 2) + FB(5, ROOM(K1, 19, [U(1, "柯洁", 117, 1), U(2, "shin", 35, 2)], 3, 1234, "LG杯决赛", 150, (40001, 2)))
                         + FB(5, ROOM(K2, 13, [U(3, "a", 10, 1)], 1, 0, "", 0, None)))
GAME_P1 = FI(1, 0) + FB(2, FI(3, 2) + FB(5, ROOM(K2, 13, [U(3, "a", 10, 1)], 1, 0, "", 0, None))
                         + FB(5, ROOM(K3, 9, [], 4, 2, "x" * 70, 0, (40002, 7))))


async def fox_run():
    hub = FakeHub()
    hub.gamelog.write_actions = lambda **k: None
    f = fox.Fox(hub, None)
    f.dev = fox.md5("connorgo-testhost")
    f.uid = 4242
    pk = [f.fgw_packet(1, fox.SVR_FGW, FB(1, b"\x01\x02tok") + FI(2, 1)).hex(), f.fgw_packet(122, fox.SVR_BCAST_MGR, FB(1, fox.id_key("7-1-100-5"))).hex(),
          f.fgw_packet(203, 30500, FI(1, 3), server_id=12).hex()]
    sent = []
    async def send(msg_id, server_type, payload=b"", server_id=None):
        sent.append([msg_id, server_type, payload.hex() if msg_id != 200 else "time", server_id])
    f.send = send
    async def request(msg_id, server_type, payload=b"", server_id=None, timeout=12):
        sent.append([msg_id, server_type, payload.hex(), server_id])
        if msg_id == 110:
            return HOME_P1
        if msg_id == 111:
            return GAME_P1
        raise RuntimeError("not in this test")
    f.request = request
    wl = [await f.watchlist({}), await f.watchlist({"size": "9x9"}), await f.watchlist({"size": "other"})]
    # watching: a game state built from the broadcast ops
    gid = "7-1-100-5"
    f.games[gid] = f.new_state(gid)
    per_op = []
    for t, data in WATCH_OPS:
        hub.sent.clear()
        await f.apply_op(gid, {2: t, 3: data}, live=True)
        per_op.append(no_elapsed(list(hub.sent)))
    gid2 = "7-1-101-0"
    f.games[gid2] = f.new_state(gid2)
    await f.apply_op(gid2, {2: 107, 3: START})
    await f.apply_op(gid2, {2: 402, 3: END_RESIGN})
    # pushes through on_message: a broadcast op, automatch, a room for my game, its moves, kicked out
    msgs = [(103, 40001, FB(1, FB(1, K1) + FI(2, 203) + FB(3, FI(1, 4) + FI(2, 4) + FI(3, 1)))),
            (100135, fox.SVR_GAME_MGR, FI(1, 77) + FI(8, 3)),
            (100140, fox.SVR_GAME_MGR, FI(1, 0) + FI(2, 30500) + FI(3, 12) + FI(4, 66) + FI(7, 1)
             + FB(5, fox_user(4242, 1, "me", 10)) + FB(5, fox_user(99, 2, "them", 11))),
            (203, 30500, FI(1, 3) + FI(2, 3) + FI(3, 1) + FB(5, FI(1, 17))),
            (201, 30500, FI(1, 9)),
            (206, 30500, FB(2, FI(1, 18))),
            (403, 30500, FI(2, 1) + FI(3, 350)),
            (100132, fox.SVR_GAME_MGR, b""),
            (100, fox.SVR_FGW, b"")]
    f.writer = None
    per_msg = []
    for mid, svr, pay in msgs:
        hub.sent.clear()
        await f.on_message(mid, svr, pay)
        per_msg.append(no_elapsed(list(hub.sent)))
    return {"md5": [[s, fox.md5(s)] for s in ["", "foxwq", "connorgo-testhost", "pässwörd"]],
            "adler": [[h, fox.zlib.adler32(bytes.fromhex(h))] for h in ["", "00", "ff" * 100, "0102030405"]],
            "varint": [[n, fox.varint(n).hex()] for n in [0, 1, 127, 128, 300, 2**32, 2**53 - 1, -1, -300]],
            "frame": [[t, raw.hex(), fox.frame(t, raw).hex()] for t, raw in [(26200, b""), (1, bytes(range(40)))]],
            "big_frame_len": len(fox.frame(5, b"\x07" * 40000)), "big_frame_head": fox.frame(5, b"\x07" * 40000)[:12].hex(),
            "big_frame_tail": fox.frame(5, b"\x07" * 40000)[-4:].hex(),
            "packets": pk, "dev": f.dev,
            "rank": [[g, fox.rank(g)] for g in [None, 0, 17, 18, 35, 36, 100, 117, 118, -1]],
            "key": [fox.key_id(K1), fox.id_key("7-1-100-5").hex()],
            "watchlist": wl, "ops": [[t, d.hex()] for t, d in WATCH_OPS], "per_op": per_op, "norm": no_elapsed(f.norm(gid)),
            "norm2": no_elapsed(f.norm(gid2)), "msgs": [[a, b, c.hex()] for a, b, c in msgs], "per_msg": per_msg,
            "sent": sent, "after": {"kicked": f.kicked, "error": f.error, "mine": {k: list(v) for k, v in f.mine.items()},
                                    "syn": f.syn, "overview": f.overview, "seeking": f.seeking},
            "bots": f.bots_msg(), "start": START.hex(), "end_resign": END_RESIGN.hex(),
            "home_p1": HOME_P1.hex(), "game_p1": GAME_P1.hex()}

(OUT / "fox.json").write_text(json.dumps(asyncio.run(fox_run()), indent=1, ensure_ascii=False))
print("fox fixtures written")

# ---------- Tygem watching: packets in -> page messages out ----------
import struct  # noqa: E402
import tygem  # noqa: E402


def ty_pkt(cmd, body):
    return struct.pack(">HBB", 4 + len(body), 19, cmd) + body


def ty_name(s, enc):
    return s.encode(enc)


def ty_game(room, w_id, w_sc, w_rank, w_nick, b_id, b_sc, b_rank, b_nick, board, watchers, comment, hidden_mode=0):
    head = struct.pack(">HBBBBHHBB", room, hidden_mode, 0, 1, 0, watchers, 0, 3, 0)
    def side(pid, sc, rk, nick):
        raw = pid[:15].ljust(15, b"\0") + bytes([rk]) + nick[:10].ljust(10, b"\0") + b"\0\0"
        return raw
    # the text code (sCode) sits 27 bytes after each id
    w = side(w_id, w_sc, w_rank, w_nick)
    b = side(b_id, b_sc, b_rank, b_nick)
    body = head + w + b + bytes(5) + bytes([1, board, len(comment)]) + comment
    # patch the sCodes: white's at offset 12+27, black's at 12+28+27
    body = bytearray(body)
    body[12 + 27] = w_sc
    body[12 + 28 + 27] = b_sc
    return bytes(body)


GAMES = [ty_game(101, "kim".encode(), 0, 30, "김철수".encode("euc-kr"), "李".encode("gbk"), 2, 28, "李世石".encode("gbk"), 19, 523, b"12345678901 LG Cup final "),
         ty_game(102, b"amateur", 0, 10, b"am", b"bob", 0, 12, b"bob", 9, 0, b""),
         ty_game(103, b"hid", 0, 5, b"h", b"x", 0, 5, b"x", 19, 0, b"", hidden_mode=1)]
GAMES_RSP = ty_pkt(18, struct.pack(">HH", 3, 3) + b"".join(GAMES))
MATCH_BODY = (struct.pack(">HBB", 101, 0, 1) + b"recv".ljust(15, b"\0") + bytes([30]) + b"send".ljust(15, b"\0") + bytes([28])
              + struct.pack(">HBBBBB", 1800, 40, 3, 0, 0, 1) + bytes(5 + 8 + 3) + bytes([0]) + "김철수".encode("euc-kr").ljust(12, b"\0")
              + "李世石".encode("gbk").ljust(12, b"\0"))
USERINFO = (b"\0\0\0\0" + b"chris".ljust(15, b"\0") + bytes([12]) + b"Chris".ljust(12, b"\0")
            + struct.pack(">4I", 100, 60, 38, 2) + struct.pack(">4I", 1, 1, 0, 0) * 3 + struct.pack(">4I", 10, 7, 3, 0)
            + struct.pack(">I", 777) + bytes(24) + struct.pack(">i", -5) + bytes(16 + 2 + 2 + 4 + 1 + 1)
            + struct.pack("<HIII", 1500, 4, 2, 0) + bytes(8))


async def tygem_run():
    hub = FakeHub()
    t = tygem.Tygem(hub, lambda n: None)
    sent = []
    class WS:
        async def send_bytes(self, b): sent.append(b.hex())
        async def close(self): sent.append("close")
    t.ws = WS()
    total, games = tygem.parse_games(GAMES_RSP)
    t.list = games
    t.connected = True
    room = 101
    t.games[room] = {"info": games[0], "size": 19, "moves": {}, "loaded": True, "phase": "play"}
    t.watching.add(room)
    pkts = [ty_pkt(152, bytes([1, 0, 0, 0]) + struct.pack("<I", 0xA1B2C3D4)),
            ty_pkt(77, struct.pack(">I", 123456789)),
            ty_pkt(104, struct.pack(">H", room) + bytes(10) + b"STO 0 1 1 3 3\nSTO 0 2 2 15 15\r\nSTO 0 2 2 15 15\nSKI 0 3\n\0junk"),
            ty_pkt(124, struct.pack(">HHIHH", room, (1 << 15) | (9 << 5) | 9, 7, 1, 4)),
            ty_pkt(104, struct.pack(">H", room) + bytes(10) + b"WIT 0 5 2\0"),
            ty_pkt(124, struct.pack(">HHIHH", room, (16 << 5) | 3, 7, 1, 5)),
            ty_pkt(113, MATCH_BODY),
            ty_pkt(125, struct.pack(">H", room) + b"\x01\x02"),
            ty_pkt(112, struct.pack(">H", room) + bytes(40)),
            ty_pkt(114, struct.pack(">HBB", room, 0, 0) + bytes(15) + struct.pack(">BBBHHBBII", 0, 1, 0, 65, 0, 0, 0, 10, 20)),
            ty_pkt(114, struct.pack(">HBB", room, 0, 0) + bytes(15) + struct.pack(">BBBHHBBII", 0, 3, 0, 0, 0, 0, 0, 10, 20))]
    per = []
    for pk in pkts:
        hub.sent.clear()
        await t.on_data(pk[:3])
        await t.on_data(pk[3:])
        per.append(list(hub.sent))
    async def fresh():
        return [(t, g) for g in t.list]
    t.fresh_list = fresh
    wl = [await t.watchlist({}), await t.watchlist({"size": "9x9"}), await t.watchlist({"size": "other"})]
    return {"crc": [[h, k, tygem.add_crc(bytes.fromhex(h), k).hex()] for h, k in [("0005130100", 0), ("000a13a5" + "41" * 6, 0x12345678), ("00041311", 0xFFFFFFFF)]],
            "pong": [[v, tygem.pong_value(v)] for v in [0, 1, 123456789, 0xFFFFFFFF, 0x80000000]],
            "login": [tygem.login_body("+", "").hex(), tygem.login_body("a-very-long-user-name", "pw-longer-than-13").hex()],
            "games_rsp": GAMES_RSP.hex(), "games": [total, games], "match": tygem.parse_match(ty_pkt(113, MATCH_BODY)),
            "userinfo_in": USERINFO.hex(), "userinfo": tygem.parse_userinfo(USERINFO),
            "texts": [[b.hex(), tygem.text(b)] for b in ["김철수".encode("euc-kr"), "李世石".encode("gbk"), "柯潔".encode("big5"), b"plain\0rest", b"", "日本".encode("shift_jis")]],
            "text_sc": [[b.hex(), sc, tygem.text_sc(b, sc)] for b, sc in [("柯潔".encode("big5"), 4), ("日本".encode("shift_jis"), 1), (b"abc", 2)]],
            "ranks": [[g, tygem.rank(g)] for g in [None, 0, 17, 18, 26, 27, 35]],
            "pkts": [p.hex() for p in pkts], "per": per, "sent": sent, "key": t.key, "connected": t.connected,
            "norm": t.norm(room), "watchlist": wl}

(OUT / "tygem.json").write_text(json.dumps(asyncio.run(tygem_run()), indent=1, ensure_ascii=False))
print("tygem fixtures written")

# ---------- Tygem AI games: the board (captures, ko, suicide, scoring), clock and result report ----------
import tygem_ai  # noqa: E402


def board_game(n, count, seed):
    b = tygem_ai.Board(n)
    x = seed
    log = []
    c = 1
    for _ in range(count):
        x = (x * 1103515245 + 12345) % (1 << 31)
        px, py = x % n, (x // n) % n
        err = b.play(px, py, c)
        log.append([px, py, c, err, dict((str(k), v) for k, v in b.caps.items()), list(b.ko) if b.ko else None])
        if not err:
            c = 3 - c
    dead = sorted({(px, py) for py in range(n) for px in range(n) if b.b[py][px] and (px + py) % 7 == 0})
    return {"n": n, "count": count, "seed": seed, "log": log, "final": b.b, "dead": [list(d) for d in dead],
            "score": b.score(set(dead), 6.5), "score0": b.score(set(), 0.5)}


class FakeOwner:
    name = "tygem"
a = tygem_ai.AIGame(FakeOwner(), "ai1", 19, 10, "white", "10m")
a.moves = [[3, 3]] * 37
rem = []
for start_main, periods, used in [(600, 3, 10), (600, 3, 600), (600, 3, 640), (0, 3, 95), (0, 3, 100), (0, 1, 31), (5, 3, 4.5)]:
    a.main_left, a.periods_left, a.turn_start = start_main, periods, 1000.0
    rem.append([start_main, periods, used, list(a.remaining(1000.0 + used))])
ai_fx = {"boards": [board_game(9, 400, 7), board_game(13, 600, 99), board_game(19, 900, 12345)],
         "vertex": [[x, y, n, tygem_ai.gtp_vertex(x, y, n)] for x, y, n in [(0, 0, 19), (18, 18, 19), (-1, -1, 9), (8, 0, 9)]],
         "parse": [[s, n, list(v) if isinstance(v, tuple) else v] for s, n in [(" Q16", 19), ("pass", 9), ("RESIGN", 19), ("j9", 9), ("a1", 19)]
                   for v in [tygem_ai.parse_vertex(s, n)]],
         "remaining": rem,
         "reports": [[w, how, m, (a.me, a.level, len(a.moves)), None] for w, how, m in [("white", "resignation", 0), ("black", "time", 0),
                                                                                       (None, "draw", 0), ("white", "12.5 points", 12.5)]],
         "time_text": [[k, tygem_ai.AIGame(FakeOwner(), "x", 9, 1, "black", k).time_text()] for k in ["5m", "10m", "byo", "nope"]],
         "grades": [[g, tygem_ai.grade_rank(g)] for g in [0, 9, 17, 18, 20]]}
# the GAME_DONE_IND bytes, from the real report() with a fake socket
async def reports():
    out = []
    for r in ai_fx["reports"]:
        b = tygem_ai.AIGame(FakeOwner(), "ai1", 19, 10, "white", "10m")
        b.moves = [[3, 3]] * 37
        got = []
        async def send(cmd, body=b"", got=got):
            got.append(body.hex())
        b.send = send
        b.rsp = asyncio.Queue()
        await b.rsp.put("= ok")
        await b.report(r[0], r[1], r[2])
        r[4] = got[0]
        out.append(r)
    return out
ai_fx["reports"] = asyncio.run(reports())
(OUT / "tygem_ai.json").write_text(json.dumps(ai_fx))
print("tygem ai fixtures written")

# ---------- Tygem: playing people. Two sessions (host Alice, guest Bob) wired through a fake room server ----------
import tygem_play  # noqa: E402


class FrozenTime:
    t = 5000.0

    def time(self):
        return self.t

    def __getattr__(self, k):
        return getattr(time, k)


CLOCK = FrozenTime()
tygem_play.time = CLOCK


class PlayHub:
    def __init__(self, log):
        self.log = log
        self.gamelog = self

    def write_actions(self, **k):
        pass

    async def broadcast(self, m):
        if m.get("ev") == "notice":
            self.log.append(["notice", m["text"]])


class PlayOwnerPy:
    name = "tygem"

    def __init__(self, log):
        self.hub = PlayHub(log)

    async def read_cred(self):
        return ("x", "y")

    def seeks_msg(self):
        return {"ev": "seeks"}

    async def refresh_overview(self):
        pass

    def norm_human(self, g):
        return {}

    async def notice(self, text):
        self.hub.log.append(["notice", text])


def play_person(nick, geuk):
    return tygem_play.Person(nick.encode() + b"\x00" * (15 - len(nick)), geuk, nick, 0)


async def play_run():
    log = []
    sides = {}
    queue = []
    held = set()

    def make(name, geuk):
        s = tygem_play.PlaySession(PlayOwnerPy(log))
        s.me = play_person(name, geuk)
        s.ws = type("W", (), {"closed": False})()
        s.time_every_second = False     # (real-time TIME packets would land anywhere in the recorded log)

        async def send(cmd, body=b"", s=s, name=name):
            log.append([name, cmd, body.hex()])
            queue.append((name, cmd, bytes(body)))
        s.send = send
        sides[name] = s
        return s

    A = make("alice", 20)
    B = make("bob", 18)
    for s, nick, geuk in [(A, "bob", 18), (B, "alice", 20)]:
        s.users[nick] = {"nick": nick, "name": nick, "geuk": geuk, "rank": tygem.rank(geuk), "win": 3, "lose": 4, "pos": 0,
                         "platform": 0, "person": play_person(nick, geuk)}

    def pkt(cmd, body):
        return struct.pack(">HBB", 4 + len(body), 19, cmd) + body

    server_dead = [(6, 6)]                              # the dead stones Tygem's server finds when asked to count

    def count_rsp(board, dead, req):
        """a PK_COUNTING_RSP body as Tygem's server sends it, for these dead stones (a dead stone counts once)"""
        s = board.score(dead, 0, False)
        out = bytearray(28 + 361)
        out[0:2] = req[0:2]
        out[4], out[5] = 2, board.n
        struct.pack_into(">hhhh", out, 12, s["white_terr"], s["black_terr"], s["black_pris"], s["white_pris"])
        out[24:28] = req[8:12]
        for x, y in dead:
            out[28 + 19 * x + y] = 3 if board.b[y][x] == 1 else 4
        return bytes(out)

    async def route(frm, cmd, body):
        other = "bob" if frm == "alice" else "alice"
        if (frm, cmd) in held:
            return
        if cmd == 246:                                  # COUNTING_REQ -> COUNTING_RSP (to the asker)
            g = sides[frm].games[struct.unpack_from(">H", body)[0]]
            await sides[frm].on_packet(247, pkt(247, count_rsp(g.board, server_dead, body)))
        elif cmd == 54:                                  # CREATE_REQ -> CREATE_RSP room 77
            await sides[frm].on_packet(55, pkt(55, struct.pack(">HBBI", 77, 1, 0, 0xA1)))
        elif cmd == 56:                                 # JOIN_REQ -> JOIN_RSP (to the joiner) + GAME_WHO event (to the host)
            await sides[frm].on_packet(57, pkt(57, struct.pack(">HBB", 77, 1, 0) + bytes(29) + struct.pack(">I", 0xB2)))
            await sides[other].on_packet(103, pkt(103, struct.pack(">HBB", 77, 0, 0) + bytes(4) + b"\x00" + sides[frm].me.raw))
        elif cmd in (101, 61, 105):                     # GAME_WHO_REQ, UNJOIN, PASS notice: nothing comes back
            pass
        elif cmd == 113:                                # MATCH_IND goes to both
            await sides["alice"].on_packet(113, pkt(113, body))
            await sides["bob"].on_packet(113, pkt(113, body))
        else:
            await sides[other].on_packet(cmd, pkt(cmd, body))

    async def settle(secs=0.3):
        end = asyncio.get_running_loop().time() + secs
        while True:
            while queue:
                await route(*queue.pop(0))
            if asyncio.get_running_loop().time() > end:
                return
            await asyncio.sleep(0.02)

    def step(what):
        log.append(["step", what])

    step("challenge")
    await A.challenge("bob", {"size": 9, "time": "blitz", "color": "black", "ranked": True})
    await settle()
    step("seeks bob")
    log.append(["seeks", [{k: v for k, v in x.items()} for x in B.seeks()]])
    await B.answer("alice", True)
    await settle(1.5)
    log.append(["offers", sorted(B.offers)])
    step("accept settings")
    await B.answer_offer("alice", True)
    await settle()
    ga, gb = A.games[77], B.games[77]
    log.append(["games", ga.me, gb.me, ga.n, gb.n, ga.host, gb.host, ga.m["time"], ga.m["sec"], ga.m["seccnt"], ga.komi])
    for (who, x, y), dt in zip([("alice", 2, 2), ("bob", 6, 6), ("alice", 2, 6), ("bob", 6, 2), ("alice", 4, 4)], [3, 7, 12, 1, 4]):
        CLOCK.t += dt
        await (ga if who == "alice" else gb).play(x, y)
        await settle(0.1)
    for g in (ga, gb):
        log.append(["state", g.me, [list(m) for m in g.moves], g.board.b, list(g.clocks["black"].left()), list(g.clocks["white"].left())])
    try:
        await ga.play(5, 5)
    except Exception as e:
        log.append(["err", str(e)])
    step("passes")
    CLOCK.t += 2
    await gb.play(-1, -1)
    await settle(0.1)
    CLOCK.t += 2
    await ga.play(-1, -1)
    await settle(0.2)
    log.append(["phase", ga.phase, gb.phase])
    step("count")
    # Tygem's count came with the dead stone already marked on both sides
    log.append(["marked", ga.removed_sorted(), gb.removed_sorted(), ga.score, gb.score])
    await ga.accept_score()
    await settle(0.1)
    held.add(("bob", 123)); held.add(("bob", 131))   # Bob's agreement doesn't reach Alice: only Bob reports
    await gb.accept_score()
    await settle(2.0)
    held.clear()
    await settle(0.2)
    for g in (ga, gb):
        log.append(["end", g.me, g.phase, g.winner, g.outcome, g.score, sorted(list(p) for p in g.removed)])
    for g in (ga, gb):
        g.watch.cancel()
    return log


def play_units():
    out = {"enc": [], "dec": [], "clock": [], "person": play_person("alice", 20).block().hex()}
    for s, p, byo, blk in [(0, 0, False, False), (3725, 3, True, True), (59, 1, False, True), (40000, 255, True, False)]:
        out["enc"].append([s, p, byo, blk, tygem_play.enc_time(s, p, byo, blk)])
    for w in [0, 0x41020305, 0x7F3B3BFF, 0x20000A01]:
        out["dec"].append([w, list(tygem_play.dec_time(w))])
    for main, per, cnt, fis, used in [(600, 30, 3, 0, 10), (600, 30, 3, 0, 650), (600, 30, 3, 0, 800), (60, 20, 3, 1, 30),
                                      (60, 20, 3, 1, 61), (0, 30, 1, 0, 29.5), (0, 0, 0, 0, 1)]:
        c = tygem_play.Clock(main, per, cnt, fis)
        c.start = 1000.0
        left = list(c.left(1000.0 + used))
        CLOCK.t = 1000.0 + used
        stopped = c.stop()
        out["clock"].append([main, per, cnt, fis, used, left, stopped, c.main, c.periods])
    CLOCK.t = 5000.0
    return out


play_fx = {"units": play_units(), "game": asyncio.run(play_run())}
(OUT / "tygem_play.json").write_text(json.dumps(play_fx, indent=0))
print("tygem play fixtures written")

# ---------- game logs: what gets written, history and snapshots ----------
import tempfile  # noqa: E402
GL_SCRIPT = [
    ["b", {"ev": "games", "server": "ogs", "games": [{"id": 11}]}],
    ["b", {"ev": "game", "server": "ogs", "game": {"server": "ogs", "id": 11, "me": "black", "width": 19, "height": 19, "moves": [[3, 3]],
                                                    "phase": "play", "black": {"name": "chris", "rank": "3k"}, "white": {"name": "op", "rank": "2k"}}}],
    ["b", {"ev": "move", "server": "ogs", "game_id": 11, "x": 15, "y": 15}],
    ["b", {"ev": "clock", "server": "ogs", "game_id": 11, "clock": {"to_move": "black"}}],
    ["b", {"ev": "move", "server": "ogs", "game_id": 99, "x": 1, "y": 1}],
    ["b", {"ev": "game", "server": "igs", "game": {"id": 5, "moves": []}}],
    ["a", {"id": 3, "op": "move", "server": "ogs", "game_id": 11, "x": 4, "y": 4}, True, None, None, 12],
    ["a", {"id": 4, "op": "challenge_bot", "server": "tygem", "bot_id": 10, "password": "x"}, True, {"game_id": "ai77"}, None, 30],
    ["a", {"id": 5, "op": "open", "server": "kgs", "game_id": 8}, True, {"id": 8, "me": "white", "moves": [[1, 2]], "phase": "play",
                                                                         "width": 9, "height": 9, "black": {"name": "x"}, "white": {"name": "me"}}, None, 5],
    ["a", {"id": 6, "op": "watchlist", "server": "ogs", "game_id": 11}, True, [], None, 5],
    ["b", {"ev": "phase", "server": "ogs", "game_id": 11, "phase": "finished"}],
    ["b", {"ev": "game", "server": "kgs", "game": {"server": "kgs", "id": 8, "me": "white", "moves": [[1, 2], [3, 4]], "phase": "finished",
                                                    "winner": "white", "outcome": "Resignation", "width": 9, "height": 9,
                                                    "black": {"name": "x"}, "white": {"name": "me"}}}],
    ["b", {"ev": "removed", "server": "kgs", "game_id": 8, "removed": [[1, 2]]}],
    ["r", "ogs", 11, "in", {"cmd": "x"}],
    ["r", "ogs", 12, "in", {"cmd": "y"}],
    ["c", "ogs", 11, "a toast", None],
    ["c", "dgs", 3, "other toast", {"k": 1}],
    ["c", None, None, "plain", None],
]


def gamelog_run():
    import importlib
    d = tempfile.mkdtemp()
    os.environ["GAMELOG_DIR"] = d
    import gamelog
    importlib.reload(gamelog)
    g = gamelog.GameLog()
    for step in GL_SCRIPT:
        if step[0] == "b":
            g.on_broadcast(step[1])
        elif step[0] == "a":
            g.on_action(*step[1:])
        elif step[0] == "r":
            g.raw(step[1], step[2], step[3], **step[4])
        else:
            g.client(*step[1:])
    files = {}
    for p in sorted(pathlib.Path(d).glob("*.jsonl")):
        name = "actions" if p.name.startswith("actions-") else p.name.split("-", 1)[1]
        files[name] = [{k: v for k, v in json.loads(l).items() if k not in ("t", "iso")} for l in p.read_text().splitlines()]
    # (log: the file name starts with today's date, so it isn't kept; gamelog.test.ts leaves it out too)
    hist = [{k: v for k, v in h.items() if k not in ("started", "ended", "t", "log")} for h in g.history()]
    return {"script": GL_SCRIPT, "files": files, "history": sorted(hist, key=lambda h: str(h["id"])),
            "snap": g.snapshot("ogs", 11), "mine": sorted(f"{a}|{b}" for a, b in g.mine)}


(OUT / "gamelog.json").write_text(json.dumps(gamelog_run(), indent=0))
print("gamelog fixtures written")

# ---------- problem reports: redaction and trimming ----------
import diag  # noqa: E402
REDACT_CASES = [
    "plain text with nothing",
    "signed in as chrisc, token=abc123 and password: hunter22 then user=bob; uid 12345",
    "mail me at chris.connor+go@example.co.uk or x@y.io",
    "path /home/tester/.gobana/gobana.log and C:\\Users\\tester\\x",
    "ip 192.168.1.50 local 127.0.0.1 v6 fe80::1%eth0 and ::1 and 2001:db8::8a2e:370:7334 time 12:30:45 abcd:ef",
    "jwt eyJhbGciOi.eyJzdWIiOjF9.sig_part-1 long " + "A" * 45 + " tail",
    "the saved one: s3cretPW and myname appear; (user Some Body) login: 'x'",
    "@chris please look, mail@ x, `@code`, @-not",
    "## ConnorGo diagnostics heading stays; Tester and tester and TESTER.x but testers",
    "unicode café@例え.jp naïve user=Zoë",
    # a placeholder put in earlier isn't redacted again ("connected as <name> login>" in a Fox report)
    "Fox connected as myname (uid 4242); KGS signed in as s3cretPW, user=myname login: tester watching as <user>",
]
diag._saved_secrets = lambda: ["s3cretPW", "myname"]
_home = pathlib.Path.home
pathlib.Path.home = staticmethod(lambda: pathlib.Path("/home/tester"))
os.environ["USER"] = "tester"
os.environ.pop("USERNAME", None)
rep = {"redact": [[c, diag.redact(c)] for c in REDACT_CASES]}
diag.version = lambda: "1.0.0"
big = "### x\n" + "日本語のログ行です。\n" * 3000
rep["build"] = [[w, list(diag.build_report(w, d))] for w, d in [("", "## ConnorGo diagnostics\n\nx"),
                ("It broke\nsecond line s3cretPW", "## ConnorGo diagnostics\n\n- a"), ("long", big)]]
pathlib.Path.home = _home
(OUT / "report.json").write_text(json.dumps(rep, indent=0, ensure_ascii=False))
print("report fixtures written")

# ---------- update check: versions and release notes ----------
import updater  # noqa: E402
CL = """# Changelog

## 1.0.0
- The TypeScript version
* Phones too

## [0.9.9] - 2026-11-30
- Windows setup waits longer
  - nested detail
Some prose line

## v0.9.6
- Old fix
## 0.9.5
- Older
"""
up = {"parse": [[v, list(updater.parse_version(v))] for v in ["0.9.9", "1.2", "v2.0.1-beta", "", None, "10.0.0.5"]],
      "remote": [[t, updater.remote_version(t)] for t in ['name = "x"\nversion = "0.9.9"\n', 'version="1.0"', "nothing"]],
      "notes": [[a, b, updater.notes_between(CL, a, b)] for a, b in [("0.9.5", "0.9.9"), ("0.9.9", "0.9.9"), ("0.1.0", "9.9.9"), ("0.9.6", "1.0")]],
      "changelog": CL}
(OUT / "update.json").write_text(json.dumps(up, indent=0, ensure_ascii=False))
print("update fixtures written")

# ---------- copy to another device: the encrypted format both versions share ----------
import copyout  # noqa: E402
import tempfile as _tf  # noqa: E402
_d = pathlib.Path(_tf.mkdtemp())
(_d / "logins").mkdir()
(_d / "logins" / "kgs.cred").write_text("chris\nsecret pw\n")
(_d / "logins" / "ogs.cred").write_text("aoeui1\nxyz\n")
(_d / "logins" / "ogs.oauth.json").write_text('{"access_token": "a", "refresh_token": "r"}')
(_d / "logins" / "BAD.cred").write_text("ignored\nx\n")
(_d / "settings.json").write_text('{"experimental": ["fox"], "note": "café"}')
_b = copyout.bundle(_d / "logins", _d / "settings.json", "0.9.9")
_key, _iv = bytes(range(32)), bytes(range(100, 112))
_, _blob = copyout.seal(_b, _key, _iv)
copy_fx = {"bundle": _b, "key": copyout.b64u(_key), "iv": copyout.b64u(_iv), "blob": _blob}
(OUT / "copy.json").write_text(json.dumps(copy_fx, indent=0, ensure_ascii=False))
print("copy fixtures written")

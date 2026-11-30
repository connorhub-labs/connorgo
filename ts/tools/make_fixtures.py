"""Write the expected outputs of the Python version for the TypeScript port's parity tests.

Run from the repo root:  python ts/tools/make_fixtures.py
The TypeScript tests (ts/packages/core/test) check that the port gives exactly these results.
"""
import json, pathlib, sys, time

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "connorgo"))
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
(OUT / "util.json").write_text(json.dumps(util, indent=1))

SGFS = [
    "(;GM[1]FF[4]SZ[19]PB[alice]PW[bob]BR[3k]WR[2k]KM[6.5]RE[W+R]DT[2026-11-01]RU[Japanese]TM[600];B[pd];W[dp];B[pp];W[tt];B[dd])",
    "(;SZ[9:13]PB[Black]AB[aa:bb][cc]AW[ee]HA[2]KM[]RE[B+3.5];W[ff](;B[gg])(;B[hh]))",
    "(;SZ[13]C[comment with \\] bracket];AB[dd][jj];B[gg]TM[90x])",
    "(;GM[1]SZ[19];B[pd]PB[late];W[qq]RE[B+T])",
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
(OUT / "dgs.json").write_text(json.dumps(dgs_fx, indent=1))
print("dgs fixtures written")

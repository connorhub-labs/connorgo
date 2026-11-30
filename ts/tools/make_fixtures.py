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

# What players can do on each Go server

Researched 2026-11-30 for Gobana's play mode. "Gobana" is what the app supports today; ✓ = the server has it,
✗ = it doesn't, ? = not confirmed yet. Sources are at the end; protocol names are what an app has to send.

## In a game

| | OGS | KGS | IGS (Pandanet) | DGS | Fox | Tygem | PlayGo | PlayOK | Gobana today |
|---|---|---|---|---|---|---|---|---|---|
| Undo request | ✓ ask, opponent accepts (`game/undo/request`, `game/undo/accept`); only shown when it isn't your turn [1] | ✓ ask, opponent accepts or ignores (`GAME_UNDO_REQUEST` / `GAME_UNDO_ACCEPT`) [2][3] | ✓ `undoplease`; opponent answers `undo` or `noundo` (then the game becomes no-undo) [4] | ✗ (turn-based; no undo) | ✓ 悔棋 [6] | ✓ (asked for by the opponent; Gobana declines automatically today) | ? | ✓ (Gobana too) | ✗ |
| Chat with opponent | ✓ game chat; separate "malkovich" log [1] | ✓ game chat; observers' comments are hidden from players except in teaching games [3] | ✓ `say` to opponent, `kibitz` to observers [5] | messages sent with moves | ✓ | ✓ (desktop; the Lite phone app has none) [8] | ✓ (app notes mention chat) [7] | ✓ table chat | ✗ |
| Pause / adjourn | ✓ pause stops the clock; either player resumes [9] | ✓ adjourns if a player leaves (rejoin continues) | ✓ `adjourn`; continue an adjourned game later [10] | turn-based: vacation | ? | ? | ? | ? | ✗ (rejoins after a restart: KGS ✓) |
| Add time to opponent | ? | ✓ (Options → Add Time) [3] | ? | ✓ (DGS "add time") ? | ? | ? | ? | ? | ✗ |
| Draw offer | ✗ | ✗ | ✗ | ✗ | ✓ 和棋 [6] | ✓ | ? | ✓ | ✗ |
| Cancel early (no rating) | ✓ before the move number reaches the board size [11] | ✗ (leave before the game starts) | ? | ✓ delete in the first moves | ? | ? | ? | ? | ✗ |
| Score estimate during play | ✗ | only in teaching games [3] | ✗ | ✗ | ✓ 形势 [6] | ✓ (AI win rate) [8] | ✓ (AI eval bar) [7] | ✗ | ✗ |
| Dead-stone marking | ✓ both mark/accept; reject resumes play [11] | ✓ both mark, both "done" | ✓ server pre-marks; mark, `done`; undo to dispute [12] | ✓ | ✓ / force count 强制点目 [6] | ✓ (English client: counting dispute flow) [13] | automatic | ? | ✓ OGS, KGS, IGS, DGS, Fox, Tygem (tested KGS) |
| Conditional moves | ✓ [11] | ✗ | ✗ | ✗ (requested, not built) [14] | ✗ | ✗ | ✗ | ✗ | ✗ |
| Annul on repetition (Japanese rules) | ✓ [11] | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ |
| Call admin / report | ✓ | ✓ | ✓ adjourn for admin review [10] | ✓ | ✓ 呼叫网管 [6] | ✓ | ✓ (anti-cheat) [15] | ✓ | ✗ |

## Time systems

| | Systems |
|---|---|
| OGS | Fischer, byo-yomi, Canadian, simple, absolute, none [16] |
| KGS | none, absolute, byo-yomi, Canadian [17] |
| IGS | Pandanet style (Canadian) and byo-yomi style [18] |
| DGS | days-based: Japanese, Canadian, Fischer (correspondence) |
| Fox / Tygem | byo-yomi (count-down periods) |
| PlayGo | main time + increment (Fischer) |
| PlayOK | main time + per-move time (e.g. "15+5m") |
| Gobana today | posts fixed presets (blitz/live/fast/correspondence) per server; shows each server's clock |

## Around games

| | OGS | KGS | IGS | DGS | Fox | Tygem | PlayGo | PlayOK | Yike |
|---|---|---|---|---|---|---|---|---|---|
| Automatch | ✓ | ✓ [19] | ✓ | ✗ | ✓ | ✓ | ✓ [15] | ✗ (tables) | (account) |
| Open games / challenges | ✓ | ✓ | ✓ match requests | ✓ waiting room | ✓ | ✓ | ✗ | ✓ tables | – |
| Bots / AI opponents | ✓ | ✓ | limited | ✗ | ✓ | ✓ KataGo levels [8] | ✓ | ✗ | – |
| Teaching games / reviews | ✓ reviews, demo boards | ✓ teaching, demo, clone [3][19] | ✓ `teach` (unlimited undo) [4] | ✗ | ✓ | ✓ | lessons [15] | ✗ | – |
| AI review after the game | ✓ (supporters) | ✗ | ✗ | ✗ | ✓ FineArt [20] | ✓ (Pro app) [8] | ✓ [7] | ✗ | ✓ live AI analysis |
| Pro broadcasts | some | relays [21] | ✓ [22] | ✗ | ✓ | ✓ [8] | ✓ | ✗ | ✓ (main purpose) |
| Vacation (correspondence) | ✓ [23] | – | – | ✓ | – | – | – | – | – |
| SGF download | ✓ | ✓ [3] | ✓ | ✓ | ✓ | ? | ✓ | ✓ (SGF button) | ✓ |
| Rengo / pair go | ✓ | ✓ [24] | ✗ | ✗ | ? | ? | ✗ | ✗ | – |
| Paid tiers | supporter (more vacation, AI) [23] | KGS Plus | – | – | FineArt subscription [24] | gems, betting (Pro app) [25] | Pro/Unlimited [26] | – | recharge |

Not in Gobana yet (watch-only or not connected): Little Golem (turn-based tournaments; needs an account even to
watch), BadukPop (correspondence and live, AI review, Pro tier), GoQuest (fast 9×9/13×13), WBaduk/CyberOro.

## What this means for Gobana

1. **Undo** — OGS, KGS, IGS, Fox, Tygem all have it; the protocols for OGS/KGS/IGS are documented. Build: "Ask for
   undo" (shown when it isn't your turn) and an Accept / Decline card when the opponent asks.
2. **Chat** — every live server has opponent chat. Build a chat strip under the board; KGS also hides observers'
   chat from players, OGS keeps a separate observers' log.
3. **Pause / adjourn** — OGS pause, IGS adjourn/continue, KGS rejoin (done). Show "paused" and offer Resume.
4. **Add time** (KGS), **draw** (Fox, Tygem), **cancel early** (OGS, DGS), **score estimate** (Fox,
   Tygem, PlayGo) — smaller, per server.
   Fox (Dec 2026): invitations, undo, draw and game chat are in, from a capture of the Fox PC client. Invite =
   GameSvrMgr 100133 (InvitePlayerRequest); to us: 100143, answer 100144; the account must sign in to the
   online-state server (30048, msg 1, then msg 2 each minute) or invitations never arrive. In-game: undo 207/209/
   210/212/213 (only on your own turn; 213 step = moves taken back), draw 313/315/316/318, resign vs people 311.
   Chat: chat manager 30021 msg 100 gives the room's chat server (30022), enter with 100, keep alive with 103, send
   104, lines arrive as 105. Counting: 301 asks; 303 type 1 = asked, type 2 = Fox's count (8 winner colour, 9 margin as
   a float in stones under Chinese rules); answer each with 304 {accept, type}; 306 = an answer; 109 = clock resumes
   (reason says which request ended). Two passes end the game with Fox's count. Rematch: 505 asks, 506 to the
   opponent, 507 answers, then 105 "ready" and the new game starts in the same room (same room key) with 107. Our
   invitation's end: 100138 (108081 = declined, or unanswered). In-game keepalive (capture of the official app,
   2026-12-04, notes at the top of fox.ts): 200 to the game server every ~0.67 s, 305/3 every 5 s, 110 every 10 s;
   without them Fox scores a time loss as a disconnection (402 reason 7; reason 2 = time). Not done: Fox's score estimate (319) and AI judge (308) cost Fox coins
   after a few free uses, and Japanese-rules invitations.
   Tygem (Dec 2026): undo, draw, game chat and asking to count are in, checked against the Tygem web client (Tygem
   Lite's WebTygem) run headless on the Pi as the opponent. Undo = USER_IND 123 subcmd 193 ask / 194 answer; the one
   who allows it sends the WIT line ("WIT 0 n colour"). Gibo line numbers (MOVE_EX seq, STO/SKI/WIT n) count every
   line, an undo included, so after an undo a move's number is no longer its place in the game; the client goes by
   the last number it saw plus one, and ignores MOVE_EX's move count. Draw = 195/196 (the asker sends DONE code 2);
   count = DEAD_REQ 106 / DEAD_RSP 107; chat = TALK_GAME 97. DONE code 9 = cancelled (a resignation in the first few
   moves), not a draw. The Tygem app offers handicap stones when ranks differ; Gobana answers with an even game
   (MATCH_RSP response 2 = changed conditions, which the host's app shows to accept) when it's over 9 stones; 2-9
   are played: MATCH rule = stones, dum 0 = komi 0 (the client's SGF has KM[0]), Black's stones on the client's own
   table (2 = (3,15) and (15,3), then (3,3), (15,15), centre, sides), White moves first and gibo numbers still start at
   2. Rooms ≥5000 are on working servers. Not done: Tygem's AI judge (RuleSetCheck 254, SGF analysis): the server
   answered 29 to the web client even on a finished 9×9 board.
   PlayGo (Dec 2026), from its web app and tested between two Gobana copies: challenges are REST
   (/users/search?q= gives the userId; /challenges/send {targetUserId, size, initialTime, increment, challengerColor,
   handicap, komi}; accept / decline / revoke {gameId}; /challenges/received and /sent list them) and the websocket
   says challengeReceived / Accepted / Declined / Revoked. In games from a challenge (isFriendGame): requestUndo
   {targetMoveNumber = index of your last move, one of the last two} pauses the game (gamePaused with undoRequest);
   respondUndo {accept}; gameReverted carries the moves left, or gameResumed with undoOutcome "declined" (then PlayGo
   ignores another ask for 30 s); pauseGame / resumeGame (either player resumes). abort works only in automatch
   games before both have moved ("friend games must wait 5 hours"). forceCount when forceCountAvailable for your
   colour. Handicap: initialStones, initialPlayerTurn 1 = White first. gameEnd score is {black, white, margin}.
   Checked 2026-12-04 against PlayGo's current web client (a local copy, not kept in the repo): a direct challenge is
   exactly Gobana's (POST /challenges/send {targetUserId, size, initialTime, increment, challengerColor, handicap,
   komi}, optional freeHandicap / perMoveTime / gameMode; the name comes from /users/search?q=&limit=10; same API
   host). Challenges to you arrive on the websocket (challengeReceived: a toast and the bell list) and are listed by
   GET /challenges/received, shown on your own profile under Games → Challenges (received and sent); no friendship
   is needed. The client no longer calls /users/{id}/active-games or /me/active-game for its own games: it loads
   GET /me/correspondence-games (games waiting for your move: gameId, fromUserId / fromDisplayName, size,
   moveNumber, lastMoveTime, createdAt; games from a challenge included) and GET /challenges/accepted (your
   challenges accepted while you were away; it marks them seen with /challenges/accepted/seen). Gobana now reads
   both for Home (without marking anything seen) and shows a challenge to you as a card at the top of Play.
   PlayGo has emotes but no chat. Send `{action:"emote", gameId, emoteId}`; both players get
   `{type:"emote", gameId, color:"black"|"white", emoteId, ts}` (your own comes back too). The app allows one every 10 s,
   and for 15 s after the end. Emote ids are `<kind>_<character>` (wave/confused/sad/cheer); everyone has
   wave_sheep, confused_jester, cheer_medusa and sad_dragon; others are unlocked on the Reward Track (some need the paid
   pass), and `/me` `emoteWheel` (4 slots, null = empty) lists what the player picked. Hiding emotes is
   `{action:"emoteMute", gameId, muted}`; `{type:"emoteMuteState", gameId, off:[colours]}` then stops both sides sending.
   Little Golem (Dec 2026), from its app (app/main.dart.js, the board on its redesigned website) and tested between
   two Gobana copies: JSON at https://api.littlegolem.net with a bearer token from POST /admin/loginPassword
   {email (or login), password} (it answers 500 now and then: try again). /games/mygames, /games/gamedetail/<gid>
   (players: Black first; status 0/2; results 2 won, 0 lost; onmove is a plid; moves[0] is "<komi>|…"),
   POST /games/sendmove {gameid, jmove, nmove = entries in moves} (409 when stale), jmove = column + row from the
   BOTTOM ("cc" is C3; the SGF has it as cg), "pass", "resign" (only on your own turn: otherwise 409). After two passes Little Golem counts (area, all stones
   alive) within a few minutes. Invitations: GET/POST /invitations {player plid, gtype go19, variant GO9/GO13/DEFAULT,
   first_player 1 inviter / 2 invited, rated, random_setup, message}; POST /invitations/<id>/response {accept} (only
   the invited player). POST /players/search {name}; POST /games/message {gameid, message}; /gameexport/<gid> gives
   the SGF after the end. The rest goes through the website: POST /web/session {"action":"login"} with the bearer
   token gives its cookie on a plain 200; /web/game-chat?id=<gid> is the chat as HTML (author 2 is Little Golem,
   which posts "white won by 0.5 points"); POST /web/invitations id=<id>&action=cancel withdraws (Origin checked).
   Tournaments (gobana-reports#20, Dec 2026): GET /tournaments/overview?personal_only=false (public; with the token
   each entry's `registered` is the player's) lists active_championships {gtype, variant, season, players, state},
   championship_calendar {starts_at, state, event_key "ch.go19.DEFAULT…" / "cv.go19.GO9…"} and ladders {players,
   leader, registered}. The app joins or leaves one with POST /trn/register {gtype, register, trntyp "ld"|"ch"|"cv"|"sl",
   variant}; Gobana does that for the Go ladders only (joining starts ladder games at once) and links championships to
   the website (/web/results?gtid=go19&type=…&variant=…, sign-up on /web/tournaments). The Waiting Room (recorded
   2026-12-11 with a test account: one 19×19 offer posted and withdrawn) is the "Daily offers" table on
   /web/lobby?tab=daily (/web/waiting-room is now a 404), drawn by /web/learning-live.js from a JSON API under
   /web/api/ that takes the same website cookie (no bearer header): GET daily/lobby -> {player, rows: [{offerId, game,
   variant, id (the offering plid; == player for ours), name, rating, rated, ratingRange (on some rows; 10000 = no limit),
   randomSetup, boardSetup, canAccept}]} for every game; POST daily/register {game "go19", variant, register: true, games
   (1/2/5/10/20/50), ratingRange (10000/100/200/400), rated} -> 204 posts; POST daily/register {game, variant, register:
   false, offerId} -> 204 withdraws ours (409 "Reload the lobby and cancel the specific offer." without the id); POST
   daily/accept {game, variant, offerId} -> {id: <game>}. 401 = the cookie lapsed, 404 = the service is off. Daily offers
   have no time setting. Gobana lists the Go 9×9 / 13×13 / 19×19 rows on Play with Accept / Withdraw and a post form,
   and reads the lobby again after each call to confirm. GET live/catalogue lists every game's variants (Go: DEFAULT,
   GO13, GO9, TOROID, TOROID17, HEX169, HAHN, SUNJANG, GO37, GO27).
   PlayOK (Dec 2026), from its game page's script (go.js) and tested between two Gobana copies: sign in with
   POST /en/login.phtml?js=1 (username, pw), which answers {"ksession"}; the room hello carries it instead of the
   guest "+|ap|ge". Games happen at tables: [71] opens one (we're its operator, [73] puts us there), [82, t, value]
   + [option] sets ttype (0 public, 2 private), gtype (1 rated), bs, tg (main minutes), tm (Canadian: 25 stones in
   tm minutes), ud (1 no undo); [95, t, 0] + [name] invites ([75] at their end; [72, t] accepts, [74, t] declines);
   [83, t, seat] sits, [85, t] starts (both players), [73, t] leaves. [92, t, 0, x+19y, tenths used] moves, 400
   passes; after two passes the player to move marks the opponent's dead groups (points), then 400 "done" or 441
   "continue"; the other answers 1 (agree) or 0 (back to play). [93, t, 1, 2] asks for an undo, [93, t, 2|3, 2]
   allows / refuses (no limit on asking again; a move cancels the request), [93, t, 4] resigns. There's no draw in
   PlayOK's Go. [90] is the table state (seat to move, result, colours swapped, counting phase, dead stones, seconds
   left; in byo-yomi block 7 gives each seat's stones left and the seconds are the period's); a loss on time is
   "exceeded time for game" and RE[W+Time]; [95] + ["go", sgf] the record at the end. New accounts can't chat ("as a new user you cannot use chat
   yet").
5. **Conditional moves** (OGS only) — bigger; worth it for correspondence players later.

## Sources

1. OGS docs, Playing games — https://ogs.readme.io/docs/playing-games
2. KGS JSON protocol, upstream messages — https://www.gokgs.com/json/upstream.html
3. KGS help, Game Window — https://gokgs.com/help/gameWin.html
4. IGS `undoplease` help (rec.games.go) — https://groups.google.com/g/rec.games.go/c/ndgqGka6tNA
5. PandaEgg chat window — https://www.pandanet.co.jp/English/panda/7chat.html
6. Fox client button translations (Life in 19x19) — https://lifein19x19.com/viewtopic.php?p=246347
7. PlayGo.gg App Store listing — https://apps.apple.com/ae/app/id6783589429
8. Tygem Go Lite / Pro App Store listings — https://apps.apple.com/us/app/tygem-baduk/id416039506 , https://apps.apple.com/app/id634756931
9. OGS docs, pausing — https://ogs.readme.io/docs/playing-games
10. Pandanet FAQ (adjourn for review) — https://pandanet-igs.com/communities/pandanet/11 ; continuing adjourned games — https://lifein19x19.com/viewtopic.php?p=144315
11. OGS real-time API — https://ogs.readme.io/docs/real-time-api
12. GoPanda2 manual (scoring) — https://www.pandanet.co.jp/top_newsph-igs/GoPandasmanual.pdf
13. Tygem dead-stone designation (Life in 19x19) — https://www.lifein19x19.com/viewtopic.php?p=258328
14. DGS conditional moves discussion — https://prod.lifein19x19.com/viewtopic.php?p=18312
15. AGA news on PlayGo.gg launch — https://usgo.org/handlers/celinks.ashx?id=131875
16. OGS bot time controls (gtp2ogs options) — https://gist.github.com/Dorus/596c95710320d202b1b237da3bc4f236
17. KGS time systems — https://gokgs.com/help/timesystems.html
18. glGo manual, IGS time systems — https://www.pandanet.co.jp/English/glgo/manual/ch04s04.html
19. KGS short help — https://gokgs.com/help/shortHelp.html
20. openfoxwq (FineArt analysis) — https://openfoxwq.github.io
21. KGS (Wikipedia) — https://en.wikipedia.org/wiki/KGS_Go_Server
22. BGA, Playing Go Online — https://britgo.org/node/956
23. OGS supporter perks (Life in 19x19) — https://prod.lifein19x19.com/viewtopic.php?p=211768
24. GoMagic, Top online Go servers — https://gomagic.org/play-go-online/
25. Tygem Go Pro listing — https://apps.apple.com/us/app/tygembaduk/id634756931?uo=4
26. PlayGo.gg listing (US) — https://apps.apple.com/vu/app/id6783589429


## Built and tested two-sided (Nov 30 2026)

KGS: undo ask/allow/decline, chat both ways (KGS delivers players' chat as the move's SGF comment, not as CHAT),
add time, dead-stone disagreement, timeout, reconnect, handicap/komi/rules/private/custom time, invite a player
(private game + channel access + a private message; KGS drops the connection if a seat is named at creation),
choose or decline who answers, rematch, automatch on/off (no match attempted, to avoid pairing a stranger with a
test account). KGS automatch is 19×19 only: AUTOMATCH_CREATE / AUTOMATCH_PREFS have no board-size field, so the page
says so on the card and asks before searching when the Post form's board is another size (gobana-reports#29).
Not built: teaching games.

OGS: undo ask/allow/withdraw (declining = letting play go on, plus a chat note: OGS has no reject), game chat both
ways with history on connect (malkovich notes shown only to their writer and watchers), pause/resume with pauses
left, cancel at the start, handicap/komi/rules/private/custom time, challenge a player by name
(`/players/{id}/challenge`), direct challenges to you (`notification` type `challenge`, accept via
`/me/challenges/{id}/accept`, decline via DELETE), rematch, automatch (the two test accounts matched each other).
Not built: conditional moves (correspondence), spectator-only chat.

IGS: undo via `toggle newundo on` + `undoplease` / `undo` / `noundo` (a decline makes the game no-undo), `say` both ways
(own lines aren't echoed; IGS adds an automatic "Hi!" on each player's first move), `addtime`, rematch, three passes
start counting, the `20` score line ends a counted game. Not available: adjourn ("That command is currently disabled"),
handicap/komi in these games ("Handicap and komi are disable"), choosing colour when ranks differ (the weaker player
gets Black).

DGS: invitations via `message list` (type INVITATION) + `accept_inv` / `decline_inv` (`send_inv` is "NOT IMPLEMENTED" in
the quick suite, and waiting-room offers can't be created, so games start from the website or an invitation);
free handicap via `set_handicap` (a normal move is refused with miss_handicap; standard handicap is placed by DGS);
game messages ride on `msg=` with a move and come back as SGF comments only with `owned_comments=1` (which also appends
the reader's private notes — stripped); `delete` in the first 10 moves; marking stones in scoring is itself a
submission. Handicap games tested on KGS, OGS, IGS (IGS gives handicap by rank on 19x19) and DGS.

# ConnorGo protocol audit (phase 1: research)

Researched 2026-12-03 at worktree HEAD `8c66ae1` (branch `claude/protocol-audit`). Research only: nothing under
`ts/` or `connorgo/` changed. Each server section lists its sources (repos pinned to commits, doc pages) and cites them
inline. Unconfirmed claims say "(unverified)". Status words: **MATCHES**, **DIFFERS** (what, our `file:line`, likely
effect), **MISSING**, **UNKNOWN** (only traffic can settle it). Line numbers refer to `ts/packages/core/src/<server>.ts`.
What was learned earlier by watching each server's own client is in `docs/server-features.md`. It is referenced here,
not repeated.

Rechecked by hand against the sources for this report:
- KGS upstream docs have no `LOAD_GAME`. Only `ROOM_LOAD_GAME {private, timestamp}` exists.
- KGS help says "Private games can not be ranked".
- `latin1.encode` masks with `& 0xff`.
- `dgs.ts:326` sends `limit: "all"` with `view: "running"`.
- `ogs.ts:440-447` stops a challenge's keepalive on any `active_game`.
- `ogs.ts:825` sends a bare array to `user/monitor`.

## Contents
1. [Top actions for phase 2](#top-actions-for-phase-2)
2. [A shared player-profile screen](#a-shared-player-profile-screen)
3. [OGS](#ogs-online-gocom-protocol-audit)
4. [KGS](#kgs-gokgscom--protocol-audit)
5. [IGS / Pandanet](#igs--pandanet-igsjoyjoynet6969--protocol-audit)
6. [DGS](#dgs-dragon-go-server-protocol-audit)
7. [Fox, Tygem, PlayGo, Yike, PlayOK, Little Golem](#protocol-audit-closed--proprietary-servers-fox-tygem-playgo-yike-playok-little-golem)

## Top actions for phase 2

Bugs first, ordered by harm. Each has its evidence in the server's section.

| # | Server | Action | Where |
|---|---|---|---|
| 1 | IGS (affects every telnet adapter using `latin1`) | **Command injection.** `latin1.encode` keeps the low byte, so U+010A/U+010D reach the server as LF/CR, and the chat/PM filters don't strip them. `say hiĊresign` resigns. Refuse or replace code units > 0xFF and control characters before writing. The Python version throws instead, so the two versions behave differently. | `util.ts:248`, `igs.ts:816`, `igs.ts:901` |
| 2 | OGS | **Challenge 404.** OGS deletes a live challenge about 5 s after creation unless the creator's authenticated socket sends `challenge/keepalive`. We stop the keepalive on any `active_game` for the challenge's game. The official ChallengeModal stops only on `gamedata`. Stop only on a real start (`gamedata`, `phase:"play"`, or seekgraph `game_started`). Also unwrap an object-valued `res.game` and reconnect in under 1 s while a challenge is pending. | `ogs.ts:440-447`, `ogs.ts:1026`, `ogs.ts:243` |
| 3 | KGS | **Resume sends an undocumented message.** We post `LOAD_GAME`; the documented message is `ROOM_LOAD_GAME`. Also handle `LOAD_FAILED` and `GAME_STARTED`. | `kgs.ts:1061` |
| 4 | KGS | **Ranked + private.** Invitations and rematches of ranked games set `private` after `gameType: "ranked"` is chosen, but KGS doesn't allow private ranked games. Set `private` before `kgsProposal`. | `kgs.ts:1208`, `kgs.ts:1297` |
| 5 | DGS | **Home shows at most 10 running games.** `limit=all` works only with `view=status`; otherwise the server uses its default of 10. Page with `limit=100&off=`. | `dgs.ts:326` |
| 6 | DGS | **Quota.** The limit is 500 requests/hour, and going over blocks the account for a day. Polling an open game every 20 s can pass it. Poll every 60-120 s, watch `quota_count`, and fetch the SGF only when `move_id` changes. | `dgs.ts:217`, `dgs.ts:319` |
| 7 | OGS | **Presence never works.** `user/monitor` must be `{user_ids:[…]}`, and it must be re-sent on reconnect. | `ogs.ts:825` |
| 8 | IGS | **Reconnect delay passes the 5-min forfeit window** (back-off 5→300 s). Keep retries short while a game of ours is in play. On login, find our own running game (`who` / `stats`) instead of waiting for the opponent's move. | `igs.ts:291-292`, `igs.ts:264` |
| 9 | OGS | **Dead-stone marking sends one stone, not the group.** The official client sends the whole group from `toggleSingleGroupRemoval`. Also echo `strict_seki_mode`, and cancel direct challenges via `/me/challenges/{id}`. | `ogs.ts:963-971`, `ogs.ts:955-962`, `ogs.ts:1032` |
| 10 | KGS | **Mailbox `MESSAGES` is never read**, so messages left for the user are lost. Show them, and offer `MESSAGE_CREATE` for offline players. | `kgs.ts` (no handler) |
| 11 | KGS (policy) | **`WAKE_UP` every 4 min regardless of activity** defeats KGS's idle disconnect, which may be "working around a server limit". Send it only during a live game or real activity, and handle `IDLE_WARNING`. Also stop retrying after `LOGIN_FAILED_KEEP_OUT`. | `kgs.ts:425` |
| 12 | IGS | **Watched-game undo** (`28 Undo in game N`) is ignored, so the board is wrong. A `{Game …: … adjourned}` line is read as a result. `Use <nmatch …>` offers are dropped. | `igs.ts:366-369`, `igs.ts:418-428`, `igs.ts:23-35` |
| 13 | Little Golem | **Every game is fetched every 60 s**, finished games included. This likely causes the 429s. Fetch details only when `on_move` or the game's state changes. | `littlegolem.ts:281-306` |
| 14 | Fox / Tygem | **Fox:** rematch detection builds the room id from msg 107 fields 6/7, where openfoxwq says 13/14 (verify with a capture). **Tygem:** any disconnect ends the game, though the protocol has resume packets (0x8e/0x86/0x8d/0x81). | `fox.ts:379-380`, `tygem_play.ts:775-782` |
| 15 | DGS | Login puts the password in the URL query; use POST. The waiting-room list hides our own offers (`filter_suitable=2`). Invitations opened on the website are missed, and cards lack `calc_color/handicap/komi`. A game in status PASS doesn't count as our turn. | `dgs.ts:245`, `dgs.ts:525`, `dgs.ts:346`, `dgs.ts:333` |

Features most worth adding (details in each section):
- **Opponent profile card:** OGS `players/{id}`, KGS `DETAILS_JOIN_REQUEST`, DGS `user info`, IGS `stats`, Fox `QueryUserInfoPanel`.
- **Rank graph:** KGS `DETAILS_RANK_GRAPH`, OGS `v5-rating-history`.
- **Friends and block lists:** OGS `ui/friends`, KGS `FRIEND_ADD buddy|censored`.
- **Real automatch on IGS:** `seek`.
- **IGS `nmatch`:** handicap and nigiri.
- **Continue adjourned IGS games:** `stored` / `load`.
- **DGS:** game notes and finished-games list.
- **Fox:** game history and SGF.
- **Yike:** pro commentary (`Result.cmt[]`).
- **KGS "fans" games list** and showing demo/review games in Watch.
- **OGS:** load PM history (`chat/pm/load`), delete handled notifications, and show "declined" to the challenger (`gameOfferRejected`).

Never build:
- OGS AI review start or variation analysis (supporters only).
- KGS Plus content (lectures, subscriber channels).
- Fox FineArt, AI judge or score estimate (Fox coins).
- Tygem gems, AI judge, or anything AI-items related.
- PlayGo Pro (lessons, AI, unlimited puzzles, paid emotes).
- Yike VIP, beans, 鹰眼.
- Any automated play.

## A shared player-profile screen

What one "player" screen could show, and which servers provide it through a documented or observed API. ✓ = API
available, web = only an HTML page, – = not offered or not found, ? = unknown. The sources are the endpoints cited in
each server's section below. Cells for fields no section discusses (OGS `country`/`icon`/vacation, Fox win/loss) come
from the same client sources but weren't checked field by field: treat them as (unverified).

| Field | OGS | KGS | IGS | DGS | Fox | Tygem | PlayGo | PlayOK | Little Golem |
|---|---|---|---|---|---|---|---|---|---|
| Rank / rating | ✓ `players/{id}`, `termination-api/player/{id}` | ✓ `user.rank`, `DETAILS_JOIN` | ✓ `stats` | ✓ `user info` (rank, rating, rating_elo) | ✓ `QueryUserInfoPanel` | ✓ USERINFO 145 | ✓ `/me` (own) | web `stat.phtml` | ? (not in the API doc) |
| Rank history graph | ✓ `v5-rating-history` (TSV) | ✓ `DETAILS_RANK_GRAPH` (daily) | – | web `ratinggraph.php` | – | – | – | web | – |
| Recent games | ✓ `players/{id}/games` | ✓ `JOIN_ARCHIVE_REQUEST` | ? `results` (NNGS; unverified on IGS) | ✓ `game list view=finished` | ✓ `TXWQFetchChessList` | ? kifu list (old TCP) | ? (traffic only) | web `stat.phtml&sk=2` | ✓ `/games/mygames` (own) |
| Win/loss counts | ✓ `players/{id}/full` (versus stats) | – | ✓ `stats` (Wins/Losses) | ✓ `games_won/lost` | ✓ (info panel) | ✓ USERINFO | ? | web | – |
| Country / locale | ✓ `country` | ✓ `locale` | – | ✓ `country` | ? | ? | ? | – | ✓ `player.country` |
| Bio / real name | ✓ `about` (unverified field name) | ✓ `personalName`, `personalInfo` | ✓ `stats` info line | ✓ `name` | – | – | – | – | ✓ `real_name` |
| Online status | ✓ `user/monitor` → `user/state` | ✓ user flags (`c`, `p`, `s`) via `USER_UPDATE` | ✓ `who` | ✓ `last_access` (no live state) | ✓ online-state events | ✓ WHO lists | ? | ✓ in lobby lists | – |
| Last seen | ? | ✓ `lastOn` | ✓ idle column in `who` | ✓ `last_access`, `last_move` | ? | ? | ? | – | – |
| Ongoing games | ✓ `players/{id}/full` (active games) | ✓ `GAME_LIST` / user flag `p` | ✓ `who` playing column | ✓ `game list uid=<id>` (unverified for others) | ? | ✓ (games list) | ? | – | ✓ (own) |
| Vacation | ✓ (vacation fields; unverified) | – | – | ✓ `vacation_on/left` | – | – | – | – | ✓ `vacation` |
| Avatar | ✓ `icon` URL | ✓ `AVATAR_REQUEST` | – | ✓ `picture` | ? | ? | ? | – | – |

Recommendation: build the card from rank, recent games, win/loss, last seen/online and ongoing games. Those cover
the four documented servers (OGS, KGS, IGS, DGS) and Fox. Rank graph only where it's native (OGS, KGS). Elsewhere,
hide the fields rather than scrape HTML.

---

# OGS (online-go.com): protocol audit

Our adapter is `ts/packages/core/src/ogs.ts` (1044 lines, read in full at worktree HEAD `8c66ae1`). The Python reference, `connorgo/server.py`, has a `challenge/keepalive` at line 305 and no `me/challenges` path. Line numbers marked "~" in upstream files are approximate: they come from fetched raw files, not from a checkout.

## 1. Sources used

Abbreviations used below:
- **G** = goban at `8fb4fd2e722877c910320afd6bcf7f284135dd6b` (main, 2026-11-23): https://github.com/online-go/goban/tree/8fb4fd2e722877c910320afd6bcf7f284135dd6b
- **O** = online-go.com at `b3e2826a9af9ffd9da22480fcacafa94bd655d05` (main, 2026-12-03): https://github.com/online-go/online-go.com/tree/b3e2826a9af9ffd9da22480fcacafa94bd655d05

Files:
- G `src/engine/protocol/ClientToServer.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/protocol/ClientToServer.ts
- G `src/engine/protocol/ServerToClient.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/protocol/ServerToClient.ts
- G `src/engine/protocol/ClientToAIServer.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/protocol/ClientToAIServer.ts
- G `src/engine/GobanSocket.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/GobanSocket.ts
- G `src/Goban/OGSConnectivity.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/Goban/OGSConnectivity.ts
- G `src/Goban/InteractiveBase.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/Goban/InteractiveBase.ts
- G `src/engine/ConditionalMoveTree.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/ConditionalMoveTree.ts
- G `src/engine/ScoreEstimator.ts`: https://github.com/online-go/goban/blob/8fb4fd2e722877c910320afd6bcf7f284135dd6b/src/engine/ScoreEstimator.ts
- O `src/components/ChallengeModal/ChallengeModal.tsx`: https://github.com/online-go/online-go.com/blob/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/components/ChallengeModal/ChallengeModal.tsx
- O `src/components/Notifications/Notifications.tsx`: https://github.com/online-go/online-go.com/blob/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/components/Notifications/Notifications.tsx
- O `src/components/Notifications/NotificationManager.tsx`: https://github.com/online-go/online-go.com/blob/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/components/Notifications/NotificationManager.tsx
- O `src/views/Play/CustomGames.tsx`, `ChallengeLists.tsx`: https://github.com/online-go/online-go.com/blob/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/views/Play/CustomGames.tsx
- O `src/lib/sockets.ts`, `automatch_manager.tsx`, `online_status.ts`, `chat_manager.ts`, `cached.ts`: https://github.com/online-go/online-go.com/tree/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/lib
- O `src/main.tsx` (socket authentication, remote score estimator): https://github.com/online-go/online-go.com/blob/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/main.tsx
- O `src/components/PrivateChat/PrivateChat.tsx`, `AIReview/{AIReview.tsx,hooks.ts,utils.ts}`, `RatingsChart/RatingsChart.tsx`: https://github.com/online-go/online-go.com/tree/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/components
- O `src/views/User/User.tsx`, `Puzzle/Puzzle.tsx`, `Joseki/{Joseki.tsx,joseki-utils.ts}`: https://github.com/online-go/online-go.com/tree/b3e2826a9af9ffd9da22480fcacafa94bd655d05/src/views
- online-go.com issue #2725, "Newly created challenges via API automatically removed" (2024-06-23, anoek's replies): https://github.com/online-go/online-go.com/issues/2725
- Forum thread "Issuing challenges through the API" (open challenges deleted after a few seconds; unanswered): https://forums.online-go.com/t/issuing-challenges-through-the-api/5715
- Forum thread "OGS scripting tips 2025" (`/api/v0/login` returns `user_jwt`; `authenticate`): https://forums.online-go.com/t/ogs-scripting-tips-2025/58794
- OGS OAuth2 docs (tokens last 30 days; refresh grant): https://docs.online-go.com/oauth2.html
- https://online-go.com/api-docs/ (apidocs.online-go.com redirects here) is rendered by JavaScript. It gave no usable content and no OpenAPI schema was found, so the REST paths below come from the client source.

## 2. What ConnorGo does today, compared with the official client

Key: MATCHES / DIFFERS / MISSING. "ogs.ts:N" refers to our file.

### Connect and authentication
| Item | Official | Ours | Verdict |
|---|---|---|---|
| JWT source | `authenticate.jwt` is "the JSON Web Token (`user_jwt` field) from `/api/v1/ui/config`" (G ClientToServer, `authenticate`). Both the main socket and the AI socket authenticate with `jwt`, `device_id` and `user_agent` (O main.tsx ~295-299). | GET `/api/v1/ui/config` and take `user_jwt` (ogs.ts:157-167). Then send `authenticate {jwt, client, client_version, device_id:"connorgo"}` (ogs.ts:215-216). | MATCHES. With OAuth, ogs.ts:167 already flags a missing `user_jwt`. Whether ui/config returns `user_jwt` for a Bearer token: anoek says to use ui/config "after authenticating" (#2725), but OAuth is not stated explicitly (unverified). |
| Socket URL | `wss://online-go.com`, plus alternates `wsp.`/`wss.` (O sockets.ts ~32-34) | `wss://online-go.com/` (ogs.ts:69) | MATCHES |
| Refreshed JWT | Server pushes `user/jwt: string` (G ServerToClient). The client re-authenticates on `config.user_jwt` change (O main.tsx ~308). | `user/jwt` is not handled | MISSING (low impact: every reconnect fetches ui/config again) |
| On (re)connect | GobanSocket re-sends `authenticate` on every reconnect (G GobanSocket open handler). Games re-send `game/connect` on each `connect` (G OGSConnectivity `connect()`). Presence re-sends `user/monitor` (O online_status.ts). Chat re-joins (O chat_manager.ts). Automatch sends `automatch/list` (O automatch_manager.tsx ~86-89). | A new socket each loop. Re-sends authenticate, `seek_graph/connect`, `game/connect` for watched games and for games of pending challenges (ogs.ts:215-221). Does not resync automatch or presence. | DIFFERS (see automatch and presence) |
| Reconnect backoff | 50 ms, then 100-300 ms, then 250-750 ms (G GobanSocket `RECONNECTION_INTERVALS`) | 2 s, doubling to 60 s (ogs.ts:185, 243-244) | DIFFERS. One gap is longer than a live challenge's ~5 s grace (#2725) or a live clock can afford. Fix: first retry in under 1 s, cap at about 10 s while a live game or challenge is pending. |

### Keepalive and latency
| Item | Official | Ours | Verdict |
|---|---|---|---|
| `net/ping` | Every 10 s (`DEFAULT_PING_INTERVAL = 10000`; O sockets.ts ~157 `ping_interval = 10000`, `timeout_delay = 8000`). `{client: Date.now(), drift, latency}`, with drift and latency from the last `net/pong` (`latency = now - client`; `drift = now - latency/2 - server`). | Every 10 s, `drift: 0, latency: 0`. `net/pong` is ignored (ogs.ts:224-227). | DIFFERS (minor). No dead-socket detection: the official client times out after 8 s without a pong. |
| `game/latency` | Every 5 s per game while you are a player: `{game_id, latency}`. The doc comment says "used for clock synchronization … strongly suggested for live games" (G ClientToServer, OGSConnectivity `connect()`). | not sent | MISSING. Worth adding for live games. |

### Challenges
| Item | Official | Ours | Verdict |
|---|---|---|---|
| Create | `post(player_id ? players/${id}/challenge : "challenges", challenge)`. Reads `res.challenge`, and the game id as `typeof res.game === "object" ? res.game.id : res.game` (O ChallengeModal.tsx ~598-606). | POST `/api/v1/players/{pid}/challenge` or `/api/v1/challenges`, and uses `r.challenge` and `r.game` as given (ogs.ts:1019-1026) | DIFFERS: an object-valued `game` is not unwrapped (see §3). |
| Keepalive | Only when `open_now` (a live game and not `invite_only`, or computer mode): `active_check()` sends `game/connect {game_id}` once, then `setInterval(1000)` sends `challenge/keepalive {challenge_id, game_id}`. It listens for `game/${game_id}/gamedata` as the "started" signal; `off()` clears the interval and sends `game/disconnect` (O ChallengeModal.tsx ~645-705). The protocol doc says it is for "blitz or live challenge" (G ClientToServer). | `waitForChallenge` sends `game/connect` once and then keepalive every 1 s (ogs.ts:134, 248-271). Stops on `seekgraph/global` `game_started` (ogs.ts:396-397), on **any `active_game` whose id equals the game id** (ogs.ts:440-447), or after 15 min (ogs.ts:269). | MATCHES in shape. DIFFERS in the stop signal (see §3). |
| Wait for a reject | Listens for notification `gameOfferRejected` (O ChallengeModal.tsx ~708) | not handled | MISSING (the challenger never learns of a decline) |
| Cancel | Direct challenge: `del me/challenges/${id}` (O ChallengeModal.tsx ~632). Open challenge: `del challenges/${challenge_id}` (O CustomGames.tsx ~312). | Always `DELETE /api/v1/challenges/{cid}` (ogs.ts:1032-1036) | DIFFERS for direct challenges. Use `/api/v1/me/challenges/{cid}` when the challenge has an opponent (whether the other path 404s: unverified). |
| Accept (direct) | `post(me/challenges/${notification.challenge_id}/accept, {})`, then delete the notification and open `/game/${notification.game_id}` (O Notifications.tsx ~251-262) | POST `/api/v1/me/challenges/{cid}/accept` (ogs.ts:988) | MATCHES (URL and id field) |
| Accept (open) | GameAcceptModal → `challenges/{id}/accept` (O ChallengeLists.tsx ~87-93; the modal body was not read, unverified) | POST `/api/v1/challenges/{cid}/accept` (ogs.ts:988) | MATCHES (unverified) |
| Decline | `del me/challenges/${notification.challenge_id}` (O Notifications.tsx ~241) | same (ogs.ts:912-917) | MATCHES. We don't send `notification/delete {notification_id}` afterwards (O NotificationManager ~290). |
| Incoming challenge | `notification` with `type:"challenge"`, using `challenge_id` and `game_id`. `delete` type removes it (O NotificationManager ~372-395). | ogs.ts:405-425. Falls back to `data.id.split(":")[1]` when `challenge_id` is missing. | MATCHES. The fallback has no upstream basis (`id` is an opaque string, O NotificationManager ~37). |
| Seek graph | `seek_graph/connect {channel:"global"}` → `seekgraph/global` arrays (G both protocol files) | ogs.ts:219, 392-404 | MATCHES |

### Automatch
| Item | Official | Ours | Verdict |
|---|---|---|---|
| find/cancel | `automatch/find_match` with `AutomatchPreferences {uuid, size_speed_options[{size, speed, system:"fischer"\|"byoyomi"}], timestamp?, lower_rank_diff, upper_rank_diff, rules{condition, value}, handicap{condition, value:"enabled"\|"disabled"}, time_control?}`. `automatch/cancel {uuid}` (G ClientToServer). | ogs.ts:918-942, same fields | MATCHES |
| Events | `automatch/entry`, `automatch/start {uuid, game_id}`, `automatch/cancel {uuid\|null}`; `null` "cancels all" (G ServerToClient) | start/cancel handled (ogs.ts:428-436). `cancel` with `uuid:null` is handled (`!data.uuid`). `automatch/entry` is ignored. | MATCHES, mostly |
| Resync | On connect: clear state, then `automatch/list {}` (O automatch_manager ~86-89) | keeps `this.automatch` across reconnects without asking the server | DIFFERS. A stale "searching" can show after a reconnect. Send `automatch/list` and rebuild from `automatch/entry`. |

### Games
| Item | Official | Ours | Verdict |
|---|---|---|---|
| Join/rejoin | `game/connect {game_id, chat: !!connect_to_chat}`, sent again on every socket `connect`. `gamedata` is loaded the same way each time (G OGSConnectivity). | `game/connect {game_id, chat:true}` on open and on reconnect (ogs.ts:220, 797). `game/disconnect` on close (ogs.ts:805). | MATCHES |
| Move | `game/move {game_id, move, blur?, clock?}`. The client computes `clock` from `last_clock` and, if its own clock has run out, sends `game/timed_out` instead of the move. Without an ack after 5 s it shows an error (G OGSConnectivity `sendMove`). | `{game_id, move}` with `".."` for pass (ogs.ts:808-813). No ack is requested. | MATCHES the minimum. `blur`/`clock` are optional. Requesting an ack (the `[cmd, data, id]` form) would let us show a move that didn't arrive. |
| Clock | `game/{id}/clock` GameClock | normClock (ogs.ts:502-504, 533-551) | MATCHES |
| Undo | `game/undo/request\|accept\|cancel {game_id, move_number}`. There is no reject message (G ClientToServer). Incoming `undo_requested` is "number **or** `{move_number, requested_by?, undo_move_count?}`", the number form being legacy. `undo_accepted` is "number or `{move_number, undo_move_count?}`" (G ServerToClient, OGSConnectivity). | ogs.ts:476-491, 867-897. Reads `data.requested_by` and `data.move_number`. Removes `undo_move_count \|\| 1` moves. | DIFFERS (small). A plain-number payload gives `move_number=null` and `role=null`. Handle the number form, and trim to `move_number` when it is given. |
| Pause/resume | `game/pause`/`game/resume {game_id}` (G OGSConnectivity) | ogs.ts:906-911 | MATCHES |
| Stone removal: mark | Tapping sends `removed_stones/set {game_id, removed, stones: encodeMoves(group)}`, where `group` comes from `engine.toggleSingleGroupRemoval(x, y, shift\|\|long-press)`: the client works out the group (G InteractiveBase `tapAtImpl`). | sends **one point** (ogs.ts:963-971; the page sends one tapped stone, index.html:1702) | DIFFERS, likely a bug. Unless the server expands groups (unverified), a ConnorGo player must tap every stone of a dead group, and the opponent's client sees single stones. Fix: send the whole connected group. |
| Stone removal: auto-score | When stone removal starts, the official client runs `runStoneRemovalAutoScoring` and sends `removed_stones/set {removed:true, stones, needs_sealing, auto_scored:true, replace:true}` (G OGSConnectivity). | none | MISSING. Fine for us: the opponent's official client does it. Handle `needs_sealing`. |
| Stone removal: incoming | With `strict_seki_mode` present, only that is set. With `auto_scored`, clear and use `all_removed`. Otherwise apply `removed`/`stones` (G OGSConnectivity). `removed_stones_accepted` records each side's accepted stones (G). | Uses `all_removed` when present, else the delta (ogs.ts:508-524). `removed_stones_accepted` and `needs_sealing` are ignored. | MATCHES, mostly. Show "opponent accepted" from `removed_stones_accepted`. |
| Accept/reject score | `removed_stones/accept {game_id, stones: engine.getStoneRemovalString(), strict_seki_mode: engine.strict_seki_mode}`; `reject {game_id}` | `strict_seki_mode:false` always (ogs.ts:955-962) | DIFFERS (small). Track `strict_seki_mode` from `removed_stones` and echo it, or an accept may not match the opponent's. |
| Timeouts | The client sends `game/timed_out {game_id}` when its own clock expires (G OGSConnectivity `sendTimedOut`). `auto_resign`/`clear_auto_resign` tell you the opponent disconnected (G ServerToClient). | Neither | MISSING. The server ends timeouts itself (unverified). Showing "opponent disconnected, auto-resign at T" from `auto_resign` is worth it. |
| Resign/cancel | `game/resign`, `game/cancel {game_id}` | ogs.ts:814-816, 864-866. `canCancel` mirrors the rules (ogs.ts:604-609). | MATCHES |
| Rematch | The official rematch opens ChallengeModal against `opponent.id` with the old config (O ChallengeModal.api.tsx ~117) | direct `create_seek` with the old settings (ogs.ts:943-954) | MATCHES |
| Conditional moves | `game/conditional_moves/set {game_id, move_number, conditional_moves: [move\|null, {opp: [resp, {...}]}]}` (G ConditionalMoveTree encode) | ogs.ts:846-863 builds `[null, {a:[b, {...}]}]` | MATCHES. The incoming `game/{id}/conditional_moves` is not read. |
| Errors | `game/{id}/error` string | ogs.ts:525-527 | MATCHES |

### Chat, private messages, presence, watching
| Item | Official | Ours | Verdict |
|---|---|---|---|
| Game chat | `game/chat {game_id, type:"main"\|"malkovich"\|…, move_number, body}`; incoming `game/{id}/chat {channel, line}` | ogs.ts:461-473, 898-905 | MATCHES |
| Private messages | `chat/pm {player_id, username, uid, message}`. The official uid is `chat_base + "." + counter`. `chat/pm/load {player_id}` loads history; `chat/pm/close`. Incoming `private-message {from, to, message:{i,t,m}}` (O PrivateChat.tsx ~77, ~579, ~788-796, ~888) | ogs.ts:838-845, 382-391 | MATCHES. History loading (`chat/pm/load`) is MISSING. |
| Presence | `user/monitor` **`{user_ids: number[]}`** (G ClientToServer: `"user/monitor": (data: { user_ids: number[] }) => void`). Re-sent on every connect (O online_status.ts). `user/state` maps id → 0/1. | `this.send("user/monitor", want)` sends a **bare array** (ogs.ts:825) | **DIFFERS, bug.** The server most likely ignores it, so contacts' online status stays `null`. Fix: `{ user_ids: want }`, and re-send on reconnect. |
| Watching | `gamelist/query {list:"live"\|"corr"\|"kidsgo", sort_by:"rank", where, from, limit, channel?}` (G ClientToServer) | ogs.ts:768-785 with an ack | MATCHES |

## 3. Settled: why B gets 404 on `POST /api/v1/me/challenges/{id}/accept`

**What upstream establishes**
1. The 404 means the challenge no longer exists. Our accept URL and id source are the official ones: `post(me/challenges/${notification.challenge_id}/accept, {})` (O Notifications.tsx ~251), compared with ogs.ts:988 and ogs.ts:407. `/api/v1/challenges/{id}/accept` is the open-challenge path and is not the fix.
2. OGS deletes a live or blitz challenge about 5 seconds after creation unless the creator's client keeps it alive over an **authenticated** websocket. #2725: a challenge created via the API "automatically removes it from the list after ~5 seconds". anoek: "you need to maintain a connection with the websocket", pointing at ChallengeModal's keepalive, and the socket must authenticate with the `user_jwt` from `/api/v1/ui/config`. The forum thread 5715 reports the same few-second deletion. Correspondence challenges are not kept alive by the official client (`open_now` is false unless the game is live), so they last.
3. What keeps a challenge alive in the official client (O ChallengeModal.tsx ~645-705, `createChallenge` → `active_check`): one `game/connect {game_id}`, then `setInterval(() => socket.send("challenge/keepalive", {challenge_id, game_id}), 1000)`, until `game/${game_id}/gamedata` arrives (the game started) or the person cancels. There is no `seek_graph/connect` requirement, and the official client sends nothing extra on reconnect.

**What ogs.ts does:** it copies that recipe (ogs.ts:1028 → 268-271 → 248-264), so a correctly running keepalive is not the problem. The 404 means the keepalive was **not effective** for about 5 s. Four candidates, most likely first. The adapter's own log lines tell which one happened.

1. **The keepalive stops early on `active_game` (ogs.ts:440-447). This is the most likely code-level cause.** Any `active_game` push whose `id` equals the challenge's game id calls `dropKeepalive(cid, true)` ("game started"), with no check of the phase. OGS documents `active_game` as "an active game, **or a change to an existing game**" (G ServerToClient), and the official client never uses it as a start signal: ChallengeModal waits for `gamedata`. If OGS pushes `active_game` for the challenge's placeholder game when it is created or when the creator sends `game/connect` (unverified), keepalive stops at once and OGS reaps the challenge seconds later. That is exactly the symptom.
   - *Check:* the creator's log shows `OGS active_game G (phase …) for our challenge C`, then `keepalive stopped, game started`, before B accepts.
   - *Fix:* stop on `game/{gid}/gamedata` with `phase === "play"`, on `seekgraph/global` `game_started`, or on `active_game` only when `phase === "play"` and both players are set. Never stop on a bare `active_game`.
2. **The socket is not authenticated** (empty `jwt`, which happens with OAuth when ui/config sends no `user_jwt`; ogs.ts:164-167). Keepalives from an anonymous socket do not count (#2725).
   - *Check:* the creation log line ends with "no live-game token: OGS may drop it" (ogs.ts:1027).
   - *Fix:* when using OAuth with no `user_jwt`, refuse to create live challenges, or sign in with a password so that `/api/v0/login` returns `user_jwt` (forum "scripting tips 2025").
3. **`r.game` is an object.** Then keepalive and `game/connect` send `game_id: {…}`, which OGS ignores. The official client unwraps it with `typeof res.game === "object" ? res.game.id : res.game` (O ChallengeModal.tsx ~604).
   - *Check:* the log shows `(game [object Object], …)`.
   - *Fix:* unwrap the same way at ogs.ts:1026.
4. **The socket gap is longer than ~5 s:** the reconnect backoff starts at 2 s and doubles (ogs.ts:243-244), and the phone may suspend or background the app. Keepalive is skipped while `!this.connected` (ogs.ts:253).
   - *Fix:* a reconnect under 1 s while a challenge is pending, and keep the Android foreground service up during a pending challenge.

**How to tell "gone" from "wrong id" on B's side:** `waitingFrom` already logs `OGS challenges waiting: …` from `GET /api/v1/me/challenges` (ogs.ts:669-676; the official client caches the same list, O cached.ts). "none" means OGS deleted the challenge, which points to creator-side causes 1-4. A different id listed means a wrong id, and the fallback then accepts it.

**Verdict:** the accept URL is correct and the id is the official one. The 404 is OGS's ~5 s live-challenge reaper. The creator's keepalive stopped or never counted. The most likely code-level cause is ogs.ts:440-447 treating any `active_game` for the challenge's game as "started". The fix is to stop keepalive only on a real start (`gamedata` or `phase:"play"`, or `seekgraph game_started`), as ChallengeModal does. Also unwrap an object `res.game`, and keep the socket authenticated with a fresh `user_jwt` and reconnecting quickly while a challenge is pending.

## 4. Features not used yet

| Feature | Endpoint / message (source) | Value for a multi-server mobile client |
|---|---|---|
| Opponent profile | `GET /api/v1/players/{id}`, `GET /termination-api/player/{id}` (ratings), `GET /api/v1/players/{id}/full` (active games, ladders, tournaments, groups, versus stats) (O User.tsx). We use `players/{id}` for our own profile and ranks only (ogs.ts:326-335, 638). | **Worth it**: a contact or opponent card |
| Ratings history | `GET /termination-api/player/{id}/v5-rating-history?speed=&size=`, returned as **TSV** with `ended, rating, deviation, …` (O RatingsChart.tsx ~627) | Maybe: a small sparkline |
| Game history | `GET /api/v1/players/{id}/games/?ended__isnull=false&ordering=-ended` (already used, ogs.ts:307) | Built |
| SGF download | `GET /api/v1/games/{id}/sgf` (already used, ogs.ts:339) | Built |
| Friends | `GET /api/v1/ui/friends`; invitations `GET/POST /api/v1/me/friends/invitations/` (`from_user`, `delete:true`) (O cached.ts, Notifications.tsx ~300-340) | **Worth it**: fills the contacts list per server |
| Blocks | `GET /api/v1/me/blocks` (O cached.ts). The write path was not read (unverified). | Maybe: respect blocks when showing invites and chat |
| Notification hygiene | `notification/delete {notification_id}` (G ClientToServer). Types include `gameOfferRejected`, `gameDeclined`, `gameStarted`, `friendRequest`, `groupInvitation`, `tournamentInvitation` (O Notifications.tsx, NotificationManager) | **Worth it**: delete handled challenge notifications; show "declined" to the challenger |
| Tournaments | `GET /api/v1/me/tournaments?ended__isnull=true`; invitations `POST /api/v1/me/tournaments/invitations {request_id}` (O cached.ts, Notifications.tsx ~430-465) | Maybe: games already show up; accepting invites is cheap |
| Ladders | `GET /api/v1/me/ladders` (O cached.ts) | Skip for now |
| Groups | `GET /api/v1/me/groups`; invitations `POST /api/v1/me/groups/invitations {request_id}` (O cached.ts, Notifications.tsx ~375-410) | Skip |
| Chat rooms | `chat/join\|part {channel}`, `chat/send {channel, uuid, message}`; events `chat-message`, `chat-join`, `chat-part`; channels `global-english`, `group-N`, `tournament-N`, `game-N`, `review-N` (O chat_manager.ts) | Maybe: moderation burden; read-only first |
| PM history | `chat/pm/load {player_id}`, `chat/pm/close` (O PrivateChat.tsx) | **Worth it**: PMs are already built |
| Demo/review boards | `review/connect\|disconnect {review_id}`, `review/append`, `review/chat`; events `review/{id}/full_state`, `review/{id}/r` (G protocol files, OGSConnectivity) | Maybe: watching a teacher's review |
| AI review | List with `GET /api/v1/games/{id}/ai_reviews`. Data arrives over the **AI socket** at `https://ai.online-go.com` (O sockets.ts) via `ai-review-connect {uuid, game_id, ai_review_id}` (G ClientToAIServer). Starting one is `POST /api/v1/games/{id}/ai_reviews {engine:"katago", type}`. | **Paid**: starting a full review, or analysing variations, requires `user.supporter` or `supporter_level` (O AIReview.tsx ~205-212, ~448; utils.ts `canStartFullReview`). Viewing an existing review: maybe. Never trigger or unlock paid analysis. |
| Score estimate | `POST https://ai.online-go.com/api/score` with `ScoreEstimateRequest {board_state, rules, komi, jwt, …}` (O main.tsx ~344-349, G ScoreEstimator) | Maybe: OGS restricts the estimator in live games (`score-estimator-enabled-state`, G ServerToClient). Do not use it during your own ranked game. |
| Puzzles | `puzzles/{id}`, `puzzles/{id}/collection_summary`, `POST puzzles/{id}/solutions`, `PUT puzzles/{id}/rate` (O Puzzle.tsx). The load path goes through the editor (unverified). | Maybe: off-topic for "play on many servers" |
| Joseki | `/oje/position?id=N` plus `tags`, `contributors`, `josekisources` (O joseki-utils.ts, Joseki.tsx) | Skip |
| Presence | `user/monitor {user_ids}` → `user/state` (built but broken, §2) | **Fix** |
| Automatch extras | `automatch/list`, `automatch/available/subscribe` → `automatch/available/add\|remove` (offers others posted) (G protocol files) | Maybe: show waiting quick matches |
| Game list counts | `gamelist/count/subscribe` → `gamelist-count {live, correspondence}` (G) | Skip |
| Conditional moves (read) | `game/{id}/conditional_moves {move_number, conditional_moves}` (G) | Maybe: show your stored plan |
| Time systems | OGS: Fischer, byo-yomi, Canadian, simple, absolute, none (docs/server-features.md [16]). `challengeBody` builds only byoyomi and absolute (util.ts:81-115). | Maybe: add Fischer (the automatch `system` allows `"fischer"`) |
| Handicap/komi/rules | `handicap:-1` (automatic) for ranked, `komi_auto`, and rules japanese/chinese/aga/korean/nz/ing are already sent (util.ts:102-110) | Built |
| Rengo | Challenge fields `rengo`, `rengo_auto_start`, `rengo_casual_mode`; `player_update {players, rengo_teams}` (O ChallengeModal `getChallenge`, G ServerToClient) | Skip |
| Delayed resign / stalling | `game/delayed_resign`, `game/prevent_stalling`, `game/prevent_escaping`; `stalling_score_estimate` (G) | Skip (moderation-adjacent) |
| Remote storage | `remote_storage/set\|sync` (G) | Skip |

Paid or limit notes: AI review creation and variation analysis are for supporters only (above). ConnorGo must not call `POST …/ai_reviews` for non-supporters or use `ai-analyze-variation` to get around that. Automated play (bot accounts, `bot_apikey`) stays out per CLAUDE.md.
# KGS (gokgs.com) — protocol audit

Adapter audited: `ts/packages/core/src/kgs.ts` (1329 lines, branch `claude/protocol-audit` @ 8c66ae1). Built features: `docs/server-features.md`.
Research only. Nothing under `ts/` or `connorgo/` was changed.

## 1. Sources used

None of the official JSON pages show a version or date. The server sends its version in the `HELLO` message at run time ([D]). All pages were fetched on 2026-12-03.

- [P] KGS JSON protocol summary: https://www.gokgs.com/json/protocol.html
- [U] Upstream messages: https://www.gokgs.com/json/upstream.html
- [D] Downstream messages: https://www.gokgs.com/json/downstream.html
- [T] Data types (game flags, proposal, rules, user, SGF events, score, roles): https://www.gokgs.com/json/dataTypes.html
- [IDX] JSON index and example client: https://www.gokgs.com/json/
- KGS help:
  - Game types and ranked limits: https://www.gokgs.com/help/gametypes.html
  - Playing and adjourning: https://www.gokgs.com/help/playing.html
  - Game window: https://www.gokgs.com/help/gameWin.html
  - Time systems: https://www.gokgs.com/help/timesystems.html
  - User info (rank graph): https://gokgs.com/help/userinfo.html
  - KGS Plus: https://www.gokgs.com/kgsPlus.jsp
- Open JSON client used to confirm behaviour: shinkgs.
  - https://github.com/jkk/shinkgs/blob/master/src/model/AppActions.js
  - https://github.com/jkk/shinkgs/blob/master/src/model/KgsClient.js
- Archive page `https://www.gokgs.com/gameArchives.jsp?user=…` returned only a "KGS Web Login" prompt when fetched without a session on 2026-12-03.
- Third-party, unofficial:
  - SGF URL pattern: WWW::GoKGS, https://metacpan.org/module/WWW::GoKGS
  - Rank-graph image URL: lifein19x19 thread https://lifein19x19.com/viewtopic.php?p=173490 and kgschart https://rdrr.io/cran/kgschart/man/download_graph.html

## 2. What ConnorGo does today vs the docs

Legend: **MATCHES**, **DIFFERS** (with file:line and the likely effect), **MISSING**.

### 2.1 Transport, login, logout

- **Access URL, long poll — MATCHES.**
  - Docs: POST sends upstream messages; GET fetches downstream; keep one GET open at all times; "GET requests will time out after 1 minute and return an empty object" ([P]).
  - Ours: POST at kgs.ts:389; the GET loop at kgs.ts:426-438 has a 90 s client timeout, which is safely above the server's 1 minute; an empty body is treated as `{}` (kgs.ts:429).
- **Cookies — MATCHES (implicit).**
  - [P] says nothing about cookies.
  - A per-adapter `HttpSession` with its own `CookieJar` carries the session cookie (session.ts:6-23). A fresh session is made per login (kgs.ts:420).
  - shinkgs sets `withCredentials = true` on both GET and POST, which confirms the session is cookie-based (KgsClient.js above).
- **LOGIN — MATCHES.**
  - Docs: `LOGIN {name, password, locale}` must be the first message; then GET; post nothing else until `LOGIN_SUCCESS` ([P], [U]).
  - Ours: kgs.ts:424, then the GET loop; other posts start only from the `LOGIN_SUCCESS` handler (kgs.ts:497-513).
- **HELLO — MISSING, harmless.** It is "always the first message" and carries the server version ([D]). We ignore it. It could be logged to make audits easier.
- **LOGIN_SUCCESS — MATCHES, partly used.**
  - Fields: `you`, `friends` (each `friendType`, `user`, `notes`), `subscriptions`, `roomCategoryChannelIds`, `rooms` ([D]).
  - We use only `you` and `rooms` with category `MAIN` (kgs.ts:498-501). `friends` is ignored (see presence, 2.12).
- **Login failures — DIFFERS.**
  - We handle `LOGIN_FAILED_NO_SUCH_USER` and `LOGIN_FAILED_BAD_PASSWORD` (kgs.ts:522-527).
  - `LOGIN_FAILED_KEEP_OUT {text}` (the account is banned or blocked, [D]) is not handled. The session then falls through to the normal back-off reconnect loop (kgs.ts:472-474), so a kept-out user keeps logging in every 5 s to 5 min.
  - Fix: treat it like a bad password, with no retry, and show `text`.
- **LOGOUT / RECONNECT — MATCHES.**
  - [D] on RECONNECT: "you should _not_ reconnect automatically when you get this."
  - We set `displaced` and wait for the user to take the account back (kgs.ts:528-535, 451-459).
  - A non-200 GET ends the session (kgs.ts:428), as [P] says ("non-200 … you are logged out").
- **Our LOGOUT — MATCHES** (kgs.ts:263, 272; no fields, [U]).

### 2.2 Keepalive and idle

- **WAKE_UP — MATCHES the message; DIFFERS in policy (check this).**
  - [U]: WAKE_UP "Reset our idle clock. Most commands do this, but if this command does nothing else."
  - [D]: IDLE_WARNING "You have not done anything in a long time, and will be disconnected in 10 minutes." The docs give no total idle limit.
  - Ours: a timer posts WAKE_UP every 240 s while connected, whether or not the person is doing anything (kgs.ts:425).
  - Effect: the account never shows as idle and is never disconnected for inactivity, even with the app in the background for days. That may conflict with the CLAUDE.md rule against working around server limits.
  - shinkgs sends no keepalive at all.
  - Better: send WAKE_UP only on real user activity (page in the foreground, or a live game), and handle `IDLE_WARNING` by waking only if a game is in progress.
- **IDLE_WARNING — MISSING.** It is not handled. Users get no "you'll be disconnected" notice.
- **GAME_TIME_EXPIRED — MATCHES.**
  - Downstream: a connection check; "you must immediately send GAME_TIME_EXPIRED back" ([D], [U]).
  - Ours: kgs.ts:656-657 echoes it with `channelId`.

### 2.3 Rooms and lists (needed to create challenges and find games)

- `ROOM_NAMES_REQUEST {rooms:[ids]}` then `ROOM_NAMES` — MATCHES ([U], [D]; kgs.ts:502, 536-542). We join the first MAIN room whose name contains "english".
- `GLOBAL_LIST_JOIN_REQUEST {list: CHALLENGES|ACTIVES|FANS}` — MATCHES for ACTIVES and CHALLENGES (kgs.ts:503-504).
- `GLOBAL_GAMES_JOIN {containerType, games}`, `GAME_LIST {games}` and `GAME_CONTAINER_REMOVE_GAME {gameId}` — MATCHES (kgs.ts:543-574).
- `FANS` is not used (see section 3).
- **Join refusals — DIFFERS.**
  - `KGS_JOIN_REFUSED` (kgs.ts:13) lists `JOIN_DENIED`, `CHANNEL_NO_SUCH` and `CHANNEL_NONEXISTANT`. None of these appears in [D].
  - The documented refusals are `PRIVATE_KEEP_OUT`, `CHANNEL_SUBSCRIBERS_ONLY`, `ARCHIVE_NONEXISTANT`, `DETAILS_NONEXISTANT`, plus `UNJOIN` and `CLOSE` ([D]).
  - `CHANNEL_SUBSCRIBERS_ONLY` is missing. A Plus-only channel, such as a lecture, would sit on "Loading" until the 12 s timeout.
  - The undocumented names are harmless.

### 2.4 Challenge create (our own open game or invitation)

- **CHALLENGE_CREATE — MATCHES.**
  - Docs: `{callbackKey, global, text (≤80), proposal}`, sent to a room channel ([U]).
  - Ours: kgs.ts:1214-1215, with `channelId = roomId` and text cut to 80. shinkgs sends the same shape (AppActions.js).
- **Proposal fields — MATCHES.**
  - [T]: `gameType`, `rules`, `nigiri`, the game flags (incl. `private`), and `players[{role, name (upstream) | user (downstream)}]`.
  - [T] rules: `size` 2–38; `rules` ∈ japanese/chinese/aga/new_zealand; `handicap` absent for 0, at most 9; `komi` a multiple of 0.5 in −100…100; `timeSystem` ∈ none/absolute/byo_yomi/canadian; `mainTime` and `byoYomiTime` ≤ 2147483; `byoYomiPeriods` and `byoYomiStones` ≤ 255.
  - `kgsProposal` clamps every one of these exactly (kgs.ts:103-131).
  - `upstream()` swaps `user` for `name` (kgs.ts:134-142), as [T] requires.
- **Canadian time — MISSING in create, DIFFERS in display.**
  - Create can only make byo-yomi, absolute or none (kgs.ts:112-118).
  - `clock()` ignores `stonesLeft` (kgs.ts:852-858). [D] lists `clocks.{role}.stonesLeft`. A Canadian game shows periods instead of stones left.
- **Ranked rules — MATCHES in part, with one BUG.**
  - [gametypes]: ranked needs "a 19×19 board", "the handicap must be six stones or less", and "Private games can not be ranked". `kgsProposal` enforces all three (kgs.ts:119).
  - **Bug:** `create_seek` sets `prop.private = true` for an invitation *after* `kgsProposal` has already decided `gameType` (kgs.ts:1208). An invite with `ranked: true` therefore sends a ranked *and* private proposal, which KGS refuses.
  - The same applies to every **rematch of a ranked game**: `rematch` passes `ranked: true` and `opponent` (kgs.ts:1294-1299).
  - Expected result: `CHALLENGE_CANT_PLAY_RANKED` or `CHALLENGE_NOT_CREATED`, or a silent free game (unverified which).
  - Fix: set `m.private = true` before calling `kgsProposal` when there is an opponent.
- **CHALLENGE_CREATED {callbackKey, game} — MATCHES** (kgs.ts:693-695).
- **CHALLENGE_NOT_CREATED and CHALLENGE_CANT_PLAY_RANKED — partly MATCHES.**
  - Both are handled as a generic "KGS refused" notice (kgs.ts:710-711).
  - `CANT_PLAY_RANKED` carries `field` (SIZE/HANDICAP/KOMI/TIME), `tooBig` and `limit` ([D]). Showing them would tell the person what to change.
- **"Naming a seat at creation drops the connection" — (unverified).** It is not in [U] or [T]. The workaround (kgs.ts:1205-1208) is a private game plus `CHANNEL_ADD_ACCESS {name}` (documented in [U]) plus a private message.
- `CANT_PLAY_TWICE {callbackKey}` (already in a game, [D]) — MISSING. It is not handled.

### 2.5 Challenge answer flow (accept a seek, a bot or an invite; answer people on our seek)

The documented sequence ([U], [D]) is:
1. The challenger sends JOIN_REQUEST and receives CHALLENGE_JOIN.
2. The challenger sends CHALLENGE_SUBMIT {proposal}.
3. The owner receives CHALLENGE_SUBMIT {user, proposal}.
4. The owner sends CHALLENGE_PROPOSAL {proposal} (owner only).
5. The challenger receives CHALLENGE_PROPOSAL and sends CHALLENGE_ACCEPT {proposal}.
6. Both receive CHALLENGE_FINAL {gameChannelId, proposal}.
7. If the owner declines instead, they send CHALLENGE_DECLINE {name} (owner only), and the challenger receives CHALLENGE_DECLINE.

- Challenger side — **MATCHES**: kgs.ts:1194 (join), 658-673 (submit with ourselves filled into the empty seat), 712-714 (accept), 715-718 (declined), 719-726 (final). shinkgs sends the proposal fields spread at the top level of the message, as we do.
- Owner side — **MATCHES**: kgs.ts:696-709 (on SUBMIT: propose, decline, or queue for the person to choose), 1246-1260.
- `CHALLENGE_RETRY` (the owner reopens the proposal for editing, [U]) — not used. That is fine.
- **Cancel — MATCHES (implicit).** `cancel_seek` sends `UNJOIN_REQUEST` on our challenge channel (kgs.ts:1239). [U] has no explicit challenge-delete message. The owner leaving closes it (unverified, but consistent with the challenge being a channel).
- Invitation decline does nothing (kgs.ts:1245). That is consistent: KGS has no invite object, and ours is a private message.

### 2.6 Automatch

- **AUTOMATCH_CREATE — MATCHES.**
  - Docs: `AUTOMATCH_CREATE` / `AUTOMATCH_SET_PREFS {maxHandicap, estiamtedRank, freeOk, rankedOk, robotOk, humanOk, blitzOk, fastOk, mediumOk, unrankedOk}`. The field is spelled `estiamtedRank`, and "1k is the highest allowed" ([U]).
  - Ours: kgs.ts:1262-1279 sends all ten fields, both spellings, and checks 30k–1k.
- `AUTOMATCH_CANCEL` — MATCHES (kgs.ts:1282).
- `AUTOMATCH_STATUS {enabled}` — MATCHES (kgs.ts:674-680).
- **AUTOMATCH_PREFS — MISSING.** The server sends the saved preferences ([D]). We could pre-fill the form, especially `estiamtedRank`, instead of defaulting to 20k (kgs.ts:1266).
- `GAME_PREP_STATUS {prepType: END|TOURNAMENT|AUTOMATCH, time}` — MISSING ([D]). An automatch game opens "paused in prepare mode" and we show nothing (unverified how long that lasts).

### 2.7 Joining games, rejoining after reconnect, adjourned games

- **JOIN_REQUEST on a game channel, then GAME_JOIN {users, sgfEvents, gameSummary, GAME_STATE fields} — MATCHES** (kgs.ts:1032, 575-601).
- `UNJOIN_REQUEST` when closing a watched game — MATCHES (kgs.ts:1079).
- **GAME_NOTIFY {game} — DIFFERS slightly.**
  - [D]: "When you are about to join a game but may not know about it … this will be sent first." That is, the server is about to join you itself.
  - We answer it with our own JOIN_REQUEST (kgs.ts:514-521). This is probably redundant and may produce `CHANNEL_ALREADY_JOINED` (harmless; unverified).
- **Rejoin after a new session — MATCHES the intent.** On LOGIN_SUCCESS we JOIN every game we were watching (kgs.ts:507-512), and we join games of ours found in ACTIVES or room lists (kgs.ts:770-779). The docs don't say whether a new session auto-joins your running games. GAME_NOTIFY suggests KGS does join them itself (unverified).
- **Resuming an adjourned game — DIFFERS, likely BUG.**
  - We post `{type: "LOAD_GAME", timestamp, channelId: roomId, private}` (kgs.ts:1061).
  - `LOAD_GAME` is **not a documented upstream type**. [U] documents **`ROOM_LOAD_GAME`** (a channel message: `private` optional, `timestamp`): "Load a saved game in a room."
  - shinkgs sends exactly `{type: "ROOM_LOAD_GAME", channelId, private, timestamp}` (AppActions.js).
  - Unless the server quietly accepts the short name (unverified), Resume from Home either gets an error status (post() would throw "KGS said …") or does nothing until the 12 s `KGS_NOT_LOADED` timeout.
  - Fix: rename to `ROOM_LOAD_GAME`. This is a TS-only path: `connorgo/kgs.py` has no LOAD_GAME.
- **LOAD_FAILED {gameSummary} — MISSING.** "An attempt to load a game from archives has failed" ([D]). Handling it would end the Resume wait at once with a real error.
- **GAME_STARTED {gameSummary} — MISSING.** "A game you played in has been started/loaded" ([D]). It is the documented signal for a loaded or resumed game, more robust than matching player names on the next GAME_JOIN (kgs.ts:591-599).
- **JOIN_GAME_BY_ID {timestamp} — not used.** It joins a game by its start timestamp ([U]; shinkgs uses it). It may be a simpler way to watch archived or loaded games (unverified for adjourned games).
- **The adjourned and paused flags — DIFFERS (unverified).**
  - [T] lists the game flags `over, adjourned, private, subscribers, event, uploaded, audio, paused, named, saved, global`. They are "usually used as fields in a message, with a boolean value".
  - Neither [T] nor [D] says a flag is *omitted* when false. Only the clock fields `paused` and `running` are documented as "if present" ([D]).
  - Our code treats a flag missing from a full GAME_STATE or GAME_JOIN as false (kgs.ts:735-739). It is probably right (play-tested), but it is not documented.
- **Archive scan for adjourned games — MATCHES.**
  - `JOIN_ARCHIVE_REQUEST {name}` then `ARCHIVE_JOIN {user, games[]}` / `ARCHIVE_NONEXISTANT` ([U], [D]; kgs.ts:289-300). Game summaries carry `inPlay`, and a missing `inPlay` means false ([T]).
  - Not handled: `ARCHIVE_GAMES_CHANGED` and `ARCHIVE_GAME_REMOVED`, which would keep the list live. We UNJOIN straight away instead, which is fine.
- **Help confirms adjourn-by-leaving.** "If you can't finish the game in one sitting, just leave the game." You can resume "where your opponent is not online and thus play correspondence go" ([playing]). There is no upstream "adjourn" or "resume/unpause" message in [U]. Leaving and reloading is the mechanism.

### 2.8 Moves, pass, resign

- `GAME_MOVE {loc: "PASS" | {x, y}}` — MATCHES (kgs.ts:1086, 1090; [U]; shinkgs is the same).
- `GAME_RESIGN {}` — MATCHES (kgs.ts:1093).
- **Confirmation of moves — MATCHES.** Moves arrive as `GAME_UPDATE {sgfEvents}` ([D]). The tree handles PROP_ADDED, PROP_REMOVED, PROP_CHANGED, PROP_GROUP_ADDED, PROP_GROUP_REMOVED, CHILD_ADDED and ACTIVATED (kgs.ts:35-63).
  - Not handled: `CHILDREN_REORDERED`, `POINTER_MOVED`, `TIMESTAMP` and the `SPEEX_*` audio events ([T]). These are harmless for games, but they matter for reviews and lectures.
- `GAME_LOOP_WARNING` (repeated position, Japanese rules only, [D]) — MISSING. It is cheap to show as a notice.

### 2.9 Undo

- `GAME_UNDO_REQUEST` / `GAME_UNDO_ACCEPT` upstream with no fields: "To reject an undo, simply ignore it" ([U]). Downstream `GAME_UNDO_REQUEST {role}` ([D]). **MATCHES** (kgs.ts:1102, 1112, 602-608).
- Our decline adds a polite chat line (kgs.ts:1121). KGS has no reject message, and shinkgs also sends nothing upstream.

### 2.10 Scoring

- `GAME_MARK_LIFE {alive, x, y}` and `GAME_SCORING_DONE {doneId}` ("using the ID from the latest GAME_STATE") — **MATCHES** (kgs.ts:1155, 1167; [U]; shinkgs is identical).
- Our stale-`doneId` guard (kgs.ts:1161-1166) goes further than the docs, in a good way.
- **Phase detection — DIFFERS (risk, unverified).**
  - `phase()` returns "finished" whenever `g.score` is set (kgs.ts:749).
  - `updateState` copies `score` from *any* GAME_STATE (kgs.ts:733, 740). [D] lists `score`, `whiteScore` and `blackScore` among the GAME_STATE fields.
  - If KGS sends a tentative `score` during stone removal, the game would show as finished before both players press Done. It works in play tests, so KGS likely sends only `whiteScore`/`blackScore` during scoring, but this is not documented.
  - Safer: only `GAME_OVER` or the `over` flag means finished.
- **Score strings — DIFFERS slightly.**
  - [T] score values: a number (positive means Black won), or `UNKNOWN`, `UNFINISHED`, `NO_RESULT`, `B+RESIGN`, `W+RESIGN`, `B+FORFEIT`, `W+FORFEIT`, `B+TIME`, `W+TIME`.
  - `norm()` maps only the `+` forms (kgs.ts:888-893). `NO_RESULT`, `UNKNOWN` and `UNFINISHED` give `outcome: null` but still the "finished" phase.
  - `history()` turns them into "No_Result"-style text through `pyTitle` (kgs.ts:326). Cosmetic.

### 2.11 Timeouts, add time, rematch

- Losing on time comes as the score `B+TIME` / `W+TIME` ([T]) — handled (kgs.ts:892).
- Our `GAME_TIME_EXPIRED` echo matches (2.2).
- `GAME_ADD_TIME {role, time (float seconds)}`, "Add time to your opponent's clock" ([U]) — **MATCHES**. The role is the opponent's (kgs.ts:1145-1148); seconds are capped at 1–3600 on our side.
- **Rematch:** there is no protocol message ([U]). Ours is a new private challenge plus an invite (kgs.ts:1286-1300). See the **ranked+private bug** in 2.4.

### 2.12 Chat, private messages, presence

- **Game chat — MATCHES.**
  - Upstream `CHAT {text ≤1000}` ([U]; kgs.ts:1139, text cut to 1000).
  - Downstream `CHAT`, `ANNOUNCE` and `MODERATED_CHAT {user, text}` ([D]; kgs.ts:609-615).
  - We also read players' chat out of the SGF `COMMENT` property (kgs.ts:797-817). That behaviour comes from play tests and is **not documented** in [D], [T] or [gameWin]; (unverified) from docs.
  - [gameWin]: "Players are not able to see the comments made by observers except in Teaching games."
  - `ANNOUNCE_TO_PLAYERS` appears only in [U], not as a downstream type. Matching it (kgs.ts:609) is harmless.
- **Private conversations — MATCHES, with two gaps.**
  - `CONVO_REQUEST {callbackKey, name}`, then `CONVO_JOIN {callbackKey?, user}`, `CONVO_NO_SUCH_USER {callbackKey}` or `CONVO_NO_CHATS` ([U], [D]; kgs.ts:964-984).
  - (a) The wait doesn't check `callbackKey` (kgs.ts:967-973). A conversation someone else opens with us at the same moment could be taken as ours.
  - (b) `CONVO_NO_CHATS` is "The other person in this convo does not want to talk" ([D]). It is a convo-channel message, not a direct reply to CONVO_REQUEST, so it may arrive after CONVO_JOIN and be missed (unverified).
- **Offline users and mailbox — MISSING.**
  - [U] `MESSAGE_CREATE {callbackKey, name, text ≤1000}` leaves a message in another user's mailbox. The replies are `MESSAGE_CREATE_SUCCESS`, `_NO_USER`, `_FULL`, and `_CONNECTED` (the recipient is online, "so a convo is created instead") ([D]).
  - [D] `MESSAGES {messages[{time, user, text}]}` is the user's own mailbox. We never read it, so **messages left for the user are silently lost** in ConnorGo.
  - `MESSAGE_DELETE` clears them.
- **Presence — MISSING.**
  - `USER_UPDATE {user}` ("a user's flags have changed"), the LOGIN_SUCCESS `friends` list, `FRIEND_ADD` / `FRIEND_REMOVE {friendType: buddy|censored|fan, name, text}` and the `FRIEND_*_SUCCESS` replies are all unused ([U], [D]).
  - User flags give online status (`c`), `s` sleeping, `p` playing, `m` mobile, `r` robot and `=` can play ranked ([T]).
- **Bot detection — DIFFERS (minor).**
  - `isBot` uses `authLevel === "robot_ranked"`, the `r` flag, or "bot" in the name (kgs.ts:83-86).
  - [T] defines `r` as robot. The name test is a heuristic and also catches humans with "bot" in their name.

### 2.13 Watching

- **Global list — MATCHES.** `GLOBAL_LIST_JOIN_REQUEST ACTIVES` feeds the list (kgs.ts:1307-1328). Watching is JOIN_REQUEST and UNJOIN_REQUEST.
  - Game-channel fields used: `gameType`, `players`, `moveNum`, `name`, the `event` flag, `over`, and `size`/`handicap` from the rules fields ([T]: "Handicap and komi come through the rules fields, which are absent for challenge games").
  - Game types we show: ranked, free, tournament, rengo, teaching and simul. Demonstration and review are left out; see section 3.

### 2.14 Profile and history

- `profile()` links to `https://www.gokgs.com/gameArchives.jsp?user=…` (kgs.ts:354). That page now shows a **KGS Web Login** prompt to anonymous visitors (fetched 2026-12-03). The link only works for people already logged in to the KGS website.
- `historyGame()` builds `https://files.gokgs.com/games/Y/M/D/white-black[-n].sgf` (kgs.ts:364-377). Only third-party scrapers document this pattern (WWW::GoKGS, above), and it relies on `revision` matching the `-n` suffix: (unverified). [T] defines `revision` only as a summary field.

## 3. Features not used yet

| Feature | Exact messages ([U]/[D]/[T]) | Value for a multi-server mobile client |
|---|---|---|
| Player profiles | `DETAILS_JOIN_REQUEST {name}` → `DETAILS_JOIN {user, personalName, personalInfo, lastOn, regStartDate, locale, …}`, `DETAILS_UPDATE`, `DETAILS_NONEXISTANT`; edit own via `DETAILS_CHANGE` | **Worth it**: an opponent card (name, rank, last on) to match the other servers. Read-only is enough. |
| Rank graph | `DETAILS_RANK_GRAPH_REQUEST` (on the details channel) → `DETAILS_RANK_GRAPH {rankData}`, one value per day, "30k is 0..99, 29k is 100..199", 0x7fff = no rank | **Worth it**: draw it natively from `rankData`. Avoid the undocumented image `gokgs.com/servlet/graph/<user>-en_US.png` (forum-sourced; unverified). |
| Game archive (others') | `JOIN_ARCHIVE_REQUEST {name}` → `ARCHIVE_JOIN`, `ARCHIVE_GAMES_CHANGED`, `ARCHIVE_GAME_REMOVED` | **Worth it**: look up an opponent's recent games. Already used for our own account. |
| Tag archive / tags | `JOIN_TAG_ARCHIVE_REQUEST {name}` → `TAG_ARCHIVE_JOIN`; `TAG_GAME {gameTimestamp, text≤50}`; `FETCH_TAGS` → `FETCH_TAGS_RESULT` | **Skip**: niche ([help: taggedgames.html](https://www.gokgs.com/help/taggedgames.html)). |
| Friends / fans / censored | `FRIEND_ADD`/`FRIEND_REMOVE {callbackKey, friendType: buddy\|censored\|fan, name, text}` → `FRIEND_ADD_SUCCESS`, `FRIEND_REMOVE_SUCCESS`, `FRIEND_CHANGE_NO_USER`; the list arrives in `LOGIN_SUCCESS.friends` | **Worth it**: buddies online (with `USER_UPDATE`) and a **censor/block** list (a safety feature). |
| Fans' games list | `GLOBAL_LIST_JOIN_REQUEST {list: "FANS"}` → `GLOBAL_GAMES_JOIN containerType FANS` | **Worth it**: "games by players you follow" in Watch at almost no cost. |
| Presence | `USER_UPDATE {user}`; `USER_ADDED`/`USER_REMOVED` in channels; flags `c s p m r =` ([T]) | **Maybe**: only useful together with friends. |
| Rooms | `ROOM_NAMES_REQUEST`, `ROOM_DESC_REQUEST` → `ROOM_DESC`, `ROOM_JOIN {games, users}`, `ROOM_CAT_COUNTERS`, `CREATE_ROOM_REQUEST`, `ROOM_EDIT` | **Maybe**: room chat is KGS's social core but has no equivalent on most other servers. Letting the person pick their room (e.g. a language room) is cheap. Skip creating rooms. |
| Playbacks (recorded lectures) | `REQUEST_PLAYBACK_LIST {start, end}` → `PLAYBACK_ADD {playbacks[{dateStamp, subscribersOnly, gameSummary}]}`; `START_PLAYBACK {playbackTimestamp}` → `PLAYBACK_SETUP`/`PLAYBACK_JOIN`/`PLAYBACK_DATA`; `PLAYBACK_SET {position, speed}` | **Skip**: lectures are KGS Plus ([kgsPlus.jsp](https://www.gokgs.com/kgsPlus.jsp)), with SPEEX audio. Never show `subscribersOnly` items to non-subscribers. |
| Demo / review games | `GAME_START_REVIEW` → `GAME_REVIEW {originalId, review}`; `ROOM_CLONE_GAME {gameChannelId}`; edits via `KGS_SGF_CHANGE {sgfEvents}`; `GAME_SET_ROLES`; `GAME_EDITOR_LEFT` | **Maybe**: a post-game review with the opponent is valued, but needs a full SGF editor (variations, `CHILDREN_REORDERED`, markup). Watching existing demos/reviews needs only a viewer: **worth it** to stop filtering out `demonstration`/`review` in the watch list (kgs.ts:1311). |
| Teaching games | `gameType: "teaching"` in the proposal ([T]); white may stop, annotate and restart ([gametypes]) | **Maybe**: creating one is one enum. Playing it needs the review editor. |
| Simul | `gameType: "simul"`; black players carry their own `handicap`/`komi` ([T]) | **Skip** to create. Watching is already allowed. |
| Rengo | `gameType: "rengo"`, roles `white_2`, `black_2` ([T]) | **Skip** to play (4-seat challenge flow). Watching works, but `meRole` ignores `_2` roles (kgs.ts:828). |
| Tournaments | `TOURN_NOTIFY {gameChannelId, roomChannelId, clocksStarted}`; `GAME_PREP_STATUS prepType TOURNAMENT`; game flag `event` | **Worth it (small)**: handle `TOURN_NOTIFY` so a KGS tournament game a ConnorGo user is paired into opens instead of being missed. Registration happens on the website ([help: tournaments.html](https://www.gokgs.com/help/tournaments.html)). |
| Automatch preferences | `AUTOMATCH_SET_PREFS` (same fields as CREATE); `AUTOMATCH_PREFS` downstream | **Worth it**: pre-fill the saved rank and speeds. |
| Leave a message for offline users | `MESSAGE_CREATE`, `MESSAGES`, `MESSAGE_DELETE` (see 2.12) | **Worth it**: incoming mailbox messages are currently lost. |
| User search | No "search users" message in [U]. Nearest: `DETAILS_JOIN_REQUEST {name}` (exact name) → `DETAILS_NONEXISTANT` | **Maybe**: "find player by exact name" through DETAILS. No fuzzy search exists. |
| Rank changes | No push message. Rank comes in `user.rank` (in `USER_UPDATE`, `LOGIN_SUCCESS.you`) and `DETAILS_RANK_GRAPH` | **Maybe**: refresh our rank from `USER_UPDATE` for ourselves (currently set only at login, kgs.ts:499). |
| Time systems | `canadian` with `byoYomiStones`, `stonesLeft` ([T], [D], [timesystems]) | **Worth it (small)**: display Canadian clocks correctly. Creating them is optional. |
| Handicap / komi | Full range already supported (kgs.ts:104-109) | Done. Only the ranked+private bug remains. |
| Audio | `GAME_AUDIO`, `CHANNEL_AUDIO`, `SPEEX_*` SGF events | **Skip**. |
| Avatars | `AVATAR_REQUEST {name}` → `AVATAR {imageData}` (base64 JPEG); user flag `a` | **Maybe**: nice on the opponent card, cheap. |
| Moderated chat / chat mode | `SET_CHAT_MODE`, `GAME_SET_ALLOW_CHAT`, `MODERATED_COMMENT` | **Skip** (teacher tools). |
| Server stats | `REQUEST_SERVER_STATS` → `SERVER_STATS` | **Skip**. |
| Sync barrier | `SYNC_REQUEST {callbackKey}` → `SYNC` | **Maybe**: a clean way to know earlier posts were processed, e.g. after a rejoin. |
| Game list flags | `GAME_LIST_ENTRY_SET_FLAGS` | **Skip**. |
| Client-side SGF events | Event types `PROP_ADDED`, `PROP_REMOVED`, `PROP_CHANGED`, `PROP_GROUP_ADDED`, `PROP_GROUP_REMOVED`, `CHILD_ADDED`, `CHILDREN_REORDERED`, `ACTIVATED`, `POINTER_MOVED`, `TIMESTAMP`, `SPEEX_*`; props incl. `TERRITORY`, `DEAD`, `TIMELEFT`, `RESULT`, `PHANTOMCLEAR`, `DONESCORING`, markup ([T]) | **Maybe**: use `TERRITORY` for scoring overlays and `TIMELEFT` per move in replays. Handle `CHILDREN_REORDERED` before any review/demo work. |
| KGS Plus-only | `subscriptions` in LOGIN_SUCCESS, `SUBSCRIPTION_UPDATE`, `SUBSCRIPTION_LOW`, `CHANNEL_SUBSCRIBERS_ONLY`, flag `*`, game flag `subscribers` | **Do NOT work around.** Only handle `CHANNEL_SUBSCRIBERS_ONLY` as a clear "KGS Plus only" refusal. |
| Guests / register | `LOGIN` with a guest name; `REGISTER` | **Skip**. The adapter header says there is no JSON guest access; leave it. |

## 4. Bugs and fixes, most important first

1. **Resume uses the undocumented `LOAD_GAME`** (kgs.ts:1061). The documented message is `ROOM_LOAD_GAME` ([U], shinkgs). Also handle `LOAD_FAILED` and `GAME_STARTED`.
2. **Ranked + private** for invitations and rematches of ranked games (kgs.ts:1208, 1297). KGS: "Private games can not be ranked" ([gametypes]).
3. **Mailbox `MESSAGES` ignored.** Messages left for the user are lost. `MESSAGE_CREATE` is not offered for offline recipients.
4. **WAKE_UP every 4 min regardless of activity** (kgs.ts:425). It defeats KGS's idle disconnect. Tie it to real activity and handle `IDLE_WARNING` (policy question under CLAUDE.md).
5. **`LOGIN_FAILED_KEEP_OUT` not handled.** It leads to a reconnect loop against a ban.
6. **Any GAME_STATE `score` means "finished"** (kgs.ts:749). It should rely on `GAME_OVER` or the `over` flag (unverified risk).
7. **Small gaps:**
   - Canadian `stonesLeft` is not shown (kgs.ts:852).
   - `CHANNEL_SUBSCRIBERS_ONLY` is missing from the join refusals (kgs.ts:13).
   - The CONVO wait ignores `callbackKey` (kgs.ts:967).
   - `CHALLENGE_CANT_PLAY_RANKED.field` is not shown.
   - `CANT_PLAY_TWICE`, `GAME_LOOP_WARNING`, `GAME_PREP_STATUS`, `TOURN_NOTIFY` and `AUTOMATCH_PREFS` are unhandled.
# IGS / Pandanet (igs.joyjoy.net:6969) — protocol audit

Adapter audited: `ts/packages/core/src/igs.ts` (956 lines, branch `claude/protocol-audit` at 8c66ae1), Python reference
`connorgo/igs.py`, and what was observed in play tests (`docs/server-features.md` lines 172-176, 183).
Research only; nothing under `ts/` or `connorgo/` was changed.

## 1. Sources used

IGS has no published protocol specification. The best primary sources are an open IGS client (qGo), the help files
of NNGS (a server cloned from IGS's protocol), and Pandanet's own help pages.

| # | Source | URL / pin |
|---|---|---|
| Q | qGo, `src/network/igsconnection.cpp` (IGS client in C++/Qt; latest commit 2018-04-13) | https://github.com/pzorin/qgo/blob/2a4212d473372bb531fdc5c919a20dd96819f9b0/src/network/igsconnection.cpp |
| N | NNGS 1.1.22 fork, English help files `data/help/en/*` (commit 676419a, 2012-10-21) | https://github.com/matsu911/nngs/tree/676419a6aa85da2fa50edc05da9bf958a6cbf088/data/help/en |
| N2 | NNGS, UEC Cup fork (a cross-check; commit 6b5037b, 2022-11-03) | https://github.com/yssaya/nngs_uec/tree/6b5037b742ae1e12db21ee371e1d37dc9d4a2e8f |
| G1 | glGo manual, Handicap games (`match` vs `nmatch`, `handicap 4`) | https://pandanet.co.jp/English/glgo/manual/ch04s05.html |
| G2 | glGo manual, Time systems (Pandanet/Canadian and byo-yomi) | https://www.pandanet.co.jp/English/glgo/manual/ch04s04.html |
| P1 | Pandanet IWAG 2000 rules, how to start games (`komi 5.5`, `handi #` in the telnet window) | https://pandanet.co.jp/event/iwag2000/e/rule-m.htm |
| P2 | Pandanet FAQ: adjourn for admin review, 5-minute reconnect, 3 disconnections = loss | https://pandanet-igs.com/communities/pandanet/11 |
| P3 | PandaIGS, Match configuration (PandaNet / Byoyomi styles, handicap and colour in the dialog) | https://www.pandanet.co.jp/English/pandaigs/pandaigs5.html |
| P4 | PandaEgg "Central Command" (type `help` in the telnet window; some commands are disabled there) | https://www.pandanet.co.jp/English/panda/8commandc.html |
| L1 | Life in 19x19: continuing adjourned IGS games (`stored`, then `load`) | https://lifein19x19.com/viewtopic.php?p=144315 |
| U1 | rec.games.go: IGS `undoplease` help (already cited in server-features.md) | https://groups.google.com/g/rec.games.go/c/ndgqGka6tNA |

qGo was read through raw.githubusercontent.com at the same commit. WebFetch gives no line numbers, so qGo references
below name the **function** (`handle_info`, `sendMatchRequest`, …) rather than a line. The NNGS help files describe
NNGS, not IGS itself. Where IGS behaves differently (for example, `adjourn` is disabled on IGS), that is noted.

## 2. The IGS line protocol

Turn on client mode and every line starts with a numeric code. qGo's `handleMessage()` dispatch table [Q] is the
most complete list available:

| Code | qGo handler | Meaning / example |
|---|---|---|
| 1 | `handle_prompt` | prompt `1 5` (or `1 1` while asking for the password). It ends each command's output |
| 2 | `handle_beep` | bell |
| 4 | `handle_down` | server going down |
| 5 | `handle_error` | error text (qGo also parses `request:` nmatch errors here) |
| 7 | `handle_games` | game list: `[##] white [rk] vs. black [rk] (Move size H Komi BY FR) (###)` [N games] |
| 8 | `handle_file` | file/help text |
| 9 | `handle_info` | general info: match offers, undo declines, adjourn, results, stats lines, addtime |
| 11 | `handle_kibitz` | `Kibitz name [N]:` header line, then the text line |
| 14 | `handle_messages` | offline messages |
| 15 | `handle_move` | `15 Game 43 I: W (capt secs stones) vs B (...)` header; `15 n(B): Q16` moves; `15 TIME:21:name(W): ...`; `GAMERPROPS` |
| 19 | `handle_say` | `19 *name*: text` (opponent's `say`) |
| 20 | `handle_score_m` | `20 W (W:O): 4.5 to B (B:#): 4.0` final count |
| 21 | `handle_shout` | `{name [rk] has connected.}`, `{Game N: … }` results, `{Match …}` (all suppressed by `toggle quiet`) |
| 22 | `handle_status` | board status dump (after `status`/scoring) |
| 23 | `handle_stored` | `stored` list (qGo: TODO, only logged) |
| 24 | `handle_tell` | `24 *name*: text` tells; `24 *SYSTEM*: X requests undo.`, `… canceled … match request` |
| 25 | `handle_thist` | (unverified: probably the "thist" / time-history list) |
| 27 | `handle_who` | `who` rows, two players per line split by `|`, fixed columns: info(4-5) obs(6-8) play(11-13) name(15-25) idle rank |
| 28 | `handle_undo` | `28 name undid the last move (Q16)`; observers get `28 Undo in game N: …` |
| 32 | `handle_yell` | channel ("yell") messages |
| 36 | `handle_automatch` | an incoming match request with its time conditions (`… minutes …`, 19x19/13x13/9x9) |
| 39 | `handle_serverinfo` | server info |
| 40 | `handle_dot` | (unverified) |
| 42 | `handle_userlist` | `userlist` (newer who format; qGo has it disabled) |
| 49 | `handle_removed` | `49 Game N name is removing @ C3` while scoring |
| 51 | `handle_ingamesay` | `51 Say in game N` (comes before the matching 19 line) |
| 53 | `handle_adjourndeclined` | `… adjournment is declined` |
| 56 | `handle_review` | review-board protocol (`CREATE`, `OWNER`, `NODE`, …; qGo's code for it is `#ifdef FIXME`, so it does nothing) |
| 63 | `handle_seek` | automatch: `CONFIG_LIST_START`, `CONFIG_LIST n main period stones`, `ENTRY_LIST_START`, `ENTRY_LIST name …`, `OPPONENT_FOUND name`, `ENTRY_CANCEL`, `ERROR` |

**Session setup in qGo** (`handlePassword`, `onAuthenticationNegotiated`, `onReady`) [Q]:
`Login:` → user name; `Password:` **or `1 1`** → password; `toggle client on`; `id qGov<version>`; then for
registered accounts `toggle newundo on`, `toggle nmatch on`, `toggle seek on`, `toggle newrating`,
`seek config_list`; then `room`, `channels`. Keepalive: `ayt` every 600 s. qGo has `toggle quiet on` **commented out**.

**Toggles** (NNGS `toggle` help [N toggle]; IGS has more): `client` (numeric codes), `open` (accept match
requests), `looking` (`!` in `who`), `kibitz`, `shout`, `gshout`, `bell`, `private`, `verbose` (ASCII boards),
`pinform`/`ginform` (log-on and game-start notices), `tell`. IGS-only toggles that qGo uses: `newundo`, `nmatch`,
`seek`, `newrating`. `quiet` is IGS-only too; qGo reacts to `Set quiet to be` in `handle_info`.

**Seek (automatch) protocol** [Q `sendSeek`, `sendSeekCancel`, `handle_seek`]:
1. `toggle seek on`, then `seek config_list` → `63 CONFIG_LIST_START`, then one `63 CONFIG_LIST <n> <main> <period> <stones>`
   per time setting the server offers.
2. `seek entry <config n> 19 <strength_wished…>`. qGo's comment gives the example `seek entry 1 19 5 3 0`. The
   meaning of the trailing fields is (unverified); qGo hard-codes size 19.
3. `63 ENTRY_LIST …` shows who else is seeking. `63 OPPONENT_FOUND <name>` = paired; the game then starts as a
   normal match (15 header).
4. `seek entry_cancel` → `63 ENTRY_CANCEL`. `63 ERROR …` = refused.

**nmatch** (newer match command, supported by PandaEgg/glGo/qGo [G1], [Q `sendMatchRequest`]):
`nmatch <opp> <B|W|N> <handicap> <size> <main secs> <period secs> <stones> 0 0 0`. `N` = nigiri. Times are in
**seconds**, unlike `match`, which takes minutes. The trailing `0 0 0` is (unverified). Incoming offers read
`Use <nmatch …> or <decline name>`. qGo assumes byo-yomi when the period is under 300 s and Canadian otherwise.
Legacy `match <opp> <B|W> <size> <main min> <byo min>` [N match].

## 3. What ConnorGo does vs IGS/client behaviour

### Login and session
- **Login, guest, `1 1` password prompt** — MATCHES qGo (`igs.ts:209-233`).
  - Credentials go out as UTF-8 (`:213,217`). The Python version sends `.encode()` = UTF-8 too.
- **`toggle client true`** (`:249`) — MATCHES (qGo sends `on`; NNGS accepts on/true).
- **`toggle quiet true`** (`:250`) — DIFFERS from qGo, which leaves quiet off.
  - It suppresses the 21 `{Game N: …}` result shouts. The adapter works around that with the `9 X has resigned` and
    `20` lines (`:405-443`). Deliberate, but it also costs log-on notices that presence could use.
- **`toggle newundo on`** (`:252`) — MATCHES qGo.
- **`toggle open` / `looking`** (`:255-257`, `:744-756`) — MATCHES the NNGS toggle semantics [N toggle].
- **No `id` command** — MISSING, minor. qGo announces itself with `id qGov…`. Sending `id ConnorGo <version>` is
  probably harmless and polite (unverified whether IGS uses it).
- **Keepalive `ayt` every 240 s** (`:265`) — MATCHES qGo (600 s). 240 s is fine.

### Reconnect and game rejoin
- Pandanet: "reconnect within 5 minutes, otherwise the game is lost by forfeit"; three disconnections in one game
  count as a resignation [P2].
- **DIFFERS / likely bug**: the reconnect backoff is 5→10→20→40→80→160→300 s (`:236, :291-292`).
  - Five failed attempts add up to 155 s and the next one comes at 315 s, past the 5-minute window [P2].
  - While one of `this.mine` is still playing, the backoff should stay short (say ≤15 s).
- **After a reconnect** the adapter just sends `observe <g>` for everything in `watching`, own games included
  (`:264`).
  - It doesn't re-request `moves <g>` for its own games.
  - qGo restores its own games by sending `stats <me>` / `moves` when a `{Game … @ …}` line or a 15 header arrives
    [Q `handle_shout`, `handle_move`].
  - DIFFERS: `observe` on your own game is (unverified) refused or toggled. The board resyncs only when the next 15
    header arrives (`:354-358` → `fetchInfo`).
  - If it is our turn, nothing arrives, so an app restart leaves the game invisible until the opponent moves.
    MISSING: on login, find our own game number (the `who` playing column, as `presence` already parses at
    `:890-893`, or `stats <me>`) and `fetchInfo` it.
- **Adjourned-game `load`** — MISSING.
  - A disconnect beyond the grace period can leave an adjourned game. Players continue it with `stored <me>` →
    `load <game>` [L1], [N load, N stored].
  - Stored games are deleted after 10 days unless loaded or touched [N stored].
  - Worth adding a "Continue game" entry, as GoPanda has [L1].

### Matches
- **Create `match <opp> <B|W> <size> <min> <byo>`** (`:855-863`, rematch `:832-843`) — MATCHES the legacy syntax
  [N match], [Q].
  - Byo-yomi is fixed at 10 min (Canadian, 25 stones per period [G2]); main time comes from the presets
    blitz=1/live_fast=5/live=10/corr=30 min.
- **Accept an incoming offer** — MATCHES qGo: it re-sends the `match …` command the server put in
  `Use <match …> or <decline name>` (`:23-35, :506-513, :865-867`).
  - DIFFERS: an `nmatch` offer from a PandaEgg/glGo/GoPanda user reads `Use <nmatch …>`. `matchRequest()` only
    looks for `Use <match `, so such offers are silently dropped (likely bug once `toggle nmatch` is on; without it,
    IGS (unverified) converts or blocks them).
- **Decline** `decline <name>` (`:875`) — MATCHES [N match], [Q].
- **Withdraw our own offer** — MISSING. qGo doesn't implement it either (FIXME).
  - IGS sends `9 … withdraws the match offer` and `9 … declines your request for a match` [Q `handle_info`].
  - Neither is parsed, so a withdrawn incoming request stays in `requests` until accepting it fails, and our own
    declined challenge leaves a stale `offered` entry. The command name to withdraw is (unverified); probably
    `withdraw <name>`.
- **`9 Creating match [N] with X.`** / **`9 Match [N] with X in … accepted`** (`:514-535`) — MATCHES the strings qGo
  recognises (qGo ignores them).
- **Why handicap/komi are refused.** The play test saw "Handicap and komi are disable".
  - In legacy `match` games, IGS sets handicap after the game starts: Black's first move places the stones, or a
    player types `handicap N` [G1]. Komi is `komi X`, typed by both players before the first move [P1], [N komi].
  - IGS defaults: 5.5 between equal ranks, otherwise 0.5 with handicap by rank difference [P1].
  - The refusal most likely means these legacy commands are switched off for rated, rank-handicapped games, where
    IGS assigns handicap/komi by rank (observed: "IGS gives handicap by rank on 19x19", and the weaker player gets
    Black) (unverified cause).
  - The supported way to choose handicap or nigiri is **`nmatch`** with its `<handicap>` field and `N` colour
    [G1], [Q].
- **Rematch** (`:832-843`) — IGS has no rematch command; sending a new `match` is what qGo would do too. MATCHES.

### Automatch
- ConnorGo's "create seek" only sets `toggle looking true` (`:907-910`). This is not IGS automatch.
- MISSING: the real `seek` protocol (`toggle seek on`, `seek config_list`, `seek entry n 19 …`, 63 lines,
  `seek entry_cancel`) [Q].
- Worth it: this is IGS's equivalent of OGS/KGS automatch, and qGo shows the full flow. The meaning of the
  strength fields still needs a live capture.

### Moves, passes, scoring
- **Moves `Q16` / `pass`**, with ` <gid>` appended only when we play more than one game (`:779-783`).
  - qGo always appends the game id to coordinates, and never to pass/resign/done/undo [Q `sendMove`].
  - MATCHES for coordinates. `pass <gid>`, `resign <gid>` and `done <gid>` (`:782, :788`) are (unverified): qGo
    never sends a game number with them.
- **Header parse** `15 Game N I: W (capt secs stones) vs B (…)` (`:17, :344-360`) — MATCHES qGo's example.
- **`15 TIME:` lines** are not parsed, so clocks refresh only at each header (minor; qGo uses them).
- **Observed-game undo** — DIFFERS / likely bug.
  - Observers get `28 Undo in game N: …` [Q `handle_undo`]. The adapter only handles `28 <name> undid the last move`
    in its own games (`:469-481`).
  - So a watched board keeps the undone stone. The replacement move has the same number, so `isNew` is false
    (`:366-369`) and it is never broadcast. The watched board stays wrong until it is reopened.
- **Scoring**: `9 You can check your score …` → stone removal (`:394-404`); `49 Game N X is removing @ C3`
  (`:382-393`); `done` (`:785-789`); `20 W (W:O): ws to B (B:#): bs` → result (`:430-443`).
  - All MATCH qGo's patterns. To dispute, undo the marking (`undo` during scoring) [N match].
  - `reject_score` tells the user to toggle stones instead (`:791-792`). Acceptable.
- **Resign / timeout**: `9 X has resigned the game` / `has run out of time` (`:406-417`) — MATCHES qGo.
  - qGo also matches `forfeits on` and `lost by` result forms, which the adapter ignores (unverified whether players
    see them with quiet on).
- **Adjourn result mis-read** — likely bug (unverified wording).
  - `RESULT = /^9 \{Game N: W vs B : (.+)\}/` (`:20, :418-428`) treats any `{Game …}` line as the end of the game.
  - qGo treats `… adjourned.` / `has adjourned` as an adjournment, not a result [Q `handle_info`, `handle_shout`].
  - An adjourned own game would show as "finished" with outcome "has adjourned.". Skip lines containing "adjourn".

### Undo
- `undoplease` / `undo` / `noundo` (`:793-813`); incoming `24 *SYSTEM*: X requests undo.` (`:459-468`); `9 X declines
  undo.` (`:482-494`) — MATCHES qGo [Q `handle_tell`, `handle_info`] and the IGS help [U1].
- NNGS `undo [n]` with a count works only in teaching games [N undo].

### Adjourn
- Not offered by the adapter. The server answered "That command is currently disabled" in the play test.
- Pandanet replaced player-to-player adjourn with "adjourn questionable games … reviewed by an administrator" in
  GoPanda2's tools menu [P2]. PandaEgg also notes that some commands are disabled in its telnet window [P4]. So the
  telnet `adjourn` is disabled by policy, not a protocol mistake.
- qGo still has `adjourn` / `decline adjourn` and parses `Use adjourn to`, `been adjourned`, `53 … adjournment is
  declined` [Q], all of which are moot today.
- What remains reachable is `load` for games the server adjourned itself (for example, after a disconnect) [L1].

### Chat, PMs, character set
- **`say <text>`** (`:814-824`) — MATCHES qGo. `51 Say in game N` + `19 *name*: text` (`:444-452`) MATCHES qGo's
  codes. `say` carries no game id, so with two games going it is ambiguous (as in qGo).
- **`tell <name> <text>`** (`:900-906`), incoming `24 *name*:` (`:453-458`) — MATCHES qGo. qGo also accepts the
  NNGS form `-->`.
- **Kibitz** (observers' chat) — MISSING: we neither send `kibitz <gid> <text>` nor parse `11` lines [Q], [N kibitz].
- **Encoding: DIFFERS, security-relevant bug.**
  - `latin1.encode` (`util.ts:248`) maps each UTF-16 unit with `& 0xff`. Characters above U+00FF are not rejected
    but turned into an arbitrary byte.
  - **U+010A becomes 0x0A (LF) and U+010D becomes 0x0D (CR)**. Neither is removed by the chat filter
    (`/[\r\n]+/`, `:816`) or the PM filter (`/\s+/`, `:901`).
  - So `say hiĊresign` would send `say hi` and then a separate `resign` line. The same trick injects any
    command. This also breaks the `guard`/origin assumption that page input can't drive arbitrary server commands.
  - The Python reference uses `.encode("latin-1")` (`igs.py:184`), which **throws** on such characters instead.
    This is also a behaviour mismatch between the two versions.
  - Fix: refuse or replace any code unit > 0xFF (or < 0x20) before writing.
  - Separately, which charset IGS uses for non-ASCII chat is (unverified). qGo uses the locale codec on send and
    has a "codec warning" dialog (`codecwarndialog.cpp`). Japanese users likely send Shift-JIS/EUC (unverified), and
    we show those as Latin-1 mojibake.

### Presence and players
- **`who`** parsed by splitting on whitespace (`:708-725`, `:881-899`). qGo uses fixed column offsets [Q
  `handle_who`].
  - Splitting works for most rows, but the info field can be blank. The code then guesses from `parts.length >= 6`
    (`:716`). Fixed columns would be sturdier.
  - Flags: `!` looking/open, `X` not accepting, `Q` quiet, `S` shouts off [N who]. MATCHES the use of `X` and `!`.
- **`who` filters** (`o` open, `f` free, `l` looking, `r` rated [N who]) — not used. `who o` (or `who l`) would cut
  the transfer behind `loadPlayers` (unverified on IGS).

### Watching
- **`observe N`** (`:765-772`), **`unobserve N`** (`:773-778`) — MATCHES qGo. NNGS `observe` toggles; IGS also has
  `unobserve` [Q].
- Game list `games` (`:917-933`) — MATCHES the 7-line format.
  - `ranked` is computed from `*` in the ranks (`:926`). In the game list, `*` marks a player's rank as
    rated/established (unverified), not that the game is rated.
  - The `FR` column (`I`, `FI`, `TI` in the NNGS example [N games]) more likely carries free/teaching flags
    (unverified: F=free, T=teaching). DIFFERS (probably cosmetic).

### addtime
- `addtime <minutes>` (`:825-831`), which adds to the opponent's clock [N addtime].
- Reply `9 Increase X's time by N minute` (`:495-500`) — MATCHES qGo's `s time by` pattern.
- qGo also handles `minutes were added` and `opponent has added`, which the adapter doesn't parse (only a missing
  chat note).

## 4. Features not used yet

| Feature | Command | Verdict |
|---|---|---|
| Real automatch | `toggle seek on`; `seek config_list`; `seek entry <n> 19 …`; `seek entry_cancel`; 63 lines [Q] | **Worth it**: it's IGS's automatch; today's "looking" flag only advertises |
| nmatch (handicap, nigiri, byo-yomi in seconds) | `toggle nmatch on`; `nmatch opp B/W/N hc size main period stones 0 0 0` [Q], [G1] | **Worth it**: the only way to offer handicap / even games / Japanese byo-yomi; also needed to *receive* PandaEgg/GoPanda offers |
| Continue adjourned games | `stored [me]` (23 lines), `load <game>` [N stored, N load], [L1] | **Worth it**: rescues games lost to a long disconnect |
| Profile | `stats <name>` (9 `Rating:`, `Wins:`, `Losses:`, …) [N stats], [Q] | Built for self (`:727-741`); **maybe** extend to opponents' contact cards |
| Results history | `results [user]` (winner, ranks, hc, komi, size, result, id) [N results] | **Maybe**: "recent games" list (unverified on IGS) |
| SGF retrieval | `sgf <user>` lists game ids; the record is sent by `mail` [N sgf] | **Skip**: needs e-mail; build SGF locally from `moves` instead |
| who filters | `who o` / `who l` / `who f` [N who] | **Maybe**: cheaper player list |
| Teaching board | `teach 19` (play both colours; `undo n` allowed) [N teach] | **Skip** (ConnorGo has its own local board) |
| Review boards | `review …`, 56 lines [Q] (qGo never finished it) | **Skip**: undocumented |
| Rooms / channels | `room`, `join N`, `channels`, `yell \N text` (32 lines) [Q] | **Maybe**: social; low priority |
| Friend / notify list | NNGS `notifiedby` toggle + `notify` list [N toggle]; qGo has `friendslistdialog` | **Maybe**: ConnorGo's contacts already poll `who` |
| Offline messages | `messages` (view), `message <user> <text>`, `erase` (14 lines) [N messages] | **Maybe**: cheap; shows "You have N messages" at login |
| Tell / PMs | `tell` | Already built |
| Kibitz while watching | `kibitz <gid> <text>`, parse 11 lines [N kibitz], [Q] | **Worth it**: small; gives watchers a chat |
| Game list | `games` | Built (watchlist) |
| Observers of a game | `all <gid>` (`Observing game …`, `Found N observers`) [Q] | **Maybe** |
| Tournaments / pro broadcasts | broadcasts appear as ordinary observable games (`livegw…` accounts are filtered in `:718`) (unverified) | Already watchable via the game list; **skip** anything more |
| Rating graph | none in the telnet protocol (unverified); `toggle newrating` changes the rating display [Q] | **Skip** |

## Priority fixes (summary)
1. Encoding injection: a code unit above 0xFF can become CR/LF and inject commands (`util.ts:248`, `igs.ts:816, :901`).
2. Reconnect backoff can pass IGS's 5-minute forfeit window during a live game (`:291-292`).
3. Own game not found after a restart when it's our turn (no `who`/`stats` lookup at login). No `stored`/`load`.
4. Watched-game undo (`28 Undo in game N`) ignored → stale board (`:366-369, :469`).
5. `{Game …: … adjourned.}` would be treated as a finished result (`:418-428`).
6. `Use <nmatch …>` offers and `withdraws the match offer` / `declines your request` not parsed.
# DGS (Dragon Go Server) protocol audit

Adapter: `ts/packages/core/src/dgs.ts` (612 lines, branch `claude/protocol-audit`, HEAD 8c66ae1). Known notes:
`docs/server-features.md:178-183`.

## 1. Sources used

- **Live server version**: `https://www.dragongoserver.net/quick_do.php?obj=user&cmd=info&uid=1` (no login) answers
  `{"version":"1.20.5:14","error":"not_logged_in","error_msg":"quick_do.logged_in"}`, checked 2026-12-03.
- **Source tree**: SourceForge `dgs-main` git, master = commit `413844e9b61f8b5f51e5fe7656e88ed302a38300` (2020-06-03),
  https://sourceforge.net/p/dragongoserver/dgs-main/ci/master/tree/ . `include/globals.php` there defines
  `DGS_VERSION '1.20.5'` and `QUICK_VERSION 14`, the same as the live server, so the repo matches production.
  - Spec: https://sourceforge.net/p/dragongoserver/dgs-main/ci/master/tree/specs/quick_suite.txt?format=raw (cited below as **[QS]**, with its section numbers)
  - Handlers, each at `.../tree/<path>?format=raw`: `quick_do.php`, `login.php`, `include/quick/quick_suite.php` (dispatcher),
    `quick_game.php`, `quick_game_info.php`, `quick_game_list.php`, `quick_game_notes.php`, `quick_message.php`,
    `quick_wroom.php`, `quick_user.php`, `include/quick_common.php`, `include/error_functions.php`, `include/config.php`, `game.php`
- **FAQ**: https://www.dragongoserver.net/faq.php , specifically: alternative interfaces https://www.dragongoserver.net/faq.php?read=t&cat=215 ;
  site access/quota https://www.dragongoserver.net/faq.php?read=t&cat=356 (Entry273) ; time
  https://www.dragongoserver.net/faq.php?read=t&cat=56 ; game setup https://www.dragongoserver.net/faq.php?read=t&cat=357
- No GitHub mirror was needed. I read every file through WebFetch, which summarises with short quotes; quoted
  identifiers are exact.

## 2. The complete quick suite

The dispatcher (`include/quick/quick_suite.php`, `getQuickHandler`) registers exactly these. Request format:
`quick_do.php?obj=X&cmd=Y&...`. The response is JSON with `version, error, error_msg, quota_count, quota_expire` [QS 2c].
List responses also carry `list_object, list_totals, list_size, list_offset, list_limit, list_has_next, list_order,
list_header, list_result` [QS 2d]. Common options: `limit` (1..100, **default 10**), `off`, `lstyle=table|json`,
`fields=`, `with=`, `test=1` (text/plain) [QS 2b-2f] (limit rule from `quick_handler.php` `_parse_options`).
FAQ cat=215 says quick_do "uses HTTP-POST requests". The handlers read through `get_request_arg`/`$_REQUEST`, so GET works too.

| obj | cmd | parameters | returns | ConnorGo |
|---|---|---|---|---|
| game | info | gid; with=user_id,prio,notes,ratingdiff | id, double_id, tournament_id, game_action, status (KOMI/SETUP/PLAY/PASS/SCORE/SCORE2/FINISHED), flags, score (finished only), game_type, rated(0/1), ruleset, size, komi, jigo_mode, handicap, handicap_mode (STD/FREE), shape_id, time_* (time_mode, time_limit "J: 30d (+ 1d * 10)"-style), my_id, move_id(=Moves), move_count, move_color, move_uid, move_opp, move_last, prio, notes, black/white_user, black/white_gameinfo{prisoners, remtime, rating_start…} (`quick_game_info.php` fill_game_info) | used |
| game | list | view=status\|running\|finished\|observe; uid=mine\|<id>\|all (all only for observe); filter_mpg, filter_tid; limit ('all' **only for view=status**) | same fields as info; observe+all adds obs_count, obs_mine [QS 3a] | used (running, observe) |
| game | move | gid, move_id, move=<coord>\|pass, msg | — ; errors early_pass, illegal_position, suicide, ko, already_played… | used |
| game | set_handicap | gid, move_id, move=<coords>\|std, msg | — ; wrong_number_of_handicap_stone, invalid_action | used |
| game | resign | gid, move_id, msg | — | used |
| game | delete | gid, move_id, msg | — ; only if `Moves < DELETE_LIMIT + Handicap` and not a (non-detached) tournament game | used |
| game | status_score | gid, move_id, move=<coords to toggle>, fmt, toggle=all\|uniq | ruleset, score, dame, neutral, white/black_stones, white/black_dead, white/black_territory [QS 3a] | used |
| game | score | gid, move_id, move, agree=0\|1, fmt, toggle (default **all**) | — ; agree=1 with moves = invalid_args | used |
| game | get_notes | gid | hidden(0/1), notes | not used |
| game | save_notes / hide_notes / show_notes | gid, notes | — | not used |
| message | info | mid; ouid, flags=safe_input, folder, with=user_id,folder | id, user_from/to, type (NORMAL/INVITATION/DISPUTED/RESULT), flags, folder, created_at, thread, level, can_reply, need_reply, game_id, subject, text; invitations add game_status and game_settings (only if INVITED) [QS 3c] | used |
| message | list | filter_folders (1 MAIN, 2 NEW, 3 REPLY, 4 TRASH, 5 SENT, 0 ALL received = default, ≥6 own), with, flags, limit | list of info objects | used |
| message | send_msg | ouid\|ouser, subj, msg, mid (reply to NORMAL only), folder | — | not used |
| message | move_msg / delete_msg | mid (comma list), folder | success_count, failure_count | not used |
| message | accept_inv / decline_inv | mid, msg, folder (not NEW/SENT) | nothing (no game_id) | used |
| message | send_inv, dispute_inv | — | **NOT IMPLEMENTED**: not in `MESSAGE_COMMANDS 'info\|move_msg\|delete_msg\|send_msg\|accept_inv\|decline_inv'` (`quick_message.php`); listed as future work [QS 8] | n/a |
| folder | list | — | id, name, system, color_bg, color_fg, on_status [QS 3d] | not used |
| user | info | uid (int) or user (handle); none = self | id, handle, type, name, country, picture, vacation_left, vacation_on, register_date, last_access, last_quick_access, last_move, rating_status, rating, rating_elo, rank, open_match, games_running/finished/rated/won/lost/mpg, hero_badge (+ hits, moves, hero_games_next, hero_ratio for own account; opp_games_* for others) (`quick_user.php`) | used (own) |
| contact | list | with=user_id | contact_user, system_flags, user_flags, created_at, updated_at, notes [QS 3e] | not used |
| wroom | info | wrid, with=user_id | offer (see list) + join_warn, join_err, opp_started/finished_games | not used |
| wroom | list | filter_suitable=1 (suitable, **default, excludes own**) \| 0 (all except own) \| 2 (own only); with | id, user, created_at, count_offers, comment, game_type, handicap_type, shape_id, rated, ruleset, size, komi, handicap, handicap_mode, adjust_*, jigo_mode, time_* (weekend_clock, mode, limit, main, byo, periods), restrictions, join, calc_type/color/handicap/komi (`quick_wroom.php` fill_wroom_object) | used |
| wroom | join / delete | wrid | nothing | used |
| wroom | new_game | — | **NOT IMPLEMENTED** (`WROOMCMD_NEW_GAME` "//TODO impl", not in `WROOM_COMMANDS 'info\|list\|delete\|join'`) | n/a |
| bulletin | info / list / mark_read | bid (comma list for mark_read), with | unread bulletins [QS 3g] (the dispatcher comment lists only list, mark_read) | not used |
| tag | add / delete / toggle_like | tag, target (forum post) | tag_<TAG> / count_likes, liked [QS 3h] | not used |
| tournament | — | **no quick object**. Only `tournament_id` fields and `filter_tid` exist; tournaments are not in the future list [QS 8] | | n/a |

Supporting endpoints [QS 4]:
- `login.php?quick_mode=1&userid=&passwd=` prints `"\nOk"`. On failure it prints `[#Error: <code>; <debug>]` (`login.php`,
  `error_functions.php` ERROR_MODE_PRINT). It sets the `handle`/`sessioncode` cookies. `&logout=1` logs out. Args come from `$_REQUEST`.
- `quick_status.php?version=2&no_cache=&order=` gives text lines: `B` bulletin, `M` message (id, folder 2/3, type incl. INVITATION,
  sender, subject, date), `G` status game (gid, opponent, color, lastmove, time_remaining, game_action 0-3/10-13,
  status, move_id, tid, shape_id, game_type, prio, opp_lastaccess, handicap), `MPG`. It is cached: messages/bulletins
  for 15 min, games for 1 min rising to 15 min. Polling too often gives `[#Warning: excessive_usage]` with the cached data [QS 4].
- `sgf.php?gid=&owned_comments=0|1|N&pinfo=&quick_mode=1&no_cache=1&inline=&bulk=&filefmt=&cm=0..3` [QS 4].
- `quick_play.php` is deprecated (FAQ cat=215: "You can only use quick_play to answer a move WITH coordinates…").
- `rss/status.php` and `wap/status.php` allow 1 request per 5 min (FAQ cat=215 Entry303).
- **Quota**: "500 page requests per hour". "With one request left, the next request" gets you **blocked for one day**
  (FAQ cat=356 Entry273). Every quick_do response reports `quota_count`/`quota_expire` (`quick_common.php`
  `quick_suite_add_quota`, from the user's VaultCnt). FAQ cat=215 calls SGF download "currently unrestricted" (unverified whether sgf.php counts toward VaultCnt).

game_action codes [QS 4, quick_status]: 0 unknown, 1 set handicap, 2 play/pass/resign, 3 scoring, 10 fair-komi bid,
11 bid or accept, 12 choose colour, 13 wait.

## 3. What ConnorGo does vs the spec

| Area | Verdict | Detail |
|---|---|---|
| **Login** | MATCHES, with a privacy issue | `dgs.ts:245` does a GET of `login.php?quick_mode=1&userid&passwd`. The failure check (`"Error"` in the text, :251) matches `[#Error: …]`. **But the password goes in the URL query** (server/proxy logs). FAQ cat=215 warns that credentials in a URL "exposes your password". `login.php` reads `$_REQUEST`, so a **POST body works**. Fix: POST form-encoded. |
| quick_do transport | MATCHES (works), DIFFERS from the documented method | `dgs.ts:278` uses GET. The FAQ says quick_do "uses HTTP-POST". The handlers accept both (`get_request_arg`). Low priority; POST would also keep `msg=` text out of URLs/logs. |
| Re-login on `not_logged_in` | MATCHES | `dgs.ts:282`. The error code comes from `quick_do.php` (`error('not_logged_in','quick_do.logged_in')`), confirmed live. |
| **Game list (overview)** | **DIFFERS: bug** | `dgs.ts:326` sends `view=running&limit=all`. `limit=all` is honoured **only for view=status** (`quick_game_list.php`: `if ( @$_REQUEST[QOPT_LIMIT] === 'all' )` sits inside the status branch). Otherwise a non-numeric limit becomes `QLIST_LIMIT_DEFAULT` = **10** (`quick_handler.php`). Players with >10 running games see only the 10 most recently moved (order `Lastchanged DESC`), and older games vanish from Home. Fix: `limit=100` and page with `off` while `list_has_next`, or use `view=status&limit=all` for my-turn games plus running. |
| my_turn / phase in list | MATCHES, mostly | `move_uid === my_id && status === "PLAY"` (:333). A game in status **PASS** (opponent passed, your move) is *not* counted as your turn. Use `game_action==2` or status in {PLAY, PASS}. SCORE/SCORE2 → "stone removal" matches. **KOMI** (fair-komi negotiation) and **SETUP** fall through to "play" (:334, :409) and DGS refuses moves there. MISSING handling, see §4. |
| Game info | MATCHES | `cmd=info&with=user_id` (:360). Fields used (my_id, black/white_user.id/handle/rating, status, move_id, move_count, handicap, komi, ruleset, time_limit, *_gameinfo.remtime, tournament_id, game_action) all exist in `fill_game_info`. `free_handicap: false` is hard-coded (:427) although `handicap_mode` STD/FREE is available. Cosmetic only, because the handicap flow is driven by `setup_handicap`. |
| Clock | MATCHES (text only) | `remtime` is shown as text (:399). Format per [QS 6b]: "Xd Yh", J "TIME * Z", C "TIME / Z", F "TIME". |
| Result | MATCHES (unverified for jigo/forfeit) | `score` is set only when FINISHED (`score2text(...quick)`). Winner is parsed from "B+"/"W+" (:421). The jigo and no-result strings are unverified; flags carry `NO_RESULT`. |
| **Move** | MATCHES | `cmd=move&move_id&move=<sgf>` (:465). Coordinates are SGF by default (fmt). |
| **Pass** | MATCHES | `move=pass` (:466). There is no separate pass command [QS 3a]. `early_pass` is mapped. |
| **Resign** | MATCHES | `cmd=resign` (:467). |
| move_id conflict error | MATCHES | DGS sends `error('already_played', "$dbgmsg.check.move_id.move_id(...)")`. The `/move_id/` rule (:66) hits through error_msg, which ERROR_MODE_QUICK_SUITE fills with the debug text (`error_functions.php`). Adding `already_played` to the regex would be more robust. |
| Error mapping | MATCHES, mostly | `not_your_turn`, `game_finished` ("check.status.finished"), `wrong_number_of_handicap_stone` and `early_pass` match the source. `miss_handicap` is really code `invalid_action` with debug text `check.miss_handicap(...)`, so the regex on the combined text still works. Codes not mapped: `not_game_player`, `game_not_started`, `invalid_game_status`, `invalid_coord`, `move_problem`. `illegal_position`/`suicide`/`ko` come from the move engine (names per [QS 3a]). |
| **Delete (cancel)** | MATCHES | `cmd=delete&move_id` (:513). The rule `move_count - handicapStones < 10 && !tournament_id` (:437) equals DGS's `Moves < DELETE_LIMIT + Handicap` with DELETE_LIMIT = 10 per [QS] "after first 10 moves" (DELETE_LIMIT value unverified). DGS also allows *detached* tournament games (`GAMEFLAGS_TG_DETACHED`); ours refuses all of them (minor). The delete-too-late error (`invalid_action ... check.status(delete,…)`) matches regex :64. |
| **Handicap placement** | MATCHES | `cmd=set_handicap&move=aa,bb,…|std` (:492). DGS allows it only when `Status==PLAY && Handicap>0 && Moves==0 && ToMove==Black`; ours shows it when `game_action===1 && handicap>0 && no AB` (:435). The JSON type of game_action (int vs string) is unverified, but this was live-tested (docs:183). |
| **Scoring** | MATCHES | We read `status_score` (:377). Mark = `cmd=score&toggle=uniq&move=<pt>`, agree defaults to 0 (:468): this submits a disagreement/proposal and passes the turn, as the docs say. Accept = `cmd=score&move=&agree=1` (:469). DGS rejects agree=1 together with moves (`check.agreed_but_moves`). Note that DGS's default toggle is `all` (whole group); `uniq` toggles each unique group once, so it is equivalent for one point. `reject_score` is not a DGS concept (:480), correct. |
| **Messages with moves** | MATCHES | `msg=` on move/pass/resign/set_handicap (:464, :492). There is no standalone game-message command in the quick suite. The text is trimmed and the handler sets no length limit (`quick_game.php`); our cap of 2000 is a client choice. The adapter correctly does not send msg on score toggles. |
| Reading game messages | MATCHES | `sgf.php?owned_comments=1` only for players (:363). Spec: "1 = try to return private comments (for players only)". Appended notes are stripped (:44, behaviour observed live per docs:181). |
| **Invitations** | MATCHES, with two gaps | `message list filter_folders=NEW,REPLY` (:346). Names are allowed aliases. Gap 1: an invitation opened on the website moves to MAIN, so ConnorGo never shows it. `filter_folders=0` (all received, the default) plus `game_status=='INVITED'` would catch it. Gap 2: the card shows `gs.handicap`/`gs.komi`, but for conventional/proper invitations the real values are `calc_handicap`, `calc_komi`, `calc_color`, `handicap_type` (`quick_message.php` game_settings). The user isn't told their colour. `rated` is an int 0/1, so `gs.rated ?` is correct. accept_inv returns nothing, so reading `message info` first for `game_id` (:539) is the right approach. |
| send_inv | correctly absent | Confirmed NOT IMPLEMENTED (see §2). |
| **Waiting room list** | **DIFFERS** | `wroom list` (:525) uses the default `filter_suitable=1`, which **excludes the caller's own offers** (`quick_wroom.php`). So `mine` (:531) is never true and own offers can't be cancelled from ConnorGo (`cancel_seek` :551 is unreachable from the list). It also hides offers the user isn't eligible for, which is probably fine. Fix: a second call with `filter_suitable=2` for own offers. |
| wroom join | MATCHES | Join returns no game id (`process()` sets no result), so the overview refresh (:546-548) is correct. |
| create_seek | correctly refused | `new_game` is not implemented (:553). |
| Profile | MATCHES (by accident) | `user info uid=mine` (:261). uid is cast with `(int)`, `"mine"` becomes 0, so you get yourself. Better: omit uid. LABELS `elo9/13/19` (:159) never occur; DGS sends only `rating`, `rating_elo`, `rank`. |
| Watch list | MATCHES | Uses the HTML page `show_games.php` (:592), falling back to `game list view=observe&uid=all&limit=50` (:559), which is allowed. |
| Notes | MISSING | get_notes/save_notes are unused (§4). |
| SGF | MATCHES | `sgf.php?gid&quick_mode=1&no_cache=1&owned_comments` (:363). |
| **Polling vs quota** | **RISK** | Overview: 2 quick_do calls every 2 min = 60/h. Each **open game**: `info` (+ `status_score` in scoring) every 20 s = 180-360/h, plus sgf (:217, :319). The quota is 500 requests/hour, and the next request after that brings a **1-day block** (FAQ Entry273). Two or three open or forgotten games (if the page never sends `close`), plus actions (each does info+sgf+overview), can pass 500/h. Suggest: poll an open game every 60-120 s (it's correspondence), read `quota_count` from every response and back off below about 100, and fetch sgf only when `move_id` changed. quick_status.php (cached, built for status polling) is unused. |

## 4. Features not used yet

| Feature | How (exact) | Value for a multi-server mobile client |
|---|---|---|
| Finished games / history | `obj=game&cmd=list&view=finished&uid=mine&limit=100&off=` | **worth it**: cheap way to show a result once a game leaves "running" |
| Cheap status polling | `quick_status.php?version=2&order=` (G/M/B lines; cached; built for this) or `game list view=status&limit=all` | **worth it**: lower quota use for "my turn" and new-invitation badges |
| Waiting room, own offers | `wroom list&filter_suitable=2`; offer details `wroom info&wrid=` (join_warn/join_err explain why you can't join) | **worth it** (fixes cancel); info: maybe |
| Create waiting-room offer | none (`new_game` not implemented) | skip (impossible via API) |
| Send invitation | none (`send_inv` not implemented); web only `message.php` | skip via API (deep link to the website at most) |
| Reply to invitation with text | `accept_inv`/`decline_inv` + `msg=` | maybe: tiny change |
| Private messages | `message list filter_folders=0`, `message info mid=&folder=` (marks read only with folder), `send_msg ouid|ouser, subj, msg [, mid]`, `move_msg`, `delete_msg` | maybe: DGS-specific inbox; useful but out of scope for a game client |
| Folders | `folder list` | skip unless messages are built |
| Contacts | `contact list&with=user_id` (no add/remove: "replace / delete" are future work [QS 8]) | skip (read-only) |
| Tournaments / ladders | no quick object; `game list&filter_tid=`, `tournament_id` field; web `tournaments/` | skip (show a "tournament game" badge only) |
| Game notes | `game get_notes gid` → hidden, notes; `save_notes gid&notes=`; `hide_notes`/`show_notes`; `game info&with=notes` (first ~30 chars) | **worth it**: notes are a core correspondence habit and the API is simple |
| SGF download | `sgf.php?gid=&owned_comments=0|1|N&inline=1&bulk=1` | maybe: share/export (we already fetch it) |
| Rating graph / history | web only: `ratinggraph.php?uid=`, image `ratingpng.php` (top-level files), `rating_changes.php`; no quick cmd | maybe: link out or embed the PNG (unverified parameters) |
| Opponent info | `user info uid=<id>` or `user=<handle>` → rank, rating, games, vacation_on, last_access, hero_badge, opp_games_* | **worth it**: shows whether the opponent is on vacation or inactive |
| Bulletins | `bulletin list` / `mark_read bid=` | maybe: site announcements (low frequency) |
| Vacation | no quick cmd (future [QS 8]); web `edit_vacation.php`; see `vacation_left/vacation_on` in user info. 2.5 days/month, max 30/year, pauses own clocks (FAQ cat=56) | maybe: display only |
| Hero | `hero_badge`, `hero_ratio` in user info (FAQ cat=12 Entry421) | skip / cosmetic |
| Observing | list: `game list view=observe uid=mine`; add/remove: web only `game.php?gid=&toggleobserve=Y|N` (`game.php`) | maybe (needs page scraping to toggle) |
| Add time | no quick cmd (`add_time` future [QS 8]); web `game.php?gid=&a=add_time`, then form `add_days`, `reset_byoyomi`, `nextaddtime` (`game.php`). Not allowed in tournament games (FAQ cat=56 Entry65) | maybe: a web form POST; fragile |
| Conditional moves | `sgf.php?cm=0..3`; `ALLOW_CONDITIONAL_MOVES false` in repo `include/config.php` (live setting unverified); no quick cmd | skip |
| Shape games | `shape_id` in info/wroom/invites; web `view_shape.php` (FAQ cat=329) | skip (show the start position from the SGF, which already works) |
| Time systems | `time_mode` JAP/CAN/FIS, `time_main/byo/periods`, `time_weekend_clock` in info/wroom/invites; Canadian timeout loses, Fischer adds per move up to the cap (FAQ cat=56) | maybe: show the "weekend clock off" flag and structured times |
| Handicap types | `handicap_type` (conventional/proper/nigiri/double/black/white; fair-komi auction/divide-choose) + `calc_*` in wroom/invites (FAQ cat=357) | **worth it** for invitation and seek cards (colour and real handicap) |
| Fair-komi negotiation | status KOMI, game_action 10-13; **no quick cmd** ("fair-komi handling" future [QS 8]) | worth a *message*: tell the user "negotiate komi on the website" instead of showing a playable board |
| Double games | `double_id` in info (FAQ cat=357 Entry111) | maybe: link the twin game |
| Multi-player games | `filter_mpg=1`, quick_status `MPG` lines | skip |
| Game priority | `with=prio`, `prio` field (`set_prio` future) | skip |
| quick_play.php | deprecated | skip |
| tag (forum likes) | `tag add/delete/toggle_like` | skip |

### Top fixes, by priority
1. `refreshOverview` caps at 10 running games (`limit=all` is ignored outside view=status). `dgs.ts:326`.
2. Polling can trip the 500/h quota and its 1-day block. Slow the open-game poll and watch `quota_count`. `dgs.ts:217,319`.
3. Login sends the password in the URL query string. Switch to POST. `dgs.ts:245`.
4. Own waiting-room offers are never listed (default `filter_suitable=1`). `dgs.ts:525`.
5. Invitations opened on the website (moved out of NEW) are missed, and cards lack `calc_color/calc_handicap/calc_komi`. `dgs.ts:346-353`.
6. A game in status PASS doesn't count as your turn, and KOMI/SETUP aren't explained. `dgs.ts:333-334,409`.
# Protocol audit: closed / proprietary servers (Fox, Tygem, PlayGo, Yike, PlayOK, Little Golem)

Researched 2026-12-03 from public docs and open-source code only. No logins and no traffic to these servers, apart
from a few unauthenticated GETs of public PlayOK and Little Golem pages to check whether old URLs still answer.
Things ConnorGo already learned by watching each server's own client are in `docs/server-features.md`
(lines 62-124). They are referenced here, not repeated. Line numbers are from `ts/packages/core/src/` on branch
`claude/protocol-audit` (8c66ae1).

Status words used below:
- MATCHES: the public source agrees with our adapter.
- DIFFERS: the source and our adapter disagree (what, where, whether it looks like a bug).
- MISSING: the source shows a message or endpoint that we don't use.
- UNKNOWN: the source is silent; only watching real traffic can settle it.

Anything paid is off-limits under CLAUDE.md ("nothing that works around a server's paid features or limits").

---

## 1. Fox (野狐 / foxwq)

### Public sources
- **openfoxwq** (unofficial Flutter client, discontinued):
  - Repo: https://github.com/openfoxwq/openfoxwq_client at `10b06669c62764a31e6bb8d331b80b56a97276c7` (2023-11-18, last commit "Add discontinuation popup").
  - It talks protobuf over a WebSocket to the authors' own proxy, `wss://api.openfoxwq.com`. The proxy, which holds the numeric message ids and FGW framing, was never published.
    https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/provider/ws.dart
  - What is public is the generated protobuf code with message and field names (no numeric msg ids):
    https://github.com/openfoxwq/openfoxwq_client/tree/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto
  - Its successor, minifox, is closed-source "because it contains protocol details": https://walruswq.com/minifox (linked from https://openfoxwq.github.io/).
- **openfoxwq `Play` service** (45 RPCs): Login, ListPlayers, GetPlayerInfo, SyncPlayers, EnterRoom/LeaveRoom, Start/StopAutomatch,
  GetAutomatchStats, AcceptMatch, GetOngoingMatch, Challenge/CancelChallenge/AcceptChallenge/UpdateChallenge, Move,
  Pass, RequestCounting, SendCountingDecision, ForceCounting, AIReferee, Resign, plus Listen* event streams. It has no
  undo, draw or rematch messages.
  https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto/play.pbgrpc.dart
- **Other openfoxwq services:**
  - `Broadcast`: List/Enter/LeaveBroadcast, plus Listen…Analysis events.
    https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto/broadcast.pbgrpc.dart
  - `Chat`: EnterRoomChat, SendMessage, ListenUserBannedEvent.
    https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto/chat.pbgrpc.dart
- **SGF / history downloaders** (HTTP):
  - **yiqiaoli/foxwq-sgf-dl** `77c4ea1c65627141a1f1fb9cd59dec5ea834fe56`, `foxwq_sgf_dl/api.py`. Uses `newframe.foxwq.com/cgi/LoginByPassword`,
    `/cgi/QueryUserInfoPanel`, `/chessbook/TXWQFetchChessList?type=1&fetchnum&dstuid&srcuid&time&token&session&lastCode`
    and `/chessbook/TXWQFetchChess?chessid&…` (returns `chess` = SGF).
    https://raw.githubusercontent.com/yiqiaoli/foxwq-sgf-dl/HEAD/foxwq_sgf_dl/api.py
  - **Drooxi/fox-go-api** `a49558c31b5f8177fe90166fb25964fcf3b994cc` (2026-08-28), `src/foxwq.js`. No login. Uses
    `https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChessList?dstuid&type=1&lastcode` and `…/YHWQFetchChess?chessid`.
    https://raw.githubusercontent.com/Drooxi/fox-go-api/HEAD/src/foxwq.js
  - **SakuraGoH/FoxSgfsDownload** `570fb148fd0cb98459c9f198716a4b5b8c22a201` (2026-11-26), `src/fox.cpp`. Also uses
    `https://www.foxwq.com/newqipu/requestQp?…` and the legacy `happyapp.huanle.qq.com/cgi-bin/CommonMobileCGI/TXWQFetchChess`
    (whether that legacy endpoint still answers is unverified).
    https://raw.githubusercontent.com/SakuraGoH/FoxSgfsDownload/HEAD/src/fox.cpp

### Comparison with `fox.ts`
openfoxwq field names come from its reverse engineering and are not authoritative.

- **Login (HTTP):** MATCHES. foxwq-sgf-dl posts the same `{user_identifier, password: md5, device_id_md5, client_type}` to
  `/cgi/LoginByPassword` (fox.ts:162). Its `QueryUserInfoPanel` also matches our profile and name lookup (fox.ts:823, 895).
- **Gateway framing / keepalive:** UNKNOWN. openfoxwq's `MessageHeader` names only `tag1=1`, `tag2=7`, `player_id=3`,
  `room_id_2=8`, which agrees with our header fields 1/3/7/8 (fox.ts:184). There is no public heartbeat id; `HeartbeatInfo`
  has two int64 fields. We send FGW 5 every 20 s (fox.ts:276, 314).
- **Move / pass:** MATCHES.
  - `MoveRequest{x=1, y=2, col=3, last_turn=4}` and `PassRequest{last_turn=1}` agree with our 201 and 204 (fox.ts:999, 1001).
  - We also add the room key (field 6 / 2), which openfoxwq's proxy presumably filled in.
- **Resign:** MATCHES. `ResignRequest{unknown_field_1}` vs our 311 `{1: 0, 2: key}` (fox.ts:1005).
- **Counting:** MATCHES.
  - `RequestCountingRequest{unknown_field_1}`, and `CountingDecision{agree=1, stage=2}` with
    `CountingStage{AGREE_TO_COUNT=1, AGREE_WITH_COUNT_RESULT=2}`, agree with our 301 and 304 `{accept, type}` (fox.ts:1025, 1032).
  - `GameResultEvent{winner=2, score_lead=3, …, message=5}` agrees with our 402/403/405 parse (fox.ts:524-528).
- **Force count (强制点目):** MISSING. `ForceCountingRequest{player_id=1}` exists. We throw on any scoring op other than
  Ask to count (fox.ts:1140). Probably worth adding behind the same caps as PlayGo's `force_count`. The msg id is
  UNKNOWN (watch traffic).
- **AI judge:** off-limits. `AIRefereeRequest{last_turn}` is our known 308, which costs Fox coins after free uses
  (server-features.md:71).
- **Automatch:** MATCHES / DIFFERS.
  - `StartAutomatchRequest{preset_id=1, unknown_2}` agrees with our 100130 `{1: field, 2: 0, 4: "en"}` (fox.ts:1128).
  - `AcceptMatchRequest` has no fields, while we send 100136 `{1, 2: 1, 3}` (fox.ts:425). That comes from our capture,
    not a bug; just UNKNOWN which side is right.
- **Rematch start (msg 107 = `MatchStartEvent`?):** DIFFERS, likely bug, verify.
  - openfoxwq names `MatchStartEvent` fields `room_id_1=11`, `room_id_2=12`, `room_id_4=13`, `room_id_3=14`, with
    `unknown_field_6=6` and `unix_ts=7`.
    https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto/play.pbjson.dart
  - Our rematch detection builds the game id from fields 11, 12, **6, 7** (fox.ts:379-380). If openfoxwq is right, the
    id never equals the finished game's key and the rematch never opens.
  - Check against a capture whether 6/7 really equal 14/13 in that push.
  - By contrast, `GetOngoingMatchResponse{room_id_1=2, room_id_2=3, room_id_3=4, room_id_4=7}` MATCHES our resume parse
    of 100008 (fox.ts:586-588) and our 100140 parse (fox.ts:431).
- **Invitations:** MATCHES / MISSING.
  - `ChallengeRequest{opponent_id=1, challenge=2, players=3}` agrees with our 100133 (fox.ts:848).
    `ChallengeEvent{opponent_id=1, challenge=2, time_left=3, ts=4, players=5}` agrees with our 100143 parse
    (fox.ts:789-798), where `ts` is the session id.
  - `Challenge` has `type: ChallengeType{RANKED=1, FREE=2}`. Our rule field 2 = 2 (fox.ts:843) is "free", as intended
    (field numbering unverified).
  - `CancelChallenge` (withdraw our invitation) and `UpdateChallenge` (counter-offer) are MISSING. We can't withdraw a
    sent invitation; it only times out.
- **Undo / draw / rematch:** UNKNOWN from public sources. Ours comes from our own capture (server-features.md:62-72).
- **Chat:** MATCHES in shape (Chat service: EnterRoomChat, SendMessage, heartbeat). openfoxwq also has
  `ListenUserBannedEvent`; we map ban and mute codes (fox.ts:19-22).
- **Presence:** PARTIAL. openfoxwq has `ListenPlayerOnline/Offline/StateEvents` and `PlayerStatus{IDLE, MATCH, WATCH}`.
  We only sign in to the online server (fox.ts:272, 325) and show the opponent's disconnect/back notices 503/504
  (fox.ts:722-726).
- **Watching:** MATCHES. Broadcast List/Enter/Leave agree with our 110/111, 100/101 and 122 (fox.ts:953-974, 1145-1191).

### Features not used yet
- **Game history + SGF download** (`TXWQFetchChessList` / `TXWQFetchChess` with the session token, or the public
  `h5.foxwq.com/.../YHWQFetchChessList` / `YHWQFetchChess`): **worth it**. "My recent Fox games" plus SGF export, the
  most-asked-for thing for a mobile client.
- **Automatch pool sizes** (`GetAutomatchStats` → `population` map preset→count): **worth it**. Show "N waiting" next to
  each time control before searching.
- **Player info for opponents** (`GetPlayerInfo` → `PlayerInfoExtended`; HTTP `QueryUserInfoPanel?username=`):
  **worth it**. Show the opponent's rank and record on the game card. We already call this for invites.
- **Withdraw invitation** (`CancelChallenge`): **worth it**, small.
- **Force count**: **maybe**.
- **Online player list** (`ListPlayers` / `SyncPlayers`): **maybe**. Fox has thousands online, so it is only useful filtered.
- **Broadcast analysis events** (`ListenBroadcastAnalysis`): **maybe**. If free for viewers it gives a win-rate bar on
  pro broadcasts. Whether it is free is unverified; if it needs FineArt membership it is **off-limits**.
- **FineArt (绝艺) AI review, AI referee 308, score estimate 319:** **off-limits** (paid / Fox coins).
- **Friends, clubs, membership fields** (`PlayerInfo.club_id`, `membership_type`, `foxcoin`):
  https://raw.githubusercontent.com/openfoxwq/openfoxwq_client/10b06669c62764a31e6bb8d331b80b56a97276c7/lib/generated/proto/common.pbjson.dart
  Friends: **skip** for now. Membership and foxcoin: never.

### Only by observing traffic
Message ids for ForceCounting, CancelChallenge, GetAutomatchStats and GetPlayerInfo. What msg 107 fields 6/7 vs 13/14
contain in a rematch. Whether the 20 s FGW heartbeat matches the app's interval. Whether broadcast analysis is free.

---

## 2. Tygem

### Public sources
- **qGo** (Qt desktop client with Tygem support): https://github.com/pzorin/qgo at
  `2a4212d473372bb531fdc5c919a20dd96819f9b0` (2018-04-13, unmaintained).
  - Protocol table: https://raw.githubusercontent.com/pzorin/qgo/2a4212d473372bb531fdc5c919a20dd96819f9b0/src/network/tygemprotocol.h
  - Connection code: https://raw.githubusercontent.com/pzorin/qgo/2a4212d473372bb531fdc5c919a20dd96819f9b0/src/network/tygemconnection.cpp
  - It speaks the TCP desktop protocol (port 12320, server list from `service.tygem.com/service/down_korea/livebaduk3.cfg`).
    We speak the same packet set over WebSocket.
  - Only the first ~100 kB of tygemconnection.cpp was read: the outgoing packet builders, not `handleMessage`.
- **GIB-to-SGF gist** (9beach), revision `3bc2757b7f27c68a5967065ac3864fc8dc529ab2`. Uses the gibo URL prefix
  `http://service.tygem.com/service/gibo2/?seq=` (whether it is still live is unverified).
  https://gist.github.com/9beach/2e1860eca4d99333ffb9b94f054e2ca9
- **philofellow/tygem_kifu** `262ab1cc37fcc1f310bb67e7b4966c8af90a15bc` (2016). Fetches a player's kifu list over raw
  TCP (121.189.9.24:12321).
  https://raw.githubusercontent.com/philofellow/tygem_kifu/HEAD/kifu_list.py
- **GIB parsers:** https://github.com/komu/gib2sgf (`00a7cccb681bdb63aebf59aba6aa7b384fc6c5c9`), https://github.com/rooklift/xyz2sgf
- **Not found:** no open WebTygem / Tygem Lite or eBaduk client
  (https://api.github.com/search/repositories?q=tygem).

### Comparison with `tygem.ts`, `tygem_play.ts`, `tygem_ai.ts`
qGo command numbers vs ours.

- **Version byte:** MATCHES. `TYGEM_PROTOCOL_VERSION 0x13` = our `VER = 19` (tygem.ts:18).
- **Framing / login:** MATCHES.
  - qGo: 2-byte BE length, version, command; login 0xa5 (=165, our LOGIN_REQ, tygem.ts:19); after login, XOR-encoded
    with a key from the reply. Same as our `addCrc` with the key from LOGIN_RSP (tygem.ts:52-70, 356).
  - Ours also adds a CRC trailer that qGo's era may not have had (UNKNOWN, but ours works).
- **Keepalive:** MATCHES. `SERVERPING 0x4d` = PING 77; keepalive 0x4e = PONG 78 (tygem.ts:363-364).
- **Lists:** MATCHES. 0x11/0x12 games = GAMES_REQ/RSP 17/18; players 0x14/0x15/0x16 = WHO 20/21/22 (tygem_play.ts:15).
- **Watching:** MATCHES. observe 0x38 = JOIN_REQ 56, `BOARDOPENED 0x39` = JOIN_RSP 57, stop 0x3d = UNJOIN_REQ 61
  (tygem.ts:19-20).
- **Moves:** MATCHES. 0x68 = MOVE 104 carrying text lines STO/SKI/WIT/SUR/REM/DSC (tygem.ts:381-388, 416-446).
  `TIME 0x7d` = 125. Pass 0x69 = PASS 105 (tygem_play.ts:330).
- **Resign:** DIFFERS (benign).
  - qGo resigns with a `SUR` line inside MOVE plus a match result 0x72 (= DONE 114).
  - We send LOSE 112 then DONE 114 (tygem_play.ts:345-372), which our capture of the current web client shows.
  - We don't parse incoming `SUR` lines (tygem.ts:416-446 ignores them); watched games learn the result from DONE.
    That's fine unless an old client only sends SUR.
- **Undo:** MATCHES.
  - qGo endgame msg 0x7b (= USER_IND 123): request_undo 0xc1 (=193), refuse/accept 0xc2 (=194, byte 36 = 1 accept).
  - The accepter sends `WIT`. Same as ours (tygem_play.ts:95, 402-422).
- **Draw:** MATCHES. 0xc3/0xc4 = 195/196 (tygem_play.ts:95).
- **Counting:** MATCHES.
  - qGo request_count 0x6a = DEAD_REQ 106, answer 0x6b = DEAD_RSP 107.
  - done_scoring 0xc5 (=197) and accept/reject count 0xc6 (=198 = our CHILD_RESULT_RSP). We don't use 197 (UNKNOWN
    whether the web client sends it).
- **Chat:** MATCHES. `GAMECHAT 0x61` = TALK_GAME 97.
- **Challenge / settings:** MATCHES. `MATCHINVITE 0x43/0x44` = INVITE 67/68; `MATCHOFFER 0x45/0x46` = MATCH_REQ/RSP 69/70;
  `MATCH 0x71` = MATCH_IND 113; create room 0x36 = 54.
- **Disconnect / resume:** MISSING, and important.
  - qGo has `RESUMEBROKENMATCH 0x8e`, resume 0x86 (`sendResume` → `sendAdjournResume`), resume-from-disconnect 0x8d,
    and opponent disconnect/reconnect 0x81 (6 = gone, 1 = back + time chunk).
  - Endgame subtypes we_resume 0xf0 and opponent dis/reconnect 0xf1.
  - We end the game locally on any drop: "ConnorGo can't rejoin a Tygem room" (tygem_play.ts:775-782). These packets show
    the server supports rejoining. **Worth it**: on mobile, a dropped socket mid-game is routine. Exact current bodies
    are UNKNOWN (watch traffic).
- **Server addresses:** DIFFERS (robustness). qGo reads the server list from `service.tygem.com/.../livebaduk3.cfg`.
  We hard-code IPs: tygem.ts:14-16, tygem_play.ts:14, tygem_ai.ts:12. If Tygem moves servers every install breaks
  until a release. **Maybe**: fetch the web client's equivalent config (UNKNOWN URL) with the IPs as a fallback.
- **AI games:** UNKNOWN publicly. We map Tygem's "item is none" and "no cash" refusals (tygem_ai.ts:246-247). Tygem
  limits AI games by items/cash, and ConnorGo must keep surfacing that, never work around it.

### Features not used yet
- **Rejoin after disconnect** (0x8e / 0x86 / 0x8d / 0x81): **worth it**, as above.
- **Game records (gibo)** (`service.tygem.com/service/gibo2/?seq=` per game, unverified; kifu list over the room
  protocol per tygem_kifu): **worth it**. "My games" plus SGF via a GIB→SGF converter (port komu/gib2sgf).
- **Player info:** long 0x91 (= USERINFO 145, already used for the profile) and short 0xa3 for opponents. **Maybe**.
- **Friends / blocks:** 0x93 add (byte 19: 0 friend, 0xff block), 0x94 remove, `FRIENDSBLOCKSLIST 0x96`. **Maybe**:
  blocking is useful, friends less so.
- **Private conversations:** 0x33 open, 0x34 reply, 0x35 message, `PERSONALCHAT 0x9f`. **Skip**: lots of moderation
  surface for little gain.
- **Observer lists:** `OBSERVERSINIT/UPDATE 0x66/0x67`. **Skip**.
- **Server player counts:** `SERVERPLAYERCOUNTS 0x54`. **Skip**.
- **Tygem gems, betting, Pro-app AI review, AI judge (RuleSetCheck 254):** **off-limits** (paid).

### Only by observing traffic
Current bodies of the resume / rejoin packets on the WebSocket servers. Whether the web client sends done_scoring 197.
Where the web client gets its server list. Whether gibo2 URLs still serve records.

---

## 3. PlayGo (playgo.gg)

### Public sources
- **No public API, developer docs or OpenAPI.** The site links only /play, /learn, /go-puzzles, /tournaments, /watch,
  /puzzlerun, /subscription, /terms and /privacy: https://www.playgo.gg/
- **No GitHub projects talk to it** (web/GitHub search found none). Everything in `playgo.ts` came from its own web app
  (server-features.md:85-99).
- **Feature descriptions:**
  - AGA launch article (2026-02-08): matchmaking, gamified puzzles, AI game review and coaching, lessons, pro teachers,
    anti-cheat, planned weekly pro events. https://usgo.org/handlers/celinks.ashx?id=131875
  - Automaton: watching is free without registering. https://automaton-media.com/articles/newsjp/playgo-20260210-419505/
- **Paid tier:** "unlimited puzzles, lessons, AI analysis, and more" (so the free tier is limited; prices not shown).
  https://www.playgo.gg/subscription

### Comparison with `playgo.ts`
Every row is UNKNOWN against public sources; ours is from the web app. Internal consistency notes:

- **Connect / auth:** Cognito SRP (playgo.ts:122-127). The id token goes both in the WS query string and in an
  `authenticate` message (playgo.ts:265, 277).
  - It is also sent in every `playMove` (playgo.ts:640), presumably as the web app does.
  - The token isn't logged (playgo.ts:305-307). Risk: if the platform logs WS URLs the token leaks (check the desktop
    logger).
- **Keepalive:** `{action:"ping"}` every 30 s (playgo.ts:283-286). UNKNOWN whether the app uses the same interval.
- **Automatch:** we send `rank` from `/me` in `/matchmaking/join` (playgo.ts:727). If the server trusts the client's rank
  that's PlayGo's design; we must keep sending our true rank (CLAUDE.md: no working around limits).
- **Abort / undo / pause / force count / emotes:** see server-features.md:89-99. MATCHES what is described there.
- **Chat:** PlayGo has none (emotes only).

### Features not used yet
These are visible on the site. The endpoints are UNKNOWN and only learnable from the web app's traffic.

- **Game history / SGF of own games:** **worth it**, if a REST list exists (server-features.md:46 says SGF ✓).
- **Puzzles / Puzzle Run (/go-puzzles, /puzzlerun):** **skip** for a multi-server client. Off-mission, and partly
  limited for free users.
- **Tournaments (/tournaments):** **maybe** (read-only listing).
- **Lessons, AI analysis/review, unlimited puzzles, Reward Track paid emotes:** **off-limits** (subscription / paid pass).
  We already show only the player's own emote wheel (playgo.ts:23-28).

### Only by observing traffic
Everything. In particular: game-history and SGF endpoints, the tournament list, and whether `/spectate` (used by
playgo.ts:791) has filters.

---

## 4. Yike (弈客, yikeweiqi.com)

### Public sources
- **leiliu1990/golinktosgf**: https://github.com/leiliu1990/golinktosgf at `1f1c3e05654b399f8b4c2e38a5eb53c7ee6408ec`
  (2026-11-16). It has a written protocol doc:
  https://raw.githubusercontent.com/leiliu1990/golinktosgf/1f1c3e05654b399f8b4c2e38a5eb53c7ee6408ec/docs/PROTOCOL.md
- **Broadcast rooms:** `GET https://api.yikeweiqi.com/v2/golive/dtl?id=<id>` (no trailing slash).
  - Only `AppKey`, `Nonce`, `CurTime`, `CheckSum = sha1(appSecret+nonce+ts)` are required; a bad signature gets
    401 "Error Signature".
  - `Accept-Language: *` gets HTTP 500.
  - Success is `Status == 1200`. The SGF is in `Result.live.Content`, commentary in `Result.cmt[]` (each entry has
    `CurHand`). `StepsCount` is unreliable.
- **Yike's own online games** (not broadcasts):
  - Anonymous JWT from `POST https://api-new.yikeweiqi.com/v1/user/tpop/authorizations/anonymous {"tpop_name":"og"}`.
  - Then `GET https://game-server.yikeweiqi.com/game/info?id=<id>&sgf_option=true&players_option=true&setting_option=true&clock_option=true`.
  - Live push: Centrifugo v2 at `wss://game-server.yikeweiqi.com/connection/websocket`, channel `game:<id>` (described,
    not implemented in the repo).
- **Game library:** `GET https://api.yikeweiqi.com/usersgf/detail?id=<id>&type=<type>`.
- **No other open scrapers found** (https://api.github.com/search/repositories?q=yikeweiqi).
- **Paid:** 弈豆 bean packs, Gold VIP, and 弈客鹰眼 KataGo review with paid compute tiers. Broadcasts are free to watch.
  https://apps.apple.com/us/app/%E5%BC%88%E5%AE%A2%E5%9B%B4%E6%A3%8B-golinks%E5%9B%B4%E6%A3%8B%E5%AF%B9%E5%BC%88ai%E5%A4%8D%E7%9B%98app/id988682022

### Comparison with `yike.ts` (watch-only)
- **Signing:** MATCHES. Our AppKey and secret start with the same characters the doc gives ("3396…", "hfdS…").
  - The doc says the extra headers we send (`accesstoken`, `timestamp`, `version`, `Platform`, `uuid`, `usertoken`) are
    optional (yike.ts:28-35). Harmless.
  - We send `accept-language: zh-cn`, which avoids the `*` 500 (yike.ts:32).
- **Detail path:** DIFFERS (cosmetic). We call `/v2/golive/dtl/` with a trailing slash (yike.ts:115); the doc uses no
  slash. It works today; drop the slash to match the site.
- **List:** `/v2/golive/list?p&since&official=1&version=2` (yike.ts:84) isn't in the doc. Ours is from the site; UNKNOWN.
- **Live updates:** DIFFERS (efficiency). We poll dtl every 10 s per open game (yike.ts:21, 133-152). The doc says rooms
  have no websocket ("poll, watch HandsCount"), so polling is right for broadcasts.
- **Commentary:** MISSING. `Result.cmt[]` (pro commentary keyed by `CurHand`) is fetched but ignored (yike.ts:114-131).

### Features not used yet
- **Broadcast commentary** (`Result.cmt[]` → move comments): **worth it**. Free, already in the response, and the main
  value of Yike broadcasts.
- **Yike online games by link/id** (anonymous `game/info` + optional Centrifugo push): **maybe**. Lets a user paste a
  Yike game link and watch it. Still watch-only.
- **Game library SGF** (`usersgf/detail`): **maybe** (paste a link → SGF).
- **Playing on Yike, AI review (鹰眼), VIP, beans:** **off-limits** (paid) or out of scope (account play isn't
  supported, and the API is undocumented).

### Only by observing traffic
The `golive/list` tabs and paging. Whether a websocket exists for golive rooms.

---

## 5. PlayOK

### Public sources
- **maksimKorzh/playok-go-client** (Electron): https://github.com/maksimKorzh/playok-go-client at
  `73f42a2b25a73d5a964d5849c48fb44e8c32313b` (2025-12-06).
  - `main.js`: form login to `/en/login.phtml`, ksession cookie (part before ":"), `wss://x.playok.com:17003/ws/`,
    hello `{"i":[1721],"s":[ksession,"/<ts>/1","ver:260"]}`, keepalive `{"i":[]}` every **5 s**.
    https://raw.githubusercontent.com/maksimKorzh/playok-go-client/main/main.js
  - `js/playok.js` handles 25, 70, 81, 87, 90, 91 and 92.
    https://raw.githubusercontent.com/maksimKorzh/playok-go-client/main/js/playok.js
- **maksimKorzh/playok-go-bot** `74af7b86d8b11eaaec3ff0e190ee0942bbfd0720`: the same socket, hello `ver:263`. It is an
  automated player: cited for protocol facts only.
  https://raw.githubusercontent.com/maksimKorzh/playok-go-bot/main/playok-go-bot.js
- **Web pages:**
  - Player stats: `https://www.playok.com/en/stat.phtml?u=<user>&g=go` (`&sk=2` for recent results).
  - Game record: `https://www.playok.com/p/?g=go<id>.txt` (from the client above).
  - Tournaments: https://www.playok.com/en/go/ links to `/en/tournaments/?g=go`.
  - No paid tier found (`/en/premium.phtml` returns 404).

### Comparison with `playok.ts`
- **Connect / auth:** MATCHES.
  - Same socket and Origin. Hello with `ver:263` (playok.ts:271) as the bot does.
  - We log in via `login.phtml?js=1` → JSON `ksession` (playok.ts:260-264); Korzh scrapes the cookie. Both work.
- **Keepalive:** DIFFERS. Korzh sends `{"i":[]}` every 5 s; we send it every 30 s (playok.ts:272) and answer `[1]`
  with `[2]` (playok.ts:287).
  - Our interval comes from go.js, so it is probably right. If PlayOK drops idle mobile sockets, compare with go.js
    again. UNKNOWN.
- **Join / leave / sit / start:** MATCHES. `[72,t]`, `[73,t]`, `[83,t,seat]`, `[84,t,…]`, `[85,t]`.
- **Moves:** MATCHES. Sent as `[92,t,0,row*19+col,0]`, pass 400, continue 441 (Korzh) = ours (playok.ts:33).
- **Incoming moves:** DIFFERS. Korzh reads 91/92 moves as strings in `s` (`"d-4"`, `"-"` = pass); we decode the
  numeric `i` values (playok.ts:124-145, 341-360). Both may be present (Korzh's `ver:260` vs our `ver:263`). Ours is
  tested, so not a bug; UNKNOWN which is canonical.
- **Undo / resign:** MATCHES. `[93,t,1,2,0]` ask, `[93,t,2,2,0]` allow, `[93,t,4,0]` resign = ours (playok.ts:35).
- **Chat:** MATCHES. `[81,t]` + text.
- **Clock:** MATCHES in substance.
  - Korzh reads a fixed 25-int `[90]` (times at i[22]/i[24], byo-yomi stones at i[11]/i[12], `i[2]==53` = scoring).
  - We parse the block structure (playok.ts:65-94), which is more robust.
- **Presence:** MISSING. `[87, t, 1|0]` = opponent present / left the table (Korzh). Our `onLine` has no case 87
  (playok.ts:286-362). **Worth it**: show "opponent left the table" (and a likely loss by leaving) instead of a
  silent clock.
- **Game end:** our record `[95]` + SGF RE (playok.ts:452-460) is better than Korzh's text matching of "resigns".

### Features not used yet
- **Opponent presence [87]:** **worth it** (small).
- **Player stats page** (`stat.phtml?u=&g=go`, HTML): **maybe**. Profile tab with rating history; needs HTML scraping.
- **Game record by id** (`/p/?g=go<id>.txt`): **maybe**. Lets "My games" link a finished game's SGF. We already get
  the SGF at game end via [95].
- **Tournaments** (`/en/tournaments/?g=go`): **skip** (HTML, scheduled events).
- **Lobby chat / private messages:** **skip**. New accounts can't chat anyway (server-features.md:123).
- **Rating list:** none public; **skip**.

### Only by observing traffic
Whether 91/92 carry string moves in `s` alongside the numbers for `ver:263`. The full meaning of [87]. Whether
go.js's keepalive is 30 s or shorter on mobile.

---

## 6. Little Golem

### Public sources
- **Official docs repo:** https://github.com/malaschitz/little-golem-doc at `7603990e83a7cbf0207fea05356cbecc8a3b4b75`
  (2026-12-01), which builds https://docs.littlegolem.net/.
  - The API page was deleted in `23e402f448a2d6ad23d68e82dd39dfef6f1eb642` (2025-12-18, message "bots"), and
    https://docs.littlegolem.net/api/ now returns 404.
  - Last version (`ebe5eacf643c748a5f1e2e5fa14ea6a0788b1ad9`):
    https://raw.githubusercontent.com/malaschitz/little-golem-doc/ebe5eacf643c748a5f1e2e5fa14ea6a0788b1ad9/content/en/api.md
    - `POST https://api.littlegolem.net/admin/loginPassword {email, password}` returns `valid`, `token`, `on_move`,
      `players`, `games`, `email`, `ulid`, `vacation`, `mobile_key`, and
      `player{plid, real_name, membership, country}`.
    - `GET /trn/trndetail/{trnid}` (e.g. `go19.cv.GO9.53.2.1`) with header `Authorization: <token>` (no "Bearer").
      Its game entries include `messages`, `expire_time` and `moves[{nmove, plid, movetime, jmove, dmove}]`.
- **Bot rules** (since 2026-01-01): bots play only casual games challenged by humans; bot accounts need approval.
  ConnorGo is not a bot and must stay that way.
  https://raw.githubusercontent.com/malaschitz/little-golem-doc/main/content/en/bots.md , https://docs.littlegolem.net/terms/
- **Old endpoints are gone** (checked 2026-12-03):
  - `/jsp/info/player_game_list_txt.jsp?…` → HTTP 410.
  - `/servlet/sgf/<gid>/game<gid>.txt` → HTTP 410.
  - `/jsp/game/game.jsp?gid=` → homepage.
  - The old Selenium bot jerry910525/littleGolemAutoFighter (`ecf88520c28e15f3ed7f431ec14cc6b3f4bb3d4e`) used them:
    https://raw.githubusercontent.com/jerry910525/littleGolemAutoFighter/main/main.py
  - Don't build on these.

### Comparison with `littlegolem.ts`
- **Login:** MATCHES. Same endpoint and body. The `player{plid, real_name}` shape agrees with our read of
  `d.player.plid` (littlegolem.ts:160-168).
- **Auth header:** DIFFERS (benign). The 2024 doc sends the raw token; we send `Bearer <token>` (littlegolem.ts:195,
  212), as the current app does. Keep it, but if 401s appear, try without "Bearer".
- **Moves:** `jmove` / `nmove` / `moves[0]` = setup MATCHES the doc's move fields (littlegolem.ts:7-18).
- **Polling:** DIFFERS (efficiency, likely cause of "too many requests").
  - `refresh()` calls `/games/mygames` and then `/games/gamedetail/<gid>` for **every** game, including `recent`
    finished ones, every 60 s (littlegolem.ts:281-306).
  - We already back off on 429 (littlegolem.ts:173-181).
  - The login reply's `on_move` (and mygames' own fields) could gate detail fetches to games whose state changed.
    **Worth it.**
- **Chat:** POSSIBLY REDUNDANT. Game entries in the documented JSON carry `messages`. If `gamedetail` has them too
  (unverified), the HTML scrape of `/web/game-chat` (littlegolem.ts:209-237) could go, leaving the website cookie only
  for withdrawing invitations.
- **Invitations, sendmove, players/search, gameexport:** UNKNOWN publicly (not in the doc). Ours is from the app
  (server-features.md:100-111).
- **Resign:** `jmove "resign"` only on your own turn: from the app, UNKNOWN publicly.

### Features not used yet
- **Gate polling on `on_move` / changed games:** **worth it** (fewer requests, fewer rate limits).
- **Tournaments** (`/trn/trndetail/{trnid}`): **maybe**. Read-only standings for Go tournaments the player is in.
  Joining tournaments is website-only and UNKNOWN.
- **Game messages from JSON** (`messages`): **worth it** if present (drops HTML scraping).
- **Vacation flag** (`vacation` in the login reply): **maybe**. Show "on vacation" so the person knows clocks are paused.
- **Membership** (`player.membership`): treat as read-only. Paid-membership features (if any; unverified) are
  **off-limits**.
- **Old JSP/servlet SGF and text lists:** **skip** (HTTP 410).

### Only by observing traffic
Whether `gamedetail` includes `messages`. The current tournament list endpoint. Whether the token still works without
"Bearer". Invitation and decline endpoints beyond what server-features.md records.

---

## Cross-server summary of likely bugs / quick wins

1. **Fox rematch game id:** fox.ts:380 builds the room key from MatchStartEvent fields 6/7; openfoxwq names 14/13 as room
   id parts 3/4. Verify with a capture.
2. **Tygem rejoin:** qGo documents resume packets (0x8e/0x86/0x8d/0x81). We drop the game on any disconnect
   (tygem_play.ts:775-782).
3. **Little Golem:** N+1 polling every minute (littlegolem.ts:281-306). Gate it on `on_move` / changes.
4. **PlayOK:** handle `[87]` opponent presence (playok.ts:286-362).
5. **Yike:** show `Result.cmt[]` commentary; drop the trailing slash on `/v2/golive/dtl/` (yike.ts:115).
6. **Fox:** game history/SGF (`TXWQFetchChessList` / `TXWQFetchChess`), automatch pool sizes, withdraw invitation,
   force count.
7. **Tygem:** hard-coded server IPs (tygem.ts:14-16, tygem_play.ts:14, tygem_ai.ts:12). qGo fetched a server list instead.

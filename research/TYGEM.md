# Tygem protocol notes

Notes on what the official Tygem clients send, for `ts/packages/core/src/tygem_play.ts` (and `connorgo/tygem_play.py`).
No Tygem client code is kept in this repo; references below name its functions only.

## Capture 2026-12-04: official Android app during a game against ConnorGo

Official Tygem Android app (`com.tyo.lite.tygem`), account aoeui1, Global server `101.33.79.65:12420` (WebSocket),
08:44-08:47. A 5-minute 9×9 game against ConnorGo: the app accepted ConnorGo's challenge, 9 moves, about a minute idle
on each side, then the app resigned. Packets the app **sent**, by command (bodies are XOR'd with the session key, so
only commands and timing are known):

| Command | Count | When |
|---|---|---|
| 125 TIME | 86 | once a second through its **own** turn only (none on the opponent's), e.g. 08:44:54-08:45:09 every second while thinking, then its move |
| 78 PONG | ~every 11 s | answer to PING 77 |
| 124 MOVE_EX | 4 | its moves |
| 104 MOVE | 1 | a game-record line (STO/SKI/WIT); which one isn't known (encrypted) |
| 112 LOSE | 1 | its resignation |
| 68, **58**, 56, 101, 70 | 1 each | accepting the challenge: INVITE_RSP, JOIN_INTEGRAL, JOIN_REQ, GAME_WHO_REQ, MATCH_RSP |

### TIME every second
In the Tygem web client the board clock raises `BE_LOCALTIME` each second while the local player's clock runs; the
room turns that into `SCMD_GameTimeInd(localTime, remoteTime)`, i.e. PK_GAME_TIME_IND (125) with both clock words. The
receiver's `RCMD_GameTimeInd` sets the sender's clock from it (`SetDaekukTime`), so it is what the other app shows
for our clock while we think. ConnorGo sent TIME only after its own move. Now: every second while our clock runs
(not before the first move, not in a halt, not while a move is going out, not after the game), same body as before:
room, owner, 1, my clock word, theirs (little-endian).

### Command 58 = PK_GAME_JOIN_INTEGRAL
With working servers configured (the server's WORKINGINFO notice; the client calls it "integral" mode), the client's
join (`groomno, bok, masterkey, gpword`) is not sent as JOIN_REQ: it goes as 58 to the **main** server with the lobby
room number. When the main server sends the 58 back (`RCMD_GameJoinIntegral`), the client sends the same body on as
JOIN_REQ (56), which its room routing turns into the working server's room number and sends to that server. A rejoin
after a drop goes the same way (master key 1). Creating a room has the same pattern with 71 (CREATE_INTEGRAL) before
CREATE_REQ; ConnorGo's CREATE_REQ to the main server is accepted as it is, so that one is unchanged.

ConnorGo now does the same: `PlaySession.joinRoom(room, masterkey)` sends 58 when working servers are known and sends
the main server's answer on as 56; with no answer in 3 s it sends 56 directly (how it joined before, which Tygem
accepted). With no working servers known it sends 56 directly.

## 2026-12-04 (test26): "'xenograph' is currently negotiating another game"

The Tygem Android app couldn't challenge ConnorGo: its "9-Line Request (Friendly)" showed at once "'xenograph' is
currently negotiating another game. Please try again later." — with ConnorGo Active or Watching alike.

- That text is the requester's `WARN_REJECT_REQ_OTHERINVITE`, shown for an INVITE_RSP with response
  **REJECT_OTHERINVITE (11)** (`RCMD_GameInviteRsp`). Other answers: 0 REJECT_BUTTON (no), 1 ACCEPT_DAEKUK,
  10 REJECT_ONDAEKUK (playing), 12 **REJECT_SETUP** (doesn't take requests; `WARN_REJECT_REQ_SETUP`), 13 LIMITCONDITION,
  14 LIMITPERSON, 15 LACK_GAMEFEE, 19 **REJECT_TIMEOUT** (`WARN_REJECT_TIMEOUT`), 20 NOT_FOUND_USER, 21 LIMITCONDITION_SELF.
- Invitation kinds (`Gcn.INVITEPOS_*`, byte `pos`): 0 INVITE (into a room), 1 GAMEREQ (19×19), 2 GAMEJOIN ("join my
  room"), 10 GAMEREQ9, 11 GAMEREQ11, 12 GAMEREQ13, 100 GO_SERVER, **101 GO_LINE9**, 102 GO_SCORE, 103 GO_OMOK,
  104 GO_OMOK_RENJU. 100+ are Tygem's separate "Go Server" games: on a yes the requester goes into that service
  (`ViewGo_DoAction(GAMESESSION_9LINE_MANUALMATCH, …)`), not into a game room. The "9-line request" buttons map to 101
  (`IDC_BTN_GOSERVER_9LINE_REQ`, `ID_RMMENU_MATCH_GOSERVER9`); the regular 9×9 request is 10 (`IDC_BTN_GAMEREQ9`).
- ConnorGo answered **every pos it didn't know** (anything but 1, 10, 12) with 11 — before it even looked at its
  availability. So a 9-line (Go Server) request always read "negotiating another game". ConnorGo now answers those with
  REJECT_SETUP and tells the person what came in. It can't play Go Server games, so a regular game request (9×9,
  13×13, 19×19) is what reaches it; Watching answers regular requests with REJECT_SETUP too, and 11 is only sent when
  ConnorGo is in fact starting another game (its own challenge was just accepted).
- The requesting client keeps a request 15 s (`Bcn.TIME_WAITREQ = 15e3`); a later yes is ignored. ConnorGo let the
  person accept for 20 s and never answered a request it let run out. Now every request to ConnorGo is answered: yes,
  no, **0 after 14 s unanswered** (and for a yes that comes later), REJECT_SETUP when signing out with it open.
  (Round 6 sent REJECT_TIMEOUT 19 there; corrected 2026-12-04, see below: no client sends 19.)
  Outgoing: the Tygem client has no "cancel invitation" packet; the receiver's own box (7 s) ends it. Settings
  (MATCH_REQ / MATCH_RSP) already end with a MATCH_RSP or UNJOIN on every path (decline, expiry, host gave up, no start).

## 2026-12-04: cmd 220 = PK_GAME_IMMEDIATE_IND (the server's auto-match offer)

Capture of the official Android app (account aoeui1): a stranger, sunwoolim, "sent a game request"; the box closed by
itself after ~4.6 s and the app sent **cmd 220**, not 68. Body (XOR key 02 39 90 80, first 48 bytes decoded):
`01 04 00 00 | 'sunwoolim' (15) | 0b | 'aoeui1' (10) | …`, ~200 bytes.

- In the web client, 220 is `PK_GAME_IMMEDIATE_IND`: `m_Type` (0 = TYPE_PACKET_REQ, 1 = TYPE_PACKET_RSP),
  `m_PlayType` (4 = PLAY_TYPE_SERVER_AUTO_MATCH_LINE19, 5 = …_LINE9), `m_Response`, `m_bAutoReject`, `m_RecvID[15]`
  (body 4), `m_RecvBDRank`, `m_RecvNick[10]` (20), rsvd, ccode, path u32, avatar u16, flag, rsvd, level, rsvd[2],
  game count, T-point i64, then the same block for the sender (`m_SendID` at 52), then win/loss counts and a
  win/loss string.
- It is **not** an answer to an INVITE_REQ: it's the server's auto-match ("search the lobby for a partner") offering
  this user as the partner for someone's automatic matching (`RCMD_GameImmediateInd`: "서버에서 자동매칭(대기실유저검색)으로
  초대가 되었다"). The client shows a box with a 5 s timeout (`MB_PROGRESSTIMEOUT5`) and answers with the same packet
  (`SCMD_GameImmediateInd_ForAutoMatch`): m_Type 1, m_Response 1 (yes) or 0 (no / ran out), m_bAutoReject (1 when
  its settings refuse game invitations, sent at once without a box), m_RecvID := m_SendID, the rest as it came. The
  capture is exactly that: `01 04 00 00`, RecvID = sunwoolim, RecvNick still aoeui1.
- ConnorGo didn't handle 220 at all, so those offers went unanswered. It now answers each offer at once with a no
  and m_bAutoReject 1, as the client does with game invitations turned off. ConnorGo can't follow an auto-match
  through: after a yes the client waits for the creator's "join my room" in its auto-match steps. Each offer goes in
  the declined list.
- Ordinary requests (INVITE_REQ 67): the client's request box (`MB_PROGRESSTIMEOUT7`) running out goes down the same
  path as No, `SCMD_GameInviteRsp(…, REJECT_BUTTON = 0)`. No client code sends REJECT_TIMEOUT (19); it only displays
  it. So ConnorGo now closes a request it let run out with 0, not 19.

## 2026-12-04 (test27): the profile's request buttons, and answering a request in ConnorGo

- The user box (Search ID → profile) in the client: the head button is "19-Line Request" (`BTN_LINE19_REQ`, or
  `BTN_LINE19_REQ_FRIEND` for the friendly variant) = `IDC_BTN_GAMEREQ` → **pos 1** (INVITEPOS_GAMEREQ, a regular
  19×19 room game). The middle row has "9-Line Request" (`BTN_LINE9_REQ`) = `IDC_BTN_GOSERVER_9LINE_REQ` → **pos 101**
  (Go Server), then omok / renju / score (Go Server too). A regular 9×9 request (`IDC_BTN_GAMEREQ9`, pos 10) isn't on
  that box. So the profile's 9-line button is a Go Server game, and ConnorGo's REJECT_SETUP for it (the app's "set up
  his status no invitation" message) is right; nothing regular is refused. The first 48 body bytes of 67 are the two
  players; pos is body byte 56, past the part decoded in the capture.
- cmd 163 ~4 s before each 67 is FIND_REQ (look up a player by id; ConnorGo uses it too): the profile being opened.
  It doesn't matter for the request.
- ConnorGo had no way to answer a request: it was only a line in the player list. Each request to ConnorGo is now an
  invitation card (`ev: "invite"`, `secs: 14`) at the top of the Play tab whatever server is picked there, with a
  countdown and Accept / Decline. It's withdrawn (`invite_gone`) when answered, run out (INVITE_RSP 0 at 14 s) or
  closed. Accept = INVITE_RSP 1, then the host's "join my room" (pos 2) is joined (58 / 56) as before.

## 2026-12-04 (test31): the host's game settings, and what dolsel means

- After ConnorGo accepts a request, the Tygem app (host) sends its settings (MATCH_REQ 69). They were only a row in
  the Tygem view of Play, so with Play on another server there was nothing to answer; ConnorGo's expiry then said no
  and left, and the app sat in an empty room. They're now a card in the same box as the request (`ev: "invite"`,
  `kind: "settings"`, `challenge_id: "set:<host>"`, `secs: 120`): all the terms, the countdown, Accept (MATCH_RSP 1)
  / Decline (MATCH_RSP 0 + UNJOIN). Not answered in 120 s: the same no, now on a real timer (it used to run out only
  when the list happened to be redrawn). The host withdrawing (response 3) takes the card away.
- **dolsel** (settings 69 / 70 and MATCH_IND 113) = the colour of the packet's **sender**: **1 = the sender plays
  White**, 0 = Black, 2 = by lot. In the client: the settings text is "White: sender vs Black: receiver" when dolsel is
  1 (and the other way round for 0); MATCH_IND (built from the host's settings, host = sender) has
  `GetWhite() = dolsel != 0 ? host : partner`. Answering, the receiver's dialog flips the colour and swaps sender and
  receiver (`SwapColor`, `SwapName(false)`), so the answer's dolsel is from the answerer's side. Live: the Tygem app
  hosting as White (the stronger 7k giving 4 stones) sent 1.
- ConnorGo read 1 as "the sender plays Black". Between two ConnorGos that was consistent (the game colours came out
  right), but against the Tygem app it said "you play White" for Black, and `agreedColour` would have given ConnorGo
  the wrong colour in a game the app hosts. Fixed: the offer says "you play Black · 4 handicap stones for you",
  agreedColour follows the same reading, and ConnorGo's own settings send 0 for "I (the host) play Black", so the
  app's settings screen shows the right colours. The start notice ConnorGo sends as host has the same bytes as
  before.
- Handicap stones (daekukrule > 1) are always Black's.

## 2026-12-04: the official app's other packets (217, 149, 83, 198)

Capture of the official app (client → server). It keeps two WebSockets: the lobby (101.33.79.65:12420) and, per game,
a game server (e.g. 43.155.210.181:12420). Lobby at sign-in: 165 LOGIN_REQ, 17 GAMES_REQ, 217 ×2 (12 bytes), 20
WHO_REQ, 145 USERINFO_REQ, 149 (8 bytes), 83 (8 bytes). Opening a profile: 163 FIND_REQ, 67 INVITE_REQ, 71
CREATE_INTEGRAL. Game server: 153 LOGIN_KEY, 54 CREATE_REQ, 198 (44 bytes) ~3 s later, 69 MATCH_REQ, 113 MATCH_IND.

| cmd | name (web client) | what and when | ConnorGo |
|---|---|---|---|
| 217 | PK_DB_NOTIFY_IND | a general "DB notify" with a type: at sign-in `SCMD_DBNotifyInd(AUTOMATCH_SETUP)` (with GAMES_REQ, after login: asks for its auto-match options) and `SCMD_DBNotifyInd(USERNUMBER)` (after its own user info: event user number); also used for gibo upload, hongbao, auto-match setup changes. Types: 0 ANALYZER_COUNT, 1 EVENTREWARD_INFO, 2 EVENTACQUIRE_INFO, 3 USERNUMBER, 4 PCBANG, 5 MEMBER_NOTIFY, 6 IMMEDIATEMATCH_INFO, 7 MANNERBADGE, 8 MATCHMONEY, 9 CHATLIMIT, 10 USERCASH_INFO, 11 GIBOUPLOAD_IND, 12 ZEN6_INFO, 13 SERVER_OCCUPY, 14 ITEMPERIOD_INFO, 15 AUTOMATCH_SETUP, 17 HONGBAO_IND, 18 HONGBAO_WIN | not sent: client options, events, cash |
| 149 | PK_GET_FRIENDLIST_REQ | its friends list | not sent: client UI |
| 83 | PK_SERVER_INFO_REQ | the server list (`RCMD_ServerInfoRsp` → `OnServerInfo`) for its server picker | not sent: client UI |
| 198 | PK_GET_NEGITYPE_REQ | sent by the host's game-settings dialog (`SCMD_GetNegiTypeReq`, type 2) when the two players have the same server code: room u16, type, rsvd, host id[15] + rank, partner id[15] + rank (36-byte body; 44 with header and CRC). The answer (PK_GET_NEGITYPE_RSP: result, `nNagiRestMoney`) only adjusts the dialog's "negi" (내기, a game-money stake) box (`OnAdjustNegiType`) | not sent: neither the server nor the opponent needs it for the game (ConnorGo hosts without it, verified live), and ConnorGo offers no game-money stakes |

So nothing to add: the packets that matter for a game (163, 67, 68, 58, 56, 101, 69, 70, 113, 125…) ConnorGo already
sends as the client does; 71 before CREATE_REQ is the one difference left (round 5: ConnorGo's direct CREATE_REQ
works).

## 2026-12-04 (test32): counting with the Tygem app

From the web client (`RCMD_GameDeadReq`, `ID_GAME_GEGA`, `ShowAfterBoth_ResultConfirm`, `RemoveDeadStoneReturnDaekuk`):

- **Asking** (ID_GAME_GEGA): only on your own turn (`WARN_MYGEGA`), only from move 10 on 9×9 and 100 on every other
  board (`SUSUN_ENABLE_GEGA_9` = 10, `SUSUN_ENABLE_GEGA` = 100: 13×13 isn't special), and one request at a time (the
  asker's DEADSTONE_RIGHT / DEADCONFIRM_MINE flags; asking again while they're set does nothing). The asked app shows
  a box for **7 s** (`MB_PROGRESSTIMEOUT7`) and answers DEAD_RSP 1, or 0 when tapped No or when it runs out. It
  **ignores** a request (no box, no answer) while its "counting on" flag (`GAME_EX_GEGA_ON`) is set, and a host that
  has its own request open ignores the other's.
- **Counting**: on a yes both clients enter counting; the host sends STORE_INFO START_DEADSTONE and SHOW_AUTOGEGA,
  each asks the server to count (PK_COUNTING_REQ 246). Each then shows the result box (`LS_RESULT_Q`) for **20 s**
  (`MB_PROGRESSTIMEOUT20`); its answer, or a no when it runs out, goes out as STORE_INFO WHITE/BLACK_RESULT 0/1 plus
  USER_IND CHILD_RESULT_RSP 0/1. The client leaves counting only when it has **both** answers
  (`ShowAfterBoth_ResultConfirm`: both yes → DONE; else "<who> disagreed on the result. Going back to the game"
  and `RemoveDeadStoneReturnDaekuk`, which clears GEGA_ON and sends SHOW_AUTOGEGA 0).
- Live case A (ConnorGo asked; the app tapped yes, then let the result box run out): the app's 107 DEAD_RSP, 104,
  246 COUNTING_REQ, then 20 s later 131 + 123 = its no. Right as ConnorGo read it. The 104 lines during counting are
  record lines (the client knows INI, CRE, SHO, REM, MOV, SUR, STR, PDT, SKI, STO, WIT); ConnorGo reads only STO,
  SKI and WIT, so they're not taken for moves.
- **The bug**: on their no, ConnorGo went back to play without sending its own answer. The app never got both
  answers, stayed in counting with GEGA_ON set, and from then on ignored ConnorGo's requests (B), ignored ConnorGo's
  yes to its own request and closed that leftover round as "aoeui1 disagreed" (C), and its own Counting button did
  nothing (its request flags were still set). Fixed: ConnorGo always sends its answer (its no when theirs came first,
  or when its own 20 s run out), then SHOW_AUTOGEGA 0 as the client does when going back to play.
- ConnorGo now asks by the client's rules (own turn, 10 / 100 moves, one at a time, not while theirs is open); a
  request of ours with no answer is over after 15 s (the box answers within 7 s), and it can be withdrawn (Tygem has
  no packet for that: a yes that still comes starts counting, as in their app). A request of theirs while ours is
  open: the host's stands, as in the client.
- In direction C ConnorGo's answer is what the asked client does: DEAD_RSP 1, then (host) START_DEADSTONE +
  SHOW_AUTOGEGA and PK_COUNTING_REQ (`CalculateState_AutoGega(2)`), then its result answer.

### Accepting a challenge from the Tygem app
App: 68 INVITE_RSP -> 58 -> 56 -> 101 GAME_WHO_REQ -> 70 MATCH_RSP. ConnorGo: 68 (answer) -> on the host's "join my
room" invitation (INVITE_REQ pos GAMEJOIN), 58 -> 56 (after the main server's answer) -> on JOIN_RSP, 101 -> 70 when the
settings are accepted. (If ConnorGo is still in a finished game's room it first leaves it with 61, as before.)

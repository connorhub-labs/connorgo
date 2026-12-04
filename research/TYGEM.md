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

### Accepting a challenge from the Tygem app
App: 68 INVITE_RSP -> 58 -> 56 -> 101 GAME_WHO_REQ -> 70 MATCH_RSP. ConnorGo: 68 (answer) -> on the host's "join my
room" invitation (INVITE_REQ pos GAMEJOIN), 58 -> 56 (after the main server's answer) -> on JOIN_RSP, 101 -> 70 when the
settings are accepted. (If ConnorGo is still in a finished game's room it first leaves it with 61, as before.)

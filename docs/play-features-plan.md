# Plan: everything players can do, on every server

Goal: anything a player can do in a server's own client, they can do in ConnorGo. Built server by server, each one
tested two-sided (our main account in ConnorGo against a second account) before moving on. What each server offers
is in [server-features.md](server-features.md).

## Shared pieces (built once, used by every server)

The page asks the core what a game allows (`game.caps`) and shows only those controls, so a server without undo
shows no undo button.

| Piece | Page | Core (adapter) | Event to the page |
|---|---|---|---|
| Undo | "Ask for undo" when it isn't your turn; a card "X asks to undo — Allow / Decline" | `undo_request`, `undo_accept`, `undo_decline` | `undo` {game_id, by, state: asked/accepted/declined} then `game` |
| Chat | chat strip under the board, with sending/sent/failed feedback | `chat` {text} | `chat` {game_id, user, text, mine, t} |
| Pause / adjourn | Pause / Resume; "paused" on the clock | `pause`, `resume` | `clock` (paused) |
| Add time | "Give 1 min" to the opponent | `add_time` {seconds} | `clock` |
| Draw | Offer draw / Accept | `draw_offer`, `draw_accept` | `notice` + `game` |
| Cancel early | "Cancel game" while allowed | `cancel` | `game` |
| Score estimate | Estimate button where the server allows it | `estimate` | reply only |
| Game setup | handicap, komi, colour, rules, board size, time system, ranked/free/teaching, private | `create_seek` fields | – |
| Challenge a player | from a player's profile | `challenge_user` | `seeks` |
| Choose who answers your open game | list of players who answered, Accept / Decline | `seek_accept_user`, `seek_decline_user` | `seeks` |
| Automatch | Find me a game (with preferences) | `automatch_start`, `automatch_cancel` | `seeks` |
| Rematch | after a game | `rematch` | `seeks` |
| Conditional moves | (correspondence) plan a reply tree | `conditional_set` | – |

## Order

1. **KGS** (second account ready): undo, chat, add time, choose/decline who answers, game setup (handicap, komi,
   free/ranked/teaching, private), automatch, challenge a player, rematch. Retest everything already working.
2. **OGS**: undo, chat (game + observers), pause/resume, cancel early, conditional moves, game setup, automatch,
   challenge a player. Needs a second OGS account.
3. **IGS**: undo (`undoplease` / `undo` / `noundo`), say (chat), adjourn and continue, time systems. Needs a second
   IGS account.
4. **DGS**: game messages with moves, vacation awareness, delete early, waiting room options. Second DGS account.
5. **Fox**: undo, chat, draw, score estimate / force count. Second Fox account.
6. **Tygem**: undo (stop auto-declining), chat, draw, counting dispute. Second Tygem account.
7. **PlayGo**: chat, AI review link, matchmaking options. Second PlayGo account.
8. **PlayOK** (playing, after watching): undo, draw, chat, tables. Account.
9. New servers once accounts exist: Little Golem, BadukPop, then GoQuest and WBaduk (protocol recording first).

Each step ends with: unit tests, a two-sided test script on the Pi (aoeui1 through the VPN, the second account from
home), an Android build, and a short note to Chris of what was found and fixed.

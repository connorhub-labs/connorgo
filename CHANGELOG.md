# Changelog

ConnorGo checks this file and the version in `pyproject.toml` to tell you about updates (Me → Updates).
To release: on a branch, add a `## x.y.z` section at the top with short bullet points people will read and bump
`version` in `pyproject.toml` to match, then open a pull request into `main` and merge it once its checks pass. Every
install sees it within a day.

## 1.0.0

- **While Gobana is in testing, there's a Report button on every screen** (in the top bar, on cards, and in a game in
  place of Log). It takes a picture of the whole screen, asks what's wrong, and sends both with that screen's log (a
  game's connection log, or the app log lines about the server you're looking at) and the usual diagnostics, with names,
  emails, IP addresses and passwords removed. You can leave the picture out and see everything before it's sent; it
  says when the report is sending, sent (with its number) or failed (Try again keeps your text).
- **Players → People has an Add contact button**: open the profile file someone sent you, scan their code, paste
  their message, add a friend by username, or meet them in a Wi-Fi lobby or club. The Android app also accepts
  profile cards shared to it (Share → ConnorGo). Every install now has its own id from the first launch, so profiles
  shared by people who never opened a Wi-Fi lobby or club can be added too.
- **Languages:** Me → Settings → Language. ConnorGo is translated into Simplified and Traditional Chinese,
  Korean, Japanese, Russian, Ukrainian, German, French, Polish, Czech, Vietnamese, Thai, Spanish and Brazilian
  Portuguese, with the Go terms players of each language actually use. Messages from the Go servers themselves,
  player names and chat stay as sent. Mistakes in a translation can be reported from
  Me → Report a problem.
- Me → Servers: choose **Play**, **Watch** or **Hidden** for each server, and see whether it has live or
  correspondence games. Play signs in with your login; Watch watches as a guest (your login isn't used) and shows the
  server only under Watch; Hidden disconnects it. KGS and DGS need an account even to watch. Saving a login for a
  server you only watch switches it to Play. The experimental servers start hidden.
- KGS: an open game you post now starts when someone answers it (before, the game never began).
- KGS: after ConnorGo restarts, your unfinished games are back in My games; the clock shows your byo-yomi periods
  during main time (it showed none).
- KGS games: **Ask for undo** (your opponent can allow or decline), **chat** with your opponent under the board,
  **Give 1 min** to your opponent's clock, and **Rematch** at the end (same rules, colours swapped).
- KGS new games: under More options choose handicap, komi, rules, your own main time and byo-yomi, private, and
  **Invite a player** by name (they get the invitation in ConnorGo, or as a KGS message). Tick **Let me choose who
  plays** to pick from the people who answer instead of starting with the first. **Automatch** has its own card.
- OGS games: **Ask for undo** (allow, decline, or withdraw your own request), **chat** with your opponent (earlier
  messages show when you open the game), **Pause** / **Resume clock**, **Cancel game** at the very start (no result),
  and **Rematch**. OGS new games get the same More options as KGS (handicap, komi, rules, time, private, invite a
  player by name), a challenge sent to you shows as an invitation you can accept or decline, and **Automatch** pairs you
  by board size, speed and rank range.
- IGS games: **Ask for undo** (declining makes it a no-undo game, as IGS does), **chat** with your opponent,
  **Give 1 min**, and **Rematch** with the same board and clock. A game that ends by counting now shows its result (it
  stayed in scoring), an accepted challenge no longer stays in the list, and the board says IGS starts counting after
  three passes in a row.
- DGS: game **invitations** show as cards you can accept or decline; in a free-handicap game Black **places the
  handicap stones** by tapping (or uses the standard points) — before, the game couldn't start; **messages** to your
  opponent go with your next move, and theirs show under the board (your private notes stay out); **Cancel game**
  deletes a game in its first moves; DGS errors read in plain words.
- Fox (experimental): **invite a player** by their Fox name (board, time, colour, handicap) from Play, and
  invitations to you show as cards to accept or ignore — before, Fox didn't treat ConnorGo as online, so they never
  arrived. In games against people: **Ask for undo** on your turn (Fox takes back your move and the reply, as the
  Fox app does), **Offer draw**, **Ask to count** (if your opponent agrees, Fox counts the board and you both accept its count or keep
  playing; two passes in a row also end the game with Fox's count), **chat** with your opponent, and **Rematch** at the
  end (a rematch request to you shows as an invitation). You're told when your invitation is declined and when your
  opponent loses their connection. Komi and winning margins now show in points (Fox counts Chinese-rules games in
  stones, so they showed half). A game picked up again after ConnorGo restarts shows its moves so far (it started from
  an empty board). A very short game shows as void, as Fox scores it.
- Tygem (experimental) games against people: **Ask for undo**, **Offer draw**, **Ask to count** (your opponent
  agrees or keeps playing; two passes also start counting), and **chat** with your opponent. Checked against Tygem's
  own client: moves after an undo now arrive (ConnorGo dropped them), colours match what you agreed, and games in
  Tygem's newer rooms work. **Handicap games** (2 to 9 stones, no komi, White moves first) — the Tygem app offers
  handicap whenever your ranks differ, and before, ConnorGo couldn't accept. Watching a Tygem handicap game shows its
  stones. A second game right after the first now starts (Tygem refused it), a declined challenge says why in plain
  words, and a game resigned in its first few moves shows as cancelled, as Tygem records it.
- PlayGo (experimental) games against people: **Challenge a player** by their PlayGo name (board, time, colour,
  handicap) from Play, withdraw it while it waits, and challenges to you show as cards to accept or decline. In games
  from a challenge: **Ask for undo** (if declined, PlayGo lets you ask again after 30 seconds), and **Pause** /
  **Resume clock**. **Force count** when PlayGo judges the game decided, and **Cancel game** in an automatch game
  before both players have moved. Handicap games start with White to move, and games counted by PlayGo show the
  winning margin (it was blank). **Emotes**: send the ones on your PlayGo emote wheel (the four free ones if you
  haven't set one), one every 10 seconds, until 15 seconds after the game ends; your opponent's show on their name
  for a few seconds. PlayGo has no chat, so there's no chat box.
- **Me** is one card per server: status, rank and record, Play / Watch / Hidden and the saved login together (tap to
  open). Each server shows once; the separate logins page is gone.
- **Watch** has a Live / Correspondence switch, each with only its own servers (OGS in both). **All live** is one list,
  strongest players first across servers. Game-stage buttons only show where the server says how far along games are.
  **Little Golem** games can be watched without an account.
- **Save SGF** and **Share** on every game screen (the phone app saves with Android's file picker, so any folder works).
- **Review**: a new tab for studying games. Tap Review in any game (live or over), open an SGF file, or start an empty
  board. Try other moves (each becomes a variation), mark points (triangle, square, circle, X, letters, numbers), write
  notes, jump around a move tree, and save it all as SGF. Several reviews stay open as tabs. Return to game goes back;
  a live game's new moves join the review as they're played. **Estimate score** (no AI) shows who is ahead and by how much.
- **Analyze with AI** on every game and review: ConnorGo doesn't run an AI, it hands the game to what you use: AI Sensei,
  ZBaduk, the game's own server (OGS has AI review on its game page), an app on your device (KaTrain, Sabaki, BadukAI...)
  or any website you name. Ask each time, or set your choice once in Me → Settings → AI analysis.
- **Study** (was Review) has three parts: your reviews and games, **Problems** (thousands of life-and-death and tesuji
  problems from OGS's public collections, by level, with right/wrong answers, a problem of the day and a daily
  streak), and the **Joseki** explorer (OGS's joseki dictionary: tap a coloured move to follow a corner sequence,
  with notes; ideal, good, mistake and trick moves shown in colour). No account needed.
- **Play on this device:** two people on one phone, or the **practice bot** (a simple rule-based player, not an AI,
  that works offline). Pass, undo, resign; at the end tap groups to mark them dead and see the count.
- **Wi-Fi & clubs** (Play → Wi-Fi & clubs), on phones, tablets and computers: open a **lobby** anyone with ConnorGo on
  the same Wi-Fi can see and join. Chat, post game offers or tap **Match me**, and play each other directly. If the
  host leaves, the lobby moves to the next member. No server or account involved. (iPhones and iPads join and host by
  address: Apple doesn't let apps announce themselves on the Wi-Fi without special permission.)
- **Clubs** that meet on the Wi-Fi: start one, open its lobby at meetings, and everyone's copy catches up: roster
  (with each member's usernames on every server), announcements and meetings from the organizers, a **ladder** from
  games both players confirmed, and the games' records. Nothing is stored on a server; the founder's signature
  protects the club's details. Optional: a **Discord** link, and the organizer's **Google Sheet** (a small script the
  app gives you) to collect results, list meetings for people who missed one, and post results to Discord.
- **Your profile** (Me): a lobby name and which usernames you share. **Share my profile** sends someone a code with
  your usernames on every server; people you've saved update themselves whenever you meet in a lobby or club, and
  their games are starred in Watch.
- **Players** (new tab): everyone you follow in one place: saved profiles, your clubs' members, friends added by
  name and who's in your Wi-Fi lobby. For each server they're on: whether they're online (OGS, IGS and Tygem say;
  the others don't), **Challenge** through that server's own invitation (OGS, KGS, IGS, Fox, PlayGo, PlayOK, Little
  Golem, Tygem) and **Message** on servers with private messages (OGS, KGS, IGS). Messages you get show there with an
  unread dot. In a Wi-Fi lobby you can challenge a member directly.
- **Overall rank** (Me, and next to everyone in Players and lobbies): all your server ranks on one scale. Each
  server's rank is converted level by level using the 2020 go rank survey (OGS, KGS, IGS, Fox, Tygem, DGS), and
  ranks with few games, a "?" or a wide rating range count for less. Shows how sure it is ("3k ±0.8") and how much
  each server counted. The gaps between servers are also tuned to the people you know who have ranks on several
  servers. **Live and correspondence are ranked apart**: OGS's separate live and correspondence ratings are used,
  and DGS counts as correspondence. Ranks you share travel with your profile (only for servers you share).
  Little Golem (correspondence) and PlayOK (live) show number ratings, which the survey didn't cover: they're read
  roughly on the European rating scale (2100 = 1d) with a wide margin, so they matter mostly for people who play
  nowhere else.
- **Active / Watching** (Me and Play): one big switch. Active takes games on the servers you tick and watches on the
  rest; Watching takes games nowhere. Watching means signed in but unavailable: IGS's own "open" flag is turned off,
  Tygem answers "doesn't take challenges", PlayOK's own "ignore invitations" setting is switched on, and elsewhere live challenges are declined (listed under the switch).
  Correspondence invitations always come through, and going unavailable withdraws your live open games and automatch.
- **Share my profile / Contacts** (Me): Share my profile shows a code to scan in person and sends a message through
  the phone's share menu (messages, email, chat). Contacts (was People) has Add a contact: scan their code in the app,
  or paste the message they sent.
- **Signed in / Signed out per server** (Me, replacing Play / Watch): signed out uses no login (a guest where the
  server has guests). Your last rank on a server you've signed out of still counts in the overall rank, marked with
  when it was last seen.
- **Pro broadcasts** (Me): Yike's live pro games and Fox's featured broadcasts have their own on/off card, apart from
  the servers you play on. Turning one on only watches as a guest; Yike no longer sits in the server list.
- **Pro games** (Study): links to the big pro game collections (Go4Go, GoBase, GoGoD, Andries Brouwer's database,
  Waltheri's pattern search, GoKifu); download a game there and open it here.
- **"Your move" alerts** when it's your turn in a game you don't have open (Me → Settings).
- **Board look** (Me → Settings): board colour, flat stones, coordinates on or off. **Voice countdown** says the last
  ten seconds of your own byo-yomi out loud.
- **Picture** on every game, review and problem saves a PNG of the board to send or post.
- **Plan moves** (OGS): while it's your opponent's turn, tap their likely move and your answer, a few moves deep; OGS
  plays your answers for you if they follow the plan.
- **Friends** (Me): players you follow on any server; when they're playing, their games come first in Watch with a ★.
- **Rating history** chart on your OGS card in Me.
- **Tournaments & ladders on OGS** in Play → OGS: upcoming site tournaments and the ladders, one tap to open them on
  OGS to join.
- Two new experimental servers to watch, no account needed: **PlayOK** (live tables) and **Yike** (pro broadcasts).
  Turn them on under Me → Servers.
- New experimental server: **Little Golem**, turn-based Go (9×9, 13×13, 19×19) with your Little Golem email address and password (Little Golem no longer accepts the login name).
  **Invite a player** by name (board, colour, rated or not, a message); invitations to you show with Accept /
  Ignore, and yours can be withdrawn. Moves, pass, resign and game chat. Little Golem counts the game itself a few
  minutes after two passes, with every stone on the board alive, so capture dead stones before passing; the result
  shows with the margin. Ratings show once you have rated games.
- PlayOK (experimental) now plays too, with a saved PlayOK login: **Open a table** (board, main time, byo-yomi,
  rated or not), optionally inviting a player by name (the table is then private), or **Sit down** at a table where
  someone is waiting. Invitations to you show with Accept / Ignore. In the game: moves, pass, resign, **Ask for undo**
  (and answer your opponent's), counting the PlayOK way (the player to move marks the dead groups, then the other
  agrees or goes back to play), **Rematch**, and leaving the table afterwards. In byo-yomi the clock shows the
  stones left in the period. New PlayOK accounts can't chat at
  first; PlayOK says so when you try.
- ConnorGo is now one program for every device, rewritten in TypeScript: Windows, Mac, Linux, and new **Android and
  iPhone/iPad apps** that run everything on the phone itself, so you don't need a computer that stays on.
- The computer downloads carry everything they need: setup takes seconds and downloads nothing more. New: a Linux
  installer (x64 and ARM64, e.g. a Raspberry Pi) and a Mac app in Applications.
- Updating is faster: Update now downloads the new version, checks it and restarts in a few seconds.
- Update now from an older version moves you to this one, keeping your logins, settings and game history. On a Mac it
  opens the installer, which asks for your password once.
- **Copy to another device:** a QR code on your computer puts your saved logins and settings on your phone (scan it in
  the app) or another computer, encrypted and once, over your home network. Tailscale isn't part of ConnorGo any more:
  phones use the app.
- Everything else works as before: every server, the experimental ones (still opt-in), game logs, problem reports,
  the tray icon and the commands.

## 0.9.9

- Windows setup no longer says "could not be set up" when ConnorGo installed fine. Its last check timed out because
  Windows tries IPv6 first for "localhost"; it now checks 127.0.0.1, waits longer, and treats a slow first start as
  success. The Mac installer and the tray icon got the same fix.
- No more console windows flashing on Windows when the Me tab checks Tailscale (for example after turning on the
  experimental servers).
- ConnorGo opens in its own window with the Go stone icon and no address bar (Start menu shortcut, tray icon,
  the end of setup, and the new `connorgo open`), using Edge or Chrome. Without either it opens a normal browser tab.
- The phone link in Me → Phone or tablet now has a QR code to scan with the phone's camera.

## 0.9.8

- Download and install: ConnorGo-Setup.exe for Windows and ConnorGo.pkg for Mac. They set ConnorGo up for your
  account, start it at login, and add a Go stone icon to the tray / menu bar (open ConnorGo, see whether it's running,
  restart it). Links are in the README's Download section.
- `connorgo uninstall` stops ConnorGo, removes it from login and uninstalls it (your logins and game logs stay).
- Updates keep the tray icon installed, and on Windows the tray is paused during an update so it can't block it.

## 0.9.7

The rest of the code review: many small fixes across ConnorGo.

- Problem reports: work for people whose computer username is part of "ConnorGo" (like "connor"), only read the end
  of long logs, and say plainly to check the preview for anything private before sending.
- Finished games: game records with large or rectangular boards, setup ranges, results on later nodes or a move in
  the first node now replay correctly; DGS records with variations show only the main line; a game whose only board
  came from opening it can be replayed.
- KGS: accepting a score only approves the dead stones you were shown. IGS: a rejected resign, "done" or watch
  request shows the error instead of pretending it worked. DGS: a move that went through isn't reported as failed
  when the board refresh after it fails.
- PlayGo, Fox and Tygem: open, search and bot-game edge cases; Tygem passes are credited to the right player, and
  finished AI games no longer pile up in memory.
- The page: game cards work from the keyboard, a game that fails to open says so with Try again, late replies can't
  replace a newer screen (Watch filters, game records, logins, move confirmations), a problem report you're writing
  survives the Me screen refreshing, and turning on two experimental servers quickly keeps both on.
- Security: the live connection now requires ConnorGo's own page (like everything else), OGS sign-in links expire
  properly and an older one can't replace a newer one, and saved account names no longer appear in ConnorGo's log.
- Start at login works with home folders that contain spaces (Linux) or symbols (Mac).
- Report service: exact daily limits and no sender tag in reports (the service has to be redeployed for this).

## 0.9.6

Fixes for the experimental servers (PlayGo, Fox, Tygem), from the code review:

- Tygem games: a second tap can't send two moves, a move after your time ran out stays refused, a failed send keeps
  it your turn, accepted dead stones can't be changed by accident, and a count rejected and redone can't report the
  old result. A lost connection ends the game in ConnorGo (finish it in the Tygem app) instead of blocking new games.
  Handicap offers say ConnorGo can't play them yet instead of starting an even game. If two players accept your
  challenge at once, only the first gets the room.
- Tygem AI games: double taps, an AI that stops answering, or an AI error end cleanly instead of leaving the game stuck.
- Tygem watching: games keep updating after a reconnect, and the games list can't lose rooms to an overlapping refresh.
- PlayGo and Fox: switching accounts clears the old account's games, cancelling a search that didn't reach the server
  keeps it visible, and a slow sign-in can't put the previous account back (PlayGo).
- Fox: a reply that arrives too late can't be taken for the next request, and stuck connections are closed properly.
- The experimental servers now say plainly that Fox and Tygem connections aren't encrypted.

## 0.9.5

- Finished games: games whose end arrived as a phase change now show up in Completed with all their moves, and games
  older than a server's own list (OGS keeps 50) no longer disappear from it.
- One game open in two tabs or on two devices: closing it in one no longer stops updates in the other.
- KGS: posting an open game works when someone answers it, reconnecting rejoins the room, opening the second game
  against the same player on one day shows that game, and signing in to KGS somewhere else no longer makes ConnorGo
  sign back in and throw the other one off.
- IGS: resigning or scoring in one game no longer ends or changes your other IGS games, and a slow reply can't get
  mixed up with the next one.
- DGS: a failed download keeps the board instead of showing an empty one, and changing your DGS login can't leave the
  old account signed in.
- OGS: open challenges stay alive after a reconnect. A browser that stops responding can no longer slow everyone down.
- Tygem: the login is no longer written to the action log (older lines are removed).
- Problem reports are kept within the size the report service accepts. Profiles and finished games show an error
  with Refresh instead of retrying in a loop when the connection is down.

## 0.9.4

- Security: other websites can no longer reach ConnorGo by pointing their own name at your computer ("DNS rebinding").
  ConnorGo now only answers to localhost, IP addresses, Tailscale and `.local` names and this computer's name.
  **Using your own domain through a reverse proxy?** Add it to `CONNORGO_HOSTS` (for example
  `CONNORGO_HOSTS=go.example.com`) before updating, or ConnorGo will refuse that name.
- Security: ConnorGo also refuses visitors from the internet arriving through ngrok, nginx or other proxies on your
  computer, not just Tailscale Funnel and Cloudflare.
- Problem reports also remove your saved logins wherever they appear, labeled passwords, IPv6 addresses and @mentions.
- Disconnecting OGS can no longer be undone by a token refresh that was already running.
- Updates use a fresh, private helper file. The page and the DGS game-record reader handle hostile data safely.

## 0.9.3

- Mac: installing works on a Mac that only has Apple's built-in Python. The install command now asks uv for
  Python 3.12, which uv downloads by itself.
- One-tap update works when ConnorGo starts at login on a Mac, and on Linux when a setting has a space in it.
- Tested on real macOS, Windows and Linux machines on every change (install, start at login, update, stop).

## 0.9.2

- Home-screen icon: ConnorGo now has its own icon, a black stone on teal. On your phone, open ConnorGo in Chrome, tap
  ⋮ → Add to home screen → Install, and it opens full-screen like an app. On iPhone or iPad: Safari → Share → Add to
  Home Screen. (Already added it? Remove the old icon and add it again to get the new one.)

## 0.9.1

- Phone or tablet: when you already open ConnorGo from another address (like your own domain), it says phone access
  already works and gives you the link, instead of offering a Tailscale setup that can't work there.

## 0.9.0

- Updates: ConnorGo now tells you when a new version is out (Me → Updates) and updates itself with one tap.
- Report a problem (Me → Help) sends a report to the developers without a GitHub account. You see it before it's sent.
- Installs from a zip, so Git isn't needed, and works with any AI assistant (INSTALL_WITH_AI.md).
- Windows fixes: the log file works when ConnorGo starts at login, and diagnostics find uv and Tailscale.

## 0.8.0

- First public version.

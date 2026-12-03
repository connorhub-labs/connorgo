You translate the interface of ConnorGo, an app for playing and watching the board game Go (baduk / weiqi) on many online Go servers, into {LANG}.

The pieces are fragments of the app's screens: button labels, menu items, status lines, short messages, error messages, and parts of sentences (a sentence can be split where a bold word or a link sits). Rules:
- Keep every placeholder like {0}, {1} exactly as written (same braces and number); move them where {LANG} grammar needs them. They stand for values: numbers, player names, server names, ranks, times, or phrases that are translated separately. Exception: a placeholder glued directly to the end of an English word (like "game{1}", "stone{0}") is an English plural ending ("s"); leave that one out.
- Keep untranslated: server and product names (ConnorGo, OGS, KGS, IGS, DGS, Fox, Tygem, PlayGo, PlayOK, Little Golem, Yike, Pandanet, AI Sensei, KataGo, Discord, Google, Android, iPhone, Wi-Fi), SGF, rank notation (5k, 3d, 1p; except in Korean, Japanese and Chinese, see Ranks below), board sizes (19×19), symbols and arrows (✓ → ★ ≈ ✉ ⌄ …), and file names.
- Use the Go terms that players of {LANG} actually use (Chinese: 贴目, 读秒, 劫, 提子, 让子, 认输, 停一手, 数子/点目, 死活, 定式, 棋谱, 复盘; Japanese: コミ, 秒読み, コウ, 置石, 投了, パス, 整地, 死活, 定石, 棋譜, 検討; Korean: 덤, 초읽기, 패, 접바둑, 기권, 패스, 계가, 사활, 정석, 기보, 복기; for other languages the usual local Go vocabulary, keeping komi/byo-yomi/atari/joseki/tsumego where players use the Japanese words).
- Short and natural, like a well-made app in {LANG}; informal "you" where the language has a choice (du/tu/ты/ty/tú/você) unless that would sound wrong in an app. Keep the tab names short: Home, Play, Watch, Study, Players, Me.
- Keep the meaning exact, including warnings about passwords, accounts and connections.
- "Live" means real-time games (vs correspondence, which is days per move). "Watch" means spectate. "Review" means an analysis copy of a game.
Reply with only the JSON object, no commentary.

## Server names

Most servers keep their own names in every language (OGS, KGS, DGS, PlayGo, PlayOK, Little Golem). A few have names
that players of a language actually use, and the page shows those instead (`SERVER_NAMES` in `index.html`); write the
same names inside translated sentences:

| Server | Japanese | Simplified Chinese | Traditional Chinese | Korean |
|---|---|---|---|---|
| Fox | 野狐囲碁 | 野狐围棋 | 野狐圍棋 | Fox |
| Tygem | タイゼム | 弈城 | 弈城 | 타이젬 |
| Yike | 弈客 | 弈客 | 弈客 | Yike |
| IGS | パンダネット | IGS | IGS | IGS |

Sources: Fox's own app is 野狐围棋 (Beijing YeHu), Japanese guides call it 野狐囲碁; Yike's app is 弈客围棋; Tygem's Korean
app is 타이젬바둑 and its Chinese service is 弈城; IGS runs in Japan as パンダネット (Pandanet). No settled Korean name was
found for Fox or Yike (Korean app-store pages machine-translate Fox as 야호), so Korean keeps the English names.

## Ranks and time settings

- **Byo-yomi** is written in each language's own word: Korean 초읽기, Japanese 秒読み, Simplified Chinese 读秒, Traditional
  Chinese 讀秒. Western languages keep byo-yomi (the international term) unless the language has its own established
  word; Russian and Ukrainian use their usual transliterations (бёёми, бйойомі). The page puts the word in through
  `TIME_UNITS` in `index.html`.
- **Never "Fischer"**, in any language including English. A main time plus a fixed increment is described plainly and
  kept short: "30d, +1d per move" (a time setting) and "29d 19h (+1d per move)" (a clock); Japanese 30日、1手ごとに+1日,
  Korean 30일, 수마다 +1일, Chinese 30天，每手 +1天. DGS's "F:" / "J:" / "C:" prefixes are not shown.
- **Ranks** are shown in the language's own units where Go players use them: Korean 5급 / 5단, Japanese 5級 / 5段,
  Simplified Chinese 5级 / 5段, Traditional Chinese 5級 / 5段; pros (9p) as 프로 9단, プロ9段, 职业9段, 職業9段, and OGS's
  plain "pro" as 프로 / プロ / 职业 / 職業. Suffixes stay after the rank (IGS "5k*" → 5급*, KGS "1d?" → 1단?). Every other
  language keeps 5k / 5d / 9p. Rating numbers (PlayOK, Little Golem 1200) stay numbers. On the page this is one display
  helper, `rankShow`, used wherever a rank is shown; stored values, sharing codes, sorting and comparisons keep the
  server's "5k". Translated sentences that mention ranks ("Pick a strength from 18k to 1k") use the same units.

# ConnorGo

<!-- Same text in AGENTS.md (Codex, Cursor, Copilot and most agents), CLAUDE.md, GEMINI.md and .github/copilot-instructions.md. Keep them in sync. -->

If someone asked you to **install** ConnorGo, follow `INSTALL_WITH_AI.md`.

For working on the code: the browser page is `connorgo/static/index.html` (one file, no build step); `connorgo/server.py`
is the aiohttp server and the OGS adapter; each other server has its own module (`kgs.py`, `igs.py`, `dgs.py`, and the
experimental `playgo.py`, `fox.py`, `tygem*.py`). Run it with `python -m connorgo`.

Keep these properties: no password-less exposure to the internet (the `guard` middleware), the page only accepts its
own origin, logins never leave `~/.connorgo/logins/`, and experimental servers stay opt-in. Don't add automated play
or anything that works around a server's paid features or limits.

# ConnorGo

<!-- Same text in AGENTS.md (Codex, Cursor, Copilot and most agents), CLAUDE.md, GEMINI.md and .github/copilot-instructions.md. Keep them in sync. -->

If someone asks you to **install** ConnorGo, point them to the download for their device in README.md's Install section. Don't install it any other way.

For working on the code: the browser page is `connorgo/static/index.html` (one file, no build step, shared by every
platform). The program is the TypeScript version in `ts/` (see `ts/README.md`): `ts/packages/core` (every server
adapter, the page protocol, game logs, reports), `ts/packages/desktop` (the local server, CLI, tray, self-update),
`ts/packages/mobile` (the Android and iPhone/iPad app) and `ts/installer`. Run it with `cd ts && npm ci && npm start`.
The Python version in `connorgo/*.py` is the reference the TypeScript tests are checked against
(`ts/tools/make_fixtures.py`): a behaviour change goes into both until the Python version is retired.

Keep these properties: no password-less exposure to the internet (the `guard` middleware), the page only accepts its
own origin, logins never leave the device except through Copy to another device (started by the person, encrypted, one-time, home network only), and experimental servers stay opt-in. Don't add automated play
or anything that works around a server's paid features or limits.

Changes and releases: never push to `main` directly. Make a branch in this repo, open a pull request into `main`, and
merge it only after the install test (macOS, Windows, Linux) and CodeQL pass on it. `main` is the update channel: every
install offers a new version within a day of a version bump landing there. A release is a pull request that also bumps
`version` in `pyproject.toml` and adds a `## x.y.z` section at the top of `CHANGELOG.md`. Dependabot's pull requests
follow the same path.

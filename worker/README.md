# Report relay

A small Cloudflare Worker that files ConnorGo problem reports as issues in the private `gobana-reports` repo, so
people can report problems without a GitHub account. The app's **Me → Report a problem** button, `connorgo report`,
and AI-assisted installs all send to it, and only after the person has seen the report and agreed.

## Set it up (maintainers)

1. Create a private repo `gobana-reports` in the same organization, with labels `report`.
2. Create a fine-grained GitHub token: resource owner = the organization, repository access = only
   `gobana-reports`, permissions = **Issues: Read and write** and **Contents: Read and write** (for the screenshot and page log files; nothing else). Expiry: 1 year.
3. In this folder:
   ```
   npm i -g wrangler
   wrangler login
   wrangler secret put GITHUB_TOKEN
   wrangler secret put SALT                 # any random string
   wrangler deploy
   ```
4. Put the Worker's URL plus `/report` into `REPORT_URL` in `connorgo/diag.py` (or set `CONNORGO_REPORT_URL`).
5. Check it's running: `curl https://<worker>/health` → `{"ok":true,"live":true}`. That only proves the Worker
   answers; it doesn't touch GitHub.
6. Check delivery: send a harmless test report and look for it in `gobana-reports`:
   `connorgo report "relay test, please close"` (or Me → Report a problem). If it doesn't appear, check the token's
   repository access and Issues permission, and `wrangler tail` for the error.

Updating from the KV version: `wrangler deploy` creates the Durable Object (see `[[migrations]]` in
`wrangler.toml`). The old KV namespace can be deleted afterwards.

## Limits

100 reports per sender per day, 300 a day in total, 30 KB of report text, plus an optional screenshot (JPEG or PNG, up to 3 MB) and page log (up to 1 MB), which are saved as files under `reports/<day>/<id>/` in the reports repo and linked from the issue. It must contain the `## ConnorGo diagnostics`
section. It redacts emails, tokens, home paths, IP addresses and @mentions again. It never stores the sender's IP: only a
salted hash, for the current day, inside the rate limiter, and nothing that identifies the sender goes into the issue.
The limits are counted in a Durable Object, so they hold exactly even when reports arrive at the same moment. It runs on Cloudflare's free plan.

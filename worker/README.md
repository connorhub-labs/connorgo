# Report relay

A small Cloudflare Worker that files ConnorGo problem reports as issues in the private `connorgo-reports` repo, so
people can report problems without a GitHub account. The app's **Me → Report a problem** button, `connorgo report`,
and Claude-assisted installs all send to it, and only after the person has seen the report and agreed.

## Set it up (maintainers)

1. Create a private repo `connorgo-reports` in the same organization, with labels `report`.
2. Create a fine-grained GitHub token: resource owner = the organization, repository access = only
   `connorgo-reports`, permissions = **Issues: Read and write** (nothing else). Expiry: 1 year.
3. In this folder:
   ```
   npm i -g wrangler
   wrangler login
   wrangler kv namespace create RATE        # put the id in wrangler.toml
   wrangler secret put GITHUB_TOKEN
   wrangler secret put SALT                 # any random string
   wrangler deploy
   ```
4. Put the Worker's URL plus `/report` into `REPORT_URL` in `connorgo/diag.py` (or set `CONNORGO_REPORT_URL`).
5. Check it: `curl https://<worker>/health` → `{"ok":true}`.

## Limits

5 reports per sender per day, 200 a day in total, 30 KB per report. It must contain the `## ConnorGo diagnostics`
section. It redacts emails, tokens, home paths and IP addresses again, and never stores the sender's IP (only a salted
hash, for one day, for the rate limit). It runs on Cloudflare's free plan.

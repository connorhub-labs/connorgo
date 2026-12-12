# How the Android app updates itself

The app checks for a new version at start, every 6 hours while it runs, and on **Me → Updates → Check now**. A newer
one is downloaded in the background, its sha256 checked, and installed with Android's PackageInstaller while Gobana is
in the background and no game is going (no live or Wi-Fi game, no automatch search, no move played in the last 10
minutes). The code: `ts/packages/core/src/appupdate.ts` (the rules, tested in `core/test/appupdate.test.ts`) and
`ts/packages/mobile/android/.../AppUpdatePlugin.java` + `UpdateReceiver.java` (download, install).

## Channels (Me → Updates → Channel)

| Channel | Where it looks | Who it's for |
|---|---|---|
| **Stable** (default) | the newest GitHub release of connorhub-labs/gobana that has `Gobana.apk` (drafts and pre-releases are skipped). `Gobana.apk.json` in the same release gives the versionCode and sha256 (else `SHA256SUMS`). | everyone |
| **Testing** | `https://go.connorhub.com/download/latest.json` | test builds; reachable on the home network / tailnet only. Elsewhere the card says so and nothing changes. |

`latest.json`:

```json
{"version": "1.0.0-test.412", "versionCode": 100000412,
 "url": "https://go.connorhub.com/download/Gobana.apk",
 "sha256": "<64 hex digits>", "notes": ["What changed", "..."]}
```

`versionCode` (an integer) is what's compared: only a higher one than the installed app's is offered. `url` must be
https, `sha256` is required, `version` is what's shown, `notes` is optional (shown before installing and once after).

## versionCode

Every CI build (`.github/workflows/ts-installers.yml`, job *Android app*) gets
**versionCode = 100000000 + the workflow's run number**, so each build, test or release, is higher than the one
before it, whatever the branch. Builds on `main` are named like the release (`1.0.0`); others `1.0.0-test.<run>`.
Builds before this scheme used `major*1000000 + minor*1000 + patch` (1.0.0 → 1000000), lower than any CI build now,
so they update normally. A build made by hand without `-PgobanaCode` still gets the old formula.

Consequences:

- A test build newer than the last release stays installed until a release with a higher run number comes; switching
  from Testing back to Stable doesn't downgrade (Android wouldn't allow it).
- If the workflow is ever renamed or recreated its run numbers restart: raise the 100000000 base above the last
  versionCode used.

CI writes `Gobana.apk.json` next to `Gobana.apk` (artifact **android-app**, folder `out/`):

```json
{"version":"1.0.0-test.412","versionCode":100000412,"sha256":"…","commit":"…","branch":"claude/…","run":412}
```

A release from `main` attaches both to the GitHub release (only when the APK is signed with the release key).

## Shipping a test build to the Testing channel

After CI has built the APK for the test branch (or pull request):

1. Download the **android-app** artifact from the run and unzip it. It has `out/Gobana.apk` and `out/Gobana.apk.json`.
   The APK must be the **release-key signed** one (CI only signs with it when the repo's signing secrets are there;
   the job warns otherwise). Android refuses an update signed with another key, and the app shows that reason.
2. Copy both to the Pi:

   ```sh
   scp out/Gobana.apk out/Gobana.apk.json connorcentral:/opt/gobana-download/
   ```

3. On the Pi, write `latest.json` next to them. With `jq` (from CI's `Gobana.apk.json`; no `aapt` or `apksigner`
   needed, and the sha256 is computed again from the file that is actually served):

   ```sh
   cd /opt/gobana-download && jq --arg sha "$(sha256sum Gobana.apk | cut -d' ' -f1)" \
     '{version, versionCode, url: "https://go.connorhub.com/download/Gobana.apk", sha256: $sha, notes: ["Test build of \(.branch) (run \(.run))"]}' \
     Gobana.apk.json > latest.json.new && mv latest.json.new latest.json
   ```

   Or with Python only:

   ```sh
   cd /opt/gobana-download && python3 -c 'import json,hashlib; i=json.load(open("Gobana.apk.json")); s=hashlib.sha256(open("Gobana.apk","rb").read()).hexdigest(); json.dump({"version":i["version"],"versionCode":i["versionCode"],"url":"https://go.connorhub.com/download/Gobana.apk","sha256":s,"notes":["Test build of %s (run %s)"%(i.get("branch",""),i.get("run",""))]},open("latest.json.new","w")); print(s==i["sha256"] or "WARNING: not the APK CI built")' && mv latest.json.new latest.json
   ```

   Replace the `notes` with what's worth telling the tester. Write `latest.json` **after** the APK is in place (the
   `mv` makes it appear at once): a phone that reads it while `Gobana.apk` is still being copied would download a
   half file, which fails the sha256 check and is retried at the next check.

4. Phones on the Testing channel pick it up within 6 hours, or at once with **Me → Updates → Check now**.

Without `Gobana.apk.json` (an APK from elsewhere), the versionCode can be read with
`aapt dump badging Gobana.apk | sed -n "s/.*versionCode='\([0-9]*\)'.*/\1/p"` (Android build-tools), on a machine that
has them.

## On the phone

- **First update**: Android asks to allow Gobana to *Install unknown apps* (Me → Updates → **Allow** opens that
  switch), then asks to confirm the install, because the installed APK came from the browser or Files. After that
  Gobana is the app's installer, and on Android 12+ updates install with no prompt
  (`USER_ACTION_NOT_REQUIRED`).
- When Android still needs the person: a notification **Gobana update ready: tap to install** (in the background) or
  a card in the app (on screen), at most once a day. The Updates card always has the **Install** button.
- After an update Android doesn't reopen the app: a notification **Gobana updated to X** opens it, and the app shows
  **Updated to X** with the notes once.
- **Update automatically** off: it still checks and shows the new version; **Download and install** does the rest.
- If the install fails (another signing key, no space, cancelled), the card says why and the current version stays.

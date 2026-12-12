/** The Android app updates itself (appupdate.ts): the channels' manifests, versionCode compare, the "not during a
 *  game" rule, asking at most once a day, and a download whose sha256 doesn't match. */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  APP_TEXT, AppUpdater, checkDownload, codeFromVersion, gameBusy, installFailure, isNewer, nagDue, parseManifest,
  pickRelease, QUIET_AFTER_PLAY_MS, releaseNotes, shaFromSums, TESTING_URL, type AppNative, type AppUpdaterDeps,
} from "../src/appupdate";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const SHA = "a".repeat(64), SHA2 = "b".repeat(64);
const manifest = { version: "1.0.0-test.57", versionCode: 100000057, url: "https://go.connorhub.com/download/Gobana.apk", sha256: SHA, notes: ["Fixed the clock", "", 3] };

test("Testing manifest: parsed, checked, and compared by versionCode", () => {
  const o = parseManifest(manifest);
  assert.equal(o.versionCode, 100000057);
  assert.equal(o.channel, "testing");
  assert.deepEqual(o.notes, ["Fixed the clock"]);
  assert.equal(parseManifest({ ...manifest, versionCode: "100000058" }).versionCode, 100000058);
  assert.equal(parseManifest({ ...manifest, version: undefined }).version, "100000057");    // a bare build number is fine
  assert.equal(parseManifest({ ...manifest, sha256: SHA.toUpperCase() }).sha256, SHA);
  assert.throws(() => parseManifest({ ...manifest, versionCode: 0 }), /versionCode/);
  assert.throws(() => parseManifest({ ...manifest, versionCode: 1.5 }), /versionCode/);
  assert.throws(() => parseManifest({ ...manifest, url: "http://go.connorhub.com/Gobana.apk" }), /https/);
  assert.throws(() => parseManifest({ ...manifest, sha256: "abc" }), /sha256/);
  assert.throws(() => parseManifest([]), /readable/);
  assert.ok(isNewer(o, 100000056));
  assert.ok(!isNewer(o, 100000057));                  // the same build isn't an update
  assert.ok(!isNewer(o, 100000090));                  // nor an older one (switching Testing → Stable)
  assert.ok(!isNewer(null, 1));
  assert.ok(isNewer(o, codeFromVersion("1.0.0")));    // every CI build is newer than the old 1.0.0 = 1000000
  assert.equal(codeFromVersion("v1.2.3"), 1002003);
  assert.equal(codeFromVersion("2.0"), 2000000);
});

test("Stable: the newest real release with Gobana.apk; checksum from SHA256SUMS; notes from the body", () => {
  const asset = (name: string) => ({ name, browser_download_url: `https://github.com/connorhub-labs/gobana/releases/download/x/${name}` });
  const list = [
    { tag_name: "v1.3.0", draft: true, assets: [asset("Gobana.apk")] },
    { tag_name: "v1.2.1", prerelease: true, assets: [asset("Gobana.apk")] },
    { tag_name: "v1.2.0", assets: [asset("Gobana-Setup.exe")] },               // computers only (unsigned APK left out)
    { tag_name: "v1.1.0", body: "- Clocks fixed\n- **New:** OGS ladders\nDownload: …", assets: [asset("Gobana.apk"), asset("SHA256SUMS")] },
  ];
  const r = pickRelease(list)!;
  assert.equal(r.tag, "v1.1.0");
  assert.ok(r.assets["Gobana.apk"] && r.assets.SHA256SUMS);
  assert.deepEqual(releaseNotes(r.body), ["Clocks fixed", "New: OGS ladders"]);
  assert.equal(pickRelease([]), null);
  assert.equal(pickRelease({ message: "rate limited" }), null);
  assert.equal(shaFromSums(`${SHA2}  Gobana-Setup.exe\n${SHA}  Gobana.apk\n`, "Gobana.apk"), SHA);
  assert.equal(shaFromSums(`${SHA2}  Gobana.apk.json\n`, "Gobana.apk"), null);
});

test("not during a game: live, Wi-Fi, searching, or a move in the last 10 minutes", () => {
  const now = 10_000_000, idle = { live: false, lan: false, searching: false, lastPlayAt: 0, now };
  assert.equal(gameBusy(idle), null);
  assert.equal(gameBusy({ ...idle, live: true }), APP_TEXT.liveGame);
  assert.equal(gameBusy({ ...idle, lan: true }), APP_TEXT.lanGame);
  assert.equal(gameBusy({ ...idle, searching: true }), APP_TEXT.searching);
  assert.equal(gameBusy({ ...idle, lastPlayAt: now - 60_000 }), APP_TEXT.justPlayed);
  assert.equal(gameBusy({ ...idle, lastPlayAt: now - QUIET_AFTER_PLAY_MS - 1 }), null);
});

test("the hub knows when a game is going: a live game, a correspondence one doesn't count, a move just played", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const ogs: any = { name: "ogs", label: "OGS", overview: [{ id: 1, phase: "play", speed: "correspondence" }], status: () => ({}) };
  hub.adapters.set("ogs", ogs);
  assert.equal(hub.gameBusy(), null);
  ogs.overview = [{ id: 2, phase: "play", speed: "live" }];
  assert.equal(hub.gameBusy(), APP_TEXT.liveGame);
  ogs.overview = [{ id: 2, phase: "finished", speed: "live" }];
  assert.equal(hub.gameBusy(), null);
  ogs.status = () => ({ automatch: { sizes: ["19x19"] } });
  assert.equal(hub.gameBusy(), APP_TEXT.searching);
  ogs.status = () => ({});
  await hub.handle({ send: async () => {}, close() {}, closed: false } as any, { id: 1, op: "move", server: "nowhere" });
  assert.equal(hub.gameBusy(), APP_TEXT.justPlayed);
  assert.equal(hub.gameBusy(Date.now() + QUIET_AFTER_PLAY_MS + 1000), null);
});

test("asking the person to confirm: at most once a day", () => {
  const day = 24 * 3600 * 1000, t = 1_000_000_000;
  assert.ok(nagDue(null, t));
  assert.ok(!nagDue(t, t + 1000));
  assert.ok(!nagDue(t, t + day - 1));
  assert.ok(nagDue(t, t + day));
  assert.ok(nagDue(t + 5000, t));                     // the clock went back: don't stay silent for ever
});

test("sha256 and install failures in words", () => {
  assert.equal(checkDownload(SHA, SHA), null);
  assert.equal(checkDownload(SHA, SHA.toUpperCase()), null);
  assert.equal(checkDownload(SHA, SHA2), APP_TEXT.badSha);
  assert.equal(checkDownload(SHA, ""), APP_TEXT.badSha);
  assert.equal(installFailure(1, "INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match"), APP_TEXT.wrongKey);
  assert.equal(installFailure(6, ""), APP_TEXT.storage);
  assert.equal(installFailure(3, "user cancelled"), APP_TEXT.aborted);
  assert.match(installFailure(1, "something odd"), /something odd/);
});

// ---------- the updater against a fake phone ----------
type Reply = { status?: number; text: string } | undefined;
function rig(o: { http?: (url: string) => Reply; hash?: string; busy?: string | null; fg?: boolean;
                   settings?: Record<string, any>; code?: number; canInstall?: boolean } = {}) {
  const calls: string[] = [];
  let result: (r: any) => void = () => {};
  const settings: Record<string, any> = { app_channel: "testing", ...(o.settings || {}) };
  let now = 2_000_000_000_000;
  const native: AppNative = {
    info: async () => ({ versionName: "1.0.0", versionCode: o.code ?? 1000000, canInstall: o.canInstall ?? true }),
    download: async (d, progress) => { calls.push(`download ${d.name}`); progress(50); progress(100); return { path: "/data/" + d.name, sha256: o.hash ?? d.sha256 }; },
    install: (d) => { calls.push(`install ${d.path} | ${d.doneTitle}`); },
    onResult: (fn) => { result = fn; },
    prompt: async () => { calls.push("prompt"); return true; },
    notifyReady: async (title) => { calls.push(`notify ${title}`); },
    allowInstalls: async () => { calls.push("allow"); },
    discard: async () => { calls.push("discard"); },
  };
  const s = { busy: o.busy ?? null, fg: o.fg ?? false, changes: 0 };
  const deps: AppUpdaterDeps = {
    http: { request: async (req) => {
      const r: Reply = (o.http || ((u: string): Reply => (u.startsWith(TESTING_URL) ? { text: JSON.stringify(manifest) } : undefined)))(req.url);
      return { status: r ? r.status ?? 200 : 404, url: req.url, headers: {}, setCookies: [], text: r ? r.text : "" };
    } },
    log: { info() {}, warn() {}, error() {} }, native,
    settings: async () => settings, saveSettings: async (x) => { Object.assign(settings, x); },
    busy: () => s.busy, foreground: () => s.fg, changed: () => { s.changes++; }, now: () => now,
  };
  const u = new AppUpdater(deps);
  return { u, calls, settings, s, result: (r: any) => result(r), tick: (ms: number) => { now += ms; } };
}

test("a newer Testing build downloads and installs in the background when no game is going", async () => {
  const r = rig();
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.deepEqual(r.calls.filter((c) => !c.startsWith("discard")), [
    "download Gobana-100000057.apk", "install /data/Gobana-100000057.apk | Gobana updated to 1.0.0-test.57"]);
  assert.equal(r.u.state.status, "installing");
  assert.equal(r.settings.app_pending_code, 100000057);                 // the notes are kept for "Updated to X"
});

test("the sha256 doesn't match: the file is thrown away, nothing is installed, the current version stays", async () => {
  const r = rig({ hash: SHA2 });
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.ok(!r.calls.some((c) => c.startsWith("install")));
  assert.equal(r.calls.at(-1), "discard");
  assert.equal(r.u.state.status, "failed");
  assert.equal(r.u.state.error, APP_TEXT.badSha);
});

test("a game in progress (or Gobana on screen) makes a ready update wait; Install now still waits for the game", async () => {
  const r = rig({ busy: APP_TEXT.liveGame });
  await r.u.start(); await r.u.check(); await r.u.whenIdle();
  assert.equal(r.u.state.status, "ready");
  assert.equal(r.u.state.waiting, APP_TEXT.liveGame);
  await r.u.installNow();
  assert.ok(!r.calls.some((c) => c.startsWith("install")));
  r.s.busy = null; r.s.fg = true;
  await r.u.maybeInstall();
  assert.equal(r.u.state.waiting, APP_TEXT.background);
  await r.u.installNow();                                                 // asked: on screen is fine
  r.u.stop();
  assert.ok(r.calls.some((c) => c.startsWith("install")));
});

test("Android wants the person to confirm: asked once a day, a notification in the background, a card on screen", async () => {
  const r = rig();
  await r.u.start(); await r.u.check(); await r.u.whenIdle();
  r.result({ status: "needs_user" });
  await new Promise((x) => setImmediate(x)); await new Promise((x) => setImmediate(x));
  assert.equal(r.u.state.status, "needs_user");
  assert.equal(r.calls.filter((c) => c.startsWith("notify")).length, 1);
  r.result({ status: "needs_user" });
  r.s.fg = true; r.u.appState(true);
  await new Promise((x) => setImmediate(x)); await new Promise((x) => setImmediate(x));
  assert.equal(r.calls.filter((c) => c.startsWith("notify")).length, 1);
  assert.equal(r.u.state.banner, false);                                  // not again the same day
  r.tick(24 * 3600 * 1000);
  r.u.appState(true);
  await new Promise((x) => setImmediate(x)); await new Promise((x) => setImmediate(x));
  assert.equal(r.u.state.banner, true);                                   // next day, on screen: the card
  await r.u.installNow();                                                 // the person taps it: Android's prompt
  r.u.stop();
  assert.equal(r.calls.at(-1), "prompt");
});

test("install refused (signed with another key): says why and keeps the current version", async () => {
  const r = rig();
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  r.result({ status: "failed", code: 1, message: "INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package signatures do not match" });
  assert.equal(r.u.state.status, "failed");
  assert.equal(r.u.state.error, APP_TEXT.wrongKey);
});

test("Install unknown apps not allowed yet: says so instead of trying", async () => {
  const r = rig({ canInstall: false });
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.equal(r.u.state.status, "needs_permission");
  assert.ok(!r.calls.some((c) => c.startsWith("install")));
});

test("up to date, Testing unreachable, Update automatically off", async () => {
  let r = rig({ code: 100000057 });
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.equal(r.u.state.status, "up_to_date");
  r = rig({ http: () => undefined });
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.equal(r.u.state.status, "failed");
  assert.equal(r.u.state.error, APP_TEXT.testingUnreachable);
  r = rig({ settings: { app_auto: false } });
  await r.u.start(); await r.u.check(); await r.u.whenIdle(); r.u.stop();
  assert.equal(r.u.state.status, "available");
  assert.ok(!r.calls.some((c) => c.startsWith("download")));
});

test("Stable reads the release's Gobana.apk.json; the channel is a setting", async () => {
  const base = "https://github.com/connorhub-labs/gobana/releases/download/v1.1.0/";
  const r = rig({ settings: { app_channel: "stable", app_auto: false }, http: (u) => {
    if (u.startsWith("https://api.github.com/")) return { text: JSON.stringify([{ tag_name: "v1.1.0", body: "- Faster",
      assets: ["Gobana.apk", "Gobana.apk.json"].map((n) => ({ name: n, browser_download_url: base + n })) }]) };
    if (u === base + "Gobana.apk.json") return { text: JSON.stringify({ version: "1.1.0", versionCode: 100000060, sha256: SHA }) };
    if (u.startsWith(TESTING_URL)) return { text: JSON.stringify({ ...manifest, versionCode: 100000070 }) };
    return undefined;
  } });
  await r.u.start(); await r.u.check(); await r.u.whenIdle();
  assert.deepEqual({ ...r.u.state.offer }, { channel: "stable", version: "1.1.0", versionCode: 100000060, url: base + "Gobana.apk", sha256: SHA, notes: ["Faster"] });
  await r.u.setChannel("testing");
  r.u.stop();
  assert.equal(r.settings.app_channel, "testing");
  assert.equal(r.u.state.offer?.versionCode, 100000070);
  await assert.rejects(r.u.setChannel("beta"), /stable or testing/);
});

test("after an update: 'Updated to X' once, with the notes kept from before", async () => {
  const r = rig({ code: 100000057, settings: { app_last_code: 1000000, app_pending_code: 100000057, app_pending_notes: ["Fixed the clock"] } });
  await r.u.start(); r.u.stop();
  assert.deepEqual(r.u.state.updated, { version: "1.0.0", notes: ["Fixed the clock"] });
  assert.equal(r.settings.app_last_code, 100000057);
  assert.equal(r.settings.app_pending_code, undefined);
  r.u.seen("updated");
  assert.equal(r.u.state.updated, null);
  const again = rig({ code: 100000057, settings: { app_last_code: 100000057 } });
  await again.u.start(); again.u.stop();
  assert.equal(again.u.state.updated, null);
});

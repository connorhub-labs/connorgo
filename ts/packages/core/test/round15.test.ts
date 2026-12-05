/** PlayGo's game list and challenge cards as its web client has them, and the Connection log of a game. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { PlayGo } from "../src/playgo";
import { StorageGameLog, redact } from "../src/gamelog";
import { fakePlatform, fakeClient } from "./fake";

test("PlayGo Home: games waiting for our move (/me/correspondence-games) and challenges accepted while away count", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "chris" };
  const asked: string[] = [];
  (p as any).rest = async (_m: string, path: string) => {
    asked.push(path);
    if (path === "/me/correspondence-games") return { ok: true, games: [{ gameId: "g-corr", fromUserId: "u2", fromDisplayName: "aoeui1", size: 9, moveNumber: 0 }] };
    if (path === "/challenges/accepted") return { ok: true, challenges: [{ gameId: "g-acc" }] };
    throw new Error("PlayGo: not here");                // (the older endpoints: logged, not fatal)
  };
  const connected: string[] = [];
  (p as any).connectGame = async (gid: string) => { connected.push(gid); };
  p.sentCh.set("g-acc", { to: "aoeui1", text: "9×9" });
  await p.refreshOverview();
  assert.ok(asked.includes("/me/correspondence-games") && asked.includes("/challenges/accepted"));
  assert.deepEqual(connected.sort(), ["g-acc", "g-corr"], "both games are opened, so they show on Home once their state is in");
  assert.ok(!p.sentCh.has("g-acc"), "an accepted challenge is no longer 'waiting for an answer'");
  assert.ok(!asked.some((x) => x.includes("/seen")), "not marked seen: that's the PlayGo app's own notice");
});

test("PlayGo: a challenge to us is a card at the top of Play (anywhere), and goes when they withdraw it", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const p = new PlayGo(hub);
  p.connected = true; p.user = { id: "u1", username: "chris" };
  const page = fakeClient();
  hub.clients.add(page);
  await p.onChallenge({ gameId: "g9", fromDisplayName: "aoeui1", size: 9, initialTime: 300, increment: 20, challengerColor: "white", komi: 6.5 });
  const inv = page.got.find((e: any) => e.ev === "invite");
  assert.equal(inv.anywhere, true);
  assert.equal(inv.challenge_id, "g9");
  assert.match(inv.text, /9×9 · 5 min \+20s · you play black/);
  page.got.length = 0;
  await p.onMessage({ type: "challengeRevoked", gameId: "g9" });
  assert.ok(page.got.some((e: any) => e.ev === "invite_gone" && e.challenge_id === "g9"));
});

test("Connection log: a game's frames sent and received, newest last, with passwords and tokens left out", async () => {
  const f = fakePlatform([]);
  const g = await StorageGameLog.open(f.platform.storage, f.platform.log);
  g.mark("ogs", 93075858, "test");
  g.raw("ogs", 93075858, "out", { cmd: "game/removed_stones/set", data: { game_id: 93075858, removed: true, stones: "cc" } });
  g.raw("ogs", 93075858, "in", { msg: "removed_stones_accepted", data: { players: { white: { accepted_stones: null } } } });
  g.raw("ogs", 93075858, "out", { cmd: "authenticate", data: { auth: "s3cret", jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", player_id: 7 } });
  g.onAction({ op: "accept_score", server: "ogs", game_id: 93075858 }, true, null, null, 5);
  const fr = await g.frames("ogs", 93075858);
  assert.deepEqual(fr.map((x: any) => x.dir), ["out", "in", "out", "op"]);
  assert.equal(fr[0].data.cmd, "game/removed_stones/set");
  assert.deepEqual(fr[2].data.data, { auth: "[redacted]", jwt: "[redacted]", player_id: 7 });
  assert.equal(fr[3].data.op, "accept_score");
  assert.ok(!JSON.stringify(fr).includes("s3cret") && !JSON.stringify(fr).includes("eyJhbGci"));
  assert.equal((await g.frames("ogs", 93075858, 2)).length, 2, "the last N");
  assert.deepEqual(await g.frames("ogs", 1), [], "nothing logged for another game");
  assert.equal(redact({ password: "x", text: "a".repeat(500) }).password, "[redacted]");
  assert.equal(redact("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sigsigsigsigsig"), "[redacted]");
});

test("Connection log: the hub's connection_log op answers from the game log, and isn't itself logged", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const calls: any[] = [];
  (hub as any).gamelog = { ...(hub as any).gamelog, frames: async (s: any, id: any, n: any) => { calls.push([s, id, n]); return [{ dir: "out" }]; },
                           onAction: () => { calls.push("logged"); } };
  const c = fakeClient();
  hub.clients.add(c);
  await (hub as any).handle(c, { id: 1, op: "connection_log", server: "ogs", game_id: 5, limit: 50 });
  assert.deepEqual(calls, [["ogs", 5, 50]]);
  const reply = c.got.find((e: any) => e.re === 1);
  assert.deepEqual(reply.data, { frames: [{ dir: "out" }] });
});

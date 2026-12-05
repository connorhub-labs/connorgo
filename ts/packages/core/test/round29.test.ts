/** Round 29: a game id a server reuses (PlayOK's table numbers, IGS's game numbers) never puts a new game into the
 *  record of a finished one; every finished game keeps its own row in Completed, and that row opens that game. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { Hub } from "../src/hub";
import { StorageGameLog } from "../src/gamelog";
import { fakePlatform } from "./fake";

const page = () => readFileSync([4, 5].map((n) => join(__dirname, ...Array(n).fill(".."), "connorgo", "static", "index.html")).find((p) => existsSync(p))!, "utf8");

function game(server: string, id: string, phase: string, opp: string, extra: Record<string, unknown> = {}) {
  return { ev: "game", server, game: { server, id, phase, me: "black", black: { name: "me" }, white: { name: opp }, width: 9, height: 9,
    moves: [[2, 2]], winner: phase === "finished" ? "black" : null, outcome: phase === "finished" ? "B+Resign" : "", ...extra } };
}
const at = (d: string) => () => new Date(d);

test("the same table number in two sessions: two games, two files, two rows — neither overwritten", async () => {
  const f = fakePlatform([]);
  const g1 = await StorageGameLog.open(f.platform.storage, f.platform.log, at("2026-12-05T01:30:00"));
  g1.onBroadcast(game("playok", "128", "play", "alice"));
  g1.onBroadcast(game("playok", "128", "finished", "alice"));
  await g1.flush();
  // a later session (as after a restart), the same day: a new table that PlayOK also numbered 128
  const g2 = await StorageGameLog.open(f.platform.storage, f.platform.log, at("2026-12-05T02:05:00"));
  g2.onBroadcast(game("playok", "128", "play", "bob"));
  g2.onBroadcast(game("playok", "128", "finished", "bob", { winner: "white", outcome: "W+3.5" }));
  await g2.flush();
  const files = [...f.files.keys()].filter((k) => k.includes("-playok-128.")).sort();
  assert.equal(files.length, 2, files.join(", "));
  const rows = (await g2.history()).filter((r) => r.server === "playok");
  assert.deepEqual(rows.map((r) => [r.opponent, r.outcome]).sort(), [["alice", "B+Resign"], ["bob", "W+3.5"]]);
  // each row opens its own game
  for (const r of rows) assert.equal((await g2.snapshot("playok", "128", r.log)).white.name, r.opponent);
  // a third session another day: a third game, the first two untouched
  const before = files.map((k) => f.files.get(k));
  const g3 = await StorageGameLog.open(f.platform.storage, f.platform.log, at("2026-12-06T09:00:00"));
  g3.onBroadcast(game("playok", "128", "play", "carol"));
  await g3.flush();
  assert.deepEqual(files.map((k) => f.files.get(k)), before);
});

test("in one session too: a finished id that comes back for a new game (IGS game 12) gets its own file", async () => {
  const f = fakePlatform([]);
  const g = await StorageGameLog.open(f.platform.storage, f.platform.log, at("2026-12-05T10:00:00"));
  g.onBroadcast(game("igs", "12", "play", "dave"));
  g.onBroadcast(game("igs", "12", "finished", "dave"));
  g.onBroadcast(game("igs", "12", "finished", "dave"));                // viewed again: stays in its file
  g.onBroadcast(game("igs", "12", "play", "erin"));
  g.onBroadcast(game("igs", "12", "finished", "erin", { winner: "white", outcome: "W+Time" }));
  await g.flush();
  assert.equal([...f.files.keys()].filter((k) => k.includes("-igs-12.")).length, 2);
  assert.deepEqual((await g.history()).map((r) => r.opponent).sort(), ["dave", "erin"]);
});

test("a rematch keeps its row with its colour when the last snapshot has none (PlayOK unseats us after the game)", async () => {
  const f = fakePlatform([]);
  const g = await StorageGameLog.open(f.platform.storage, f.platform.log, at("2026-12-05T02:00:00"));
  g.onBroadcast(game("playok", "128-mj1", "play", "bob"));
  g.onBroadcast(game("playok", "128-mj1", "finished", "bob"));
  g.onBroadcast(game("playok", "128-mj9", "play", "bob", { me: "white" }));
  g.onBroadcast(game("playok", "128-mj9", "finished", "bob", { me: null, winner: "black", outcome: "B+2.5" }));
  await g.flush();
  const rows = await g.history();
  assert.deepEqual(rows.map((r) => [r.id, r.color, r.result]).sort(), [["128-mj1", "black", "won"], ["128-mj9", "white", "lost"]]);
});

test("Completed: a logged game whose id matches a different server row stays (only the same game is merged)", async () => {
  const f = fakePlatform([]);
  const hub = new Hub(f.platform);
  const now = new Date();
  hub.gamelog = await StorageGameLog.open(f.platform.storage, f.platform.log, () => now);
  hub.gamelog.onBroadcast(game("igs", "12", "play", "frank"));
  hub.gamelog.onBroadcast(game("igs", "12", "finished", "frank"));
  hub.gamelog.onBroadcast(game("igs", "40", "play", "gina"));
  hub.gamelog.onBroadcast(game("igs", "40", "finished", "gina"));
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  hub.adapters.set("igs", { history: async () => [
    { server: "igs", id: "12", opponent: "zed", ended: iso(now.getTime() - 3 * 86400000), utc: true, color: "white", outcome: "W+1.5" },
    { server: "igs", id: "40", opponent: "gina", ended: iso(now.getTime()), utc: true, color: "black", outcome: "B+Resign" },
  ] } as any);
  const res = await hub.mergedHistory();
  const igs = res.games.filter((g: any) => g.server === "igs").map((g: any) => `${g.id}:${g.opponent}:${g.source}`).sort();
  assert.deepEqual(igs, ["12:frank:log", "12:zed:server", "40:gina:server"]);
});

test("the page: a Completed row opens the file it came from", () => {
  const p = page();
  assert.ok(p.includes('data-hl="${esc(g.log||"")}"'));
  assert.ok(p.includes('call("history_game",log?{server:srv,game_id:id,log}:{server:srv,game_id:id})'));
  assert.ok(p.includes("openArchived(c.dataset.hs,c.dataset.hg,c.dataset.hl)") || p.includes("openArchived(c.dataset.hs, c.dataset.hg, c.dataset.hl)"));
});

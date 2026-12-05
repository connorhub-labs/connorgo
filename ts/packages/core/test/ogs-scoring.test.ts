/** OGS scoring and game chat: ConnorGo never accepts a score by itself, and chat that OGS replays isn't doubled. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Hub } from "../src/hub";
import { OGS } from "../src/ogs";
import { fakePlatform, fakeClient } from "./fake";

function ogsIn(phase: string) {
  const hub = new Hub(fakePlatform([]).platform);
  const ogs = new OGS(hub);
  ogs.user = { id: 7, username: "chris", ranking: 25 };
  const sent: any[] = [];
  (ogs as any).send = async (cmd: string, data: any) => { sent.push([cmd, data]); return null; };
  const page = fakeClient();
  hub.clients.add(page);
  const gd = { game_id: 9, phase, width: 9, height: 9, removed: "", players: { black: { id: 42, username: "web" }, white: { id: 7, username: "chris" } },
               moves: [[2, 2, 100], [6, 6, 100], [4, 7, 100]], time_control: {} };
  return { ogs, sent, page, gd };
}

test("OGS scoring: marking, their accept and OGS's updates never make ConnorGo accept; only Accept does", async () => {
  const { ogs, sent, gd } = ogsIn("stone removal");
  await ogs.onMessage(["game/9/gamedata", gd]);
  // we mark E2's group dead, as in the live game: only removed_stones/set goes out
  await ogs.act("mark_dead", { game_id: 9, x: 4, y: 7 });
  // exactly the official client's frame (captured: game/removed_stones/set {game_id, removed: true, stones: "gg"})
  assert.deepEqual(sent, [["game/removed_stones/set", { game_id: 9, removed: true, stones: "eh" }]]);
  // and unmarking (once OGS has it as dead): removed false, nothing else
  await ogs.onMessage(["game/9/removed_stones", { removed: true, stones: "eh", all_removed: "eh" }]);
  sent.length = 0;
  await ogs.act("mark_dead", { game_id: 9, x: 4, y: 7 });
  assert.deepEqual(sent, [["game/removed_stones/set", { game_id: 9, removed: false, stones: "eh" }]]);
  await ogs.onMessage(["game/9/removed_stones", { removed: false, stones: "eh", all_removed: "" }]);
  sent.length = 0;
  await ogs.act("mark_dead", { game_id: 9, x: 4, y: 7 });
  // OGS echoes it, the opponent accepts these stones: ConnorGo sends nothing
  await ogs.onMessage(["game/9/removed_stones", { removed: true, stones: "eh", all_removed: "eh" }]);
  await ogs.onMessage(["game/9/removed_stones_accepted", { player_id: 42, stones: "eh", players: { black: { accepted_stones: "eh" }, white: { accepted_stones: null } } }]);
  assert.ok(!sent.some((s) => s[0] === "game/removed_stones/accept"), "no accept without the person");
  // the person presses Accept: now it goes, with the stones OGS has
  await ogs.act("accept_score", { game_id: 9 });
  assert.equal(sent.filter((s) => s[0] === "game/removed_stones/accept").length, 1);
});

test("OGS: a cancelled game has no winner (OGS's own page says 'White wins by Cancellation')", async () => {
  const { ogs, gd } = ogsIn("finished");
  await ogs.onMessage(["game/9/gamedata", { ...gd, outcome: "Cancellation", winner: 7 }]);
  assert.equal(ogs.norm(9).winner, null);
  assert.equal(ogs.norm(9).outcome, "Cancellation");
  await ogs.onMessage(["game/9/gamedata", { ...gd, outcome: "Resignation", winner: 7 }]);
  assert.equal(ogs.norm(9).winner, "white", "other results keep their winner");
});

test("OGS chat: lines OGS sends again (the game reopened at its end, or a reconnect) aren't added twice", async () => {
  const { ogs, gd } = ogsIn("play");
  await ogs.onMessage(["game/9/gamedata", gd]);
  const line = (id: string | null, who: number, name: string, body: string, date: number) =>
    ["game/9/chat", { channel: "main", line: { ...(id ? { chat_id: id } : {}), player_id: who, username: name, body, date } }];
  await ogs.onMessage(line("a", 42, "web", "hi", 10));
  await ogs.onMessage(line(null, 7, "chris", "gg", 20));
  // the game is opened again: OGS resets and replays the chat
  await ogs.onMessage(["game/9/reset-chats", {}]);
  await ogs.onMessage(line("a", 42, "web", "hi", 10));
  await ogs.onMessage(line(null, 7, "chris", "gg", 20));
  // and once more without a reset (a reconnect)
  await ogs.onMessage(line("a", 42, "web", "hi", 10));
  await ogs.onMessage(line(null, 7, "chris", "gg", 20));
  assert.deepEqual(ogs.norm(9).chat.map((l: any) => [l.user, l.text]), [["web", "hi"], ["chris", "gg"]]);
});

test("the page: a chat line it already shows isn't added again (same id, or same sender, text and time)", () => {
  const page = readFileSync(join(__dirname, "..", "..", "..", "..", "..", "connorgo", "static", "index.html"), "utf8");
  const m = /^const sameChatLine=.*$/m.exec(page);
  assert.ok(m, "sameChatLine is in the page");
  const ctx: any = {};
  vm.createContext(ctx);
  vm.runInContext(m[0] + "\nthis.same=sameChatLine;", ctx);
  assert.equal(ctx.same({ id: "a", user: "web", text: "hi", t: 1 }, { id: "a", user: "web", text: "hi", t: 1 }), true);
  assert.equal(ctx.same({ id: "a", user: "web", text: "hi", t: 1 }, { id: "b", user: "web", text: "hi", t: 1 }), false);
  assert.equal(ctx.same({ user: "chris", text: "gg", t: 20000 }, { user: "chris", text: "gg", t: 20000 }), true);
  assert.equal(ctx.same({ user: "chris", text: "gg", t: 20000 }, { user: "chris", text: "gg", t: 80000 }), false, "the same words later are a new line");
  assert.ok(/if\(c\.some\(x=>!x\.pending&&sameChatLine\(x,m\.line\)\)\) break;/.test(page), "the chat event uses it");
});

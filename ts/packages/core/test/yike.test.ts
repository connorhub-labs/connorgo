import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { Yike } from "../src/yike";
import { fakePlatform } from "./fake";

test("Yike: player names come from the room when the record has none", async () => {
  const f = fakePlatform([
    (r) => r.url.includes("/v2/golive/dtl/")
      ? { text: JSON.stringify({ Status: 1200, Result: { live: { Status: 2, GameName: "高水平对弈", BlackPlayer: "Ke Jie", WhitePlayer: "Shin Jinseo",
          Content: "(;CA[utf-8]AP[abacus]SZ[19];B[pd];W[pp];B[dd])" } } }) } : undefined,
  ]);
  const y = new Yike(new Hub(f.platform));
  const d = await y.detail("1");
  assert.equal(d.snap.black.name, "Ke Jie"); assert.equal(d.snap.white.name, "Shin Jinseo");
  assert.equal(d.moves, 3); assert.equal(d.snap.phase, "play");
});

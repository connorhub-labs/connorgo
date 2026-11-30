/** The port must give exactly what the Python version gives (fixtures from ts/tools/make_fixtures.py). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rankStr, tcStr, decList, enc, challengeBody } from "../src/util";
import { toSnapshot } from "../src/sgf";

const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", n), "utf8"));

test("rank, time control, coordinates and challenge bodies match Python", () => {
  const u = fx("util.json");
  for (const [i, o] of u.rank) assert.equal(rankStr(i), o, `rank_str(${JSON.stringify(i)})`);
  for (const [i, o] of u.tc) assert.equal(tcStr(i), o, `tc_str(${JSON.stringify(i)})`);
  for (const [i, o] of u.dec) assert.deepEqual(decList(i), o, `dec_list(${JSON.stringify(i)})`);
  for (const [i, o] of u.enc) assert.equal(enc(i[0], i[1]), o);
  for (const [i, o] of u.challenge) assert.deepEqual(challengeBody(i), o, `challenge_body(${JSON.stringify(i)})`);
});

test("SGF snapshots match Python", () => {
  for (const [s, snap, err] of fx("sgf.json")) {
    if (err) { assert.throws(() => toSnapshot(s, "ogs", 123, "Alice", "https://x/game/123"), new RegExp(err)); continue; }
    assert.deepEqual(toSnapshot(s, "ogs", 123, "Alice", "https://x/game/123"), snap, s);
  }
});

test("crafted SGF files can't make the reader slow", () => {
  for (const bad of ["(;" + "A".repeat(200000), "(;A" + "[".repeat(100000), "(;C" + "[[".repeat(100000), "(;" + "A[".repeat(100000)]) {
    const t0 = Date.now();
    try { toSnapshot(bad, "ogs", 1); } catch { /* an error is fine; hanging isn't */ }
    assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0} ms`);
  }
});

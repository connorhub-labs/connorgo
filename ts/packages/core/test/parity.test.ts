/** The port must give exactly what the Python version gives (fixtures from ts/tools/make_fixtures.py). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rankStr, tcStr, decList, enc, challengeBody } from "../src/util";
import { toSnapshot } from "../src/sgf";
import { phaseOf, phaseCutoffs } from "../src/hub";

const fx = (n: string) => JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", n), "utf8"));

test("rank, time control, coordinates and challenge bodies match Python", () => {
  const u = fx("util.json");
  for (const [i, o] of u.rank) assert.equal(rankStr(i), o, `rank_str(${JSON.stringify(i)})`);
  for (const [i, o] of u.tc) assert.equal(tcStr(i), o, `tc_str(${JSON.stringify(i)})`);
  for (const [i, o] of u.dec) assert.deepEqual(decList(i), o, `dec_list(${JSON.stringify(i)})`);
  for (const [i, o] of u.enc) assert.equal(enc(i[0], i[1]), o);
  for (const [i, o] of u.challenge) assert.deepEqual(challengeBody(i), o, `challenge_body(${JSON.stringify(i)})`);
});

test("watch phases scale with the board's area, as in Python", () => {
  const u = fx("util.json");
  assert.ok(u.phase.length > 50);
  for (const [i, o] of u.phase) assert.equal(phaseOf(i), o, `phase_of(${JSON.stringify(i)})`);
  for (const [[w, h], o] of u.cutoffs) assert.deepEqual(phaseCutoffs(w, h), o, `phase_cutoffs(${w}, ${h})`);
});

test("watch phase cutoffs: 19x19 as Chris set them, 9x9 and 13x13 in proportion, each boundary", () => {
  assert.deepEqual(phaseCutoffs(19), { early: 40, late: 100, end: 150 });
  assert.deepEqual(phaseCutoffs(9), { early: 9, late: 22, end: 34 });
  assert.deepEqual(phaseCutoffs(13), { early: 19, late: 47, end: 70 });
  assert.deepEqual(phaseCutoffs(11), { early: 13, late: 34, end: 50 });   // an odd size: 121/361 of 40, 100, 150
  assert.deepEqual(phaseCutoffs(9, 13), phaseCutoffs(13, 9));
  const at = (size: string, moves: number) => phaseOf({ size, moves });
  for (const [size, [e, l, n]] of [["19x19", [40, 100, 150]], ["9x9", [9, 22, 34]], ["13x13", [19, 47, 70]], ["11x11", [13, 34, 50]]] as const) {
    assert.equal(at(size, 0), "opening", size);
    assert.equal(at(size, e - 1), "opening", size);
    assert.equal(at(size, e), "early", size);
    assert.equal(at(size, l - 1), "early", size);
    assert.equal(at(size, l), "late", size);
    assert.equal(at(size, n - 1), "late", size);
    assert.equal(at(size, n), "end", size);
  }
  assert.equal(phaseOf({ moves: 39 }), "opening");          // no size: 19x19
  assert.equal(phaseOf({ finished: true, moves: 200 }), "finished");
  assert.equal(phaseOf({ size: "9x9", moves: null }), null);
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

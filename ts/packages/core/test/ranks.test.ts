import { test } from "node:test";
import assert from "node:assert/strict";
import { rankValue, rankText, toOgs, overall, learnBias, ratedValue } from "../src/ranks";
import { cleanRanks } from "../src/clubs";

test("rank text and values", () => {
  assert.equal(rankValue("5k"), -5); assert.equal(rankValue("1d"), 0); assert.equal(rankValue("3d?"), 2); assert.equal(rankValue("NR"), null);
  assert.equal(rankText(-5), "5k"); assert.equal(rankText(0), "1d"); assert.equal(rankText(-0.4), "1d"); assert.equal(rankText(-0.6), "1k");
});

test("server ranks go onto the OGS scale by level, not one fixed gap", () => {
  assert.equal(toOgs("ogs", -7), -7);
  // survey: OGS 10k ~ KGS 6k, but OGS 2d ~ KGS 2d
  assert.ok(Math.abs(toOgs("kgs", -6) - -10.5) <= 1, String(toOgs("kgs", -6)));
  assert.ok(Math.abs(toOgs("kgs", 1) - 1) <= 0.6, String(toOgs("kgs", 1)));
  // Fox 1d ~ OGS 3k
  assert.ok(Math.abs(toOgs("fox", 0) - -3) <= 0.6, String(toOgs("fox", 0)));
  // monotone: a stronger server rank never converts lower
  for (const k of ["kgs", "igs", "fox", "tygem", "dgs"]) for (let v = -30; v < 10; v++) assert.ok(toOgs(k, v + 1) >= toOgs(k, v) - 1e-9, `${k} ${v}`);
});

test("overall rank: settled ranks count most; a few games barely move it", () => {
  const o = overall({ ogs: { rank: "5k", games: 300 }, fox: { rank: "1d", games: 3 } })!;
  assert.equal(o.rank, "5k");
  const p = o.parts.find((x: any) => x.server === "ogs");
  assert.ok(p.weight > 80);
  const o2 = overall({ ogs: { rank: "5k", games: 300 }, kgs: { rank: "2k", games: 200 } })!;
  assert.ok(o2.sd < overall({ ogs: { rank: "5k", games: 300 } })!.sd + 1e-9);
  assert.equal(overall({}), null);
  // OGS's own rating deviation decides how settled the OGS rank is
  const wide = overall({ ogs: { rank: "5k", rating: 1500, deviation: 300 } })!, tight = overall({ ogs: { rank: "5k", rating: 1500, deviation: 60 } })!;
  assert.ok(wide.sd > tight.sd);
});

test("the gap per server is tuned by people with ranks on several servers", () => {
  // everyone we know is 2 stones weaker on Fox than the survey expects
  const people = Array.from({ length: 20 }, (_, i) => ({ ogs: { rank: `${5 + (i % 5)}k`, games: 200 }, fox: { rank: `${3 + (i % 5) + 2}k`, games: 200 } }));
  const { bias, seen } = learnBias(people);
  assert.equal(seen.fox, 20);
  assert.ok(bias.fox > 1 && bias.fox < 2.5, String(bias.fox));
  assert.equal(bias.ogs, undefined);
  // one person alone moves it only a little
  assert.ok(Math.abs(learnBias(people.slice(0, 1)).bias.fox) < 0.6);
});

test("Little Golem and PlayOK number ratings count, roughly and with little weight", () => {
  assert.equal(ratedValue("littlegolem", "2100"), 0);              // 1d
  assert.equal(ratedValue("playok", "1600"), -5);                  // 5k
  assert.equal(ratedValue("ogs", "1600"), null);                   // only for servers that show numbers
  const alone = overall({ littlegolem: { rank: "1800", games: 200 } })!;
  assert.equal(alone.rank, "3k");
  assert.ok(alone.sd >= 2.5);
  const mixed = overall({ ogs: { rank: "5k", deviation: 60, rating: 1600 }, playok: { rank: "2300", games: 300 } })!;
  assert.ok(mixed.value < -3.5, "a settled OGS rank outweighs a rough PlayOK conversion");
  assert.deepEqual(cleanRanks({ littlegolem: "1650/40", kgs: "3k", bad: "12345" }), { littlegolem: "1650/40", kgs: "3k" });
});

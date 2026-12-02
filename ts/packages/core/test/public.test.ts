import { test } from "node:test";
import assert from "node:assert/strict";
import { publicPathOk, ratingRows } from "../src/public";

test("public OGS reader only opens the listed read-only pages", () => {
  for (const p of [
    "/api/v1/puzzles/collections/?page_size=100&ordering=-rating",
    "/api/v1/puzzles/12345",
    "/api/v1/puzzles/12345/collection_summary",
    "/api/v1/puzzles/?collection=77&page_size=100",
    "/oje/positions?id=root&mode=0",
    "/oje/positions?id=1234&mode=0",
    "/api/v1/ladders/",
    "/api/v1/tournaments/?ordering=-id",
    "/termination-api/player/1/v5-rating-history?speed=overall&size=0",
  ]) assert.ok(publicPathOk(p), p);
  for (const p of [
    "/api/v1/me", "/api/v1/me/games", "/api/v1/puzzles/../me", "https://evil.example/api/v1/puzzles/1",
    "/oje/positions?id=root&mode=1", "/api/v1/players/1/challenge", "/api/v1/puzzles/1?x=<script>", "",
  ]) assert.ok(!publicPathOk(p), p);
});

test("rating history text becomes rows", () => {
  const r = ratingRows("ended\tgame_id\tplayed_black\thandicap\trating\tdeviation\tvolatility\topponent_id\topponent_rating\topponent_deviation\toutcome\textra\tannulled\tresult\n1781518235\t85305864\t0\t0\t1191.36\t62.88\t0.06\t1\t973\t67\t0\tnull\t0\t12.5 points\nbad line\n") as any;
  assert.equal(r.rows.length, 1);
  assert.deepEqual(r.rows[0], { t: 1781518235, rating: 1191.36, deviation: 62.88, won: false, annulled: false, game_id: 85305864 });
});

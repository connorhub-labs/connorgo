import { test } from "node:test";
import assert from "node:assert/strict";
import { publicPathOk } from "../src/public";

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

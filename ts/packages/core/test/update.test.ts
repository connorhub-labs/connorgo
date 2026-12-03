import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkUpdate, notesBetween, parseVersion, remoteVersion, RAW } from "../src/update";
import { Hub } from "../src/hub";
import { fakePlatform } from "./fake";

const fx = JSON.parse(readFileSync(join(__dirname, "..", "..", "test", "fixtures", "update.json"), "utf8"));

test("versions and release notes read like Python's updater", () => {
  for (const [v, want] of fx.parse) assert.deepEqual(parseVersion(v), want, String(v));
  for (const [t, want] of fx.remote) assert.equal(remoteVersion(t), want);
  for (const [a, b, want] of fx.notes) assert.deepEqual(notesBetween(fx.changelog, a, b), want, `${a}..${b}`);
});

test("the check reads main's version and notes", async () => {
  const f = fakePlatform([
    (r) => (r.url === `${RAW}/pyproject.toml` ? { text: 'version = "9.10.0"\n' } : undefined),
    (r) => (r.url === `${RAW}/CHANGELOG.md` ? { text: "## 9.10.0\n- New thing\n## 9.9.9\n- old\n" } : undefined),
  ]);
  const hub = new Hub(f.platform);
  await checkUpdate(hub);
  assert.equal(hub.update.latest, "9.10.0");
  assert.equal(hub.update.available, true);
  assert.deepEqual(hub.update.notes, ["New thing"]);
});

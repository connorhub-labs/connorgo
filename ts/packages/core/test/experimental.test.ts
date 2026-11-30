import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import * as api from "../src/api";
import { startCore, stopCore } from "../src/index";
import { fakePlatform } from "./fake";

test("experimental servers stay off until turned on; on starts now, off waits for a restart", async () => {
  const f = fakePlatform([]);
  const hub: Hub = await startCore(f.platform);
  assert.deepEqual([...hub.adapters.keys()].sort(), ["dgs", "igs", "kgs", "ogs"]);
  const r = await api.settings(hub, "POST", { experimental_set: { fox: true, nonsense: true } });
  assert.deepEqual(r.body, { ok: true, started: ["fox"], restart_needed: [] });
  assert.ok(hub.adapters.has("fox"));
  assert.deepEqual((await api.settings(hub, "GET")).body.experimental, ["fox"]);
  const off = await api.settings(hub, "POST", { experimental_set: { fox: false } });
  assert.deepEqual(off.body.restart_needed, ["fox"]);
  await stopCore(hub);

  const again = await startCore(f.platform);              // the saved setting decides what starts next time
  assert.ok(!again.adapters.has("fox"));
  await api.settings(again, "POST", { experimental: ["tygem", "playgo"] });
  await stopCore(again);
  const third = await startCore(f.platform);
  assert.deepEqual([...third.adapters.keys()].sort(), ["dgs", "igs", "kgs", "ogs", "playgo", "tygem"]);
  await stopCore(third);
});

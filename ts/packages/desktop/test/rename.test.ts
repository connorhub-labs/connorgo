/** Round 47 (ConnorGo became Gobana): ~/.connorgo moves to ~/.gobana once, so desktop logins stay; CONNORGO_* settings
 *  still apply; login items made before the rename count as on and are replaced; a copy installed before the rename
 *  (starting connorgo.js) runs and updates as Gobana. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOME, MOVED_NOTE, legacyEnv, migrateHome } from "../src/paths";
import { LEGACY, autostart, winVbs } from "../src/autostart";

const tmp = () => mkdtempSync(join(tmpdir(), "gobana-rename-"));
function oldHome(dir: string) {
  const old = join(dir, ".connorgo");
  mkdirSync(join(old, "logins"), { recursive: true });
  writeFileSync(join(old, "logins", "kgs.cred"), "chris\nsecret\n");
  writeFileSync(join(old, "settings.json"), '{"lang":"en"}');
  return old;
}

test("~/.connorgo moves to ~/.gobana once: the logins and settings come along, the old folder is gone", () => {
  const d = tmp(), old = oldHome(d), neu = join(d, ".gobana");
  assert.equal(migrateHome(neu, old, {}), "moved");
  assert.equal(readFileSync(join(neu, "logins", "kgs.cred"), "utf8"), "chris\nsecret\n");
  assert.equal(readFileSync(join(neu, "settings.json"), "utf8"), '{"lang":"en"}');
  assert.equal(existsSync(old), false);
  assert.equal(migrateHome(neu, old, {}), null, "only once");
});

test("when the folder can't be renamed it's copied, with a note left in the old one (so it isn't copied again)", () => {
  const d = tmp(), old = oldHome(d), neu = join(d, "not-there-yet", ".gobana");   // (a rename into a missing folder fails)
  assert.equal(migrateHome(neu, old, {}, 1), "copied");
  assert.equal(readFileSync(join(neu, "logins", "kgs.cred"), "utf8"), "chris\nsecret\n");
  assert.ok(readFileSync(join(old, MOVED_NOTE), "utf8").includes("formerly ConnorGo"));
  assert.equal(migrateHome(join(d, "other"), old, {}), null);
});

test("an empty ~/.gobana is filled; one in use is never mixed with the old folder", () => {
  const d = tmp(), old = oldHome(d), neu = join(d, ".gobana");
  mkdirSync(neu);
  assert.equal(migrateHome(neu, old, {}), "moved");
  const d2 = tmp(), old2 = oldHome(d2), used = join(d2, ".gobana");
  mkdirSync(used); writeFileSync(join(used, "settings.json"), '{"lang":"de"}');
  assert.equal(migrateHome(used, old2, {}), null);
  assert.deepEqual(readdirSync(used), ["settings.json"]);
  assert.ok(existsSync(join(old2, "logins", "kgs.cred")), "the old folder is left alone");
});

test("nothing to move: no old folder, an old folder already copied, or a folder of their own (GOBANA_HOME)", () => {
  const d = tmp();
  assert.equal(migrateHome(join(d, ".gobana"), join(d, ".connorgo"), {}), null);
  const old = oldHome(d);
  writeFileSync(join(old, MOVED_NOTE), "copied");
  assert.equal(migrateHome(join(d, ".gobana"), old, {}), null);
  const d2 = tmp(), old2 = oldHome(d2);
  assert.equal(migrateHome(HOME, old2, { GOBANA_HOME: join(d2, "mine") }), null);
  assert.ok(existsSync(old2));
});

test("CONNORGO_* settings (an older login item) apply as GOBANA_*; GOBANA_* wins; signing settings aren't copied", () => {
  const env: NodeJS.ProcessEnv = { CONNORGO_PORT: "9001", CONNORGO_HOSTS: "old.example", GOBANA_HOSTS: "go.example", CONNORGO_KEYSTORE: "x" };
  legacyEnv(env);
  assert.equal(env.GOBANA_PORT, "9001");
  assert.equal(env.GOBANA_HOSTS, "go.example");
  assert.equal(env.GOBANA_KEYSTORE, undefined);
});

test("login items made before the rename count as on, and the Startup item found is the old one when it's the only one", async () => {
  const d = tmp();
  const keep = { APPDATA: process.env.APPDATA, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.APPDATA = d; process.env.HOME = d; process.env.USERPROFILE = d;
  try {
    for (const f of [LEGACY.vbs(), LEGACY.plist(), LEGACY.unit()]) { mkdirSync(join(f, ".."), { recursive: true }); writeFileSync(f, "old"); }
    let said = "";
    await autostart("status", (m) => { said = m; });
    assert.equal(said, "on");
    assert.equal(winVbs(), LEGACY.vbs());
  } finally { Object.assign(process.env, keep); for (const [k, v] of Object.entries(keep)) if (v === undefined) delete process.env[k]; }
});

test("the app folder carries a connorgo.js stub and the old marker, and the release keeps connorgo-app.tar.gz", () => {
  const root = join(__dirname, "..", "..", "..", "..");
  const bundle = readFileSync(join(root, "tools", "bundle.js"), "utf8");
  assert.ok(bundle.includes('require("./gobana.js").cli(process.argv.slice(2))'));
  assert.ok(bundle.includes('path.join(out, ".connorgo-app")'));
  const wf = readFileSync(join(root, "..", ".github", "workflows", "ts-installers.yml"), "utf8");
  assert.ok(wf.includes("cp dl/ts-app/gobana-app.tar.gz dist/connorgo-app.tar.gz"));
});

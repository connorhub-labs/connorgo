/** The core must run on phones too: no Node APIs in src/ (they go through the Platform interfaces). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

test("core source uses no Node-only APIs", () => {
  const dir = join(__dirname, "..", "..", "src");
  const banned = [/from\s+["']node:/, /require\(/, /\bprocess\./, /\bBuffer\b/, /\bfetch\(/, /from\s+["'](fs|net|tls|http|https|path|os|crypto)["']/];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    const src = readFileSync(join(dir, f), "utf8");
    for (const b of banned) assert.ok(!b.test(src), `${f} uses ${b}`);
  }
});

#!/usr/bin/env node
// For the install tests: ask a running, installed ConnorGo to check for and install the fake newer release, then wait
// for it to come back as that version.   Usage: node tools/update-e2e.js <version> [port]
const [version, port = "8101"] = process.argv.slice(2);
const base = `http://127.0.0.1:${port}`;
const post = (p) => fetch(base + p, { method: "POST", headers: { Origin: base, "Content-Type": "application/json" }, body: "{}" }).then((r) => r.json());
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const c = await post("/api/update/check");
  console.log("check:", JSON.stringify(c));
  if (!c.available || c.latest !== version) throw new Error(`expected ${version} to be available`);
  const r = await post("/api/update/run");
  console.log("run:", JSON.stringify(r));
  if (!r.ok) throw new Error("update didn't start: " + r.error);
  for (let i = 0; i < 90; i++) {
    await sleep(1000);
    try {
      const u = await (await fetch(base + "/api/update")).json();
      if (u.current === version) { console.log(`updated to ${version} and running again`); return; }
    } catch { /* restarting */ }
  }
  throw new Error(`still not ${version} after 90 s`);
})().catch((e) => { console.error(e.message); process.exit(1); });

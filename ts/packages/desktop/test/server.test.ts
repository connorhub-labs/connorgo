import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import { Hub } from "@connorgo/core";
import { nodePlatform, fileLogger } from "../src/platform-node";
import { makeServer } from "../src/server";
import { findStatic } from "../src/main";
import { privateIp, hostAllowed, hostName } from "../src/guard";

let home: string, port: number, server: ReturnType<typeof makeServer>;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "cg-"));
  const hub = new Hub(nodePlatform(home, "9.9.9-test", fileLogger(home, true)));   // no adapters: no network
  server = makeServer({ hub, staticDir: findStatic(), port: 0, env: {} });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
after(() => server.close());

function http(method: string, path: string, headers: Record<string, string> = {}, body?: string)
    : Promise<{ status: number; text: string; headers: Record<string, any> }> {
  return new Promise((resolve, reject) => {
    const r = request({ host: "127.0.0.1", port, method, path, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, text, headers: res.headers }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

test("addresses: private ranges, host names", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "192.168.1.175", "172.20.0.1", "100.111.143.109", "::1", "fe80::1%eth0",
                    "fd7a:115c:a1e0::1", "::ffff:127.0.0.1"]) assert.equal(privateIp(ip), true, ip);
  for (const ip of ["8.8.8.8", "47.145.82.111", "2600:387::1", "::ffff:8.8.8.8", "100.128.0.1", "", "nonsense"])
    assert.equal(privateIp(ip), false, ip);
  assert.equal(hostName("[::1]:8101"), "::1");
  assert.equal(hostName("Example.COM.:80"), "example.com");
  for (const h of ["localhost:8101", "127.0.0.1", "[::1]:8101", "connorcentral.tail9a4b06.ts.net", "pi.local", "connorgo.localhost"])
    assert.equal(hostAllowed(h, {}), true, h);
  for (const h of ["evil.com", "localhost.evil.com", "", "go.connorhub.com"]) assert.equal(hostAllowed(h, {}), false, h);
  assert.equal(hostAllowed("go.connorhub.com", { CONNORGO_HOSTS: "go.connorhub.com" }), true);
});

test("the page loads; unknown host names and public clients are refused", async () => {
  const ok = await http("GET", "/");
  assert.equal(ok.status, 200);
  assert.match(ok.text, /ConnorGo/);
  const rebind = await http("GET", "/", { Host: "evil.example" });
  assert.equal(rebind.status, 403);
  assert.match(rebind.text, /doesn't know this address/);
  const pub = await http("GET", "/", { "X-Forwarded-For": "8.8.8.8" });
  assert.equal(pub.status, 403);
  assert.match(pub.text, /ConnorGo is private/);
  const funnel = await http("GET", "/", { "Tailscale-Funnel-Request": "1" });
  assert.equal(funnel.status, 403);
  assert.equal((await http("GET", "/static/../../src/main.ts")).status, 404);
  assert.equal((await http("GET", "/static/manifest.webmanifest")).status, 200);
});

test("logins: other sites can't save them; saved ones are private files; passwords are never sent back", async () => {
  const body = JSON.stringify({ server: "ogs", username: "chris", password: "s3cret" });
  const json = { "Content-Type": "application/json" };
  assert.equal((await http("POST", "/api/login", json, body)).status, 403);                                  // no Origin
  assert.equal((await http("POST", "/api/login", { ...json, Origin: "https://evil.example" }, body)).status, 403);
  const r = await http("POST", "/api/login", { ...json, Origin: `http://localhost:${port}` }, body);
  assert.equal(r.status, 200);
  const file = join(home, "logins", "ogs.cred");
  assert.equal(readFileSync(file, "utf8"), "chris\ns3cret\n");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const list = await http("GET", "/api/logins");
  assert.deepEqual(JSON.parse(list.text).ogs, { saved: true, username: "chris" });
  assert.ok(!list.text.includes("s3cret"));
  const bad = await http("POST", "/api/login", { ...json, Origin: `http://localhost:${port}` },
                         JSON.stringify({ server: "ogs", username: "a\nb", password: "x" }));
  assert.equal(bad.status, 400);
});

test("the WebSocket only accepts ConnorGo's own page, and speaks the page protocol", async () => {
  const refused = await new Promise<number>((resolve) => {
    const w = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: `localhost:${port}`, Origin: "https://evil.example" } });
    w.on("unexpected-response", (_q, res) => resolve(res.statusCode!));
    w.on("error", () => resolve(-1));
  });
  assert.ok(refused === 403 || refused === -1);
  const w = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}` } });
  const msgs: any[] = [];
  w.on("message", (d) => msgs.push(JSON.parse(d.toString())));
  await new Promise((r) => w.on("open", r));
  const wait = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); };
  await wait(() => msgs.length > 0);
  assert.equal(msgs[0].ev, "status");
  assert.equal(msgs[0].protocol, 1);
  w.send(JSON.stringify({ id: 7, op: "open", server: "ogs", game_id: 1 }));
  await wait(() => msgs.some((m) => m.re === 7));
  assert.deepEqual(msgs.find((m) => m.re === 7), { re: 7, ok: false, error: "unknown server ogs" });
  w.close();
});

test("copy to another device: a code from the page's own address, collected once", async () => {
  // opened through another address (as through a reverse proxy): the code points there
  const r = await http("POST", "/api/copy/start", { Host: "192.168.1.5", Origin: "http://192.168.1.5" }, "{}");
  assert.equal(r.status, 200);
  const d = JSON.parse(r.text);
  assert.equal(d.ok, true);
  assert.match(d.code, /^http:\/\/192\.168\.1\.5\/api\/copy\/[A-Za-z0-9_-]+#k=[A-Za-z0-9_-]{43}$/);
  assert.match(d.svg, /^<svg/);
  const path = new URL(d.code).pathname;
  assert.equal((await http("GET", path)).status, 200);
  assert.equal((await http("GET", path)).status, 404);
  assert.equal((await http("POST", "/api/copy/start", { Origin: "https://evil.example" }, "{}")).status, 403);
});

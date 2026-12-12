/** gobana-reports#26: Tygem's room servers by their accelerator names (the old addresses stopped taking connections),
 *  config.js read again when one doesn't answer, working servers by their domain, and sign-in tries that back off. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { CONFIG_URL, EXTRA_WATCH, GLOBAL, LIVE, PREMIUM, refreshServers, resetConfigRead, roomUrl, SERVERS, serversFromConfig, Tygem, TygemLobby } from "../src/tygem";
import { PlaySession, PLAY_URL, workerDomain, type PlayOwner } from "../src/tygem_play";
import { fakePlatform } from "./fake";

// config.js as Tygem serves it (2026-10-27), its room-server lines: the live ones and the old set commented out
const CONFIG = [
  'var SERVER = new Array();',
  'SERVER[1] = {"idx":1, "ip":"43.131.232.62", "opt":"00000000", "pIP":"10.20.20.215", "ip2":"43.131.232.62", "pIP2":"10.20.20.215", "domain" : "ga-4ijrhheu-intl.tencentcloudga010.cn"}; // 프리미엄',
  'SERVER[3] = {"idx":3, "ip":"101.33.79.65", "opt":"00000000", "pIP":"10.20.20.199", "ip2":"101.33.79.65", "pIP2":"10.20.20.199", "domain" :"ga-ph1bmfwk-intl.tencentcloudga024.cn"}; // 글로벌',
  'SERVER[7] = {"idx":7, "ip":"150.109.82.29", "opt":"10000000", "pIP":"10.20.20.110", "ip2":"150.109.82.29", "pIP2":"10.20.20.110", "domain" : "ga-ntc4g2qy-intl.tencentcloudga014.cn"}; // 생중계',
  'SERVER[10] = {"idx":10, "ip":"43.155.132.168", "opt":"00000000", "pIP":"10.20.20.108", "ip2":"43.155.132.168", "pIP2":"10.20.20.108"}; // 수담',
  '// SERVER[3] = {"idx":3, "ip":"8.213.137.169", "opt":"00000000", "pIP":"10.10.10.199", "ip2":"8.213.137.169", "pIP2":"10.10.10.199", "domain" :"global0.eweiqi.com"}; // 글로벌',
].join("\r\n");
const NAMES = { ...SERVERS };

test("the room servers are Tygem's accelerator names, not the addresses that stopped answering", () => {
  assert.equal(roomUrl(LIVE), "ws://ga-ntc4g2qy-intl.tencentcloudga014.cn:12420");
  assert.equal(roomUrl(GLOBAL), "ws://ga-ph1bmfwk-intl.tencentcloudga024.cn:12420");
  assert.equal(roomUrl(PREMIUM), "ws://ga-4ijrhheu-intl.tencentcloudga010.cn:12420");
  assert.equal(PLAY_URL, roomUrl(GLOBAL));
  const hub = new Hub(fakePlatform([]).platform);
  assert.equal(new Tygem(hub).url, roomUrl(LIVE));
  assert.deepEqual(EXTRA_WATCH.map(([tag, n]) => new TygemLobby(hub, tag, n, "").url), [roomUrl(GLOBAL), roomUrl(PREMIUM)]);
  for (const ip of ["150.109.82.29", "101.33.79.65", "43.131.232.62"]) assert.ok(!Object.values(SERVERS).includes(ip));
});

test("config.js is read as text: each server's name (or address without one); comments and odd values left out", () => {
  assert.deepEqual(serversFromConfig(CONFIG), { 1: NAMES[1], 3: NAMES[3], 7: NAMES[7], 10: "43.155.132.168" });
  assert.deepEqual(serversFromConfig('SERVER[3] = {"idx":3, "domain":"evil host/x"};\nSERVER[7] = {"idx":7, "domain":"x"};\nSERVER[1] = not json;'), {});
  assert.deepEqual(serversFromConfig(""), {});
});

test("a room server that doesn't answer: config.js is read again (at most every 30 minutes) and a new name is taken", async () => {
  const urls: string[] = [];
  let body = CONFIG;
  const f = fakePlatform([(r) => { urls.push(r.url); return r.url === CONFIG_URL ? { status: 200, text: body } : undefined; }]);
  const hub = new Hub(f.platform);
  resetConfigRead();
  try {
    assert.equal(await refreshServers(hub, 10_000_000), false, "the same names: nothing changed");
    assert.deepEqual(urls, [CONFIG_URL]);
    body = CONFIG.replace("ga-ph1bmfwk-intl.tencentcloudga024.cn", "ga-new-intl.tencentcloudga099.cn");
    assert.equal(await refreshServers(hub, 10_000_000 + 60_000), false, "not again within 30 minutes");
    assert.equal(urls.length, 1);
    assert.equal(await refreshServers(hub, 10_000_000 + 31 * 60_000), true);
    assert.equal(roomUrl(GLOBAL), "ws://ga-new-intl.tencentcloudga099.cn:12420");
    assert.equal(roomUrl(LIVE), "ws://" + NAMES[7] + ":12420");
  } finally { Object.assign(SERVERS, NAMES); resetConfigRead(); }
});

function session(refreshed: string[]) {
  const owner: PlayOwner = {
    hub: { gamelog: { writeActions() {} }, platform: { log: { info() {}, error() {} } }, broadcast: async () => {} } as any,
    name: "tygem", readCred: async () => ["x", "y"], setAccount() {}, seeksMsg: () => ({ ev: "seeks" }),
    refreshOverview: async () => {}, normHuman: () => ({}), notice: async () => {},
    playUrl: () => "ws://global.example:12420", refreshServers: async () => { refreshed.push("config"); return false; },
  };
  return new PlaySession(owner);
}

test("working game servers: the domain Tygem gives (with its flag), else the address", async () => {
  const s = session([]);
  const entry = (idx: number, port: number, ip: number[], flag: number, dom: string) => {
    const e = new Uint8Array(76); e[0] = idx; e[2] = port >> 8; e[3] = port & 255; e.set(ip, 4); e[8] = flag;
    e.set(Buffer.from(dom, "latin1").subarray(0, 64), 12); return e;
  };
  const head = Uint8Array.from([0, 0, 0, 27, 11, 0, 0, 0, 2, 0, 0, 0]);   // size, version, SERVER_NOTIFY; WORKINGINFO, count 2
  const pkt = new Uint8Array(head.length + 152);
  pkt.set(head); pkt.set(entry(5, 12320, [43, 155, 210, 181], 1, "ga-game5-intl.tencentcloudga030.cn"), 12);
  pkt.set(entry(6, 12320, [43, 155, 210, 182], 0, "ignored.example"), 88);
  await s.onPacket(27, pkt);
  assert.equal(s.workers.get(5), "ws://ga-game5-intl.tencentcloudga030.cn:12420");
  assert.equal(s.workers.get(6), "ws://43.155.210.182:12420");
  assert.equal(workerDomain(Uint8Array.from([...Buffer.from("bad host"), 0])), "");
  assert.equal(workerDomain(Uint8Array.from([...Buffer.from("a.b"), 0, 65, 66])), "a.b");
});

test("the games session signs in at the Global server's current name; never connecting reads config.js again", async () => {
  const refreshed: string[] = [];
  const s = session(refreshed);
  const dialled: string[] = [];
  (s as any).o.hub.platform.ws = { connect: async (url: string) => { dialled.push(url); throw new Error("SocketTimeoutException: failed to connect"); } };
  await s.run();
  assert.deepEqual(dialled, ["ws://global.example:12420"]);
  assert.deepEqual(refreshed, ["config"]);
  assert.match(String(s.error), /SocketTimeoutException/);
});

test("going online for games after failures: 1, 2, 4, 8, then every 15 minutes; a person's action tries now", async () => {
  const hub = new Hub(fakePlatform([]).platform);
  const t = new Tygem(hub);
  let tries = 0;
  t.play.keepOnline = () => true;
  t.play.ensure = async () => { tries++; throw new Error("Tygem didn't answer"); };
  const gaps: number[] = [];
  for (let i = 0; i < 6; i++) {
    t.onlineNext = 0;                    // (as if its time came)
    const before = Date.now();
    await t.goOnline();
    gaps.push(Math.round((t.onlineNext - before) / 60000));
  }
  assert.deepEqual(gaps, [1, 2, 4, 8, 15, 15]);
  const n = tries;
  await t.goOnline();                    // (the minute timer, too soon)
  assert.equal(tries, n);
  await t.setAvailable(true);            // the person switched taking games on: tried now
  assert.equal(tries, n + 1);
  t.play.ensure = async () => {};
  await t.goOnline(true);
  assert.deepEqual([t.onlineFails, t.onlineNext], [0, 0]);
});

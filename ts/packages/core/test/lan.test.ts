import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub } from "../src/hub";
import { lanPeerOk } from "../src/lan";
import type { LanListener, LanUdp, SocketConn } from "../src/platform";
import { fakePlatform, until } from "./fake";

/** An in-memory home network: TCP listeners by ip:port, UDP broadcast to every device. */
class FakeNet {
  listeners = new Map<string, (c: SocketConn, from: string) => void>();
  udps: { ip: string; port: number; fn: (t: string, from: string) => void; closed: boolean }[] = [];
  down = new Set<string>();
  private nextPort = 40000;
  pair(ipA = "", ipB = ""): [SocketConn, SocketConn] {
    const mk = () => ({ data: [] as ((d: Uint8Array) => void)[], close: [] as ((r: string) => void)[], closed: false });
    const a = mk(), b = mk();
    const end = (me: typeof a, other: typeof a): SocketConn => ({
      write: (d) => { if (me.closed || this.down.has(ipA) || this.down.has(ipB)) return; const copy = d.slice(); setImmediate(() => { if (!other.closed) other.data.forEach((f) => f(copy)); }); },
      close: () => { for (const s of [me, other]) if (!s.closed) { s.closed = true; const fs = s.close; setImmediate(() => fs.forEach((f) => f("closed"))); } },
      onData: (fn) => { me.data.push(fn); },
      onClose: (fn) => { me.close.push(fn); },
    });
    return [end(a, b), end(b, a)];
  }
  device(ip: string) {
    const f = fakePlatform([]);
    const net = this;
    const conns: SocketConn[] = [];
    f.platform.sockets = {
      async connect(host, port) {
        await new Promise((r) => setImmediate(r));
        const l = net.listeners.get(`${host}:${port}`);
        if (!l || net.down.has(host) || net.down.has(ip)) throw new Error("connection refused");
        const [mine, theirs] = net.pair(ip, host);
        conns.push(mine, theirs);
        l(theirs, ip);
        return mine;
      },
    };
    f.platform.lan = {
      async address() { return ip; },
      async listen(): Promise<LanListener> {
        const port = net.nextPort++;
        return { port, onConnection: (fn) => { net.listeners.set(`${ip}:${port}`, fn); }, close: () => { net.listeners.delete(`${ip}:${port}`); } };
      },
      async udp(port): Promise<LanUdp> {
        const me = { ip, port, fn: (_t: string, _f: string) => {}, closed: false };
        net.udps.push(me);
        return {
          send: (t) => { if (net.down.has(ip)) return; for (const u of net.udps) if (!u.closed && u.port === port && !net.down.has(u.ip)) setImmediate(() => u.fn(t, ip)); },
          onMessage: (fn) => { me.fn = fn; },
          close: () => { me.closed = true; },
        };
      },
    };
    const hub = new Hub(f.platform);
    const events: any[] = [];
    void hub.connect({ send: (t: string) => { events.push(JSON.parse(t)); }, close() {}, closed: false });
    const call = async (op: string, args: any = {}) => {
      let out: any;
      await hub.handle({ send: (t: string) => { out = JSON.parse(t); }, close() {}, closed: false }, { ...args, id: 1, op });   // like the page: args can't replace the request id
      if (!out.ok) throw new Error(out.error);
      return out.data;
    };
    /** pull the plug: this device vanishes from the network */
    const unplug = () => { net.down.add(ip); for (const c of conns) c.close(); };
    return { hub, events, call, unplug, ip };
  }
}

test("only home-network addresses count", () => {
  for (const ip of ["192.168.1.5", "10.0.0.2", "172.20.1.1", "169.254.3.4", "::ffff:192.168.0.9"]) assert.ok(lanPeerOk(ip), ip);
  for (const ip of ["8.8.8.8", "127.0.0.1", "100.79.115.44", "172.32.0.1", "192.169.1.1", "", "fe80::1", "999.1.1.1"]) assert.ok(!lanPeerOk(ip), ip);
});

test("Wi-Fi lobby: find, join, chat, match, play, and the host handing over when they leave", async () => {
  const net = new FakeNet();
  const A = net.device("192.168.1.10"), B = net.device("192.168.1.11"), C = net.device("192.168.1.12");
  try {
    for (const [d, n] of [[A, "Ann"], [B, "Bo"], [C, "Cy"]] as const) await d.call("lan_start", { name: n, ids: { ogs: n.toLowerCase(), kgs: "x@y.z" } });
    await assert.rejects(net.device("192.168.1.13").call("lan_host", { title: "x" }), /lobby name/);

    const st = await A.call("lan_host", { title: "Living room" });
    assert.equal(st.lobby.role, "host");
    // B and C hear the announcement
    await until(() => B.hub.lan!.lobbies.size === 1 && C.hub.lan!.lobbies.size === 1, 5000);
    const lobbyId = [...B.hub.lan!.lobbies.keys()][0];
    await B.call("lan_join", { lobby: lobbyId });
    await new Promise((r) => setTimeout(r, 5));
    await C.call("lan_join", { lobby: lobbyId });
    await until(() => A.hub.lan!.lobby!.members.length === 3 && C.hub.lan!.lobby!.members.length === 3);
    // profiles travel with the member list; emails are never shared
    const bo = C.hub.lan!.lobby!.members.find((m) => m.name === "Bo")!;
    assert.deepEqual(bo.ids, { ogs: "bo" });

    // chat reaches everyone, in order
    await B.call("lan_chat", { text: "hi all" });
    await until(() => A.hub.lan!.chat.length === 1 && C.hub.lan!.chat.length === 1);
    assert.equal(C.hub.lan!.chat[0].name, "Bo");

    // quick match: B and C ask for 9x9, the host pairs them, Black connects to White
    await B.call("lan_match", { size: 9 });
    await until(() => A.hub.lan!.lobby!.queue.length === 1);
    await C.call("lan_match", { size: 9 });
    await until(() => B.hub.lan!.games.size === 1 && C.hub.lan!.games.size === 1);
    const gid = [...B.hub.lan!.games.keys()][0];
    await until(() => !!B.hub.lan!.games.get(gid)!.line && !!C.hub.lan!.games.get(gid)!.line);
    const g = B.hub.lan!.games.get(gid)!.info;
    assert.equal(g.size, 9); assert.equal(g.komi, 5.5);
    const blackDev = g.black === B.hub.lan!.me.pid ? B : C, whiteDev = blackDev === B ? C : B;
    await blackDev.call("lan_game_send", { gid, msg: { t: "move", m: [2, 2], n: 1 } });
    await until(() => whiteDev.events.some((e) => e.ev === "lan_game" && e.msg?.n === 1));

    // a direct challenge: C challenges B, B says no, then yes
    await C.call("lan_challenge", { to: B.hub.lan!.me.pid, size: 13, color: "white" });
    await until(() => B.events.some((e) => e.ev === "lan_challenge"));
    const ch = B.events.filter((e) => e.ev === "lan_challenge").pop().challenge;
    assert.equal(ch.name, "Cy"); assert.equal(ch.size, 13);
    await B.call("lan_answer", { challenge: ch.id, yes: true });
    await until(() => [...C.hub.lan!.games.values()].some((x) => x.info.size === 13));
    const g13 = [...C.hub.lan!.games.values()].find((x) => x.info.size === 13)!.info;
    assert.equal(g13.white, C.hub.lan!.me.pid);
    // the game ends (say B resigned): ending it on one side closes it on both, so neither lists it as connected
    await until(() => !!C.hub.lan!.games.get(g13.gid)?.line && !!B.hub.lan!.games.get(g13.gid)?.line);
    await B.call("lan_game_end", { gid: g13.gid });
    await until(() => !C.hub.lan!.games.has(g13.gid) && !B.hub.lan!.games.has(g13.gid));
    assert.ok(!(await C.call("lan_status")).games.some((x: any) => x.gid === g13.gid));

    // offers: A offers 19x19 as Black, C accepts
    await A.call("lan_seek", { size: 19, color: "black" });
    await until(() => C.hub.lan!.lobby!.seeks.length === 1);
    await C.call("lan_accept", { seek: C.hub.lan!.lobby!.seeks[0].id });
    await until(() => A.hub.lan!.games.size === 1 && C.hub.lan!.games.size === 2);
    const g2 = [...A.hub.lan!.games.values()][0].info;
    assert.equal(g2.black, A.hub.lan!.me.pid);
    await until(() => !!A.hub.lan!.games.get(g2.gid)!.line);

    // the host walks away: B joined first, so B hosts now and C follows
    await A.call("lan_leave");
    await until(() => B.hub.lan!.role === "host" && C.hub.lan!.role === "member" && C.hub.lan!.lobby?.host === B.hub.lan!.me.pid, 5000);
    await until(() => B.hub.lan!.lobby!.members.length === 2);
    assert.equal(C.hub.lan!.chat.length, 1, "chat carries over");
    await C.call("lan_chat", { text: "still here" });
    await until(() => B.hub.lan!.chat.length === 2);
    // the game between B and C didn't need the host
    await whiteDev.call("lan_game_send", { gid, msg: { t: "move", m: [6, 6], n: 2 } });
    await until(() => blackDev.events.some((e) => e.ev === "lan_game" && e.msg?.n === 2));
    // B's lobby is announced again under the same id
    await until(() => A.hub.lan!.lobbies.has(lobbyId), 5000);

    // now the new host drops off the network without saying goodbye: C is alone and hosts
    A.hub.lan!.leave();
    B.unplug();
    await until(() => C.hub.lan!.role === "host", 20000);
  } finally {
    for (const d of [A, B, C]) await d.hub.lan?.stop();
  }
});

test("clubs: founder-signed details, members join at a meetup, results count once both players sign", async () => {
  const net = new FakeNet();
  const A = net.device("192.168.1.20"), B = net.device("192.168.1.21"), C = net.device("192.168.1.22");
  try {
    for (const [d, n] of [[A, "Ann"], [B, "Bo"], [C, "Cy"]] as const) await d.call("lan_start", { name: n, ids: { ogs: n.toLowerCase() } });
    await assert.rejects(A.call("club_create", { name: "Valley Go", discord: "https://evil.example/x" }), /Discord/);
    const club = await A.call("club_create", { name: "Valley Go", discord: "https://discord.gg/abc123" });
    assert.equal(club.mine, true); assert.equal(club.organizer, true);
    await A.call("club_post", { club: club.id, kind: "meeting", text: "Thursday at the library", when: "Thu 7pm" });
    // a post is removed by naming it as "post" (the request's own id stays the request's)
    const news = (await A.call("club_post", { club: club.id, text: "typo" })).posts.find((p: any) => p.text === "typo");
    assert.equal((await A.call("club_post", { club: club.id, post: news.id, gone: true, text: "" })).posts.length, 1);
    await A.call("lan_host", { club: club.id });
    await until(() => B.hub.lan!.lobbies.size === 1 && C.hub.lan!.lobbies.size === 1, 5000);
    const lob = [...B.hub.lan!.lobbies.values()][0];
    assert.equal(lob.club?.name, "Valley Go");
    await B.call("lan_join", { lobby: lob.id });
    await C.call("lan_join", { lobby: lob.id });
    // everyone ends up with the club, its meeting and all three roster entries
    await until(() => [A, B, C].every((d) => Object.keys(d.hub.clubs!.clubs.get(club.id)?.members ?? {}).length === 3), 5000);
    const cv = (await C.call("club_list")).clubs[0];
    assert.equal(cv.name, "Valley Go"); assert.equal(cv.posts[0].when, "Thu 7pm"); assert.equal(cv.organizer, false);
    await assert.rejects(C.call("club_post", { club: club.id, text: "fake news" }), /organizers/);
    await assert.rejects(C.call("club_update", { club: club.id, name: "Mine now" }), /founder/);

    // a forged copy (C renames the club and adds a post signed by itself) is ignored by everyone
    const doc = JSON.parse(JSON.stringify(C.hub.clubs!.clubs.get(club.id)));
    doc.info.body.name = "Hijacked"; doc.info.body.v = 99;
    assert.equal(await B.hub.clubs!.check(doc), null);

    // B and C play: both report White won -> it's on everyone's ladder
    await B.call("lan_match", { size: 9 }); await C.call("lan_match", { size: 9 });
    await until(() => B.hub.lan!.games.size === 1 && C.hub.lan!.games.size === 1);
    const gid = [...B.hub.lan!.games.keys()][0];
    await until(() => !!B.hub.lan!.games.get(gid)!.line && !!C.hub.lan!.games.get(gid)!.line);
    await B.call("lan_result", { gid, winner: "white", sgf: "(;GM[1]SZ[9])" });
    await C.call("lan_result", { gid, winner: "white" });
    await until(() => [A, B, C].every((d) => !!d.hub.clubs!.clubs.get(club.id)?.results[gid]), 5000);
    const st = (await A.call("club_list")).clubs[0].standings;
    assert.equal(st.length, 2); assert.equal(st[0].won, 1); assert.ok(st[0].rating > 1500);
    assert.equal(await A.call("club_sgf", { club: club.id, game: gid }), "(;GM[1]SZ[9])");
    // with both results signed the game's connection is closed and it isn't listed as connected any more
    await until(() => !B.hub.lan!.games.has(gid) && !C.hub.lan!.games.has(gid), 5000);
  } finally {
    for (const d of [A, B, C]) await d.hub.lan?.stop();
  }
});

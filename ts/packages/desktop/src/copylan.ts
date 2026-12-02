/**
 * Copy to another device, from a computer: while a copy code is waiting, a tiny second listener on the home network
 * serves only GET /api/copy/<id> (the encrypted copy, once) to devices on the home network, then closes. ConnorGo
 * itself keeps listening on this computer only.
 */
import { createServer, type Server } from "node:http";
import { networkInterfaces } from "node:os";
import { copy, type Hub } from "@connorgo/core";
import { privateIp } from "./guard";

const PRIVATE4 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;

/** This computer's address on the home network (192.168.x.x first), or null. */
export function lanAddress(): string | null {
  const all: string[] = [];
  for (const list of Object.values(networkInterfaces()))
    for (const a of list || []) if (a.family === "IPv4" && !a.internal && PRIVATE4.test(a.address)) all.push(a.address);
  return all.find((a) => a.startsWith("192.168.")) ?? all[0] ?? null;
}

let lan: { server: Server; base: string; timer: NodeJS.Timeout } | null = null;

export function serveCopy(hub: Hub, path: string): string | null {
  const m = /^\/api\/copy\/([A-Za-z0-9_-]{16,64})$/.exec(path);
  return m ? copy.take(hub, m[1]) : null;
}

function closeWhenDone(hub: Hub) {
  if (!lan) return;
  clearTimeout(lan.timer);
  lan.timer = setTimeout(() => {
    if (copy.pending(hub)) return closeWhenDone(hub);
    lan?.server.close(); lan = null;
  }, copy.TTL_MS + 5000);
  lan.timer.unref();
}

/** Start (or reuse) the home-network listener. Its base address, e.g. http://192.168.1.20:8103. */
export async function lanBase(hub: Hub, port: number): Promise<string> {
  if (lan) { closeWhenDone(hub); return lan.base; }
  const ip = lanAddress();
  if (!ip) throw new Error("this computer isn't on a home network (Wi-Fi or Ethernet)");
  const server = createServer((req, res) => {
    const peer = req.socket.remoteAddress;
    const blob = req.method === "GET" && privateIp(peer) ? serveCopy(hub, new URL(req.url || "/", "http://x").pathname) : null;
    res.writeHead(blob === null ? 404 : 200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(blob ?? "this copy code was used or has expired");
    if (blob !== null && !copy.pending(hub)) setTimeout(() => { if (lan && !copy.pending(hub)) { lan.server.close(); clearTimeout(lan.timer); lan = null; } }, 1000);
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "0.0.0.0", () => resolve()); });
  lan = { server, base: `http://${ip}:${port}`, timer: setTimeout(() => {}, 0) };
  closeWhenDone(hub);
  hub.platform.log.info(`copy listener open on the home network at ${lan.base} until the copy is collected`);
  return lan.base;
}

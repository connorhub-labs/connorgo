/** Device details for problem reports and `connorgo doctor`. */
import { existsSync, openSync, readSync, fstatSync, closeSync } from "node:fs";
import { homedir, release, userInfo, arch, type as osType } from "node:os";
import { join } from "node:path";
import type { report } from "@connorgo/core";
import { HOME, PORT } from "./paths";

/** The last n lines of a file, reading at most `budget` bytes from its end. */
export function tail(path: string, n: number, budget = 64 * 1024): string[] {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - budget);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let lines = buf.toString("utf8").split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (size > budget && lines.length) lines = lines.slice(1);     // the first line is probably cut off
    return lines.slice(-n);
  } catch { return []; } finally { closeSync(fd); }
}

function have(tool: string): boolean {
  const exe = tool + (process.platform === "win32" ? ".exe" : "");
  const dirs = (process.env.PATH || "").split(process.platform === "win32" ? ";" : ":");
  dirs.push(join(homedir(), ".local", "bin"), join(process.env.ProgramFiles || "C:/Program Files", "Tailscale"), "/Applications/Tailscale.app/Contents/MacOS");
  return dirs.some((d) => d && (existsSync(join(d, exe)) || existsSync(join(d, tool.charAt(0).toUpperCase() + tool.slice(1)))));
}

export async function diagnostics(autostartState?: string): Promise<report.DiagInfo> {
  let user = "";
  try { user = userInfo().username; } catch { /* none */ }
  let logTail: string[] = [];
  for (const p of [join(HOME, "connorgo.log"), join(HOME, "connorgo-stdout.log")]) { logTail = tail(p, 40); if (logTail.length) break; }
  return {
    os: `${osType()} ${release()} (${arch()})`, runtime: `Node: ${process.version} (${process.execPath})`, home: homedir(), user,
    port: PORT, autostart: autostartState, tools: { Tailscale: have("tailscale") }, logTail, updateTail: tail(join(HOME, "update.log"), 12),
  };
}

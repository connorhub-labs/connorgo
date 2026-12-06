/**
 * Gobana command line (the same commands as the Python version):
 *   gobana                 run Gobana (open http://localhost:8101)
 *   gobana --open          run it and open the page
 *   gobana open            open Gobana in its own app window (starting it first if needed)
 *   gobana autostart on|off|status
 *   gobana status          is Gobana running?
 *   gobana doctor          a diagnostic summary for bug reports (no passwords, usernames or tokens)
 *   gobana report "what went wrong" [--yes]
 *   gobana uninstall       stop it and remove it from login (your data in ~/.gobana stays)
 *   gobana --version
 */
import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { autostart, windowsStopAll, winVbs } from "./autostart";
import { openApp } from "./appwindow";
import { diagnostics } from "./diag-node";
import { ENTRY, HOME, NODE, PROBE, URL_, migrateHome, running, version } from "./paths";
import { report } from "@gobana/core";
import { main } from "./main";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const HELP = `Gobana ${version()}

  gobana                 run Gobana (open ${URL_})
  gobana --open          run it and open the page
  gobana open            open Gobana in its own app window (starts it if it isn't running)
  gobana autostart on    start Gobana now and every time you log in
  gobana autostart off   stop starting it at login (and stop the running copy)
  gobana status          is Gobana running?
  gobana doctor          a diagnostic summary for bug reports (no passwords, usernames or tokens)
  gobana report "what went wrong"   show that summary with your note, and send it if you agree
  gobana uninstall       stop it and remove it from login (your data in ~/.gobana stays)
  gobana --version
`;

async function startIfNeeded(): Promise<boolean> {
  if (await running()) return true;
  if (process.platform === "win32" && existsSync(winVbs())) spawn("wscript", [winVbs()], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  else spawn(NODE, [ENTRY, "serve"], { detached: true, stdio: "ignore", windowsHide: true, cwd: HOME }).unref();
  for (let i = 0; i < 60; i++) { await new Promise((r) => setTimeout(r, 500)); if (await running()) return true; }
  return false;
}

/** The redacted summary, from outside the server (it may not be running). */
async function summaryText(): Promise<string> {
  let state = "";
  await autostart("status", (m) => { state = m; });
  const d = await diagnostics(state);
  const up = await running();
  const lines = [report.MARKER, "", `- Gobana: ${version()} (desktop)`, `- OS: ${d.os}`, `- ${d.runtime}`, `- Port: ${d.port}`,
                 `- Running: ${up ? "yes" : "no"}`, `- Autostart: ${state}`];
  if (up) {
    try {
      const st = await (await fetch(PROBE + "/api/settings")).json() as any;
      lines.push(`- Experimental servers on: ${(st.experimental || []).join(", ") || "none"}`);
      const rs = await (await fetch(PROBE + "/api/report/status")).json() as any;
      // every server it knows: running ones with their state, the others as off (and why)
      lines.push("", "### Servers", ...report.serverLines(rs.servers || {}));
    } catch { /* not answering */ }
  }
  lines.push("", "### Last log lines", "```", ...(d.logTail?.length ? d.logTail : ["(no log yet)"]), "```");
  if (d.updateTail?.length) lines.push("", "### Last update", "```", ...d.updateTail, "```");
  return report.redact(lines.join("\n"), { secrets: savedSecrets(), home: d.home, user: d.user });
}

function savedSecrets(): string[] {
  const out = new Set<string>();
  const dir = join(HOME, "logins");
  try {
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".cred")) for (const l of readFileSync(join(dir, f), "utf8").split(/\r?\n/).slice(0, 2)) if (l.trim().length >= 3) out.add(l.trim());
      if (f === "ogs.oauth.json") { const d = JSON.parse(readFileSync(join(dir, f), "utf8")); for (const k of ["access_token", "refresh_token"]) if (d[k]) out.add(String(d[k])); }
    }
  } catch { /* none */ }
  return [...out];
}

async function sendReport(args: string[]): Promise<number> {
  const yes = args.includes("--yes");
  const what = args.filter((a) => a !== "--yes").join(" ").trim();
  if (!what) { console.log('Usage: gobana report "what went wrong" [--yes]'); return 2; }
  const d = await diagnostics();
  const [title, body] = report.buildReport(what, await summaryText(), { secrets: savedSecrets(), home: d.home, user: d.user }, version());
  console.log(body);
  console.log("\n---\nThis is everything that will be sent. Saved logins, emails, IP addresses, account names and tokens are removed " +
              "automatically, but check it: if you see anything private, answer no and run it again without it.");
  if (!yes) {
    if (!process.stdin.isTTY) { console.log("Not sent (no answer). Add --yes once the person has agreed."); return 1; }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const a = (await rl.question("Send it? [y/N] ")).trim().toLowerCase();
    rl.close();
    if (a !== "y" && a !== "yes") { console.log("Not sent."); return 1; }
  }
  console.log("Sending…");
  try {
    const r = await fetch(report.REPORT_URL, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": `Gobana/${version()}` },
                                               body: report.payload(title, body, version()), signal: AbortSignal.timeout(20000) });
    const out = await r.json().catch(() => null) as any;
    if (!r.ok || !out?.ok) { console.log(`Failed: ${out?.error || `the report service answered ${r.status}`}`); return 1; }
    console.log(out.url ? `Sent. Report: ${out.url}` : "Sent.");
    return 0;
  } catch (e) { console.log(`Failed: couldn't reach the report service (${(e as Error).message})`); return 1; }
}

export async function cli(args: string[]): Promise<number | null> {
  const cmd = args[0];
  // once: ~/.connorgo (before ConnorGo became Gobana) becomes ~/.gobana, so the logins stay (not for a quick question)
  if (!["-h", "--help", "help", "--version", "status"].includes(cmd)) {
    try { if (migrateHome()) console.log(`Gobana (formerly ConnorGo): your logins and settings are now in ${HOME}`); }
    catch (e) { console.error(`Couldn't move ~/.connorgo to ${HOME}: ${(e as Error).message}`); }
  }
  if (cmd === "-h" || cmd === "--help" || cmd === "help") { console.log(HELP); return 0; }
  if (cmd === "--version") { console.log(version()); return 0; }
  if (cmd === "status") {
    if (await running()) { console.log(`Gobana is running: ${URL_}`); return 0; }
    console.log("Gobana is not running"); return 1;
  }
  if (cmd === "open") {
    if (!(await startIfNeeded())) { console.log("Gobana didn't start; see `gobana doctor`"); return 1; }
    openApp(URL_); return 0;
  }
  if (cmd === "doctor") { console.log(await summaryText()); return 0; }
  if (cmd === "report") return sendReport(args.slice(1));
  if (cmd === "autostart") {
    const a = (args[1] || "status") as "on" | "off" | "status";
    if (!["on", "off", "status"].includes(a)) { console.log("usage: gobana autostart [on|off]"); return 2; }
    return autostart(a);
  }
  if (cmd === "uninstall") {
    // the platform's own uninstaller: it stops Gobana, removes it from login and deletes the program
    // (a copy installed before the rename is still in its ConnorGo folder)
    const first = (ps: string[]) => ps.find((p) => existsSync(p)) ?? "";
    const win = first(["Gobana", "ConnorGo"].map((n) => join(process.env.LOCALAPPDATA || "", n, "unins000.exe")));
    const mac = first(["Gobana", "ConnorGo"].map((n) => `/Applications/${n}.app/Contents/Resources/uninstall.sh`));
    const lin = first(["gobana", "connorgo"].map((n) => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), n, "uninstall.sh")));
    console.log("Uninstalling Gobana… (your logins and game logs in ~/.gobana stay; delete that folder to remove them)");
    if (process.platform === "win32" && existsSync(win)) { spawn(win, [], { detached: true, stdio: "ignore" }).unref(); return 0; }
    if (process.platform === "darwin" && existsSync(mac)) return spawnSync("/bin/bash", [mac], { stdio: "inherit" }).status ?? 1;
    if (process.platform === "linux" && existsSync(lin)) return spawnSync("/bin/sh", [lin], { stdio: "inherit" }).status ?? 1;
    await autostart("off");
    if (process.platform === "win32") windowsStopAll();
    console.log("Removed from login. This copy wasn't installed with a Gobana installer: delete its folder yourself.");
    return 0;
  }
  // run the server (`serve`, or no command, or --open)
  await main();
  if (args.includes("--open")) setTimeout(() => openApp(URL_), 1500);
  return null;                                     // keep running
}

if (require.main === module) {
  cli(process.argv.slice(2)).then((code) => { if (code !== null) process.exit(code); })
    .catch((e) => { console.error(e?.message || e); process.exit(1); });
}

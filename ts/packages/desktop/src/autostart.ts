/**
 * Start Gobana at login (and the tray / menu-bar icon), like `gobana autostart` in the Python version:
 * a LaunchAgent on macOS, Startup items on Windows, a systemd user service on Linux.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ENTRY, HOME, LABEL, NODE, TRAY_LABEL, URL_, findTray, running } from "./paths";

const envVars = () => Object.entries(process.env).filter(([k]) => k.startsWith("GOBANA_")) as [string, string][];

export const startupDir = () => join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
const newVbs = () => join(startupDir(), "Gobana.vbs");
export const winTrayVbs = () => join(startupDir(), "Gobana Tray.vbs");
/** The Startup item that starts the server: Gobana.vbs, or ConnorGo.vbs of a copy installed before the rename. */
export const winVbs = () => !existsSync(newVbs()) && existsSync(LEGACY.vbs()) ? LEGACY.vbs() : newVbs();
export const macPlist = () => join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
export const macTrayPlist = () => join(homedir(), "Library", "LaunchAgents", `${TRAY_LABEL}.plist`);
const linuxUnit = () => join(homedir(), ".config", "systemd", "user", "gobana.service");

/** Login items made before ConnorGo became Gobana: they count as on, and "on"/"off" replace or remove them. */
export const LEGACY = {
  vbs: () => join(startupDir(), "ConnorGo.vbs"),
  trayVbs: () => join(startupDir(), "ConnorGo Tray.vbs"),
  plist: () => join(homedir(), "Library", "LaunchAgents", "com.connorgo.plist"),
  trayPlist: () => join(homedir(), "Library", "LaunchAgents", "com.connorgo.tray.plist"),
  unit: () => join(homedir(), ".config", "systemd", "user", "connorgo.service"),
};
/** Started by an old login item (its connorgo.js stub loads this program): removing that item would stop this process. */
function underLegacyItem(): boolean {
  if (process.platform === "darwin") return (process.env.XPC_SERVICE_NAME || "").startsWith("com.connorgo");
  if (process.platform === "linux") { try { return readFileSync("/proc/self/cgroup", "utf8").includes("connorgo.service"); } catch { return false; } }
  return false;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function plist(d: Record<string, unknown>): string {
  const v = (x: unknown): string => typeof x === "boolean" ? (x ? "<true/>" : "<false/>")
    : Array.isArray(x) ? `<array>${x.map(v).join("")}</array>`
    : typeof x === "object" && x !== null ? `<dict>${Object.entries(x).map(([k, y]) => `<key>${xml(k)}</key>${v(y)}`).join("")}</dict>`
    : `<string>${xml(String(x))}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">${v(d)}</plist>\n`;
}

/** A VBScript line that runs a command hidden: every argument quoted the VBScript way. */
const vbsRun = (args: string[]) => `sh.Run "${args.map((a) => `""${a.replace(/"/g, "")}""`).join(" ")}", 0, False\r\n`;
const vbsEnv = () => envVars().map(([k, v]) => `sh.Environment("Process")("${k}") = "${v.replace(/"/g, '""')}"\r\n`).join("");

export function trayCommand(): string[] | null {
  const dir = findTray();
  if (!dir) return null;
  if (process.platform === "win32") return ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
                                            "-File", join(dir, "tray-windows.ps1")];
  if (process.platform === "darwin") return ["/usr/bin/osascript", "-l", "JavaScript", join(dir, "tray-mac.js"), dir];
  return null;                                     // Linux: no tray icon (the app menu entry opens it)
}

export async function autostart(action: "on" | "off" | "status", say = (m: string) => console.log(m)): Promise<number> {
  if (process.platform === "darwin") return mac(action, say);
  if (process.platform === "win32") return windows(action, say);
  return linux(action, say);
}

function mac(action: string, say: (m: string) => void): number {
  const p = macPlist(), tp = macTrayPlist();
  if (action === "status") { say(existsSync(p) || existsSync(LEGACY.plist()) ? "on" : "off"); return 0; }
  if (action === "on" && underLegacyItem()) { say(`Gobana is running and will start at login. Open ${URL_}`); return 0; }
  for (const f of [LEGACY.trayPlist(), LEGACY.plist()]) if (existsSync(f)) { spawnSync("launchctl", ["unload", "-w", f]); rmSync(f, { force: true }); }
  if (action === "off") {
    for (const f of [tp, p]) { spawnSync("launchctl", ["unload", "-w", f]); rmSync(f, { force: true }); }
    say("Gobana will no longer start at login.");
    return 0;
  }
  const log = join(HOME, "gobana-stdout.log");
  mkdirSync(HOME, { recursive: true });
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(p, plist({ Label: LABEL, ProgramArguments: [NODE, ENTRY, "serve"], EnvironmentVariables: Object.fromEntries(envVars()),
                           RunAtLoad: true, KeepAlive: true, StandardOutPath: log, StandardErrorPath: log }));
  spawnSync("launchctl", ["unload", "-w", p]);
  const r = spawnSync("launchctl", ["load", "-w", p], { encoding: "utf8" });
  if (r.status !== 0) { say("Couldn't start it with launchctl: " + (r.stderr || "").trim()); return 1; }
  const tray = trayCommand();
  if (tray) {
    // the menu-bar icon: only in a logged-in desktop session, and not restarted if the person hides it
    writeFileSync(tp, plist({ Label: TRAY_LABEL, ProgramArguments: tray, EnvironmentVariables: Object.fromEntries(envVars()),
                              RunAtLoad: true, KeepAlive: false, LimitLoadToSessionType: "Aqua", StandardOutPath: log, StandardErrorPath: log }));
    spawnSync("launchctl", ["unload", "-w", tp]);
    spawnSync("launchctl", ["load", "-w", tp]);
  }
  say(`Gobana is running and will start at login. Open ${URL_}`);
  return 0;
}

/** Stop running copies of this app (server and tray) on Windows, except this process. */
export function windowsStopAll(alsoTray = true) {
  const me = process.pid;
  // (connorgo.js: the stub that a copy installed before the rename still starts)
  const filter = alsoTray ? "$_.CommandLine -like '*gobana.js*' -or $_.CommandLine -like '*connorgo.js*' -or $_.CommandLine -like '*tray-windows.ps1*'"
    : "$_.CommandLine -like '*gobana.js*serve*' -or $_.CommandLine -like '*connorgo.js*serve*'";
  spawnSync("powershell", ["-NoProfile", "-Command",
    `Get-CimInstance Win32_Process | Where-Object { (${filter}) -and $_.ProcessId -ne ${me} -and $_.CommandLine -notlike '*Get-CimInstance*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`],
    { windowsHide: true });
}

async function windows(action: string, say: (m: string) => void): Promise<number> {
  const vbs = newVbs(), tvbs = winTrayVbs();
  if (action === "status") { say(existsSync(vbs) || existsSync(LEGACY.vbs()) ? "on" : "off"); return 0; }
  rmSync(LEGACY.vbs(), { force: true }); rmSync(LEGACY.trayVbs(), { force: true });
  if (action === "off") {
    rmSync(vbs, { force: true }); rmSync(tvbs, { force: true });
    windowsStopAll();
    say("Gobana will no longer start at login, and the running copy was stopped.");
    return 0;
  }
  mkdirSync(startupDir(), { recursive: true });
  const head = 'Set sh = CreateObject("WScript.Shell")\r\n' + vbsEnv();
  writeFileSync(vbs, head + vbsRun([NODE, ENTRY, "serve"]), "utf8");
  if (!(await running())) spawnSync("wscript", [vbs], { windowsHide: true });
  const tray = trayCommand();
  if (tray) {
    writeFileSync(tvbs, head + vbsRun(tray), "utf8");
    const n = spawnSync("powershell", ["-NoProfile", "-Command",
      "@(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*tray-windows.ps1*' -and $_.CommandLine -notlike '*Get-CimInstance*' }).Count"],
      { encoding: "utf8", windowsHide: true }).stdout?.trim();
    if (!n || n === "0") spawnSync("wscript", [tvbs], { windowsHide: true });
  }
  say(`Gobana is running and will start at login. Open ${URL_}`);
  return 0;
}

function linux(action: string, say: (m: string) => void): number {
  const unit = linuxUnit();
  if (action === "status") { say(existsSync(unit) || existsSync(LEGACY.unit()) ? "on" : "off"); return 0; }
  if (action === "on" && underLegacyItem()) { say(`Gobana is running and will start at login. Open ${URL_}`); return 0; }
  if (existsSync(LEGACY.unit())) { spawnSync("systemctl", ["--user", "disable", "--now", "connorgo"]); rmSync(LEGACY.unit(), { force: true }); }
  if (action === "off") {
    spawnSync("systemctl", ["--user", "disable", "--now", "gobana"]);
    rmSync(unit, { force: true });
    spawnSync("systemctl", ["--user", "daemon-reload"]);
    say("Gobana will no longer start at login, and the running copy was stopped.");
    return 0;
  }
  // quoted, so a value with spaces stays whole; systemd also reads % and \ specially
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  const env = envVars().map(([k, v]) => `Environment="${esc(k)}=${esc(v)}"\n`).join("");
  mkdirSync(join(homedir(), ".config", "systemd", "user"), { recursive: true });
  writeFileSync(unit, `[Unit]
Description=Gobana web client for online Go servers
After=network-online.target

[Service]
${env}ExecStart="${esc(NODE)}" "${esc(ENTRY)}" serve
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`);
  for (const cmd of [["daemon-reload"], ["enable", "--now", "gobana"], ["restart", "gobana"]]) {
    const r = spawnSync("systemctl", ["--user", ...cmd], { encoding: "utf8" });
    if (r.status !== 0) { say("systemctl failed: " + (r.stderr || "").trim()); return 1; }
  }
  say(`Gobana is running and will start at login. Open ${URL_}`);
  say("On a headless machine (like a Raspberry Pi) it only starts at boot after: sudo loginctl enable-linger $USER");
  return 0;
}

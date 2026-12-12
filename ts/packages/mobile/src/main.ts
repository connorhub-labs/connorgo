/** The app's start: the core with the phone's platform, the page wired to it, and app lifecycle (OGS sign-in links,
 *  keeping games connected in the background on Android). */
import { startCore, api, type Hub } from "@gobana/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } from "@capacitor/barcode-scanner";
import { appStorage, capacitorPlatform, fileLog, memoryLogger } from "./platform-capacitor";
import { installBridge } from "./bridge";
import { ConnorNet } from "./connornet";
import { Capacitor } from "@capacitor/core";
import { appupdate } from "@gobana/core";
import { androidUpdateNative } from "./appupdate-native";

declare const __GOBANA_VERSION__: string;
(window as any).GOBANA_APP = true;          // the page shows the app's own parts (Scan code, the offline copy code)
// Me → Receive from another device → Scan code
(window as any).GobanaScan = async (instructions?: string): Promise<string> => {
  const r = await CapacitorBarcodeScanner.scanBarcode({ hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
    scanInstructions: instructions || "Point at the copy code on the other device's screen", scanButton: false });
  return r.ScanResult || "";
};

// game screen → SGF: the share sheet (save to Files or Drive, send, open in a Go app)
(window as any).GobanaSaveFile = (name: string, text: string, b64?: string, mime?: string): Promise<{ uri: string }> => ConnorNet.saveFile({ name, text, b64, mime });
(window as any).GobanaSpeak = (text: string): void => { ConnorNet.speak({ text }).catch(() => {}); };
// "Your move" notifications: the opponent moved in a game that isn't on screen; open = "server/gameid", opened on a tap
(window as any).GobanaNotify = (id: number, title: string, text: string, open?: string): Promise<void> => ConnorNet.notify({ id, title, text, open });
// ...and taking one back once it's no longer our move there (opened, played, or the game ended)
(window as any).GobanaNotifyCancel = (id: number): Promise<void> => ConnorNet.cancelNotify({ id });
// may it post them? (ask: Android's own question, Android 13+)
(window as any).GobanaNotifyPermission = (ask?: boolean): Promise<{ granted: boolean }> => ConnorNet.notifyPermission({ ask: !!ask });
// a tapped notification: the page opens that game (gobana-reports#31); at a cold start the page may not be ready yet
async function takeOpen(): Promise<void> {
  try {
    const r = await ConnorNet.takeOpen();
    if (!r || !r.open) return;
    const w = window as any;
    if (typeof w.GobanaOpenGame === "function") w.GobanaOpenGame(r.open); else w.__cgOpen = r.open;
  } catch { /* not on this platform */ }
}
void ConnorNet.addListener("openGame", () => void takeOpen()).catch(() => {});
void takeOpen();
(window as any).GobanaShareText = (text: string, subject?: string): Promise<void> => ConnorNet.shareText({ text, subject });
(window as any).GobanaShareFile = (name: string, text: string, mime?: string, b64?: string): Promise<void> => ConnorNet.shareFile({ name, text, mime, b64 });

// Android: Share → Gobana from another app (a profile message, or a file with it in): the page adds them on Players
async function takeShared(): Promise<void> {
  try {
    const r = await ConnorNet.takeShared();
    if (!r || (!r.text && !r.error)) return;
    const w = window as any;
    if (typeof w.GobanaReceive === "function") w.GobanaReceive(r); else w.__cgShared = r;
  } catch { /* not on this platform */ }
}
void ConnorNet.addListener("shared", () => void takeShared()).catch(() => {});
void takeShared();

// the app's log: in memory (reports, Me → App log), to logcat with tag Gobana (`adb logcat -s Gobana`), and to
// gobana/gobana.log in the app's data (round 37: release builds don't pass the WebView console to logcat)
const toFile = fileLog(appStorage());
const log = memoryLogger((lvl, line) => { ConnorNet.log({ level: lvl, text: line }).catch(() => {}); toFile(line); });
const hubReady: Promise<Hub> = startCore(capacitorPlatform(__GOBANA_VERSION__, log));
installBridge(hubReady);
hubReady.then(() => log.info(`Gobana ${__GOBANA_VERSION__} app started`), (e) => log.error("Gobana didn't start", e));

// Android: the app updates itself (Me → Updates; core/src/appupdate.ts). iPhone/iPad apps come from the App Store.
let onScreen = true;
if (Capacitor.getPlatform() === "android") {
  (window as any).GOBANA_APP_UPDATES = true;
  void hubReady.then(async (hub) => {
    let soon: ReturnType<typeof setTimeout> | null = null;
    const u = new appupdate.AppUpdater({
      http: hub.platform.http, log, native: androidUpdateNative(),
      settings: () => hub.store.settings(), saveSettings: (s) => hub.store.saveSettings(s),
      busy: () => hub.gameBusy(), foreground: () => onScreen,
      // the page hears about it (download progress at most twice a second)
      changed: () => { soon ??= setTimeout(() => { soon = null; void hub.broadcast(hub.status()); }, 500); },
      tr: (k, ...v) => { const f = (window as any).GobanaTr; return typeof f === "function" ? f(k, ...v) : k.replace(/\{(\d+)\}/g, (_, i) => v[+i] ?? ""); },
      userAgent: `Gobana/${__GOBANA_VERSION__}`,
    });
    hub.appUpdater = u;
    await u.start();
  }).catch((e) => log.error("app updates didn't start", e));
}

// OGS sign-in: the page opens OGS in the system browser; OGS sends the person back to com.gobana.app://oauth/...
const realOpen = window.open.bind(window);
window.open = ((url?: string | URL, target?: string, features?: string) => {
  const u = String(url ?? "");
  if (/^https:\/\//.test(u)) { void Browser.open({ url: u }); return null; }
  return realOpen(url, target, features);
}) as typeof window.open;
App.addListener("appUrlOpen", async ({ url }) => {
  const u = new URL(url.replace(/^com\.gobana\.app:\/+/, "https://app/"));
  if (u.pathname !== "/oauth/ogs/callback") return;
  void Browser.close().catch(() => {});
  const r = await api.ogsOauthCallback(await hubReady, Object.fromEntries(u.searchParams));
  if (r.location) location.hash = r.location.replace(/^\/#/, "");
});

// Android's back button (or back gesture): the page goes back a step (closes a card, leaves a game, goes Home); only
// when it says so (a second press on Home) does the app close (gobana-reports#18: it used to leave at once)
App.addListener("backButton", () => {
  let r = "exit";
  try { const back = (window as any).GobanaBack; if (typeof back === "function") r = back(); } catch { /* leave as before */ }
  if (r === "exit") void App.exitApp();
});

// back on screen, or the network came back: servers that are offline reconnect now instead of at their next retry
async function reconnectOffline() {
  const hub = await hubReady;
  for (const [name, a] of hub.adapters) {
    const st = a.status();
    if (!st.connected && st.error && !st.elsewhere) { log.info(`${name}: reconnecting now (${String(st.error).slice(0, 80)})`); void a.relogin().catch(() => {}); }
  }
}
window.addEventListener("online", () => void reconnectOffline());

// connections stay up for a while when the app goes to the background (Android shows a notification meanwhile)
let kept = false;
App.addListener("appStateChange", ({ isActive }) => {
  if (isActive) void reconnectOffline();
  onScreen = isActive;
  void hubReady.then((hub) => hub.appUpdater?.appState(isActive)).catch(() => {});
  if (kept === !isActive) return;
  kept = !isActive;
  void ConnorNet.keepAlive({ on: kept, text: "Keeping your Go games connected" }).catch(() => {});
});

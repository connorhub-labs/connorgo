/** The app's start: the core with the phone's platform, the page wired to it, and app lifecycle (OGS sign-in links,
 *  keeping games connected in the background on Android). */
import { startCore, api, type Hub } from "@connorgo/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { CapacitorBarcodeScanner, CapacitorBarcodeScannerTypeHint } from "@capacitor/barcode-scanner";
import { capacitorPlatform, memoryLogger } from "./platform-capacitor";
import { installBridge } from "./bridge";
import { ConnorNet } from "./connornet";

declare const __CONNORGO_VERSION__: string;
(window as any).CONNORGO_APP = true;          // the page shows the app's own parts (Scan code, no copy sending)
// Me → Receive from another device → Scan code
(window as any).ConnorGoScan = async (): Promise<string> => {
  const r = await CapacitorBarcodeScanner.scanBarcode({ hint: CapacitorBarcodeScannerTypeHint.QR_CODE,
    scanInstructions: "Point at the copy code on the other device's screen", scanButton: false });
  return r.ScanResult || "";
};

// game screen → SGF: the share sheet (save to Files or Drive, send, open in a Go app)
(window as any).ConnorGoSaveFile = (name: string, text: string, b64?: string, mime?: string): Promise<{ uri: string }> => ConnorNet.saveFile({ name, text, b64, mime });
(window as any).ConnorGoSpeak = (text: string): void => { ConnorNet.speak({ text }).catch(() => {}); };
// Play → Two phones on Wi-Fi
type LanEv = { type: "open" | "line" | "close"; text?: string };
let lanFn: ((e: LanEv) => void) | null = null;
void ConnorNet.addListener("lan", (e: LanEv) => { if (lanFn) lanFn(e); });
(window as any).ConnorGoNet = {
  host: (name: string, size: number) => ConnorNet.lanHost({ name, size }),
  find: (ms: number) => ConnorNet.lanFind({ ms }).then((r) => r.hosts || []),
  join: (host: string, port: number) => ConnorNet.lanJoin({ host, port }),
  send: (text: string) => ConnorNet.lanSend({ text }),
  close: () => ConnorNet.lanClose(),
  on: (fn: (e: LanEv) => void) => { lanFn = fn; },
};
// Correspondence games: "your move" notifications
(window as any).ConnorGoNotify = (id: number, title: string, text: string): Promise<void> => ConnorNet.notify({ id, title, text });
(window as any).ConnorGoShareFile = (name: string, text: string, mime?: string, b64?: string): Promise<void> => ConnorNet.shareFile({ name, text, mime, b64 });

const log = memoryLogger();
const hubReady: Promise<Hub> = startCore(capacitorPlatform(__CONNORGO_VERSION__, log));
installBridge(hubReady);
hubReady.then(() => log.info(`ConnorGo ${__CONNORGO_VERSION__} app started`), (e) => log.error("ConnorGo didn't start", e));

// OGS sign-in: the page opens OGS in the system browser; OGS sends the person back to com.connorgo.app://oauth/...
const realOpen = window.open.bind(window);
window.open = ((url?: string | URL, target?: string, features?: string) => {
  const u = String(url ?? "");
  if (/^https:\/\//.test(u)) { void Browser.open({ url: u }); return null; }
  return realOpen(url, target, features);
}) as typeof window.open;
App.addListener("appUrlOpen", async ({ url }) => {
  const u = new URL(url.replace(/^com\.connorgo\.app:\/+/, "https://app/"));
  if (u.pathname !== "/oauth/ogs/callback") return;
  void Browser.close().catch(() => {});
  const r = await api.ogsOauthCallback(await hubReady, Object.fromEntries(u.searchParams));
  if (r.location) location.hash = r.location.replace(/^\/#/, "");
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
  if (kept === !isActive) return;
  kept = !isActive;
  void ConnorNet.keepAlive({ on: kept, text: "Keeping your Go games connected" }).catch(() => {});
});

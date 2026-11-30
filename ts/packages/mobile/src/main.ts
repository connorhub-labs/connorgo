/** The app's start: the core with the phone's platform, the page wired to it, and app lifecycle (OGS sign-in links,
 *  keeping games connected in the background on Android). */
import { startCore, api, type Hub } from "@connorgo/core";
import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { capacitorPlatform, memoryLogger } from "./platform-capacitor";
import { installBridge } from "./bridge";
import { ConnorNet } from "./connornet";

declare const __CONNORGO_VERSION__: string;
(window as any).CONNORGO_APP = true;          // the page hides desktop-only things (phone access, Update now)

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

// connections stay up for a while when the app goes to the background (Android shows a notification meanwhile)
let kept = false;
App.addListener("appStateChange", ({ isActive }) => {
  if (kept === !isActive) return;
  kept = !isActive;
  void ConnorNet.keepAlive({ on: kept, text: "Keeping your Go games connected" }).catch(() => {});
});

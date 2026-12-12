/** The app's own native plugin (android/.../ConnorNetPlugin.kt, ios/App/App/ConnorNetPlugin.swift): HTTP without the
 *  WebView's cookies or CORS, WebSockets with the headers Go servers want (Origin, cookies) and binary frames, and raw
 *  TCP for IGS. Bytes cross the bridge as base64. */
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export interface LanEvent { type: "accept" | "udp"; id: string; listener?: string; from?: string; text?: string }
export interface NetEvent { id: string; type: "text" | "binary" | "data" | "close"; text?: string; b64?: string; reason?: string }

export interface ConnorNetPlugin {
  httpRequest(o: { method: string; url: string; headers: Record<string, string>; body?: string; timeoutMs: number }):
    Promise<{ status: number; url: string; headers: Record<string, string>; setCookies: string[]; text: string }>;
  wsConnect(o: { url: string; headers: Record<string, string> }): Promise<{ id: string }>;
  wsSend(o: { id: string; text?: string; b64?: string }): Promise<void>;
  wsClose(o: { id: string }): Promise<void>;
  tcpConnect(o: { host: string; port: number; tls: boolean; timeoutMs: number }): Promise<{ id: string }>;
  tcpWrite(o: { id: string; b64: string }): Promise<void>;
  tcpClose(o: { id: string }): Promise<void>;
  /** Keep the connections up for a while after the app goes to the background (Android foreground service). */
  keepAlive(o: { on: boolean; text?: string }): Promise<void>;
  /** Android: a text file (a game record) to the share sheet. */
  shareFile(o: { name: string; text: string; mime?: string; b64?: string }): Promise<void>;
  /** Android: a short text (a profile code) to the share sheet: messages, email, chat apps. */
  shareText(o: { text: string; subject?: string }): Promise<void>;
  /** Android: save a text file where the person picks (file picker). Rejects with code CANCELLED if they back out. */
  saveFile(o: { name: string; text: string; b64?: string; mime?: string }): Promise<{ uri: string }>;
  /** Android: one line of Gobana's log to logcat (tag "Gobana"). */
  log(o: { level: string; text: string }): Promise<void>;
  /** Android: say a short phrase with the phone's text-to-speech. */
  speak(o: { text: string }): Promise<void>;
  /** Wi-Fi lobbies: the device's home-network address, a TCP listener (accepted connections arrive as "lan" accept
   *  events and read like tcpConnect's once lanRead is called) and broadcast UDP. */
  lanAddress(): Promise<{ ip: string | null }>;
  lanListen(o: { port: number }): Promise<{ id: string; port: number }>;
  lanRead(o: { id: string }): Promise<void>;
  lanUnlisten(o: { id: string }): Promise<void>;
  udpOpen(o: { port: number }): Promise<{ id: string }>;
  udpSend(o: { id: string; text: string; host: string; port: number }): Promise<void>;
  udpClose(o: { id: string }): Promise<void>;
  /** Android: a "your move" notification; open ("server/gameid") is the game a tap opens (takeOpen). Rejects with code
   *  NO_PERMISSION (and asks) if notifications are off. */
  notify(o: { id: number; title: string; text: string; open?: string }): Promise<void>;
  /** Android: may Gobana post notifications? ask: show Android's question if not (Android 13+). */
  notifyPermission(o: { ask?: boolean }): Promise<{ granted: boolean }>;
  /** Android: the game ("server/gameid") of a tapped "your move" notification, once; an "openGame" event says one was
   *  tapped while the app was running. */
  takeOpen(): Promise<{ open?: string }>;
  /** Android: take back the "your move" notification with this id. */
  cancelNotify(o: { id: number }): Promise<void>;
  /** Android: what another app shared to Gobana (once): {text, file?}, {error}, or {} if nothing. A "shared" event
   *  says something new arrived while the app was open. */
  takeShared(): Promise<{ text?: string; file?: boolean; error?: string }>;
  addListener(ev: "shared" | "openGame", fn: () => void): Promise<PluginListenerHandle>;
  addListener(ev: "ws" | "tcp", fn: (e: NetEvent) => void): Promise<PluginListenerHandle>;
  addListener(ev: "lan", fn: (e: LanEvent) => void): Promise<PluginListenerHandle>;
}

export const ConnorNet = registerPlugin<ConnorNetPlugin>("ConnorNet");

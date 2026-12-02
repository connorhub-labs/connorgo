/** The app's own native plugin (android/.../ConnorNetPlugin.kt, ios/App/App/ConnorNetPlugin.swift): HTTP without the
 *  WebView's cookies or CORS, WebSockets with the headers Go servers want (Origin, cookies) and binary frames, and raw
 *  TCP for IGS. Bytes cross the bridge as base64. */
import { registerPlugin, type PluginListenerHandle } from "@capacitor/core";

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
  /** Android: save a text file where the person picks (file picker). Rejects with code CANCELLED if they back out. */
  saveFile(o: { name: string; text: string; b64?: string; mime?: string }): Promise<{ uri: string }>;
  /** Android: say a short phrase with the phone's text-to-speech. */
  speak(o: { text: string }): Promise<void>;
  /** Android: two phones on one Wi-Fi. Host listens and announces itself; the other phone finds it and joins. */
  lanHost(o: { name: string; size: number }): Promise<{ ip: string; port: number }>;
  lanFind(o: { ms: number }): Promise<{ hosts: { ip: string; port: number; name: string; size: number }[] }>;
  lanJoin(o: { host: string; port: number }): Promise<void>;
  lanSend(o: { text: string }): Promise<void>;
  lanClose(): Promise<void>;
  /** Android: a "your move" notification. Rejects with code NO_PERMISSION (and asks) if notifications are off. */
  notify(o: { id: number; title: string; text: string }): Promise<void>;
  addListener(ev: "ws" | "tcp", fn: (e: NetEvent) => void): Promise<PluginListenerHandle>;
  addListener(ev: "lan", fn: (e: { type: "open" | "line" | "close"; text?: string }) => void): Promise<PluginListenerHandle>;
}

export const ConnorNet = registerPlugin<ConnorNetPlugin>("ConnorNet");

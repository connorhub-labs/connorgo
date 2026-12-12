/** The Android side of the app's self-update (android/.../AppUpdatePlugin.java), as core/src/appupdate.ts wants it. */
import { registerPlugin } from "@capacitor/core";
import type { appupdate } from "@gobana/core";

interface AppUpdatePluginApi {
  info(): Promise<{ versionName: string; versionCode: number; canInstall: boolean }>;
  download(o: { url: string; sha256: string; name: string }): Promise<{ path: string; sha256: string }>;
  install(o: { path: string; doneTitle: string; doneText: string }): Promise<void>;
  prompt(): Promise<{ shown: boolean }>;
  notifyReady(o: { title: string; text: string }): Promise<void>;
  allowInstalls(): Promise<void>;
  discard(): Promise<void>;
  addListener(ev: "progress", fn: (e: { pct: number }) => void): Promise<unknown>;
  addListener(ev: "result", fn: (e: { status: "success" | "needs_user" | "failed"; code?: number; message?: string }) => void): Promise<unknown>;
}

const AppUpdate = registerPlugin<AppUpdatePluginApi>("AppUpdate");

export function androidUpdateNative(): appupdate.AppNative {
  let progress: (pct: number) => void = () => {};
  void AppUpdate.addListener("progress", (e) => progress(e.pct));
  return {
    info: () => AppUpdate.info(),
    download: async (o, fn) => { progress = fn; try { return await AppUpdate.download(o); } finally { progress = () => {}; } },
    install: (o) => AppUpdate.install(o),
    onResult: (fn) => { void AppUpdate.addListener("result", fn); },
    prompt: async () => (await AppUpdate.prompt()).shown,
    notifyReady: (title, text) => AppUpdate.notifyReady({ title, text }),
    allowInstalls: () => AppUpdate.allowInstalls(),
    discard: () => AppUpdate.discard(),
  };
}

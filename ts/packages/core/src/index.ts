export * from "./platform";
export * from "./util";
export * from "./cookies";
export * from "./session";
export * from "./store";
export * from "./hub";
export * from "./ogs";
export * from "./sgf";
export * from "./dgs";
export * from "./kgs";
export * from "./igs";
export * from "./playgo";
export * from "./fox";
export * from "./tygem";
export * from "./tygem_ai";
export * from "./tygem_play";
export * from "./experimental";
export * from "./servers";
export * from "./playok";
export * from "./littlegolem";
export * from "./yike";
export * from "./lan";
export * from "./clubs";
export * as ranks from "./ranks";
export * from "./gamelog";
export * as report from "./report";
export * as update from "./update";
export * as appupdate from "./appupdate";
export * as copy from "./copy";
export * as api from "./api";

import { Hub } from "./hub";
import { applyModes } from "./experimental";
import { StorageGameLog } from "./gamelog";
import type { Platform } from "./platform";

/** Make the hub with every ported adapter and start them. Each platform calls this once. */
export async function startCore(platform: Platform): Promise<Hub> {
  const hub = new Hub(platform);
  hub.gamelog = await StorageGameLog.open(platform.storage, platform.log);
  // every server the person hasn't hidden; the experimental ones are hidden until they're turned on
  await applyModes(hub);
  return hub;
}

export async function stopCore(hub: Hub): Promise<void> {
  for (const a of hub.adapters.values()) await a.stop();
  if (hub.lan) await hub.lan.stop();
}

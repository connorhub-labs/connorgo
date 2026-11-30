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
export * from "./gamelog";
export * as report from "./report";
export * as update from "./update";
export * as copy from "./copy";
export * as api from "./api";

import { Hub } from "./hub";
import { OGS } from "./ogs";
import { DGS } from "./dgs";
import { KGS } from "./kgs";
import { IGS } from "./igs";
import { startExperimental } from "./experimental";
import { StorageGameLog } from "./gamelog";
import type { Platform } from "./platform";

/** Make the hub with every ported adapter and start them. Each platform calls this once. */
export async function startCore(platform: Platform): Promise<Hub> {
  const hub = new Hub(platform);
  hub.gamelog = await StorageGameLog.open(platform.storage, platform.log);
  hub.adapters.set("ogs", new OGS(hub));
  hub.adapters.set("kgs", new KGS(hub));
  hub.adapters.set("igs", new IGS(hub));
  hub.adapters.set("dgs", new DGS(hub));
  for (const a of hub.adapters.values()) await a.start();
  // the experimental servers run only if the person turned them on
  const on: string[] = (await hub.store.settings()).experimental ?? [];
  for (const k of ["playgo", "fox", "tygem"]) if (on.includes(k)) await startExperimental(hub, k);
  return hub;
}

export async function stopCore(hub: Hub): Promise<void> {
  for (const a of hub.adapters.values()) await a.stop();
}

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
export * as api from "./api";

import { Hub } from "./hub";
import { OGS } from "./ogs";
import { DGS } from "./dgs";
import { KGS } from "./kgs";
import type { Platform } from "./platform";

/** Make the hub with every ported adapter and start them. Each platform calls this once. */
export async function startCore(platform: Platform): Promise<Hub> {
  const hub = new Hub(platform);
  hub.adapters.set("ogs", new OGS(hub));
  hub.adapters.set("kgs", new KGS(hub));
  hub.adapters.set("dgs", new DGS(hub));
  // still in Python only (step 2 of the plan): kgs, igs, dgs, and the experimental playgo, fox, tygem
  for (const a of hub.adapters.values()) await a.start();
  return hub;
}

export async function stopCore(hub: Hub): Promise<void> {
  for (const a of hub.adapters.values()) await a.stop();
}

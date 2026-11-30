/**
 * Which servers run: every server the person hasn't hidden (Me > Servers). The experimental ones are hidden until the
 * person turns them on, as in the Python version.
 */
import type { Adapter, Hub } from "./hub";
import { OGS } from "./ogs";
import { KGS } from "./kgs";
import { IGS } from "./igs";
import { DGS } from "./dgs";
import { PlayGo } from "./playgo";
import { Fox } from "./fox";
import { Tygem } from "./tygem";
import { PlayOK } from "./playok";
import { Yike } from "./yike";
import { CATALOG, SERVER_ORDER, allModes, modeOf } from "./servers";

const MAKERS: Record<string, (hub: Hub) => Adapter> = {
  ogs: (hub) => new OGS(hub),
  kgs: (hub) => new KGS(hub),
  igs: (hub) => new IGS(hub),
  dgs: (hub) => new DGS(hub),
  playgo: (hub) => new PlayGo(hub),
  fox: (hub) => new Fox(hub),
  tygem: (hub) => new Tygem(hub),
  playok: (hub) => new PlayOK(hub),
  yike: (hub) => new Yike(hub),
};

/** Start one adapter if it isn't running. Returns true if it was started now. */
export async function startServer(hub: Hub, key: string): Promise<boolean> {
  const make = MAKERS[key];
  if (!make || hub.adapters.has(key)) return false;
  const a = make(hub);
  hub.adapters.set(key, a);
  await a.start();
  return true;
}

/** Kept for callers that only deal with the experimental servers. */
export const startExperimental = (hub: Hub, key: string): Promise<boolean> =>
  CATALOG[key]?.experimental ? startServer(hub, key) : Promise.resolve(false);

/** Stop one adapter and forget it (its games and lists go away from the page). */
export async function stopServer(hub: Hub, key: string): Promise<boolean> {
  const a = hub.adapters.get(key);
  if (!a) return false;
  hub.adapters.delete(key);
  try { await a.stop(); } catch (e) { hub.platform.log.error(`stopping ${key}`, e); }
  return true;
}

/** Make the running servers match the saved choices: start what isn't hidden, stop what is. */
export async function applyModes(hub: Hub): Promise<{ started: string[]; stopped: string[] }> {
  const st = await hub.store.settings();
  hub.modes = allModes(st);
  const started: string[] = [], stopped: string[] = [];
  for (const k of SERVER_ORDER) {
    if (modeOf(st, k) === "hidden") { if (await stopServer(hub, k)) stopped.push(k); }
    else if (await startServer(hub, k).catch((e) => { hub.platform.log.error(`starting ${k}`, e); return false; })) started.push(k);
  }
  return { started, stopped };
}

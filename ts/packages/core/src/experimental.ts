/** The experimental servers: off unless the person turns them on (Settings), as in the Python version. */
import type { Adapter, Hub } from "./hub";
import { PlayGo } from "./playgo";
import { Fox } from "./fox";
import { Tygem } from "./tygem";

const MAKERS: Record<string, (hub: Hub) => Adapter> = {
  playgo: (hub) => new PlayGo(hub),
  fox: (hub) => new Fox(hub),
  tygem: (hub) => new Tygem(hub),
};

/** Start one experimental adapter if it isn't running. Returns true if it was started now. */
export async function startExperimental(hub: Hub, key: string): Promise<boolean> {
  const make = MAKERS[key];
  if (!make || hub.adapters.has(key)) return false;
  const a = make(hub);
  hub.adapters.set(key, a);
  await a.start();
  return true;
}

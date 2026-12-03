/**
 * Every server ConnorGo knows: what kind of Go it has (live, correspondence), what ConnorGo can do there (play, watch),
 * and what the person chose for it in Me > Servers: play (signed in with the saved login), watch (as a guest: the saved
 * login isn't used) or hidden (not connected).
 *
 * Settings (settings.json): `server_modes: {server: "play"|"watch"|"hidden"}`. A server without an entry gets its
 * default: play (or watch where ConnorGo can't play) for the main servers, hidden for the experimental ones, unless the
 * older `experimental` list has it turned on. `experimental` is still written, so older versions read the same choice.
 */
import type { Json } from "./util";

export type Kind = "live" | "correspondence";
export type Mode = "play" | "watch" | "hidden";
export const MODES: readonly Mode[] = ["play", "watch", "hidden"];

export interface ServerInfo {
  label: string;
  kinds: Kind[];
  play: boolean;
  watch: boolean;
  /** Watching works without an account. Watch mode is always as a guest: the saved login is only used to play. */
  guest: boolean;
  /** Reached the way the server's own apps talk to it: hidden until the person turns it on. */
  experimental: boolean;
}

export const CATALOG: Record<string, ServerInfo> = {
  ogs:    { label: "OGS",    kinds: ["live", "correspondence"], play: true, watch: true, guest: true, experimental: false },
  kgs:    { label: "KGS",    kinds: ["live"],                   play: true, watch: true, guest: false, experimental: false },
  igs:    { label: "IGS",    kinds: ["live"],                   play: true, watch: true, guest: true, experimental: false },
  dgs:    { label: "DGS",    kinds: ["correspondence"],         play: true, watch: true, guest: false, experimental: false },
  playgo: { label: "PlayGo", kinds: ["live"],                   play: true, watch: true, guest: true, experimental: true },
  fox:    { label: "Fox",    kinds: ["live"],                   play: true, watch: true, guest: true, experimental: true },
  tygem:  { label: "Tygem",  kinds: ["live"],                   play: true, watch: true, guest: true, experimental: true },
  playok: { label: "PlayOK", kinds: ["live"],                   play: true,  watch: true, guest: true, experimental: true },
  littlegolem: { label: "Little Golem", kinds: ["correspondence"], play: true, watch: true, guest: true, experimental: true },
  yike:   { label: "Yike",   kinds: ["live"],                   play: false, watch: true, guest: true, experimental: true },
};

/** The order servers appear in: the main ones first, then the experimental ones. */
export const SERVER_ORDER: string[] = Object.keys(CATALOG);

/** The closest mode the server can do: asking to play where ConnorGo can only watch gives watch, and so on. */
export function fitMode(key: string, want: Mode): Mode {
  const s = CATALOG[key];
  if (!s || want === "hidden") return "hidden";
  // "watch" = signed out: a guest where the server allows one, else connected to nothing until the person signs in
  const canWatch = (s.watch && s.guest) || s.play;
  if (want === "play") return s.play ? "play" : canWatch ? "watch" : "hidden";
  return canWatch ? "watch" : "hidden";
}

export function modeOf(settings: Record<string, Json>, key: string): Mode {
  const s = CATALOG[key];
  if (!s) return "hidden";
  const saved = (settings.server_modes ?? {})[key];
  if ((MODES as readonly string[]).includes(saved)) return fitMode(key, saved);
  if (s.experimental) return (settings.experimental ?? []).includes(key) ? fitMode(key, "play") : "hidden";
  return fitMode(key, "play");
}

export function allModes(settings: Record<string, Json>): Record<string, Mode> {
  return Object.fromEntries(SERVER_ORDER.map((k) => [k, modeOf(settings, k)]));
}

/** Taking games: the big Active switch, and the servers it applies to (null = every server you're signed in to). */
export function activeOf(settings: Record<string, Json>): boolean { return settings.active !== false; }
export function acceptOf(settings: Record<string, Json>): Set<string> | null {
  return Array.isArray(settings.accept) ? new Set(settings.accept.filter((k: Json) => typeof k === "string" && k in CATALOG && CATALOG[k].play)) : null;
}

/** Save modes, keeping the older `experimental` list in step with them. */
export function setModes(settings: Record<string, Json>, want: Record<string, Json>): void {
  const modes: Record<string, Mode> = { ...(settings.server_modes ?? {}) };
  for (const [k, v] of Object.entries(want)) if (k in CATALOG && (MODES as readonly string[]).includes(v)) modes[k] = fitMode(k, v);
  settings.server_modes = modes;
  settings.experimental = SERVER_ORDER.filter((k) => CATALOG[k].experimental && modeOf(settings, k) !== "hidden");
}

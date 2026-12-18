// Hunt pair/lobby choice logic, shared by the page script (src/page.ts) and
// the hunt harness. Pure functions only: no DOM, no storage, no network.

/** Tabs are paired 0-1, 2-3, ...: a detection pulls the partner in. */
export function pairOf(idx: number): number {
  return Math.floor((Number(idx) || 0) / 2);
}

/** 0 = leader (even index), 1 = follower (odd index). */
export function sideOf(idx: number): number {
  return (Number(idx) || 0) % 2;
}

export interface LeaveState {
  pairMode: boolean;
  hit: string | null;
  phase: string | undefined;
  tick: number | undefined;
  liveNames: number;
  leftAt: number;
  now: number;
}

/**
 * A pair that is in a game with no target leaves before the spawn phase ends:
 * the roster has been read (liveNames > 0), the spawn gate is near, and the
 * tab has been in the game long enough to have seen the names.
 */
export function shouldLeaveGame(s: LeaveState): boolean {
  if (!s.pairMode || s.hit || !s.phase || (s.tick ?? 0) <= 100 || s.liveNames <= 0) return false;
  return s.now - s.leftAt > 15_000;
}

export interface Lobby {
  gameID?: string;
  numClients?: number;
  startsAt?: number;
  gameConfig?: {
    maxPlayers?: number;
    gameType?: string;
    gameMode?: string;
    gameMap?: string;
    trusted?: boolean;
  };
}

/** The hunt lobby class: a designated big lobby with 8 free seats. */
export function isBigLobby(l: Lobby | null | undefined): boolean {
  const max = l?.gameConfig?.maxPlayers ?? 0;
  const n = l?.numClients ?? 0;
  return max >= 30 && max - n >= 8;
}

/** The first unclaimed big lobby with room, fullest first (a fuller lobby starts sooner). */
export function pickLobby<L extends Lobby>(all: L[], taken: Set<string>): L | null {
  if (!Array.isArray(all)) return null;
  const open = all.filter((l) => {
    const max = l?.gameConfig?.maxPlayers ?? 0;
    return !!l?.gameID && !taken.has(String(l.gameID)) && max >= 20 && (l.numClients ?? 0) < max;
  });
  if (open.length === 0) return null;
  const big = open.filter(isBigLobby);
  if (big.length === 0) return null;
  const room = (l: Lobby) => (l?.gameConfig?.maxPlayers ?? 0) - (l?.numClients ?? 0);
  const spacious = big.filter((l) => room(l) >= 15);
  return [...(spacious.length > 0 ? spacious : big)].sort((a, b) => (b.numClients ?? 0) - (a.numClients ?? 0))[0] ?? null;
}

/** A join that is still in flight blocks another join for a while. */
export function joinBlocked(inFlight: { at: number } | null | undefined, now: number, ms = 25_000): boolean {
  return !!inFlight && now - inFlight.at < ms;
}

/** The follower follows the pair's held lobby unless it is already in it. */
export function shouldFollow(held: { gameID: string } | null | undefined, mine: string | null): boolean {
  return held ? !mine || mine !== held.gameID : false;
}

/** The first watch target present in the roster (case-insensitive). */
export function pickTarget(names: string[], targets: string[]): string | null {
  const set = new Set(names.map((n) => String(n ?? "").toLowerCase()));
  for (const t of targets) {
    const k = String(t ?? "").toLowerCase();
    if (k && set.has(k)) return t;
  }
  return null;
}

export interface Badge {
  level: number;
  prestige: number;
  legend: boolean;
}

/** The levelBadge bitfield the lobby roster carries: level 0-127, prestige 0-15, legend bit 11. */
export function unpackBadge(badge: number): Badge {
  return { level: badge & 127, prestige: (badge >> 7) & 15, legend: (badge & 2048) !== 0 };
}

/** Match a watch entry by its badge when the name is not in the roster (renames). */
export function pickByBadge(
  map: Map<string, number>,
  watch: { level?: number; prestige?: number; legend?: boolean }[],
): string | null {
  if (map.size === 0) return null;
  for (const w of watch) {
    if (w?.prestige) {
      let best: string | null = null;
      let bestDiff = Infinity;
      for (const [name, badge] of map) {
        const b = unpackBadge(badge);
        if (b.prestige !== w.prestige || b.legend !== !!w.legend) continue;
        const d = Math.abs(b.level - (w.level ?? b.level));
        if (d < bestDiff) {
          bestDiff = d;
          best = name;
        }
      }
      if (best) return best;
      continue;
    }
    if (typeof w.level === "number") {
      const hits = [...map].filter(([, badge]) => {
        const b = unpackBadge(badge);
        return b.prestige === 0 && b.level === w.level;
      });
      if (hits.length === 1) return hits[0][0];
    }
  }
  return null;
}

/** A prey lobby: a designated map, public FFA, 30+ cap with 8 free seats. */
export function isPreyLobby(lobby: Lobby | null | undefined, allowed: Set<string>): boolean {
  if (!lobby?.gameID) return false;
  const c = lobby.gameConfig;
  const max = c?.maxPlayers ?? 0;
  const n = lobby.numClients ?? 0;
  if (max < 30 || max - n < 8) return false;
  if (c?.gameType && c.gameType !== "Public") return false;
  if (c?.gameMode && c.gameMode !== "Free For All") return false;
  const map = c?.gameMap;
  return !(typeof map !== "string" || !allowed.has(map.toLowerCase()));
}

/** Seconds until the lobby starts (0 when it has no countdown or already passed). */
export function preyLobbyRunway(lobby: Lobby | null | undefined, now: number): number {
  const at = typeof lobby?.startsAt === "number" ? lobby.startsAt : 0;
  return at > now ? at - now : 0;
}

/**
 * The prey's lobby: a designated big FFA with a readable countdown (>= 60 s of
 * runway, latest first), else the emptiest. Never a lobby that starts before
 * the pair can arm and join.
 */
export function pickPreyLobby<L extends Lobby>(
  all: L[],
  allowed: Set<string>,
  taken: Set<string>,
  now: number = Date.now(),
): L | null {
  if (!Array.isArray(all)) return null;
  const open = all.filter((l) => isPreyLobby(l, allowed) && !taken.has(String(l.gameID)));
  if (open.length === 0) return null;
  const ready = open.filter((l) => preyLobbyRunway(l, now) >= 60_000);
  return ready.length > 0
    ? ([...ready].sort((a, b) => (b.startsAt ?? 0) - (a.startsAt ?? 0))[0] ?? null)
    : ([...open].sort((a, b) => (a.numClients ?? 0) - (b.numClients ?? 0))[0] ?? null);
}

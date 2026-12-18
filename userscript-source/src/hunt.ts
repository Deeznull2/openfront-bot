// Hunt-mode side of the page script: the designated-map allowlist, the
// watchlist (localStorage), the relay client (order/border/lobby/claim), the
// lobby roster reader and the name/badge matcher.
import { pickByBadge, pickTarget } from "./huntLogic";

/** Maps a hunt lobby may be on (lowercase). The prey picks from the same set. */
export const ALLOWED_MAPS: Set<string> = new Set(
  [
    "Europe",
    "Germany",
    "United States",
    "France",
    "Africa",
    "Middle East",
    "Russia",
    "China",
    "Baikal",
    "Indian Subcontinent",
    "Hong Kong",
    "World Inverted",
    "Pluto",
    "Dyslexdria",
    "Scandinavia",
    "Mare Nostrum",
    "Bering Sea",
    "Los Angeles",
    "Mena",
    "Balkans",
    "Black Sea",
    "Between Two Seas",
    "Madagascar",
    "Arctic",
    "Great Lakes",
    "Montreal",
    "Gateway to the Atlantic",
    "Levant",
    "Juan De Fuca Strait",
    "Qing China",
    "Lisbon",
    "Halkidiki",
    "Two Lakes",
    "Manicouagan",
    "Cape Of Good Hope",
    "Balkhash",
    "Finger Lakes",
    "Vancouver Island",
    "San Francisco",
    "New York City",
    "Yangtze River",
    "Didier France",
    "Turkiye",
    "Canada",
    "Gulf Of Guinea",
  ].map((m) => m.toLowerCase()),
);

const DEFAULT_MIN_PLAYERS = 30;
const WATCH_KEY = "ofbot.hunt.watch";
const ORDER_URL = "http://127.0.0.1:8734/order";
const BORDER_URL = "http://127.0.0.1:8734/border";
const LOBBY_URL = "http://127.0.0.1:8734/lobby";
const LOBBIES_URL = "http://127.0.0.1:8734/lobbies";
const CLAIM_URL = "http://127.0.0.1:8734/claim";
const RATE_LIMIT_KEY = "ofbot.ratelimit.until";

export interface WatchEntry {
  publicId: string;
  name: string;
  level?: number;
  prestige?: number;
  legend?: boolean;
  pinned?: boolean;
}

export interface Order {
  gameID: string;
  targetName: string;
  targetClientID?: string;
  slots: number[];
  at: number;
  base?: string;
  pair?: number;
}

export interface BorderResult {
  strikeAt: number;
  both: boolean;
  seated: boolean;
}

export interface ClaimResult {
  index: number;
  role: string;
  slot: number;
}

async function fetchT(url: string, init: RequestInit = {}, ms = 4000): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...init, signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

/** Claim a lobby for a pair (the relay refuses one another pair holds: "taken"). */
export async function claimLobby(pair: number, gameID: string, base: string): Promise<"ok" | "taken" | "down"> {
  try {
    const r = await fetchT(LOBBY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pair, gameID, base }),
      signal: AbortSignal.timeout(4000),
    });
    return r.status === 409 ? "taken" : r.ok ? "ok" : "down";
  } catch {
    return "down";
  }
}

/** The lobby the pair holds, if any. */
export async function pairLobby(pair: number): Promise<{ gameID: string; base: string; direct: boolean } | null> {
  try {
    const r = await fetchT(`${LOBBY_URL}?pair=${pair}`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return null;
    const j = await r.json();
    return j?.gameID ? { gameID: String(j.gameID), base: String(j.base ?? ""), direct: !!j.direct } : null;
  } catch {
    return null;
  }
}

export async function releaseLobby(pair: number): Promise<void> {
  try {
    await fetchT(`${LOBBY_URL}?pair=${pair}`, { method: "DELETE", signal: AbortSignal.timeout(3000) });
  } catch {
    /* relay down: the claim lapses */
  }
}

/** Game ids other pairs hold (so a pair never picks a lobby another pair claimed). */
export async function takenLobbies(): Promise<Set<string>> {
  try {
    const r = await fetchT(LOBBIES_URL, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) return new Set();
    const j = await r.json();
    return new Set(Object.values(j?.taken ?? {}).map(String));
  } catch {
    return new Set();
  }
}

export function rateLimitUntil(): number {
  return Number(localStorage.getItem(RATE_LIMIT_KEY) ?? 0);
}

export function markRateLimit(ms = 90_000): number {
  const t = Date.now() + ms;
  try {
    localStorage.setItem(RATE_LIMIT_KEY, String(t));
  } catch {
    /* private */
  }
  return t;
}

export function looksRateLimited(text: string): boolean {
  return /rate.?limit|error 1015|too many requests|access denied|attention required/i.test(text);
}

export function looksPageError(text: string): boolean {
  return /error 10[0-9]{2}|error 5[0-9]{2}|unable to resolve|bad gateway|origin is unreachable|web server is down|connection timed out/i.test(
    text,
  );
}

function apiBase(): string {
  return `https://api.${location.hostname.replace(/^www\./, "")}`;
}

// Lobby clientIDs by lowercase username, and the live in-game names/ids the
// shadow reports (huntnames). The live list wins over the lobby list.
const lobbyIds = new Map<string, string>();
export function lobbyIdFor(name: string): string {
  return lobbyIds.get(name.toLowerCase()) ?? "";
}
function rememberLobbyIds(players: any[]): void {
  for (const p of players) {
    const name = String(p?.username ?? p?.name ?? "").trim().toLowerCase();
    const id = String(p?.clientID ?? p?.clientId ?? "").trim();
    if (name && id) lobbyIds.set(name, id);
  }
}

let liveNames: string[] = [];
let liveIds = new Map<string, string>();
/** The shadow's live in-game roster (names, and the matching clientIDs when given). */
export function setLiveNames(names: string[], ids?: string[]): void {
  liveNames = names;
  liveIds = new Map();
  if (ids && ids.length === names.length) for (let i = 0; i < names.length; i++) liveIds.set(names[i].toLowerCase(), ids[i]);
}

const badges = new Map<string, number>();
/** levelBadge by lowercase username, from the lobby roster. */
export function rosterBadgeMap(): Map<string, number> {
  return badges;
}

function liveIdFor(name: string): string {
  return liveIds.get(name.toLowerCase()) ?? lobbyIds.get(name.toLowerCase()) ?? "";
}

export function liveNameCount(): number {
  return liveNames.length;
}

export function loadWatch(): WatchEntry[] {
  try {
    const w = JSON.parse(localStorage.getItem(WATCH_KEY) ?? "[]");
    return Array.isArray(w) ? w.filter((e: any) => e?.publicId && e?.name) : [];
  } catch {
    return [];
  }
}

function saveWatch(w: WatchEntry[]): void {
  try {
    localStorage.setItem(WATCH_KEY, JSON.stringify(w));
  } catch {
    /* private */
  }
}

/** Current username of a publicId: the profile first, then the latest FFA session. */
async function resolveName(publicId: string): Promise<string | null> {
  try {
    const r = await fetch(`${apiBase()}/public/player/${encodeURIComponent(publicId)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (r.ok) {
      const name = (await r.json())?.username;
      if (typeof name === "string" && name) return name;
    }
  } catch {
    /* fall through */
  }
  try {
    const r = await fetch(`${apiBase()}/public/player/${encodeURIComponent(publicId)}/sessions?filter=ffa&type=public`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const rows = Array.isArray(j?.results) ? j.results : [];
    const row = rows.find((s: any) => s?.gameRankedType === "ffa") ?? rows[0];
    return typeof row?.username === "string" && row.username ? row.username : null;
  } catch {
    return null;
  }
}

async function resolveBadge(publicId: string): Promise<{ level: number; prestige: number; legend: boolean } | null> {
  try {
    const r = await fetch(`${apiBase()}/public/player/${encodeURIComponent(publicId)}/progress`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (typeof j?.level !== "number" || typeof j?.prestige !== "number") return null;
    return { level: j.level, prestige: j.prestige, legend: !!j.legend };
  } catch {
    return null;
  }
}

async function resolveId(name: string): Promise<string | null> {
  try {
    const r = await fetch(`${apiBase()}/public/player/${encodeURIComponent(name)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return typeof j?.publicId === "string" ? j.publicId : null;
  } catch {
    return null;
  }
}

/** Add a target by username or publicId to the watchlist. */
export async function addWatch(name: string): Promise<boolean> {
  const t = name.trim();
  if (!t) return false;
  const publicId = /^[A-Za-z0-9]{8}$/.test(t) ? t : await resolveId(t);
  if (!publicId) return false;
  const display = (await resolveName(publicId)) ?? t;
  const badge = await resolveBadge(publicId);
  const next = loadWatch().filter((e) => e.publicId !== publicId);
  next.push({ publicId, name: display, ...(badge ?? {}) });
  saveWatch(next);
  return true;
}

const REFRESH_KEY = "ofbot.hunt.refreshed";
/** Refresh the watchlist names/badges at most once a minute. */
export async function refreshIfStale(): Promise<void> {
  const at = Number(localStorage.getItem(REFRESH_KEY) ?? 0);
  if (Date.now() - at < 60_000) return;
  try {
    localStorage.setItem(REFRESH_KEY, String(Date.now()));
  } catch {
    /* private */
  }
  await refreshNames();
}

async function refreshNames(): Promise<WatchEntry[]> {
  const cur = loadWatch();
  const next: WatchEntry[] = [];
  for (const e of cur) {
    if (e.pinned && e.name) {
      next.push(e);
      continue;
    }
    const name = await resolveName(e.publicId);
    const badge = await resolveBadge(e.publicId);
    next.push({
      publicId: e.publicId,
      name: name ?? e.name,
      ...(badge ?? { level: e.level, prestige: e.prestige, legend: e.legend }),
    });
  }
  saveWatch(next);
  return next;
}

function minPlayers(): number {
  const n = Number(localStorage.getItem("ofbot.hunt.min"));
  return n > 0 ? n : DEFAULT_MIN_PLAYERS;
}

/** A lobby on a designated map (the hunt lobby class). */
export function onList(lobby: any): boolean {
  const map = lobby?.gameConfig?.gameMap;
  return typeof map === "string" && ALLOWED_MAPS.has(map.toLowerCase());
}

/** A lobby a hunt tab may sit in: public FFA, designated map, populated, not full. */
export function worth(lobby: any): boolean {
  if (!lobby?.gameID || (lobby.numClients ?? 0) < minPlayers()) return false;
  const c = lobby.gameConfig;
  if ((c && c.gameType !== "Public") || (c && c.gameMode !== "Free For All")) return false;
  const max = Number(lobby.gameConfig?.maxPlayers);
  if (max > 0 && (lobby.numClients ?? 0) >= max) return false;
  const sel = document.querySelector("game-mode-selector") as any;
  if (lobby.gameConfig?.trusted && !sel?.viewerTrusted) return false;
  if (localStorage.getItem("ofbot.hunt.anymap") === "1") return true;
  const map = lobby.gameConfig?.gameMap;
  return typeof map !== "string" ? false : ALLOWED_MAPS.has(map.toLowerCase());
}

/**
 * The URL of a game on its shard. On a game page the shard is in the path; on
 * the homepage the selector's lobby list socket knows which worker serves the
 * next game.
 */
export function gameUrl(id: string): string {
  const m = location.pathname.match(/^(\/w\d+)\/game\//);
  if (m) return `https://openfront.io${m[1]}/game/${id}`;
  const sel = document.querySelector("game-mode-selector") as any;
  const a = typeof sel?.lobbies?.lobbySocket?.workerPath === "string" ? sel.lobbies.lobbySocket.workerPath : "";
  const b = typeof sel?.lobbySocket?.workerPath === "string" ? sel.lobbySocket.workerPath : "";
  return `https://openfront.io${a || b}/game/${id}`;
}

/** Read the lobby roster from the DOM (the modal's own players array first). */
function rosterLive(): string[] {
  const clean = (rows: string[]) =>
    rows
      .map((u) => String(u ?? "").trim())
      .filter((u) => u.length >= 2 && u.length <= 24 && /[A-Za-z]/.test(u) && !/^(PLAYERS|NATIONS)$/i.test(u));

  const views = [...document.querySelectorAll("lobby-player-view")];
  for (const v of views) {
    const clients = (v as any)?.clients;
    if (Array.isArray(clients) && clients.length > 0) {
      rememberLobbyIds(clients);
      const seen = new Set(clients.map((m: any) => String(m?.username ?? "").trim().toLowerCase()));
      for (const k of [...badges.keys()]) if (!seen.has(k)) badges.delete(k);
      for (const m of clients) {
        const name = String(m?.username ?? "").trim().toLowerCase();
        if (name && typeof m?.levelBadge === "number") badges.set(name, m.levelBadge);
      }
      const names = clean(clients.map((m: any) => String(m?.username ?? "")));
      if (names.length > 0) return names;
    }
  }

  const modal = document.querySelector("join-lobby-modal") as any;
  const players = modal?.players;
  if (Array.isArray(players) && players.length > 0) {
    rememberLobbyIds(players);
    const seen = new Set(players.map((g: any) => String(g?.username ?? "").trim().toLowerCase()));
    for (const k of [...badges.keys()]) if (!seen.has(k)) badges.delete(k);
    for (const g of players) {
      const name = String(g?.username ?? "").trim().toLowerCase();
      if (name && typeof g?.levelBadge === "number") badges.set(name, g.levelBadge);
    }
    const names = clean(players.map((g: any) => String(g?.username ?? "")));
    if (names.length > 0) return names;
  }

  if (liveNames.length > 0) return clean(liveNames);

  const text = modal?.shadowRoot?.textContent ?? "";
  if (text) {
    const noise =
      /^(waiting|for|game|start|starting|connecting|to|lobby|status|players|verification|error|timeout|please|refresh|and|try|again|close|free|team|host|join|map|in|of|the|openfront|alpha|v\d.*)$/i;
    const words = text
      .split(/\s+/)
      .map((g: string) => g.trim())
      .filter((g: string) => g.length >= 2 && g.length <= 20 && !/^\d+$/.test(g) && !noise.test(g));
    if (words.length > 0) return words;
  }

  const lines = clean(
    views
      .map((v) => (v.shadowRoot ? v.shadowRoot.textContent : (v as any).innerText) ?? "")
      .join("\n")
      .split("\n"),
  );
  if (lines.length > 0) return lines;

  const lb = document.querySelector("leaderboard-player-list");
  const lbText = lb ? (lb.shadowRoot ? lb.shadowRoot.textContent : (lb as any).innerText) : "";
  return clean((lbText ?? "").split("\n"));
}

let rosterCache: string[] = [];
let rosterAt = 0;
/** The lobby roster, cached for 45 s: it empties seconds after a join. */
export function roster(): string[] {
  const cur = rosterLive();
  if (cur.length > 0) {
    rosterCache = cur;
    rosterAt = Date.now();
    return cur;
  }
  return Date.now() - rosterAt < 45_000 ? rosterCache : cur;
}

/** A watch entry matched by name in the roster, else by its badge. */
export function match(names: string[], watch: WatchEntry[]): { name: string; id: string } | null {
  const name = pickTarget(names, watch.map((w) => w.name)) ?? pickByBadge(badges, watch);
  return name ? { name, id: liveIdFor(name) } : null;
}

let downUntil = 0;
export function relayDown(): boolean {
  return Date.now() < downUntil;
}
function relayFailed(): void {
  downUntil = Date.now() + 30_000;
}

export async function postOrder(order: Order): Promise<boolean> {
  try {
    const r = await fetchT(ORDER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(order),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) relayFailed();
    return r.ok;
  } catch {
    relayFailed();
    return false;
  }
}

/** Report a pair's border/seat state; the relay answers the strike instant. */
export async function postBorder(
  gameID: string,
  pair: number,
  slot: number | string,
  on: boolean,
  self = true,
): Promise<BorderResult | null> {
  try {
    const r = await fetchT(BORDER_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameID, pair, slot, on, self }),
      signal: AbortSignal.timeout(4000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    return { strikeAt: Number(j?.strikeAt) || 0, both: !!j?.both, seated: !!j?.seated };
  } catch {
    return null;
  }
}

/** The relay hands out tab indices (and the derived role) for the hunt fleet. */
export async function claimIndex(tabs: number, snipers: number, targets: number): Promise<ClaimResult | null> {
  try {
    const r = await fetchT(CLAIM_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tabs, snipers, targets }),
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) {
      relayFailed();
      return null;
    }
    const j = await r.json();
    const index = Number(j?.index);
    return Number.isFinite(index) ? { index, role: String(j?.role ?? ""), slot: Number(j?.slot) || 0 } : null;
  } catch {
    relayFailed();
    return null;
  }
}

export async function getOrder(pair?: number): Promise<Order | null> {
  try {
    const url = pair === undefined ? ORDER_URL : `${ORDER_URL}?pair=${pair}`;
    const r = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (r.status !== 200) return null;
    const j = await r.json();
    return j?.gameID && Array.isArray(j?.slots) ? j : null;
  } catch {
    relayFailed();
    return null;
  }
}

export async function clearOrder(pair?: number): Promise<void> {
  try {
    const url = pair === undefined ? ORDER_URL : `${ORDER_URL}?pair=${pair}`;
    await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(3000) });
  } catch {
    /* relay down */
  }
}

/** Always the main host: a shard host has no lobby or game server. */
export function goHome(): void {
  location.assign("https://openfront.io/");
}

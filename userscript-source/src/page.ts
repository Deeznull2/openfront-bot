/**
 * Page side of the OpenFront bot userscript.
 *
 * - Wraps `window.Worker` (document-start) so it sees the game's engine
 *   worker: the `init` and `turn` messages the page sends it are copied to a
 *   shadow engine (shadow.ts), and the state hashes it sends back are
 *   compared with the shadow's to prove the two games are identical. The
 *   worker's per-tick updates are forwarded too: on engines without snapshots
 *   a hash mismatch switches the shadow to mirror mode (mirror.ts), where it
 *   follows the real game instead of the bot stopping.
 * - Intents the shadow's bot produces are sent through the game's own UI
 *   event bus (the Transport's handlers), i.e. exactly like clicks.
 * - Plays in any game mode where we have our own player (not replays/spectating).
 */
import { GameUpdateType } from "ofenums";
import { type FeedEntry, feedEntry, feedTransfers, findHashes } from "./feed";
import { FARM_TWEAKS } from "./farm-params";
import { isBigLobby, joinBlocked, pairOf, pickLobby, pickPreyLobby, shouldFollow, shouldLeaveGame, sideOf } from "./huntLogic";
import { ALLOWED_MAPS, addWatch, claimIndex, claimLobby, gameUrl, liveNameCount, pairLobby, postBorder, releaseLobby, setLiveNames, takenLobbies, clearOrder, getOrder, goHome, loadWatch, lobbyIdFor, match, onList, type Order, postOrder, refreshIfStale, relayDown, roster, rosterBadgeMap, worth, looksRateLimited, looksPageError, markRateLimit, rateLimitUntil } from "./hunt";
import { FfaClaims, holdLock, JOIN_WAIT_MS, joinable, LockClaims, SKIP_MS } from "./ffa-claim";

declare function __ofbotShadowMain(): void;
declare const __OFBOT_VERSION__: string;

type Intent = { type: string; [k: string]: any };

const W = window as any;
const RealWorker: typeof Worker = W.Worker;
const HASH = GameUpdateType.Hash as number;

// The test harness drives the prey's lobby choice through this exact function,
// so the prey joins the same designated-map / big-cap class the hunters target
// and the two cannot drift. Prey tabs run with hunt off, but the bundle (and
// this helper) still loads on them.
W.__ofbotPickPreyLobby = (all: unknown, taken: unknown, now: unknown) =>
  pickPreyLobby(
    Array.isArray(all) ? all : [],
    ALLOWED_MAPS,
    new Set((Array.isArray(taken) ? taken : []).map(String)),
    typeof now === "number" ? now : Date.now(),
  );

// ---------------------------------------------------------------- settings

interface Settings {
  autoStart: boolean;
  emojis: boolean;
  team: boolean;
  share: boolean;
  farm: boolean; // also turbo: Max speed, next turn as soon as the last is done
  farmGames: number;
  farmPublic: boolean; // farm: public FFA games once the day's XP solo games are used
  hunt: boolean; // ring-spawn on huntAnchor and focus it
  huntAnchor: string; // target username
  huntSlot: number; // 0-3 ring offset
  huntIds: string; // comma-joined teammate usernames
  huntRole: string; // "monitor" joins lobbies to read rosters; "waiter" only joins on a hit
  huntTabs: number; // total tabs in the hunt; roles are derived from it
  huntSnipers: number; // snipers per watched target
  troll: boolean; // spam our own name as "unprotected" to everyone
  trollKey: string; // quick-chat key the troll sends
  trollEmoji: number; // emoji index the troll broadcasts
  min: boolean; // panel collapsed to its header
  opts: boolean; // options (checkboxes) folded away
  v?: number; // settings format: 3 = no separate turbo option (farm has it)
  x: number;
  y: number;
}
const SETTINGS_KEY = "ofbot.settings.v1";
// x < 0: default spot at the top right, under the game's timer bar.
const settings: Settings = { autoStart: false, emojis: false, team: true, share: true, farm: false, farmGames: 0, farmPublic: true, hunt: false, huntAnchor: "", huntSlot: 0, huntIds: "", huntRole: "monitor", huntTabs: 6, huntSnipers: 4, troll: false, trollKey: "warnings.danger_base", trollEmoji: -1, min: false, opts: false, x: -1, y: 130 };

// Hunt settings survive a reload so a tab can be armed by writing localStorage
// (no panel click) and so a re-navigated tab comes back still hunting.
const HUNT_KEYS = ["hunt", "huntRole", "huntIds", "huntTabs", "huntSnipers", "huntAnchor", "huntSlot"] as const;
for (const k of HUNT_KEYS) {
  try {
    const v = localStorage.getItem(`ofbot.hunt.${k}`);
    if (v === null) continue;
    if (k === "hunt") settings.hunt = v === "1";
    else if (k === "huntRole") settings.huntRole = v;
    else if (k === "huntIds") settings.huntIds = v;
    else if (k === "huntTabs") settings.huntTabs = Math.max(1, Number(v) || 1);
    else if (k === "huntSnipers") settings.huntSnipers = Math.max(0, Number(v) || 0);
    else if (k === "huntAnchor") settings.huntAnchor = v;
    else settings.huntSlot = Number(v) || 0;
  } catch { /* private mode */ }
}
// Troll chat is armed the same way, from storage only: the driver writes it
// before the page loads, so no panel click and no reload are needed.
try {
  if (localStorage.getItem("ofbot.troll.on") === "1") settings.troll = true;
  const tk = localStorage.getItem("ofbot.troll.key");
  if (tk) settings.trollKey = tk;
  const te = Number(localStorage.getItem("ofbot.troll.emoji"));
  if (Number.isFinite(te)) settings.trollEmoji = te; // -1 = no emoji
} catch { /* private mode */ }
// Readable before any game exists: `__of` is only created by the first note(),
// so an outside driver has no way to see the armed state on a home page
// otherwise.
(window as any).__ofbotTroll = settings.troll;
function persistHunt(): void {
  try {
    localStorage.setItem("ofbot.hunt.hunt", settings.hunt ? "1" : "0");
    localStorage.setItem("ofbot.hunt.huntRole", settings.huntRole);
    localStorage.setItem("ofbot.hunt.huntIds", settings.huntIds);
    localStorage.setItem("ofbot.hunt.huntTabs", String(settings.huntTabs));
    localStorage.setItem("ofbot.hunt.huntSnipers", String(settings.huntSnipers));
    localStorage.setItem("ofbot.hunt.huntAnchor", settings.huntAnchor);
    localStorage.setItem("ofbot.hunt.huntSlot", String(settings.huntSlot));
  } catch { /* private mode */ }
}
try {
  const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}");
  // Before 0.6.2 turbo was its own option; farm includes it now.
  delete stored.turbo;
  Object.assign(settings, stored, { v: 3 });
} catch {
  /* private window / blocked storage: defaults */
}
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    /* ignore */
  }
}

// ------------------------------------------------------------- game context

interface ShadowHandle {
  post(msg: any, transfer?: Transferable[]): void;
  stop(): void;
}

interface GameCtx {
  realWorker: Worker;
  realPost: (msg: any, transfer?: any) => void;
  gameType: string;
  farm: boolean; // Easy solo: the farm profile (FARM_TWEAKS) plays it
  allowed: boolean;
  reason: string;
  clientID: string | undefined;
  init: any; // cloned init message (kept for a page-thread fallback restart)
  turns: any[];
  shadow: ShadowHandle | null;
  shadowReady: boolean;
  onPage: boolean;
  myID: string | null;
  realHashes: Map<number, number>;
  shadowHashes: Map<number, number>;
  syncedTick: number;
  realTick: number; // last hash tick of the real game
  shadowTick: number; // last tick the shadow (and so the bot) has played
  shadowSeenAt: number; // wall time the shadow last advanced
  resyncing: boolean;
  snapId: string | null;
  canSnapshot: boolean;
  desyncTimes: number[];
  real: FeedEntry[]; // real updates kept only for a restart before ready
  mirror: boolean;
  lost: boolean;
  sync: any;
  lastHashOk: number;
  queue: { i: Intent; at: number; key: string }[];
  sent: number;
  dropped: number;
  stats: any;
  bus: any;
  handlers: Record<string, (e: any) => void> | null;
}

let ctx: GameCtx | null = null;
let botOn = false; // user's Start/Stop choice (applies to the current/next game)
let lastMsg = "";
let snapCounter = 0;

function note(msg: string) {
  lastMsg = msg;
  // Debug handle: the panel's status line is overwritten by the game state, so
  // the last note has to be readable from outside to diagnose role assignment.
  (window as any).__of = { s: settings, m: () => lastMsg, g: () => huntGame, b: () => huntBusy, t: () => huntAt, n: () => Date.now(), c: () => ctx?.clientID, o: () => botOn, h: () => huntHit, ln: () => liveNameCount(), r: () => roster(), sr: () => !!ctx?.shadowReady, ta: () => tickAt, sh: () => ctx?.shadowTick ?? -1, rt: () => ctx?.realTick ?? -1, hs: () => huntState, st: () => ctx?.stats ?? null, tr: () => settings.troll, tk: () => tickLog.slice(-120), bd: () => [...rosterBadgeMap()], sd: () => ctx?.sent ?? -1, dr: () => ctx?.dropped ?? -1, al: () => ctx?.allowed, hd: () => !!ctx?.handlers, ql: () => ctx?.queue.length ?? -1 };
  console.info("[ofbot]", msg);
  render();
}

// ------------------------------------------------------------- solo turbo (farm)
// Solo games (and replays) run on a local server that checks every 5 ms
// whether the engine finished the last turn and, at Max speed, hands out the
// next one. Browsers stretch that timer to >= 4 ms, and to once a second in a
// background tab. Farm (turbo) runs the same check right after each engine message
// (a MessageChannel task, which background tabs don't throttle), so at Max
// the next turn starts as soon as the last one is done. The check itself
// still decides: at the other speeds nothing changes. Multiplayer servers
// pace turns themselves, so it has no effect there.
let turnPoll: (() => void) | null = null;
let turnPollId: unknown = null;
let turnsPosted = 0;
let kickAt = 0;
const realSetInterval = W.setInterval.bind(W);
const realClearInterval = W.clearInterval.bind(W);

// Background tabs (0.6.3.1): a hidden tab's timers run at most once a second,
// and once a minute after ~5 minutes, so a solo game's turns (the 5 ms check)
// and the bot's sends (pump) all but stop. While the tab is hidden a worker
// clock (worker timers and their messages are not throttled) runs every
// interval made through window.setInterval at its own pace instead; the real
// timers stand down meanwhile. A held Web Lock keeps the tab from being frozen.
// The game's picture (requestAnimationFrame) still pauses until the tab is back.
type Tick = { fn: (...a: any[]) => unknown; ms: number; args: any[]; last: number };
const ticks = new Map<unknown, Tick>();
let clock: Worker | null = null;
let unlock: (() => void) | null = null;
function clockTick() {
  const now = performance.now();
  for (const t of ticks.values()) {
    if (now - t.last < t.ms) continue;
    t.last = now;
    try {
      t.fn(...t.args);
    } catch (e) {
      console.warn("[ofbot] background tick failed", e);
    }
  }
}
function setClock() {
  if (!document.hidden) {
    clock?.terminate();
    clock = null;
    unlock?.();
    unlock = null;
    return;
  }
  if (!clock) {
    try {
      const url = URL.createObjectURL(new Blob(["setInterval(()=>postMessage(0),4)"], { type: "text/javascript" }));
      clock = new RealWorker(url);
      clock.onmessage = clockTick;
    } catch {
      clock = null; // no workers: the throttled real timers carry on
    }
  }
  const locks = (navigator as any).locks;
  if (!unlock && locks?.request) {
    locks.request("ofbot-awake", () => new Promise<void>((res) => (unlock = res))).catch(() => {});
  }
}
document.addEventListener("visibilitychange", setClock);

W.setInterval = (fn: any, ms?: number, ...args: any[]) => {
  if (typeof fn !== "function") return realSetInterval(fn, ms, ...args);
  let run = fn;
  const isTurnPoll = ms === 5 && /replaySpeedMultiplier|turnIntervalMs/.test(String(fn));
  if (isTurnPoll) {
    // The local server's turn check: no new turn while the bot's shadow lags.
    run = function (this: any, ...a: any[]) {
      if (shadowLagging()) return;
      return fn.apply(this, a);
    };
  }
  const t: Tick = { fn: run, ms: Math.max(4, Number(ms) || 0), args, last: performance.now() };
  const id = realSetInterval(
    function (this: any, ...a: any[]) {
      if (clock) return; // hidden: the worker clock runs it
      t.last = performance.now();
      return run.apply(this, a);
    },
    ms,
    ...args,
  );
  ticks.set(id, t);
  if (isTurnPoll) {
    turnPoll = run;
    turnPollId = id;
  }
  return id;
};
W.clearInterval = (id?: any) => {
  if (id !== undefined && id === turnPollId) turnPoll = turnPollId = null;
  ticks.delete(id);
  return realClearInterval(id);
};
const realClearTimeout = W.clearTimeout.bind(W);
W.clearTimeout = (id?: any) => {
  // clearTimeout also stops an interval
  if (ticks.delete(id) && id === turnPollId) turnPoll = turnPollId = null;
  return realClearTimeout(id);
};
const kick = new MessageChannel();
kick.port1.onmessage = () => {
  if (!turnPoll || !settings.farm) return;
  const before = turnsPosted;
  try {
    turnPoll();
  } catch {
    turnPoll = null; // the game changed: leave its own timer alone
    return;
  }
  // The check wants a new millisecond; retry briefly instead of waiting 4 ms.
  if (turnsPosted === before && Date.now() - kickAt < 2) kick.port2.postMessage(0);
};
// Solo pacing (live 2026-10-17: an Easy farm game at Max speed ran 16 game
// minutes ahead of the shadow, so the bot played a stale game, banked 290M
// gold and lost). The local server hands out no new turn while the real game
// is more than SHADOW_MAX_LAG ticks ahead of the shadow; the game waits for
// the bot instead of leaving it behind. Multiplayer servers pace themselves.
const SHADOW_MAX_LAG = 60; // ticks (6 s of game time)
const SHADOW_STALL_MS = 15_000;
function shadowLagging(): boolean {
  const c = ctx;
  if (!c || !botOn || !c.allowed || c.gameType !== "Singleplayer") return false;
  if (!c.shadowReady || c.mirror || c.lost || c.resyncing || c.realTick < 0) return false;
  // A shadow that stopped advancing (crashed worker) must not freeze the game.
  if (Date.now() - c.shadowSeenAt > SHADOW_STALL_MS) return false;
  return c.realTick - c.shadowTick > SHADOW_MAX_LAG;
}

function kickTurn() {
  if (!turnPoll || !settings.farm) return;
  kickAt = Date.now();
  kick.port2.postMessage(0);
}

// ------------------------------------------------------------ worker hook

class HookedWorker extends RealWorker {
  constructor(url: string | URL, opts?: WorkerOptions) {
    super(url, opts);
    try {
      hook(this);
    } catch (e) {
      console.warn("[ofbot] hook failed", e);
    }
  }
}
W.Worker = HookedWorker;

function hook(w: Worker) {
  const realPost = RealWorker.prototype.postMessage.bind(w) as (m: any, t?: any) => void;
  const realTerminate = RealWorker.prototype.terminate.bind(w);
  (w as any).postMessage = (msg: any, transfer?: any) => {
    try {
      if (msg && typeof msg === "object") {
        if (msg.type === "turn") turnsPosted++;
        if (msg.type === "init" && msg.gameStartInfo) {
          // Clone before the real post detaches the transferred map buffers.
          onInit(w, realPost, structuredClone({ ...msg, id: undefined }));
        } else if (ctx?.realWorker === w) {
          if (msg.type === "turn") onTurn(structuredClone(msg.turn));
          else if (msg.type === "run_turns" || msg.type === "connect") {
            // A spectator engine sends run_turns instead of driving turns, so
            // this used to tear the context down right after init. A hunting
            // tab wants to keep it: the shadow still has the roster.
            if (!settings.hunt) disposeCtx("replay / spectator engine — bot off");
          }
        }
      }
    } catch (e) {
      console.warn("[ofbot] mirror failed", e);
    }
    return realPost(msg, transfer);
  };
  (w as any).terminate = () => {
    if (ctx?.realWorker === w) disposeCtx("game closed");
    return realTerminate();
  };
  w.addEventListener("message", (e: MessageEvent) => {
    if (ctx?.realWorker === w) onRealMessage(e.data);
    kickTurn();
  });
}

function disposeCtx(reason: string) {
  if (!ctx) return;
  ctx.shadow?.stop();
  ctx = null;
  note(reason);
}

function onInit(w: Worker, realPost: GameCtx["realPost"], init: any) {
  disposeCtx("new game");
  const gameType = String(init.gameStartInfo?.config?.gameType ?? "?");
  const clientID: string | undefined = init.clientID ?? undefined;
  let allowed = clientID !== undefined;
  let reason = "";
  if (clientID === undefined) {
    // A hunt monitor spectates on purpose: the shadow still has the game and
    // its roster, it just has no player of its own to drive.
    // Any hunting tab may spectate: the role is claimed asynchronously and is
    // not resolved yet when a game initialises.
    if (settings.hunt) allowed = true;
    else reason = "spectating / replay — nothing to play";
  }
  if (!allowed) init = null; // don't keep the map for a game we won't play
  note(`init: ${clientID ? "player" : "spectator"} allowed=${allowed} hunt=${settings.hunt}`);
  ctx = {
    realWorker: w,
    realPost,
    gameType,
    farm: gameType === "Singleplayer" && String(init?.gameStartInfo?.config?.difficulty ?? "") === "Easy",
    allowed,
    reason,
    clientID,
    init,
    turns: [],
    shadow: null,
    shadowReady: false,
    onPage: false,
    myID: null,
    realHashes: new Map(),
    shadowHashes: new Map(),
    syncedTick: -1,
    realTick: -1,
    shadowTick: -1,
    shadowSeenAt: 0,
    resyncing: false,
    snapId: null,
    canSnapshot: false,
    desyncTimes: [],
    real: [],
    mirror: false,
    lost: false,
    sync: null,
    lastHashOk: Date.now(),
    queue: [],
    sent: 0,
    dropped: 0,
    stats: null,
    bus: null,
    handlers: null,
  };
  if (!allowed) {
    note(reason);
    return;
  }
  if (settings.autoStart || (settings.farm && (gameType === "Singleplayer" || (gameType === "Public" && settings.farmPublic))))
    botOn = true;
  startShadow(ctx, false);
  note(`${gameType} game detected — starting shadow engine`);
}

function startShadow(c: GameCtx, onPage: boolean) {
  c.onPage = onPage;
  c.shadowReady = false;
  const onMsg = (m: any) => {
    if (ctx === c) onShadowMessage(c, m);
  };
  if (!onPage) {
    try {
      const src = `(${__ofbotShadowMain.toString()})()`;
      const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      const sw = new RealWorker(url);
      sw.onmessage = (e) => onMsg(e.data);
      sw.onerror = (e: any) => {
        // A bare ErrorEvent says nothing; the message and line do, and a worker
        // crash otherwise restarts in a loop with no clue in the log.
        console.warn("[ofbot] shadow worker error", e?.message ?? e,
          "at", e?.filename ?? "?", e?.lineno ?? 0, e?.error?.stack ?? "");
        if (ctx === c && !c.shadowReady) {
          sw.terminate();
          startShadow(c, true);
        }
      };
      c.shadow = {
        post: (m, t) => sw.postMessage(m, t ?? []),
        stop: () => {
          sw.terminate();
          URL.revokeObjectURL(url);
        },
      };
    } catch (e) {
      console.warn("[ofbot] shadow worker blocked, running on page", e);
      return startShadow(c, true);
    }
  } else {
    if (!W.__ofbotCreateShadow) __ofbotShadowMain();
    const handle = W.__ofbotCreateShadow(onMsg, true);
    let stopped = false;
    c.shadow = {
      post: (m) => setTimeout(() => !stopped && handle(m), 0),
      stop: () => {
        stopped = true;
      },
    };
  }
  c.shadow.post({
    t: "init",
    gameStartInfo: c.init.gameStartInfo,
    clientID: c.clientID,
    mapSource: mapSourceFor(c.init),
    snapshot: c.init.snapshot,
  });
  for (const turn of c.turns) c.shadow.post({ t: "turn", turn });
  if (c.real.length) c.shadow.post({ t: "real", list: c.real });
}

/**
 * Older engines put the map files in the init message. Newer ones (the live site,
 * v0.34) send only `cdnBase` and the worker fetches the map itself; the shadow
 * does the same, with the page's asset manifest for the hashed file names.
 */
function mapSourceFor(init: any): any {
  if (init.map) return { files: structuredClone(init.map) };
  const boot = W.BOOTSTRAP_CONFIG ?? {};
  const cdn: string = init.cdnBase || boot.cdnBase || "";
  const base = new URL(cdn || "/", location.href).href;
  const manifest: Record<string, string> = {};
  for (const [k, v] of Object.entries(boot.assetManifest ?? {})) {
    if (k.startsWith("maps/") && typeof v === "string") manifest[k] = v;
  }
  return { assets: { base, manifest } };
}

function onTurn(turn: any) {
  const c = ctx;
  if (!c || !c.allowed || !c.shadow) return;
  if (!c.shadowReady) c.turns.push(turn); // kept only for a restart before ready
  c.shadow.post({ t: "turn", turn });
}

function onRealMessage(data: any) {
  const c = ctx;
  if (!c || !c.allowed || !data) return;
  // game_update_batch in v0.34; any message carrying engine updates in shape.
  const gus: any[] | null = Array.isArray(data.gameUpdates)
    ? data.gameUpdates
    : data.gameUpdate?.updates
      ? [data.gameUpdate]
      : null;
  if (gus) {
    const list: FeedEntry[] = [];
    for (const gu of gus) {
      for (const h of findHashes(gu, HASH)) {
        c.realTick = Math.max(c.realTick, h.tick);
        c.realHashes.set(h.tick, h.hash);
        compare(c, h.tick);
      }
      const e = feedEntry(gu);
      if (e) list.push(e);
    }
    if (list.length && c.shadow) {
      if (c.shadowReady) c.shadow.post({ t: "real", list }, feedTransfers(list));
      else {
        c.real.push(...list);
        c.shadow.post({ t: "real", list });
      }
    }
  } else if (data.type === "snapshot_result" && data.id && data.id === c.snapId) {
    c.snapId = null;
    if (!data.snapshot) {
      note("resync failed (no snapshot) — bot paused");
      setBot(false);
      return;
    }
    c.shadowHashes.clear();
    c.shadow?.post({ t: "resync", snapshot: data.snapshot }, [data.snapshot.buffer]);
  }
}

function compare(c: GameCtx, tick: number) {
  const a = c.realHashes.get(tick);
  const b = c.shadowHashes.get(tick);
  if (a === undefined || b === undefined || c.resyncing || c.mirror) return;
  c.realHashes.delete(tick);
  c.shadowHashes.delete(tick);
  if (a === b) {
    c.syncedTick = Math.max(c.syncedTick, tick);
    c.lastHashOk = Date.now();
    for (const m of [c.realHashes, c.shadowHashes]) {
      for (const t of m.keys()) if (t < tick - 600) m.delete(t);
    }
    return;
  }
  desync(c, tick);
}

function desync(c: GameCtx, tick: number) {
  const now = Date.now();
  c.desyncTimes = c.desyncTimes.filter((t) => now - t < 180_000);
  c.desyncTimes.push(now);
  c.queue.length = 0;
  if (!c.canSnapshot) {
    // No snapshot to resync from: keep playing, with the shadow following the
    // real game's own updates. Hashes can't confirm sync any more.
    c.mirror = true;
    c.shadow?.post({ t: "mirror", on: true });
    note(`shadow diverged from the game at tick ${tick} (newer game version?) — mirror mode: following the game's updates`);
    return;
  }
  if (c.desyncTimes.length > 4) {
    note(
      `shadow keeps diverging (tick ${tick}) — the script's engine doesn't match this site's version. ` +
        "Rebuild the userscript from the site's game code. Bot stopped.",
    );
    setBot(false);
    c.resyncing = true; // stop comparing
    return;
  }
  c.resyncing = true;
  c.snapId = `ofbot-snap-${++snapCounter}`;
  note(`desync at tick ${tick} — resyncing from the game's snapshot`);
  c.realPost({ type: "snapshot", id: c.snapId });
}

function onShadowMessage(c: GameCtx, m: any) {
  switch (m.t) {
    case "ready":
      c.shadowReady = true;
      c.myID = m.myID;
      c.canSnapshot = !!m.canSnapshot;
      // The shadow holds its own map copy and turn buffer now; free ours.
      c.turns.length = 0;
      c.real.length = 0;
      c.init.map = null;
      if (m.resync) {
        c.resyncing = false;
        note(`resynced at tick ${m.tick}`);
      } else {
        note(`shadow engine ready${c.onPage ? " (page thread)" : ""}`);
      }
      pushEnable();
      break;
    case "spawned":
      note(`Hunt: ring placed (tile ${m.tile})`);
      break;
    case "gid":
      huntGame = String(m.id ?? "") || null;
      break;
    case "target":
      note(`Hunt: target at ${m.at}`);
      break;
    case "spawn":
      note(`Hunt: spawned at ${m.target ?? m.at} (anchor ${m.anchor ?? "none — fallback"})`);
      break;
    case "hstate":
      huntState = m;
      break;
    case "huntnames":
      setLiveNames(Array.isArray(m.names) ? m.names : [], Array.isArray(m.ids) ? m.ids : []);
      break;
    case "huntdead":
      if (settings.hunt) {
        note("Hunt: target is dead — leaving");
        void clearOrder(myPair());
        goHome();
      }
      break;
    case "hash":
      if (m.tick > c.shadowTick) { c.shadowTick = m.tick; c.shadowSeenAt = Date.now(); }
      c.shadowHashes.set(m.tick, m.hash);
      compare(c, m.tick);
      break;
    case "intents":
      if (!botOn || c.resyncing || c.lost) return;
      for (const i of m.intents as Intent[]) {
        enqueue(c, i);
        tickRec(m.tick, "issued", i.type);
      }
      // Solo: send now, not at the next 100 ms pump (Max speed runs many ticks per pump).
      if (c.gameType === "Singleplayer") pump();
      break;
    case "state":
      if (Number.isFinite(m.tick) && m.tick > c.shadowTick) { c.shadowTick = m.tick; c.shadowSeenAt = Date.now(); }
      c.stats = m;
      render();
      break;
    case "sync":
      c.sync = m;
      break;
    case "diverged":
      // Ownership differs while no hash has matched for a while (hashes
      // missing or unreadable in this version): same as a hash mismatch.
      if (!c.mirror && Date.now() - c.lastHashOk > 30_000) desync(c, m.tick);
      break;
    case "lost":
      c.lost = true;
      c.queue.length = 0;
      note(`game version changed too much — rebuild needed (${m.msg}). Bot stopped.`);
      setBot(false);
      break;
    case "log":
      note(m.msg);
      break;
    case "error":
      console.warn("[ofbot]", m.msg);
      lastMsg = m.msg.split("\n")[0];
      render();
      break;
  }
}

// ---------------------------------------------------------- intent sending

/** Transport handler name and the UI event object it expects. */
const pid = (id: string) => ({ id: () => id });
const ROUTES: Record<string, [string, (i: Intent) => any]> = {
  attack: ["onSendAttackIntent", (i) => ({ targetID: i.targetID, troops: i.troops })],
  boat: ["onSendBoatAttackIntent", (i) => ({ troops: i.troops, dst: i.dst })],
  cancel_attack: ["onCancelAttackIntentEvent", (i) => ({ attackID: i.attackID })],
  cancel_boat: ["onCancelBoatIntentEvent", (i) => ({ unitID: i.unitID })],
  build_unit: [
    "onBuildUnitIntent",
    (i) => ({ unit: i.unit, tile: i.tile, rocketDirectionUp: i.rocketDirectionUp, amount: i.amount }),
  ],
  upgrade_structure: [
    "onSendUpgradeStructureIntent",
    (i) => ({ unitType: i.unit, unitId: i.unitId, amount: i.amount }),
  ],
  move_warship: ["onMoveWarshipEvent", (i) => ({ unitIds: i.unitIds, tile: i.tile })],
  targetPlayer: ["onSendTargetPlayerIntent", (i) => ({ targetID: i.target })],
  spawn: ["onSendSpawnIntentEvent", (i) => ({ tile: i.tile })],
  allianceRequest: ["onSendAllianceRequest", (i) => ({ recipient: pid(i.recipient) })],
  allianceExtension: ["onSendAllianceExtensionIntent", (i) => ({ recipient: pid(i.recipient) })],
  allianceReject: ["onAllianceRejectUIEvent", (i) => ({ requestor: pid(i.requestor) })],
  breakAlliance: ["onBreakAllianceRequestUIEvent", (i) => ({ recipient: pid(i.recipient) })],
  embargo: ["onSendEmbargoIntent", (i) => ({ target: pid(i.targetID), action: i.action })],
  emoji: [
    "onSendEmojiIntent",
    (i) => ({ recipient: i.recipient === "AllPlayers" ? "AllPlayers" : pid(i.recipient), emoji: i.emoji }),
  ],
  quick_chat: [
    "onSendQuickChatIntent",
    (i) => ({ recipient: pid(i.recipient), quickChatKey: i.quickChatKey, target: i.target }),
  ],
  donate_troops: ["onSendDonateTroopIntent", (i) => ({ recipient: pid(i.recipient), troops: i.troops })],
  donate_gold: ["onSendDonateGoldIntent", (i) => ({ recipient: pid(i.recipient), gold: i.gold })],
};

/** Finds the game's EventBus via any HUD element holding it. */
function findBus(): any {
  const seen = new Set<any>();
  const stack: (Document | ShadowRoot)[] = [document];
  while (stack.length) {
    const root = stack.pop()!;
    for (const el of Array.from(root.querySelectorAll("*")) as any[]) {
      const bus = el.eventBus;
      if (bus && !seen.has(bus) && bus.listeners instanceof Map) {
        seen.add(bus);
        const h = handlersOf(bus);
        if (h.onSendAttackIntent) return bus;
      }
      if (el.shadowRoot) stack.push(el.shadowRoot);
    }
  }
  return null;
}

function handlersOf(bus: any): Record<string, (e: any) => void> {
  const out: Record<string, (e: any) => void> = {};
  for (const [, arr] of bus.listeners as Map<unknown, ((e: any) => void)[]>) {
    for (const h of arr) {
      const m = /\.(on[A-Za-z0-9_]+)\s*\(/.exec(String(h));
      if (m && !out[m[1]]) out[m[1]] = h;
    }
  }
  return out;
}

// Per-tick intent ledger: what the shadow issued and what the pump actually
// put on the wire, keyed by shadow tick. The last 400 ticks are kept so the
// send pattern can be read from outside (`__of.tk()`).
const tickLog: { tick: number; issued: Record<string, number>; sent: Record<string, number> }[] = [];
function tickRec(tick: number, kind: "issued" | "sent", type: string) {
  if (!Number.isFinite(tick)) return;
  let e = tickLog[tickLog.length - 1];
  if (!e || e.tick !== tick) {
    e = { tick, issued: {}, sent: {} };
    tickLog.push(e);
    if (tickLog.length > 400) tickLog.shift();
  }
  e[kind][type] = (e[kind][type] ?? 0) + 1;
}

function enqueue(c: GameCtx, i: Intent) {
  const key = JSON.stringify(i);
  if (c.queue.some((q) => q.key === key)) return;
  // A spawn replaces any spawn still waiting.
  if (i.type === "spawn") c.queue = c.queue.filter((q) => q.i.type !== "spawn");
  c.queue.push({ i, at: performance.now(), key });
}

// Token buckets. Multiplayer games go through the real server, which allows 10
// intents/s and 150/min per client — stay well under both.
const bucket = { sec: 0, secAt: 0, min: [] as number[] };
let rr = 0; // send round-robin, see the priority pick in pump()
function canSend(c: GameCtx): boolean {
  // Solo: the local server has no intent limit, so neither do we (owner
  // 2026-10-15: "cant it perform orders much faster"). A 10/s cap at Max
  // speed queued intents for hundreds of ticks until they went stale.
  if (c.gameType === "Singleplayer") return true;
  const now = performance.now();
  if (now - bucket.secAt >= 1000) {
    bucket.sec = 0;
    bucket.secAt = now;
  }
  bucket.min = bucket.min.filter((t) => now - t < 60_000);
  return bucket.sec < 5 && bucket.min.length < 130;
}

// Send order: troop moves and builds first, then the troll's chat (the point of
// the fleet), then diplomacy, emoji last. Chat only goes out while the minute
// bucket has room left for moves.
function prio(t: string): number {
  if (t === "quick_chat") return 1;
  if (t === "emoji") return 3;
  if (t === "allianceRequest" || t === "allianceExtension" || t === "allianceReject" ||
      t === "breakAlliance" || t === "embargo") return 2;
  return 0;
}

function pump() {
  const c = ctx;
  if (!c || !c.allowed || !botOn || c.resyncing || c.lost) return;
  const now = performance.now();
  // Decisions go stale: drop what couldn't be sent within 2.5 s.
  // Dropped troop moves go back to the shadow, so its in-flight sum (the
  // troops it holds back for sends on their way) frees them at once.
  const gone: Intent[] = [];
  c.queue = c.queue.filter((q) => now - q.at < 2500 || (gone.push(q.i), false));
  c.dropped += gone.length;
  while (c.queue.length && canSend(c)) {
    if (!c.handlers || !c.bus) {
      c.bus = findBus();
      c.handlers = c.bus ? handlersOf(c.bus) : null;
      if (!c.handlers) break; // HUD not up yet; retry next pump
    }
    let k = 0;
    // Every fourth send gives the tail classes a turn. Chat is enqueued every
    // tick, so with a strict lowest-priority-number pick it would own the queue
    // forever and the emoji/alliance intents would never leave it.
    if (++rr % 8 === 0) {
      for (let j = 1; j < c.queue.length; j++) if (prio(c.queue[j].i.type) > prio(c.queue[k].i.type)) k = j;
    } else {
      for (let j = 1; j < c.queue.length; j++) if (prio(c.queue[j].i.type) < prio(c.queue[k].i.type)) k = j;
    }
    if (prio(c.queue[k].i.type) === 1 && c.gameType !== "Singleplayer" && bucket.min.length >= 100) {
      // Only chat yields: it is the volume class and would eat the moves'
      // minute budget. The emoji and alliance intents are rare enough to pass.
      break;
    }
    const { i } = c.queue.splice(k, 1)[0];
    const route = ROUTES[i.type];
    const handler = route && c.handlers[route[0]];
    if (!handler) {
      c.dropped++;
      gone.push(i);
      continue;
    }
    try {
      handler(route[1](i));
      c.sent++;
      tickRec(c.shadowTick, "sent", i.type);
      if (c.gameType !== "Singleplayer") {
        bucket.sec++;
        bucket.min.push(now);
      }
    } catch (e) {
      console.warn("[ofbot] send failed", i, e);
      c.dropped++;
      gone.push(i);
      c.bus = c.handlers = null; // rediscover (new game / new bus)
      break;
    }
  }
  const moves = gone.filter((i) => i.type === "attack" || i.type === "boat");
  if (moves.length && c.shadow) c.shadow.post({ t: "dropped", intents: moves });
}
setInterval(pump, 100);

// ------------------------------------------------------------------ control

/** Ticks before the spawn phase ends at which the burst opens.
 *
 *  A fixed lead is a guess: it has to cover the round trip to the worker, and
 *  that changes with the connection and the day. Measure it once per game
 *  (an HTTP round trip to the game's own host is the same path the intents
 *  take) and open the burst `lead` ticks early, never later than the last
 *  quarter of the phase so a target who places early is still followed.
 */
let huntLead = 40;
let huntLeadAt = 0;
/** Last time this tab reported its border state, and the strike instant it got. */
let borderAt = 0;
let huntStrike = 0;
async function measureLead(): Promise<void> {
  if (Date.now() - huntLeadAt < 60_000) return;
  huntLeadAt = Date.now();
  const t0 = performance.now();
  try {
    await fetchT(`${gameBase()}/api/game/${huntGame ?? ""}`, { cache: "no-store" }, 3000);
  } catch {
    return; // keep the last estimate
  }
  const rtt = performance.now() - t0;
  const ticks = Math.ceil(rtt / 100); // 10 ticks/s
  huntLead = Math.max(10, Math.min(120, ticks + 15));
  note(`Hunt: round trip ${Math.round(rtt)} ms → spawn burst ${huntLead} ticks early`);
}

function pushEnable() {
  const c = ctx;
  if (!c?.shadow || !c.allowed) return;
  // Two profiles (owner 2026-10-15): Easy solo games get FARM_TWEAKS over the
  // general one; every other game sends {} (the shadow re-creates the bot only
  // when the params change).
  c.shadow.post({ t: "enable", on: botOn, emojis: settings.emojis, team: settings.team, share: settings.share,
    hunt: settings.hunt, huntAnchor: settings.huntAnchor, huntSlot: settings.huntSlot, huntIds: settings.huntIds, huntLead, huntStrike,
    troll: settings.troll, trollKey: settings.trollKey, trollEmoji: settings.trollEmoji,
    params: c.farm ? FARM_TWEAKS : {} });
}

function setBot(on: boolean) {
  botOn = on;
  if (!on && ctx) ctx.queue.length = 0;
  pushEnable();
  render();
}

// ----------------------------------------------------------------------- UI

// ------------------------------------------------------------- turbo farm
// Farm: on the homepage start an Easy solo game (the player's other solo
// settings stay), let the bot play it at Max speed with turbo, and after the
// game ends go back home and start the next one. Unchecking stops the loop.
const FARM_WAIT_MS = 10_000; // after the end: let the game record upload
const FARM_MAX_MS = 90 * 60_000; // a game that never ends is left after this
const FARM_MAX_TICKS = 50 * 600; // owner 2026-10-17: leave a solo game after 50 game minutes
let farmGameAt = 0;
let farmEndAt = 0;
let farmDeadTitle: string | null = null;
let farmDeadAt = 0;
let farmStartAt = 0;

// Solo XP (public progression config, read live 2026-10-15): only the first
// singleplayerGamesPerDay (5) eligible solo games of a UTC day pay XP, and
// Caps come only from level-ups. Past that the farm waits for the next day.
let soloDaily: { day: string; games: number } | null = null;
let soloPerDay = 5;
let soloCapNoted = false;
document.addEventListener("userMeResponse", (e: any) => {
  const d = e?.detail?.player?.progress?.daily;
  if (d && typeof d.day === "string" && Number.isFinite(Number(d.singleplayerGames))) {
    soloDaily = { day: d.day, games: Number(d.singleplayerGames) };
    render();
  }
});
void fetch(`https://api.${location.hostname.replace(/^www\./, "")}/public/progression/config`)
  .then((r) => r.json())
  .then((c) => {
    const n = Number(c?.xp?.singleplayerGamesPerDay);
    if (n > 0) soloPerDay = n;
  })
  .catch(() => {
    /* keep 5 */
  });

/** Today's XP-paying solo games, or null while unknown (signed out). */
function soloToday(): number | null {
  if (!soloDaily) return null;
  return soloDaily.day === new Date().toISOString().slice(0, 10) ? soloDaily.games : 0;
}

function farmOnHome(): boolean {
  const p = location.pathname;
  // A shard root ("/w3") is the same home screen as "/" — a tab parked there
  // used to match neither branch and sat doing nothing.
  const home = p === "/" || p === "" || p === "/index.html" || /^\/w\d+\/?$/.test(p);
  return !ctx && home && !/join|replay/i.test(location.hash + location.search);
}

async function farmStart() {
  const el = document.querySelector("single-player-modal") as any;
  if (!el || typeof el.startGame !== "function") return;
  note("Farm: starting an Easy solo game…");
  try {
    el.resetOptions?.();
    await el.loadNationCount?.();
    if (typeof el.handleDifficultySelection === "function") el.handleDifficultySelection("Easy");
    else el.selectedDifficulty = "Easy";
    await el.startGame();
  } catch (e) {
    note(`Farm: couldn't start a solo game (${String(e)})`);
  }
}

/** The game's "speed up" key, as the player has bound it (default "."). */
function speedUpKey(): { code: string; shift: boolean } | null {
  let v = "Period";
  try {
    const b = JSON.parse(localStorage.getItem("settings.keybinds") ?? "{}")?.gameSpeedUp;
    const s = typeof b === "string" ? b : typeof b?.value === "string" ? b.value : null;
    if (s === "Null") return null;
    if (s) v = s;
  } catch {
    /* defaults */
  }
  const parts = v.split("+");
  return { code: parts[parts.length - 1], shift: parts.slice(0, -1).some((x) => /shift/i.test(x)) };
}

function farmSpeedUp() {
  const k = speedUpKey();
  if (!k) return;
  // The game reacts on keyup; Max is the top speed, so extra presses do nothing.
  dispatchEvent(new KeyboardEvent("keyup", { code: k.code, shiftKey: k.shift, bubbles: true }));
}

function farmLeave() {
  lockClaims?.drop();
  claims.drop();
  // Other bot tabs count games in the same saved settings: add ours to the
  // stored count, and don't write this tab's older copy of the rest back.
  let stored: any = {};
  try {
    stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") ?? {};
  } catch {
    /* storage off */
  }
  settings.farmGames = Math.max(settings.farmGames, Number(stored.farmGames) || 0) + 1;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, ...stored, farmGames: settings.farmGames }));
  } catch {
    /* ignore */
  }
  note(`Farm: game ${settings.farmGames} done — next one`);
  // A full load of the homepage, not the win modal's in-page exit: after a
  // death that exit left the game HUD drawn over the homepage and the next
  // start never fired (live 2026-10-15).
  location.assign("https://openfront.io/"); // shard roots have no game server
}

function farmTick() {
  huntTick();
  if (!settings.farm) {
    farmStartAt = 0;
    return;
  }
  const now = Date.now();
  if (farmOnHome()) {
    farmAwayAt = 0;
    const today = soloToday();
    if (today !== null && today >= soloPerDay) {
      farmStartAt = 0;
      if (settings.farmPublic) {
        farmJoinPublic(now);
        return;
      }
      if (!soloCapNoted) note(`Farm: today's ${soloPerDay} XP solo games are done — waiting for 00:00 UTC`);
      soloCapNoted = true;
      return;
    }
    soloCapNoted = false;
    // Several bot tabs on one account: one plays the day's solo games, the
    // others play public FFA games meanwhile (or wait, without public games).
    const turn = soloTurn(now);
    if (!turn) {
      if (turn === false && settings.farmPublic) farmJoinPublic(now);
      return;
    }
    // A few seconds on the homepage first: time to uncheck Farm, and for the
    // page to finish loading its components.
    if (!farmStartAt) farmStartAt = now + 5000;
    if (now >= farmStartAt) {
      farmStartAt = now + 20_000; // retry if this start doesn't lead to a game
      void farmStart();
    }
    return;
  }
  farmStartAt = 0;
  const c = ctx;
  if (!c) {
    farmGameAt = 0;
    // Off the homepage with no game (a lobby that closed, a stray page):
    // back home after a while. A lobby wait is left alone.
    const sel = document.querySelector("game-mode-selector") as any;
    if (sel?.inLobby) farmAwayAt = 0;
    else if (!farmAwayAt) farmAwayAt = now;
    else if (now - farmAwayAt > FARM_AWAY_MS) {
      farmAwayAt = 0;
      location.assign("https://openfront.io/"); // shard roots have no game server
    }
    return;
  }
  farmAwayAt = 0;
  if (c.allowed && c.gameType === "Public" && settings.farmPublic) return farmPublicTick(c, now);
  if (!c.allowed || c.gameType !== "Singleplayer") return;
  if (farmGameAt === 0) farmGameAt = now;
  if (c.shadowReady) farmSpeedUp();
  const wm = document.querySelector("win-modal") as any;
  if (farmEndAt === 0) {
    if (wm?.isVisible) {
      const alive = !!c.stats?.alive;
      const title = String(wm._title ?? "");
      if (alive) farmEndAt = now + FARM_WAIT_MS;
      // Died: the modal comes up again with a new title when the game ends.
      // At Max speed that's usually soon; don't wait more than 5 minutes.
      else if (farmDeadTitle === null) {
        farmDeadTitle = title;
        farmDeadAt = now;
      } else if (title !== farmDeadTitle) farmEndAt = now + FARM_WAIT_MS;
    }
    if (farmDeadTitle !== null && now - farmDeadAt > 5 * 60_000) farmEndAt = now;
    if (now - farmGameAt > FARM_MAX_MS) farmEndAt = now;
    if (c.realTick >= FARM_MAX_TICKS) {
      note("Farm: 50 game minutes passed — leaving for a new game");
      farmEndAt = now;
    }
  } else if (now >= farmEndAt) {
    farmEndAt = farmGameAt = 0;
    farmDeadTitle = null;
    farmLeave();
  }
}
setInterval(farmTick, 1000);

// Public FFA (owner 2026-10-15: "best xp per second"). XP per game is
// (50 played + 17 per game minute alive, up to 30 + placement + win) at 1x,
// four times the solo rate and with no daily game limit, but in real time:
// about 20 XP a minute against 30-45 for a held Max-speed solo game. So the
// farm plays the day's XP solo games first and public games after. Time XP
// counts alive time (the record keeps killedAt; the config's minAliveTicks),
// and leaving after death forfeits nothing (only leaving alive does), so a
// dead bot goes straight to the next lobby; alive, it plays the game out.
const FARM_AWAY_MS = 5 * 60_000;
const FARM_PUBLIC_MAX_MS = 3 * 60 * 60_000;
let farmAwayAt = 0;
let farmJoinAt = 0;

// Each bot tab on one account joins a different FFA game (ffa-claim.ts):
// a Web Lock per game, or claims in localStorage where there are no locks.
const locks = (navigator as any).locks;
const lockClaims = locks?.request ? new LockClaims(locks) : null;
const claims = new FfaClaims(localStorage, Math.random().toString(36).slice(2));
let claimWaitNoted = false;
// Keep a localStorage claim alive while in the lobby or the game (a lock
// lasts as long as the tab by itself).
setInterval(() => {
  if (lockClaims) return;
  if (farmOnHome() && !(document.querySelector("game-mode-selector") as any)?.inLobby) return;
  claims.keepAlive(Date.now());
}, 10_000);
addEventListener("pagehide", () => claims.drop());

// One tab at a time plays the solo games: the one holding this lock.
const SOLO_LOCK = "ofbot-solo";
let soloLock: "no" | "asking" | "held" = "no";
let soloAskAt = 0;
/** Whether this tab may play solo games now (null: still asking). */
function soloTurn(now: number): boolean | null {
  if (!lockClaims || soloLock === "held") return true;
  if (soloLock === "asking") return null;
  if (now < soloAskAt) return false;
  soloLock = "asking";
  void holdLock(locks, SOLO_LOCK).then((release) => {
    soloLock = release ? "held" : "no";
    soloAskAt = Date.now() + 10_000;
  });
  return null;
}

// A join that hasn't led into its lobby yet, and lobbies whose join failed.
let joinPending: { id: string; at: number } | null = null;
const joinSkip = new Map<string, number>();

// ------------------------------------------------------------------ hunt
let huntAt = 0;
let huntBusy = false;
/** Whether the relay has seen both tabs of this pair report from this game,
 *  and when. The pair must ring together or not at all. */
let pairSeated = false;
let pairSeatedAt = 0;
/** Error-page backoff: the last time this tab navigated off one, and how many
 *  times in a row. A 105 page never clears itself, so the tab must leave it —
 *  but a dead origin must not be hammered either. */
let errAt = 0;
let errN = 0;
let huntHit: string | null = null;
let huntGame: string | null = null;
let huntScanAt = 0;
let pairAt = 0;
let hitSeenAt = 0;
let lobbyNoteFor = "";
/** One hint read per lobby visit: the check is async and must not fire per tick. */
let directChecked = 0;
let busyAt = 0;
let gameAt = 0;
let tickAt = 0;
let huntState: any = null;
try {
  // The hit survives a reload: without it a sniper bounces out of the game it
  // was sent to on the first navigation.
  huntHit = localStorage.getItem("ofbot.hunt.hit");
} catch { /* private */ }

/** Tabs are paired 0-1, 2-3, ...: a detection pulls the partner in. */
function myPair(): number {
  try {
    return pairOf(Number(localStorage.getItem("ofbot.hunt.idx")) || 0);
  } catch {
    return 0;
  }
}
let huntFollowAt = 0;
let roleClaimed = false;

/**
 * Derive this tab's role from its claim index instead of asking for one: with
 * `tabs` open and `snipers` per target, the first `tabs - snipers*targets`
 * indices monitor and the rest take ring slots. One monitor is always kept.
 */
async function assignRole(): Promise<void> {
  if (roleClaimed) return;
  roleClaimed = true;
  const targets = Math.max(1, loadWatch().length);
  const tabs = Math.max(1, settings.huntTabs);
  // The claim is pinned per tab: the hunt navigates constantly, and a fresh
  // claim on every reload would hand out new slots and eventually no monitor.
  // The relay does the split, since only it knows which indices are taken.
  // localStorage, not sessionStorage: the hunt navigates mid-run and a lost pin
  // would re-claim a different index. One account per profile makes it per-tab.
  let idx: number | null = null;
  try {
    // A tab that was ever a monitor stays one: the hunt navigates mid-run and a
    // re-claim that demotes the only monitor leaves the hunt blind.
    if (localStorage.getItem("ofbot.hunt.mon") === "1") {
      idx = Number(localStorage.getItem("ofbot.hunt.idx")) || 0;
      settings.huntRole = "monitor";
      settings.huntSlot = 0;
    } else {
      const kept = localStorage.getItem("ofbot.hunt.idx");
      const keptRole = localStorage.getItem("ofbot.hunt.role");
      if (kept !== null && Number.isFinite(Number(kept)) && keptRole) {
        idx = Number(kept);
        settings.huntRole = keptRole;
        settings.huntSlot = Number(localStorage.getItem("ofbot.hunt.slot")) || 0;
      }
    }
  } catch { /* private */ }
  if (idx === null) {
    const claim = await claimIndex(tabs, settings.huntSnipers, targets);
    if (claim === null) {
      note("Hunt: relay down — keeping the stored role");
      return;
    }
    idx = claim.index;
    settings.huntRole = claim.role || "waiter";
    settings.huntSlot = claim.slot;
    try {
      localStorage.setItem("ofbot.hunt.idx", String(idx));
      localStorage.setItem("ofbot.hunt.role", settings.huntRole);
      localStorage.setItem("ofbot.hunt.slot", String(settings.huntSlot));
      if (settings.huntRole === "monitor") localStorage.setItem("ofbot.hunt.mon", "1");
    } catch { /* private */ }
  }
  persistHunt();
  // The panel was built before the claim resolved, so refresh what it shows.
  const root = document.getElementById("ofbot-panel")?.shadowRoot;
  const roleEl = root?.querySelector(".hrole") as HTMLSelectElement | null;
  const slotEl = root?.querySelector(".hslot") as HTMLInputElement | null;
  if (roleEl) roleEl.value = settings.huntRole;
  if (slotEl) slotEl.value = String(settings.huntSlot + 1);
  note(`Hunt: tab ${idx + 1}/${tabs} → ${settings.huntRole}${settings.huntRole === "waiter" ? ` slot ${settings.huntSlot + 1}` : ""}`);
}

/**
 * Pair mode: every two tabs own one lobby and both scan its roster, so a pair
 * that finds a watchlist name is already together when the spawn opens — no
 * order, no waiter to catch up. Pairs never share a lobby (the relay refuses
 * the second claim), which is what makes five pairs cover five rosters.
 */
let pairTickAt = 0;
/** The lobby this tab is joining: no second claim until it lands.
 *  Persisted in sessionStorage: the arm/watchdog loop reloads tabs, and a
 *  reload used to wipe this, so a leader re-picked a fresh lobby while its
 *  partner followed the old claim — the pair then spawned in two different
 *  games and only one hunter was ever near the prey. */
const JIF_KEY = "ofbot.hunt.jif";
function loadJoinInFlight(): { id: string; at: number } | null {
  try {
    const [id, at] = (sessionStorage.getItem(JIF_KEY) ?? "").split(":");
    if (id && Number(at)) return { id, at: Number(at) };
  } catch { /* private */ }
  return null;
}
function setJoinInFlight(v: { id: string; at: number } | null): void {
  joinInFlight = v;
  try {
    if (v) sessionStorage.setItem(JIF_KEY, `${v.id}:${v.at}`);
    else sessionStorage.removeItem(JIF_KEY);
  } catch { /* private */ }
}
let joinInFlight: { id: string; at: number } | null = loadJoinInFlight();
/** The game this tab already quit for having no target in it. */
let leftAt = 0;
/** A game this tab quit because it had no seat in it (arrived after the start
 *  as a spectator). Following the pair's claim straight back in is a reload
 *  loop that never seats the tab, so it waits instead. */
const NOSEAT_KEY = "ofbot.hunt.noseat";
function loadNoSeat(): [string, number] {
  try {
    const [g, at] = (sessionStorage.getItem(NOSEAT_KEY) ?? "").split(":");
    if (g && Number(at)) return [g, Number(at)];
  } catch { /* private */ }
  return ["", 0];
}
function setNoSeat(g: string, at: number): void {
  noSeatGid = g;
  noSeatAt = at;
  try {
    if (g) sessionStorage.setItem(NOSEAT_KEY, `${g}:${at}`);
    else sessionStorage.removeItem(NOSEAT_KEY);
  } catch { /* private */ }
}
// Persisted: `goHome()` is a navigation, so a module-level pair of these was
// wiped by the very leave it records and the tab re-entered the same dead game
// forever ("the prey is not in this game — leaving" every 10 s).
let [noSeatGid, noSeatAt] = loadNoSeat();
/** Last time this tab checked that its pair still holds this game. */
let claimCheckAt = 0;
/**
 * Join a directed lobby. A lobby that has not started cannot be entered by URL:
 * the site bounces `/wN/game/<id>` back home until the game exists, which is how
 * every directed pair ended up back on the home screen with no shadow (M12/M13).
 * Joining through the selector's own list is the path a player takes and it
 * routes the shard itself; the URL stays as the fallback when the list is stale.
 */
function joinDirected(sel: any, gid: string, base: string): void {
  // A lobby object from ANOTHER shard joins "ok" but its socket never delivers
  // the roster, because the tab's own lobby socket is bound to the shard it is
  // on (measured: validateAndJoin ok, players 0, roster empty). Navigate to the
  // directed shard first and let the next tick join from there.
  const wantShard = (String(base).match(/\/w\d+\//) || [])[0];
  const hereShard = (location.pathname.match(/^\/w\d+\//) || [])[0];
  if (wantShard && hereShard && wantShard !== hereShard) {
    location.assign(base);
    return;
  }
  const lobby = (sel?.lobbies?.games?.ffa ?? []).find((l: any) => String(l?.gameID) === gid);
  // The lobby being in the tab's own list outranks "already on that URL": a
  // tab that arrived by URL is seated but its lobby modal was never opened, so
  // the roster stays empty. Re-joining through the site opens it.
  if (lobby && typeof sel?.validateAndJoin === "function") {
    try {
      sel.validateAndJoin(lobby);
      // The modal carries the roster for only a few seconds after this call,
      // so read it NOW and let roster()'s cache keep it.
      setTimeout(() => void roster(), 1500);
      setTimeout(() => void roster(), 4000);
      return;
    } catch { /* fall back to the URL */ }
  }
  const url = base || gameUrl(gid);
  // An empty base means the shard for that lobby is not known yet; assigning it
  // just reloads the home page and the join is lost without a trace.
  if (url) location.assign(url);
}

/** Is this tab actually seated in that lobby or game?
 *
 *  The selector sets `inLobby` the moment the site takes a join, but it keeps
 *  `lobby` null until the game starts and `__of.g()` null with it — so the old
 *  check (lobby.gameID === gid) was false for the whole pre-game lobby. That
 *  read as "join did not land" on every tick, and the leader released and
 *  re-claimed a fresh lobby every few seconds while its partner chased it.
 *  `inLobby` is the site's own answer to "am I in a lobby", so take it. */
function seatedIn(sel: any, gid: string): boolean {
  const s: any = document.querySelector("game-mode-selector");
  if (s?.inLobby) return true;
  return String(window.__of?.g?.() ?? "") === gid || location.pathname.includes(gid);
}
/** Join attempts per claimed lobby: a validateAndJoin that never lands leaves
 *  the leader on the home screen while its partner rings alone. */
let joinTries = 0;
let joinTriesFor = "";
/** When this tab last became seated in a pre-game lobby. */
let seatAt = 0;
/** First tick a claimed lobby was missing from this tab's own list. */
let notListedAt = 0;

async function pairTick(sel: any, now: number): Promise<void> {
  const pair = myPair();
  const side = sideOf(Number(localStorage.getItem("ofbot.hunt.idx")) || 0);
  // The lobby this tab is already sitting in: the leader publishes it so its
  // partner joins the same one, and so nothing else claims it.
  const mine = sel.inLobby ? (sel.lobby?.gameID ?? null) : null;
  if (mine && joinInFlight && joinInFlight.id === mine) setJoinInFlight(null);
  if (side === 0) {
    // A pre-game lobby that never starts is a dead end: a 10/130 lobby can sit
    // there for an hour and the pair covers nothing meanwhile. Rotate on a
    // dwell, exactly like the no-target case inside a game.
    if ((document.querySelector("game-mode-selector") as any)?.inLobby) {
      if (!seatAt) seatAt = now;
      if (now - seatAt > 150_000) {
        seatAt = 0;
        note(`Hunt: pair ${pair + 1} — lobby never started, rotating`);
        try { sel.onLeaveLobby?.(); } catch { /* private */ }
        void releaseLobby(pair);
        setJoinInFlight(null);
        joinTries = 0;
        goHome();
        return;
      }
    } else {
      seatAt = 0;
    }
    // A join in flight: claiming again before it lands walked the pair through
    // every lobby in the list in one second.
    // A join that was accepted but never seated: the site takes validateAndJoin
    // and then drops the tab back on the home screen. The partner follows the
    // claim and rings alone, which is the "second bot missing" the operator saw.
    if (joinInFlight && !seatedIn(sel, joinInFlight.id) && now - joinInFlight.at > 12_000) {
      if (joinTriesFor !== joinInFlight.id) { joinTriesFor = joinInFlight.id; joinTries = 0; }
      // validateAndJoin needs the lobby object from this tab's own list. A
      // claim taken straight off the relay can land here before the list has
      // it, and the URL fallback is empty until the lobby gets a shard — that
      // was the "did not land" livelock, three retries then release, forever.
      const listed = (sel?.lobbies?.games?.ffa ?? []).some((l: any) => String(l?.gameID) === joinInFlight.id);
      if (!listed) {
        // Waiting is right for a second or two; a lobby that started before
        // this tab ever listed it never appears, and waiting on it strands the
        // pair on the home screen.
        if (!notListedAt) notListedAt = now;
        // 60 s, not 20: a directed lobby is often not in the tab's own list
        // (another shard), so "never listed" fires while the tab is perfectly
        // seated and it releases a lobby it had already reached (measured: P3
        // PASS, then "never listed, releasing" and back home).
        if (now - notListedAt > 60_000) {
          notListedAt = 0;
          note(`Hunt: pair ${pair + 1} — ${joinInFlight.id} never listed, releasing`);
          void releaseLobby(pair);
          setJoinInFlight(null);
          joinTries = 0;
          return;
        }
        note(`Hunt: pair ${pair + 1} — ${joinInFlight.id} not in list yet, waiting`);
        setJoinInFlight({ id: joinInFlight.id, at: now });
        return;
      }
      notListedAt = 0;
      if (joinTries < 3) {
        joinTries++;
        note(`Hunt: pair ${pair + 1} — join to ${joinInFlight.id} did not land, retry ${joinTries}/3`);
        joinDirected(sel, joinInFlight.id, gameUrl(joinInFlight.id));
        setJoinInFlight({ id: joinInFlight.id, at: now });
        return;
      }
      // Three joins that never seated: the lobby started or went away under
      // the claim. Holding it strands the pair in two different places, so
      // drop it and let the next tick pick a fresh one.
      note(`Hunt: pair ${pair + 1} — no seat in ${joinInFlight.id}, releasing`);
      void releaseLobby(pair);
      setJoinInFlight(null);
      joinTries = 0;
      if (location.pathname !== "/") goHome();
      return;
    }
    if (joinBlocked(joinInFlight, now)) return;
    // A directed lobby outranks the one the site dropped this tab into. Reading
    // `mine` first meant the leader claimed some random lobby it had been
    // auto-joined into and returned before it ever looked at the hint, which is
    // how the pair ended up in two different games while the operator watched.
    const hint = await pairLobby(pair);
    // ANY held claim is authoritative, not just a directed one. Picking a
    // fresh lobby while the pair's own claim still stands is how the two tabs
    // ended up in two different games (a reload wiped the in-memory
    // joinInFlight, the next tick saw no claim and walked the list): the
    // follower went to the old game and rang alone, the leader spawned 400
    // tiles from the prey in a game the prey was never in.
    if (hint) {
      // Already seated in the claimed lobby (a modal on the homepage has no
      // game id in the URL, so `huntGame` is null there): navigating is a
      // reload that lands after the start as a spectator. L29: the leader did
      // exactly this at 00:24:21 and never got a seat.
      const seated = (sel.inLobby && sel.lobby?.gameID === hint.gameID) || location.pathname.includes(hint.gameID);
      if (seated) {
        huntGame = hint.gameID;
        setJoinInFlight(null);
      } else if (hint.gameID === noSeatGid && now - noSeatAt < 180_000) {
        // This tab came back from that game as a spectator already. Re-entering
        // cannot seat it; release the claim so the pair takes another lobby.
        note(`Hunt: pair ${pair + 1} — no seat in ${hint.gameID}, releasing`);
        void releaseLobby(pair);
        setJoinInFlight(null);
        goHome();
        return;
      } else {
        const r = await claimLobby(pair, hint.gameID, hint.base || gameUrl(hint.gameID));
        if (r === "ok") {
          note(`Hunt: pair ${pair + 1} ${hint.direct ? "sent to" : "re-joining"} ${hint.gameID}`);
          joinDirected(sel, hint.gameID, hint.base);
          setJoinInFlight({ id: hint.gameID, at: now });
          return;
        }
        if (r === "down") return; // relay down: do not thrash the list
      }
    }
    if (mine) {
      // The site drops a tab into a lobby of its own on load, often a 2/11 one
      // that starts the moment a third player appears. Only a big lobby is
      // worth claiming; anything else is abandoned before it can strand the
      // pair in a game the prey will never join.
      if (!isBigLobby(sel.lobby)) {
        note(`Hunt: pair ${pair + 1} dropping a ${sel.lobby?.numClients ?? "?"}/${sel.lobby?.gameConfig?.maxPlayers ?? "?"} lobby`);
        try { sel.onLeaveLobby?.(); } catch { /* private */ }
        goHome();
        return;
      }
      if (mine !== huntGame) {
        const r = await claimLobby(pair, String(mine), gameUrl(String(mine)));
        setJoinInFlight({ id: String(mine), at: now });
        if (r === "ok") note(`Hunt: pair ${pair + 1} holds ${mine}`);
        return;
      }
    }
    // Only the monitor of a pair scans: the waiter follows the pair hint, so
    // letting it scan too doubles the lobby-list traffic for nothing (ten tabs
    // then hammer the list and rate-limit each other).
    if (pairMode && !monitor) return;
    const taken = await takenLobbies();
    const all = sel.lobbies?.games?.ffa;
    if (!Array.isArray(all) || typeof sel.validateAndJoin !== "function") return;
    // Big, already-populated lobbies only. A 1/25 lobby starts the moment a
    // second player walks in, so a prey who joins five seconds behind the pair
    // finds a game in progress; a 60/125 one has minutes of headroom.
    const first = pickLobby(all, taken);
    if (!first) {
      note(`Hunt: pair ${pair + 1} found no unclaimed lobby — waiting`);
      return;
    }
    // Try a few, in case one is claimed between the read and the post.
    const open = (all ?? []).filter((l: any) => l?.gameID && !taken.has(String(l.gameID)));
    open.sort((a: any, b: any) => (b.numClients ?? 0) - (a.numClients ?? 0));
    for (const lobby of [first, ...open].slice(0, 5)) {
      const r = await claimLobby(pair, String(lobby.gameID), gameUrl(String(lobby.gameID)));
      if (r === "taken") continue;
      if (r !== "ok") return; // relay down: do not thrash the list
      note(`Hunt: pair ${pair + 1} takes ${lobby.gameID} (${lobby.numClients}/${lobby.gameConfig?.maxPlayers})`);
      setJoinInFlight({ id: String(lobby.gameID), at: now });
      joinTries = 0;
      joinTriesFor = String(lobby.gameID);
      // Same path the follower uses: validateAndJoin, URL as the fallback.
      try { joinDirected(sel, String(lobby.gameID), gameUrl(String(lobby.gameID))); } catch { /* retried next tick */ }
      return;
    }
    note(`Hunt: pair ${pair + 1} — every lobby it tried was claimed`);
    return;
  }
  const held = await pairLobby(pair);
  if (!held) {
    if (mine) {
      note(`Hunt: pair ${pair + 1} — no claim yet, leaving this lobby`);
      try { sel.onLeaveLobby?.(); } catch { /* private */ }
      goHome();
      return;
    }
    note(`Hunt: pair ${pair + 1} waiting for its leader`);
    return;
  }
  if (mine && mine !== held.gameID) {
    note(`Hunt: pair ${pair + 1} is in ${held.gameID}, not ${mine} — leaving`);
    try { sel.onLeaveLobby?.(); } catch { /* private */ }
    goHome();
    return;
  }
  if (!shouldFollow(held, mine)) return; // already in the pair's lobby
  // Already at that game's URL: a tab that was in the lobby when the game
  // started is seated there, and `location.assign` to the same URL is a
  // reload — it comes back after the start as a spectator, which can never
  // resolve the anchor or spawn. That reload is what split the pair in L28.
  if (location.pathname.includes(held.gameID) && !(sel?.lobbies?.games?.ffa ?? []).some((l: any) => String(l?.gameID) === held.gameID)) return;
  // A game this tab already left for having no seat: the claim still points
  // there, and following it is the reload loop the leave was meant to end.
  if (held.gameID === noSeatGid && now - noSeatAt < 180_000) {
    note(`Hunt: pair ${pair + 1} — no seat in ${held.gameID}, waiting`);
    return;
  }
  note(`Hunt: pair ${pair + 1} following into ${held.gameID}`);
  // Route through the selector like a real player: a URL for a lobby that has
  // not started bounces home, and a shardless one lands on the no-server page.
  joinDirected(sel, held.gameID, held.base || gameUrl(held.gameID));
}

/**
 * One hunt cycle: if an order is live, take the next ring slot and join it;
 * otherwise scan the eligible lobbies and post an order on the first hit.
 */
function huntTick() {
  // A throw inside the tick used to disappear: setInterval swallows it, and the
  // tab then sat there looking healthy while doing nothing for a whole game.
  try {
    huntTickInner();
  } catch (e: any) {
    note(`Hunt: tick error — ${e?.message ?? e}`);
  }
}

function huntTickInner() {
  (window as any).__tick = ((window as any).__tick ?? 0) + 1;
  // The arm flag is re-read from storage, not trusted from the in-memory copy:
  // a driver writes `ofbot.hunt.hunt` into a page that is ALREADY running the
  // bundle, and its own persistHunt() then writes the stale `false` back over
  // the arm before any reload lands (measured: the key read "0" every run and
  // no tab ever armed). Storage is the source of truth.
  if (!settings.hunt && localStorage.getItem("ofbot.hunt.hunt") === "1") settings.hunt = true;
  // Tab count and snipers are re-read for the same reason, and they matter
  // more: `pairMode` is `huntTabs >= 2`, so one stale "1" turns the whole pair
  // path off — no directed hint, no follower, two tabs in two games (measured:
  // tab0 carried huntTabs=1/huntSnipers=0 while tab1 carried 2/2).
  const tabsLs = Number(localStorage.getItem("ofbot.hunt.huntTabs"));
  if (tabsLs >= 1 && tabsLs !== settings.huntTabs) settings.huntTabs = tabsLs;
  const snLs = Number(localStorage.getItem("ofbot.hunt.huntSnipers"));
  if (Number.isFinite(snLs) && snLs !== settings.huntSnipers) settings.huntSnipers = snLs;
  if (!settings.hunt) return;
  // One request per second per tab, ten tabs, one Tor exit: the list is read
  // every tick and every claim is a join. Halve the rate and stagger the tabs
  // so they never act on the same second.
  const myIdx = Number(localStorage.getItem("ofbot.hunt.idx")) || 0;
  // The divisor scales with the tab count: ten tabs on a 2 s cadence is five
  // requests a second against the lobby list, which stamps the shared 90 s
  // rate-limit deadline and then every tab sits quiet together (measured: all
  // ten tabs "rate limited" at once, pair 1 never reached its prey).
  if ((Math.floor(Date.now() / 1000) + myIdx) % (settings.huntTabs > 4 ? 3 : 2) !== 0) return;
  // A tab that hit the limit stays quiet until the shared deadline: reloading
  // the challenge page only spends more of the same budget.
  if (Date.now() < rateLimitUntil()) return;
  if (document.body) {
    const body = document.body.textContent || "";
    // An error page (105 DNS, 52x origin) never clears itself and is not a
    // limit: the tab has to leave it. Bounded backoff so a dead origin is not
    // hammered, and the note is what the app counts for an exit rotation.
    if (looksPageError(body)) {
      const wait = Math.min(15_000 * 2 ** errN, 120_000);
      if (Date.now() - errAt < wait) return;
      errAt = Date.now();
      errN = Math.min(errN + 1, 4);
      note(`Hunt: error page (${(body.match(/error \d+/i) || ["cloudflare"])[0]}) — reloading`);
      location.replace("https://openfront.io/");
      return;
    }
    errN = 0;
    if (looksRateLimited(body)) {
      const until = markRateLimit(90_000);
      note(`Hunt: rate limited — quiet for ${Math.round((until - Date.now()) / 1000)}s`);
      return;
    }
  }
  // The master answers a shard path it no longer routes with a bare "No game
  // server behind openfront.io" page. Nothing on that tab can recover by
  // itself, so go home and let the next tick pick a fresh lobby.
  if (document.body && (document.body.textContent || "").includes("No game server behind")) {
    note("Hunt: no game server behind this URL — going home");
    location.assign("https://openfront.io/");
    return;
  }
  // Claim here, not at panel build: a page that reloads immediately would
  // otherwise take an index and throw it away, and the monitor slot with it.
  if (!roleClaimed) void assignRole();
  // Throttled internally; here rather than in the homepage branch so a tab
  // sitting in a lobby still picks up a rename.
  void refreshIfStale();
  const now = Date.now();
  // Declared before anything that reads them: a `const` used above its own
  // declaration is a temporal-dead-zone ReferenceError, and it threw on every
  // tick, which is why the placement check below never ran at all.
  const pairMode = settings.huntTabs >= 2;
  const monitor = pairMode || settings.huntRole !== "waiter";
  // Watchdog: a tick that hung (a relay that accepts and never answers) would
  // otherwise hold the flag forever and the tab would never act again.
  if (huntBusy && now - busyAt > 15_000) huntBusy = false;
  if (huntBusy) return;
  if (now < huntAt) return;
  // Pair placement runs before any branch: a tab the site dropped into a game
  // it never chose has no hunt state at all, so a check living inside the
  // hunting branch would never fire and the tab would sit there for the whole
  // game while its pair waited for it.
  const urlGid = (location.pathname.match(/\/game\/([A-Za-z0-9_-]+)/) || [])[1] || "";
  if (pairMode && urlGid && now - claimCheckAt > 5000) {
    claimCheckAt = now;
    // `acid` empty with the phase over means the shadow looked for the anchor
    // and the prey is not in this game at all. That outranks `huntHit`: the hit
    // was seen in a lobby, and honouring it here is exactly how the pair ended
    // up sitting in two different games with nothing to hunt. Decided before
    // any relay call — a relay that is down must not keep the tab in a game it
    // has no business being in.
    if (!!huntState && huntState.phase === false && !huntState.acid) {
      note("Hunt: the prey is not in this game — leaving");
      huntHit = null;
      setNoSeat(urlGid, now);
      // A leader that came back as a spectator cannot seat itself: drop the
      // claim so the pair stops following a game it can never enter.
      if (!huntState.spawned) void releaseLobby(myPair());
      goHome();
      return;
    }
    void (async () => {
      let held: Awaited<ReturnType<typeof pairLobby>> = null;
      try {
        held = await pairLobby(myPair());
      } catch {
        return;
      }
      // A directed lobby outranks everything, including a live hit.
      if (held && held.direct && held.gameID !== urlGid) {
        note(`Hunt: sent to ${held.gameID} — leaving`);
        goHome();
        return;
      }
      if (!huntHit && (!held || held.gameID !== urlGid)) {
        note("Hunt: the pair moved on — leaving");
        goHome();
      }
    })();
  }
  const sel = document.querySelector("game-mode-selector") as any;
  if (!sel) return;
  // From home, a pair tab only has one job: get into its pair's lobby. The
  // order/waiter path below never runs in pair mode.
  if (pairMode && !/\/game\//.test(location.pathname) && !ctx) {
    if (now - pairTickAt > 4000) {
      pairTickAt = now;
      void pairTick(sel, now);
    }
    return;
  }
  // Joining by URL (another shard, or a follow) never passes through the scan
  // path, so take the id from the path or a hit has nothing to post.
  if (!huntGame) {
    const m = /\/game\/([A-Za-z0-9]+)/.exec(location.pathname);
    if (m) huntGame = m[1];
  }
  // Dwell is keyed on the game id in sessionStorage so a reload cannot reset it,
  // and it does not depend on any hit state. Outside the block above because the
  // shadow's `gid` message sets huntGame first and would skip it.
  try {
    const seen = sessionStorage.getItem("ofbot.hunt.gameAt");
    const [gid, at] = (seen ?? "").split(":");
    const here = /\/game\/([A-Za-z0-9]+)/.exec(location.pathname)?.[1] ?? "";
    if (gid !== here || !at) sessionStorage.setItem("ofbot.hunt.gameAt", `${here}:${Date.now()}`);
    gameAt = Number((sessionStorage.getItem("ofbot.hunt.gameAt") ?? "").split(":")[1]) || Date.now();
  } catch { gameAt = gameAt || Date.now(); }

  // In a lobby. Only a monitor reads rosters; a waiter sits until a hit is
  // reported and then spawns.
  // `inLobby` is only cleared by a leave event, which a game start never fires,
  // so a started game still reports inLobby. The path decides.
  if (sel.inLobby && !/\/game\//.test(location.pathname)) {
    // A waiter sits until an order is taken; one that is in a lobby with no
    // order (target already gone, or it followed a stale one) leaves.
    if (!monitor) {
      if (!huntScanAt) huntScanAt = now;
      if (now - huntScanAt > 15000) {
        huntScanAt = now;
        // Leave when the hunt is over for this lobby: no order means the
        // monitor lost the target and pulled it.
        void (async () => {
          const o = relayDown() ? null : await getOrder(myPair());
          if (o) return;
          note("Hunt: order gone — leaving");
          goHome();
        })();
      }
      return;
    }
    // A partner's hit wins over scanning: leave and join it. Checked on a short
    // timer because this branch is synchronous.
    if (huntHit === null && now - pairAt > 3000) {
      pairAt = now;
      void (async () => {
        const o = relayDown() ? null : await getOrder(myPair());
        if (!o?.base || o.pair === undefined || o.pair !== myPair()) return;
        if (o.gameID === huntGame) return;
        huntHit = o.targetName;
        // The partner needs the anchor too, or it arrives and spawns wherever
        // it likes instead of ringing the prey.
        settings.huntAnchor = o.targetClientID || o.targetName;
        huntGame = o.gameID;
        saveSettings();
        // Already in that game (the pair followed the same lobby): navigating
        // away and back costs the ten seconds the spawn phase has left, and the
        // tab re-enters too late to resolve the prey before the burst closes.
        if (o.gameID && location.pathname.includes(o.gameID)) {
          note(`Hunt: partner found ${o.targetName} — anchoring here`);
          return;
        }
        note(`Hunt: partner found ${o.targetName} — joining`);
        location.assign(o.base);
      })();
    }
    // A rejected join leaves `inLobby` true and the home screen showing, with
    // "Verification error" in the body. Retrying is the only cure.
    if (/Verification error/i.test(document.body.innerText)) {
      note("Hunt: join rejected — retrying");
      try { sel.onLeaveLobby?.(); } catch { /* private */ }
      goHome();
      return;
    }
    // Say where the tab is: the panel otherwise keeps the last note and looks
    // frozen while a tab sits in a lobby waiting for the game to start.
    if (lobbyNoteFor !== huntGame) {
      lobbyNoteFor = huntGame ?? "";
      note(`Hunt: in ${sel.lobby?.gameConfig?.gameMap ?? "a lobby"} — watching`);
    }
    // A DIRECTED lobby outranks the one the tab is sitting in. Without this a
    // seated tab only ever watches its own lobby and the pair never reaches the
    // prey's (measured: the relay held the order, both tabs stayed in unrelated
    // 0-player lobbies for six minutes). `sel.lobby` is null for the whole
    // pre-game lobby, so there is no local id to compare against — just join,
    // the site no-ops when the tab is already in that lobby.
    if (!huntHit && (directChecked === 0 || (window as any).__tick % 20 === 0)) {
      directChecked = 1;
      void (async () => {
        let held: Awaited<ReturnType<typeof pairLobby>> = null;
        try {
          held = await pairLobby(myPair()).catch(() => null);
        } catch {
          return;
        }
        if (held?.direct && held.gameID) {
          note(`Hunt: sent to ${held.gameID} — joining`);
          joinDirected(sel, held.gameID, held.base || gameUrl(held.gameID));
        }
      })();
    }
    // The miss timer starts before the roster is read: an empty roster used to
    // return early and park the monitor in the lobby forever.
    if (!huntScanAt) huntScanAt = now;
    const names = roster();
    const hit = names.length > 0 ? match(names, loadWatch()) : null;
    if (hit) {
      // A detected target is held for as long as he is here: the lobby filling
      // slowly is normal, so the timer only restarts on a sighting.
      huntScanAt = now;
      if (huntHit === hit.name) return;
      huntHit = hit.name;
      hitSeenAt = Date.now();
      try { localStorage.setItem("ofbot.hunt.hit", hit.name); } catch { /* private */ }
      // Anchor from the roster, not from the partner's order: the order only
      // arrives after the leader has seen him, and by then the burst window is
      // half gone, so the partner rang the nearest player to the hot spot
      // instead of the prey. Both tabs can see the same roster, so each sets
      // its own anchor here and both ring him from the first burst tick.
      // The clientID, not the name: the prey is often a late joiner, so he is
      // missing from the game's start snapshot and a name lookup returns
      // nothing ("anchor -> (unresolved)"), which drops the ring onto the
      // nearest player instead of him. The lobby modal carries his clientID.
      const anchorId = lobbyIdFor(hit.name) || hit.name;
      if (settings.huntAnchor !== anchorId) {
        settings.huntAnchor = anchorId;
        saveSettings();
      }
      note(`Hunt: ${hit.name} is in this lobby`);
      if (huntGame) {
        void postOrder({ gameID: huntGame, targetName: hit.name, targetClientID: hit.id, slots: [0], at: Date.now(), base: gameUrl(huntGame), pair: myPair() });
        try {
          localStorage.setItem("ofbot.hunt.lastGame", huntGame);
          // Keep the game's own URL: a monitor that arrives after the start can
          // still follow as a spectator, which validateAndJoin refuses.
          localStorage.setItem("ofbot.hunt.lastUrl", gameUrl(huntGame));
        } catch { /* private */ }
      }
      return;
    }
    // No sighting. If we had one, he left: give the roster a moment to come
    // back before believing it, and only then go. An unreadable roster while a
    // target is known is not a reason to leave.
    if (huntHit !== null && names.length === 0) return;
    let lobbyMs = 30000;
    try { lobbyMs = Number(localStorage.getItem("ofbot.hunt.dwell")) || 30000; } catch { /* private */ }
    if (now - huntScanAt > (huntHit !== null ? 10000 : lobbyMs)) {
      huntScanAt = 0;
      // The target left: pull the order so the snipers stop holding this lobby.
      if (huntHit !== null) {
        try { localStorage.removeItem("ofbot.hunt.hit"); } catch { /* private */ }
        note("Hunt: target left — next lobby");
        void clearOrder(myPair());
      } else {
        note("Hunt: no target here — next lobby");
      }
      goHome();
    }
    return;
  }

  // In a game: the id is in the URL, and the bot has to be armed or it never
  // spawns (the panel is gone after the navigation, so nothing else arms it).
  if (!farmOnHome()) {
    const m = /\/game\/([A-Za-z0-9]+)/.exec(location.pathname);
    if (m) huntGame = m[1];
    if (!botOn) setBot(true);
    void measureLead();
    // A pair that found nobody must not spawn: leave while the phase is still
    // open and take another lobby, which is the scanning half of the hunt.
    // Tell the relay whether this hunter touches the prey and take back the
    // instant to hit. Both tabs of a pair report the same game, so the relay
    // can see the pair complete and name one time for both.
    if (settings.hunt && huntGame && huntState && Date.now() - borderAt > 2000) {
      borderAt = Date.now();
      void (async () => {
        // The reporter is the tab's own index: unique per tab, stable across
        // reloads, and present before the client has a context (a `ctx`
        // fallback made two tabs report the same value and the relay never
        // saw the pair complete).
        const who = String(localStorage.getItem("ofbot.hunt.idx") ?? settings.huntSlot);
        const r = await postBorder(huntGame!, myPair(), who, !!huntState!.border, !!huntState!.self);
        if (r) {
          pairSeated = r.seated;
          pairSeatedAt = Date.now();
        }
        if (r?.strikeAt && r.strikeAt !== huntStrike) {
          huntStrike = r.strikeAt;
          pushEnable();
          note(`Hunt: strike set for ${new Date(huntStrike).toLocaleTimeString()}`);
        }
      })();
    }
    // The pair must move as one. When the leader gives up a lobby it releases
    // the claim and takes another; a follower that stayed behind would ring the
    // fallback alone in a dead game. Five-second check, cheap.
    // Leave only after the roster has actually been read: an empty list is not
    // evidence of absence, and this check used to sit *before* detection, so a
    // pair quit the moment it entered the game — before it could see the prey.
    if (shouldLeaveGame({
      pairMode, hit: huntHit, phase: huntState?.phase, tick: huntState?.tick,
      liveNames: liveNameCount(), leftAt, now,
    })) {
      leftAt = now;
      huntState = null;
      note("Hunt: no target here — leaving before the spawn");
      void releaseLobby(myPair());
      goHome();
      return;
    }
    // Both or neither. A pair that rings with one tab leaves the other one
    // 400 tiles away in another game, and the lone hunter is eaten: the whole
    // point of a pair is two hunters on one prey. If the partner is not in
    // this game by the time the burst opens, quit before spawning and let the
    // pair take another lobby together.
    if (
      pairMode && huntState?.phase && !huntState.spawned &&
      (huntState.tick ?? 0) > (huntState.end ?? 200) - 30 &&
      // pairSeatedAt > 0 means the relay has answered at least once this game;
      // with the relay down every tab would read "partner missing" and leave.
      pairSeatedAt > 0 && !(pairSeated && Date.now() - pairSeatedAt < 6000)
    ) {
      note("Hunt: partner is not in this game — leaving before the spawn");
      huntState = null;
      leftAt = now;
      void releaseLobby(myPair());
      goHome();
      return;
    }
    // A monitor that arrived after the start still has the leaderboard. A
    // sighting here keeps the follow URL fresh, so the next cycle returns to
    // this game instead of idling on the home screen.
    if (monitor && huntGame) {
      const names = roster();
      const hit = names.length > 0 ? match(names, loadWatch()) : null;
      if (hit) {
        hitSeenAt = Date.now();
        try { localStorage.setItem("ofbot.hunt.lastUrl", location.origin + location.pathname); } catch { /* private */ }
        // Anchor from the sighting, not from the arm default: a pair directed
        // into a running game never runs the lobby scan that sets the anchor,
        // so without this the shadow attaches with the harness's first prey
        // (watch[0]) and rings the wrong player — M6 pair 2 rang AnonClay6 in
        // AnonVelvet6's game, fell back, and left. Prefer the NAME: the shadow
        // resolves it against the start roster AND the live players, while a
        // lobby clientID is not the in-game one. Re-anchor on every sighting
        // (not only a new name) so a late roster id still lands.
        const anchorId = hit.name || lobbyIdFor(hit.name) || hit.id;
        if (anchorId && settings.huntAnchor !== anchorId) {
          settings.huntAnchor = anchorId;
          saveSettings();
          // Re-target an already-attached shadow: the sighting can arrive after
          // the bot attached with the stale anchor, and pushEnable is what
          // hands the corrected anchor to huntParams.
          pushEnable();
        }
        if (huntHit !== hit.name) {
          huntHit = hit.name;
          note(`Hunt: ${hit.name} is in this game`);
          // A sighting inside a running game is still a hit: post the order so
          // the relay (and any waiter) knows the lobby and the name. The lobby
          // scan posts it too, but a pair that was directed into a game the
          // prey had already started never runs that path, and S2 read "no
          // order" for a hunt that had found its target.
          if (huntGame) {
            void postOrder({ gameID: huntGame, targetName: hit.name, targetClientID: hit.id, slots: [0], at: Date.now(), base: gameUrl(huntGame), pair: myPair() });
          }
        }
        return;
      }
    }
    // `huntHit` is memory-only and resets on every reload, but the anchor is
    // persisted from the order — leaving on huntHit alone bounces the tab out
    // of the game it was sent to. A readable roster with no target in it is the
    // other way out: a monitor that landed in a game must not sit in it.
    // Hold the lobby while spawning is open — the target can still walk in —
    // and leave once it closes. The tick is read off the status line; 200 spawn
    // turns at 10 ticks/s is 2000. A long dwell is the fallback for a status
    // line that never arrives.
    const st = document.getElementById("ofbot-panel")?.shadowRoot?.querySelector(".s")?.textContent ?? "";
    const tick = Number(/tick (\d+)/.exec(st)?.[1] ?? 0);
    if (tick > 0 && !tickAt) tickAt = Date.now();
    if (tick === 0) tickAt = 0;
    const dwell = Date.now() - Math.max(gameAt, hitSeenAt || 0, tickAt || 0);
    // A page with no tick at all (a finished game, a replay) never reports a
    // closed spawn phase, so give it a short fallback instead of the long one.
    // Leave a game quickly when the target is not in it: a tab sitting in a
    // game nobody wants is a scanner lost. The roster check above already
    // returned on a sighting, so reaching here means he is not present.
    let dwellMs = 30000;
    try { dwellMs = Number(localStorage.getItem("ofbot.hunt.dwell")) || 30000; } catch { /* private */ }
    const closed = tick > 0
      ? dwell > dwellMs || tick > 2000
      : Date.now() - gameAt > 600_000;
    // No `huntHit` test: the roster check above already returned when the
    // target is here, so reaching this point means he is not — and a stale hit
    // from an earlier lobby would otherwise pin the tab in an old game forever.
    if (closed && /\/game\//.test(location.pathname)) {
      try { localStorage.removeItem("ofbot.hunt.hit"); } catch { /* private */ }
      huntHit = null;
      hitSeenAt = 0;
      note("Hunt: no target here — leaving");
      huntGame = null;
      gameAt = 0;
      goHome();
    }
    return;
  }

  // Homepage.
  (window as any).__home = ((window as any).__home ?? 0) + 1;
  huntHit = null;
  huntScanAt = 0;
  void refreshIfStale();
  const all = sel.lobbies?.games?.ffa;
  // The list is fetched over a socket that is not always up; without it the tab
  // sits on the home screen doing nothing. `retryLobbies` is the site's own
  // reconnect, so poke it rather than waiting for a list that never arrives.
  if (!Array.isArray(all)) {
    try { sel.retryLobbies?.(); } catch { /* private */ }
    return;
  }
  // The order carries its own URL, so a waiter must act on it even when its
  // lobby list has not arrived (or the lobby is on another shard).
  if (typeof sel.validateAndJoin !== "function") return;
  huntAt = now + 2000; // throttle here, not on entry: the interval fires faster than 1/s
  huntBusy = true;
  busyAt = now;
  void (async () => {
    try {
      const order = relayDown() ? null : await getOrder(myPair());
      // Only the pair that owns the hit joins it, or every idle tab piles in.
      if (order && order.pair !== undefined && order.pair !== myPair()) return;
      if (order) {
        if (order.slots.length >= 4) return;
        const lobby = Array.isArray(all) ? all.find((l: any) => String(l?.gameID) === order.gameID) : undefined;
        if (!lobby) {
          // Another shard: the lobby is not in this tab's list, but the order
          // carries the worker base, so go to the URL directly.
          if (order.base) {
            note(`Hunt: joining ${order.gameID} on another shard`);
            huntHit = order.targetName;
            location.assign(order.base);
            return;
          }
          await clearOrder(myPair());
          return;
        }
        const slot = order.slots.length;
        order.slots.push(slot);
        order.at = Date.now();
        await postOrder(order);
        // The slot comes from the order, not the panel: a waiter that takes
        // slot 2 must ring from offset 2. And it joined for a known target, so
        // it must not treat the game as a miss and leave.
        settings.huntSlot = slot;
        // Prefer the NAME. A lobby clientID is not the in-game clientID (the
        // runner assigns its own), so handing the shadow one leaves the anchor
        // unresolved — the bot then never focuses and never attacks.
        settings.huntAnchor = order.targetName || order.targetClientID || "";
        huntHit = order.targetName;
        hitSeenAt = Date.now();
        try { localStorage.setItem("ofbot.hunt.hit", order.targetName); } catch { /* private */ }
        saveSettings();
        note(`Hunt: joining ${order.gameID} slot ${slot + 1} for ${order.targetName}`);
        huntGame = order.gameID;
        sel.validateAndJoin(lobby);
        return;
      }
      if (!monitor) return;
      const watch = loadWatch();
      if (watch.length === 0) return;
      // When the filter leaves one lobby every pair piles into it, so fall back
      // to the raw list: a thinner lobby still beats five tabs in one game.
      const ok = Array.isArray(all) ? all.filter(worth).slice(0, 6) : [];
      // Nothing clears the floor: still prefer the listed maps, then the fullest
      // of those. Only if no listed map is up at all fall back to any lobby.
      const byCount = (a: any, b: any) => b.numClients - a.numClients;
      const listed = Array.isArray(all) ? all.filter((l: any) => onList(l)) : [];
      const cands = ok.length > 1
        ? ok
        : [...listed].sort(byCount).slice(0, 6).concat(
            listed.length ? [] : [...(Array.isArray(all) ? all : [])].sort(byCount).slice(0, 6),
          );
      if (cands.length === 0) {
        // No lobby worth entering: if we know a game the target was in, follow
        // it as a spectator rather than idling on the home screen.
        let url = "";
        try { url = localStorage.getItem("ofbot.hunt.lastUrl") ?? ""; } catch { /* private */ }
        // Only follow a game that is still in its lobby phase. A `?live` URL is
        // a spectator seat: the tab cannot spawn from there, so parking in one
        // costs a scanner.
        if (url && now - huntFollowAt > 20_000) {
          huntFollowAt = now;
          note("Hunt: no lobby — following the last game");
          location.assign(url.replace("?live", ""));
        }
        return;
      }
      // Prefer the lobby the target was last seen in, else the fullest: a
      // random pick lands on the right one far too rarely.
      let last = "";
      try { last = localStorage.getItem("ofbot.hunt.lastGame") ?? ""; } catch { /* private */ }
      // Monitors must not pile into one lobby: sort deterministically and give
      // each monitor its own slice, so two scanners never cover the same game.
      // Emptiest first: the fullest lobby is usually seconds from starting, so a
      // tab that picks it arrives as a spectator. An empty lobby has room for
      // the target and time for the pair to be in place.
      cands.sort((a: any, b: any) => a.numClients - b.numClients || String(a.gameID).localeCompare(String(b.gameID)));
      // By pair, not by tab: two tabs of a pair may share a lobby, but separate
      // pairs must not, or four tabs pile into one game and the rest go unseen.
      // Tabs 0 and 1 never join: they stay on the home screen so something is
      // always watching the list, and they join only once they see the target.
      // The rest are pairs and take their own slice, by pair index rather than
      // `lastGame` — that one is shared, so honouring it collapses every pair
      // onto the same lobby.
      let idx = 0;
      try { idx = Number(localStorage.getItem("ofbot.hunt.idx")) || 0; } catch { /* private */ }
      // One lobby per tab, not per pair: eight tabs then cover the whole visible
      // list, which is the only way to find the target without knowing where he
      // is. A pair still converges through the order once one of them hits.
      const lobby = cands[idx % cands.length];
      note(`Hunt: scanning ${lobby.gameConfig?.gameMap} (${lobby.numClients}p)`);
      // The selector keeps only an inLobby flag, not the lobby, so remember the
      // id here or a hit has nothing to post.
      huntGame = String(lobby.gameID ?? "") || null;
      sel.validateAndJoin(lobby);
    } finally {
      huntBusy = false;
    }
  })();
}

function farmJoinPublic(now: number) {
  const sel = document.querySelector("game-mode-selector") as any;
  if (!sel) return;
  if (sel.inLobby) {
    joinPending = null;
    return;
  }
  if (joinPending) {
    if (now - joinPending.at < JOIN_WAIT_MS) return;
    note(`Farm: joining lobby ${joinPending.id} didn't work — trying another one`);
    joinSkip.set(joinPending.id, now + SKIP_MS);
    joinPending = null;
    lockClaims?.drop();
    claims.drop();
    if (sel.showTrustRequired) sel.showTrustRequired = false;
    farmJoinAt = 0;
  }
  if (now < farmJoinAt) return;
  const all = sel.lobbies?.games?.ffa;
  if (!Array.isArray(all) || typeof sel.validateAndJoin !== "function") return;
  const lobbies = joinable(all, !!sel.viewerTrusted, joinSkip, now);
  const pick = async () => {
    const lobby = lockClaims ? await lockClaims.claim(lobbies) : claims.claim(lobbies, Date.now());
    if (!lobby) {
      if (!claimWaitNoted) note("Farm: every open FFA lobby is taken by another bot tab — waiting for the next one");
      claimWaitNoted = true;
      farmJoinAt = Date.now() + 3000;
      return;
    }
    claimWaitNoted = false;
    joinPending = { id: String(lobby.gameID), at: Date.now() };
    note(`Farm: joining public FFA lobby ${lobby.gameID}`);
    try {
      sel.validateAndJoin(lobby);
    } catch (e) {
      note(`Farm: couldn't join a public lobby (${String(e)})`);
    }
  };
  farmJoinAt = now + 30_000; // no second pick while one is pending
  void pick().catch(() => (farmJoinAt = 0));
}

function farmPublicTick(c: GameCtx, now: number) {
  if (farmGameAt === 0) farmGameAt = now;
  const wm = document.querySelector("win-modal") as any;
  // The modal comes up on our death and at the game's end: either way
  // there is no more XP to earn here.
  if (farmEndAt === 0 && (wm?.isVisible || now - farmGameAt > FARM_PUBLIC_MAX_MS)) farmEndAt = now + FARM_WAIT_MS;
  if (farmEndAt !== 0 && now >= farmEndAt) {
    farmEndAt = farmGameAt = 0;
    farmLeave();
  }
}


let ui: {
  host: HTMLElement;
  status: HTMLElement;
  stats: HTMLElement;
  msg: HTMLElement;
  btn: HTMLButtonElement;
  auto: HTMLInputElement;
  emo: HTMLInputElement;
  team: HTMLInputElement;
  share: HTMLInputElement;
  farm: HTMLInputElement;
  pub: HTMLInputElement;
} | null = null;

function buildUI() {
  if (ui || !document.body) return;
  const host = document.createElement("div");
  host.id = "ofbot-panel";
  host.style.cssText = "position:fixed;z-index:2147483646;";
  placePanel(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
<style>
  .p{font:12px/1.35 system-ui,sans-serif;color:#e8eef5;background:rgba(17,24,39,.92);
     border:1px solid #374151;border-radius:8px;width:230px;box-shadow:0 4px 16px rgba(0,0,0,.4)}
  .h{display:flex;align-items:center;gap:6px;padding:6px 8px;cursor:move;border-bottom:1px solid #374151;font-weight:600}
  .h span{flex:1}
  .b{padding:6px 8px;display:grid;gap:5px}
  button{font:600 13px system-ui;border:0;border-radius:6px;padding:7px;cursor:pointer;color:#fff;background:#16a34a}
  button.on{background:#dc2626}
  button:disabled{background:#4b5563;cursor:default}
  label{display:flex;gap:6px;align-items:center;color:#cbd5e1}
  .s{color:#93c5fd}.m{color:#9ca3af;word-break:break-word;max-height:48px;overflow:hidden}
  .x{cursor:pointer;color:#9ca3af;font-weight:400}
  .of{cursor:pointer;color:#9ca3af;user-select:none}.o{display:grid;gap:5px}
</style>
<div class="p">
  <div class="h"><span>OpenFront Bot</span><small class="x" title="Collapse">–</small></div>
  <div class="b">
    <div class="s"></div>
    <div class="t"></div>
    <button></button>
    <div class="of" title="Show/hide the options"></div>
    <div class="o">
    <label><input type="checkbox" class="auto"> Auto-start in each game</label>
    <label><input type="checkbox" class="emo"> Bot may send emojis</label>
    <label><input type="checkbox" class="team"> Team up with other script bots</label>
    <label><input type="checkbox" class="share"> Send/receive troops &amp; gold with them</label>
    <label title="Starts Easy solo games one after another, played by the bot at Max speed with turbo. Uncheck to stop."><input type="checkbox" class="farm"> Farm: Easy solo games on repeat</label>
    <label title="Farm: once the day's XP-paying solo games are used, join public FFA games (the bot plays; next lobby after it dies or the game ends)"><input type="checkbox" class="pub"> …then public FFA games</label>
    <label title="Ring-spawn on the target in the last 2 s of the spawn phase and attack only it. Slot 1-4 picks the side; teammates go in the ids box."><input type="checkbox" class="hunt"> Hunt: ring-spawn on a name</label>
    <div class="hrow"><input class="hanchor" type="text" placeholder="target id or name" size="14"><input class="hslot" type="number" min="1" max="4" value="1" title="ring slot"><input class="hids" type="text" placeholder="teammates, comma-joined" size="14"><input class="htabs" type="number" min="1" max="32" title="total tabs in the hunt" style="width:3.2em"><input class="hsnip" type="number" min="0" max="8" title="snipers per target" style="width:3.2em"><select class="hrole" title="monitor: joins lobbies to read rosters and leaves on a miss. waiter: only joins when a monitor reports a hit."><option value="monitor">monitor</option><option value="waiter">waiter</option></select></div>
    </div>
    <div class="m"></div>
  </div>
</div>`;
  // On <html>, not <body>: the game's UI framework may re-render body.
  document.documentElement.appendChild(host);
  const q = <T extends Element>(s: string) => root.querySelector(s) as unknown as T;
  ui = {
    host,
    status: q(".s"),
    stats: q(".t"),
    msg: q(".m"),
    btn: q("button"),
    auto: q(".auto"),
    emo: q(".emo"),
    team: q(".team"),
    share: q(".share"),
    farm: q(".farm"),
    pub: q(".pub"),
    hunt: q(".hunt"),
    hanchor: q(".hanchor"),
    hslot: q(".hslot"),
    hids: q(".hids"),
    hrole: q(".hrole"),
    htabs: q(".htabs"),
    hsnip: q(".hsnip"),
  };
  ui.team.checked = settings.team;
  ui.share.checked = settings.share;
  ui.team.onchange = () => {
    settings.team = ui!.team.checked;
    saveSettings();
    pushEnable();
  };
  ui.share.onchange = () => {
    settings.share = ui!.share.checked;
    saveSettings();
    pushEnable();
  };
  ui.farm.checked = settings.farm;
  ui.farm.onchange = () => {
    settings.farm = ui!.farm.checked;
    saveSettings();
    note(settings.farm ? "Farm on: Easy solo games on repeat" : "Farm off");
  };
  ui.pub.checked = settings.farmPublic;
  ui.pub.onchange = () => {
    settings.farmPublic = ui!.pub.checked;
    saveSettings();
  };
  ui.hunt.checked = settings.hunt;
  ui.hunt.onchange = () => {
    settings.hunt = ui!.hunt.checked;
    saveSettings();
    persistHunt();
    if (settings.hunt) void assignRole();
    pushEnable();
  };
  ui.hanchor.value = settings.huntAnchor;
  ui.hanchor.onchange = () => {
    settings.huntAnchor = ui!.hanchor.value.trim();
    saveSettings();
    void addWatch(settings.huntAnchor).then((ok) => {
      if (!ok && settings.huntAnchor) note(`Hunt: couldn't resolve "${settings.huntAnchor}"`);
    });
    pushEnable();
  };
  ui.hslot.value = String(settings.huntSlot + 1);
  ui.hslot.onchange = () => {
    settings.huntSlot = Math.max(0, Math.min(3, Number(ui!.hslot.value) - 1 || 0));
    saveSettings();
    pushEnable();
  };
  ui.hids.value = settings.huntIds;
  ui.hids.onchange = () => {
    settings.huntIds = ui!.hids.value.trim();
    saveSettings();
    pushEnable();
  };
  ui.htabs.value = String(settings.huntTabs);
  ui.htabs.onchange = () => {
    settings.huntTabs = Math.max(1, Math.min(32, Number(ui!.htabs.value) || 1));
    try { localStorage.removeItem("ofbot.hunt.idx"); localStorage.removeItem("ofbot.hunt.role"); localStorage.removeItem("ofbot.hunt.mon"); } catch { /* private */ }
    saveSettings();
    persistHunt();
    roleClaimed = false;
    void assignRole();
  };
  ui.hsnip.value = String(settings.huntSnipers);
  ui.hsnip.onchange = () => {
    settings.huntSnipers = Math.max(0, Math.min(8, Number(ui!.hsnip.value) || 0));
    try { localStorage.removeItem("ofbot.hunt.idx"); localStorage.removeItem("ofbot.hunt.role"); localStorage.removeItem("ofbot.hunt.mon"); } catch { /* private */ }
    saveSettings();
    persistHunt();
    roleClaimed = false;
    void assignRole();
  };
  ui.hrole.value = settings.huntRole;
  ui.hrole.onchange = () => {
    settings.huntRole = ui!.hrole.value;
    persistHunt();
    saveSettings();
    pushEnable();
  };
  ui.auto.checked = settings.autoStart;
  ui.emo.checked = settings.emojis;
  ui.btn.onclick = () => setBot(!botOn);
  ui.auto.onchange = () => {
    settings.autoStart = ui!.auto.checked;
    saveSettings();
  };
  ui.emo.onchange = () => {
    settings.emojis = ui!.emo.checked;
    saveSettings();
    pushEnable();
  };
  // Collapse the whole body from the header (–/+), or fold away only the
  // options; both states survive reloads.
  const body = q<HTMLElement>(".b");
  const x = q<HTMLElement>(".x");
  const opts = q<HTMLElement>(".o");
  const fold = q<HTMLElement>(".of");
  const showFolds = () => {
    body.style.display = settings.min ? "none" : "";
    x.textContent = settings.min ? "+" : "–";
    x.title = settings.min ? "Expand" : "Collapse";
    opts.style.display = settings.opts ? "none" : "";
    fold.textContent = settings.opts ? "Options ▸" : "Options ▾";
  };
  showFolds();
  x.onclick = () => {
    settings.min = !settings.min;
    saveSettings();
    showFolds();
  };
  fold.onclick = () => {
    settings.opts = !settings.opts;
    saveSettings();
    showFolds();
  };
  // Drag by the header.
  const header = q<HTMLElement>(".h");
  header.onpointerdown = (e) => {
    if ((e.target as HTMLElement).classList.contains("x")) return;
    const r = host.getBoundingClientRect();
    const sx = e.clientX - r.left;
    const sy = e.clientY - r.top;
    const move = (ev: PointerEvent) => {
      settings.x = Math.max(0, Math.min(innerWidth - 60, ev.clientX - sx));
      settings.y = Math.max(0, Math.min(innerHeight - 30, ev.clientY - sy));
      host.style.left = `${settings.x}px`;
      host.style.top = `${settings.y}px`;
    };
    const up = () => {
      removeEventListener("pointermove", move);
      removeEventListener("pointerup", up);
      saveSettings();
    };
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  };
  // Keep the panel from passing clicks/keys to the game canvas.
  for (const ev of ["pointerdown", "mousedown", "click", "wheel", "contextmenu"]) {
    host.addEventListener(ev, (e) => e.stopPropagation());
  }
  render();
}

/** Put the panel at its saved spot, pulled back on screen if it's off it. */
function placePanel(host: HTMLElement) {
  const x = settings.x < 0 ? innerWidth - 250 : settings.x;
  host.style.left = `${Math.max(0, Math.min(innerWidth - 60, x))}px`;
  host.style.top = `${Math.max(0, Math.min(innerHeight - 30, settings.y))}px`;
}
addEventListener("resize", () => ui && placePanel(ui.host));

function render() {
  if (!ui) return;
  if (!ui.host.isConnected) document.documentElement.appendChild(ui.host);
  const c = ctx;
  let status: string;
  if (!c) status = "No game running";
  else if (!c.allowed) status = c.reason;
  else if (!c.shadowReady) status = `${c.gameType}: loading shadow engine…`;
  else if (c.lost) status = `${c.gameType}: game version changed too much — rebuild needed`;
  else if (c.mirror) {
    const p = c.sync?.mirror && c.sync.pct !== undefined ? ` ${Math.floor(c.sync.pct * 100)}% in sync` : "";
    status = `${c.gameType}: mirror mode,${p || " starting"}`;
  } else if (c.resyncing) status = `${c.gameType}: resyncing…`;
  else status = `${c.gameType}: in sync${c.syncedTick >= 0 ? ` @ tick ${c.syncedTick}` : ""}${shadowLagging() ? " (game waits for the bot)" : ""}`;
  if (c?.allowed && c.farm) status += " · Easy farm profile";
  ui.status.textContent = status;
  const s = c?.stats;
  ui.stats.textContent =
    c && c.allowed
      ? `${s ? (s.spawn ? "spawn phase · " : "") + (s.alive || s.spawn ? `${s.tiles} tiles · ${fmt(s.troops / 10)} troops · ${fmt(s.gold)} gold` : "eliminated") : "—"}` +
        (s?.mirv ? ` · MIRV bank vs ${s.mirv} (keep ${fmt(s.keep ?? 0)})` : "") +
        ` · sent ${c.sent}${c.dropped ? ` (dropped ${c.dropped})` : ""}`
      : "";
  const blocked = !!c && !c.allowed;
  ui.btn.disabled = blocked;
  ui.btn.textContent = blocked ? "Unavailable here" : botOn ? "Stop bot" : c ? "Start bot" : "Start bot (next game)";
  ui.btn.className = botOn && !blocked ? "on" : "";
  const today = soloToday();
  const xpGames = today === null ? "" : ` · XP games today ${Math.min(today, soloPerDay)}/${soloPerDay}`;
  ui.msg.textContent = (settings.farm ? `Farm on · ${settings.farmGames} done${xpGames} · ` : "") + lastMsg;
}

function fmt(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return String(n);
}

if (document.body) buildUI();
else document.addEventListener("DOMContentLoaded", buildUI);
setInterval(render, 1000);
console.info(`[ofbot] userscript ${__OFBOT_VERSION__} loaded`);

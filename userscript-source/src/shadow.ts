/**
 * Shadow engine: a second copy of the game simulation fed the exact same
 * init + turns as the page's real engine worker. After each tick it runs the
 * code bot (BotExecution) for our player, but instead of letting the bot touch
 * the game it captures what the bot *would* do (executions it adds, alliance /
 * embargo calls it makes) and turns that into ordinary player intents. The page
 * sends those intents through the game's own UI event bus, so they reach the
 * game exactly like clicks would. The shadow game itself is never mutated by
 * the bot, so it stays bit-identical to the real one (checked by hash). If it
 * drifts anyway (a newer site version) and the engine can't restore a
 * snapshot, mirror.ts keeps it close to the real game from the real engine's
 * own updates.
 *
 * Runs inside a Worker (normal) or on the page (fallback); `createShadow`
 * takes the function to post messages back with.
 */
import {
  AllianceExtensionExecution,
  AllianceRequestExecution,
  AllianceRequestImpl,
  AttackExecution,
  AUTOPLAY_PARAMS,
  BotExecution,
  CAN_SNAPSHOT,
  ConstructionExecution,
  createRunner,
  DonateGoldExecution,
  DonateTroopsExecution,
  EmojiExecution,
  ENGINE,
  GameUpdateType,
  MirvExecution,
  MoveWarshipExecution,
  Nation,
  NukeExecution,
  PlayerImpl,
  QuickChatExecution,
  saveSharedAiState,
  SpawnExecution,
  TargetPlayerExecution,
  TransportShipExecution,
  UnitImpl,
  UnitType,
  UpgradeStructureExecution,
} from "ofengine";
import type { BotParams, Game, GameRunner, MapSource, Player } from "ofengine";
import { type FeedEntry, findHashes } from "./feed";
import { Mirror } from "./mirror";

export type Post = (msg: any, transfer?: Transferable[]) => void;

/** What the bot tried to do during one tick, before translation. */
type Captured =
  | { k: "exec"; e: unknown }
  | { k: "embargo"; from: Player; target: Player; action: "start" | "stop" }
  | { k: "break"; from: Player; alliance: any }
  | { k: "accept"; req: any }
  | { k: "reject"; req: any }
  | { k: "patrol"; unit: any; tile: number };

/** A plain intent, as the game's Transport builds it (minus clientID). */
export type Intent = { type: string; [k: string]: unknown };

/** Behind the latest turn by more than this: catching up, the bot sits out. */
const MAX_LAG_FOR_BOT = 3;
/** Page fallback: hand the thread back after this long (ms). */
const SLICE_MS = 25;

export function createShadow(post: Post, onPage = false) {
  let gameStartInfo: any = null;
  let clientID: string | undefined;
  let mapSource: MapSource = {}; // map files are cloned per runner by the adapter
  let runner: GameRunner | null = null;
  let generation = 0;
  const turns: any[] = [];
  let baseTick = 0; // game tick of turns[0]
  let fed = 0; // turns handed to the current runner
  let draining = false;

  const mySmallID = () => {
    const me = runner && clientID ? runner.game.playerByClientID(clientID) : null;
    return me ? me.smallID() : 0;
  };
  let mirror = new Mirror(post, mySmallID);

  let enabled = false;
  let emojis = false;
  /**
   * UI switches. team: same-script teaming (chat handshake at 0:04, clan-tag
   * kin, alliances, factory links, SAM cover, a boat toward far kin). share:
   * troop/gold gifts to friends under attack, only from our own slack.
   */
  let team = true;
  let share = true;
  /** Hunt: ring-spawn on a named player and focus him. Names, not ids: the
   *  panel has usernames, the start info turns them into clientIDs here. */
  let hunt = false;
  let huntAnchor = "";
  /** The game, for the hunt helpers that are defined outside botStep. */
  let gameRef: Game | null = null;
  let huntSlot = 0;
  let huntIds = "";
  /** Ticks before the phase ends to open the burst; measured by the page. */
  let huntLead = 40;
  /**
   * Troll chat: name ourselves as the unprotected one, to every player in the
   * lobby, for as long as we are alive. Off by default; armed by
   * `ofbot.troll.on` (the panel has no checkbox — the driver writes storage).
   * The per-recipient 30-tick cooldown in `canSendQuickChat` is the pacing and
   * the page's pump decides what fits under the server's 150 intents/min.
   */
  let troll = false;
  let trollKey = "warnings.danger_base";
  /** Emoji index (flattenedEmojiTable) the troll broadcasts; 11 = 🤡. */
  let trollEmoji = 11;
  /** Rotating start index for the alliance-request walk. */
  let allyCursor = 0;
  /**
   * Last tick a troll chat went to each player. `capture()` collects the
   * executions instead of adding them, so the engine never runs
   * `recordQuickChat` here and `canSendQuickChat` would stay true forever —
   * the 30-tick cooldown has to be kept on this side or every send inside it
   * is dropped by the server.
   */
  const chatAt = new Map<string, number>();
  /** Epoch ms at which both hunters hit; 0 = no coordinated strike yet. */
  let huntStrike = 0;
  /** AttackExecutions on the prey translated since the last state line. */
  let huntAtk = 0;
  /** Our own username, from the start roster. The clientID the init carries is
   *  the lobby one and does not always resolve to a live player, so the name is
   *  the fallback that keeps `me` (and the bot) attachable. */
  let myName = "";
  let huntAnchorId = "";
  /** The anchor's in-game PlayerID. The clientID above is the lobby one and
   *  does not resolve for a late joiner; this one always does. */
  let huntAnchorPid = "";
  /** The anchor as a Player, through whichever id space still resolves. */
  const anchorPlayer = (g: any): any => {
    if (huntAnchorPid && g.hasPlayer(huntAnchorPid)) {
      const p = g.player(huntAnchorPid);
      if (p) return p;
    }
    return huntAnchorId ? g.playerByClientID(huntAnchorId) : undefined;
  };
  /**
   * Learned spawn spots per map ("x,y" -> times seen), plan B for a target that
   * never places. Learned from every game this tab plays, so it needs no
   * network and sharpens with use.
   */
  const hot = new Map<string, Map<string, number>>();
  const hotSeen = new Set<string>();
  const hotTile = (): number => {
    const m = hot.get(String(gameStartInfo.config?.gameMap ?? ""));
    if (!m || m.size === 0) return 0;
    let best = "";
    let n = 0;
    for (const [k, v] of m) if (v > n) { n = v; best = k; }
    const [x, y] = best.split(",").map(Number);
    // `game` was never in scope here: hotTile() only ran when a hunt needed a
    // hot spot, so the ReferenceError stayed hidden until the hunt params
    // started re-resolving every 20 ticks.
    return gameRef ? gameRef.ref(x, y) : 0;
  };
  const recordSpawns = (g: Game) => {
    if (!g.inSpawnPhase()) return;
    const map = String(gameStartInfo.config?.gameMap ?? "");
    for (const p of g.allPlayers()) {
      if (!p.isPlayer() || p.clientID() === null) continue;
      const t = p.spawnTile();
      if (t === undefined) continue;
      const key = `${map}:${p.id()}:${t}`;
      if (hotSeen.has(key)) continue;
      hotSeen.add(key);
      let m = hot.get(map);
      if (!m) hot.set(map, (m = new Map()));
      const k = `${g.map().x(t)},${g.map().y(t)}`;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
  };
  let huntDead = false;
  /** Consecutive ticks the anchor has read dead. A single read is not enough:
   *  a mirror that briefly loses his tiles reads `isAlive()` false and the tab
   *  left a game the prey was alive in (measured: 6 leaves, prey alive at 71
   *  tiles on his own page). */
  let huntDeadSeen = 0;
  let realTicks = 0;
  let spawnPosted = false;
  let targetPosted = false;
  let lastTargetAt = "";
  /**
   * Hunt params, resolved against the start info: the bot only ever sees
   * clientIDs, and a name that is not in this game leaves teamSpawn off so the
   * bot falls back to its own spawn choice instead of ringing nothing.
   */
  const huntParams = (): Partial<BotParams> => {
    if (!hunt || !huntAnchor) return { teamSpawn: 0, focus: 0 } as any;
    const byName = new Map<string, string>();
    for (const p of gameStartInfo.players) byName.set(p.username.toLowerCase(), p.clientID);
    // The panel takes a clientID or a name; an id is used as it stands. The
    // start roster is not enough: a guest's `username` there can differ from
    // the name the lobby and the live players carry, and a miss turns the ring
    // into an ordinary spawn with no error. Fall back to the live players.
    // Live players FIRST. `gameStartInfo.players[].clientID` is the *lobby*
    // clientID and the client-side runner assigns its own in game, so a
    // start-roster hit resolves to an id that `playerByClientID` cannot find —
    // the anchor then reads as unresolved, `teamAnchor` is "", and the hunter
    // rings the hot spot hundreds of tiles away instead of the prey.
    const asId = (v: string): string => {
      const t = v.trim();
      if (!t) return "";
      const live = gameRef?.allPlayers().find((q) => q.name().toLowerCase() === t.toLowerCase());
      if (live) return live.clientID() ?? t;
      const fromStart = byName.get(t.toLowerCase());
      if (fromStart) return fromStart;
      if (gameStartInfo.players.some((p) => p.clientID === t)) return t;
      return "";
    };
    // Two id spaces: `playerByClientID` takes the clientID the roster carries,
    // while BotExecution's hasPlayer/player take the server PlayerID. Handing
    // it the clientID leaves focusAnchorTile() undefined, so the ring silently
    // falls back to "nearest player to the hot spot" — hundreds of tiles away.
    // ... and the same the other way: a clientID that does not resolve (the
    // lobby id, or a null clientID on a late joiner) still resolves by name.
    // Declared BEFORE `anchor` is used: `huntAnchorPid = pid(anchor)` below is
    // a temporal-dead-zone ReferenceError otherwise, and the minified build
    // throws there on the first tick — which leaves `bot` null and the tab
    // never spawning at all.
    const pid = (cid: string): string => {
      if (!cid) return "";
      const p = gameRef?.playerByClientID(cid);
      if (p) return p.id();
      const byName2 = gameRef?.allPlayers().find((q) => q.name().toLowerCase() === cid.toLowerCase());
      return byName2 ? byName2.id() : "";
    };
    const anchor = asId(huntAnchor);
    huntAnchorId = anchor;
    huntAnchorPid = pid(anchor);
    const ids = huntIds.split(",").map(asId).filter((x) => x !== "").map(pid).filter((x) => x !== "").join(",");
    return {
      // 1 even while the anchor is unresolved: the bot holds its spawn until
      // the ring tile exists, so an early normal placement cannot pre-empt it.
      teamSpawn: 1,
      teamSlot: huntSlot,
      // The shadow starts when the page sees the game, so its clock can lag the
      // attach (a game seen 6 s late replays 6 s of turns first), and the
      // spawn gate is on the SERVER's phase. Placing at the last 2 s then
      // lands after the gate and the ring never happens, so the burst opens
      // at half the phase instead — early enough to survive the lag, and the
      // tile-change rule still follows a target who re-places later.
      teamLead: huntLead,
      teamAnchor: huntAnchorPid,
      teamHot: hotTile(),
      teamIds: ids,
      focus: huntAnchorPid ? 1 : 0,
      // Never ally with anyone while hunting. `allySelect: 1` is choosy, not
      // never: its Ask loop proposes alliances to the strongest neighbour,
      // which is exactly the prey, and the prey's own bot accepts. The protocol
      // has no break intent that the shadow lets through, so an alliance formed
      // this way makes every attack a no-op for the rest of the game. `ally: 0`
      // switches diplomacy off entirely (BotExecution.tickBody gates on it);
      // `teamKin` still seeds mutual non-aggression with the pair partner.
      ally: 0,
      allySelect: 1,
      betray: 0,
      strikeAt: huntStrike,
    } as any;
  };

  const switchParams = (): Partial<BotParams> => ({ // keys absent from older engines are ignored
    kin: team ? 1 : 0, clanKin: team ? 1 : 0, clanSpawn: team ? 1 : 0, kinBoat: team ? 1 : 0,
    samCover: team ? 1 : 0, teamHelp: team || share ? 1 : 0, donate: share ? 1 : 0,
  }) as any;
  /**
   * Changes from the tuned set for play in the user's games (the training
   * baseline in tests/bot is unchanged): boat-snipe only players that are
   * losing (under attack, or below 30% of their max troops), plus far players
   * we could ally with, who get an alliance request right after the boat.
   * Diplomacy by situation (ally threats, eat weak neighbors, stay under the
   * alliance cap), tribe kill-steals and finishing, factories only where rails
   * link, and war tactics that run only when the politics allow (we are not
   * weaker, no other strong enemy next to us): boat snipes on the war enemy's
   * coastal cities/ports (several boats when an enemy warship guards them),
   * a land push when our boat lands, a counter when theirs lands, warships
   * against serious naval invasions and one guard warship on an island.
   * No even 1v1s: the AI's own attacks on players need 2x their troops
   * (less when others already hit them). The frozen training set (base5,
   * also baked into AUTOPLAY_PARAMS) adds the video-backed ally rules, a
   * 13% reserve, the nuke gates, a strike on a lapsed ally, an early City
   * and the graded traitor/AFK strike. Play-only on top: renewals 26 s
   * before expiry, graded acceptance of human requests, Doomsday Clock
   * awareness and positive emojis (the Nation ask window by difficulty
   * exists but is off).
   */
  const PLAY_TWEAKS: Partial<BotParams> = {
    // base5 (sets_final.json)
    snipeWeak: 0.3,
    snipeAlly: 1,
    allySelect: 1,
    boxFront: 1,
    potW: 0.5,
    strikeExposed: 1,
    tribeCounter: 1,
    crownGate: 1,
    tribeSteal: 1,
    finishK: 0.05,
    warSnipe: 1,
    snipeBurst: 3,
    boatCounter: 1,
    landPush: 1,
    navy: 1,
    factLink: 1,
    portLake: 1,
    pvpRatio: 2,
    allyVid: 1,
    reserve: 0.13,
    nukeGate: 0.9,
    nukeProv: 1,
    lapseStrike: 0.8,
    earlyCity: 2,
    earlyCityMin: 3,
    traitorK: 1,
    // 0.5.1 live-play fixes (owner reports 2026-10-14; quick sim on tf0-15)
    tribeFinish: 1, // finish tribes we hit, steal ones others hit (allies too), hunt early
    finishFloor: 0.6,
    tribeCommit: 1, // 0.5.6 (owner 2026-10-16): a tribe we attacked is finished (counter push + kill, low commit floor)
    playerSteal: 0.5, // 0.5.6 (owner 2026-10-16): steal the kill of a very low enemy/ex-ally/traitor ally others attack (other allies never); kill fits in 50% of our troops
    endAlly: 1, // 0.6.3 (fresh-seed A/B 25 vs 18 wins of 90): endgame clock, no alliance/renewal with a rival about to cross the win bar first; keep every ally while we are about to cross it (tribes never affected)
    baitHuman: 1, // ally-bait boats only into humans no stronger than us
    structTarget: 0.5, // prefer neighbours whose cities/ports/factories our attack can reach
    // 0.5.2 live-play fixes (owner reports 2026-10-14; quick sim on tf0-15)
    regenKeep: 0.35, // tribe attacks keep 35% of max troops home (regen ~94% of peak + reserve)
    wWater: 1.5, // spawn near ocean (or a lake); maps without water are unaffected
    snipeSmall: 0.01, // port snipes land on the port tile with 1% of our troops
    trigMax: 0.7, // attack once troops reach 70% of max (was up to ~90%; regen is slow near the cap)
    sendKeep: 0.7, // Hard/Impossible send cap keeps 0.7x (not 0.9x) the strongest non-ally home; allies letting the alliance run out count
    humansOnly: 1, // never ally AI Nations
    farAlly: 1, // a player we don't border is no ally unless its combined far threat (silo, bomb gold, nuked/embargoed us, captured our ships, boats at us, strength) scores >= 1
    mirvRich: 0, // off since 0.5.3 (owner: the 1.5x-the-cost spend was a bad rule); mirvDuel replaces it
    mirvDuel: 1, // FFA leader endgame: 2 leaders sharing a border -> MIRV the other as soon as the gold is there; a clear 2-3 leader endgame (each >= half the top, the rest under half the smallest, together >= half the land) -> bank for a MIRV at the biggest rival
    samCluster: 5, // SAMs only over clusters: >= 5 structure levels (an upgraded city counts each level) within 0.8 SAM range not yet covered, while a non-friend has a silo; the AI's SAM-per-city ratio is off
    mirvSave: 2, // bank gold for a MIRV only against a runaway (2x our land, 1.5x our power, wins within ~20 min) when our income affords it in time
    wildSize: 1.5, // boats into empty land carry 1.5x what that land costs, not a fifth of our army
    postSpread: 1.5, // AI defense posts never inside another post's cover (overlap adds no defense)
    mirvDump: 0.05, // an enemy MIRV flying at our land leaves ~3% of max troops anyway: pour troops above 5% into free land, tribes we outnumber 2x, players we outnumber 4x (owner: never strong enemies)
    minKeep: 0.2, // hard floor: no attack or boat (kills included) leaves under 20% of max troops home (owner request)
    homeKeep: 0.3, // every attack/boat leaves max(30% of max troops, defense floor) + incoming attackers home; a kill may dip to the defense floor
    // play-only (no sim signal; kept per the transfer rule)
    renewLead: 26,
    humanAccept: 1,
    natWin: 0, // off: on Impossible it would change the sim-tested ask logic
    doomAware: 1,
    emojiMode: 1, // positive, rare; 🤝 / ☢️ with alliance asks (sent only if the emoji box is ticked)
    sailMax: 600, // no boat whose water path (launch -> landing) is over 600 tiles (60 s at 10 ticks/s): snipeRange is straight-line, so boats sailed far around coasts (0.7.3.1 A/B on v0.35.6: 64 vs 43 wins over 200 seeds; v0.38.2 16-seed check: +0.146 phaseFit, CI -0.147..0.442)
  } as any;
  let params: BotParams = { ...AUTOPLAY_PARAMS, ...PLAY_TWEAKS };
  let paramsKey = "{}"; // JSON of the last enable's params (page profile)
  let bot: BotExecution | null = null;
  let spawnSent = false;

  function log(msg: string) {
    post({ t: "log", msg });
  }

  async function start(snapshot: Uint8Array | undefined, initial: boolean) {
    const gen = ++generation;
    runner = null;
    bot = null;
    const cb = (gu: any) => {
      if (gen !== generation) return;
      if (gu && "updates" in gu) {
        for (const h of findHashes(gu, GameUpdateType.Hash)) post({ t: "hash", tick: h.tick, hash: h.hash });
        mirror.shadowTiles(gu.packedTileUpdates);
      } else if (gu && "errMsg" in gu) {
        post({ t: "error", msg: `shadow tick error: ${gu.errMsg}` });
      }
    };
    post({ t: "gid", id: gameStartInfo.gameID });
    const r: GameRunner = await createRunner(gameStartInfo, clientID, mapSource, cb, snapshot);
    if (gen !== generation) return;
    const tick = r.game.ticks();
    if (initial) {
      baseTick = tick;
      fed = 0;
    } else {
      fed = tick - baseTick;
      if (fed < 0 || fed > turns.length) {
        post({ t: "error", msg: `resync tick ${tick} outside turn buffer` });
        return;
      }
    }
    guardIntents(r);
    runner = r;
    const me = clientID ? r.game.playerByClientID(clientID) : null;
    post({
      t: "ready",
      tick,
      myID: me?.id() ?? null,
      resync: !initial,
      engine: ENGINE,
      canSnapshot: CAN_SNAPSHOT,
    });
    drain();
  }

  // Our attack and boat intents on their way to the game: sent, not yet in a
  // turn. Their troops are still ours in this engine, so the bot gets their
  // sum (inflightTroops) and its home keep doesn't spend them a second time.
  // An intent the page dropped never lands: the page reports it ("dropped"),
  // and entries expire after INFLIGHT_MS of real time anyway (the page drops
  // what it couldn't send within 2.5 s). Real time, not ticks: at Max speed
  // a queued send waited hundreds of ticks, expired here while still queued,
  // and the bot spent the same troops again (live 2026-10-15: troops to ~0).
  const INFLIGHT_MS = 6000;
  let inflight: { troops: number; at: number }[] = [];
  function unflight(i: any) {
    if (i?.type !== "attack" && i?.type !== "boat") return;
    const k = inflight.findIndex((x) => x.troops === i.troops);
    if (k >= 0) inflight.splice(k, 1);
  }
  // Our defense posts sent but not on the map yet (bot.pendingPosts): the AI
  // spaces new posts from them. Dropped once a post of ours stands within a
  // few tiles (the game may shift the spot), or after INFLIGHT_MS.
  let posts: { tile: number; at: number }[] = [];
  // Attack ids ("boat<unit id>" for boats) already called back by the farm hold.
  const recalled = new Set<string>();
  function landed(turn: any) {
    if (inflight.length === 0) return;
    for (const i of turn?.intents ?? []) {
      if (i?.clientID === clientID) unflight(i);
    }
  }

  function drain() {
    if (!runner || draining) return;
    draining = true;
    const t0 = performance.now();
    try {
      const r = runner;
      while (fed < turns.length && r === runner) {
        // Mirror mode: no further ahead than the real game (its tick-N
        // update is what corrects our tick N).
        if (mirror.holds(r.game.ticks() + 1, turns.length - fed)) break;
        landed(turns[fed]);
        r.addTurn(turns[fed++]);
        r.executeNextTick();
        if (!CAN_SNAPSHOT) mirror.sync(r.game);
        if (enabled && turns.length - fed <= MAX_LAG_FOR_BOT) {
          // The real game's tick, not the shadow's: the shadow starts when the
          // page attaches and can be a hundred ticks behind, and the spawn
          // gate is the SERVER's phase. The hunt reads this as its clock.
          realTicks = turns.length;
          botStep(r.game);
        }
        if (onPage && performance.now() - t0 > SLICE_MS) {
          setTimeout(drain, 0);
          break;
        }
      }
    } finally {
      draining = false;
    }
  }

  /**
   * A turn may hold intents this engine doesn't know (a newer site version)
   * or can't build: skip those (logged once per type) instead of letting the
   * throw take the whole tick down. Executions made from intents that throw
   * later, in init or tick, are switched off the same way.
   */
  const badIntents = new Set<string>();
  function skipIntent(type: unknown, e: any) {
    const k = String(type);
    if (badIntents.has(k)) return;
    badIntents.add(k);
    log(`skipping intent "${k}" this engine can't run: ${e?.message ?? e}`);
  }
  function guardIntents(r: GameRunner) {
    const em = (r as any).execManager;
    if (!em || typeof em.createExec !== "function") return;
    em.createExecs = (turn: any) => {
      const out: any[] = [];
      for (const i of turn?.intents ?? []) {
        try {
          out.push(guardExec(em.createExec(i), i?.type));
        } catch (e) {
          skipIntent(i?.type, e);
        }
      }
      return out;
    };
  }
  function guardExec(ex: any, type: unknown) {
    if (!ex || typeof ex.init !== "function") return ex;
    let dead = false;
    for (const m of ["init", "tick"]) {
      const f = ex[m];
      if (typeof f !== "function") continue;
      ex[m] = function (this: any, ...a: unknown[]) {
        if (dead) return;
        try {
          return f.apply(this, a);
        } catch (e) {
          dead = true;
          skipIntent(type, e);
        }
      };
    }
    const active = ex.isActive;
    if (typeof active === "function") ex.isActive = function (this: any) {
      return !dead && active.call(this);
    };
    return ex;
  }

  function botStep(g: Game) {
    gameRef = g;
    if (bot) (bot as any).realTick = realTicks;
    // Names first: a spectator tab has no clientID and no player of its own, but
    // the roster is exactly what a monitor needs, and the in-game scoreboard is
    // canvas-drawn so there is no DOM list to read.
    // Report our own placement once: the only way to see from the page that the
    // ring actually landed, and where. Read from the game, not the bot, so it
    // works even when the bot has not attached yet.
    if (hunt && !spawnPosted && clientID) {
      const st = g.playerByClientID(clientID)?.spawnTile();
      if (st !== undefined) {
        spawnPosted = true;
        post({ t: "spawn", at: `${g.map().x(st)},${g.map().y(st)}`, anchor: String((bot as any)?.params?.teamAnchor ?? "") ? "ring" : "fallback" });
      }
    }
    // The target's own tile, so the page can show how close the ring landed.
    // Re-posted when it changes, not once: a target who places late (or
    // re-places) would otherwise leave the page with the tile of a spot it
    // abandoned, and the ring distance unverifiable.
    if (hunt && huntAnchorId) {
      const tt = anchorPlayer(g)?.spawnTile();
      if (tt !== undefined) {
        const at = `${g.map().x(tt)},${g.map().y(tt)}`;
        if (at !== lastTargetAt) {
          lastTargetAt = at;
          targetPosted = true;
          post({ t: "target", at });
        }
      }
    }
    if (hunt && g.ticks() % 20 === 0) {
      // Re-resolve the hunt params against the live roster. The bot is built
      // at game start, when the player list can still be empty, so a name that
      // does not resolve then would leave teamSpawn off and the ring becomes an
      // ordinary spawn; by the burst window the roster is populated.
      if (bot && huntAnchor) Object.assign((bot as any).params, huntParams());
      // A compact state line for the harness: the spawn phase and the two
      // tiles, so a test can assert on numbers instead of reading notes.
      const meS = clientID ? g.playerByClientID(clientID)?.spawnTile() : undefined;
      const tgt = huntAnchorId ? anchorPlayer(g) : undefined;
      const tgtS = tgt?.spawnTile();
      post({
        t: "hstate",
        tick: g.ticks(),
        real: realTicks,
        phase: g.inSpawnPhase(),
        end: g.config().numSpawnPhaseTurns(),
        spawned: meS !== undefined,
        // Does this shadow have a player of its own at all? A spectator tab
        // sits in the game with a clientID and no player, and the pair rule
        // must not count it as "the partner is here".
        self: !!clientID && !!(g.playerByClientID(clientID) ??
          (myName ? g.allPlayers().find((q: any) => q.name() === myName) : undefined)),
        mine: meS === undefined ? null : `${g.map().x(meS)},${g.map().y(meS)}`,
        targetSpawned: tgtS !== undefined,
        target: tgtS === undefined ? null : `${g.map().x(tgtS)},${g.map().y(tgtS)}`,
        sent: spawnSent,
        // The relay needs this to name a single strike instant: a hunter that
        // already touches the prey is ready, one that does not is still
        // working toward it.
        // Guarded: a throwing probe here takes the whole worker down, and the
        // restart loop reads as "the shadow keeps dying" with no line number.
        // The three id spaces, side by side: the string the page sent, the
        // clientID it resolved to, and the PlayerID the bot actually holds.
        araw: huntAnchor,
        acid: huntAnchorId,
        apid: String((bot as any)?.params?.teamAnchor ?? ""),
        afocus: Number((bot as any)?.params?.focus ?? -1),
        // Attacks on the prey that the shadow actually translated this window:
        // the local game never applies the bot's own executions, so
        // outgoingAttacks() reads 0 even while the bot is hammering him.
        atk: huntAtk,
        fd: JSON.stringify((bot as any)?.dbgFocus ?? null),
        // Boat gates, same idea as fd: a hunt that never boats has to say
        // which gate held (cooldown / boat cap / troops / no shore).
        bd: JSON.stringify((bot as any)?.dbgBoat ?? null),
        _reset: (huntAtk = 0),
        // Is the bot actually attacking the prey? Without this the state line
        // cannot tell "holding for the strike" from "attacking and losing".
        att: (() => {
          try {
            const meP = clientID ? g.playerByClientID(clientID) : undefined;
            if (!meP || !tgt) return -1;
            const all = meP.outgoingAttacks();
            return all.filter((a: any) => a.target() === tgt).length;
          } catch {
            return -2;
          }
        })(),
        border: (() => {
          try {
            const meP = clientID ? g.playerByClientID(clientID) : undefined;
            return !!meP && !!tgt && meP.sharesBorderWith(tgt);
          } catch {
            return false;
          }
        })(),
      });
      // Names alone are not enough: the bot resolves its anchor by clientID,
      // and a name that does not match the start roster silently turns the
      // ring into an ordinary spawn. Send the ids in the same order.
      {
        const live = g.allPlayers().filter((p) => p.isPlayer());
        post({ t: "huntnames", names: live.map((p) => p.name()), ids: live.map((p) => p.clientID()) });
      }
    }
    if (!clientID) return;
    const me = g.playerByClientID(clientID) ??
      (myName ? g.allPlayers().find((q: any) => q.name() === myName) : undefined);
    if (!me) return;
    recordSpawns(g);
    if (!bot) {
      // The anchor is a name from the relay; the bot only understands client
      // ids, so a miss here silently turns the ring into an ordinary spawn.
      {
        const live = g.allPlayers().filter((p) => p.isPlayer()).map((p) => p.name());
        const near = live.filter((n) => n.toLowerCase().includes(huntAnchor.toLowerCase().slice(0, 5)));
        log(`hunt: anchor "${huntAnchor}" -> ${huntAnchorId || "(unresolved)"}; ` +
          `start ${gameStartInfo.players.length}, live ${live.length}, near ${JSON.stringify(near.slice(0, 3))}`);
      }
      bot = new BotExecution(
        `${gameStartInfo.gameID}:${me.id()}`,
        new Nation(undefined, me.info()),
        { ...params, ...switchParams(), ...huntParams() },
      );
      // Block diplomacy at construction: the per-tick patch in tickBody races
      // the first accept, and a hunter that allies with its prey can never
      // attack it (88 attacks fired, all no-ops).
      if (hunt) {
        const ab = (bot as any).allianceBehavior;
        if (ab) {
          ab.handleAllianceRequests = () => {};
          ab.handleAllianceExtensionRequests = () => {};
          ab.maybeSendAllianceRequests = () => {};
          ab.__choosy = true;
        }
      }
      capture(g, () => bot!.init(g));
      // Never move a player who is already placed outside the spawn phase.
      if (spawnSent || !g.inSpawnPhase()) (bot as any).spawnSent = true;
      log(`bot attached to ${me.name()} (${me.id()}) tick ${g.ticks()} phase ${g.inSpawnPhase()} end ${g.config().numSpawnPhaseTurns()}`);
    }
    // One message when the hunted player dies: the page leaves the game.
    // `hasSpawned` first: a player who has not placed yet has no tiles and
    // reads as not alive, so without it every hunt aborted at the first tick
    // of the game it was sent for.
    if (hunt && huntAnchorId && !huntDead) {
      const T = anchorPlayer(g);
      if (T && T.hasSpawned() && !T.isAlive()) {
        huntDeadSeen++;
        if (huntDeadSeen < 3) return;
        huntDead = true;
        post({ t: "huntdead" });
      } else if (!huntDead) huntDeadSeen = 0;
    }
    if (!bot.isActive() || !me.isAlive() && !g.inSpawnPhase()) return;
    const now = g.ticks();
    const wall = performance.now();
    inflight = inflight.filter((x) => wall - x.at < INFLIGHT_MS);
    (bot as any).inflightTroops = inflight.reduce((a, x) => a + x.troops, 0);
    if (posts.length > 0) {
      const built = me.units(UnitType.DefensePost).map((u: any) => u.tile());
      posts = posts.filter((x) => wall - x.at < INFLIGHT_MS && !built.some((t: number) => g.manhattanDist(t, x.tile) <= 4));
    }
    (bot as any).pendingPosts = posts.map((x) => x.tile);
    const out = capture(g, () => bot!.tick(now));
    const intents: Intent[] = [];
    for (const c of out) {
      const i = translate(g, me, c);
      if (i && !aimedAtTribe(g, me, i)) {
        intents.push(i);
        if ((i.type === "attack" || i.type === "boat") && typeof i.troops === "number" && i.troops > 0)
          inflight.push({ troops: i.troops, at: wall });
        if (i.type === "build_unit" && i.unit === UnitType.DefensePost) posts.push({ tile: i.tile, at: wall });
      }
    }
    // Troll chat: our own name as the "unprotected" one, to every other living
    // player. `canSendQuickChat` holds each recipient to 30 ticks, so this
    // walks the roster and re-arms whoever is off cooldown; the page's pump
    // then drops whatever does not fit under the server's intent budget (chat
    // is its lowest priority and yields to moves there). Runs only while we are
    // alive, so a dead bot stops talking on its own.
    if (troll && me.isAlive()) {
      // Paced to the pump, not to the roster: the page can put about two
      // intents a second on the wire after the moves, and anything older than
      // 2.5 s in its queue is dropped, so a full roster walk every tick just
      // churns. Three every five ticks keeps the queue short enough to land.
      const chat = g.ticks() % 10 === 0 ? capture(g, () => {
        let sent = 0;
        for (const p of g.allPlayers()) {
          if (sent >= 2) break;
          if (p === me || p.clientID() === null || !p.isAlive()) continue;
          if (g.ticks() - (chatAt.get(p.id()) ?? -999) < 30) continue;
          chatAt.set(p.id(), g.ticks());
          sent++;
          g.addExecution(new QuickChatExecution(me, p.id(), trollKey, me.id()));
        }
      }) : [];
      for (const c of chat) {
        const i = translate(g, me, c);
        if (i) intents.push(i);
      }
      // Emoji broadcast off by default (owner: "just chat and alliance and a
      // bit of targets"): a broadcast is cheap per player reached but it is
      // still an intent, and every one it takes is a chat that does not go out.
      if (trollEmoji >= 0 && g.ticks() % 100 === 0 && me.canSendEmoji("AllPlayers" as any)) {
        const em = capture(g, () => g.addExecution(new EmojiExecution(me, "AllPlayers" as any, trollEmoji)));
        for (const c of em) {
          const i = translate(g, me, c);
          if (i) intents.push(i);
        }
      }
      // Ally with everyone and mark a random target. Both are cooldown-bound
      // (300 ticks per recipient, a 150-tick global), so four requests per pass
      // and one mark per pass trickle at about an intent a second between them
      // and never crowd the chat out.
      // No alliance requests at all while hunting: the pair spawns adjacent, so
      // it would ally with its own partner and the two territories merge into
      // one — the operator wants them separate ("never ally with pairs"). The
      // prey is excluded anyway; this removes the rest.
      if (!hunt && g.ticks() % 100 === 50) {
        // Never ally with the prey: an alliance makes him unattackable and the
        // whole hunt is a strike on him. `huntParams` already gates the bot's
        // own diplomacy off, so this is the only path that could form one.
        const prey = hunt ? anchorPlayer(g) : undefined;
        const others = g.allPlayers().filter((p: any) => p.clientID() !== null && p.isAlive() && p !== me && p !== prey);
        if (others.length > 0) {
          const reqs = capture(g, () => {
            let sent = 0;
            for (let k = 0; k < others.length && sent < 2; k++) {
              const p = others[(allyCursor + k) % others.length];
              if (!me.canSendAllianceRequest(p)) continue;
              g.addExecution(new AllianceRequestExecution(me, p.id()));
              sent++;
            }
            allyCursor = (allyCursor + sent) % others.length;
          });
          for (const c of reqs) {
            const i = translate(g, me, c);
            if (i) intents.push(i);
          }
        }
      }
      if (g.ticks() % 150 === 75) {
        const open = g.allPlayers().filter((p: any) => p.clientID() !== null && p.isAlive() && p !== me && me.canTarget(p));
        if (open.length > 0) {
          const pick = open[(g.ticks() / 150 | 0) % open.length];
          const tgt = capture(g, () => g.addExecution(new TargetPlayerExecution(me, pick.id())));
          for (const c of tgt) {
            const i = translate(g, me, c);
            if (i) intents.push(i);
          }
        }
      }
    }
    // line, but the ones already running carried it from ~70% to the 80% win
    // in under a game minute (sims 2026-10-15: wins at 14-20 min, not 30+).
    // Call them back; retreating troops come home (a player target keeps 75%).
    if ((bot as any).holding) {
      for (const a of me.outgoingAttacks()) {
        if (a.retreating() || recalled.has(a.id())) continue;
        recalled.add(a.id());
        intents.push({ type: "cancel_attack", attackID: a.id() });
      }
      for (const u of me.units(UnitType.TransportShip)) {
        if (recalled.has(`boat${u.id()}`) || (u as any).retreating?.()) continue;
        recalled.add(`boat${u.id()}`);
        intents.push({ type: "cancel_boat", unitID: u.id() });
      }
    }
    if (intents.length > 0) post({ t: "intents", tick: g.ticks(), intents });
    if (g.ticks() % 10 === 0) {
      post({
        t: "state",
        tick: g.ticks(),
        spawn: g.inSpawnPhase(),
        alive: me.isAlive(),
        tiles: me.numTilesOwned(),
        troops: Math.round(me.troops()),
        gold: Number(me.gold()),
        mirv: (bot as any).mirvSaving?.name?.() ?? null,
        keep: (bot as any).mirvSaving ? Math.round((bot as any).mirvReserve ?? 0) : 0,
      });
    }
  }

  /**
   * Runs `fn` (a bot tick) with every way it could change the game diverted
   * into a list: added executions, and the few direct Player / alliance
   * request calls the Nation AI makes. Relation tweaks are dropped (they are
   * AI bookkeeping a human client can't send).
   */
  function capture(g: Game, fn: () => void): Captured[] {
    const out: Captured[] = [];
    const ga = g as any;
    const P = PlayerImpl.prototype as any;
    const R = AllianceRequestImpl.prototype as any;
    const U = UnitImpl.prototype as any;
    const restoreShared = saveSharedAiState(g);
    const saved = {
      add: Object.prototype.hasOwnProperty.call(ga, "addExecution") ? ga.addExecution : undefined,
      ur: P.updateRelation,
      ae: P.addEmbargo,
      se: P.stopEmbargo,
      ba: P.breakAlliance,
      acc: R.accept,
      rej: R.reject,
      ws: U.updateWarshipState,
    };
    ga.addExecution = (...ex: unknown[]) => {
      for (const e of ex) out.push({ k: "exec", e });
    };
    P.updateRelation = function () {};
    P.addEmbargo = function (this: Player, other: Player) {
      out.push({ k: "embargo", from: this, target: other, action: "start" });
    };
    P.stopEmbargo = function (this: Player, other: Player) {
      out.push({ k: "embargo", from: this, target: other, action: "stop" });
    };
    P.breakAlliance = function (this: Player, alliance: any) {
      out.push({ k: "break", from: this, alliance });
    };
    R.accept = function () {
      out.push({ k: "accept", req: this });
    };
    R.reject = function () {
      out.push({ k: "reject", req: this });
    };
    // The Nation AI re-targets warships by writing their patrol tile directly.
    U.updateWarshipState = function (update: any) {
      if (update?.patrolTile !== undefined) out.push({ k: "patrol", unit: this, tile: update.patrolTile });
    };
    try {
      fn();
    } catch (e: any) {
      post({ t: "error", msg: `bot tick threw: ${e?.stack ?? e}` });
    } finally {
      if (saved.add !== undefined) ga.addExecution = saved.add;
      else delete ga.addExecution;
      P.updateRelation = saved.ur;
      P.addEmbargo = saved.ae;
      P.stopEmbargo = saved.se;
      P.breakAlliance = saved.ba;
      R.accept = saved.acc;
      R.reject = saved.rej;
      U.updateWarshipState = saved.ws;
      restoreShared();
    }
    return out;
  }

  /**
   * The user's rule: tribes (the small gray PlayerType.Bot players) are food,
   * not diplomacy partners or rivals. Whatever the bot decides, never ask them
   * for (or extend) an alliance, embargo them, mark them as a target, send
   * them emojis or break an alliance with them. If we are allied with one
   * anyway (accepted by hand, or from an older version), don't attack it
   * either: that would be a betrayal and the traitor debuff. Let the alliance
   * run out instead. Attacks and boats against other tribes still go through.
   * Same for everyone else: the bot never betrays (no alliance breaks, no
   * attacks or boats on any ally), whatever path inside the AI decides to.
   */
  const TRIBE_FIELD: Record<string, string> = {
    allianceRequest: "recipient",
    allianceExtension: "recipient",
    breakAlliance: "recipient",
    embargo: "targetID",
    targetPlayer: "target",
    emoji: "recipient",
  };
  const tribeDrops: Record<string, number> = {};
  function aimedAtTribe(g: Game, me: Player, i: Intent): boolean {
    let drop = false;
    let why = "aimed at a tribe (tribes are just food)";
    const field = TRIBE_FIELD[i.type];
    if (i.type === "breakAlliance") {
      drop = true;
      why = "(the bot never betrays)";
      // Except the hunt's prey: an alliance with him makes every attack a
      // no-op, and breaking it is the only way to make the strike land.
      if (hunt && huntAnchorId) {
        const prey = anchorPlayer(g);
        if (prey && i.recipient === prey.id()) drop = false;
      }
    } else if (field !== undefined) {
      if (i[field] === "AllPlayers") return false; // an emoji to everyone
      const p: any = g.players().find((x) => x.id() === i[field]);
      // Gone (dead) or a tribe: drop. Embargo "stop" on a dead player is moot too.
      drop = !p || p.type() === "BOT";
      // A renewal we already agreed to: the click is done, don't repeat it.
      if (!drop && i.type === "allianceExtension") {
        const a = me.allianceWith(p);
        drop = !a || a.agreedToExtend(me);
        why = "(already renewed)";
      }
    } else if (i.type === "attack" || i.type === "boat") {
      let p: any = null;
      if (i.type === "attack") p = i.targetID ? g.players().find((x) => x.id() === i.targetID) : null;
      else {
        const o: any = g.owner(i.dst);
        p = o?.isPlayer?.() ? o : null;
      }
      drop = !!p && me.isAlliedWith(p);
      // The hunt exists to kill the anchor. An alliance with him is a formality
      // to break, not a reason to hold fire — without this the pair rings, the
      // relay strikes, and every attack is dropped as "on an ally".
      if (drop && hunt && huntAnchorId) {
        const prey = anchorPlayer(g);
        if (prey && p.id() === prey.id()) drop = false;
      }
      if (drop && p.type() !== "BOT") why = "on an ally (the bot never betrays)";
      if (!drop && i.type === "boat" && p?.type() === "BOT" && me.sharesBorderWith(p)) {
        drop = true;
        why = "to a tribe we border by land (a land attack is faster)";
      }
    }
    if (!drop) return false;
    tribeDrops[i.type] = (tribeDrops[i.type] ?? 0) + 1;
    if (tribeDrops[i.type] === 1) log(`ignoring ${i.type} ${why}`);
    return true;
  }

  function translate(g: Game, me: Player, c: Captured): Intent | null {
    switch (c.k) {
      case "embargo":
        if (c.from !== me) return null;
        return { type: "embargo", targetID: c.target.id(), action: c.action };
      case "break":
        if (c.from !== me) return null;
        return { type: "breakAlliance", recipient: c.alliance.other(me).id() };
      case "accept":
        // Accepting = requesting back (AllianceRequestExecution accepts a
        // pending incoming request).
        if (c.req.recipient() !== me) return null;
        return { type: "allianceRequest", recipient: c.req.requestor().id() };
      case "reject":
        if (c.req.recipient() !== me) return null;
        return { type: "allianceReject", requestor: c.req.requestor().id() };
      case "patrol":
        if (c.unit.owner() !== me || !c.unit.isActive()) return null;
        return { type: "move_warship", unitIds: [c.unit.id()], tile: c.tile };
    }
    const e: any = c.e;
    if (e instanceof AttackExecution) {
      if (e["_owner"] !== me) {
        // Silent until now: an owner mismatch drops every attack and the hunt
        // looks like it never fires. Say it once, with both ids.
        if (!(translate as any).ownWarned) {
          (translate as any).ownWarned = true;
          log(`attack owner mismatch: exec ${String(e["_owner"]?.id?.() ?? "?")} vs me ${String(me?.id?.() ?? "?")}`);
        }
        return null;
      }
      // v0.35 clients drop an attack whose troops aren't a finite number (null
      // included), so a not-yet-sized send goes out with the engine's default.
      let troops = e["startTroops"];
      if (troops === null || troops === undefined) {
        const tid = e["_targetID"];
        const target = tid && g.hasPlayer(tid) ? g.player(tid) : g.terraNullius();
        troops = Math.min(me.troops(), g.config().attackAmount(me, target));
      }
      if (!Number.isFinite(troops)) return null;
      // Count the ones aimed at the prey: this is the only place that can tell
      // a hunt that is striking from one that is merely playing.
      if (hunt && huntAnchorId) {
        const tid = e["_targetID"];
        const prey = anchorPlayer(g);
        if (prey && tid === prey.id()) huntAtk++;
      }
      return { type: "attack", targetID: e["_targetID"] ?? null, troops: Math.max(0, troops) };
    }
    if (e instanceof TransportShipExecution) {
      if (e["attacker"] !== me) return null;
      if (!Number.isFinite(e["troops"])) return null;
      return { type: "boat", troops: Math.max(0, e["troops"]), dst: e["ref"] };
    }
    if (e instanceof ConstructionExecution) {
      if (e["player"] !== me) return null;
      const i: Intent = { type: "build_unit", unit: e["constructionType"], tile: e["tile"] };
      if (e["rocketDirectionUp"] !== undefined) i.rocketDirectionUp = e["rocketDirectionUp"];
      if (e["amount"] !== undefined) i.amount = e["amount"];
      return i;
    }
    if (e instanceof MoveWarshipExecution) {
      if (e["owner"] !== me || e["unitIds"].length === 0) return null;
      return { type: "move_warship", unitIds: [...e["unitIds"]], tile: e["position"] };
    }
    if (e instanceof TargetPlayerExecution) {
      if (e["requestor"] !== me) return null;
      return { type: "targetPlayer", target: e["targetID"] };
    }
    if (e instanceof SpawnExecution) {
      // The bot's own scored spawn has a tile; the Nation AI's random
      // spawn-phase "hops" don't, and are dropped.
      if (e["playerInfo"].id !== me.id() || e.tile === undefined) return null;
      spawnSent = true;
      if (hunt) {
        // Say whether this was the ring or the end-of-phase fallback: the two
        // look identical in the log, and a fallback ring lands anywhere.
        const a = (bot as any)?.focusAnchorTile?.();
        post({
          t: "spawned",
          tile: e.tile,
          anchor: a === undefined ? null : `${g.map().x(a)},${g.map().y(a)}`,
          target: `${g.map().x(e.tile)},${g.map().y(e.tile)}`,
        });
      }
      return { type: "spawn", tile: e.tile };
    }
    if (e instanceof AllianceExtensionExecution) {
      if (e["from"] !== me) return null;
      return { type: "allianceExtension", recipient: e["toID"] };
    }
    if (e instanceof AllianceRequestExecution) {
      if (e["requestor"] !== me) return null;
      return { type: "allianceRequest", recipient: e["recipientID"] };
    }
    if (e instanceof MirvExecution) {
      if (e["player"] !== me) return null;
      return { type: "build_unit", unit: UnitType.MIRV, tile: e["dst"] };
    }
    if (e instanceof NukeExecution) {
      if (e["player"] !== me) return null;
      return {
        type: "build_unit",
        unit: e["nukeType"],
        tile: e["dst"],
        rocketDirectionUp: e["rocketDirectionUp"],
      };
    }
    if (e instanceof UpgradeStructureExecution) {
      if (e["player"] !== me) return null;
      const u = g.unit(e["unitId"]);
      if (!u) return null;
      const i: Intent = { type: "upgrade_structure", unit: u.type(), unitId: e["unitId"] };
      if (e["amount"] !== undefined) i.amount = e["amount"];
      return i;
    }
    if (e instanceof EmojiExecution) {
      if (!emojis || e["requestor"] !== me) return null;
      return { type: "emoji", recipient: e["recipientID"], emoji: e["emoji"] };
    }
    if (e instanceof QuickChatExecution) {
      if (e["sender"] !== me) return null;
      return { type: "quick_chat", recipient: e["recipientID"], quickChatKey: e["quickChatKey"], target: e["target"] };
    }
    if (e instanceof DonateTroopsExecution) {
      if (e["sender"] !== me || !share) return null;
      return { type: "donate_troops", recipient: e["recipientID"], troops: e["troops"] ?? null };
    }
    if (e instanceof DonateGoldExecution) {
      if (e["sender"] !== me || !share) return null;
      const gold = e["gold"];
      return { type: "donate_gold", recipient: e["recipientID"], gold: gold === null || gold === undefined ? null : Number(gold) };
    }
    log(`dropped unsupported action ${e?.constructor?.name ?? typeof e}`);
    return null;
  }

  return function onMessage(m: any) {
    switch (m.t) {
      case "init":
        gameStartInfo = m.gameStartInfo;
        clientID = m.clientID;
        myName = String(gameStartInfo.players.find((p: any) => p.clientID === m.clientID)?.username ?? "");
        mapSource = m.mapSource ?? { files: m.map };
        turns.length = 0;
        inflight = [];
        posts = [];
        recalled.clear();
        spawnSent = false;
        mirror = new Mirror(post, mySmallID);
        start(m.snapshot, true).catch((e) => post({ t: "error", msg: `shadow init failed: ${e?.message ?? e}` }));
        break;
      case "turn":
        turns.push(m.turn);
        drain();
        break;
      case "real":
        // What the page's real engine reported (feed.ts); used by mirror mode.
        if (CAN_SNAPSHOT) break;
        mirror.push(m.list as FeedEntry[]);
        if (runner && !draining) mirror.sync(runner.game);
        drain();
        break;
      case "mirror":
        // Hashes differ and this engine can't resync: follow the real game.
        if (!CAN_SNAPSHOT && m.on) mirror.start(m.correct !== false);
        if (runner && !draining) mirror.sync(runner.game);
        drain();
        break;
      case "dropped":
        for (const i of m.intents ?? []) unflight(i);
        break;
      case "resync":
        start(m.snapshot, false).catch((e) =>
          post({ t: "error", msg: `resync failed: ${String(e?.stack ?? e?.message ?? e).slice(0, 300)}` }),
        );
        break;
      case "enable":
        enabled = !!m.on;
        const fresh = m.params !== undefined && JSON.stringify(m.params) !== paramsKey;
        if (fresh) {
          paramsKey = JSON.stringify(m.params);
          params = { ...AUTOPLAY_PARAMS, ...PLAY_TWEAKS, ...m.params };
        }
        if (typeof m.emojis === "boolean") emojis = m.emojis;
        if (typeof m.team === "boolean") team = m.team;
        if (typeof m.share === "boolean") share = m.share;
        if (typeof m.hunt === "boolean") hunt = m.hunt;
        if (typeof m.huntAnchor === "string") huntAnchor = m.huntAnchor;
        if (typeof m.huntStrike === "number") {
          huntStrike = m.huntStrike;
          if (bot) (bot as any).params.strikeAt = huntStrike;
        }
        if (typeof m.huntSlot === "number") huntSlot = m.huntSlot;
        if (typeof m.huntIds === "string") huntIds = m.huntIds;
        if (typeof m.huntLead === "number") huntLead = Math.max(1, Math.min(150, m.huntLead));
        if (typeof m.troll === "boolean") troll = m.troll;
        if (typeof m.trollKey === "string" && m.trollKey) trollKey = m.trollKey;
        if (typeof m.trollEmoji === "number") trollEmoji = m.trollEmoji;
        params = { ...params, ...switchParams() };
        if (bot) Object.assign((bot as any).params, switchParams(), huntParams()); // live switch
        if (fresh) bot = null; // re-create with the new params
        break;
    }
  };
}

/** Worker entry: wire the shadow to the worker's message port. */
export function runInWorker(scope: any) {
  const handle = createShadow((msg, transfer) => scope.postMessage(msg, transfer ?? []));
  scope.addEventListener("message", (e: MessageEvent) => handle(e.data));
}

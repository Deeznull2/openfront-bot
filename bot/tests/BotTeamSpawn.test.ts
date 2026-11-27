import {
  GameType,
  Nation,
  PlayerInfo,
  PlayerType,
} from "@openfront/engine-api/game/GameTypes";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import {
  BotExecution,
  DEFAULT_PARAMS,
} from "@openfront/engine/execution/bot/BotExecution";
import { SpawnExecution } from "@openfront/engine/execution/SpawnExecution";
import { SpawnTimerExecution } from "@openfront/engine/execution/SpawnTimerExecution";
import { Game } from "@openfront/engine/game/Game";
import { describe, expect, test } from "vitest";
import { playerInfo, setup } from "./util/Setup";
import { UseRealAttackLogic } from "./util/TestConfig";

// teamSpawn/teamSlot/teamAnchor: four bots ring the anchor's spawn tile in the
// last second of the spawn phase. Two radius-4 spawn blobs at centre distance 7
// overlap by one tile (Util.ts:20-28), so every bot borders the anchor at tick 0.
//
// Fixture traps, all of which make the test pass without testing anything:
// setup() defaults to Singleplayer (100 spawn ticks, tick 190 never arrives)
// and to autoEndSpawnPhase (the phase is over before the first tick).

const PREY = { x: 100, y: 100 };
const SLOTS = [0, 1, 2, 3];

type Rig = {
  game: Game;
  bots: BotExecution[];
  prey: PlayerInfo;
  tickTo: (n: number) => void;
  spawns: { tick: number; id: string }[];
  attacks: { tick: number; from: string; to: string | null }[];
};

async function rig(
  opts: {
    teamSpawn?: number;
    hot?: { x: number; y: number };
    preySpawns?: { tick: number; at: { x: number; y: number } }[];
  } = {},
): Promise<Rig> {
  const prey = playerInfo("prey", PlayerType.Human);
  const infos = SLOTS.map((i) => playerInfo(`b${i}`, PlayerType.Human));
  const game = await setup(
    "big_plains",
    { gameType: GameType.Public },
    [prey, ...infos],
    undefined,
    UseRealAttackLogic,
    false,
  );
  game.addExecution(new SpawnTimerExecution());
  const ids = infos.map((p) => p.id);
  const bots = SLOTS.map((slot) => {
    const e = new BotExecution(`g-${slot}`, new Nation(undefined, infos[slot]), {
      ...DEFAULT_PARAMS,
      teamSpawn: opts.teamSpawn ?? 1,
      teamSlot: slot,
      teamAnchor: "prey",
      teamIds: ids.join(","),
      focus: 1,
      teamHot: opts.hot ? game.ref(opts.hot.x, opts.hot.y) : 0,
    });
    game.addExecution(e);
    return e;
  });

  const spawns: { tick: number; id: string }[] = [];
  const attacks: { tick: number; from: string; to: string | null }[] = [];
  let now = 0;
  const add = game.addExecution.bind(game);
  (game as any).addExecution = (...es: any[]) => {
    for (const e of es) {
      if (e instanceof SpawnExecution) spawns.push({ tick: game.ticks(), id: (e as any).playerInfo.id });
      if (e instanceof AttackExecution) {
        attacks.push({ tick: game.ticks(), from: (e as any)._owner.id(), to: e.targetID() });
      }
    }
    return add(...es);
  };

  const schedule = new Map<number, { x: number; y: number }>();
  for (const s of opts.preySpawns ?? [{ tick: 5, at: PREY }]) schedule.set(s.tick, s.at);
  const tickTo = (n: number) => {
    while (now < n) {
      now++;
      const at = schedule.get(now);
      if (at) game.addExecution(new SpawnExecution("g", prey, game.ref(at.x, at.y)));
      game.executeNextTick();
    }
  };
  return { game, bots, prey, tickTo, spawns, attacks };
}

/** Distance between two spawn tiles, in tiles. */
function dist(game: Game, a: number, b: number): number {
  const map = game.map();
  return Math.sqrt((map.x(a) - map.x(b)) ** 2 + (map.y(a) - map.y(b)) ** 2);
}

describe("team ring spawn", () => {
  test("the four bots ring the anchor and each borders it", async () => {
    const { game, bots, tickTo } = await rig();
    tickTo(200);

    const prey = game.player("prey");
    const centre = prey.spawnTile();
    expect(centre).toBeDefined();

    const tiles = bots.map((b) => b.spawnTile);
    expect(tiles.every((t) => t !== null && t !== undefined)).toBe(true);
    expect(new Set(tiles).size).toBe(4);

    for (const [i, t] of tiles.entries()) {
      expect(game.map().isLand(t!)).toBe(true);
      expect(dist(game, centre!, t!)).toBeLessThanOrEqual(12);
      expect(game.player(`b${i}`).sharesBorderWith(prey)).toBe(true);
    }
  });

  test("the burst runs in the last second of the phase and stops there", async () => {
    const { game, spawns, tickTo } = await rig();
    tickTo(230);

    const end = game.config().numSpawnPhaseTurns();
    const ring = spawns.filter((s) => s.id !== "prey");
    expect(ring.length).toBeGreaterThan(0);
    expect(Math.min(...ring.map((s) => s.tick))).toBe(end - 10);
    expect(Math.max(...ring.map((s) => s.tick))).toBeLessThanOrEqual(end);
    expect(game.inSpawnPhase()).toBe(false);
  });

  test("a re-roll before the deadline moves the ring", async () => {
    const { game, bots, tickTo } = await rig({
      preySpawns: [
        { tick: 5, at: { x: 60, y: 60 } },
        { tick: 150, at: { x: 140, y: 140 } },
      ],
    });
    tickTo(200);
    const centre = game.player("prey").spawnTile()!;
    // The two placements are 113 tiles apart: a ring left on the first one
    // would be nowhere near this tile.
    for (const b of bots) expect(dist(game, centre, b.spawnTile!)).toBeLessThanOrEqual(12);
  });

  test("a placement inside the burst window is followed", async () => {
    // The target places at 195, five ticks before the phase ends: the bots are
    // already out and must move onto the new tile, not stay on the old one.
    const { game, bots, tickTo } = await rig({
      preySpawns: [
        { tick: 5, at: { x: 60, y: 60 } },
        { tick: 195, at: { x: 140, y: 140 } },
      ],
    });
    tickTo(200);
    const centre = game.player("prey").spawnTile()!;
    for (const b of bots) expect(dist(game, centre, b.spawnTile!)).toBeLessThanOrEqual(12);
  });

  test("an anchor that never spawns rings the learned hot spot", async () => {
    // Plan B: teamHot is the learned spawn spot for the map. With no anchor
    // tile the bots must ring it, not scatter.
    const hot = { x: 40, y: 160 };
    const { game, bots, tickTo } = await rig({ preySpawns: [], hot });
    tickTo(200);
    const ref = game.ref(hot.x, hot.y);
    for (const b of bots) expect(dist(game, ref, b.spawnTile!)).toBeLessThanOrEqual(12);
  });

  test("an anchor that never spawns falls back to chooseSpawn", async () => {
    const { game, bots, tickTo } = await rig({ preySpawns: [] });
    tickTo(200);
    for (const b of bots) expect(b.spawnTile).not.toBeNull();
    expect(game.player("prey").spawnTile()).toBeUndefined();
  });

  test("a target that breaks contact gets a directional advance", async () => {
    // The prey teleports far away after the phase: no shared border, so the
    // bots must push neutral land from their nearest border tile (a neutral
    // attack carrying a sourceTile), not spread evenly.
    const { game, tickTo } = await rig();
    tickTo(200);
    game.addExecution(new SpawnExecution("g", playerInfo("prey", PlayerType.Human), game.ref(180, 180)));
    const add = game.addExecution.bind(game);
    const neutral: any[] = [];
    (game as any).addExecution = (...es: any[]) => {
      for (const e of es) if (e instanceof AttackExecution && e.targetID() === null) neutral.push(e);
      return add(...es);
    };
    tickTo(420);
    expect(neutral.length).toBeGreaterThan(0);
    expect(neutral.some((e) => (e as any).sourceTile !== null)).toBe(true);
  });

  test("no bot attacks another bot", async () => {
    const { attacks, tickTo } = await rig();
    tickTo(2000);
    const team = new Set(SLOTS.map((i) => `b${i}`));
    const friendly = attacks.filter((a) => team.has(a.from) && a.to !== null && team.has(a.to));
    expect(friendly).toEqual([]);
  });

  test("the anchor is dead within four minutes of the phase ending", async () => {
    const { game, tickTo } = await rig();
    tickTo(200);
    const prey = game.player("prey");
    let t = 200;
    while (prey.isAlive() && t < 200 + 2400) {
      tickTo(++t);
    }
    expect(prey.isAlive()).toBe(false);
  });
  test("teamSpawn 0 ignores the anchor and uses chooseSpawn", async () => {
    const { game, bots, tickTo } = await rig({ teamSpawn: 0 });
    tickTo(200);
    const centre = game.player("prey").spawnTile()!;
    const far = bots.filter((b) => b.spawnTile !== null && dist(game, centre, b.spawnTile) > 12);
    expect(far.length).toBeGreaterThan(0);
  });
});

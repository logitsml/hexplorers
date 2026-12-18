// Five- and six-player games: 30-hex classic island, scaled supplies and deck, Paired Players
// turns, scaled maps and expansions, redaction/noninterference, online rooms, clocks, replays
// and OG cards.

import { describe, expect, it, vi } from 'vitest';
vi.mock('../src/app/session', () => ({ session: {} }));
vi.mock('../src/app/viewMode', () => ({}));
import {
  Rng,
  applyAction,
  createGame,
  dealBoard,
  emptyCards,
  isLand,
  isPairedTurn,
  legalActions,
  pairedPartner,
  totalVictoryPoints,
  victoryTarget,
  withBoard,
  type GameState,
  type ModuleId,
} from '../src/engine';
import { botDecide, createBotMemory } from '../src/engine/ai';
import { buildBoard } from '../src/engine/board';
import { DEV_DECK_56, RESOURCE_SUPPLY_56 } from '../src/engine/constants';
import { MAX_LAND, blankMap, fillTerrain, normalize, placeHarbours } from '../src/engine/maps/custom';
import { missingFeatures } from '../src/engine/maps/features';
import { islandBreaches } from '../src/engine/maps/island';
import { WAGONS_56, wagonSupply } from '../src/engine/modules/caravans/trains';
import { TOKEN_COUNTS_56 } from '../src/engine/modules/fisheries/types';
import { COMMODITY_SUPPLY_56 } from '../src/engine/modules/guilds/rules';
import { RAIDERS_56, raiderSupply } from '../src/engine/modules/invasion/raids';
import { DEFAULT_POLLUTION_LIMIT_56, FOUNDRIES_56, OIL_SUPPLY_56, foundryLimit, oilSupply, pollutionLimit } from '../src/engine/modules/oil/rules';
import { mixOf, type Expansion } from '../src/engine/presets';
import { cloneState } from '../src/engine/reducer';
import { KEYLESS_DRAW } from '../src/engine/ctx';
import { eventsFor, type Viewer } from '../src/engine/visibility';
import { canonical, inflateView, viewHash, wireView } from '../src/engine/wire';
import { LocalHost, type HostClock } from '../src/game/host';
import { validSave } from '../src/game/save';
import { AFK_EXPIRIES, TIMERS, type RoomInfo, type ServerMsg } from '../src/net/protocol';
import { parseClientFrame } from '../src/net/schema';
import { checkReplay, validRecord } from '../src/online/replay';
import { offerAgain, owedKey } from '../src/online/table';
import { devGroups, devReason } from '../src/ui/Hud';
import { resultsCard, roomInviteCard, type CardSeat } from '../server/lib/og';
import { emptyClocks, nextClocks, owed } from '../server/room/clock';
import { DEFAULT_SETTINGS, applySettings } from '../server/room/settings';
import { Table } from '../server/room/table';
import { World, play, serverState, serverView, startTable, type FakeSocket } from './server/harness';
import { cardsInPlay, runBotGame, runFuzzGame, setups } from './sim-harness';

const LAND_MAPS = ['classic', 'longIsle', 'isthmus', 'horseshoe', 'wild'] as const;
const SEA_MAPS = ['archipelago', 'strait', 'twinIsles', 'fogBank', 'lostSea', 'allHands'] as const;
const SHAPED: Expansion[] = ['invasion', 'rivers', 'caravans', 'fisheries', 'oil'];

const STILL_CLOCK: HostClock = { now: () => 0, setTimeout: () => 0, clearTimeout: () => {} };

function finishSetup(s: GameState): GameState {
  let cur = s;
  while (cur.phase === 'setupSettlement' || cur.phase === 'setupRoad') {
    const acts = legalActions(cur, cur.currentPlayer);
    const res = applyAction(cur, cur.currentPlayer, acts[0]);
    if (!res.ok) throw new Error(res.error);
    cur = res.state;
  }
  return cur;
}

function advanceToMain(s: GameState): GameState {
  let cur = s;
  if (cur.phase === 'roll') {
    const r = applyAction(cur, cur.currentPlayer, { type: 'rollDice' });
    if (!r.ok) throw new Error(r.error);
    cur = r.state;
  }
  while (cur.phase !== 'main' && cur.phase !== 'gameOver') {
    const top = cur.pending.at(-1);
    const actor = top
      ? top.players[0]
      : cur.phase === 'discard'
        ? Number(Object.keys(cur.pendingDiscards)[0])
        : cur.currentPlayer;
    const acts = legalActions(cur, actor);
    const r = applyAction(cur, actor, acts[0]);
    if (!r.ok) throw new Error(r.error);
    cur = r.state;
  }
  return cur;
}

describe('5–6 player maps, geography and scaled supplies', () => {
  it('deals a valid 30-hex classic base board with 24 resources, 34 dev cards and 11 harbours', () => {
    for (const players of [5, 6] as const) {
      const { state } = createGame(setups(players), { seed: 42, layout: 'random' });
      expect(state.players).toHaveLength(players);
      expect(state.board.hexes).toHaveLength(30);
      expect(state.board.hexes.filter((h) => h.terrain === 'desert')).toHaveLength(2);
      expect(state.board.hexes.filter((h) => h.numbers.length === 1)).toHaveLength(28);
      expect(state.board.ports).toHaveLength(11);
      expect(state.bank.brick).toBe(RESOURCE_SUPPLY_56);
      expect(state.bank.wood).toBe(RESOURCE_SUPPLY_56);
      expect(state.bank.wool).toBe(RESOURCE_SUPPLY_56);
      expect(state.bank.wheat).toBe(RESOURCE_SUPPLY_56);
      expect(state.bank.ore).toBe(RESOURCE_SUPPLY_56);
      const wantDev = Object.values(DEV_DECK_56).reduce((a, b) => a + b, 0);
      expect(state.devDeck).toHaveLength(wantDev);
      // No two harbours share a corner.
      const corners = new Set<number>();
      for (const p of state.board.ports) {
        for (const v of p.vertices) {
          expect(corners.has(v)).toBe(false);
          corners.add(v);
        }
      }
      // No two red numbers touch.
      for (const h of state.board.hexes) {
        if (!h.numbers.some((n) => n === 6 || n === 8)) continue;
        for (const n of h.neighbors) {
          expect(state.board.hexes[n].numbers.some((x) => x === 6 || x === 8)).toBe(false);
        }
      }
    }
  });

  it('scales every expansion’s supply for 5 and 6 players', () => {
    const all = mixOf(['sea', 'guilds', 'invasion', 'rivers', 'caravans', 'fisheries', 'oil'], 'allHands');
    const opts = withBoard(6, { seed: 7, modules: all.modules, map: all.map, knobs: all.knobs, victoryPoints: all.target });
    const { state } = createGame(setups(6), opts);
    expect(state.bank.paper).toBe(COMMODITY_SUPPLY_56);
    expect(state.bank.cloth).toBe(COMMODITY_SUPPLY_56);
    expect(state.bank.silver).toBe(COMMODITY_SUPPLY_56);
    expect(raiderSupply(state)).toBe(RAIDERS_56);
    expect(state.ext.invasion!.supply + state.ext.invasion!.raiders.reduce((a, b) => a + b, 0)).toBe(RAIDERS_56);
    expect(wagonSupply(state)).toBe(WAGONS_56);
    expect(state.ext.caravans!.supply).toBe(WAGONS_56);
    const fishTotal = TOKEN_COUNTS_56[1] + TOKEN_COUNTS_56[2] + TOKEN_COUNTS_56[3] + 1;
    expect(state.ext.fisheries!.supply).toHaveLength(fishTotal);
    expect(oilSupply(state)).toBe(OIL_SUPPLY_56);
    expect(state.bank.oil).toBe(OIL_SUPPLY_56);
    expect(foundryLimit(state)).toBe(FOUNDRIES_56);
    expect(pollutionLimit(state)).toBe(DEFAULT_POLLUTION_LIMIT_56);
  });

  it('rejects beginner layout for 5 and 6 players', () => {
    expect(() => createGame(setups(5), { seed: 1, layout: 'beginner' })).toThrow();
    expect(() => createGame(setups(6), { seed: 1, layout: 'beginner' })).toThrow();
  });

  for (const map of [...LAND_MAPS, ...SEA_MAPS]) {
    it(`keeps every home island rule on ${map} for 5 and 6 players with all map-shaping expansions`, () => {
      const sea = (SEA_MAPS as readonly string[]).includes(map);
      const exps: Expansion[] = sea ? ['sea', ...SHAPED] : SHAPED;
      const mix = mixOf(exps, sea ? map : undefined);
      const mods: ModuleId[] = mix.modules;
      for (const players of [5, 6] as const) {
        for (let seed = 1; seed <= 8; seed++) {
          const spec = dealBoard(players, { seed, map, modules: mods, knobs: mix.knobs });
          const land = spec.hexes.filter((h) => isLand(h.terrain)).length;
          expect(land, `${map} p${players} s${seed} land`).toBeLessThanOrEqual(MAX_LAND);
          expect(islandBreaches(spec, mods), `${map} p${players} s${seed} breaches`).toEqual([]);
          expect(missingFeatures(buildBoard(spec), mods), `${map} p${players} s${seed} features`).toEqual([]);
        }
      }
    }, 30_000);
  }
});

describe('Paired Players Turn rules, victory deferral and noninterference', () => {
  it('opens a build-only paired turn for the opposite seat (+2 in 5p, +3 in 6p), allows building/supply trade, and refuses domestic trades and dev plays', () => {
    for (const players of [5, 6] as const) {
      let s = advanceToMain(finishSetup(createGame(setups(players), { seed: 10, layout: 'random' }).state));
      const p0 = s.currentPlayer;
      const partner = pairedPartner(p0, players);
      expect(partner).toBe((p0 + Math.floor(players / 2)) % players);
      // Give partner resources and a playable knight so we verify both allowed and forbidden actions.
      s = cloneState(s);
      s.players[partner].hand = { ...emptyCards(), brick: 4, wood: 2, wool: 1, wheat: 2, ore: 3 };
      s.players[partner].devCards.push({ type: 'knight', boughtTurn: 0 });

      const r = applyAction(s, p0, { type: 'endTurn' });
      if (!r.ok) throw new Error(r.error);
      s = r.state;
      expect(isPairedTurn(s)).toBe(true);
      expect(s.currentPlayer).toBe(partner);
      expect(s.pairedFrom).toBe(p0);
      expect(r.events.some((e) => e.type === 'pairedTurnStarted' && e.player === partner && e.from === p0)).toBe(true);

      const acts = legalActions(s, partner);
      expect(acts.some((a) => a.type === 'endTurn')).toBe(true);
      expect(acts.some((a) => a.type === 'buildRoad' || a.type === 'buildCity' || a.type === 'buyDevCard' || a.type === 'bankTrade')).toBe(true);
      expect(acts.some((a) => a.type === 'playKnight')).toBe(false);

      // Disallowed actions are refused by applyAction too.
      expect(
        applyAction(s, partner, {
          type: 'offerTrade',
          give: { ...emptyCards(), brick: 1 },
          get: { ...emptyCards(), wood: 1 },
        }).ok,
      ).toBe(false);
      expect(applyAction(s, partner, { type: 'playKnight' }).ok).toBe(false);

      // Allowed actions (supply trade and buying a dev card) succeed during the paired turn.
      const bank = applyAction(s, partner, { type: 'bankTrade', give: 'brick', get: 'wood', times: 1 });
      if (!bank.ok) throw new Error(bank.error);
      const buy = applyAction(bank.state, partner, { type: 'buyDevCard' });
      if (!buy.ok) throw new Error(buy.error);

      // Ending the paired turn advances to p0 + 1.
      const end = applyAction(buy.state, partner, { type: 'endTurn' });
      if (!end.ok) throw new Error(end.error);
      expect(isPairedTurn(end.state)).toBe(false);
      expect(end.state.currentPlayer).toBe((p0 + 1) % players);
      expect(end.events.some((e) => e.type === 'pairedTurnEnded' && e.player === partner)).toBe(true);
    }
  });

  it('defers a win reached during a paired build turn until the partner’s own full turn begins', () => {
    let s = advanceToMain(finishSetup(createGame(setups(6), { seed: 12, layout: 'random' }).state));
    const p0 = s.currentPlayer;
    const partner = pairedPartner(p0, 6);
    const target = victoryTarget(s, partner);
    s = cloneState(s);
    // Bring partner to target - 1 VP with secret VP cards and give them resources to upgrade a settlement to a city.
    const have = totalVictoryPoints(s, partner);
    for (let i = have; i < target - 1; i++) s.players[partner].devCards.push({ type: 'victoryPoint', boughtTurn: 0 });
    s.players[partner].hand = { ...emptyCards(), wheat: 2, ore: 3 };
    // Empty every intervening seat between p0 and partner so we can step cleanly to partner's own turn.
    for (const p of s.players) if (p.id !== partner) p.hand = emptyCards();

    const opened = applyAction(s, p0, { type: 'endTurn' });
    if (!opened.ok) throw new Error(opened.error);
    s = opened.state;
    expect(isPairedTurn(s)).toBe(true);
    expect(s.currentPlayer).toBe(partner);

    const cityAct = legalActions(s, partner).find((a) => a.type === 'buildCity')!;
    expect(cityAct).toBeDefined();
    const built = applyAction(s, partner, cityAct);
    if (!built.ok) throw new Error(built.error);
    s = built.state;
    // Reached the target on a paired turn: must NOT win yet.
    expect(totalVictoryPoints(s, partner)).toBeGreaterThanOrEqual(target);
    expect(s.phase).toBe('main');
    expect(s.winner).toBeNull();

    const closed = applyAction(s, partner, { type: 'endTurn' });
    if (!closed.ok) throw new Error(closed.error);
    s = closed.state;
    expect(s.phase).toBe('roll');
    expect(s.winner).toBeNull();
    expect(s.currentPlayer).toBe((p0 + 1) % 6);

    // Step turns forward until partner's own full turn starts; they win on arrival.
    let guard = 0;
    while (s.phase !== 'gameOver' && guard++ < 40) {
      if (s.phase === 'roll') {
        const r = applyAction(s, s.currentPlayer, { type: 'rollDice' });
        if (!r.ok) throw new Error(r.error);
        s = r.state;
      } else if (s.phase === 'main') {
        const r = applyAction(s, s.currentPlayer, { type: 'endTurn' });
        if (!r.ok) throw new Error(r.error);
        s = r.state;
      } else {
        s = advanceToMain(s);
      }
    }
    expect(s.phase).toBe('gameOver');
    expect(s.winner).toBe(partner);
  });

  it('auto-skips an empty-handed partner using only public state and never leaks secret hand contents', () => {
    const base = advanceToMain(finishSetup(createGame(setups(6), { seed: 25, layout: 'random' }).state));
    const p0 = base.currentPlayer;
    const partner = pairedPartner(p0, 6);

    // 1. Empty-handed partner with no coins is skipped cleanly straight to (p0 + 1) % 6.
    const empty = cloneState(base);
    empty.players[partner].hand = emptyCards();
    empty.players[partner].coins = 0;
    const skipped = applyAction(empty, p0, { type: 'endTurn' });
    if (!skipped.ok) throw new Error(skipped.error);
    expect(isPairedTurn(skipped.state)).toBe(false);
    expect(skipped.state.currentPlayer).toBe((p0 + 1) % 6);

    // 2. Noninterference: two worlds with identical public hand count (2 cards) for the partner —
    //    one affordable (1 brick + 1 wood for a road) and one unaffordable (2 ore) — must yield
    //    identical public views and events for every non-partner viewer when p0 ends their turn.
    const wA = cloneState(base);
    const wB = cloneState(base);
    wA.players[partner].hand = { ...emptyCards(), brick: 1, wood: 1 };
    wB.players[partner].hand = { ...emptyCards(), ore: 2 };
    const rA = applyAction(wA, p0, { type: 'endTurn' });
    const rB = applyAction(wB, p0, { type: 'endTurn' });
    if (!rA.ok || !rB.ok) throw new Error('endTurn failed');
    expect(isPairedTurn(rA.state)).toBe(true);
    expect(isPairedTurn(rB.state)).toBe(true);
    const viewers: Viewer[] = [0, 1, 2, 3, 4, 5, null].filter((v) => v !== partner);
    for (const v of viewers) {
      expect(canonical(wireView(rA.state, v))).toBe(canonical(wireView(rB.state, v)));
      expect(canonical(eventsFor(rA.events, v))).toBe(canonical(eventsFor(rB.events, v)));
    }
  });

  it('refuses ship movement, Invasion castle recruits and fish spending during paired turns', () => {
    const mix = mixOf(['sea', 'invasion', 'fisheries'], 'archipelago');
    let s = advanceToMain(
      finishSetup(createGame(setups(5), withBoard(5, { seed: 3, modules: mix.modules, map: mix.map, knobs: mix.knobs, victoryPoints: mix.target })).state),
    );
    const p0 = s.currentPlayer;
    const partner = pairedPartner(p0, 5);
    s = cloneState(s);
    s.players[partner].hand = { ...emptyCards(), brick: 2, wood: 2, wool: 2, wheat: 2, ore: 2 };
    s.ext.fisheries!.tokens[partner] = [3, 3];
    const opened = applyAction(s, p0, { type: 'endTurn' });
    if (!opened.ok) throw new Error(opened.error);
    const acts = legalActions(opened.state, partner);
    expect(acts.some((a) => a.type === 'sea/moveShip')).toBe(false);
    expect(acts.some((a) => a.type === 'garrisons/recruit')).toBe(false);
    expect(acts.some((a) => a.type.startsWith('fisheries/'))).toBe(false);
  });
});

describe('5–6 player full bot games, deterministic replay and fuzzing', () => {
  it('completes base 5p (with legal cross-check) and 6p bot games cleanly', { timeout: 60_000 }, () => {
    const r5 = runBotGame({
      seed: 101,
      players: 5,
      layout: 'random',
      difficulties: ['normal', 'hard', 'easy', 'normal', 'hard'],
      crossCheckLegal: true,
    });
    expect(r5.winner).not.toBeNull();
    expect(r5.fallbacks).toBe(0);

    const r6 = runBotGame({
      seed: 102,
      players: 6,
      layout: 'random',
      difficulties: ['hard', 'normal', 'easy', 'hard', 'normal', 'normal'],
    });
    expect(r6.winner).not.toBeNull();
    expect(r6.fallbacks).toBe(0);
  });

  it('completes 5–6p expansion mixes (Sea, Guilds, Invasion, Rivers+Caravans+Fisheries, Oil, All Hands)', { timeout: 180_000 }, () => {
    const cases: { label: string; players: 5 | 6; exps: Expansion[]; map?: string; seed: number }[] = [
      { label: 'sea6', players: 6, exps: ['sea'], map: 'archipelago', seed: 201 },
      { label: 'guilds6', players: 6, exps: ['guilds'], seed: 202 },
      { label: 'invasion5', players: 5, exps: ['invasion'], seed: 203 },
      { label: 'rcf6', players: 6, exps: ['rivers', 'caravans', 'fisheries'], seed: 204 },
      { label: 'oil6', players: 6, exps: ['oil'], seed: 205 },
      { label: 'allHands5', players: 5, exps: ['sea', 'guilds', 'invasion', 'rivers', 'caravans', 'fisheries', 'oil'], map: 'allHands', seed: 206 },
      { label: 'allHands6', players: 6, exps: ['sea', 'guilds', 'invasion', 'rivers', 'caravans', 'fisheries', 'oil'], map: 'allHands', seed: 207 },
    ];
    for (const c of cases) {
      const mix = mixOf(c.exps, c.map);
      const r = runBotGame({
        seed: c.seed,
        players: c.players,
        layout: 'random',
        options: { modules: mix.modules, map: mix.map === 'classic' ? undefined : mix.map, knobs: mix.knobs, victoryPoints: mix.target },
        supply: c.exps.includes('oil') ? (s) => ({ oil: cardsInPlay(s).oil }) : undefined,
        difficulties: Array.from({ length: c.players }, (_, i) => (i % 3 === 0 ? 'hard' : i % 3 === 1 ? 'normal' : 'easy')),
        maxTurns: 750,
      });
      expect(r.fallbacks, c.label).toBe(0);
      expect(r.actions, c.label).toBeGreaterThan(40);
    }
  });

  it('replays a full 6-player log deterministically through LocalHost', { timeout: 30_000 }, () => {
    const seats = setups(6).map((s) => ({ ...s, difficulty: 'normal' as const }));
    const opts = withBoard(6, { seed: 303, layout: 'random' });
    const host = new LocalHost(seats, opts, STILL_CLOCK);
    let steps = 0;
    while (host.state.phase !== 'gameOver' && steps++ < 5000) {
      const next = host.nextBotAction();
      if (!next) break;
      host.submitBot(next);
    }
    expect(host.state.phase).toBe('gameOver');
    let replayed = createGame(seats, opts).state;
    for (const { actor, action } of host.history) {
      const res = applyAction(replayed, actor, action);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      replayed = res.state;
    }
    expect(replayed.phase).toBe('gameOver');
    expect(replayed.winner).toBe(host.state.winner);
    expect(viewHash(wireView(replayed, null))).toBe(viewHash(wireView(host.state, null)));
  });

  it('passes random legal-action fuzzing with verifyAll on 5p base and 6p modular mix', { timeout: 60_000 }, () => {
    const base5 = runFuzzGame(401, 5, 'random', 180, true);
    expect(base5.steps).toBeGreaterThan(100);
    expect(base5.checkedActions).toBeGreaterThan(200);

    const mix = mixOf(['sea', 'guilds', 'caravans', 'oil'], 'archipelago');
    const mod6 = runFuzzGame(
      402,
      6,
      'random',
      140,
      true,
      { modules: mix.modules, map: mix.map, knobs: mix.knobs, victoryPoints: mix.target },
      (s) => ({ oil: cardsInPlay(s).oil }),
    );
    expect(mod6.steps).toBeGreaterThan(80);
    expect(mod6.checkedActions).toBeGreaterThan(150);
  });
});

describe('6-player redaction and WireView pre-check fidelity', () => {
  it('every seat’s legalActions on its inflated redacted view matches server legalActions and applies cleanly (including every paired build turn)', { timeout: 60_000 }, () => {
    const mix = mixOf(['sea', 'guilds', 'fisheries', 'oil'], 'archipelago');
    const opts = withBoard(6, { seed: 505, modules: mix.modules, map: mix.map, knobs: mix.knobs, victoryPoints: mix.target });
    let s = createGame(setups(6), opts).state;
    const mem = s.players.map(() => createBotMemory());
    let pairedChecked = 0;
    let totalChecked = 0;

    for (let step = 0; step < 500 && s.phase !== 'gameOver'; step++) {
      const checkNow = isPairedTurn(s) || step % 7 === 0 || s.pending.length > 0;
      if (checkNow) {
        if (isPairedTurn(s)) pairedChecked++;
        for (const p of s.players) {
          const inflated = inflateView(wireView(s, p.id), p.id);
          const realActs = legalActions(s, p.id);
          const viewActs = legalActions(inflated, p.id);
          expect(viewActs.map((a) => canonical(a)).sort(), `seq ${s.seq} seat ${p.id} phase ${s.phase}`).toEqual(
            realActs.map((a) => canonical(a)).sort(),
          );
          for (const a of viewActs) {
            if (a.type === 'acceptTrade') continue; // RemoteHost uses trade.readiness for partner's redacted hand.
            const res = applyAction(inflated, p.id, a);
            expect(res.ok || res.error === KEYLESS_DRAW, `pre-check failed seq ${s.seq} seat ${p.id} ${JSON.stringify(a)}: ${!res.ok ? res.error : ''}`).toBe(true);
            totalChecked++;
          }
        }
      }
      // Step forward with bots (respecting targeted trade recipients).
      const actor =
        s.pending.at(-1)?.players[0] ??
        (s.phase === 'discard'
          ? Number(Object.keys(s.pendingDiscards)[0])
          : s.trade
            ? s.players.find(
                (p) =>
                  p.id !== s.trade!.proposer &&
                  (s.trade!.to.length === 0 || s.trade!.to.includes(p.id)) &&
                  s.trade!.responses[p.id] === undefined &&
                  s.trade!.counters[p.id] === undefined,
              )?.id ?? s.currentPlayer
            : s.currentPlayer);
      const a = botDecide(s, actor, mem[actor], 'normal');
      if (!a) throw new Error(`bot step ${step}: no decision for actor ${actor}`);
      const r = applyAction(s, actor, a);
      if (!r.ok) throw new Error(`bot step ${step}: ${r.error}`);
      s = r.state;
    }
    expect(pairedChecked).toBeGreaterThan(5);
    expect(totalChecked).toBeGreaterThan(200);
  });
});

describe('5–6 player online protocol, Harbour, clocks, replays and OG cards', () => {
  const last = <T extends ServerMsg['t']>(s: FakeSocket, t: T) => s.inbox.filter((m) => m.t === t).at(-1) as Extract<ServerMsg, { t: T }> | undefined;
  const roomOf = (s: FakeSocket) => (last(s, 'room')?.room ?? last(s, 'welcome')?.room) as RoomInfo;
  const errorsOf = (s: FakeSocket) => s.inbox.filter((m) => m.t === 'error').map((m) => (m as Extract<ServerMsg, { t: 'error' }>).code);

  it('validates 5–6 seat settings, 5 trade recipients, and 24-card supply quantities in the wire schema', () => {
    expect(parseClientFrame(JSON.stringify({ t: 'settings', settings: { seats: 5 } })).ok).toBe(true);
    expect(parseClientFrame(JSON.stringify({ t: 'settings', settings: { seats: 6 } })).ok).toBe(true);
    expect(parseClientFrame(JSON.stringify({ t: 'settings', settings: { seats: 7 } })).ok).toBe(false);

    const fiveRecipients = {
      t: 'act',
      n: 1,
      at: 0,
      a: { type: 'offerTrade', give: { ...emptyCards(), brick: 1 }, get: { ...emptyCards(), wood: 1 }, to: [1, 2, 3, 4, 5] },
    };
    expect(parseClientFrame(JSON.stringify(fiveRecipients)).ok).toBe(true);
    const sixRecipients = { ...fiveRecipients, a: { ...fiveRecipients.a, to: [0, 1, 2, 3, 4, 5] } };
    expect(parseClientFrame(JSON.stringify(sixRecipients)).ok).toBe(false);

    expect(parseClientFrame(JSON.stringify({ t: 'act', n: 2, at: 0, a: { type: 'bankTrade', give: 'brick', get: 'wood', times: 24 } })).ok).toBe(true);
    expect(parseClientFrame(JSON.stringify({ t: 'act', n: 3, at: 0, a: { type: 'bankTrade', give: 'brick', get: 'wood', times: 31 } })).ok).toBe(false);
    expect(parseClientFrame(JSON.stringify({ t: 'act', n: 4, at: 0, a: { type: 'discard', resources: { ...emptyCards(), wood: 24 } } })).ok).toBe(true);
  });

  it('resizes a Harbour across 4, 5 and 6 seats, resets beginner layout above 4, and guards custom maps', async () => {
    const w = await new World(61).init();
    const g0 = await w.guest('Host');
    const g1 = await w.guest('Sailor 1');
    const g2 = await w.guest('Sailor 2');
    const g3 = await w.guest('Sailor 3');
    const g4 = await w.guest('Sailor 4');
    const code = await w.createRoom(g0.token, { settings: { seats: 4, layout: 'beginner' } });
    const s0 = await w.connect(code, { token: g0.token });
    await w.send(code, s0, { t: 'claim', seat: 0 });
    expect(roomOf(s0).settings.layout).toBe('beginner');

    // Growing from 4 to 6 seats resets beginner layout to random automatically.
    await w.send(code, s0, { t: 'settings', settings: { seats: 6 } });
    expect(roomOf(s0).settings.seats).toBe(6);
    expect(roomOf(s0).seats).toHaveLength(6);
    expect(roomOf(s0).settings.layout).toBe('random');

    // Fill 5 human seats; shrinking to 4 must be refused, shrinking to 5 succeeds.
    for (const [i, g] of [[1, g1], [2, g2], [3, g3], [4, g4]] as const) {
      const sock = await w.connect(code, { token: g.token });
      await w.send(code, sock, { t: 'claim', seat: i });
    }
    s0.take();
    await w.send(code, s0, { t: 'settings', settings: { seats: 4 } });
    expect(errorsOf(s0)).toContain('settings');

    await w.send(code, s0, { t: 'settings', settings: { seats: 5 } });
    expect(roomOf(s0).settings.seats).toBe(5);
    expect(roomOf(s0).seats).toHaveLength(5);

    // A small 7-land custom map fits 3 players but must be rejected when bumping seats to 6.
    const rng = new Rng(1);
    const small = normalize(placeHarbours(fillTerrain(blankMap('Tiny', 2, 1), rng), rng));
    const baseSettings = { ...DEFAULT_SETTINGS, seats: 3 as const, map: 'custom', customMapId: 'tiny' };
    const at3 = applySettings(baseSettings, {}, small);
    expect(at3.ok).toBe(true);
    const at6 = applySettings(baseSettings, { seats: 6 }, small);
    expect(at6.ok).toBe(false);
  });

  it('gives a paired build turn a decision clock and lets it expire cleanly without away or timeout penalties', { timeout: 120_000 }, async () => {
    const t = await startTable({ seed: 71, humans: 5, seats: 5, settings: { timer: 'brisk' } });
    // Advance until we land on a paired build turn for a human seat.
    let expiredCount = 0;
    const watchedSeat = 2; // Partner of seat 0 in a 5-player game ((0 + 2) % 5 = 2).
    const c2 = t.clients[watchedSeat];

    for (let round = 0; round < AFK_EXPIRIES; round++) {
      c2.playing = true;
      await play(t, {
        until: () => {
          const s = serverState(t);
          return s.phase === 'main' && !isPairedTurn(s) && s.currentPlayer === 0 && !s.trade && s.pending.length === 0;
        },
        maxSteps: 400,
      });
      // Ensure seat 2 holds at least one card so the paired build turn opens when seat 0 ends turn.
      const st = serverState(t);
      if (Object.values(st.players[watchedSeat].hand).reduce((a, b) => a + b, 0) === 0) {
        st.players[watchedSeat].hand.brick = 1;
        st.bank.brick--;
      }
      const c0 = t.clients[0];
      for (const c of t.clients) c.read();
      // Seat 2 goes quiet for the paired build turn.
      c2.playing = false;
      await t.world.send(t.code, c0.sock, { t: 'act', n: ++c0.n, at: c0.seq, a: { type: 'endTurn' } });
      for (const c of t.clients) c.read();

      const paired = serverState(t);
      expect(isPairedTurn(paired)).toBe(true);
      expect(paired.currentPlayer).toBe(watchedSeat);
      expect(owed(paired)).toEqual([{ seat: watchedSeat, key: `pair${paired.turn}:${watchedSeat}`, kind: 'decision' }]);

      for (const c of t.clients) await c.sendSeen(t);
      await t.world.advance(t.code, (TIMERS.brisk!.decision + 30) * 1000);
      for (const c of t.clients) c.read();
      expect(isPairedTurn(serverState(t))).toBe(false);
      expect(serverState(t).currentPlayer).toBe(1);
      expiredCount++;
    }

    expect(expiredCount).toBe(AFK_EXPIRIES);
    // Despite AFK_EXPIRIES paired-turn timeouts, seat 2 must NOT be flagged away or given timeout notices.
    expect(c2.notices.filter((n) => (n.kind === 'timeout' || n.kind === 'away') && n.seat === watchedSeat)).toEqual([]);
    expect(c2.room!.seats[watchedSeat].away).toBeFalsy();
  });

  it('plays a complete 6-player online game to the end with matching hashes, fair dice replay and validSave', { timeout: 600_000 }, async () => {
    const t = await startTable({ seed: 19, humans: 2, seats: 6 });
    await play(t, { maxSteps: 6000 });
    for (const c of t.clients) c.read();
    const s = serverState(t);
    expect(s.phase).toBe('gameOver');
    expect(s.players).toHaveLength(6);
    for (const c of t.clients) {
      expect(c.errors).toEqual([]);
      expect(c.seq).toBe(s.seq);
      expect(viewHash(c.view!)).toBe(viewHash(serverView(t, c.seat!)));
      expect(canonical(c.view)).toBe(canonical(serverView(t, c.seat!)));
      expect(c.nacks.filter((n) => n.code === 'rule')).toEqual([]);
    }
    const room = t.clients[0].room!;
    expect(room.phase).toBe('over');
    expect(room.results!.standings).toHaveLength(6);
    expect(room.results!.replay).toBeTruthy();

    const raw = await t.world.services.replay(room.results!.replay!);
    const record = JSON.parse(raw!);
    expect(validRecord(record)).toBe(true);
    const checked = await checkReplay(record, { commit: room.commit });
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.fair).toBe(true);
    expect(checked.game.seats).toHaveLength(6);
    expect(validSave(checked.game)).toBe(true);
  });

  it('renders clean 5- and 6-seat invite and results OG cards inside the 1200×630 bounds', () => {
    const colors = ['#c84b31', '#2d6fa6', '#f2ece1', '#d98324', '#7a52a8', '#1d8a8a'];
    for (const count of [5, 6] as const) {
      const seats: CardSeat[] = Array.from({ length: count }, (_, i) => ({
        kind: i < count - 1 ? 'human' : 'bot',
        name: `Sailor${i + 1}`,
        color: colors[i],
      }));
      const invite = roomInviteCard({ code: 'ABCDEF', host: 'Marlow', seats, mix: 'Classic island', target: 10 });
      expect(invite).toContain(`${count} players`);
      for (const s of seats) expect(invite).toContain(s.name!);
      const cxs = [...invite.matchAll(/<circle cx="(\d+(?:\.\d+)?)" cy="480"/g)].map((m) => Number(m[1]));
      expect(cxs).toHaveLength(count);
      for (const cx of cxs) {
        expect(cx).toBeGreaterThanOrEqual(60);
        expect(cx).toBeLessThanOrEqual(1140);
      }

      const standings = seats.map((s, i) => ({ name: s.name!, color: s.color!, points: 10 - i }));
      const results = resultsCard({ host: 'Marlow', standings, turns: 42, mix: 'Classic island' });
      for (const st of standings) expect(results).toContain(st.name);
      // Every result bar sits above the decorative wave at y = 560.
      const barYs = [...results.matchAll(/<rect x="600" y="(\d+(?:\.\d+)?)"/g)].map((m) => Number(m[1]));
      expect(barYs).toHaveLength(count);
      for (const y of barYs) expect(y).toBeLessThan(530);
    }

    // Null winner (abandoned / Oil island lost) must never claim standings[0] won.
    const lost = resultsCard({
      host: 'Marlow',
      mix: 'Oil',
      standings: [
        { name: 'Ada', color: '#c84b31', points: 9 },
        { name: 'Bram', color: '#2d6fa6', points: 8, conceded: true },
      ],
      winner: null,
      turns: 30,
    });
    expect(lost).not.toContain('Ada won on');
    expect(lost).toContain('Marlow’s island');
  });

  it('guards against paired-turn regressions: hoist, classic deserts, 4+ bounty picks, stale OWN_MOVES, wants, offerAgain, paused paired clocks, handoff gen and devReason', async () => {
    // 1. Classic 5–6p keeps 2 deserts with non-shaping modules (harbourmaster), 1 desert with shaping modules (oil).
    const hSpec = dealBoard(6, { seed: 42, map: 'classic', modules: ['harbourmaster'], knobs: {} });
    expect(hSpec.hexes.filter((h) => h.terrain === 'desert')).toHaveLength(2);
    const oSpec = dealBoard(6, { seed: 42, map: 'classic', modules: ['oil'], knobs: {} });
    expect(oSpec.hexes.filter((h) => h.terrain === 'desert')).toHaveLength(1);

    // 2. Guilds hoist venture is forbidden during Paired Players Turns.
    const gMix = mixOf(['guilds']);
    let gs = advanceToMain(finishSetup(createGame(setups(5), withBoard(5, { seed: 5, modules: gMix.modules, knobs: gMix.knobs, victoryPoints: gMix.target })).state));
    const gp0 = gs.currentPlayer;
    const gPartner = pairedPartner(gp0, 5);
    gs = cloneState(gs);
    gs.players[gPartner].hand = { ...emptyCards(), paper: 2 };
    gs.ext.guilds!.hands[gPartner] = ['hoist'];
    // Give partner a city so improvements are legal.
    const partnerSettlement = gs.buildings.findIndex((b) => b?.owner === gPartner);
    gs.buildings[partnerSettlement] = { owner: gPartner, kind: 'city' };
    const gOpened = applyAction(gs, gp0, { type: 'endTurn' });
    if (!gOpened.ok) throw new Error(gOpened.error);
    expect(isPairedTurn(gOpened.state)).toBe(true);
    expect(legalActions(gOpened.state, gPartner).some((a) => a.type === 'guilds/improve' && a.hoist)).toBe(false);
    expect(applyAction(gOpened.state, gPartner, { type: 'guilds/improve', track: 'learning', hoist: true }).ok).toBe(false);
    // Normal (non-hoist) improvement still succeeds on a paired turn.
    expect(applyAction(gOpened.state, gPartner, { type: 'guilds/improve', track: 'learning' }).ok).toBe(true);

    // 3. sea/pickBounty schema accepts 4+ bounty resources (two cities / foundries).
    expect(
      parseClientFrame(
        JSON.stringify({ t: 'act', n: 1, at: 0, a: { type: 'sea/pickBounty', resources: ['brick', 'wood', 'wool', 'wheat', 'ore', 'brick'] } }),
      ).ok,
    ).toBe(true);

    // 4. Stale OWN_MOVES (endTurn) from an earlier turn are rejected on a later paired build turn.
    const opts = withBoard(5, { seed: 10, layout: 'random' });
    const baseOpts = { ...createGame(setups(5), opts).state.options, rng: 'chacha20' as const };
    const tbl = new Table(setups(5), baseOpts, '00'.repeat(32), () => 'normal');
    // Finish setup and roll on turn 0.
    while (tbl.state.phase === 'setupSettlement' || tbl.state.phase === 'setupRoad') {
      const a = legalActions(tbl.state, tbl.state.currentPlayer)[0];
      tbl.apply(tbl.state.currentPlayer, a);
    }
    const firstPlayer = tbl.state.currentPlayer;
    const firstTurnSeq = tbl.state.seq;
    // Advance until firstPlayer gets a paired build turn later.
    let reachedLaterPaired = false;
    for (let i = 0; i < 120; i++) {
      if (isPairedTurn(tbl.state) && tbl.state.currentPlayer === firstPlayer) {
        reachedLaterPaired = true;
        break;
      }
      if (tbl.state.phase === 'main' && !isPairedTurn(tbl.state) && pairedPartner(tbl.state.currentPlayer, 5) === firstPlayer) {
        tbl.state.players[firstPlayer].hand.brick = Math.max(1, tbl.state.players[firstPlayer].hand.brick);
      }
      const actor = tbl.state.phase === 'discard' ? Number(Object.keys(tbl.state.pendingDiscards)[0]) : tbl.state.currentPlayer;
      const acts = legalActions(tbl.state, actor);
      const pick = acts.find((a) => a.type === 'rollDice' || a.type === 'endTurn') ?? acts[0];
      tbl.apply(actor, pick);
    }
    expect(reachedLaterPaired).toBe(true);
    expect(tbl.isStale(firstPlayer, { type: 'endTurn' }, firstTurnSeq)).toBe(true);

    // 5. offerAgain returns null during a paired build turn, and devReason explains paired turns accurately.
    const pairedState = cloneState(tbl.state);
    pairedState.players[firstPlayer].hand = { ...emptyCards(), brick: 2, wood: 2 };
    pairedState.players[firstPlayer].devCards = [{ type: 'knight', boughtTurn: 0 }];
    expect(offerAgain({ give: { ...emptyCards(), brick: 1 }, get: { ...emptyCards(), ore: 1 }, to: [], turn: 0 }, pairedState, firstPlayer)).toBeNull();
    const groups = devGroups(pairedState, firstPlayer, false);
    expect(devReason(pairedState, firstPlayer, false, groups[0])).toBe('Development cards wait for your own turn');

    // 6. Paired-turn clock pauses cleanly (preserving remaining left) during a mid-paired-turn pending decision,
    //    and pending decision keys include the seat id.
    const withPending = cloneState(pairedState);
    withPending.pending = [{ kind: 'caravans/bid', players: [(firstPlayer + 1) % 5] } as GameState['pending'][number]];
    const oList = owed(withPending);
    expect(oList.some((o) => o.key === `pair${withPending.turn}:${firstPlayer}`)).toBe(true);
    expect(oList.some((o) => o.key === `p${withPending.turn}P:1:caravans/bid:${(firstPlayer + 1) % 5}`)).toBe(true);
    expect(owedKey(withPending, (firstPlayer + 1) % 5)).toBe(`p${withPending.turn}P:1:caravans/bid`);
    const baseSettings = { ...DEFAULT_SETTINGS, seats: 5 as const, timer: 'standard' as const };
    let cs = nextClocks(emptyClocks(), { state: pairedState, settings: baseSettings, people: () => true, acted: new Map(), startAt: 1000, now: 1000, stopped: false });
    // After 10s on paired build turn, a pending decision opens: pair clock pauses with 20s left instead of resetting to 30s.
    cs = nextClocks(cs, { state: withPending, settings: baseSettings, people: () => true, acted: new Map(), startAt: 11_000, now: 11_000, stopped: false });
    const pausedPair = cs.clocks.find((c) => c.key === `pair${withPending.turn}:${firstPlayer}`)!;
    expect(pausedPair.since).toBeNull();
    expect(pausedPair.left).toBe(20_000);
    // When pending clears, pair clock resumes from 20s left (not 30s).
    cs = nextClocks(cs, { state: pairedState, settings: baseSettings, people: () => true, acted: new Map(), startAt: 15_000, now: 15_000, stopped: false });
    expect(cs.clocks.find((c) => c.key === `pair${withPending.turn}:${firstPlayer}`)!.left).toBe(20_000);

    // 7. Wants clears for full-turn player entering paired build turn and keeps partner's wants when paired turn ends.
    const t = await startTable({ seed: 88, humans: 5, seats: 5 });
    await play(t, {
      until: () => {
        const st = serverState(t);
        return st.phase === 'main' && !isPairedTurn(st) && st.currentPlayer === 0 && !st.trade && st.pending.length === 0;
      },
      maxSteps: 400,
    });
    const st = serverState(t);
    const p2 = pairedPartner(0, 5);
    if (Object.values(st.players[p2].hand).reduce((a, b) => a + b, 0) === 0) {
      st.players[p2].hand.brick = 1;
      st.bank.brick--;
    }
    await t.world.send(t.code, t.clients[0].sock, { t: 'wants', looking: ['ore'], spare: [] });
    await t.world.send(t.code, t.clients[p2].sock, { t: 'wants', looking: ['wheat'], spare: [] });
    for (const c of t.clients) c.read();
    expect(t.clients[0].room!.seats[0].wants?.looking).toEqual(['ore']);
    expect(t.clients[0].room!.seats[p2].wants?.looking).toEqual(['wheat']);
    // Seat 0 ends full turn -> paired build opens for p2; Seat 0's wants must clear immediately!
    await t.world.send(t.code, t.clients[0].sock, { t: 'act', n: ++t.clients[0].n, at: t.clients[0].seq, a: { type: 'endTurn' } });
    for (const c of t.clients) c.read();
    expect(isPairedTurn(serverState(t))).toBe(true);
    expect(t.clients[0].room!.seats[0].wants).toBeUndefined();
    expect(t.clients[0].room!.seats[p2].wants?.looking).toEqual(['wheat']);
    // Partner p2 ends paired build -> p2's wants must STILL be preserved until p2's own full turn ends!
    await t.world.send(t.code, t.clients[p2].sock, { t: 'act', n: ++t.clients[p2].n, at: t.clients[p2].seq, a: { type: 'endTurn' } });
    for (const c of t.clients) c.read();
    expect(isPairedTurn(serverState(t))).toBe(false);
    expect(t.clients[0].room!.seats[p2].wants?.looking).toEqual(['wheat']);

    // 8. Shrinking 6 -> 4 -> 6 invalidates an old handoff token for seat 4.
    const w = await new World(91).init();
    const hostG = await w.guest('Host');
    const alice = await w.guest('Alice');
    const bob = await w.guest('Bob');
    const eve = await w.guest('Eve');
    const code = await w.createRoom(hostG.token, { settings: { seats: 6 } });
    const sHost = await w.connect(code, { token: hostG.token });
    await w.send(code, sHost, { t: 'claim', seat: 0 });
    const sAlice = await w.connect(code, { token: alice.token });
    await w.send(code, sAlice, { t: 'claim', seat: 4 });
    await w.send(code, sAlice, { t: 'handoff' });
    const oldToken = (sAlice.inbox.find((m) => m.t === 'handoff') as Extract<ServerMsg, { t: 'handoff' }>).token;
    await w.send(code, sAlice, { t: 'unclaim' });
    await w.send(code, sHost, { t: 'settings', settings: { seats: 4 } });
    await w.send(code, sHost, { t: 'settings', settings: { seats: 6 } });
    const sBob = await w.connect(code, { token: bob.token });
    await w.send(code, sBob, { t: 'claim', seat: 4 });
    // Eve tries to hijack Bob's seat 4 using Alice's old handoff token: must fail!
    const sEve = await w.connect(code, { token: eve.token, seat: oldToken });
    expect(sEve.inbox.some((m) => m.t === 'error')).toBe(true);
    expect(roomOf(sBob).seats[4].name).toBe('Bob');
  });
});

// A seat's view must offer its own choices without requiring another seat's hidden hand. These
// scenes cover volunteered trade commitments and the private decisions modules leave owed.

import { describe, expect, it } from 'vitest';
import { applyAction, createGame, legalActions, mustApply, redactState, seedFrom, type GameState } from '../src/engine';
import { KEYLESS_DRAW } from '../src/engine/ctx';
import { inflateView, wireView } from '../src/engine/wire';
import { DECISION_KINDS } from '../src/game/decisions';
import { placements } from '../src/engine/modules/caravans/trains';
import { actionKey, botDecide, createBotMemory } from '../src/engine/ai';
import { ALL_HANDS, mixOf, type Expansion } from '../src/engine/presets';
import { game, giveVenture, main } from './modules/guilds-helpers';
import { beginnerGame, grant, rc, toMain } from './helpers';
import { Ctx } from '../src/engine/ctx';
import { doSteal } from '../src/engine/reducer';
import { DISCARD_ENUMERATION_LIMIT, discardOptions } from '../src/engine/actions';
import { setups } from './sim-harness';
import { slow, timeout } from './tier';

const choices = (s: GameState, player: number) => legalActions(s, player).map(actionKey).sort();
const parity = (s: GameState) => {
  for (const p of s.players) {
    expect(choices(redactState(s, p.id), p.id), `Seed ${s.options.seed}, seq ${s.seq}, phase ${s.phase}, seat ${p.id}.`).toEqual(choices(s, p.id));
  }
};

describe('module decision redaction', () => {
  it('leaves auction and fish-swap decisions alone, for participants, other seats and spectators', () => {
    const s = game(['guilds', 'caravans', 'fisheries']);
    s.pending = [
      { kind: 'caravans/bid', players: [0] },
      { kind: 'caravans/place', players: [1] },
      { kind: 'fisheries/swap', players: [2] },
    ];
    for (const viewer of [0, 1, 2, 3, null]) {
      const view = redactState(s, viewer);
      expect(view.pending).toEqual(s.pending);
      expect(view.pending).not.toBe(s.pending);
    }
  });

  it('hides only the Guilds’ own private decisions from other seats and spectators', () => {
    const s = game(['guilds', 'caravans']);
    s.pending = [
      { kind: 'caravans/bid', players: [0] },
      { kind: 'guilds/spy', players: [1], data: { kind: 'guilds/spy', target: 2, seen: ['trader'] } },
      { kind: 'guilds/tribute', players: [1], data: { kind: 'guilds/tribute', target: 2, left: 1, seen: rc({ cloth: 1 }) } },
    ];
    expect(redactState(s, 1).pending).toEqual(s.pending);
    for (const viewer of [0, 2, 3, null]) {
      const view = redactState(s, viewer);
      expect(view.pending[0]).toEqual(s.pending[0]);
      expect(view.pending[1].data).toMatchObject({ seen: ['hidden'] });
      expect(view.pending[2].data).toMatchObject({ seen: rc({}) });
    }
    expect(s.pending[1].data).toMatchObject({ seen: ['trader'] });
    expect(s.pending[2].data).toMatchObject({ seen: rc({ cloth: 1 }) });
  });

  it('offers Barter and each recorded offer equally in a seat’s view', () => {
    let s = game(['guilds']);
    main(s, 0);
    giveVenture(s, 0, 'barter');
    grant(s, 0, { wool: 2 });
    grant(s, 1, { cloth: 1 });
    grant(s, 3, { paper: 1 });
    const play = { type: 'guilds/play', card: 'barter' } as const;
    expect(legalActions(s, 0)).toContainEqual(play);
    parity(s);
    s = mustApply(s, 0, play).state;
    parity(s);
    expect(legalActions(redactState(s, 0), 0)).toContainEqual({ type: 'guilds/offer', resource: 'wool' });
    s = mustApply(s, 0, { type: 'guilds/offer', resource: 'wool' }).state;
    parity(s);
    s = mustApply(s, 1, { type: 'guilds/give', card: 'cloth' }).state;
    parity(s);
    s = mustApply(s, 0, { type: 'guilds/offer', resource: 'wool' }).state;
    s = mustApply(s, 3, { type: 'guilds/give', card: 'paper' }).state;
    parity(s);
    expect(s.pending).toEqual([]);
  });

  it('lets a tribute or a spymaster take what it showed, checked on the taker’s own view as online play checks a move', () => {
    // Online, a move is tried on the seat's view before it's sent: the target's hand there was one
    // count under ore, so every tribute card but ore, and every spymaster's venture, was refused.
    let s = game(['guilds']);
    main(s, 0);
    giveVenture(s, 0, 'tribute');
    giveVenture(s, 0, 'spymaster');
    giveVenture(s, 2, 'trader');
    grant(s, 2, { brick: 2, cloth: 1, wool: 1 });
    s.longestRoadHolder = 2;
    s = mustApply(s, 0, { type: 'guilds/play', card: 'tribute', target: 2 }).state;
    const takes = legalActions(redactState(s, 0), 0);
    expect(takes).toContainEqual({ type: 'guilds/take', card: 'brick' });
    for (const a of takes) expect(applyAction(redactState(s, 0), 0, a)).toMatchObject({ ok: true });
    s = mustApply(s, 0, { type: 'guilds/take', card: 'brick' }).state;
    expect(applyAction(redactState(s, 0), 0, { type: 'guilds/take', card: 'cloth' })).toMatchObject({ ok: true });
    s = mustApply(s, 0, { type: 'guilds/take', card: 'cloth' }).state;
    parity(s);
    // Only the taker sees the hand: the others still see one count.
    expect(redactState(s, 1).players[2].hand).toMatchObject({ brick: 0, cloth: 0, wool: 0 });

    s = mustApply(s, 0, { type: 'guilds/play', card: 'spymaster', target: 2 }).state;
    const view = redactState(s, 0);
    expect(view.ext.guilds!.hands[2]).toEqual(s.ext.guilds!.hands[2]);
    expect(redactState(s, 1).ext.guilds!.hands[2].every((c) => c === 'hidden')).toBe(true);
    expect(applyAction(view, 0, { type: 'guilds/takeVenture', card: 'trader' })).toMatchObject({ ok: true });
    parity(s);
  });

  it('offers no Barter when the only commodities are in our own hand', () => {
    const s = game(['guilds']);
    main(s, 0);
    giveVenture(s, 0, 'barter');
    grant(s, 0, { cloth: 1 });
    expect(legalActions(s, 0)).not.toContainEqual({ type: 'guilds/play', card: 'barter' });
    parity(s);
    expect(applyAction(s, 0, { type: 'guilds/play', card: 'barter' }).ok).toBe(false);
  });

  it('applies every legal answer to every module’s pending decision on the seat’s own redacted view', () => {
    // Online play (RemoteHost.submit) tries every move on the seat's redacted wire view before
    // sending it: every legal answer must either apply cleanly or refuse only with KEYLESS_DRAW.
    const checked = new Set<string>();
    const verify = (label: string, s: GameState, seat: number, expectedKind?: string) => {
      if (expectedKind) {
        expect(s.pending.at(-1)?.kind, label).toBe(expectedKind);
        checked.add(expectedKind);
      }
      const full = legalActions(s, seat);
      expect(full.length, `${label}: full legal actions`).toBeGreaterThan(0);
      for (const view of [redactState(s, seat), inflateView(wireView(s, seat), seat)]) {
        const seen = legalActions(view, seat);
        expect(seen.map(actionKey).sort(), `${label}: legal parity`).toEqual(full.map(actionKey).sort());
        for (const a of seen) {
          const res = applyAction(view, seat, a);
          expect(res.ok || res.error === KEYLESS_DRAW, `${label} -> ${JSON.stringify(a)}: ${res.ok ? 'ok' : res.error}`).toBe(true);
        }
      }
    };

    // Sea Lanes: sea/blocker & sea/bountyPick
    {
      const s = createGame(setups(4), { seed: 7, modules: ['sea'], map: 'archipelago' }).state;
      toMain(s, 0);
      const seaHex = s.board.hexes.find((h) => h.terrain === 'sea')!;
      s.routes[seaHex.edges[0]] = { owner: 1, kind: 'ship', builtTurn: 1 };
      grant(s, 1, { brick: 1 });
      s.pending = [{ kind: 'sea/blocker', players: [0], data: { cause: 'seven', robber: true, victims: 'ships' } }];
      verify('sea/blocker', s, 0, 'sea/blocker');
      s.pending = [{ kind: 'sea/bountyPick', players: [0], data: { count: 1, reason: 'production' } }];
      verify('sea/bountyPick', s, 0, 'sea/bountyPick');
    }

    // Garrisons: garrisons/retreat
    {
      const s = game(['guilds', 'garrisons']);
      main(s, 0);
      const v0 = s.board.vertices.find((v) => v.hexes.some((h) => s.board.hexes[h].terrain !== 'sea'))!;
      const e0 = v0.edges[0];
      const v1 = s.board.edges[e0].a === v0.id ? s.board.edges[e0].b : s.board.edges[e0].a;
      s.routes[e0] = { owner: 0, kind: 'road', builtTurn: 1 };
      s.wardens = [{ id: 1, owner: 0, rank: 1, vertex: null, edge: null, mustered: false, musteredTurn: 0 }];
      s.pending = [{ kind: 'garrisons/retreat', players: [0], data: { kind: 'garrisons/retreat', warden: 1, from: v0.id } }];
      expect(v1).toBeGreaterThanOrEqual(0);
      verify('garrisons/retreat', s, 0, 'garrisons/retreat');
    }

    // Invasion: invasion/retreat, invasion/march, invasion/card
    {
      const s = game(['invasion']);
      main(s, 0);
      const castle = s.board.hexes.find((h) => h.terrain === 'castle')!;
      const e0 = castle.edges[0];
      s.wardens = [{ id: 1, owner: 0, rank: 1, vertex: null, edge: e0, mustered: true, musteredTurn: 0 }];
      s.pending = [{ kind: 'invasion/march', players: [0], data: { acted: [] } }];
      verify('invasion/march', s, 0, 'invasion/march');
      s.wardens = [{ id: 1, owner: 0, rank: 1, vertex: null, edge: null, mustered: true, musteredTurn: 0 }];
      s.pending = [{ kind: 'invasion/retreat', players: [0], data: { warden: 1, from: e0 } }];
      verify('invasion/retreat', s, 0, 'invasion/retreat');
      s.wardens = [];
      s.pending = [{ kind: 'invasion/card', players: [0], data: { card: 'levy' } }];
      verify('invasion/card', s, 0, 'invasion/card');
    }

    // Fleet: fleet/pillage
    {
      const s = game(['guilds', 'garrisons', 'fleet']);
      main(s, 0);
      const v0 = s.board.vertices.find((v) => v.hexes.some((h) => s.board.hexes[h].terrain !== 'sea'))!.id;
      s.buildings[v0] = { owner: 0, kind: 'city' };
      s.pending = [{ kind: 'fleet/pillage', players: [0], data: { cities: [v0] } }];
      verify('fleet/pillage', s, 0, 'fleet/pillage');
    }

    // Fisheries: fisheries/swap & fisheries/card with Guilds
    {
      const s = game(['guilds', 'fisheries']);
      main(s, 0);
      s.ext.fisheries!.tokens[0] = [1, 2, 2, 3, 3, 1, 2];
      s.pending = [{ kind: 'fisheries/swap', players: [0] }];
      verify('fisheries/swap', s, 0, 'fisheries/swap');
      s.pending = [];
      verify('fisheries/card (with guilds)', s, 0);
    }

    // Caravans: caravans/bid, caravans/vote, caravans/place
    {
      const s = game(['caravans']);
      main(s, 0);
      grant(s, 0, { wool: 2, wheat: 2 });
      const [e0, e1] = placements(s);
      s.ext.caravans!.auction = { stage: 'bids', queue: [0, 1], bids: [], choices: null };
      s.pending = [{ kind: 'caravans/bid', players: [0] }];
      verify('caravans/bid', s, 0, 'caravans/bid');
      s.ext.caravans!.auction = {
        stage: 'ballots',
        queue: [0, 1],
        bids: [
          { player: 0, cards: rc({ wool: 1 }), votes: 1, proposal: e0, ballot: null },
          { player: 1, cards: rc({ wheat: 1 }), votes: 1, proposal: e1, ballot: null },
        ],
        choices: null,
      };
      s.pending = [{ kind: 'caravans/vote', players: [0] }];
      verify('caravans/vote', s, 0, 'caravans/vote');
      s.ext.caravans!.auction = {
        stage: 'place',
        queue: [0],
        bids: [{ player: 0, cards: rc({ wool: 1 }), votes: 1, proposal: e0, ballot: e0 }],
        choices: [e0, e1],
      };
      s.pending = [{ kind: 'caravans/place', players: [0] }];
      verify('caravans/place', s, 0, 'caravans/place');
    }

    // Guilds: all 11 pending kinds
    {
      const s = game(['guilds', 'garrisons']);
      main(s, 0);
      const v0 = s.board.vertices.find((v) => v.hexes.some((h) => s.board.hexes[h].terrain !== 'sea'))!.id;
      const e0 = s.board.vertices[v0].edges[0];
      s.buildings[v0] = { owner: 0, kind: 'settlement' };
      grant(s, 0, { brick: 1, wool: 1, cloth: 1 });
      grant(s, 1, { brick: 1, cloth: 1 });
      giveVenture(s, 0, 'trader');
      giveVenture(s, 0, 'barter');
      giveVenture(s, 0, 'unrest');
      giveVenture(s, 0, 'dowry');
      giveVenture(s, 0, 'spymaster');
      s.pending = [{ kind: 'guilds/ventureLimit', players: [0], data: { kind: 'guilds/ventureLimit' } }];
      verify('guilds/ventureLimit', s, 0, 'guilds/ventureLimit');

      s.pending = [{ kind: 'guilds/give', players: [0], data: { kind: 'guilds/give', to: 1, left: 1, only: 'commodities', reason: 'barter' } }];
      verify('guilds/give', s, 0, 'guilds/give');

      s.pending = [{ kind: 'guilds/discard', players: [0], data: { kind: 'guilds/discard', left: 1 } }];
      verify('guilds/discard', s, 0, 'guilds/discard');

      s.pending = [{ kind: 'guilds/tribute', players: [0], data: { kind: 'guilds/tribute', target: 1, left: 1, seen: rc({ brick: 1, cloth: 1 }) } }];
      verify('guilds/tribute', s, 0, 'guilds/tribute');

      giveVenture(s, 1, 'trader');
      s.pending = [{ kind: 'guilds/spy', players: [0], data: { kind: 'guilds/spy', target: 1, seen: ['trader'] } }];
      verify('guilds/spy', s, 0, 'guilds/spy');

      s.pending = [{ kind: 'guilds/pick', players: [0], data: { kind: 'guilds/pick' } }];
      verify('guilds/pick', s, 0, 'guilds/pick');

      s.pending = [{ kind: 'guilds/drawChoice', players: [0], data: { kind: 'guilds/drawChoice' } }];
      verify('guilds/drawChoice', s, 0, 'guilds/drawChoice');

      s.pending = [{ kind: 'guilds/barter', players: [0], data: { kind: 'guilds/barter', queue: [1] } }];
      verify('guilds/barter', s, 0, 'guilds/barter');

      s.pending = [{ kind: 'guilds/rebuild', players: [0], data: { kind: 'guilds/rebuild', ship: false } }];
      verify('guilds/rebuild', s, 0, 'guilds/rebuild');

      s.routes[e0] = { owner: 0, kind: 'road', builtTurn: 1 };
      const v1 = s.board.edges[e0].a === v0 ? s.board.edges[e0].b : s.board.edges[e0].a;
      s.wardens = [{ id: 1, owner: 0, rank: 1, vertex: v1, edge: null, mustered: false, musteredTurn: 0 }];
      s.pending = [{ kind: 'guilds/surrender', players: [0], data: { kind: 'guilds/surrender', thief: 1 } }];
      verify('guilds/surrender', s, 0, 'guilds/surrender');

      s.wardens = [];
      s.pending = [{ kind: 'guilds/plant', players: [0], data: { kind: 'guilds/plant', rank: 1, mustered: false, edge: null } }];
      verify('guilds/plant', s, 0, 'guilds/plant');
    }

    // Almanac: almanac/quake, almanac/take, almanac/gift, almanac/rob
    {
      const s = game(['almanac']);
      main(s, 0);
      const e0 = s.board.edges.find((e) => e.land)!.id;
      s.routes[e0] = { owner: 0, kind: 'road', builtTurn: 1 };
      grant(s, 0, { brick: 1 });
      grant(s, 1, { wood: 1 });
      s.pending = [{ kind: 'almanac/quake', players: [0], data: { happening: 'quake' } }];
      verify('almanac/quake', s, 0, 'almanac/quake');
      s.pending = [{ kind: 'almanac/take', players: [0], data: { happening: 'harvest' } }];
      verify('almanac/take', s, 0, 'almanac/take');
      s.pending = [{ kind: 'almanac/gift', players: [0], data: { happening: 'helpingHand', recipients: [1] } }];
      verify('almanac/gift', s, 0, 'almanac/gift');
      s.pending = [{ kind: 'almanac/rob', players: [0], data: { happening: 'windfall', victims: [1] } }];
      verify('almanac/rob', s, 0, 'almanac/rob');
    }

    expect([...checked].sort()).toEqual([...DECISION_KINDS].sort());
  });
});

describe('trade commitment redaction', () => {
  function offer() {
    let s = beginnerGame();
    toMain(s, 0);
    // A lone card makes the subsequent theft deterministic without exposing its kind in the view.
    for (const p of s.players) {
      for (const k of Object.keys(p.hand) as (keyof typeof p.hand)[]) s.bank[k] += p.hand[k];
      p.hand = rc({});
    }
    grant(s, 0, { wheat: 1 });
    grant(s, 1, { brick: 1 });
    s = mustApply(s, 0, { type: 'offerTrade', give: rc({ wheat: 1 }), get: rc({ brick: 1 }) }).state;
    return s;
  }

  it('keeps accepted offers and counters available without revealing the committed hand', () => {
    let s = offer();
    expect(redactState(s, 0).trade!.readiness).toEqual({ accepted: [], counters: [] });
    s = mustApply(s, 1, { type: 'respondTrade', accept: true }).state;
    parity(s);
    const view = redactState(s, 0);
    expect(view.players[1].hand).toEqual(rc({ ore: 1 }));
    expect(view.trade!.readiness).toEqual({ accepted: [1], counters: [] });
    expect(legalActions(view, 0)).toContainEqual({ type: 'acceptTrade', partner: 1 });
    expect(s.trade).not.toHaveProperty('readiness');
    // The view is detached, including its commitment lists when it is redacted again.
    redactState(view, 0).trade!.readiness!.accepted.length = 0;
    expect(view.trade!.readiness!.accepted).toEqual([1]);
    s = mustApply(s, 1, { type: 'counterTrade', give: rc({ brick: 1 }), get: rc({ wheat: 1 }) }).state;
    parity(s);
    expect(redactState(s, 0).trade!.readiness).toEqual({ accepted: [], counters: [1] });
    expect(legalActions(redactState(s, 0), 0)).toContainEqual({ type: 'acceptTrade', partner: 1, counter: true });
    expect(mustApply(s, 0, { type: 'acceptTrade', partner: 1, counter: true }).state.trade).toBeNull();
  });

  it('revalidates accepted offers and counters after a secret theft changes a hand', () => {
    for (const counter of [false, true]) {
      let s = offer();
      s = mustApply(s, 1, counter
        ? { type: 'counterTrade', give: rc({ brick: 1 }), get: rc({ wheat: 1 }) }
        : { type: 'respondTrade', accept: true }).state;
      const ctx = new Ctx(s);
      doSteal(ctx, 2, 1);
      parity(s);
      const view = redactState(s, 0);
      expect(view.trade!.readiness).toEqual({ accepted: [], counters: [] });
      const action = counter ? { type: 'acceptTrade' as const, partner: 1, counter: true } : { type: 'acceptTrade' as const, partner: 1 };
      expect(legalActions(view, 0)).not.toContainEqual(action);
      // A forged or stale view hint never authorises a transfer the real hands cannot cover.
      s.trade!.readiness = { accepted: [1], counters: [1] };
      expect(applyAction(s, 0, action).ok).toBe(false);
    }
  });

  it('checks the proposer’s ability to pay and both oil holds before publishing readiness', () => {
    let s = game(['oil']);
    main(s, 0);
    for (const p of s.players) {
      s.bank.oil += p.hand.oil;
      p.hand.oil = 0;
    }
    grant(s, 0, { oil: 2 });
    grant(s, 1, { oil: 3, brick: 1 });
    s = mustApply(s, 0, { type: 'offerTrade', give: rc({ oil: 2 }), get: rc({ brick: 1 }) }).state;
    s = mustApply(s, 1, { type: 'respondTrade', accept: true }).state;
    parity(s);
    expect(redactState(s, 0).trade!.readiness!.accepted).toEqual([]);
    expect(applyAction(s, 0, { type: 'acceptTrade', partner: 1 }).ok).toBe(false);
    s.players[1].hand.oil--;
    s.bank.oil++;
    parity(s);
    expect(redactState(s, 0).trade!.readiness!.accepted).toEqual([1]);
    s.players[0].hand.oil--;
    s.bank.oil++;
    parity(s);
    expect(redactState(s, 0).trade!.readiness!.accepted).toEqual([]);
  });
});

describe('discard redaction', () => {
  it('samples from public data in new games, retaining the recorded sampler for earlier rules', () => {
    for (const rules of [1, 2, 3]) {
      const s = createGame(setups(3), { seed: 113, rules }).state;
      s.phase = 'discard';
      s.currentPlayer = 0;
      s.pendingDiscards = { 0: 10 };
      s.seq = 71;
      grant(s, 0, { brick: 4, wood: 4, wool: 4, wheat: 4, ore: 4 });
      const before = s.rngState;
      const full = legalActions(s, 0);
      expect(full).toHaveLength(DISCARD_ENUMERATION_LIMIT);
      if (rules >= 3) {
        parity(s);
        expect(legalActions({ ...s, rngState: 12345 }, 0)).toEqual(full);
      } else {
        const seed = seedFrom(s.seq * 7 + s.rngState);
        expect(full).toEqual(discardOptions(s.players[0].hand, 10, seed).map((resources) => ({ type: 'discard', resources })));
      }
      expect(s.rngState).toBe(before);
      for (const action of full) expect(applyAction(s, 0, action).ok).toBe(true);
    }
  });
});

slow('keeps every seat’s legal choices equal throughout bot games in several mixes', () => {
  const cases: { expansions: Expansion[]; seed: number; players: 3 | 4; seaMap?: string }[] = [
    { expansions: [], seed: 113, players: 3 },
    { expansions: ['guilds'], seed: 113, players: 4 },
    { expansions: ALL_HANDS, seed: 113, players: 4 },
    { expansions: ['sea', 'guilds', 'fisheries', 'oil', 'almanac'], seed: 271, players: 3, seaMap: 'fogBank' },
  ];
  let actions = 0;
  let sawTrade = false;
  let sawAuction = false;
  let sawBarter = false;
  for (const c of cases) {
    const mix = mixOf(c.expansions, c.seaMap);
    let s = createGame(setups(c.players), {
      seed: c.seed, layout: 'random', modules: mix.modules, map: mix.map,
      knobs: mix.knobs, victoryPoints: mix.target,
    }).state;
    const memories = s.players.map(() => createBotMemory());
    for (let step = 0; step < 4000 && s.phase !== 'gameOver'; step++) {
      // Every viewer is checked against their own authoritative choices, including off-turn
      // responses. Spectators must also redact safely while another module owns the decision.
      parity(s);
      redactState(s, null);
      sawTrade ||= !!s.trade;
      sawAuction ||= !!s.ext.caravans?.auction;
      sawBarter ||= s.pending.some((p) => p.kind === 'guilds/barter');
      let acted = false;
      for (let i = 0; i < c.players; i++) {
        const p = (s.seq + i) % c.players;
        const action = botDecide(s, p, memories[p], 'hard');
        if (!action) continue;
        s = mustApply(s, p, action).state;
        actions++;
        acted = true;
        break;
      }
      if (!acted) throw new Error(`No bot acted: seed ${c.seed}, seq ${s.seq}, phase ${s.phase}.`);
    }
    expect(s.phase).toBe('gameOver');
    expect(memories.map((m) => m.fallbacks)).toEqual(s.players.map(() => 0));
    parity(s);
  }
  expect(actions).toBeGreaterThan(1000);
  expect(sawTrade).toBe(true);
  expect(sawAuction).toBe(true);
  expect(sawBarter).toBe(true);
}, timeout(10_000));

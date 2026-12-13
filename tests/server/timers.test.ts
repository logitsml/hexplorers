// The table's clocks: a person who doesn't move in time has a bot make that move for them; after
// AFK_EXPIRIES in a row the seat goes to a bot ("away") until they say `back`; and a person gone
// AFK_GONE_MS on their own turn goes away too. Clocks only start once a batch has been presented.

import { describe, expect, it } from 'vitest';
import { RESOURCES, emptyCards, type Action, type CardCounts } from '../../src/engine';
import { viewHash } from '../../src/engine/wire';
import { AFK_EXPIRIES, AFK_GONE_MS, TIMERS } from '../../src/net/protocol';
import { play, serverState, serverView, startTable, type Client, type TestTable } from './harness';

describe('timers and being away', () => {
  it('times a quiet person out, hands the seat to a bot, and gives it back', { timeout: 600_000 }, async () => {
    const t = await startTable({ seed: 41, humans: 2, settings: { timer: 'brisk' } });
    const [c0, c1] = t.clients;
    await play(t, { until: () => serverState(t).turn >= 2 && serverState(t).currentPlayer === 0 });
    // The clock the seat sees runs out later than now, by the turn's length at least.
    c0.read();
    const timers = c0.timers as { seat?: number; endsAt?: number; now: number } | null;
    expect(timers?.seat).toBe(0);
    expect(timers!.endsAt! - t.world.now).toBeGreaterThan(TIMERS.brisk!.turn * 1000 - 5000);

    // Seat 0 goes quiet.
    c0.playing = false;
    const quiet = serverState(t).seq;
    await play(t, { until: () => c0.notices.filter((n) => n.kind === 'timeout' && n.seat === 0).length >= 1 });
    expect(serverState(t).seq).toBeGreaterThan(quiet);
    await play(t, { until: () => c0.notices.some((n) => n.kind === 'away' && n.seat === 0) });
    expect(c0.notices.filter((n) => n.kind === 'timeout' && n.seat === 0).length).toBe(AFK_EXPIRIES);
    expect(c0.room!.seats[0].away).toBe(true);
    // A bot plays the seat meanwhile: its turns come and go without it.
    const turn = serverState(t).turn;
    await play(t, { until: () => serverState(t).turn >= turn + 5 });

    // Back at the helm.
    await t.world.send(t.code, c0.sock, { t: 'back' });
    c0.read();
    expect(c0.notices.some((n) => n.kind === 'back' && n.seat === 0)).toBe(true);
    expect(c0.room!.seats[0].away).toBeFalsy();
    c0.playing = true;
    const back = serverState(t).seq;
    await play(t, { until: () => serverState(t).seq > back + 20 });
    expect(c0.errors).toEqual([]);
    expect(viewHash(c0.view!)).toBe(viewHash(serverView(t, 0)));

    // Gone on one's own turn: away after AFK_GONE_MS.
    await play(t, { until: () => serverState(t).currentPlayer === 1 && serverState(t).phase === 'main' });
    c1.sock.close(1001, 'gone');
    await t.world.settle(t.code);
    await t.world.advance(t.code, AFK_GONE_MS + 5000);
    c0.read();
    expect(c0.notices.some((n) => n.kind === 'away' && n.seat === 1)).toBe(true);
    expect(serverState(t).currentPlayer === 1 && serverState(t).phase === 'main').toBe(false);
  });

  it('declines an offer let pass without counting it toward being away, so the next turn is still theirs', { timeout: 120_000 }, async () => {
    // Three people: while the turn's player and the third bargain, the second lets two offers to
    // them lapse. They were sent away for it, and a bot played their turn the moment it came.
    const t = await startTable({ seed: 11, humans: 3, seats: 3, settings: { timer: 'standard' } });
    await play(t, { until: () => { const s = serverState(t); return s.turn >= 3 && s.phase === 'main' && !s.trade && s.pending.length === 0; } });
    const first = serverState(t).currentPlayer;
    const [second, third] = [(first + 1) % 3, (first + 2) % 3];
    const seat = (p: number) => t.clients.find((c) => c.seat === p)!;
    const hand = (p: number) => serverState(t).players[p].hand;
    const one = (r: string): CardCounts => ({ ...emptyCards(), [r]: 1 });
    const act = async (c: Client, a: Action) => {
      for (const x of t.clients) x.read();
      await t.world.send(t.code, c.sock, { t: 'act', n: ++c.n, at: c.seq, a });
      for (const x of t.clients) x.read();
    };
    for (let round = 0; round < AFK_EXPIRIES; round++) {
      const give = RESOURCES.find((r) => hand(first)[r] > 0)!;
      await act(seat(first), { type: 'offerTrade', give: one(give), get: one(RESOURCES.find((r) => r !== give)!) });
      const counter = RESOURCES.find((r) => hand(third)[r] > 0 && r !== give);
      if (counter) await act(seat(third), { type: 'counterTrade', give: one(counter), get: one(give) });
      for (const c of t.clients) await c.sendSeen(t);
      await t.world.advance(t.code, (TIMERS.standard!.decision + 30) * 1000);
      expect(serverState(t).trade?.responses[second]).toBe('rejected');
      await act(seat(first), { type: 'cancelTrade', offer: serverState(t).trade!.id });
    }
    const c = seat(first);
    expect(c.notices.some((n) => (n.kind === 'timeout' || n.kind === 'away') && n.seat === second)).toBe(false);
    expect(c.room!.seats[second].away).toBeFalsy();
    await act(c, { type: 'endTurn' });
    await t.world.advance(t.code, 10_000);
    expect(serverState(t)).toMatchObject({ currentPlayer: second, phase: 'roll' });
  });
});

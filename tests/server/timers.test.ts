// The table's clocks: a person who doesn't move in time has a bot make that move for them; after
// AFK_EXPIRIES in a row the seat goes to a bot ("away") until they say `back`; and a person gone
// AFK_GONE_MS on their own turn goes away too. Clocks only start once a batch has been presented.

import { describe, expect, it } from 'vitest';
import { RESOURCES, emptyCards, type Action, type CardCounts } from '../../src/engine';
import { viewHash } from '../../src/engine/wire';
import { AFK_EXPIRIES, AFK_GONE_MS, PAUSE_MAX_MS, SEEN_CAP_MS, TIMERS } from '../../src/net/protocol';
import { nextClocks, release, nextDue, emptyClocks } from '../../server/room/clock';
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

  it('does not boot the turn player while another seat owes a decision, and gives a grace window after unpause', { timeout: 120_000 }, async () => {
    // Active player drops while waiting on another seat's trade/decision -> must NOT be booted while waiting.
    const t = await startTable({ seed: 11, humans: 3, seats: 3, settings: { timer: 'relaxed' } });
    await play(t, { until: () => { const s = serverState(t); return s.turn >= 3 && s.phase === 'main' && !s.trade && s.pending.length === 0; } });
    const cur = serverState(t).currentPlayer;
    const other = (cur + 1) % 3;
    const seat = (p: number) => t.clients.find((c) => c.seat === p)!;
    const give = RESOURCES.find((r) => serverState(t).players[cur].hand[r] > 0)!;
    const get = RESOURCES.find((r) => r !== give)!;
    for (const x of t.clients) x.read();
    await t.world.send(t.code, seat(cur).sock, { t: 'act', n: ++seat(cur).n, at: seat(cur).seq, a: { type: 'offerTrade', give: { ...emptyCards(), [give]: 1 }, get: { ...emptyCards(), [get]: 1 } } });
    for (const x of t.clients) x.read();
    // Active player drops while other seats have 45s to answer.
    seat(cur).sock.close(1001, 'sleep');
    await t.world.settle(t.code);
    await t.world.advance(t.code, AFK_GONE_MS + 2000);
    seat(other).read();
    expect(seat(other).room!.seats[cur].away).toBeFalsy();

    // Unpause grace window: reconnect cur, cancel trade, pause, drop cur, wait past AFK_GONE_MS, then unpause -> must NOT boot immediately.
    seat(cur).sock = await t.world.connect(t.code, { token: t.tokens[cur] });
    for (const x of t.clients) x.read();
    if (serverState(t).trade) {
      await t.world.send(t.code, seat(cur).sock, { t: 'act', n: ++seat(cur).n, at: seat(cur).seq, a: { type: 'cancelTrade', offer: serverState(t).trade!.id } });
    }
    await t.world.send(t.code, seat(cur).sock, { t: 'pause', on: true });
    await t.world.send(t.code, seat(other).sock, { t: 'pause', on: true });
    for (const x of t.clients) x.read();
    expect(seat(other).room!.pause?.on).toBe(true);
    seat(cur).sock.close(1001, 'sleep');
    await t.world.settle(t.code);
    await t.world.advance(t.code, AFK_GONE_MS + 5000);
    // Unpause manually: cur must get a fresh AFK_GONE_MS grace period instead of being booted at once.
    await t.world.send(t.code, seat(other).sock, { t: 'pause', on: false });
    await t.world.advance(t.code, 5000);
    seat(other).read();
    expect(seat(other).room!.seats[cur].away).toBeFalsy();
  });

  it('stops a setup snake-draft timeout after the first placement pair instead of playing both setup turns', { timeout: 120_000 }, async () => {
    const t = await startTable({ seed: 7, humans: 3, seats: 3, settings: { timer: 'brisk' } });
    // Play seats 0 and 1's first placements until the snake turnaround seat (setupIndex === 2).
    await play(t, { until: () => serverState(t).setupIndex === 2 });
    const turnSeat = serverState(t).currentPlayer;
    for (const c of t.clients) {
      c.read();
      await c.sendSeen(t);
    }
    // Let turnSeat time out on setupIndex 2: it should place settlement+road #1 (advancing to setupIndex 3), NOT #2!
    await t.world.advance(t.code, (TIMERS.brisk!.turn + 15) * 1000);
    expect(serverState(t).setupIndex).toBe(3);
    expect(serverState(t).currentPlayer).toBe(turnSeat);
    expect(serverState(t).phase).toBe('setupSettlement');
  });

  it('resolves a multi-card out-of-turn Guilds decision in one expiry and prunes away voters from unpassed pause votes', { timeout: 120_000 }, async () => {
    const t = await startTable({ seed: 7, humans: 3, seats: 3, settings: { timer: 'brisk', preset: 'custom', modules: ['guilds', 'garrisons', 'fleet'] } });
    await play(t, { until: () => { const s = serverState(t); return s.turn >= 2 && s.phase === 'main' && !s.trade && s.pending.length === 0; } });
    const cur = serverState(t).currentPlayer;
    const victim = (cur + 1) % 3;
    const third = (cur + 2) % 3;
    const seat = (p: number) => t.clients.find((c) => c.seat === p)!;
    // Unpassed pause vote by victim, then victim goes away via leave -> vote must be cleared.
    await t.world.send(t.code, seat(victim).sock, { t: 'pause', on: true });
    for (const x of t.clients) x.read();
    expect(seat(cur).room!.pause).toBeTruthy();
    await t.world.send(t.code, seat(victim).sock, { t: 'leave' });
    await t.world.settle(t.code);
    for (const x of t.clients) x.read();
    expect(seat(cur).room!.pause).toBeFalsy();
    // Reconnect victim and take helm back, then inject a 2-card guilds/discard decision on victim.
    seat(victim).sock = await t.world.connect(t.code, { token: t.tokens[victim] });
    await t.world.send(t.code, seat(victim).sock, { t: 'back' });
    for (const x of t.clients) x.read();
    const s = serverState(t);
    s.players[victim].hand.brick += 3;
    s.pending.push({ kind: 'guilds/discard', players: [victim], data: { kind: 'guilds/discard', left: 2 } });
    await t.world.advance(t.code, 100);
    // Trigger tick via a harmless wants message so clocks recognize the pending decision.
    await t.world.send(t.code, seat(third).sock, { t: 'wants', looking: ['brick'], spare: [] });
    for (const c of t.clients) { c.read(); await c.sendSeen(t); }
    await t.world.advance(t.code, (TIMERS.brisk!.decision + 15) * 1000);
    seat(cur).read();
    expect(serverState(t).pending).toEqual([]);
    expect(seat(cur).notices.filter((n) => n.kind === 'timeout' && n.seat === victim)).toHaveLength(1);
    expect(seat(cur).room!.seats[victim].away).toBeFalsy();
  });

  it('caps turn-clock bonus growth and caps post-batch release slack to SEEN_CAP_MS', async () => {
    const t = await startTable({ seed: 7, humans: 2, seats: 3, settings: { timer: 'standard' } });
    const s = serverState(t);
    const full = TIMERS.standard!.turn * 1000;
    let cs = nextClocks(emptyClocks(), {
      state: s,
      settings: { ...t.clients[0].room!.settings, timer: 'standard' },
      people: () => true,
      acted: new Map(),
      startAt: 50_000,
      seq: 1,
      now: 1000,
      stopped: false,
    });
    // Releasing after a 49s bot batch must cap alarm slack at SEEN_CAP_MS, not leave 49s of dead air.
    const released = release(cs, 1, 2000)!;
    expect(released).not.toBeNull();
    const due = nextDue(released)!;
    expect(due - (2000 + full)).toBeLessThanOrEqual(SEEN_CAP_MS);
    // Repeated actions cannot grow c.left past 2x the turn length.
    for (let i = 0; i < 50; i++) {
      cs = nextClocks(released, {
        state: s,
        settings: { ...t.clients[0].room!.settings, timer: 'standard' },
        people: () => true,
        acted: new Map([[s.currentPlayer, 50]]),
        startAt: 2000,
        seq: 1,
        now: 2000,
        stopped: false,
      });
    }
    expect(cs.clocks[0].left).toBeLessThanOrEqual(full * 2);
    void PAUSE_MAX_MS;
  });
});

describe('being gone on a decision or with an offer open', () => {
  it('gives someone long gone the grace on a decision they come to owe, as on a turn', async () => {
    const t = await startTable({ seed: 7, humans: 3, seats: 3, settings: { timer: 'relaxed', preset: 'custom', modules: ['guilds', 'garrisons', 'fleet'] } });
    await play(t, { until: () => { const s = serverState(t); return s.turn >= 2 && s.phase === 'main' && !s.trade && s.pending.length === 0; } });
    const cur = serverState(t).currentPlayer;
    const gone = (cur + 1) % 3;
    const seat = (p: number) => t.clients.find((c) => c.seat === p)!;
    seat(gone).sock.close(1001, 'sleep');
    await t.world.settle(t.code);
    await t.world.advance(t.code, AFK_GONE_MS + 5000);
    // (Gone well past the grace, but owing nothing: the table doesn't wait on them.)
    const s = serverState(t);
    s.players[gone].hand.brick += 3;
    s.pending.push({ kind: 'guilds/discard', players: [gone], data: { kind: 'guilds/discard', left: 2 } } as never);
    await t.world.send(t.code, seat((cur + 2) % 3).sock, { t: 'wants', looking: ['brick'], spare: [] });
    await t.world.advance(t.code, 1000);
    seat(cur).read();
    expect(seat(cur).room!.seats[gone].away).toBeFalsy();
    // (The relaxed clock's 45 s is longer: the grace runs out first.)
    await t.world.advance(t.code, AFK_GONE_MS);
    seat(cur).read();
    expect(seat(cur).room!.seats[gone].away).toBe(true);
  });

  it('hands a gone proposer to a bot with their offer left open, timers off', async () => {
    const t = await startTable({ seed: 11, humans: 3, seats: 3, settings: { timer: 'off' } });
    await play(t, { until: () => { const s = serverState(t); return s.turn >= 3 && s.phase === 'main' && !s.trade && s.pending.length === 0; } });
    const cur = serverState(t).currentPlayer;
    const seat = (p: number) => t.clients.find((c) => c.seat === p)!;
    const give = RESOURCES.find((r) => serverState(t).players[cur].hand[r] > 0)!;
    const get = RESOURCES.find((r) => r !== give)!;
    for (const x of t.clients) x.read();
    await t.world.send(t.code, seat(cur).sock, { t: 'act', n: ++seat(cur).n, at: seat(cur).seq, a: { type: 'offerTrade', give: { ...emptyCards(), [give]: 1 }, get: { ...emptyCards(), [get]: 1 } } });
    for (const x of t.clients) x.read();
    expect(serverState(t).trade).toBeTruthy();
    seat(cur).sock.close(1001, 'sleep');
    await t.world.settle(t.code);
    for (let i = 0; i < 3; i++) await t.world.advance(t.code, AFK_GONE_MS);
    const other = seat((cur + 1) % 3);
    other.read();
    expect(other.room!.seats[cur].away).toBe(true);
  });
});

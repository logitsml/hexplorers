// The archipelago: a home island ringed by a channel of open water, and three islets beyond it
// holding the two bounty fields, round the home island's three sides furthest from its castle's
// corner. Played for First Landing (2 points for each player's first settlement on each islet), to
// 14. Seeded: every draw comes from the builder's rng.
//
// Four seats: the classic island (19 hexes) at home, islets of 9 land hexes in all, 27 numbers.
// Three seats: the classic island less three alternate corners (16 hexes), islets of 7, 22
// numbers. In both the islets bring each resource up to its full count, and the corsair starts out
// on the open sea. Nine harbours go round the home coast (the dealer places them).

// Five or six seats: the 30-hex classic island at home, islets of 12 land hexes in all, 41 numbers,
// and eleven harbours round the home coast.

import { hexCenter, islandCoords56, type BoardSpec, type HexSpec, type PortSpec } from '../board';
import type { Rng } from '../rng';
import type { GameOptions, Terrain } from '../types';
import { discsFor } from './outline';
import {
  type QR,
  type Slot,
  byRow,
  coastSlots,
  discs,
  distance,
  harbourTypes,
  hexagon,
  key,
  neighbor,
  neighbors,
  placeNumbers,
  ring,
  seaAround,
  spreadSlots,
  tiles,
} from './util';
import { castleCorner } from './shape';

type ArchSize = 3 | 4 | 5;

const HOME_TILES: Record<ArchSize, Terrain[]> = {
  5: tiles({ hills: 5, forest: 6, pasture: 6, fields: 6, mountains: 6, desert: 1 }),
  4: tiles({ hills: 3, forest: 4, pasture: 4, fields: 4, mountains: 3, desert: 1 }),
  3: tiles({ hills: 3, forest: 3, pasture: 3, fields: 3, mountains: 3, desert: 1 }),
};

/** The islets' land, the two bounty fields aside. */
const ISLET_TILES: Record<ArchSize, Terrain[]> = {
  5: tiles({ hills: 2, forest: 2, pasture: 2, fields: 2, mountains: 2 }),
  4: tiles({ hills: 2, forest: 1, pasture: 1, fields: 1, mountains: 2 }),
  3: tiles({ hills: 1, pasture: 2, fields: 1, mountains: 1 }),
};

/** How the islets' land splits into three islets. */
const ISLET_SIZES: Record<ArchSize, number[][]> = {
  5: [
    [4, 4, 4],
    [3, 4, 5],
    [5, 4, 3],
    [4, 3, 5],
  ],
  4: [
    [3, 3, 3],
    [2, 3, 4],
    [4, 3, 2],
    [3, 2, 4],
  ],
  3: [
    [2, 2, 3],
    [2, 3, 2],
    [3, 2, 2],
  ],
};

const DISCS: Record<ArchSize, number[]> = {
  5: discsFor(41),
  4: discs({ 2: 2, 3: 3, 4: 3, 5: 3, 6: 3, 8: 3, 9: 3, 10: 3, 11: 3, 12: 1 }),
  3: discs({ 2: 1, 3: 2, 4: 3, 5: 3, 6: 2, 8: 3, 9: 2, 10: 3, 11: 2, 12: 1 }),
};

/** The ring the islets stand on: the channel (ring 3) keeps them off the home island. */
const ISLET_RING = 4;

/**
 * The islets: round the three sides
 * of the home island furthest from its castle's corner, on the half of the islet ring facing away
 * from it, in order along it with at least one sea hex between them.
 */
function farIslets(rng: Rng, sizes: number[], home: QR[]): QR[][] {
  const hexes = home.map(([q, r]) => ({ q, r, terrain: 'hills' as Terrain, numbers: [] }));
  const corner = castleCorner(hexes)!;
  const [cx, cz] = hexes.reduce(([x, z], h) => {
    const [hx, hz] = hexCenter(h.q, h.r);
    return [x + hx / hexes.length, z + hz / hexes.length];
  }, [0, 0]);
  const bearing = ([q, r]: QR) => {
    const [x, z] = hexCenter(q, r);
    return (Math.atan2(z - cz, x - cx) * 180) / Math.PI;
  };
  const turn = (a: number, b: number) => Math.min(Math.abs(a - b) % 360, 360 - (Math.abs(a - b) % 360));
  const away = bearing([corner.q, corner.r]);
  const around = ring(ISLET_RING);
  const far = around.map((h) => turn(bearing(h), away) >= 90);
  // (The far half as one run along the ring, from where it begins.)
  const begin = far.findIndex((f, i) => f && !far[(i + around.length - 1) % around.length]);
  const arc = Array.from({ length: far.filter(Boolean).length }, (_, i) => around[(begin + i) % around.length]);

  const bulges = sizes.map((size) => size >= 3 && rng.next() < 0.5);
  const lengths = sizes.map((size, k) => (bulges[k] ? size - 1 : size));
  const gaps = [0, 1, 1, 0];
  for (let slack = arc.length - lengths.reduce((a, b) => a + b, 0) - 2; slack > 0; slack--) gaps[rng.int(4)]++;
  let at = gaps[0];
  return sizes.map((_, k) => {
    const hexes = arc.slice(at, at + lengths[k]);
    at += lengths[k] + gaps[k + 1];
    if (bulges[k]) {
      // A hex beyond the ring touching two neighbouring hexes of the arc.
      const i = rng.int(hexes.length - 1);
      const out = neighbors(hexes[i]).find((n) => distance(n, [0, 0]) === ISLET_RING + 1 && distance(n, hexes[i + 1]) === 1);
      if (out) hexes.push(out);
    }
    return hexes;
  });
}

/** No two landmasses touch: the islets and home stay separate islands. */
function apart(groups: QR[][]): boolean {
  for (let a = 0; a < groups.length; a++) {
    for (let b = a + 1; b < groups.length; b++) {
      if (groups[a].some((h) => groups[b].some((g) => distance(h, g) <= 1))) return false;
    }
  }
  return true;
}

/**
 * The islets for the 30-hex home island: placed along the ring two steps off its coast on the half
 * facing away from the castle's corner, so every islet stays one sea hex off home and within half a
 * turn of the others.
 */
function farIslets56(rng: Rng, sizes: number[], home: QR[]): QR[][] {
  const hexes = home.map(([q, r]) => ({ q, r, terrain: 'hills' as Terrain, numbers: [] }));
  const corner = castleCorner(hexes)!;
  const [cx, cz] = hexes.reduce(([x, z], h) => {
    const [hx, hz] = hexCenter(h.q, h.r);
    return [x + hx / hexes.length, z + hz / hexes.length];
  }, [0, 0]);
  const bearing = ([q, r]: QR) => {
    const [x, z] = hexCenter(q, r);
    return (Math.atan2(z - cz, x - cx) * 180) / Math.PI;
  };
  const turn = (a: number, b: number) => Math.min(Math.abs(a - b) % 360, 360 - (Math.abs(a - b) % 360));
  const away = bearing([corner.q, corner.r]);
  const ring1 = seaAround(home);
  const inner = new Set([...home, ...ring1].map((h) => key(...h)));
  const ring2 = seaAround([...home, ...ring1]).sort((a, b) => bearing(a) - bearing(b));
  const ring2Keys = new Set(ring2.map((h) => key(...h)));
  const far = ring2.map((h) => turn(bearing(h), away) >= 90);
  const begin = far.findIndex((f, i) => f && !far[(i + ring2.length - 1) % ring2.length]);
  const arc = Array.from({ length: far.filter(Boolean).length }, (_, i) => ring2[(begin + i) % ring2.length]);

  const bulges = sizes.map((size) => size >= 4 && rng.next() < 0.7);
  const lengths = sizes.map((size, k) => (bulges[k] ? size - 1 : size));
  // If the three arcs don't fit with two gaps on the half-ring, bulge the largest until they do.
  while (lengths.reduce((a, b) => a + b, 0) + 2 > arc.length) {
    const k = lengths.reduce((best, l, i) => (l > lengths[best] ? i : best), 0);
    if (bulges[k]) break;
    bulges[k] = true;
    lengths[k]--;
  }
  const gaps = [0, 1, 1, 0];
  for (let slack = arc.length - lengths.reduce((a, b) => a + b, 0) - 2; slack > 0; slack--) gaps[rng.int(4)]++;
  let at = gaps[0];
  return sizes.map((_, k) => {
    const group = arc.slice(at, at + lengths[k]);
    at += lengths[k] + gaps[k + 1];
    if (bulges[k]) {
      const cands: QR[] = [];
      for (let i = 0; i < group.length - 1; i++) {
        for (const n of neighbors(group[i])) {
          const nk = key(...n);
          if (!inner.has(nk) && !ring2Keys.has(nk) && distance(n, group[i + 1]) === 1) cands.push(n);
        }
      }
      if (cands.length > 0) group.push(cands[rng.int(cands.length)]);
    }
    return group;
  });
}

export function archipelago(options: GameOptions, rng: Rng): BoardSpec {
  const n: ArchSize = options.playerCount >= 5 ? 5 : options.playerCount === 3 ? 3 : 4;

  // Home: the classic island (30 hexes for 5–6 seats); with three seats, three alternate corners are open water.
  let home: QR[] = n === 5 ? islandCoords56() : hexagon(2);
  if (n === 3) {
    const turn = rng.int(2);
    const corners = [0, 2, 4].map((i) => key(...neighbor(neighbor([0, 0], (i + turn) % 6), (i + turn) % 6)));
    home = home.filter((h) => !corners.includes(key(...h)));
  }
  const sizes = ISLET_SIZES[n][rng.int(ISLET_SIZES[n].length)];
  const totalIslets = sizes.reduce((a, b) => a + b, 0);
  const lay = () => (n === 5 ? farIslets56 : farIslets)(rng, rng.shuffle(sizes.slice()), home);
  let islets = lay();
  for (let tries = 0; !apart([home, ...islets]) || islets.reduce((t, g) => t + g.length, 0) !== totalIslets; tries++) {
    if (tries > 50) throw new Error('The islets would not keep apart.');
    islets = lay();
  }

  // Terrain: home from its own bag; the bounty fields on two different islets, the rest shuffled.
  const terrain = new Map<string, Terrain>();
  const homeTiles = rng.shuffle(HOME_TILES[n].slice());
  home.forEach((h, i) => terrain.set(key(...h), homeTiles[i]));
  const withBounty = rng.shuffle([0, 1, 2]).slice(0, 2);
  const isletTiles = rng.shuffle(ISLET_TILES[n].slice());
  islets.forEach((islet, k) => {
    const bountyAt = withBounty.includes(k) ? rng.int(islet.length) : -1;
    islet.forEach((h, i) => terrain.set(key(...h), i === bountyAt ? 'bounty' : isletTiles.pop()!));
  });

  const land = [...home, ...islets.flat()];
  const numbered = land.filter((h) => terrain.get(key(...h)) !== 'desert');
  const bounty = new Set(land.filter((h) => terrain.get(key(...h)) === 'bounty').map((h) => key(...h)));
  const numbers = placeNumbers(rng, numbered, DISCS[n], bounty);

  const sea = seaAround(land);
  const seaKeys = new Set(sea.map((h) => key(...h)));

  // Harbours: spread round the home coast (never on the desert), where the dealer places them afresh.
  const desert = home.find((h) => terrain.get(key(...h)) === 'desert')!;
  const homeSlots = coastSlots(home, seaKeys).filter((s) => key(...s.at) !== key(...desert));
  const slots: Slot[] = spreadSlots(rng, homeSlots, n === 5 ? 11 : 9);
  const types = harbourTypes(rng, slots.length);
  const ports: PortSpec[] = slots.map((s, i) => ({ q: s.at[0], r: s.at[1], side: s.side, type: types[i] }));

  // The corsair waits far out: a sea hex as far from home as the map goes.
  const far = Math.max(...sea.map((h) => distance(h, [0, 0])));
  const outer = sea.filter((h) => distance(h, [0, 0]) === far);
  const corsair = outer[rng.int(outer.length)];

  const hex = (h: QR): HexSpec => {
    const t = terrain.get(key(...h)) ?? 'sea';
    const num = numbers.get(key(...h));
    return { q: h[0], r: h[1], terrain: t, numbers: num === undefined ? [] : [num] };
  };
  return {
    hexes: [...home.slice().sort(byRow), ...islets.flatMap((i) => i.slice().sort(byRow)), ...sea].map(hex),
    ports,
    home: [0, 0],
    corsair,
    objectives: [{ id: 'firstLanding' }],
  };
}

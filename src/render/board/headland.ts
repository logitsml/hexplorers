// Headlands: when a settlement is built on a coastal corner, a lobe of land rises from the
// sea beneath it so the building stands on solid ground rather than overhanging the cliff.
// The cap and the cliff use the island's own terrain and cliff materials (with the tile id
// of the neighbouring hex), so it inherits the turf, strata, stones and surf of the coast.

import * as THREE from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Terrain } from '../../engine';
import { Noise } from '../util/noise';

const TOP_COLOR: Record<Terrain, string> = {
  forest: '#5f8734',
  pasture: '#7eb23a',
  fields: '#97b842',
  hills: '#ab704f',
  mountains: '#98948e',
  desert: '#dcc189',
  // (The expansions' looks matched to each tile rim's sqrt-linear PALETTE entry in terrain.ts.)
  bounty: '#d7b277',
  swamp: '#a49d75',
  lake: '#6fa259',
  oasis: '#dcc189',
  castle: '#8a9666',
  sea: '#2f6f8f',
};

export interface HeadlandSpec {
  /** Outward direction (unit, xz) from the land towards the sea. */
  dirX: number;
  dirZ: number;
  radius: number;
  /** Ground height at the corner; the cap sits just under it so the tile wins on land. */
  topY: number;
  tile: number;
  terrain: Terrain;
  seed: number;
}

const LEVELS = [0, -0.025, -0.07, -0.15, -0.27, -0.38, -0.46, -0.66, -1.05];

/**
 * Attributes the terrain and cliff shaders expect: exactly the set the island's own tops and
 * walls carry, so a headland draws with the shaders already built for them instead of new ones
 * compiled as it rises. The cliff's also says it faces open sea (`cove` 0: breakers wet it).
 */
function shaderAttributes(g: THREE.BufferGeometry, tile: number, rocky: number, meadow: number, cliff = false) {
  const n = g.getAttribute('position').count;
  g.setAttribute('tile', new THREE.Float32BufferAttribute(new Float32Array(n).fill(tile), 1));
  g.setAttribute('rocky', new THREE.Float32BufferAttribute(new Float32Array(n).fill(rocky), 1));
  g.setAttribute('meadow', new THREE.Float32BufferAttribute(new Float32Array(n).fill(meadow), 1));
  g.setAttribute('ore', new THREE.Float32BufferAttribute(new Float32Array(n), 1));
  if (cliff) g.setAttribute('cove', new THREE.Float32BufferAttribute(new Float32Array(n), 1));
  g.computeBoundingSphere();
}

/** The cap's outline: its centre (pushed seaward of the corner) and its edge at each angle round it. */
function outline(spec: HeadlandSpec, noise: Noise) {
  const { dirX, dirZ, radius: R } = spec;
  // Centre pushed seaward so the lobe juts out from the corner.
  const ox = dirX * R * 0.35, oz = dirZ * R * 0.35;
  const edge = (a: number) => {
    const ca = Math.cos(a), sa = Math.sin(a);
    // Longer towards the sea, irregular all round.
    const along = ca * dirX + sa * dirZ;
    const r = R * (1 + 0.3 * Math.max(0, along)) * (1 + 0.16 * noise.noise2(ca * 1.6 + 3, sa * 1.6) + 0.07 * Math.sin(a * 5 + spec.seed) + 0.04 * Math.sin(a * 11 + spec.seed * 2));
    return [ox + ca * r, oz + sa * r] as const;
  };
  return { ox, oz, edge };
}

/**
 * How far from its corner the headland's cap reaches heading (dx, dz) (a unit direction): where
 * something leaving the corner that way (a harbour's stairs) comes off the land.
 */
export function headlandReach(spec: HeadlandSpec, dx: number, dz: number): number {
  const { ox, oz, edge } = outline(spec, new Noise(spec.seed));
  for (let t = 0; t < 1.5; t += 0.004) {
    const x = dx * t - ox, z = dz * t - oz;
    const [ex, ez] = edge(Math.atan2(z, x));
    if (Math.hypot(x, z) > Math.hypot(ex - ox, ez - oz)) return t;
  }
  return 1.5;
}

/** Geometry is local to the corner (the mesh is positioned at the vertex). */
export function makeHeadland(spec: HeadlandSpec): { top: THREE.BufferGeometry; wall: THREE.BufferGeometry } {
  const noise = new Noise(spec.seed);
  const SEG = 40, RINGS = 6;
  const { ox, oz, edge } = outline(spec, noise);

  // ---- cap
  const tp: number[] = [], tc: number[] = [], ti: number[] = [];
  const base = new THREE.Color(TOP_COLOR[spec.terrain]);
  const soil = new THREE.Color('#5a4330');
  const c = new THREE.Color();
  tp.push(ox, spec.topY - 0.004, oz);
  tc.push(base.r, base.g, base.b);
  for (let k = 1; k <= RINGS; k++) {
    const f = k / RINGS;
    for (let j = 0; j < SEG; j++) {
      const a = (j / SEG) * Math.PI * 2;
      const [ex, ez] = edge(a);
      const x = ox + (ex - ox) * f, z = oz + (ez - oz) * f;
      // A rounded turf shoulder rather than a sharp table edge.
      const droop = Math.pow(Math.max(0, (f - 0.55) / 0.45), 2.2) * 0.032;
      tp.push(x, spec.topY - 0.004 - droop + noise.noise2(x * 9, z * 9) * 0.003, z);
      c.copy(base).offsetHSL(0, 0, noise.noise2(x * 6 + 1, z * 6) * 0.05).lerp(soil, Math.max(0, f - 0.85) * 3);
      tc.push(c.r, c.g, c.b);
    }
  }
  for (let j = 0; j < SEG; j++) ti.push(0, 1 + ((j + 1) % SEG), 1 + j);
  for (let k = 1; k < RINGS; k++)
    for (let j = 0; j < SEG; j++) {
      const a = 1 + (k - 1) * SEG + j, b2 = 1 + (k - 1) * SEG + ((j + 1) % SEG);
      ti.push(a, b2, a + SEG, b2, b2 + SEG, a + SEG);
    }
  const top = new THREE.BufferGeometry();
  top.setAttribute('position', new THREE.Float32BufferAttribute(tp, 3));
  top.setAttribute('color', new THREE.Float32BufferAttribute(tc, 3));
  top.setIndex(ti);
  top.computeVertexNormals();

  // ---- cliff
  const wp: number[] = [], wc: number[] = [], wi: number[] = [];
  const rimStart = 1 + (RINGS - 1) * SEG;
  const strata = [new THREE.Color('#6e4c33'), new THREE.Color('#4a3424'), new THREE.Color('#8a6c4e')];
  const rock = new THREE.Color('#6f6a66'), rockDark = new THREE.Color('#2f2824'), algae = new THREE.Color('#3c5240');
  LEVELS.forEach((dy, li) => {
    for (let j = 0; j < SEG; j++) {
      const x0 = tp[(rimStart + j) * 3], y0 = tp[(rimStart + j) * 3 + 1], z0 = tp[(rimStart + j) * 3 + 2];
      const depth = -dy;
      const dx = x0 - ox, dz = z0 - oz;
      // Ledges, turf-lip tuck and wave-cut surf notch near SEA_LEVEL, then a flared talus shelf below water.
      const ledge = Math.round(noise.noise3(x0 * 6, li * 0.7, z0 * 6) * 3) / 3;
      const y = y0 + dy;
      const lip = li === 1 ? -0.018 : li === 2 ? -0.009 : 0;
      const notch = -0.032 * Math.exp(-Math.pow((y + 0.4) / 0.068, 2));
      const bulge = 1 + lip + notch + Math.min(1, depth * 3) * (0.1 * noise.noise2(x0 * 7 + li, z0 * 7) + 0.05 * ledge) + 0.36 * Math.pow(depth, 1.3);
      wp.push(ox + dx * bulge, y, oz + dz * bulge);
      if (li <= 1) c.copy(soil).lerp(base, li === 0 ? 0.5 : 0);
      else if (y > -0.45) {
        // Smooth horizontal sedimentary rock bands warped by noise (no angular checkerboard step).
        const band = Math.sin(y * 36 + noise.noise2(x0 * 4.5, z0 * 4.5) * 2.2) * 0.5 + 0.5;
        c.copy(strata[0]).lerp(band > 0.5 ? strata[2] : strata[1], Math.abs(band - 0.5) * 1.4);
      } else c.copy(rock).lerp(rockDark, 0.5 + noise.noise2(x0 * 5, li) * 0.5).lerp(algae, y < -0.52 ? 0.35 : 0);
      wc.push(c.r, c.g, c.b);
    }
  });
  for (let li = 0; li < LEVELS.length - 1; li++)
    for (let j = 0; j < SEG; j++) {
      const a = li * SEG + j, b2 = li * SEG + ((j + 1) % SEG);
      wi.push(a, b2, a + SEG, b2, b2 + SEG, a + SEG);
    }
  const wall = new THREE.BufferGeometry();
  wall.setAttribute('position', new THREE.Float32BufferAttribute(wp, 3));
  wall.setAttribute('color', new THREE.Float32BufferAttribute(wc, 3));
  wall.setIndex(wi);
  wall.computeVertexNormals();

  const green = spec.terrain === 'pasture' || spec.terrain === 'forest' || spec.terrain === 'fields' || spec.terrain === 'lake' || spec.terrain === 'swamp' || spec.terrain === 'castle';
  shaderAttributes(top, spec.tile, spec.terrain === 'mountains' ? 0.3 : 0, green ? 0.45 : 0.05);
  shaderAttributes(wall, spec.tile, 1, 0, true);
  return { top, wall };
}

/** A few dark boulders around the waterline of a headland (local coordinates). */
export function makeHeadlandRocks(spec: HeadlandSpec): THREE.BufferGeometry {
  const noise = new Noise(spec.seed + 1);
  const parts: THREE.BufferGeometry[] = [];
  const n = 5 + (spec.seed % 3);
  for (let i = 0; i < n; i++) {
    const a = Math.atan2(spec.dirZ, spec.dirX) + (i / (n - 1) - 0.5) * 2.6;
    const r = spec.radius * (1.25 + 0.25 * Math.abs(noise.noise2(i * 3.1, 2)));
    const s = 0.045 + 0.04 * (noise.noise2(i * 1.7, 5) * 0.5 + 0.5);
    const g = new THREE.IcosahedronGeometry(s, 2);
    g.deleteAttribute('uv');
    const p = g.getAttribute('position');
    // Sculpt planar-cleaved crags with 5 seeded shear planes instead of rounded potato noise.
    const planes = Array.from({ length: 5 }, (_, pi) => {
      const th = (pi * 1.2566 + i * 0.9 + spec.seed * 0.37) % (Math.PI * 2);
      const ph = ((pi * 0.73 + i * 0.41) % 1.4) - 0.5;
      const cph = Math.cos(ph);
      return [Math.cos(th) * cph, Math.sin(ph), Math.sin(th) * cph, 0.72 + (noise.noise2(pi * 3.1 + i, spec.seed) * 0.5 + 0.5) * 0.22] as const;
    });
    for (let k = 0; k < p.count; k++) {
      let x = p.getX(k) / s, y = p.getY(k) / s, z = p.getZ(k) / s;
      const r0 = Math.hypot(x, y, z) || 1;
      x /= r0; y /= r0; z /= r0;
      let rad = 1 + noise.noise3(x * 3.6 + i, y * 3.6, z * 3.6) * 0.14;
      for (const [nx, ny, nz, cut] of planes) {
        const dp = x * nx + y * ny + z * nz;
        if (dp > 0.15) rad = Math.min(rad, cut / dp);
      }
      rad = Math.max(0.56, Math.min(1.16, rad));
      p.setXYZ(k, x * rad * s, y * rad * s * 0.72, z * rad * s);
    }
    g.translate(Math.cos(a) * r + spec.dirX * spec.radius * 0.35, -0.4 + s * 0.15, Math.sin(a) * r + spec.dirZ * spec.radius * 0.35);
    // Match terrain cliffRock's sqrt(linear) palette so headland boulders don't square to black lumps.
    const rockA = new THREE.Color('#77716a'), rockB = new THREE.Color('#544e48');
    const col = new Float32Array(p.count * 3);
    const rc = new THREE.Color();
    for (let k = 0; k < p.count; k++) {
      const py = p.getY(k);
      const t = THREE.MathUtils.clamp((py + 0.44) / 0.14, 0, 1);
      rc.copy(rockB).lerp(rockA, t * 0.75 + (noise.noise2(p.getX(k) * 18 + i, p.getZ(k) * 18) * 0.5 + 0.5) * 0.25);
      col.set([rc.r, rc.g, rc.b], k * 3);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    parts.push(g);
  }
  const out = mergeGeometries(parts);
  parts.forEach((g) => g.dispose());
  // Indexed like the island's walls (one index per vertex, so still faceted), which lets the
  // rocks share the walls' shaders too.
  out.setIndex(Array.from({ length: out.getAttribute('position').count }, (_, i) => i));
  out.computeVertexNormals();
  shaderAttributes(out, spec.tile, 1, 0, true);
  return out;
}

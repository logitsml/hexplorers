// Tileable procedural PBR texture maps generated off the main thread in buildWorker.ts.
//
// Each map packs four linear channels into one RGBA8 buffer:
//   R = tangent normal X (0..255 -> -1..+1)
//   G = tangent normal Y (0..255 -> -1..+1)
//   B = micro-cavity AO  (0..255 -> 0..1)
//   A = micro-roughness  (0..255 -> 0..1)
//
// Pure TypeScript with zero Three.js imports so the scenery worker builds all ten maps (~2.9 MB
// total VRAM with mipmaps) in ~20 ms and transfers their buffers zero-copy before precompile.

export const PBR_SIZE = 256;
export const PBR_SMALL = 128;

export const PBR_KEYS = [
  'grassTurf',
  'stratifiedRock',
  'clayLoam',
  'windSand',
  'roofShingle',
  'ashlarStone',
  'timberWood',
  'plasterStucco',
  'wovenCloth',
  'woolFleece',
] as const;

export type PbrKey = (typeof PBR_KEYS)[number];
export type PbrBuffers = Record<PbrKey, Uint8Array>;

export const PBR_SIZES: Record<PbrKey, number> = {
  grassTurf: PBR_SIZE,
  stratifiedRock: PBR_SIZE,
  clayLoam: PBR_SIZE,
  windSand: PBR_SIZE,
  roofShingle: PBR_SIZE,
  ashlarStone: PBR_SIZE,
  timberWood: PBR_SIZE,
  plasterStucco: PBR_SIZE,
  wovenCloth: PBR_SMALL,
  woolFleece: PBR_SMALL,
};

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smooth = (a: number, b: number, x: number) => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

function makeRng(seed: number) {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  h = (h ^ (h >>> 13)) | 0;
  h = Math.imul(h, 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Perfectly periodic value noise over [0, 1)^2 with integer period `freq`. */
function pNoise(u: number, v: number, freq: number, seed: number): number {
  const x = u * freq;
  const y = v * freq;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const uy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const i0 = ((x0 % freq) + freq) % freq;
  const j0 = ((y0 % freq) + freq) % freq;
  const i1 = (i0 + 1) % freq;
  const j1 = (j0 + 1) % freq;
  const a = hash2(i0, j0, seed);
  const b = hash2(i1, j0, seed);
  const c = hash2(i0, j1, seed);
  const d = hash2(i1, j1, seed);
  return lerp(lerp(a, b, ux), lerp(c, d, ux), uy);
}

function pFbm(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let f = baseFreq;
  for (let o = 0; o < octaves; o++) {
    sum += pNoise(u, v, f, seed + o * 97) * amp;
    norm += amp;
    amp *= 0.5;
    f *= 2;
  }
  return sum / norm;
}

/** Perfectly periodic cellular Worley returning F1, F2 and winning cell hash. */
function pWorley(u: number, v: number, cells: number, seed: number, out: Float32Array) {
  const x = u * cells;
  const y = v * cells;
  const cx = Math.floor(x);
  const cy = Math.floor(y);
  let f1 = 9;
  let f2 = 9;
  let id = 0;
  for (let oy = -1; oy <= 1; oy++) {
    const ny = cy + oy;
    const wy = ((ny % cells) + cells) % cells;
    for (let ox = -1; ox <= 1; ox++) {
      const nx = cx + ox;
      const wx = ((nx % cells) + cells) % cells;
      const jx = hash2(wx, wy, seed) * 0.8 + 0.1;
      const jy = hash2(wx, wy, seed + 53) * 0.8 + 0.1;
      const dx = nx + jx - x;
      const dy = ny + jy - y;
      const d = Math.hypot(dx, dy);
      if (d < f1) {
        f2 = f1;
        f1 = d;
        id = hash2(wx, wy, seed + 131);
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  out[0] = f1;
  out[1] = f2;
  out[2] = id;
}

/** Convert scalar height + AO + roughness arrays into a packed seamless RGBA8 buffer via 3×3 Sobel. */
function packMap(size: number, h: Float32Array, ao: Float32Array, rough: Float32Array, bumpScale: number): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const mask = size - 1;
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1) & mask) * size;
    const y0 = y * size;
    const yp = ((y + 1) & mask) * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1) & mask;
      const xp = (x + 1) & mask;
      const gx = (h[ym + xp] + 2 * h[y0 + xp] + h[yp + xp]) - (h[ym + xm] + 2 * h[y0 + xm] + h[yp + xm]);
      const gy = (h[yp + xm] + 2 * h[yp + x] + h[yp + xp]) - (h[ym + xm] + 2 * h[ym + x] + h[ym + xp]);
      const nx = -gx * bumpScale;
      const ny = -gy * bumpScale;
      const inv = 1 / Math.hypot(nx, ny, 1);
      const i = (y0 + x) * 4;
      out[i] = Math.round(clamp01(nx * inv * 0.5 + 0.5) * 255);
      out[i + 1] = Math.round(clamp01(ny * inv * 0.5 + 0.5) * 255);
      out[i + 2] = Math.round(clamp01(ao[y0 + x]) * 255);
      out[i + 3] = Math.round(clamp01(rough[y0 + x]) * 255);
    }
  }
  return out;
}

/** Stamp a soft smooth disc periodically into height/AO/roughness buffers. */
function stampDisc(
  size: number,
  h: Float32Array,
  ao: Float32Array,
  rough: Float32Array,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  ang: number,
  peakH: number,
  peakAo: number,
  targetRough: number,
  socketAo = 0,
) {
  const mask = size - 1;
  const maxR = Math.ceil(Math.max(rx, ry) * (socketAo > 0 ? 1.45 : 1.05));
  const ca = Math.cos(ang);
  const sa = Math.sin(ang);
  const icx = Math.floor(cx);
  const icy = Math.floor(cy);
  for (let dy = -maxR; dy <= maxR; dy++) {
    const py = (icy + dy) & mask;
    const row = py * size;
    for (let dx = -maxR; dx <= maxR; dx++) {
      const px = (icx + dx) & mask;
      const lx = (dx * ca + dy * sa) / rx;
      const ly = (-dx * sa + dy * ca) / ry;
      const d2 = lx * lx + ly * ly;
      const idx = row + px;
      if (d2 < 1) {
        const dome = Math.sqrt(1 - d2);
        const nh = peakH * (0.28 + 0.72 * dome);
        if (nh > h[idx]) {
          h[idx] = nh;
          ao[idx] = lerp(ao[idx], peakAo * (0.72 + 0.28 * dome), dome);
          rough[idx] = lerp(rough[idx], targetRough, dome * 0.85);
        }
      } else if (socketAo > 0 && d2 < 1.95) {
        const ring = smooth(1.95, 1.0, d2);
        ao[idx] = Math.min(ao[idx], lerp(1, socketAo, ring));
      }
    }
  }
}

/** 1. Lush meadow turf: layered curved grass blades + clover clusters over dark humus bed. */
function makeGrassTurf(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const soil = pFbm(u, v, 8, 3, 11);
      const i = y * size + x;
      h[i] = 0.16 + soil * 0.18;
      ao[i] = 0.56 + soil * 0.18;
      rough[i] = 0.94 - soil * 0.06;
    }
  }
  const rnd = makeRng(101);
  const mask = size - 1;
  // ~2,100 periodic curved grass blades with waxy crests and shadowed roots.
  for (let b = 0; b < 2100; b++) {
    const bx = rnd() * size;
    const by = rnd() * size;
    const ang = rnd() * Math.PI * 2;
    const bend = (rnd() - 0.5) * 0.95;
    const len = 5 + rnd() * 11;
    const halfW = 0.75 + rnd() * 0.65;
    const bladeH = 0.45 + rnd() * 0.5;
    const bladeRough = 0.78 + rnd() * 0.14;
    const steps = Math.ceil(len * 1.5);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const a = ang + bend * t;
      const px = bx + Math.cos(a) * len * t;
      const py = by + Math.sin(a) * len * t;
      const w = halfW * (1 - t * 0.78);
      const th = bladeH * (0.35 + 0.65 * Math.sin(t * Math.PI * 0.85));
      const tAo = 0.64 + 0.34 * t;
      const ir = Math.ceil(w + 0.5);
      const ix0 = Math.floor(px);
      const iy0 = Math.floor(py);
      for (let oy = -ir; oy <= ir; oy++) {
        const yw = (iy0 + oy) & mask;
        const row = yw * size;
        for (let ox = -ir; ox <= ir; ox++) {
          const d = Math.hypot(ix0 + ox - px, iy0 + oy - py);
          if (d > w + 0.6) continue;
          const k = smooth(w + 0.6, 0, d);
          const idx = row + ((ix0 + ox) & mask);
          const val = th * k;
          if (val > h[idx]) {
            h[idx] = val;
            ao[idx] = lerp(ao[idx], tAo, k);
            rough[idx] = lerp(rough[idx], bladeRough, k * 0.85);
          }
        }
      }
    }
  }
  // Tiny 3-leaf clover clusters for charming close-up meadow richness.
  for (let c = 0; c < 70; c++) {
    const cx = rnd() * size;
    const cy = rnd() * size;
    const baseA = rnd() * Math.PI * 2;
    const r = 1.8 + rnd() * 1.1;
    for (let l = 0; l < 3; l++) {
      const a = baseA + (l * Math.PI * 2) / 3;
      stampDisc(size, h, ao, rough, cx + Math.cos(a) * r * 1.15, cy + Math.sin(a) * r * 1.15, r, r * 0.88, a, 0.84, 0.96, 0.78);
    }
  }
  return packMap(size, h, ao, rough, 0.72);
}

/** 2. Stratified fractured rock: Voronoi plates + horizontal bedding shelves + granite grit. */
function makeStratifiedRock(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const wA = new Float32Array(3);
  const wB = new Float32Array(3);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const wx = (pFbm(u, v, 4, 3, 21) - 0.5) * 0.08;
      const wy = (pFbm(u, v, 4, 3, 37) - 0.5) * 0.06;
      const uu = (u + wx + 1) % 1;
      const vv = (v + wy + 1) % 1;
      pWorley(uu, vv, 6, 41, wA);
      pWorley(uu, vv, 14, 59, wB);
      const edgeA = smooth(0.015, 0.14, wA[1] - wA[0]);
      const edgeB = smooth(0.02, 0.18, wB[1] - wB[0]);
      // Asymmetric sedimentary bedding ledges running horizontally.
      const bedPhase = (v * 7 + wy * 5.2 + 8) % 1;
      const ledge = bedPhase < 0.16 ? smooth(0, 0.16, bedPhase) : 1 - (bedPhase - 0.16) * 0.35;
      const grit = pFbm(u, v, 16, 3, 73);
      const crystal = pNoise(u, v, 64, 89);
      const plateTilt = (wA[2] - 0.5) * 0.22;
      const fiss = Math.min(edgeA, 0.38 + 0.62 * edgeB);
      const val = (0.28 + 0.38 * ledge + 0.22 * grit + plateTilt) * (0.35 + 0.65 * fiss) + crystal * 0.08;
      const i = y * size + x;
      h[i] = clamp01(val);
      ao[i] = clamp01(0.28 + 0.68 * fiss * (0.72 + 0.28 * ledge));
      // Quartz/mica crystal grains stay slightly satin (0.50); fissures stay chalky matte (0.95).
      const mica = smooth(0.76, 0.94, crystal);
      rough[i] = clamp01(lerp(0.95, lerp(0.76 - wA[2] * 0.14, 0.48, mica), fiss));
    }
  }
  return packMap(size, h, ao, rough, 1.35);
}

/** 3. Terracotta clay & loam: crumbly soil + rain striations + domed pebbles + fine cracks. */
function makeClayLoam(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const wC = new Float32Array(3);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const broad = pFbm(u, v, 6, 3, 113);
      const clod = pFbm(u, v, 16, 3, 127);
      const rill = pNoise((u + (broad - 0.5) * 0.06 + 1) % 1, v, 12, 139);
      pWorley(u, v, 9, 149, wC);
      // Sparse hairline drying cracks in packed clay.
      const crack = smooth(0.012, 0.045, wC[1] - wC[0]);
      const crackMask = smooth(0.45, 0.72, broad);
      const fiss = lerp(1, crack, crackMask * 0.7);
      const i = y * size + x;
      h[i] = clamp01((0.30 + broad * 0.24 + clod * 0.22 + rill * 0.08) * (0.55 + 0.45 * fiss));
      ao[i] = clamp01((0.68 + clod * 0.24) * (0.48 + 0.52 * fiss));
      rough[i] = clamp01(lerp(0.96, 0.88 - clod * 0.08, fiss));
    }
  }
  const rnd = makeRng(203);
  // Subtle varied gravel grains & irregular clay clods (kept small & organic so close-up hills read as tactile terracotta earth, not polka-dots).
  for (let p = 0; p < 340; p++) {
    const rx = 0.9 + rnd() * 2.1;
    const ry = rx * (0.55 + rnd() * 0.45);
    const bright = rnd();
    stampDisc(size, h, ao, rough, rnd() * size, rnd() * size, rx, ry, rnd() * Math.PI, 0.56 + bright * 0.28, 0.92, 0.72 + rnd() * 0.16, 0.62);
  }
  return packMap(size, h, ao, rough, 0.86);
}

/** 4. Windblown desert sand: bifurcating asymmetric aeolian ripples + fine silica stipple. */
function makeWindSand(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const warp = (pFbm(u, v, 4, 3, 163) - 0.5) * 0.42;
      const bifur = pNoise(u, v, 8, 173) * 0.18;
      // Asymmetric sawtooth-like dune ripple (gentle windward rise, steeper lee drop).
      const ph = ((u * 10 + warp + bifur) % 1 + 1) % 1;
      const asym = ph < 0.68 ? smooth(0, 0.68, ph) : 1 - smooth(0.68, 1, ph);
      const secPh = ((u * 20 - warp * 1.3 + v * 2) % 1 + 1) % 1;
      const sec = Math.sin(secPh * Math.PI * 2) * 0.5 + 0.5;
      const grain = pNoise(u, v, 64, 191) * 0.6 + pNoise(u, v, 128, 199) * 0.4;
      const i = y * size + x;
      h[i] = clamp01(0.18 + asym * 0.58 + sec * 0.10 + grain * 0.14);
      ao[i] = clamp01(0.72 + asym * 0.25 + (grain - 0.5) * 0.08);
      // Sunlit ripple crests catch delicate silica sheen (0.70); lee troughs stay velvety matte (0.92).
      rough[i] = clamp01(lerp(0.92, 0.70, asym) + (grain - 0.5) * 0.10);
    }
  }
  return packMap(size, h, ao, rough, 0.64);
}

/** 5. Overlapping cambered terracotta / slate roof shingles with deep under-lip shadow AO. */
function makeRoofShingle(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const cols = 8;
  const rows = 8;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rf = v * rows;
    const row = Math.floor(rf);
    const fy = rf - row; // 0 = bottom lip, 1 = top tuck under upper course
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const cf = u * cols + (row & 1) * 0.5;
      const col = Math.floor(cf);
      const fx = cf - col;
      const tileId = hash2(((col % cols) + cols) % cols, row % rows, 223);
      const tilt = (tileId - 0.5) * 0.08;
      // Gently cambered clay barrel/pantile arch across fx + stepped overlap slope along fy.
      const arch = Math.sin(fx * Math.PI);
      const sideGap = smooth(0.0, 0.075, fx) * smooth(1.0, 0.925, fx);
      const lipShadow = smooth(0.0, 0.14, 1 - fy); // shadow cast by overlapping course above
      const lipStep = smooth(0.0, 0.08, fy);
      const grain = pFbm(u, v, 16, 3, 229);
      const wear = pNoise(u, v, 32, 239);
      const tileH = (0.36 + 0.36 * (1 - fy) + 0.18 * arch + tilt + (grain - 0.5) * 0.07) * sideGap * lipStep;
      const i = y * size + x;
      h[i] = clamp01(tileH);
      ao[i] = clamp01(lerp(0.28, 0.96 - (1 - lipShadow) * 0.44 - (1 - arch) * 0.1, sideGap * lipStep));
      // Satin fired-clay glaze on tile crowns (0.40..0.54) vs dusty mortar/overlap crevices (0.88).
      const crownRough = 0.42 + tileId * 0.14 + (wear - 0.5) * 0.08;
      rough[i] = clamp01(lerp(0.88, crownRough, sideGap * lipShadow));
    }
  }
  return packMap(size, h, ao, rough, 1.25);
}

/** 6. Dressed ashlar stonework: chiseled bevel blocks + micro-pitting + gritty mortar joints. */
function makeAshlarStone(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const cols = 4;
  const rows = 8;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const rf = v * rows;
    const row = Math.floor(rf);
    const fy = rf - row;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const cf = u * cols + (row & 1) * 0.5;
      const col = Math.floor(cf);
      const fx = cf - col;
      const bid = hash2(((col % cols) + cols) % cols, row % rows, 251);
      // 45-degree chiseled pillow bevel with organic chip noise on edges.
      const chip = (pNoise(u, v, 32, 263) - 0.5) * 0.032;
      const bx = smooth(0.03, 0.11, fx + chip) * smooth(0.97, 0.89, fx + chip);
      const by = smooth(0.05, 0.16, fy + chip) * smooth(0.95, 0.84, fy + chip);
      const bevel = bx * by;
      const mortar = smooth(0.025, 0.055, fx + chip) * smooth(0.975, 0.945, fx + chip) * smooth(0.04, 0.09, fy + chip) * smooth(0.96, 0.91, fy + chip);
      const pits = pFbm(u, v, 16, 3, 271);
      const dress = pNoise(u, v, 48, 281);
      const proud = 0.72 + (bid - 0.5) * 0.16;
      const i = y * size + x;
      h[i] = clamp01(lerp(0.14 + dress * 0.08, proud * (0.78 + 0.22 * bevel) + (pits - 0.5) * 0.14, mortar));
      ao[i] = clamp01(lerp(0.30, 0.80 + 0.18 * bevel - (1 - pits) * 0.1, mortar));
      rough[i] = clamp01(lerp(0.96, 0.64 + bid * 0.2 + (dress - 0.5) * 0.1, mortar));
    }
  }
  return packMap(size, h, ao, rough, 1.35);
}

/** 7. Weathered timber planks: V-grooves, cathedral growth-ring figure, fibres and knots. */
function makeTimberWood(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const planks = 6;
  const knots = [
    { u: 0.28, v: 0.22, r: 0.055 },
    { u: 0.72, v: 0.58, r: 0.048 },
    { u: 0.46, v: 0.84, r: 0.052 },
  ];
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const pf = v * planks;
    const plank = Math.floor(pf);
    const fy = pf - plank;
    const pid = hash2(plank, 7, 307);
    const groove = smooth(0.0, 0.07, fy) * smooth(1.0, 0.93, fy);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Bend cathedral rings smoothly around natural wood knots.
      let knotWarp = 0;
      let knotDip = 0;
      for (const k of knots) {
        let du = u - k.u;
        let dv = v - k.v;
        if (du > 0.5) du -= 1;
        if (du < -0.5) du += 1;
        if (dv > 0.5) dv -= 1;
        if (dv < -0.5) dv += 1;
        const d = Math.hypot(du * 0.55, dv * 2.1);
        if (d < k.r * 3) {
          const w = smooth(k.r * 3, 0, d);
          knotWarp += w * 0.85;
          knotDip = Math.max(knotDip, smooth(k.r, 0, d));
        }
      }
      const warp = pFbm(u, v, 4, 3, 311) * 1.15;
      const rings = Math.sin((fy * 3.8 + pid * 4 + warp + knotWarp) * Math.PI * 2) * 0.5 + 0.5;
      const fibres = pNoise(u, v * 4 % 1, 16, 317) * 0.55 + pNoise(u, (v * 8) % 1, 32, 331) * 0.45;
      const i = y * size + x;
      h[i] = clamp01((0.36 + rings * 0.24 + fibres * 0.22 + (pid - 0.5) * 0.08 - knotDip * 0.22) * (0.18 + 0.82 * groove));
      ao[i] = clamp01(lerp(0.30, 0.78 + rings * 0.16 - knotDip * 0.28, groove));
      rough[i] = clamp01(lerp(0.92, 0.56 + (1 - rings) * 0.16 + (1 - fibres) * 0.12 + knotDip * 0.18, groove));
    }
  }
  return packMap(size, h, ao, rough, 0.95);
}

/** 8. Hand-troweled Mediterranean limewash stucco: sweeping plaster arcs + sandy aggregate. */
function makePlasterStucco(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const swell = pFbm(u, v, 4, 3, 347);
      const sand = pFbm(u, v, 24, 2, 359);
      const i = y * size + x;
      h[i] = 0.42 + swell * 0.26 + (sand - 0.5) * 0.12;
      ao[i] = 0.82 + swell * 0.14;
      rough[i] = 0.82 + sand * 0.12;
    }
  }
  const rnd = makeRng(367);
  const mask = size - 1;
  // ~110 overlapping soft trowel sweep arcs leaving delicate curved ridges.
  for (let s = 0; s < 110; s++) {
    const cx = rnd() * size;
    const cy = rnd() * size;
    const rad = 14 + rnd() * 24;
    const a0 = rnd() * Math.PI * 2;
    const span = 0.8 + rnd() * 1.1;
    const steps = 28;
    const amp = 0.06 + rnd() * 0.08;
    for (let k = 0; k <= steps; k++) {
      const t = k / steps;
      const a = a0 + t * span;
      const env = Math.sin(t * Math.PI);
      const px = cx + Math.cos(a) * rad;
      const py = cy + Math.sin(a) * rad;
      const ix = Math.floor(px);
      const iy = Math.floor(py);
      for (let oy = -2; oy <= 2; oy++) {
        const yw = (iy + oy) & mask;
        const row = yw * size;
        for (let ox = -2; ox <= 2; ox++) {
          const d = Math.hypot(ix + ox - px, iy + oy - py);
          if (d > 2.4) continue;
          const w = smooth(2.4, 0, d) * env;
          const idx = row + ((ix + ox) & mask);
          h[idx] = clamp01(h[idx] + amp * w);
          ao[idx] = clamp01(ao[idx] - 0.04 * w);
          rough[idx] = clamp01(rough[idx] - 0.05 * w);
        }
      }
    }
  }
  return packMap(size, h, ao, rough, 0.72);
}

/** 9. Crisp plain-weave linen cloth: 16×16 over-under warp & weft with natural thread slub. */
function makeWovenCloth(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  const threads = 16;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const vf = v * threads;
    const iy = Math.floor(vf);
    const fy = vf - iy;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const uf = u * threads;
      const ix = Math.floor(uf);
      const fx = uf - ix;
      const slub = (pNoise(u, v, 8, 401) - 0.5) * 0.14;
      const warpOver = ((ix + iy) & 1) === 0;
      const wx = Math.sin(fx * Math.PI);
      const wy = Math.sin(fy * Math.PI);
      const warpH = wx * (warpOver ? 0.92 : 0.42);
      const weftH = wy * (warpOver ? 0.42 : 0.92);
      const top = Math.max(warpH, weftH);
      const pinhole = Math.min(wx, wy);
      const i = y * size + x;
      h[i] = clamp01(top * 0.85 + slub * 0.15);
      ao[i] = clamp01(0.54 + 0.44 * top - (1 - pinhole) * 0.08);
      rough[i] = clamp01(0.86 + (1 - top) * 0.1 + slub * 0.1);
    }
  }
  return packMap(size, h, ao, rough, 0.75);
}

/** 10. Plush needle-felted merino wool fleece: soft overlapping curls for adorable cute sheep. */
function makeWoolFleece(size: number): Uint8Array {
  const n = size * size;
  const h = new Float32Array(n);
  const ao = new Float32Array(n);
  const rough = new Float32Array(n);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const base = pFbm(u, v, 8, 3, 431);
      const i = y * size + x;
      h[i] = 0.22 + base * 0.22;
      ao[i] = 0.66 + base * 0.14;
      rough[i] = 0.96 + base * 0.04;
    }
  }
  const rnd = makeRng(449);
  // ~340 overlapping plush curly wool locks with warm cozy shadow pockets.
  for (let k = 0; k < 340; k++) {
    const rx = 2.6 + rnd() * 4.4;
    const ry = rx * (0.72 + rnd() * 0.36);
    stampDisc(size, h, ao, rough, rnd() * size, rnd() * size, rx, ry, rnd() * Math.PI, 0.62 + rnd() * 0.35, 0.98, 0.94 + rnd() * 0.05, 0.64);
  }
  return packMap(size, h, ao, rough, 0.58);
}

/** Generate all 10 seamless procedural PBR buffers (deterministic, ~15–20 ms off main thread). */
export function generatePbrMaps(): PbrBuffers {
  return {
    grassTurf: makeGrassTurf(PBR_SIZES.grassTurf),
    stratifiedRock: makeStratifiedRock(PBR_SIZES.stratifiedRock),
    clayLoam: makeClayLoam(PBR_SIZES.clayLoam),
    windSand: makeWindSand(PBR_SIZES.windSand),
    roofShingle: makeRoofShingle(PBR_SIZES.roofShingle),
    ashlarStone: makeAshlarStone(PBR_SIZES.ashlarStone),
    timberWood: makeTimberWood(PBR_SIZES.timberWood),
    plasterStucco: makePlasterStucco(PBR_SIZES.plasterStucco),
    wovenCloth: makeWovenCloth(PBR_SIZES.wovenCloth),
    woolFleece: makeWoolFleece(PBR_SIZES.woolFleece),
  };
}

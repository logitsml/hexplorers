// The sea's fine ripple normals (see ocean.ts), as plain texels: built off the main thread with
// the scenery (render/buildWorker.ts) while the renderer starts, or here when there's no worker.

/** The normal map's size in texels, each way. */
export const DETAIL_SIZE = 512;

/** Wind direction angle (matches WIND_ANGLE in wind.ts without importing Three into the build worker). */
const WIND_ANG = 0.6;

/**
 * The texels (RGBA) of a tileable normal map made from 64 wind-biased integer-frequency sine waves
 * (perfectly periodic, aligned with the island's prevailing wind so WebGL2 and Low never show plaid).
 */
export function detailNormals(size = DETAIL_SIZE, seed = 3): Uint8Array {
  const data = new Uint8Array(size * size * 4);
  let s = seed;
  const rnd = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  const wx = Math.cos(WIND_ANG), wy = Math.sin(WIND_ANG);
  const comps = Array.from({ length: 64 }, () => {
    const fx = Math.round((rnd() - 0.5) * 28);
    const fy = Math.round((rnd() - 0.5) * 28);
    const f = Math.max(1, Math.hypot(fx, fy));
    // Bias amplitude toward waves propagating roughly along the prevailing wind (broad directional spread).
    const align = Math.abs((fx * wx + fy * wy) / f);
    const spread = 0.45 + 0.75 * align * align;
    return { fx, fy, amp: (spread * 0.85) / Math.pow(f, 1.3), ph: rnd() * Math.PI * 2 };
  });
  const h = new Float32Array(size * size);
  const twoPi = (Math.PI * 2) / size;
  const sx = new Float32Array(size), cx = new Float32Array(size);
  const sy = new Float32Array(size), cy = new Float32Array(size);
  // Separable sin(ax + by) = sin(ax)cos(by) + cos(ax)sin(by) makes 512x512 generation ~10x faster.
  for (const c of comps) {
    for (let x = 0; x < size; x++) {
      const ax = c.fx * x * twoPi + c.ph;
      sx[x] = Math.sin(ax) * c.amp;
      cx[x] = Math.cos(ax) * c.amp;
    }
    for (let y = 0; y < size; y++) {
      const ay = c.fy * y * twoPi;
      sy[y] = Math.sin(ay);
      cy[y] = Math.cos(ay);
    }
    for (let y = 0; y < size; y++) {
      const row = y * size, sY = sy[y], cY = cy[y];
      for (let x = 0; x < size; x++) h[row + x] += sx[x] * cY + cx[x] * sY;
    }
  }
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const l = h[y * size + ((x - 1 + size) % size)];
      const r = h[y * size + ((x + 1) % size)];
      const d = h[((y - 1 + size) % size) * size + x];
      const u = h[((y + 1) % size) * size + x];
      const nx = (l - r) * 2.2;
      const ny = (d - u) * 2.2;
      const len = Math.hypot(nx, ny, 1);
      const i = (y * size + x) * 4;
      data[i] = ((nx / len) * 0.5 + 0.5) * 255;
      data[i + 1] = ((ny / len) * 0.5 + 0.5) * 255;
      data[i + 2] = ((1 / len) * 0.5 + 0.5) * 255;
      data[i + 3] = 255;
    }
  return data;
}

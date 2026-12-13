// Water shared by the sea and the land. The breakers that roll in as foam bands on the sea are
// the same ones that surge up the cliffs, raindrops ring the puddles as they ring the sea, and
// refracted underwater caustics dance continuously across the seabed, submerged beaches and rocks.

import type { Node } from 'three/webgpu';
import { Fn, If, float, vec2, vec3, dot, sin, fract, floor, abs, max, pow, smoothstep, sqrt, time, mx_noise_float, mx_worley_noise_vec2 } from 'three/tsl';
import { windDir } from './wind';
import { ultraTier } from '../util/frame';
import { SEA_LEVEL } from '../board/layout';

/** Breakers reaching the coast per second. */
const SURF_RATE = 0.26;

/** Slow warp of the breaker fronts along the coast, so they arrive raggedly. */
export const surfWarp = Fn(([p]: [Node<'vec2'>]) => mx_noise_float(vec3(p.mul(1.3), time.mul(0.1))).mul(0.9));

/**
 * Phase of the breakers at distance `s` (world units) out from the coast: a front at 0.05
 * with a tail behind it to about 0.3, moving shoreward. Non-linear shoaling compresses waves
 * gently as they enter shallow water.
 */
export const surfPhase = (s: Node<'float'>, warp: Node<'float'>) => {
  const shoal = s.add(sqrt(max(s, 0)).mul(0.22));
  return fract(shoal.mul(2.15).add(time.mul(SURF_RATE)).add(warp.mul(0.35)));
};

/** Slow wave-group modulation (0.68..1.0) so every 3rd–4th breaker surges higher up beaches and cliffs. */
export const surfSet = (p: Node<'vec2'>) => sin(time.mul(0.43).add(surfWarp(p).mul(1.4))).mul(0.16).add(0.84);

/** Seconds since the last breaker hit the coast at p. */
export const sinceBreaker = (p: Node<'vec2'>) => fract(surfPhase(float(0), surfWarp(p)).sub(0.05)).div(SURF_RATE);

/**
 * Raindrop rings: two staggered octaves of expanding double-crest capillary ripples, gated to
 * zero cost in dry weather. Returns the surface slope (xz) scaled by the rain level.
 */
export const rainRings = (p: Node<'vec2'>, level: Node<'float'>, density = 9) =>
  Fn(() => {
    const d = vec2(0, 0).toVar();
    If(level.greaterThan(0.01), () => {
      const octave = (q: Node<'vec2'>, rate: number, offset: number, amp: number) => {
        const cell = floor(q);
        const h = fract(sin(dot(cell, vec2(12.9898, 78.233))).mul(43758.5453));
        const h2 = fract(h.mul(7.13));
        const age = fract(time.mul(rate).add(h).add(offset));
        const off = fract(q).sub(vec2(h, h2).mul(0.56).add(0.22));
        const dist = off.length();
        const r = age.mul(0.38);
        // Primary crest + subtle trailing secondary capillary ripple inside it.
        const c1 = smoothstep(0.075, 0.0, abs(dist.sub(r)));
        const c2 = smoothstep(0.055, 0.0, abs(dist.sub(r.mul(0.68)))).mul(0.48);
        const fade = smoothstep(0.0, 0.08, age).mul(age.oneMinus());
        return off.div(dist.max(0.001)).mul(c1.add(c2).mul(fade).mul(amp));
      };
      const r1 = octave(p.mul(density), 0.85, 0, 1.45);
      const r2 = octave(p.mul(density * 1.47).add(vec2(13.7, 29.1)), 1.07, 0.53, 0.85);
      d.assign(r1.add(r2).mul(level));
    });
    return d;
  })();

/**
 * Refracted Voronoi cell-edge underwater caustics projected along the sun ray by water depth.
 * Adds subtle RGB chromatic dispersion on Ultra. Caller should gate to shallow/submerged pixels.
 */
export const underwaterCaustics = (worldPos: Node<'vec3'>, sunDir: Node<'vec3'>, sunColor: Node<'vec3'>, daylight: Node<'float'>, shade: Node<'float'>) =>
  Fn(() => {
    const depth = max(float(SEA_LEVEL).sub(worldPos.y), 0.05);
    const proj = worldPos.xz.sub(sunDir.xz.div(max(sunDir.y, 0.25)).mul(depth.mul(0.65)));
    const drift = windDir.mul(time.mul(0.14));
    const web = (q: Node<'vec2'>) => {
      const c1 = mx_worley_noise_vec2(vec3(q.mul(2.85).add(drift), time.mul(0.45)));
      const c2 = mx_worley_noise_vec2(vec3(q.mul(4.15).sub(drift.mul(0.8)).add(vec2(3.1, 7.4)), time.mul(0.58)));
      const e1 = smoothstep(0.24, 0.0, c1.y.sub(c1.x));
      const e2 = smoothstep(0.22, 0.0, c2.y.sub(c2.x));
      return pow(e1.mul(0.6).add(e2.mul(0.55)).clamp(0, 1), 2.1);
    };
    const sunFade = smoothstep(-0.02, 0.22, sunDir.y);
    const col = vec3(0, 0, 0).toVar();
    If(ultraTier.greaterThan(0.5), () => {
      // Subtle prismatic RGB dispersion along the refracted sun vector on Ultra.
      const disp = sunDir.xz.mul(0.022).mul(depth.clamp(0.15, 1.2));
      const r = web(proj.add(disp));
      const g = web(proj);
      const b = web(proj.sub(disp));
      col.assign(vec3(r, g, b));
    }).Else(() => {
      const v = web(proj);
      col.assign(vec3(v, v, v));
    });
    return col.mul(sunColor).mul(vec3(1.0, 0.98, 0.90)).mul(daylight).mul(sunFade).mul(shade).mul(0.46);
  })();

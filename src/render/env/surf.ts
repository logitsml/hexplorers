// Water shared by the sea and the land. The breakers that roll in as foam bands on the sea are
// the same ones that surge up the cliffs, raindrops ring the puddles as they ring the sea, and
// refracted underwater caustics dance continuously across the seabed, submerged beaches and rocks.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { Fn, If, float, vec2, vec3, vec4, dot, sin, fract, floor, abs, max, mix, pow, smoothstep, sqrt, time, mx_noise_float, positionWorld, normalize, cameraViewMatrix } from 'three/tsl';
import { windDir } from './wind';
import { ultraTier } from '../util/frame';
import { SEA_LEVEL } from '../board/layout';

/**
 * Shared coastal bathymetry (depth below SEA_LEVEL, shelf factor 0..1, and organic sandbar/reef
 * factor 0..1) used by both Ocean's seabed mesh and Seagrass placement so beaches slope gently
 * into turquoise sandbars and seagrass meadows always root cleanly on the floor.
 */
export function seabedDepth(x: number, z: number, s: number): { depth: number; shelf: number; reef: number } {
  const bar = Math.sin(x * 0.85 + Math.cos(z * 0.65) * 1.4) * Math.cos(z * 0.92 - x * 0.35);
  const ledge = Math.sin(x * 2.1 - z * 1.7) * Math.cos(z * 2.3 + x * 1.1);
  const reef = THREE.MathUtils.clamp(0.5 + 0.34 * bar + 0.16 * ledge, 0, 1);
  const shelf = THREE.MathUtils.smoothstep(s, 0.02, 1.95);
  const nearDrop = THREE.MathUtils.smoothstep(s, -0.04, 0.45);
  const barLift = (reef - 0.5) * 0.24 * THREE.MathUtils.smoothstep(s, 0.06, 0.35) * (1 - THREE.MathUtils.smoothstep(s, 1.2, 2.2));
  const depth = 0.09 + nearDrop * 0.26 + shelf * 3.25 + Math.max(0, s - 6) * 0.15 - barLift;
  return { depth: Math.max(0.08, depth), shelf, reef };
}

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

/** Slow wave-group modulation (0.68..1.0) from an already-computed surfWarp value. */
export const surfSetFromWarp = (warp: Node<'float'>) => sin(time.mul(0.43).add(warp.mul(1.4))).mul(0.16).add(0.84);

/** Slow wave-group modulation (0.68..1.0) so every 3rd–4th breaker surges higher up beaches and cliffs. */
export const surfSet = (p: Node<'vec2'>) => surfSetFromWarp(surfWarp(p));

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
        // Keep each drop centre >= 0.32 inside its cell so the expanding ring (max 0.24 + 0.055) never clips cell walls.
        const off = fract(q).sub(vec2(h, h2).mul(0.36).add(0.32));
        const dist = off.length();
        const r = age.mul(0.24);
        // Primary crest + subtle trailing secondary capillary ripple inside it.
        const c1 = smoothstep(0.055, 0.0, abs(dist.sub(r)));
        const c2 = smoothstep(0.04, 0.0, abs(dist.sub(r.mul(0.68)))).mul(0.48);
        const fade = smoothstep(0.0, 0.1, age).mul(smoothstep(1.0, 0.35, age));
        return off.div(dist.max(0.001)).mul(c1.add(c2).mul(fade).mul(amp));
      };
      const r1 = octave(p.mul(density), 0.85, 0, 1.45);
      const r2 = octave(p.mul(density * 1.47).add(vec2(13.7, 29.1)), 1.07, 0.53, 0.85);
      d.assign(r1.add(r2).mul(level));
    });
    return d;
  })();

/**
 * Dimensionless cellular underwater caustic pattern (0..1 per RGB channel, with Ultra prismatic
 * dispersion) projected along the light ray by water depth.
 */
export const causticPattern = (worldPos: Node<'vec3'>, sunDir: Node<'vec3'>) =>
  Fn(() => {
    const depth = max(float(SEA_LEVEL).sub(worldPos.y), 0.05);
    const sDir = sunDir.normalize();
    const proj = worldPos.xz.sub(sDir.xz.div(max(sDir.y, 0.25)).mul(depth.mul(0.65)));
    const drift = windDir.mul(time.mul(0.14));
    const t1 = time.mul(0.95);
    const t2 = time.mul(0.74);
    const primary = (q: Node<'vec2'>) => {
      const p1 = q.mul(4.2).add(drift.mul(2.4));
      const w1 = sin(p1.x.add(sin(p1.y.mul(1.18).add(t1)).mul(1.25)).add(t2));
      const w2 = sin(p1.y.mul(0.96).sub(p1.x.mul(0.54)).add(sin(p1.x.mul(1.24).sub(t1.mul(0.82))).mul(1.2)).sub(t2.mul(1.1)));
      return pow(float(1).sub(abs(w1.add(w2).mul(0.5))), 2.8);
    };
    const fine = (q: Node<'vec2'>) => {
      const p2 = vec2(q.x.mul(0.72).sub(q.y.mul(0.69)), q.x.mul(0.69).add(q.y.mul(0.72))).mul(6.1).sub(drift.mul(1.9));
      const w3 = sin(p2.x.add(sin(p2.y.mul(1.12).sub(t2)).mul(1.15)).add(t1.mul(0.9)));
      return pow(float(1).sub(abs(w3)), 3.2);
    };
    const f = fine(proj).mul(0.45);
    const col = vec3(0, 0, 0).toVar();
    If(ultraTier.greaterThan(0.5), () => {
      // Subtle prismatic RGB dispersion along the refracted sun vector on Ultra (2 primary evals + symmetric opposite-edge blue fringe).
      const disp = sDir.xz.mul(0.022).mul(depth.clamp(0.15, 1.2));
      const g0 = primary(proj);
      const r0 = primary(proj.add(disp));
      const b0 = g0.mul(1.85).sub(r0.mul(0.85)).clamp(0, 1);
      col.assign(vec3(r0, g0, b0).mul(0.72).add(f).clamp(0, 1));
    }).Else(() => {
      const v = primary(proj).mul(0.72).add(f).clamp(0, 1);
      col.assign(vec3(v, v, v));
    });
    return col;
  })();

/**
 * Shadow-coupled, energy-conserving underwater caustic lighting model: modulates incoming direct
 * light (which already carries 4096px PCF shadows, cloud shadows and clustered harbour lamps)
 * below SEA_LEVEL so real pier, boat, cliff and whale shadows carve cleanly through dancing
 * caustics with true N·L shading and zero highlight blowout.
 */
class CausticLightingModel extends THREE.PhysicalLightingModel {
  private sunView!: Node<'vec3'>;
  private causticMod!: Node<'vec3'>;

  constructor(
    private sunDir: Node<'vec3'>,
    private maxDepth: number,
  ) {
    super();
  }

  start(builder: THREE.NodeBuilder) {
    // Initialize sunView and causticMod BEFORE super.start(builder), which invokes direct() and indirect().
    this.sunView = normalize(cameraViewMatrix.mul(vec4(this.sunDir, 0)).xyz).toConst('causticSunView');
    // Compute the underwater caustic focal modulation ONCE per fragment outside all light loops,
    // skipping completely above water or after sunset.
    const subDepth = float(SEA_LEVEL).sub(positionWorld.y);
    const subFade = smoothstep(float(SEA_LEVEL + 0.015), float(SEA_LEVEL - 0.025), positionWorld.y).mul(
      smoothstep(float(this.maxDepth), float(this.maxDepth * 0.35), subDepth),
    );
    this.causticMod = Fn(() => {
      const m = vec3(1, 1, 1).toVar();
      If(subFade.greaterThan(0.005).and(this.sunDir.y.greaterThan(0.01)), () => {
        const c = causticPattern(positionWorld, this.sunDir);
        // Energy-conserving focal modulation: dark troughs (0.74) and bright refracted webs (1.68).
        m.assign(mix(vec3(1, 1, 1), vec3(0.74).add(c.mul(0.94)), subFade));
      });
      return m;
    })().toConst('causticMod');
    super.start(builder);
  }

  direct(lightData: Parameters<THREE.PhysicalLightingModel['direct']>[0], builder: THREE.NodeBuilder) {
    const lightDirection = lightData.lightDirection as Node<'vec3'>;
    const lightColor = lightData.lightColor as Node<'vec3'>;
    const isSun = dot(lightDirection, this.sunView).greaterThan(0.995);
    super.direct({ ...lightData, lightColor: isSun.select(lightColor.mul(this.causticMod), lightColor) }, builder);
  }
}

/** Attach shadow-coupled underwater caustics to any submerged or coastal MeshStandardNodeMaterial. */
export function withUnderwaterCaustics(m: THREE.MeshStandardNodeMaterial, sunDir: Node<'vec3'>, maxDepth = 3.2) {
  m.setupLightingModel = () => new CausticLightingModel(sunDir, maxDepth);
}

/** Legacy additive helper kept for compatibility if anything needs standalone caustic radiance. */
export const underwaterCaustics = (worldPos: Node<'vec3'>, sunDir: Node<'vec3'>, sunColor: Node<'vec3'>, daylight: Node<'float'>, shade: Node<'float'>) => {
  const sunFade = smoothstep(-0.02, 0.22, sunDir.y);
  return causticPattern(worldPos, sunDir).mul(sunColor).mul(vec3(1.0, 0.98, 0.90)).mul(daylight).mul(sunFade).mul(shade).mul(0.28);
};

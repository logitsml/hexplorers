// Surface detail painted in the shader for models built from flat vertex colours: roof
// courses, masonry, kerb joints, whitewash, a sooty brick kiln, ship planking and sailcloth.
// A per-vertex `surface` id (set while a model is assembled, see MeshBuilder.surfaceId) says
// which pattern a part gets. Patterns run in the model's own space, at sizes chosen to read at
// play distance, and fade out before a pixel is too coarse to resolve them (no shimmer).

import type { Node } from 'three/webgpu';
import { Fn, If, float, vec3, vec4, abs, floor, fract, sin, max, min, mix, smoothstep, step, atan, dFdx, dFdy, positionWorld, modelWorldMatrix, mx_noise_float } from 'three/tsl';

type F = Node<'float'>;
type V3 = Node<'vec3'>;
type V4 = Node<'vec4'>;

export const SURFACE = {
  plain: 0,
  /** Tile or shingle courses, each lower edge shadowed. */
  roof: 1,
  /** Coursed stone blocks with mortar joints (flagstones on top faces). */
  stone: 2,
  /** Kerb stones jointed along the road. */
  kerb: 3,
  /** Weathered whitewash: mottling, faint courses, rain streaks, grime at the foot. */
  whitewash: 4,
  /** A brick kiln: broad mottling and soot above the fire mouth and at the chimney. */
  kiln: 5,
  /** Ship's planking: plank seams along the hull, deck boards on top. */
  planks: 6,
  /** Sailcloth: panel seams and weathering. */
  canvas: 7,
  /** The lighthouse's red and white bands (coloured in its own material). */
  stripes: 8,
  /** Dressed timber beams, posts, doors and frames with fine longitudinal wood grain. */
  timber: 9,
  /** Hand-troweled limewash stucco with gentle relief and damp splashback near footings. */
  plaster: 10,
  /** Forged iron, brushed brass and bronze fittings with metallic sheen. */
  metal: 11,
  /** Still water in stone wells and wooden pasture troughs (low roughness, gentle surface shimmer). */
  water: 12,
} as const;

/** World units per model unit (the object's scale, including its parents'). */
export const worldScale = modelWorldMatrix.mul(vec4(1, 0, 0, 0)).xyz.length();

/** World units covered by this pixel. */
const footprint = Fn(() => max(dFdx(positionWorld).length(), dFdy(positionWorld).length()))();

/**
 * 1 while a pattern with this period (world units) spans several pixels, 0 before it aliases.
 * `pixel` is the footprint, evaluated once before any branching (a node first used inside one
 * branch of an If chain is computed only there, and reads as unset in the others).
 */
const keep = (pixel: F, period: F) => smoothstep(0.5, 0.18, pixel.div(period));

/** Hash of two numbers, 0..1. */
export const hash2 = (a: F, b: F) => fract(sin(a.mul(12.9898).add(b.mul(78.233))).mul(43758.5453));

/** Horizontal courses of height h, returning (albedo shade, stepped bump height). */
function courses(p: V3, n: V3, h: number, scale: F, pixel: F) {
  const cy = p.y.div(h);
  const row = floor(cy);
  const fy = fract(cy);
  const lip = smoothstep(0, 0.28, fy).mul(0.15).add(0.85);
  // On pitched gable planes run columns along the dominant horizontal axis; on conical turrets
  // wrap cleanly around the circumference so tiles never pinch or stretch along the -45° diagonal.
  const curved = smoothstep(0.08, 0.28, abs(n.x).mul(abs(n.z)).mul(4));
  const planarU = abs(n.x).greaterThan(abs(n.z)).select(p.z, p.x);
  const polarU = atan(p.z, p.x).mul(p.xz.length().max(0.025));
  const across = mix(planarU, polarU, curved);
  const tile = hash2(row, floor(across.div(h * 1.55).add(row.mul(0.5)))).sub(0.5).mul(0.13).add(1);
  const k = keep(pixel, scale.mul(h));
  return { shade: mix(float(1), lip.mul(tile), k), bump: fy.mul(k) };
}

/** Coursed blocks: courses of height h, blocks w long and staggered, darker recessed mortar. */
function masonry(p: V3, n: V3, h: number, w: number, scale: F, pixel: F) {
  // Smooth horizontal triplanar blend eliminates the hard 45° vertical seam on cylindrical towers
  // and stone wells while keeping flat walls and top flagstones razor-sharp.
  const top = step(0.7, abs(n.y));
  const up = mix(p.y, p.z, top);
  const cy = up.div(h);
  const row = floor(cy);
  const fy = fract(cy);
  const horiz = smoothstep(0, 0.08, fy);
  const sampleFace = (along: F) => {
    const cx = along.div(w).add(row.mul(0.5));
    const fx = fract(cx);
    const blk = horiz.mul(smoothstep(0, 0.05, fx)).mul(smoothstep(1, 0.95, fx));
    const sh = mix(float(0.8), float(1), blk).mul(hash2(row, floor(cx)).sub(0.5).mul(0.18).add(1));
    return { blk, sh };
  };
  const faceX = sampleFace(p.z);
  const faceZ = sampleFace(p.x);
  const wX = smoothstep(0.32, 0.68, abs(n.x).div(abs(n.x).add(abs(n.z)).max(0.001))).mul(top.oneMinus());
  const block = mix(faceZ.blk, faceX.blk, wX);
  const shade = mix(faceZ.sh, faceX.sh, wX);
  const k = keep(pixel, scale.mul(h));
  return { shade: mix(float(1), shade, k), bump: block.mul(k) };
}

/**
 * Per-surface PBR channels for a model point `p` with geometry normal `n`:
 * x = albedo shade multiplier, y = micro-relief bump height (0..1), z = base roughness, w = metalness.
 */
export function surfacePBR(id: F, p: V3, n: V3, worldUnits: F): V4 {
  return Fn(() => {
    const out = vec4(1, 0, 0.72, 0).toVar();
    const pixel = footprint.toVar();
    const scale = worldUnits.toVar();
    If(id.lessThan(0.5), () => {
      out.assign(vec4(1, 0, 0.68, 0));
    })
      .ElseIf(id.lessThan(1.5), () => {
        // Satin fired-clay roof tiles with stepped shingle relief and close-up clay/seam micro-grain.
        const c = courses(p, n, 0.0135, scale, pixel);
        const fineK = keep(pixel, scale.mul(0.0045));
        const clay = float(0).toVar();
        If(fineK.greaterThan(0.002), () => {
          clay.assign(mx_noise_float(p.mul(220)).mul(0.045).mul(fineK));
        });
        out.assign(vec4(c.shade.mul(clay.add(1)), c.bump.mul(0.95).add(clay.mul(2.5)), 0.46, 0));
      })
      .ElseIf(id.lessThan(2.5), () => {
        // Dressed ashlar masonry with recessed mortar joints and close-up chiseled stone pores.
        const m = masonry(p, n, 0.024, 0.042, scale, pixel);
        const fineK = keep(pixel, scale.mul(0.005));
        const grit = float(0).toVar();
        If(fineK.greaterThan(0.002), () => {
          grit.assign(mx_noise_float(p.mul(190)).mul(0.055).mul(fineK));
          const microK = keep(pixel, scale.mul(0.0025));
          If(microK.greaterThan(0.002), () => {
            grit.addAssign(mx_noise_float(p.mul(410)).mul(0.03).mul(microK));
          });
        });
        out.assign(vec4(m.shade.mul(grit.add(1)), m.bump.mul(0.9).add(grit.mul(3.2)), 0.84, 0));
      })
      .ElseIf(id.lessThan(3.5), () => {
        // Kerb stones a ninth of the road long: thin recessed joints, each stone a slightly different shade.
        const u = p.x.div(0.0733).add(0.5);
        const f = fract(u);
        const joint = smoothstep(0.045, 0.0, min(f, f.oneMinus())).mul(keep(pixel, scale.mul(0.012)));
        const stone = hash2(floor(u), float(3.1)).sub(0.5).mul(0.1).mul(keep(pixel, scale.mul(0.0733))).add(1);
        out.assign(vec4(stone.mul(joint.mul(0.3).oneMinus()), joint.oneMinus().mul(0.65), 0.82, 0));
      })
      .ElseIf(id.lessThan(4.5), () => {
        const mottle = mx_noise_float(p.mul(45)).mul(0.045).mul(keep(pixel, scale.mul(0.022)));
        const course = mix(float(1), smoothstep(0, 0.12, fract(p.y.div(0.022))).mul(0.03).add(0.97), keep(pixel, scale.mul(0.022)));
        const streak = smoothstep(0.35, 0.8, mx_noise_float(vec3(atan(p.z, p.x).mul(7), p.y.mul(9), 0.5))).mul(0.07);
        const grime = smoothstep(0.075, 0.025, p.y).mul(0.14);
        out.assign(vec4(mottle.add(1).mul(course).mul(float(1).sub(streak).sub(grime)), mottle.mul(5), 0.88, 0));
      })
      .ElseIf(id.lessThan(5.5), () => {
        const cell = hash2(floor(atan(p.z, p.x).mul(12 / Math.PI)), floor(p.y.div(0.018)));
        const mottle = cell.sub(0.5).mul(0.2).mul(keep(pixel, scale.mul(0.035)))
          .add(mx_noise_float(p.mul(38)).mul(0.1))
          .add(mx_noise_float(p.mul(110)).mul(0.05).mul(keep(pixel, scale.mul(0.009))));
        const above = p.y.sub(0.034);
        const width = above.max(0).mul(0.55).add(0.012);
        const plume = smoothstep(width, width.mul(0.3), abs(p.x)).mul(smoothstep(0.02, 0.045, p.z)).mul(smoothstep(0.085, 0.045, p.y)).mul(smoothstep(0.03, 0.04, p.y));
        const chimney = smoothstep(0.115, 0.138, p.y);
        const soot = max(plume, chimney.mul(0.8)).mul(mx_noise_float(p.mul(60)).mul(0.3).add(0.85)).clamp(0, 1);
        out.assign(vec4(mottle.add(1).mul(mix(float(1), float(0.16), soot)), mottle.mul(2.5), mix(float(0.86), float(0.95), soot), 0));
      })
      .ElseIf(id.lessThan(6.5), () => {
        // Strakes along the hull; oiled deck planks on top, with fine wood-fibre grain close up.
        const top = step(0.7, abs(n.y));
        const across = mix(p.y.div(0.05), p.z.div(0.07), top);
        const f = fract(across);
        const seam = smoothstep(0.08, 0.0, min(f, f.oneMinus())).mul(keep(pixel, scale.mul(0.012)));
        const board = hash2(floor(across), top).sub(0.5).mul(0.14).mul(keep(pixel, scale.mul(0.05))).add(1);
        const grainK = keep(pixel, scale.mul(0.004));
        const grain = float(0).toVar();
        If(grainK.greaterThan(0.002), () => {
          grain.assign(mx_noise_float(p.mul(vec3(80, 260, 260))).mul(0.05).mul(grainK));
        });
        out.assign(vec4(board.mul(seam.mul(0.35).oneMinus()).mul(grain.add(1)), seam.oneMinus().mul(0.7).add(grain.mul(2.5)), 0.56, 0));
      })
      .ElseIf(id.lessThan(7.5), () => {
        // Woven canvas sailcloth panels with subtle thread weave close up, matte finish.
        const f = fract(p.x.div(0.11));
        const seam = smoothstep(0.06, 0.0, min(f, f.oneMinus())).mul(keep(pixel, scale.mul(0.02)));
        const weather = mx_noise_float(p.mul(7)).mul(0.05);
        const weaveK = keep(pixel, scale.mul(0.003));
        const weave = float(0).toVar();
        If(weaveK.greaterThan(0.002), () => {
          weave.assign(mx_noise_float(p.mul(320)).mul(0.035).mul(weaveK));
        });
        out.assign(vec4(seam.mul(0.12).oneMinus().mul(weather.add(weave).add(1)), seam.mul(0.45).add(weave.mul(2)), 0.92, 0));
      })
      .ElseIf(id.lessThan(8.5), () => {
        out.assign(vec4(1, 0, 0.72, 0));
      })
      .ElseIf(id.lessThan(9.5), () => {
        // Dressed timber beams, fence posts and doors: longitudinal wood grain and subtle weathered fibres.
        const grainK = keep(pixel, scale.mul(0.0045));
        const g = float(0).toVar();
        If(grainK.greaterThan(0.002), () => {
          g.assign(mx_noise_float(p.mul(vec3(260, 65, 260))).mul(0.075).mul(grainK));
        });
        out.assign(vec4(g.add(1), g.mul(3.4), 0.78, 0));
      })
      .ElseIf(id.lessThan(10.5), () => {
        // Hand-troweled limewash stucco: warm matte finish, delicate trowel texture and base splashback AO.
        const plasterK = keep(pixel, scale.mul(0.006));
        const trowel = float(0).toVar();
        If(plasterK.greaterThan(0.002), () => {
          trowel.assign(mx_noise_float(p.mul(135)).mul(0.038).mul(plasterK));
        });
        const splash = smoothstep(0.036, 0.014, p.y).mul(0.08);
        out.assign(vec4(trowel.add(1).mul(splash.oneMinus()), trowel.mul(2.6), 0.88, 0));
      })
      .ElseIf(id.lessThan(11.5), () => {
        // Forged iron, bronze and brass fittings: subtle directional brush grain with real metalness.
        const brushK = keep(pixel, scale.mul(0.004));
        const br = float(0).toVar();
        If(brushK.greaterThan(0.002), () => {
          br.assign(mx_noise_float(p.mul(vec3(280, 120, 280))).mul(0.04).mul(brushK));
        });
        out.assign(vec4(br.add(1), br.mul(1.8), 0.32, 0.82));
      })
      .ElseIf(id.lessThan(12.5), () => {
        // Still water inside stone wells and pasture troughs: glassy surface with delicate micro-ripples.
        const ripK = keep(pixel, scale.mul(0.005));
        const rip = float(0).toVar();
        If(ripK.greaterThan(0.002), () => {
          rip.assign(mx_noise_float(p.mul(160)).mul(0.04).mul(ripK));
        });
        out.assign(vec4(float(1), rip.mul(1.2), 0.06, 0));
      });
    return out;
  })() as unknown as V4;
}

/**
 * Shade (a multiplier on the surface colour) for a model point `p` with geometry normal `n`.
 * `scale` converts the model's units to world units, for filtering.
 */
export function surfaceShade(id: F, p: V3, n: V3, worldUnits: F): F {
  return surfacePBR(id, p, n, worldUnits).x;
}

/** The lighthouse's bands: white and red, every 0.27 model units up the tower. */
export function lighthouseBands(p: V3): V3 {
  const band = step(0.5, fract(p.y.sub(0.3).div(0.54)));
  return mix(vec3(0.89, 0.86, 0.81), vec3(0.55, 0.035, 0.026), band);
}

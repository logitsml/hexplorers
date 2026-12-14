// Surface detail painted in the shader for models built from flat vertex colours: roof
// shingles, dressed ashlar, kerb joints, whitewash, a sooty brick kiln, ship planking,
// woven sailcloth, timber grain, hand-troweled limewash, forged/brushed metal, fired brick
// and needle-felted merino wool. A per-vertex `surface` id (set while a model is assembled,
// see MeshBuilder.surfaceId) selects the recipe; worker-baked mipmapped PBR maps drive
// 1-pixel-sharp tangent normals, cavity AO and physical roughness with zero distance shimmer.

import type { Node } from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  atan,
  dFdx,
  dFdy,
  dot,
  float,
  floor,
  fract,
  max,
  min,
  mix,
  mx_noise_float,
  positionWorld,
  sin,
  smoothstep,
  step,
  vec2,
  vec3,
  vec4,
  vertexColor,
  modelWorldMatrix,
} from 'three/tsl';
import {
  packTangentPbr,
  pbrTextures,
  perturbModelNormal,
  sampleGrad2D,
  sampleTriplanarLocal,
  unpackTangentDN,
} from './pbrTextures';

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
  /** A brick kiln: cylindrical courses and soot above the fire mouth and at the chimney. */
  kiln: 5,
  /** Ship's planking: plank seams along the hull, deck boards on top. */
  planks: 6,
  /** Sailcloth: panel seams and woven linen threads. */
  canvas: 7,
  /** The lighthouse's red and white bands (coloured in its own material). */
  stripes: 8,
  /** Dressed timber beams, posts, doors and frames with axis-aligned cathedral wood grain. */
  timber: 9,
  /** Hand-troweled limewash stucco with gentle relief and damp splashback near footings. */
  plaster: 10,
  /** Forged iron, brushed brass and bronze fittings with metallic sheen. */
  metal: 11,
  /** Still water in stone wells and wooden pasture troughs (low roughness, gentle surface shimmer). */
  water: 12,
  /** Running-bond fired clay brick (chimneys, foundry walls, hearths). */
  brick: 13,
  /** Plush needle-felted merino wool fleece for cute sheep and lambs. */
  wool: 14,
  /** Soft matte velvet hide for sheep faces, ears and dark legs. */
  velvet: 15,
  /** Glossy wet eyes and tiny noses with crisp sky/sun specular catchlights. */
  gloss: 16,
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

/**
 * Per-surface PBR channels for a model point `p` with geometry normal `n`, packed via
 * `packTangentPbr(dNLocal, shade, rough, n)`:
 *   x, y = tangent-plane normal perturbation (unpack with `surfaceNormal`)
 *   z    = albedo shade multiplier (cavity AO × course variation × weathering)
 *   w    = physical micro-roughness (0..1)
 */
export function surfacePBR(id: F, p: V3, n: V3, worldUnits: F): V4 {
  const tex = pbrTextures();
  return Fn(() => {
    // Hoist all screen derivatives unconditionally above the If/ElseIf chain so Three.js r186
    // WGSL lowering emits uniform derivative calls once with zero redeclaration or uniformity issues.
    const dpx = dFdx(p).toVar();
    const dpy = dFdy(p).toVar();
    const pixel = footprint.toVar();
    const scale = worldUnits.toVar();
    const vc = vertexColor().rgb;
    const dN = vec3(0, 0, 0).toVar();
    const shade = float(1).toVar();
    const rough = float(0.68).toVar();

    If(id.lessThan(0.5), () => {
      // Plain painted wood / ceramic default.
      rough.assign(0.68);
    })
      .ElseIf(id.lessThan(1.5), () => {
        // Satin fired-clay roof shingles: gable planar wrap blended with conical turret polar wrap.
        const curved = smoothstep(0.08, 0.28, abs(n.x).mul(abs(n.z)).mul(4));
        const isX = abs(n.x).greaterThan(abs(n.z));
        const planarU = isX.select(p.z, p.x);
        const dPlanX = isX.select(dpx.z, dpx.x);
        const dPlanY = isX.select(dpy.z, dpy.x);
        const rad = p.xz.length().max(0.025);
        const polarU = atan(p.z, p.x).mul(rad);
        // Smooth circumferential tangent derivative avoids any seam jump across atan's ±π branch cut.
        const tanXZ = vec2(p.z.negate(), p.x).div(rad);
        const dPolX = dot(tanXZ, dpx.xz);
        const dPolY = dot(tanXZ, dpy.xz);
        const uScale = 5.9;
        const vScale = 9.2;
        const u = mix(planarU, polarU, curved).mul(uScale);
        const v = p.y.mul(vScale);
        const dux = mix(dPlanX, dPolX, curved).mul(uScale);
        const duy = mix(dPlanY, dPolY, curved).mul(uScale);
        const s = sampleGrad2D(tex.roofShingle, vec2(u, v), vec2(dux, dpx.y.mul(vScale)), vec2(duy, dpy.y.mul(vScale)));
        const row = floor(v.mul(8));
        const col = floor(u.mul(8).add(row.mod(2).mul(0.5)));
        const tileTint = hash2(row, col).sub(0.5).mul(0.11).mul(keep(pixel, scale.mul(0.0135))).add(1);
        const gAxis = isX.select(vec3(0, 0, s.nx), vec3(s.nx, 0, 0));
        const cAxis = vec3(tanXZ.x.mul(s.nx), float(0), tanXZ.y.mul(s.nx));
        dN.assign(mix(gAxis, cAxis, curved).add(vec3(0, s.ny, 0)).mul(0.85));
        shade.assign(mix(float(0.64), float(1.06), s.ao).mul(tileTint));
        rough.assign(s.rough.clamp(0.4, 0.86));
      })
      .ElseIf(id.lessThan(2.5), () => {
        // Dressed ashlar masonry: seamless horizontal wall blend + XZ flagstones on top faces.
        const top = step(0.7, abs(n.y));
        const su = 5.8;
        const sv = 5.2;
        const sX = sampleGrad2D(tex.ashlarStone, vec2(p.z.mul(su), p.y.mul(sv)), vec2(dpx.z.mul(su), dpx.y.mul(sv)), vec2(dpy.z.mul(su), dpy.y.mul(sv)));
        const sZ = sampleGrad2D(tex.ashlarStone, vec2(p.x.mul(su), p.y.mul(sv)), vec2(dpx.x.mul(su), dpx.y.mul(sv)), vec2(dpy.x.mul(su), dpy.y.mul(sv)));
        const sT = sampleGrad2D(tex.ashlarStone, p.xz.mul(sv), dpx.xz.mul(sv), dpy.xz.mul(sv));
        const wX = smoothstep(0.32, 0.68, abs(n.x).div(abs(n.x).add(abs(n.z)).max(0.001)));
        const wallDN = mix(vec3(sZ.nx, sZ.ny, 0), vec3(0, sX.ny, sX.nx), wX);
        const topDN = vec3(sT.nx, 0, sT.ny);
        const wallAo = mix(sZ.ao, sX.ao, wX);
        const wallRough = mix(sZ.rough, sX.rough, wX);
        const ao = mix(wallAo, sT.ao, top);
        const splash = smoothstep(0.032, 0.004, p.y).mul(0.08).mul(top.oneMinus());
        dN.assign(mix(wallDN, topDN, top).mul(0.92));
        shade.assign(mix(float(0.64), float(1.08), ao).mul(splash.oneMinus()));
        rough.assign(mix(wallRough, sT.rough, top).clamp(0.62, 0.96));
      })
      .ElseIf(id.lessThan(3.5), () => {
        // Kerb stones a ninth of the road long: crisp bevelled joints + dressed stone texture.
        const u = p.x.div(0.0733).add(0.5);
        const f = fract(u);
        const kJoint = keep(pixel, scale.mul(0.012));
        const joint = smoothstep(0.055, 0.0, min(f, f.oneMinus())).mul(kJoint);
        const edgeSlope = smoothstep(0.08, 0.0, f).sub(smoothstep(0.92, 1.0, f)).mul(kJoint);
        const stoneTint = hash2(floor(u), float(3.1)).sub(0.5).mul(0.1).mul(keep(pixel, scale.mul(0.0733))).add(1);
        const s = sampleTriplanarLocal(tex.ashlarStone, p, n, 6.2, dpx, dpy);
        dN.assign(s.dN.mul(0.45).add(vec3(edgeSlope.mul(0.75), 0, 0)));
        shade.assign(stoneTint.mul(joint.mul(0.32).oneMinus()).mul(mix(float(0.84), float(1.04), s.ao)));
        rough.assign(mix(s.rough.clamp(0.7, 0.94), float(0.95), joint));
      })
      .ElseIf(id.lessThan(4.5), () => {
        // Weathered windmill whitewash: hand-troweled stucco, faint underlying courses, rain streaks & foot grime.
        const s = sampleTriplanarLocal(tex.plasterStucco, p, n, 4.8, dpx, dpy);
        const course = mix(float(1), smoothstep(0, 0.12, fract(p.y.div(0.022))).mul(0.035).add(0.965), keep(pixel, scale.mul(0.022)));
        const streak = smoothstep(0.35, 0.8, mx_noise_float(vec3(atan(p.z, p.x).mul(7), p.y.mul(9), 0.5))).mul(0.07);
        const grime = smoothstep(0.075, 0.025, p.y).mul(0.14);
        dN.assign(s.dN.mul(0.58));
        shade.assign(mix(float(0.84), float(1.05), s.ao).mul(course).mul(float(1).sub(streak).sub(grime)));
        rough.assign(s.rough.clamp(0.82, 0.95));
      })
      .ElseIf(id.lessThan(5.5), () => {
        // Cylindrical brick kiln with polar running-bond bricks + firebox & chimney soot plume.
        const rad = p.xz.length().max(0.02);
        const polarU = atan(p.z, p.x).mul(rad);
        const tanXZ = vec2(p.z.negate(), p.x).div(rad);
        const dPolX = dot(tanXZ, dpx.xz);
        const dPolY = dot(tanXZ, dpy.xz);
        const su = 7.8;
        const sv = 8.4;
        const s = sampleGrad2D(tex.ashlarStone, vec2(polarU.mul(su), p.y.mul(sv)), vec2(dPolX.mul(su), dpx.y.mul(sv)), vec2(dPolY.mul(su), dpy.y.mul(sv)));
        const cell = hash2(floor(atan(p.z, p.x).mul(12 / Math.PI)), floor(p.y.div(0.018)));
        const brickTint = cell.sub(0.5).mul(0.18).mul(keep(pixel, scale.mul(0.035))).add(1);
        const above = p.y.sub(0.034);
        const width = above.max(0).mul(0.55).add(0.012);
        const plume = smoothstep(width, width.mul(0.3), abs(p.x)).mul(smoothstep(0.02, 0.045, p.z)).mul(smoothstep(0.085, 0.045, p.y)).mul(smoothstep(0.03, 0.04, p.y));
        const chimney = smoothstep(0.115, 0.138, p.y);
        const soot = max(plume, chimney.mul(0.82)).mul(mx_noise_float(p.mul(60)).mul(0.3).add(0.85)).clamp(0, 1);
        dN.assign(vec3(tanXZ.x.mul(s.nx), s.ny, tanXZ.y.mul(s.nx)).mul(0.85));
        shade.assign(mix(float(0.68), float(1.06), s.ao).mul(brickTint).mul(mix(float(1), float(0.16), soot)));
        rough.assign(mix(s.rough.clamp(0.74, 0.94), float(0.96), soot));
      })
      .ElseIf(id.lessThan(6.5), () => {
        // Ship hull strakes along X/Y and oiled deck planks along X/Z.
        const top = step(0.7, abs(n.y));
        const su = 3.8;
        const svSide = 3.4;
        const svTop = 2.6;
        const sSide = sampleGrad2D(tex.timberWood, vec2(p.x.mul(su), p.y.mul(svSide)), vec2(dpx.x.mul(su), dpx.y.mul(svSide)), vec2(dpy.x.mul(su), dpy.y.mul(svSide)));
        const sTop = sampleGrad2D(tex.timberWood, vec2(p.x.mul(su), p.z.mul(svTop)), vec2(dpx.x.mul(su), dpx.z.mul(svTop)), vec2(dpy.x.mul(su), dpy.z.mul(svTop)));
        dN.assign(mix(vec3(sSide.nx, sSide.ny, 0), vec3(sTop.nx, 0, sTop.ny), top).mul(0.8));
        shade.assign(mix(float(0.68), float(1.06), mix(sSide.ao, sTop.ao, top)));
        rough.assign(mix(sSide.rough, sTop.rough, top).mul(0.86).clamp(0.46, 0.82));
      })
      .ElseIf(id.lessThan(7.5), () => {
        // Woven canvas sails, awnings & tents: crisp linen threads + stitched panel seams.
        const isX = abs(n.x).greaterThan(abs(n.z));
        const across = isX.select(p.z, p.x);
        const dax = isX.select(dpx.z, dpx.x);
        const day = isX.select(dpy.z, dpy.x);
        const sc = 13.5;
        const s = sampleGrad2D(tex.wovenCloth, vec2(across.mul(sc), p.y.mul(sc)), vec2(dax.mul(sc), dpx.y.mul(sc)), vec2(day.mul(sc), dpy.y.mul(sc)));
        const f = fract(p.x.div(0.11));
        const seam = smoothstep(0.06, 0.0, min(f, f.oneMinus())).mul(keep(pixel, scale.mul(0.02)));
        const weather = mx_noise_float(p.mul(7)).mul(0.045);
        const clothDN = isX.select(vec3(0, s.ny, s.nx), vec3(s.nx, s.ny, 0));
        dN.assign(clothDN.mul(0.58));
        shade.assign(mix(float(0.84), float(1.05), s.ao).mul(seam.mul(0.12).oneMinus()).mul(weather.add(1)));
        rough.assign(s.rough.clamp(0.84, 0.96));
      })
      .ElseIf(id.lessThan(8.5), () => {
        // Lighthouse painted masonry bands: faint stucco relief beneath marine enamel.
        const s = sampleTriplanarLocal(tex.plasterStucco, p, n, 3.8, dpx, dpy);
        dN.assign(s.dN.mul(0.32));
        shade.assign(mix(float(0.92), float(1.03), s.ao));
        rough.assign(0.7);
      })
      .ElseIf(id.lessThan(9.5), () => {
        // Dressed timber beams, posts, fence rails, eaves & doors: axis-aware cathedral wood grain.
        const top = step(0.58, abs(n.y));
        const sideX = step(abs(n.z), abs(n.x)).mul(top.oneMinus());
        const sideZ = top.oneMinus().mul(sideX.oneMinus());
        const su = 4.4;
        const sv = 5.6;
        // Top faces: grain along X; Z-facing walls/rails/lintels: grain along X; X-facing posts/jambs: grain along Y.
        const sTop = sampleGrad2D(tex.timberWood, vec2(p.x.mul(su), p.z.mul(sv)), vec2(dpx.x.mul(su), dpx.z.mul(sv)), vec2(dpy.x.mul(su), dpy.z.mul(sv)));
        const sZ = sampleGrad2D(tex.timberWood, vec2(p.x.mul(su), p.y.mul(sv)), vec2(dpx.x.mul(su), dpx.y.mul(sv)), vec2(dpy.x.mul(su), dpy.y.mul(sv)));
        const sX = sampleGrad2D(tex.timberWood, vec2(p.y.mul(su), p.z.mul(sv)), vec2(dpx.y.mul(su), dpx.z.mul(sv)), vec2(dpy.y.mul(su), dpy.z.mul(sv)));
        const dNTop = vec3(sTop.nx, 0, sTop.ny);
        const dNZ = vec3(sZ.nx, sZ.ny, 0);
        const dNX = vec3(0, sX.nx, sX.ny);
        dN.assign(dNTop.mul(top).add(dNZ.mul(sideZ)).add(dNX.mul(sideX)).mul(0.74));
        const ao = sTop.ao.mul(top).add(sZ.ao.mul(sideZ)).add(sX.ao.mul(sideX));
        const rg = sTop.rough.mul(top).add(sZ.rough.mul(sideZ)).add(sX.rough.mul(sideX));
        shade.assign(mix(float(0.72), float(1.06), ao));
        rough.assign(rg.clamp(0.58, 0.9));
      })
      .ElseIf(id.lessThan(10.5), () => {
        // Hand-troweled Mediterranean limewash stucco with subtle trowel arcs & base splashback AO.
        const s = sampleTriplanarLocal(tex.plasterStucco, p, n, 5.5, dpx, dpy);
        const splash = smoothstep(0.036, 0.012, p.y).mul(0.09);
        dN.assign(s.dN.mul(0.54));
        shade.assign(mix(float(0.84), float(1.05), s.ao).mul(splash.oneMinus()));
        rough.assign(s.rough.clamp(0.8, 0.94));
      })
      .ElseIf(id.lessThan(11.5), () => {
        // Split metallic fittings: hammered forged iron & weathered lead (rough 0.44) vs brushed brass/gold (rough 0.24).
        // Uses isotropic stucco grain rather than wood planks so flat lead roofs and shields never show plank stripes.
        const s = sampleTriplanarLocal(tex.plasterStucco, p, n, 9.5, dpx, dpy);
        const lum = dot(vc, vec3(0.299, 0.587, 0.114));
        const brightBrass = smoothstep(0.18, 0.36, lum);
        dN.assign(s.dN.mul(mix(float(0.22), float(0.12), brightBrass)));
        shade.assign(mix(float(0.94), float(1.04), s.ao));
        rough.assign(mix(float(0.44), float(0.24), brightBrass).add(s.rough.sub(0.82).mul(0.12)).clamp(0.18, 0.54));
      })
      .ElseIf(id.lessThan(12.5), () => {
        // Still water inside stone wells and wooden pasture troughs: glassy surface with delicate micro-ripples.
        const s = sampleGrad2D(tex.plasterStucco, p.xz.mul(12.0), dpx.xz.mul(12.0), dpy.xz.mul(12.0));
        dN.assign(vec3(s.nx, 0, s.ny).mul(0.16));
        shade.assign(1);
        rough.assign(0.05);
      })
      .ElseIf(id.lessThan(13.5), () => {
        // Running-bond terracotta clay brick (chimneys, foundry stacks, hearths) with warm soot graduation.
        const top = step(0.7, abs(n.y));
        const su = 9.6;
        const sv = 11.8;
        const sX = sampleGrad2D(tex.ashlarStone, vec2(p.z.mul(su), p.y.mul(sv)), vec2(dpx.z.mul(su), dpx.y.mul(sv)), vec2(dpy.z.mul(su), dpy.y.mul(sv)));
        const sZ = sampleGrad2D(tex.ashlarStone, vec2(p.x.mul(su), p.y.mul(sv)), vec2(dpx.x.mul(su), dpx.y.mul(sv)), vec2(dpy.x.mul(su), dpy.y.mul(sv)));
        const sT = sampleGrad2D(tex.ashlarStone, p.xz.mul(su), dpx.xz.mul(su), dpy.xz.mul(su));
        const wX = smoothstep(0.32, 0.68, abs(n.x).div(abs(n.x).add(abs(n.z)).max(0.001)));
        const wallDN = mix(vec3(sZ.nx, sZ.ny, 0), vec3(0, sX.ny, sX.nx), wX);
        const ao = mix(mix(sZ.ao, sX.ao, wX), sT.ao, top);
        const rg = mix(mix(sZ.rough, sX.rough, wX), sT.rough, top);
        dN.assign(mix(wallDN, vec3(sT.nx, 0, sT.ny), top).mul(0.88));
        shade.assign(mix(float(0.64), float(1.08), ao));
        rough.assign(rg.clamp(0.7, 0.96));
      })
      .ElseIf(id.lessThan(14.5), () => {
        // Plush needle-felted merino wool fleece: soft tactile curls with cozy warm cavity AO.
        const s = sampleTriplanarLocal(tex.woolFleece, p, n, 18.0, dpx, dpy);
        dN.assign(s.dN.mul(0.65));
        shade.assign(mix(float(0.86), float(1.04), s.ao));
        rough.assign(s.rough.clamp(0.94, 1.0));
      })
      .ElseIf(id.lessThan(15.5), () => {
        // Soft velvety animal face, cupped ears and legs: ultra-fine peach-fuzz micro-nap.
        const s = sampleTriplanarLocal(tex.woolFleece, p, n, 34.0, dpx, dpy);
        dN.assign(s.dN.mul(0.22));
        shade.assign(mix(float(0.94), float(1.02), s.ao));
        rough.assign(0.84);
      })
      .Else(() => {
        // Glossy wet eyes & tiny noses: pristine dielectric mirror highlight catching sky & sun.
        dN.assign(vec3(0, 0, 0));
        shade.assign(1);
        rough.assign(0.05);
      });

    return packTangentPbr(dN, shade, rough, n);
  })() as unknown as V4;
}

/** Per-surface physical metalness in pure ALU (splits dark forged iron vs bright brushed brass/gold). */
export function surfaceMetal(id: F): F {
  const isMetal = step(10.5, id).mul(step(id, 11.5));
  const lum = dot(vertexColor().rgb, vec3(0.299, 0.587, 0.114));
  const brightBrass = smoothstep(0.18, 0.36, lum);
  return isMetal.mul(mix(float(0.76), float(0.9), brightBrass));
}

/** Unpack `surfacePBR`'s model-space tangent normal and perturb `normalView` cleanly at 1-pixel precision. */
export function surfaceNormal(packed: V4, nGeom: V3, worldUnits: F, strength: F | number = 0.52): V3 {
  return perturbModelNormal(unpackTangentDN(packed, nGeom), worldUnits, strength);
}

/**
 * Shade (a multiplier on the surface colour) for a model point `p` with geometry normal `n`.
 * `worldUnits` converts the model's units to world units, for filtering.
 */
export function surfaceShade(id: F, p: V3, n: V3, worldUnits: F): F {
  return surfacePBR(id, p, n, worldUnits).z;
}

/** The lighthouse's bands: white and red, every 0.27 model units up the tower. */
export function lighthouseBands(p: V3): V3 {
  const band = step(0.5, fract(p.y.sub(0.3).div(0.54)));
  return mix(vec3(0.89, 0.86, 0.81), vec3(0.55, 0.035, 0.026), band);
}

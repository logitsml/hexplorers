// Session-scoped procedural PBR DataTexture library and UV-free TSL normal-mapping helpers.
//
// Textures are created once as fixed-size shells so materials compiled early (such as DistantScenery)
// bind stable texture UUIDs before precompile, then filled in-place when buildWorker finishes
// generating the 10 seamless maps. Never disposed per board (disposed once in World.dispose()) so
// compiled shader pipelines and bind groups stay 100% leak-free across games.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import {
  abs,
  cameraViewMatrix,
  cross,
  dFdx,
  dFdy,
  dot,
  float,
  Fn,
  mix,
  normalView,
  normalWorldGeometry,
  normalize,
  positionGeometry,
  positionView,
  pow,
  sign,
  texture,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { generatePbrMaps, PBR_KEYS, PBR_SIZES, type PbrBuffers, type PbrKey } from './pbrMaps';

export type PbrTextureSet = Record<PbrKey, THREE.DataTexture>;

let set: PbrTextureSet | null = null;
let filled = false;

function makeShell(size: number, name: string): THREE.DataTexture {
  const bytes = new Uint8Array(size * size * 4);
  for (let i = 0; i < bytes.length; i += 4) {
    bytes[i] = 128;
    bytes[i + 1] = 128;
    bytes[i + 2] = 224;
    bytes[i + 3] = 216;
  }
  const tex = new THREE.DataTexture(bytes, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = `pbr.${name}`;
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  // LinearMipmapLinearFilter is required for WebGPU maxAnisotropy without validation warnings.
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/** Return the session-scoped PBR DataTextures (creates neutral shells if called before worker fill). */
export function pbrTextures(): PbrTextureSet {
  if (!set) {
    const out = {} as PbrTextureSet;
    for (const k of PBR_KEYS) out[k] = makeShell(PBR_SIZES[k], k);
    set = out;
  }
  return set;
}

/** Fill the existing DataTexture shells in-place with worker-generated buffers (0 extra allocations). */
export function initPbrTextures(buffers: PbrBuffers) {
  const texs = pbrTextures();
  for (const k of PBR_KEYS) {
    const tex = texs[k];
    const dst = tex.image.data as Uint8Array;
    if (dst.length === buffers[k].length) dst.set(buffers[k]);
    else tex.image.data = buffers[k];
    tex.needsUpdate = true;
  }
  filled = true;
}

/** Synchronous fallback if a test or editor path renders without awaiting the scenery worker. */
export function ensurePbrTextures() {
  if (!filled) initPbrTextures(generatePbrMaps());
  return pbrTextures();
}

/** Dispose all 10 session PBR textures on World.dispose() (never call per board!). */
export function disposePbrTextures() {
  if (!set) return;
  for (const k of PBR_KEYS) set[k].dispose();
  set = null;
  filled = false;
}

// 37-degree rotation matrix for dual-octave anti-tiling (cos 37° ≈ 0.7986, sin 37° ≈ 0.6018).
const C37 = 0.7986355;
const S37 = 0.601815;

export interface PbrSample {
  /** World- or local-space normal perturbation delta (add to geometric normal). */
  dN: Node<'vec3'>;
  /** Cavity ambient occlusion in [0..1]. */
  ao: Node<'float'>;
  /** Physical micro-roughness in [0..1]. */
  rough: Node<'float'>;
}

/**
 * Sample a tileable PBR map on the XZ plane at two 37°-rotated scales using explicit screen
 * derivatives (`.grad`), keeping full hardware mipmaps + 4× anisotropy legally inside `If()` branches.
 */
export function sampleDualXZ(
  tex: THREE.DataTexture,
  pXZ: Node<'vec2'>,
  scale: number,
  dx: Node<'vec2'>,
  dy: Node<'vec2'>,
): PbrSample {
  const uvA = pXZ.mul(scale);
  const dxA = dx.mul(scale);
  const dyA = dy.mul(scale);
  const sA = texture(tex, uvA).grad(dxA, dyA);

  const scaleB = scale * 2.31;
  const rot = (v: Node<'vec2'>) => vec2(v.x.mul(C37).sub(v.y.mul(S37)), v.x.mul(S37).add(v.y.mul(C37)));
  const sB = texture(tex, rot(pXZ).mul(scaleB).add(vec2(0.37, 0.61))).grad(rot(dx).mul(scaleB), rot(dy).mul(scaleB));

  const nA = sA.xy.mul(2).sub(1);
  const nBr = sB.xy.mul(2).sub(1);
  // Rotate tap-B tangent normal back by -37° so both octaves align cleanly in world XZ.
  const nB = vec2(nBr.x.mul(C37).add(nBr.y.mul(S37)), nBr.y.mul(C37).sub(nBr.x.mul(S37)));
  const n = nA.mul(0.62).add(nB.mul(0.38));
  return {
    dN: vec3(n.x, float(0), n.y),
    ao: mix(sA.z, sB.z, 0.35),
    rough: mix(sA.w, sB.w, 0.4),
  };
}

/**
 * Sample a tileable PBR map on a single 2D coordinate with explicit derivatives (e.g. wind-aligned
 * sand ripples or architectural roof/stone/timber projections inside `If()` branches).
 */
export function sampleGrad2D(
  tex: THREE.DataTexture,
  coord: Node<'vec2'>,
  dx: Node<'vec2'>,
  dy: Node<'vec2'>,
) {
  const s = texture(tex, coord).grad(dx, dy);
  return {
    nx: s.x.mul(2).sub(1),
    ny: s.y.mul(2).sub(1),
    ao: s.z,
    rough: s.w,
  };
}

/**
 * Triplanar PBR sampling with `.grad()` derivatives computed from hoisted `dFdx(p)` / `dFdy(p)`.
 * Sharp `pow(|n|, 4)` weights avoid muddy blending on steep cliffs, mountains and chiseled rocks.
 */
export function sampleTriplanar(
  tex: THREE.DataTexture,
  p: Node<'vec3'>,
  nGeom: Node<'vec3'>,
  scale: number,
  dpx: Node<'vec3'>,
  dpy: Node<'vec3'>,
): PbrSample {
  const wRaw = pow(abs(nGeom), vec3(4)).max(vec3(1e-4));
  const w = wRaw.div(wRaw.x.add(wRaw.y).add(wRaw.z));
  const sX = texture(tex, p.zy.mul(scale)).grad(dpx.zy.mul(scale), dpy.zy.mul(scale));
  const sY = texture(tex, p.xz.mul(scale)).grad(dpx.xz.mul(scale), dpy.xz.mul(scale));
  const sZ = texture(tex, p.xy.mul(scale)).grad(dpx.xy.mul(scale), dpy.xy.mul(scale));
  const nX = sX.xy.mul(2).sub(1).mul(sign(nGeom.x));
  const nY = sY.xy.mul(2).sub(1).mul(sign(nGeom.y));
  const nZ = sZ.xy.mul(2).sub(1).mul(sign(nGeom.z));
  const dN = vec3(
    w.y.mul(nY.x).add(w.z.mul(nZ.x)),
    w.x.mul(nX.y).add(w.z.mul(nZ.y)),
    w.x.mul(nX.x).add(w.y.mul(nY.y)),
  );
  const ao = w.x.mul(sX.z).add(w.y.mul(sY.z)).add(w.z.mul(sZ.z));
  const rough = w.x.mul(sX.w).add(w.y.mul(sY.w)).add(w.z.mul(sZ.w));
  return { dN, ao, rough };
}

/**
 * Model-space triplanar PBR sampling returning the negative 3D height gradient `-(dh/dp)`
 * without `sign(nGeom)` flipping, matching `modelPerturbNormal()` where outward `normalView`
 * already supplies the face orientation.
 */
export function sampleTriplanarLocal(
  tex: THREE.DataTexture,
  p: Node<'vec3'>,
  nGeom: Node<'vec3'>,
  scale: number,
  dpx: Node<'vec3'>,
  dpy: Node<'vec3'>,
): PbrSample {
  const wRaw = pow(abs(nGeom), vec3(4)).max(vec3(1e-4));
  const w = wRaw.div(wRaw.x.add(wRaw.y).add(wRaw.z));
  const sX = texture(tex, p.zy.mul(scale)).grad(dpx.zy.mul(scale), dpy.zy.mul(scale));
  const sY = texture(tex, p.xz.mul(scale)).grad(dpx.xz.mul(scale), dpy.xz.mul(scale));
  const sZ = texture(tex, p.xy.mul(scale)).grad(dpx.xy.mul(scale), dpy.xy.mul(scale));
  const nX = sX.xy.mul(2).sub(1);
  const nY = sY.xy.mul(2).sub(1);
  const nZ = sZ.xy.mul(2).sub(1);
  const dN = vec3(
    w.y.mul(nY.x).add(w.z.mul(nZ.x)),
    w.x.mul(nX.y).add(w.z.mul(nZ.y)),
    w.x.mul(nX.x).add(w.y.mul(nY.y)),
  );
  const ao = w.x.mul(sX.z).add(w.y.mul(sY.z)).add(w.z.mul(sZ.z));
  const rough = w.x.mul(sX.w).add(w.y.mul(sY.w)).add(w.z.mul(sZ.w));
  return { dN, ao, rough };
}

/**
 * Convert a world-space normal perturbation into normalized view-space normal for `m.normalNode`.
 * Always reads `normalWorldGeometry` (never `normalWorld`) so TSL never hits a normal cycle.
 */
export function worldNormalToView(dNWorld: Node<'vec3'>, strength: Node<'float'> | number = 1): Node<'vec3'> {
  const nWorld = normalize(normalWorldGeometry.add(dNWorld.mul(strength)));
  return normalize(cameraViewMatrix.mul(vec4(nWorld, 0)).xyz);
}

/** Tangent frame `(T, B)` for `nGeom`; choice of axis cancels identically on pack+unpack. */
function tangentFrame(nGeom: Node<'vec3'>) {
  const ref = abs(nGeom.y).lessThan(0.95).select(vec3(0, 1, 0), vec3(1, 0, 0));
  const T = normalize(cross(ref, nGeom));
  const B = cross(nGeom, T);
  return { T, B };
}

/** Pack `(dN, ao, rough)` into one `vec4(dot(dN,T), dot(dN,B), ao, rough)` so `Fn()` shares one fetch across normal/color/roughness. */
export function packTangentPbr(dN: Node<'vec3'>, ao: Node<'float'>, rough: Node<'float'>, nGeom = normalWorldGeometry): Node<'vec4'> {
  const { T, B } = tangentFrame(nGeom);
  return vec4(dot(dN, T), dot(dN, B), ao, rough);
}

/** Reconstruct the exact tangent-plane world normal perturbation from `packTangentPbr()`. */
export function unpackTangentDN(packed: Node<'vec4'>, nGeom = normalWorldGeometry): Node<'vec3'> {
  const { T, B } = tangentFrame(nGeom);
  return T.mul(packed.x).add(B.mul(packed.y));
}

/**
 * UV-free 1-pixel sharp normal perturbation in model space via chain rule on linear `positionGeometry`
 * derivatives (`dg1 = dFdx(positionGeometry)`, `dg2 = dFdy(positionGeometry)`). Works cleanly on
 * Mesh, InstancedMesh, BatchedMesh and vertex-displaced sails with zero 2×2 quad blockiness.
 */
export function modelPerturbNormal(
  dNLocal: Node<'vec3'>,
  dg1: Node<'vec3'>,
  dg2: Node<'vec3'>,
  worldUnits: Node<'float'> | number,
  strength: Node<'float'> | number = 1,
): Node<'vec3'> {
  const p = positionView;
  const n = normalView.normalize();
  const s1 = dFdx(p);
  const s2 = dFdy(p);
  const r1 = cross(s2, n);
  const r2 = cross(n, s1);
  const det = dot(s1, r1);
  // Chain rule: dh/dx_screen = -dot(dN_local, dP_local/dx_screen) * worldUnits so high-res
  // filtered texture normals stay scale-invariant across every mesh, instance and batch.
  const k = (typeof worldUnits === 'number' ? float(worldUnits) : worldUnits).mul(strength);
  const dhx = dot(dNLocal, dg1).negate().mul(k);
  const dhy = dot(dNLocal, dg2).negate().mul(k);
  const grad = r1.mul(dhx).add(r2.mul(dhy)).mul(sign(det));
  return normalize(n.mul(abs(det).max(1e-10)).sub(grad));
}

/** Convenience wrapper computing model-space derivatives inside its own Fn for `m.normalNode`. */
export function perturbModelNormal(
  dNLocal: Node<'vec3'>,
  worldUnits: Node<'float'> | number,
  strength: Node<'float'> | number = 1,
): Node<'vec3'> {
  return Fn(() => {
    const dg1 = dFdx(positionGeometry).toVar();
    const dg2 = dFdy(positionGeometry).toVar();
    return modelPerturbNormal(dNLocal, dg1, dg2, worldUnits, strength);
  })();
}

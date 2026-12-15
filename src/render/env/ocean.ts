// Ocean: an FFT-simulated sea (see oceanSim.ts) with whitecaps, screen-space refraction,
// island-aware shallows, animated shoreline foam and a caustic-lit seabed. Without WebGPU it
// falls back to a Gerstner swell with tiled detail normals.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import {
  Fn,
  float,
  vec2,
  vec3,
  vec4,
  uniform,
  texture,
  positionLocal,
  positionWorld,
  time,
  sin,
  cos,
  mix,
  smoothstep,
  normalize,
  dot,
  max,
  pow,
  clamp,
  cameraPosition,
  screenUV,
  viewportSharedTexture,
  mx_worley_noise_float,
  mx_noise_float,
  transformNormalToView,
  cameraViewMatrix,
  normalView,
  abs,
  exp,
  reflect,
  perspectiveDepthToViewZ,
  cameraNear,
  cameraFar,
  positionView,
  attribute,
  If,
  reflector,
  log2,
  int,
  floor,
  fract,
  luminance,
  uniformArray,
  min,
} from 'three/tsl';
import { bumpedNormal, type TileEffects } from '../board/materials';
import { DETAIL_LAYER, SEA_LEVEL, type SdfField } from '../board/layout';
import { METRES_PER_UNIT, N as SIM_N, type OceanSim } from './oceanSim';
import { cloudShadeHere } from './clouds';
import { rainRings as sharedRainRings, seabedDepth, surfPhase, surfSetFromWarp, surfWarp, withUnderwaterCaustics } from './surf';
import { gust as windGust, windDir } from './wind';
import { seaDepth } from '../util/sceneDepth';
import { frameState, ultraTier } from '../util/frame';
import { moonGlow } from './timeOfDay';
import { DETAIL_SIZE, detailNormals } from './oceanDetail';

// three r186 gives each viewport texture node (the water's copies of the scene behind it) a
// copy per render target and never frees them, so every post-pipeline rebuild (quality or
// motion-blur change) leaked screen-sized textures. Free a copy when its target is disposed.
const viewportProto = THREE.ViewportTextureNode.prototype as unknown as {
  getTextureForReference(reference?: unknown): THREE.Texture;
};
const textureFor = viewportProto.getTextureForReference;
viewportProto.getTextureForReference = function (this: unknown, reference = null) {
  const tex = textureFor.call(this, reference);
  const target = reference as THREE.RenderTarget | null;
  if (target?.isRenderTarget && !tex.userData.freedWithTarget) {
    tex.userData.freedWithTarget = true;
    target.addEventListener('dispose', () => tex.dispose());
  }
  return tex;
};

interface OceanOptions {
  sdf: SdfField;
  sunDir: THREE.Vector3;
  /** The shadow-casting sun: its shadow map is not re-rendered for the mirror view. */
  sun: THREE.DirectionalLight;
  /** Land hex centres, keyed by tile id: the sand under each one heaves up with it in the intro. */
  tiles: SeabedTile[];
  /** Per-tile vertical offset (TileEffects.rise). */
  rise: TileEffects['rise'];
  /** The FFT wave simulation (WebGPU only); without it the sea uses the Gerstner fallback. */
  sim?: OceanSim | null;
  /** The ripple normals' texels, if already built (see oceanDetail.ts). */
  detail?: Uint8Array | null;
  /** Sky detail uniform (0 during rippled planar mirror render to skip cirrus & sun-march). */
  skyDetail?: { value: number };
  /** Directional sky/fog horizon colour helper for grazing Fresnel reflections on Low/Medium. */
  fogColorAt?: (dir: Node<'vec3'>) => Node<'vec3'>;
}

interface SeabedTile {
  id: number;
  x: number;
  z: number;
}

interface Wave {
  dir: [number, number];
  length: number;
  amp: number;
  speed: number;
  steep: number;
}

const WAVES: Wave[] = [
  { dir: [0.82, 0.57], length: 9.4, amp: 0.046, speed: 1.0, steep: 0.52 },
  { dir: [0.46, 0.89], length: 6.1, amp: 0.028, speed: 0.94, steep: 0.55 },
  { dir: [-0.28, 0.96], length: 4.3, amp: 0.020, speed: 1.04, steep: 0.58 },
  { dir: [0.95, -0.31], length: 3.1, amp: 0.015, speed: 1.1, steep: 0.6 },
  { dir: [-0.68, -0.73], length: 2.2, amp: 0.010, speed: 1.18, steep: 0.6 },
  { dir: [0.62, 0.78], length: 1.55, amp: 0.007, speed: 1.24, steep: 0.55 },
];

/** The sea's fine ripple normals as a texture: `data` from detailNormals (made here if not given). */
function makeDetailNormalMap(data = detailNormals(), size = DETAIL_SIZE): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Packs the island SDF into a half-float texture, with room beside it for what the sea is doing
 * there: r = the SDF, g = fog over face-down hexes (0..1), b = how much of a flood's surge
 * reaches here (0..1), a = freshwater river outfall plumes (0..1). One texture, read where the
 * SDF already is, so the fog, flood and outfalls cost the water zero extra samplers (its fragment
 * stage sits at 15 of WebGPU's 16).
 */
export function makeSdfTexture(sdf: SdfField): THREE.DataTexture {
  const halfs = new Uint16Array(sdf.size * sdf.size * 4);
  for (let i = 0; i < sdf.size * sdf.size; i++) halfs[i * 4] = THREE.DataUtils.toHalfFloat(sdf.data[i]);
  const tex = new THREE.DataTexture(halfs, sdf.size, sdf.size, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Wakes: hulls under way (the raider fleet rowing in, a ship sailing to another edge, the corsair
 * crossing) leave foam on the sea, worked out in the contact foam below. Each slot is a hull:
 * `seaWakes` its middle and heading (x, z, cos, sin of the way its bow points), `seaWakeShape`
 * its strength (0: none), half-length and half-beam, in world units. Written by the pieces
 * (board/marks.ts); all zero in a base game, where they cost the sea nothing it can see.
 */
export const WAKE_SLOTS = 6;
export const seaWakes = uniformArray(Array.from({ length: WAKE_SLOTS }, () => new THREE.Vector4()), 'vec4');
export const seaWakeShape = uniformArray(Array.from({ length: WAKE_SLOTS }, () => new THREE.Vector4()), 'vec4');
/** 1 while any slot holds a wake: the sea skips the wakes altogether otherwise (a base game, a fleetless sea at rest). */
export const seaWakesOn = uniform(0);

/**
 * Wave-conforming major ocean ripples (whale breaches/blows/flukeprints, dice splashdowns,
 * lightning impacts): xyz = (world x, world z, current radius), w = (+strength, or negative
 * strength when leaving a calm glassy whale flukeprint inside the ring).
 */
export const RIPPLE_SLOTS = 4;
export const seaRipples = uniformArray(Array.from({ length: RIPPLE_SLOTS }, () => new THREE.Vector4(0, 0, -1, 0)), 'vec4');
export const seaRipplesOn = uniform(0);

/**
 * Shadow-coupled ocean lighting model: extracts exact 4096px PCF + cloud shadow visibility from
 * the directional sun/moon light to shadow anisotropic Cox-Munk glitter, Ultra diamond glints and
 * 2-term wave subsurface scattering (suppressing redundant isotropic GGX sun specular so bright
 * water never double-clips), while preserving full physical GGX specular for clustered night
 * harbour lanterns, lighthouse and kiln point lights.
 */
class OceanLightingModel extends THREE.PhysicalLightingModel {
  private sunVis!: Node<'float'>;
  private sunView!: Node<'vec3'>;

  constructor(
    private sunDir: Node<'vec3'>,
    private sunDirectLum: Node<'float'>,
    private foamAlbedo: Node<'vec3'>,
    private sunSurfaceTerm: Node<'vec3'>,
    /** When the live planar mirror carries sky & cloud reflections (High/Ultra), skip redundant PMREM + land GTAO on open water. */
    private mirrorActive: boolean,
  ) {
    super();
  }

  start(builder: THREE.NodeBuilder) {
    // Initialize shared per-fragment variables BEFORE super.start(builder), which invokes direct() and indirect().
    this.sunVis = float(0).toVar('oceanSunVis');
    this.sunView = normalize(cameraViewMatrix.mul(vec4(this.sunDir, 0)).xyz).toConst('oceanSunView');
    super.start(builder);
  }

  direct(lightData: Parameters<THREE.PhysicalLightingModel['direct']>[0], builder: THREE.NodeBuilder) {
    const lightDirection = lightData.lightDirection as Node<'vec3'>;
    const lightColor = lightData.lightColor as Node<'vec3'>;
    const reflectedLight = lightData.reflectedLight as unknown as { directDiffuse: Node<'vec3'>; directSpecular: Node<'vec3'> };
    // Directional sun/moon skips redundant isotropic GGX and records exact PCF+cloud visibility;
    // clustered night point lamps (harbours, lighthouse, ships) keep full physical GGX + diffuse.
    If(dot(lightDirection, this.sunView).greaterThan(0.995), () => {
      const ndl = max(dot(normalView, lightDirection), 0);
      this.sunVis.assign(luminance(lightColor).div(this.sunDirectLum.max(0.01)).clamp(0, 1));
      reflectedLight.directDiffuse.addAssign(ndl.mul(lightColor).mul(this.foamAlbedo).mul(1 / Math.PI));
    }).Else(() => {
      super.direct(lightData, builder);
    });
  }

  indirect(builder: THREE.NodeBuilder) {
    // Emit anisotropic Cox-Munk glitter + Ultra diamonds + 2-term SSS ONCE per pixel (outside
    // the clustered point-light loop), skipping shadowed water completely when sunVis == 0.
    const reflectedLight = (builder.context as unknown as { reflectedLight: { directSpecular: Node<'vec3'> } }).reflectedLight;
    If(this.sunVis.greaterThan(0.004), () => {
      reflectedLight.directSpecular.addAssign(this.sunSurfaceTerm.mul(this.sunVis));
    });
    if (this.mirrorActive) {
      // Keep hemisphere indirect diffuse so shadowed/dusk foam stays softly sky-lit; the live
      // planar mirror already supplies crisp sky + cloud reflections, so skip redundant 8-tap
      // PMREM cubeUV fetches and land GTAO reads across the entire water plane.
      this.indirectDiffuse(builder);
    } else {
      super.indirect(builder);
    }
  }
}

/** Radial grid: dense near the island, smoother mid-range swells, sparse towards the horizon. */
function makeOceanGeometry(radius = 260, rings = 150, segments = 220): THREE.BufferGeometry {
  const pos: number[] = [];
  const idx: number[] = [];
  pos.push(0, 0, 0);
  for (let r = 1; r <= rings; r++) {
    const t = r / rings;
    const rad = radius * (Math.pow(t, 2.2) * 0.92 + t * 0.08);
    for (let s = 0; s < segments; s++) {
      const a = (s / segments) * Math.PI * 2 + (r % 2) * (Math.PI / segments);
      pos.push(Math.cos(a) * rad, 0, Math.sin(a) * rad);
    }
  }
  for (let s = 0; s < segments; s++) idx.push(0, 1 + ((s + 1) % segments), 1 + s);
  for (let r = 1; r < rings; r++) {
    const a0 = 1 + (r - 1) * segments;
    const b0 = 1 + r * segments;
    for (let s = 0; s < segments; s++) {
      const a = a0 + s, a1 = a0 + ((s + 1) % segments);
      const b = b0 + s, b1 = b0 + ((s + 1) % segments);
      if (r % 2 === 1) idx.push(a, a1, b, a1, b1, b);
      else idx.push(a, b1, b, a, a1, b1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  g.computeBoundingSphere();
  return g;
}

/**
 * The sea floor's grid: fine (0.45 units) under the island and its shelf, where it shapes the
 * shallows and rises with the tiles, opening out to about 3 units towards its edges, which lie
 * deep under water nobody sees through. A fifth of the vertices of an even grid at that detail.
 */
function makeSeabedGeometry(half = 45): THREE.BufferGeometry {
  const side = [0];
  for (let x = 0; x < half; ) {
    x = Math.min(half, x + (x < 11 ? 0.45 : Math.min(3.2, 0.45 + (x - 11) * 0.12)));
    side.push(x);
  }
  const axis = [...side.slice(1).reverse().map((v) => -v), ...side];
  const W = axis.length;
  const pos = new Float32Array(W * W * 3);
  for (let j = 0; j < W; j++) for (let i = 0; i < W; i++) pos.set([axis[i], 0, axis[j]], (j * W + i) * 3);
  const idx: number[] = [];
  for (let j = 0; j + 1 < W; j++)
    for (let i = 0; i + 1 < W; i++) {
      const a = j * W + i, b = a + 1, c = a + W, d = c + 1;
      idx.push(a, c, b, b, c, d);
    }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}

export class Ocean {
  mesh: THREE.Mesh;
  seabed: THREE.Mesh;
  sdfTex: THREE.DataTexture;
  normalTex: THREE.DataTexture;
  sunDir = uniform(new THREE.Vector3());
  /** Wave and ripple strength: 1 in fair weather, higher under a shower (set from Weather). */
  chop = uniform(1);
  /** Ambient daylight multiplier for the self-lit water body (dims at night). */
  daylight = uniform(1);
  /** Colour of the light on the scene at unit luminance (sun and sky), so the water warms at
   * golden hour and turns violet at dusk along with the land. */
  lightTint = uniform(new THREE.Color(1, 1, 1));
  /** Sun colour for the glitter (warm at golden hour, set from World). */
  sunColor = uniform(new THREE.Color(1.0, 0.95, 0.85));
  /** Unshadowed directional light luminance (sun.color * sun.intensity) for extracting exact PCF+cloud shadow visibility. */
  sunDirectLum = uniform(3.5);
  /** Sweeping lighthouse searchlight beam across dark night ocean waves. */
  lighthousePos = uniform(new THREE.Vector3(-17, SEA_LEVEL + 0.05, -13));
  lighthouseDir = uniform(new THREE.Vector3(1, 0, 0));
  lighthouseOn = uniform(0);
  /** Active lightning flash intensity and direction for storm specular reflection across the waves. */
  flash = uniform(0);
  flashDir = uniform(new THREE.Vector3(0, 1, 0));
  /** 0..1 how far the island has risen: no surf rings an island still under the sea. */
  shoreline = uniform(1);
  /**
   * 0..1 how far the floor under the island goes down with its sunken tiles. In play it does
   * (1), so a rising tile brings its own patch of sand; at the title it stays (0), and the island
   * waiting under the sea shows as a sandbank in clear shallow water.
   */
  bedFollow = uniform(1);
  /** Where that sandbank lies: the island's centre (x, z) and its radius. */
  bank = uniform(new THREE.Vector3(0, 0, 4));
  /**
   * How far the floor at (x, z) stands off where it lies in play: nothing in play; as the title's
   * sandbank, all of it goes 0.33 down, then swells up to 0.3 towards the island's middle in a
   * rounded, uneven mound (not the tiles' outline), so the bank crests just under the surface
   * (the in-play floor under the land is only 0.09 down). What grows on the floor moves with it.
   */
  bankLift = (xz: Node<'vec2'>): Node<'float'> =>
    this.bedFollow
      .oneMinus()
      .mul(smoothstep(this.bank.z.add(0.4), this.bank.z.sub(2.4), xz.sub(this.bank.xy).length().add(mx_noise_float(vec3(xz.mul(0.55), 7)).mul(0.9))).mul(0.3).sub(0.33));
  /** 0..1 rain on the sea (raindrop rings in the detail normals). */
  rain = uniform(0);
  /**
   * A face-down hex's fog parting (see board/fog.ts): its centre (x, z) and how far the fog over
   * it has cleared (0..1), ahead of the fog layer being redrawn without it.
   */
  fogClear = uniform(new THREE.Vector3(0, 0, 0));
  /** A found hex's land coming up under the sea: its centre (x, z) and how far (0..1). */
  shoaling = uniform(new THREE.Vector3(0, 0, 0));
  /**
   * A found hex's new coast, just broken the surface: its centre (x, z) and how unsettled its
   * surf still is (1 as it breaks through, easing to 0), so the foam round it gathers in uneven
   * patches rather than appearing at once as a clean white outline.
   */
  emerging = uniform(new THREE.Vector3(0, 0, 0));
  /**
   * A flood (see board/flood.ts): how high the sea has swelled over the coast it reaches (world
   * units at the waterline), and how hard the waves break over it (0..1).
   */
  surge = uniform(0);
  surgeWaves = uniform(0);
  /** Half-width of the square the SDF and the sea layers cover (the island's: see sdfExtent). */
  private extent: number;
  private extentU = uniform(14);
  private mirror: ReturnType<typeof reflector>;
  private emissiveMirror: Node<'vec3'>;
  private mirrorOn = false;
  /** The surface's shading on the full and the low tier (see surface() in the constructor). */
  private tiers: Record<'full' | 'low', { normalNode: Node<'vec3'>; colorNode: Node<'vec4'>; roughnessNode: Node<'float'>; emissivePlain: Node<'vec3'>; foamAlbedo: Node<'vec3'>; sunTerm: Node<'vec3'> }>;
  private low = false;
  private mirrorRefresh = 0;
  /** Strength of the sky in the mirror (follows the time of day's reflection level). */
  private skyGain = uniform(0.33);

  /** The GPU wave simulation, when running on WebGPU (World steps it each frame). */
  sim: OceanSim | null;

  constructor(opts: OceanOptions) {
    this.sim = opts.sim ?? null;
    this.sdfTex = makeSdfTexture(opts.sdf);
    this.normalTex = makeDetailNormalMap(opts.detail ?? undefined);
    this.sunDir.value.copy(opts.sunDir);
    this.extent = this.extentU.value = opts.sdf.extent;
    const extent = this.extentU;

    // The SDF and the sea layers beside it (fog, a flood's reach): see makeSdfTexture. Off the
    // grid it is open sea, far from land, with neither.
    const seaAt = (xz: Node<'vec2'>): Node<'vec4'> => {
      const uvv = xz.div(extent.mul(2)).add(0.5);
      const inside = uvv.x.greaterThan(0).and(uvv.x.lessThan(1)).and(uvv.y.greaterThan(0)).and(uvv.y.lessThan(1));
      const v = texture(this.sdfTex, uvv);
      return inside.select(v, vec4(extent, 0, 0, 0));
    };
    const sdfAt = (xz: Node<'vec2'>): Node<'float'> => seaAt(xz).r;
    // Explicit mip-0 SDF sample safe inside per-pixel branches (for shoreward shoaling breaker face normals).
    const sdfLevel0 = (xz: Node<'vec2'>): Node<'float'> => {
      const uvv = xz.div(extent.mul(2)).add(0.5);
      const inside = uvv.x.greaterThan(0).and(uvv.x.lessThan(1)).and(uvv.y.greaterThan(0)).and(uvv.y.lessThan(1));
      return inside.select(texture(this.sdfTex, uvv).level(float(0)).r, extent);
    };
    // A flood: the sea swells over the coast it reaches, up past the cliff tops and some way
    // inland (to about 0.45 in, where the coastal corners' buildings stand), easing back to its
    // usual level a few units out; waves roll in on top of it, shoreward.
    const swellAt = (s: Node<'float'>, reach: Node<'float'>): Node<'float'> => this.surge.mul(reach).mul(smoothstep(-0.85, -0.3, s)).mul(smoothstep(3.6, 0.9, s));
    const surgeLift = (s: Node<'float'>, reach: Node<'float'>): Node<'float'> => {
      const swell = swellAt(s, reach);
      const rollers = sin(s.mul(7.5).add(time.mul(3.4))).mul(0.035).mul(this.surgeWaves).mul(reach).mul(smoothstep(-0.6, -0.1, s)).mul(smoothstep(2.5, 0.5, s));
      return swell.add(rollers);
    };

    // ------------------------------------------------------------------ water
    const mat = new THREE.MeshStandardNodeMaterial();
    mat.transparent = true;
    mat.depthWrite = true;
    mat.metalness = 0;

    const chop = this.chop;
    const waveSum = (p: Node<'vec2'>, shore: Node<'float'>) => {
      let disp: Node<'vec3'> = vec3(0, 0, 0);
      let dx: Node<'float'> = float(0);
      let dz: Node<'float'> = float(0);
      for (const w of WAVES) {
        const k = (Math.PI * 2) / w.length;
        const omega = Math.sqrt(9.8 * k) * 0.35 * w.speed;
        const d = vec2(w.dir[0], w.dir[1]).normalize();
        const amp = float(w.amp).mul(shore).mul(chop);
        const phase = dot(d, p).mul(k).sub(time.mul(omega));
        const c = cos(phase);
        const s = sin(phase);
        disp = disp.add(vec3(d.x.mul(amp).mul(w.steep).mul(c), amp.mul(s), d.y.mul(amp).mul(w.steep).mul(c)));
        dx = dx.add(d.x.mul(k).mul(amp).mul(c));
        dz = dz.add(d.y.mul(k).mul(amp).mul(c));
      }
      return { disp, dx, dz };
    };

    // Subtle 3D shoreward shoaling roller lift (steep shoreward face, gentle back) right where surf breaks.
    const surfLift = (p: Node<'vec2'>, s: Node<'float'>, reach: Node<'float'>): Node<'float'> => {
      const band = smoothstep(0.01, 0.14, s).mul(smoothstep(0.95, 0.25, s));
      const warp = surfWarp(p);
      const ph = surfPhase(s, warp);
      // Asymmetric breaker profile peaked just behind the breaking front at ph = 0.06.
      const crest = smoothstep(0.0, 0.06, ph).mul(smoothstep(0.32, 0.06, ph));
      const under = smoothstep(0.03, 0.16, swellAt(s, reach));
      return crest.mul(band).mul(this.shoreline).mul(under.oneMinus()).mul(0.022).mul(surfSetFromWarp(warp));
    };

    mat.positionNode = Fn(() => {
      const p = positionLocal.xz;
      const sea = seaAt(p);
      const s = sea.r;
      const shore = smoothstep(-0.05, 2.2, s).mul(0.85).add(0.15);
      const { disp } = waveSum(p, shore);
      return vec3(p.x.add(disp.x), float(SEA_LEVEL).add(disp.y).add(surgeLift(s, sea.b)).add(surfLift(p, s, sea.b)), p.y.add(disp.z));
    })();

    const seaF = seaAt(positionWorld.xz);
    const sdfF = seaF.r;
    // Fog over face-down hexes, less where one is parting (its whole hex, softly edged).
    const fogF = seaF.g.mul(this.fogClear.z.mul(smoothstep(1.3, 0.65, positionWorld.xz.sub(this.fogClear.xy).length())).oneMinus());
    const reachF = seaF.b;
    // Freshwater plume aerated into the sea right below coastal waterfalls (written into sdfTex.a).
    const plumeF = seaF.a;
    // Where a flood's swell stands over the coast: the usual surf at the old waterline goes under
    // it (it would trace the coastline in white across the raised water).
    const swellF = swellAt(sdfF, reachF);
    const underSurge = smoothstep(0.03, 0.16, swellF);
    // Floodwater is muddy: where the swell stands over the coast (and in a plume a little out
    // from it) the water turns silty and opaque, so what it has drowned (piers, cliffs, the
    // posts of the harbour signs) is lost in it rather than seen sharply through clear water,
    // where it read as pale ghosts of itself.
    // (A plume of it, not the whole sea: it thins out a couple of units off the coast, raggedly: see silt.)
    const silted = smoothstep(0.02, 0.22, swellF).mul(smoothstep(3.0, 0.5, sdfF));
    // Wherever the swell has raised the surface at all (see the mirror's amount).
    const raised = smoothstep(0.01, 0.1, swellF);
    // Where land is coming up under the sea (see shoaling): over its hex, softly edged, the edge
    // pushed in and out by a slow noise so it is a stain of shallow water and not a drawn circle.
    // (The noise only while land is coming up: a uniform, so the whole frame takes one branch.)
    const shoalF = Fn(() => {
      const v = float(0).toVar();
      If(this.shoaling.z.greaterThan(0.001), () => {
        const p = positionWorld.xz;
        const warp = mx_noise_float(vec3(p.mul(2.3), time.mul(0.25))).mul(0.2);
        v.assign(this.shoaling.z.mul(smoothstep(1.05, 0.45, p.sub(this.shoaling.xy).length().add(warp))));
      });
      return v;
    })();
    const shoreF = smoothstep(-0.05, 2.2, sdfF).mul(0.85).add(0.15);
    const waveN = waveSum(positionWorld.xz, shoreF);

    const rainLevel = this.rain;
    const rainRings = (p: Node<'vec2'>) => sharedRainRings(p, rainLevel);

    // Detail normals (fallback sea): scrolling samples of a tiled normal map (returning xy = sum, zw = fine n3.xy).
    const detail = Fn(() => {
      const p = positionWorld.xz;
      const n1 = texture(this.normalTex, p.mul(0.23).add(vec2(time.mul(0.018), time.mul(0.011)))).xyz.mul(2).sub(1);
      // The middle octave is rotated so the three samples never line up into a visible grid.
      const pr = vec2(p.x.mul(0.8).sub(p.y.mul(0.6)), p.x.mul(0.6).add(p.y.mul(0.8)));
      const n2 = texture(this.normalTex, pr.mul(0.61).add(vec2(time.mul(-0.021), time.mul(0.016)))).xyz.mul(2).sub(1);
      const n3 = texture(this.normalTex, p.mul(1.7).add(vec2(time.mul(0.03), time.mul(-0.027)))).xyz.mul(2).sub(1);
      const sum = n1.xy.add(n2.xy.mul(0.7)).add(n3.xy.mul(0.35)).add(rainRings(p));
      return vec4(sum.x, sum.y, n3.x, n3.y);
    })();

    // Far water: fine ripples fade out and the surface turns a little rougher, so at grazing
    // angles it reads as a softly glinting sea rather than a repeating white texture.
    const farFade = smoothstep(7, 32, cameraPosition.sub(positionWorld).length());
    const fft = opts.sim?.cascades ?? null;
    const scale = 1 / METRES_PER_UNIT;
    // Each cascade is turned to its own angle so their repeats never line up, and sampled
    // in that frame: vectors and the Jacobian tensor are rotated back to world axes.
    const ROT = [0, 0.83, 2.27];
    const rot = (c: number) => ({ cs: Math.cos(ROT[c]), sn: Math.sin(ROT[c]) });
    const uvOf = (p: Node<'vec2'>, c: number) => {
      const { cs, sn } = rot(c);
      return vec2(p.x.mul(cs).sub(p.y.mul(sn)), p.x.mul(sn).add(p.y.mul(cs))).div(fft![c].size);
    };
    const back = (v: Node<'vec2'>, c: number) => {
      const { cs, sn } = rot(c);
      return vec2(v.x.mul(cs).add(v.y.mul(sn)), v.x.mul(-sn).add(v.y.mul(cs)));
    };
    if (fft) {
      // Vertices: the two larger cascades (the finest only adds shading detail). Sampled at a
      // mip matched to the vertex spacing, which grows with distance.
      mat.positionNode = Fn(() => {
        const p = positionLocal.xz;
        const sea = seaAt(p);
        const shore = smoothstep(-0.05, 2.2, sea.r).mul(0.85).add(0.15);
        const dist = cameraPosition.sub(vec3(p.x, SEA_LEVEL, p.y)).length();
        const d = vec3(0, 0, 0).toVar();
        for (let c = 0; c < 2; c++) {
          const texel = fft[c].size / SIM_N;
          const lod = log2(max(dist.mul(0.003).div(texel), 1));
          const s = texture(fft[c].disp, uvOf(p, c)).level(lod);
          const h = back(s.xz, c);
          d.addAssign(vec3(h.x, s.y, h.y));
        }
        const k = shore.mul(chop).mul(scale);
        return vec3(p.x.add(d.x.mul(k)), float(SEA_LEVEL).add(d.y.mul(k)).add(surgeLift(sea.r, sea.b)).add(surfLift(p, sea.r, sea.b)), p.y.add(d.z.mul(k)));
      })();
    }

    // Water body colour: refraction tinted by depth (derived from distance to the island).
    // True water thickness along the view ray (scene depth behind the surface minus the
    // surface itself), so rocks, piers and the seabed shape the colour and the foam.
    const thickness = Fn(() => {
      const sceneZ = perspectiveDepthToViewZ(seaDepth, cameraNear, cameraFar);
      return positionView.z.sub(sceneZ).max(0);
    })();
    // Shared viewport colour copy for refraction (reused across Ultra RGB dispersion taps at 0 extra samplers).
    const seaRefr = viewportSharedTexture(screenUV);
    const foamColor = vec3(0.94, 0.97, 0.97);
    const night = vec3(0.05, 0.09, 0.2);
    // Under a passing cloud the water body cools to deep sapphire-teal.
    const shade = cloudShadeHere;

    /**
     * The surface's shading: on the full tier three wave cascades with wind gusts, whitecaps
     * broken into lace and layered coastal foam; on the low tier (the Low preset) the two
     * larger cascades with a tiled ripple map for the finest waves, and plainer foam.
     */
    const surface = (low: boolean) => {
      // Fused Kelvin wake field (slope.xy + foam.z) in a single pass with fast squared-distance
      // bounding rejection so 98%+ of open ocean pixels skip wake trigonometry & foam lace completely.
      const wakeField = Fn(() => {
        const slv = vec2(0, 0).toVar();
        const wake = float(0).toVar();
        const flowS = float(0).toVar();
        const flowQ = float(0).toVar();
        If(seaWakesOn.greaterThan(0.5), () => {
          const slots = low ? 2 : WAKE_SLOTS;
          for (let i = 0; i < slots; i++) {
            const w = seaWakes.element(i) as unknown as Node<'vec4'>, shape = seaWakeShape.element(i) as unknown as Node<'vec4'>;
            const d = positionWorld.xz.sub(w.xy);
            const reach = max(float(8.5), shape.y.mul(6.2).mul(shape.y.mul(6.2)));
            If(shape.x.greaterThan(0.005).and(dot(d, d).lessThan(reach)), () => {
              const half = shape.y, beam = shape.z;
              const fwd = vec2(w.z, w.w);
              const right = vec2(w.w.negate(), w.z);
              const s = half.sub(d.x.mul(w.z).add(d.y.mul(w.w)));
              const signedQ = d.y.mul(w.z).sub(d.x.mul(w.w));
              const q = abs(signedQ);
              const sideSign = signedQ.greaterThanEqual(0).select(float(1), float(-1));
              const fade = smoothstep(half.mul(4.8), half.mul(0.5), s).mul(smoothstep(-0.04, 0.06, s));
              const armDist = q.sub(beam.mul(0.9).add(s.mul(0.35)));
              const arm = abs(armDist);
              const armW = beam.mul(0.45).add(s.mul(0.065));
              const arms = smoothstep(armW, armW.mul(0.1), arm).mul(0.58);
              const bow = smoothstep(beam.mul(1.15), beam.mul(0.2), q).mul(smoothstep(-0.04, 0.03, s)).mul(smoothstep(0.18, 0.04, s)).mul(0.75);
              const aft = s.sub(half.mul(2));
              const wash = smoothstep(beam.mul(1.1).add(aft.max(0).mul(0.12)), beam.mul(0.2), q).mul(smoothstep(-0.05, 0.15, aft)).mul(smoothstep(half.mul(5.2), half.mul(0.4), aft));
              // Rhythmic oar-dip splashes along both flanks for rowing longships (shape.w > 0.5).
              const oarZone = smoothstep(half.mul(0.2), half.mul(0.45), s).mul(smoothstep(half.mul(1.8), half.mul(1.5), s)).mul(smoothstep(beam.mul(2.1), beam.mul(1.15), q)).mul(smoothstep(beam.mul(0.55), beam.mul(1.05), q));
              const oarBeat = sin(s.mul(24).sub(time.mul(5.4))).mul(0.5).add(0.5).pow(3);
              const oars = oarZone.mul(oarBeat).mul(shape.w).mul(0.85);
              const here = max(max(arms, wash), max(bow, oars)).mul(fade).mul(shape.x);
              const stronger = here.greaterThan(wake);
              flowS.assign(stronger.select(s, flowS));
              flowQ.assign(stronger.select(arms.greaterThan(wash).select(arm, q), flowQ));
              wake.assign(max(wake, here));
              const kWave = sin(armDist.mul(18).sub(time.mul(3.4))).mul(smoothstep(armW.mul(1.7), 0, arm)).mul(fade).mul(shape.x).mul(0.22);
              const sternWave = sin(s.mul(14).sub(time.mul(3.8))).mul(wash).mul(fade).mul(shape.x).mul(0.14);
              slv.addAssign(right.mul(sideSign.mul(kWave)).add(fwd.mul(sternWave)));
            });
          }
        });
        const wakeFoam = float(0).toVar();
        If(wake.greaterThan(0.01), () => {
          // Foam streaks drawn out along the hull's course, finer across it.
          const lace = smoothstep(0.15, 0.75, mx_worley_noise_float(vec3(flowS.mul(3.5).sub(time.mul(0.7)), flowQ.mul(30), time.mul(0.3))));
          const fine = mx_noise_float(vec3(flowS.mul(18).sub(time.mul(1.8)), flowQ.mul(60), time.mul(0.6))).mul(0.5).add(0.5);
          wakeFoam.assign(wake.mul(lace.mul(0.5).add(fine.mul(0.3)).add(0.2)).min(1));
        });
        return vec3(slv.x, slv.y, wakeFoam);
      })();
      const wakeSlope = wakeField.xy;
      const wakeFoam = wakeField.z;

      // Wave-conforming major ocean ripples (whale breaches, flukeprints, dice drops, lightning):
      // returns xy = radial slope, z = frothy impact ring foam, w = calm glassy flukeprint slick (0..1).
      const rippleField = Fn(() => {
        const slv = vec2(0, 0).toVar();
        const rFoam = float(0).toVar();
        const slick = float(0).toVar();
        If(seaRipplesOn.greaterThan(0.5), () => {
          const p = positionWorld.xz;
          for (let i = 0; i < RIPPLE_SLOTS; i++) {
            const rp = seaRipples.element(i) as unknown as Node<'vec4'>;
            const amp = abs(rp.w);
            const d = p.sub(rp.xy);
            const rMax = rp.z.add(0.45);
            If(amp.greaterThan(0.004).and(dot(d, d).lessThan(rMax.mul(rMax))), () => {
              const dist = d.length().max(0.001);
              const dir = d.div(dist);
              const dr = dist.sub(rp.z);
              // Leading crest + trailing capillary ripple curving directly over 3D ocean swells.
              const w1 = sin(dr.mul(28)).mul(smoothstep(0.28, 0.0, abs(dr)));
              const w2 = sin(dr.mul(44).add(1.8)).mul(smoothstep(0.22, 0.0, abs(dr.add(0.18)))).mul(0.5);
              slv.addAssign(dir.mul(w1.add(w2).mul(amp).mul(0.32)));
              const ringF = smoothstep(0.11, 0.0, abs(dr)).mul(amp).mul(0.42);
              rFoam.assign(max(rFoam, ringF));
              // Negative w flags a whale flukeprint: calm glassy water patch inside the expanding ring.
              const isFluke = rp.w.lessThan(0).select(float(1), float(0));
              slick.assign(max(slick, smoothstep(rp.z.mul(0.88), rp.z.mul(0.25), dist).mul(amp).mul(isFluke)));
            });
          }
        });
        return vec4(slv.x, slv.y, rFoam, slick);
      })();
      const rippleSlope = rippleField.xy;
      const rippleFoam = rippleField.z;
      const flukeSlick = rippleField.w;

      // 3D shoaling breaker face slope: tilts breaking coastal rollers shoreward so they catch real light.
      const breakerFace = Fn(() => {
        const out = vec3(0, 0, 0).toVar();
        if (!low) {
          If(sdfF.lessThan(0.95).and(sdfF.greaterThan(0.01)).and(this.shoreline.greaterThan(0.01)), () => {
            const p = positionWorld.xz;
            const warp = surfWarp(p);
            const ph = surfPhase(sdfF, warp);
            // Steep shoreward face right ahead of the crest (0..0.16); only fetch SDF gradient on the crest ribbon.
            const faceK = smoothstep(0.0, 0.035, ph).mul(smoothstep(0.16, 0.04, ph)).mul(smoothstep(0.92, 0.14, sdfF)).mul(this.shoreline).mul(underSurge.oneMinus()).mul(surfSetFromWarp(warp));
            If(faceK.greaterThan(0.01), () => {
              const gx = sdfLevel0(p.add(vec2(0.06, 0))).sub(sdfF);
              const gz = sdfLevel0(p.add(vec2(0, 0.06))).sub(sdfF);
              const gLen = vec2(gx, gz).length().max(0.001);
              // Positive gradient points seaward; shoreward breaker face tilts away from land (+grad).
              out.assign(vec3(gx.div(gLen).mul(faceK).mul(0.32), gz.div(gLen).mul(faceK).mul(0.32), faceK));
            });
          });
        }
        return out;
      })();
      const breakerSlope = breakerFace.xy;
      const breakerCrest = breakerFace.z;

      // Cat's paws gust level (0.45 in lulls .. 1.3 in gusts) shared by ripples, roughness and glitter:
      // smooth multi-wave patches across the open sea blending into the island's windGust field near shore.
      let gustLevel: Node<'float'> = float(0.85);
      if (!low) {
        const pG = positionWorld.xz;
        const gA = sin(pG.x.mul(0.09).add(pG.y.mul(0.06)).sub(time.mul(0.045))).mul(cos(pG.y.mul(0.08).sub(pG.x.mul(0.05)).add(time.mul(0.032))));
        const gB = sin(pG.x.mul(-0.14).add(pG.y.mul(0.11)).sub(time.mul(0.06))).mul(0.5);
        const gustFar = gA.mul(0.65).add(gB.mul(0.35)).mul(0.5).add(0.5);
        const near = smoothstep(18, 9, pG.length());
        const gustMix = Fn(() => {
          const v = smoothstep(0.28, 0.76, gustFar).toVar();
          If(near.greaterThan(0.01), () => {
            v.assign(mix(v, windGust(pG), near));
          });
          return v;
        })();
        gustLevel = mix(float(0.45), float(1.3), gustMix);
      }
      const gustNorm = clamp(gustLevel.sub(0.45).div(0.85), 0, 1);

      // Far water: fine ripples fade out and the surface turns a little rougher, so at grazing
      // angles it reads as a softly glinting sea rather than a repeating white texture.
      const gerstnerSl = Fn(() => {
        const calmK = float(1).sub(flukeSlick.mul(0.85));
        const nd = detail.xy.mul(0.32).mul(chop.mul(0.5).add(0.5)).mul(gustLevel).mul(calmK).mul(mix(float(1), float(0.3), farFade));
        return vec2(waveN.dx.sub(nd.x).sub(wakeSlope.x).sub(rippleSlope.x).sub(breakerSlope.x), waveN.dz.sub(nd.y).sub(wakeSlope.y).sub(rippleSlope.y).sub(breakerSlope.y));
      })();
      let slTotal: Node<'vec2'> = gerstnerSl;
      let worldNormal: Node<'vec3'> = normalize(vec3(gerstnerSl.x.negate(), 1, gerstnerSl.y.negate()));
      /** Whitecaps on breaking crests (FFT sea, or fine crest foam on WebGL2 in stormy chop > 1.12). */
      let whitecap: Node<'float'> = !fft && !low
        ? smoothstep(0.065, 0.14, waveN.disp.y)
            .mul(smoothstep(1.12, 1.35, chop))
            .mul(smoothstep(0.42, 0.78, mx_noise_float(vec3(positionWorld.xz.mul(5.5), time.mul(0.35))).mul(0.5).add(0.5)))
            .mul(0.45)
        : float(0);
      /** Trailing subsurface bubble-cloud cover beneath decaying whitecaps (tints turquoise). */
      let bubbleCloud: Node<'float'> = float(0);
      /** Surface slope that ripples the mirror reflection (smoother than the shading normal). */
      let mirrorSlope: Node<'vec2'> = vec2(waveN.dx.negate(), waveN.dz.negate()).add(detail.xy.mul(0.08)).add(wakeSlope.mul(0.75)).add(rippleSlope.mul(0.85));
      /** The longest waves' normal alone: the swell, without the ripples or the gusts' patches. */
      let swellNormal: Node<'vec3'> = normalize(vec3(waveN.dx.negate(), 1, waveN.dz.negate()));
      /** Thin wave crest pinching for backlit turquoise subsurface scattering. */
      let crestPinch: Node<'float'> = max(smoothstep(0.015, 0.085, waveN.disp.y), breakerCrest.mul(0.85));
      /** Extra pinpoint capillary slope (WebGPU cascade 2, or WebGL2 fine detail n3.xy). */
      let microSlope: Node<'vec2'> = !fft && !low ? detail.zw.mul(0.28).mul(farFade.oneMinus()).mul(float(1).sub(flukeSlick.mul(0.85))) : vec2(0, 0);

      if (fft) {
        const p = positionWorld.xz;
        const amp = shoreF.mul(chop);
        let slope: Node<'vec2'> = vec2(0, 0);
        let broad: Node<'vec2'> = vec2(0, 0);
        let longest: Node<'vec2'> = vec2(0, 0);
        let jxx: Node<'float'> = float(0), jzz: Node<'float'> = float(0), jxz: Node<'float'> = float(0);
        let persistent: Node<'float'> = float(0);
        const count = low ? 2 : fft.length;
        for (let c = 0; c < count; c++) {
          const uv = uvOf(p, c);
          const dv = texture(fft[c].deriv, uv);
          // Only cascades 0 and 1 read their foam texture (cascade 2 is capillary slopes only,
          // reclaiming 1 WebGPU fragment sampler slot: 14/16 instead of 15/16).
          const fv = c < 2 ? texture(fft[c].foam, uv) : null;
          const a = fv ? fv.z : float(0);
          // Fade cascade 2 smoothly into far-sea Toksvig roughness beyond 35 units to prevent horizon shimmer.
          const c2Fade = c === 2 ? smoothstep(85, 32, cameraPosition.sub(positionWorld).length()) : float(1);
          const gk = c === 0 || low ? amp : c === 1 ? amp.mul(mix(float(1), gustLevel, 0.5)) : amp.mul(gustLevel).mul(c2Fade).mul(float(1).sub(flukeSlick.mul(0.85)));
          slope = slope.add(back(dv.xy, c).mul(gk));
          if (c < 2) broad = broad.add(back(dv.xy, c).mul(gk));
          if (c === 0) longest = back(dv.xy, c).mul(gk);
          const { cs, sn } = rot(c);
          // R^T M R for the symmetric tensor [[jxx, jxz], [jxz, jzz]].
          jxx = jxx.add(dv.z.mul(cs * cs).add(a.mul(2 * cs * sn)).add(dv.w.mul(sn * sn)).mul(gk));
          jxz = jxz.add(dv.z.mul(-cs * sn).add(a.mul(cs * cs - sn * sn)).add(dv.w.mul(cs * sn)).mul(gk));
          jzz = jzz.add(dv.z.mul(sn * sn).sub(a.mul(2 * cs * sn)).add(dv.w.mul(cs * cs)).mul(gk));
          if (fv) persistent = persistent.add(fv.x.mul(c === 0 ? 1 : 0.55));
        }
        if (low) {
          // The finest waves from the tiled ripple map instead of their own cascade.
          const fine = texture(this.normalTex, p.mul(1.7).add(vec2(time.mul(0.03), time.mul(-0.027)))).xy.mul(2).sub(1);
          slope = slope.add(fine.mul(amp).mul(0.09).mul(mix(float(1), float(0.3), farFade)));
        } else {
          // Reuse the already-sampled capillary cascade (slope - broad) for crisp pinpoint diamond
          // wavelets at zero extra texture reads.
          microSlope = slope.sub(broad).mul(farFade.oneMinus()).mul(mix(float(0.55), float(0.95), ultraTier));
        }
        const rings = rainRings(p);
        const jx = max(jxx.add(1), 0.15), jz = max(jzz.add(1), 0.15);
        const sl = vec2(slope.x.div(jx), slope.y.div(jz)).add(rings.mul(0.12)).add(wakeSlope).add(rippleSlope).add(breakerSlope);
        slTotal = sl;
        worldNormal = normalize(vec3(sl.x.negate(), 1, sl.y.negate()));
        // The finest ripples would shred the mirror image into a saw-tooth; use the longer waves + wakes + major ripples.
        mirrorSlope = broad.negate().mul(0.6).add(wakeSlope.mul(0.75)).add(rippleSlope.mul(0.85));
        swellNormal = normalize(vec3(longest.x.negate(), 1, longest.y.negate()));
        crestPinch = max(clamp(jxx.add(jzz).negate().mul(0.75), 0, 1), breakerCrest.mul(0.85));
        // Whitecaps where the surface folds over, advecting downwind into wind-stretched bubble lace,
        // plus delicate storm Langmuir foam windrows in heavy weather (chop > 1.15).
        const J = jxx.add(1).mul(jzz.add(1)).sub(jxz.mul(jxz));
        const fresh = clamp(float(0.42).sub(J).mul(2.6), 0, 1);
        const cover = clamp(max(persistent.mul(0.85), fresh), 0, 1).mul(shoreF);
        bubbleCloud = smoothstep(0.14, 0.68, persistent).mul(shoreF);
        whitecap = Fn(() => {
          const w = float(0).toVar();
          const windrowAmt = low ? float(0) : smoothstep(1.15, 1.48, chop).mul(shoreF);
          If(cover.greaterThan(0.02).or(windrowAmt.greaterThan(0.01)), () => {
            if (low) {
              const coarse = mx_noise_float(vec3(p.mul(16), time.mul(0.25))).mul(0.5).add(0.5);
              w.assign(smoothstep(cover.oneMinus().sub(0.12), cover.oneMinus().add(0.12), coarse).mul(smoothstep(0.02, 0.35, cover)));
            } else {
              // Stretch ridge noise along the wind so trailing whitecap foam reads as lacy windrows without 3D Worley cost.
              const along = dot(p, windDir).mul(0.55);
              const across = p.x.mul(windDir.y.negate()).add(p.y.mul(windDir.x)).mul(1.6);
              const wp = vec2(along, across);
              const ridge = float(1).sub(abs(mx_noise_float(vec3(wp.mul(11), time.mul(0.28))))).pow(2.2);
              const coarse = mx_noise_float(vec3(wp.mul(18), time.mul(0.22))).mul(0.5).add(0.5);
              const lace = ridge.mul(0.6).add(coarse.mul(0.4));
              const cap = smoothstep(cover.oneMinus().sub(0.15), cover.oneMinus().add(0.12), lace).mul(smoothstep(0.02, 0.32, cover));
              // Storm Langmuir windrows: faint wind-parallel frothy streaks across open chop.
              const streak = float(1).sub(abs(mx_noise_float(vec3(along.mul(0.32), across.mul(2.8), time.mul(0.09))))).pow(4.0);
              const windrow = streak.mul(coarse).mul(windrowAmt).mul(0.32);
              w.assign(max(cap, windrow));
            }
          });
          return w;
        })();
      }
      // View-space refraction offset so underwater distortion rotates faithfully as the player orbits.
      const vRefrSlope = transformNormalToView(vec3(slTotal.x, 0, slTotal.y));
      const refractShift: Node<'vec2'> = vec2(vRefrSlope.x, vRefrSlope.y).mul(fft ? 0.068 : 0.048);

      // Coastal foam: domain-warped 2D intersecting ridge-cellular lace (replaces two costly 3D
      // Worley loops with finer, faster lacy bubble walls) + wave-group breaking surf bands.
      const foam = Fn(() => {
        const s = sdfF;
        // Only pay for the noise where foam can exist (a band around the coast).
        const out = float(0).toVar();
        If(s.lessThan(1.15).and(s.greaterThan(-0.12)), () => {
          const p = positionWorld.xz;
          const flow = vec2(time.mul(0.05), time.mul(-0.035));
          // Reuse surfWarp for both coastal domain warp and patchy foam drift (5 vs 8 3D noises).
          const warp = surfWarp(p);
          const q = low ? p : p.add(vec2(warp, sin(p.x.mul(2.1).add(warp.mul(2.4))).mul(0.5)).mul(0.14));
          const breakup = low ? float(0.7) : smoothstep(0.24, 0.76, mx_noise_float(vec3(p.mul(9.5), time.mul(0.4))).mul(0.5).add(0.5));
          // Intersecting dual-angle domain-warped bubble-wall cusps (zero 3D Worley cell loops).
          const a1 = abs(mx_noise_float(vec3(q.mul(7.2).add(flow.mul(3)), time.mul(0.16))));
          const a2 = abs(mx_noise_float(vec3(vec2(q.x.mul(0.78).sub(q.y.mul(0.62)), q.x.mul(0.62).add(q.y.mul(0.78))).mul(8.6).sub(flow.mul(2.4)), time.mul(0.19))));
          const lace = smoothstep(0.18, 0.015, min(a1, a2)).mul(breakup.mul(0.7).add(0.3));
          let fine: Node<'float'> = lace.mul(0.6);
          if (!low) {
            const b1 = abs(mx_noise_float(vec3(q.mul(19.5).sub(flow.mul(5)), time.mul(0.3))));
            fine = smoothstep(0.14, 0.012, b1).mul(breakup);
          }
          const cover = smoothstep(-0.35, 0.55, warp);
          // Thick surf against the cliffs: solid at the rock, opening into lace further out.
          const contact = smoothstep(0.36, 0.03, s.add(warp.mul(0.07)));
          const solid = smoothstep(0.13, 0.0, s.add(warp.mul(0.04)));
          const surf = contact.mul(max(solid, lace.mul(0.72).add(fine.mul(0.48)).mul(cover.mul(0.5).add(0.5))));
          // Wave fronts rolling in and breaking, modulated by slow wave-group sets so every 3rd–4th surges higher.
          const bandPhase = surfPhase(s, warp);
          const crest = smoothstep(0.0, 0.05, bandPhase).mul(smoothstep(0.3, 0.07, bandPhase));
          const bands = crest.mul(smoothstep(0.62, 0.08, s)).mul(lace.mul(0.55).add(fine.mul(0.28)).add(0.24)).mul(surfSetFromWarp(warp));
          // Wispy lace drifting away from the coast.
          const trails = lace.mul(fine.mul(0.6).add(0.4)).mul(cover).mul(smoothstep(0.82, 0.15, s)).mul(0.55);
          const f = max(surf, max(bands, trails));
          out.assign(clamp(f, 0, 1).mul(smoothstep(-0.12, -0.02, s)).mul(this.shoreline).mul(underSurge.oneMinus()));
        });
        return out;
      })();

      // Foam where anything pierces the surface: cliffs, boulders, pier posts, moored boats,
      // the lighthouse islet's breaking surf collar, waterfall plunge pools, wakes and major ripples.
      const contactFoam = Fn(() => {
        const out = float(0).toVar();
        const facing = smoothstep(0.1, 0.4, max(dot(vec3(0, 1, 0), normalize(cameraPosition.sub(positionWorld))), 0));
        // Restrict the wide surf collar to the static lighthouse rock so outer ships, buoys and dice stay crisp.
        const nearLh = smoothstep(2.6, 1.4, positionWorld.xz.sub(this.lighthousePos.xz).length());
        const rimLimit = mix(float(0.08), float(0.20), nearLh);
        If(thickness.lessThan(rimLimit), () => {
          const p = positionWorld.xz;
          const cn = mx_noise_float(vec3(p.mul(22), time.mul(0.42)));
          const lace = smoothstep(0.32, 0.65, cn.mul(0.5).add(0.5));
          const ragged = low ? thickness : thickness.add(cn.mul(0.026));
          const swellCollar = mix(float(1), sin(time.mul(1.5).sub(thickness.mul(18))).mul(0.35).add(0.65), nearLh);
          out.assign(smoothstep(rimLimit, 0.0, ragged).mul(lace.mul(0.5).add(0.5)).mul(swellCollar).mul(facing));
        });
        return max(out, max(wakeFoam, rippleFoam).mul(facing));
      })();

      // Wave-riding waterfall plunge boil right below coastal river outfalls (sdfTex.a > 0.32).
      const plumeBoil = Fn(() => {
        const out = float(0).toVar();
        If(plumeF.greaterThan(0.25), () => {
          const p = positionWorld.xz;
          const churn = mx_noise_float(vec3(p.mul(24), time.mul(1.9))).mul(0.5).add(0.5);
          const fine = mx_noise_float(vec3(p.mul(52), time.mul(2.8))).mul(0.5).add(0.5);
          out.assign(smoothstep(0.28, 0.78, plumeF).mul(churn.mul(0.6).add(fine.mul(0.4)).mul(0.55).add(0.45)).clamp(0, 1));
        });
        return out;
      })();

      // Shoal breaks under the fog: now and then the swell stands up and breaks white over
      // something just under the surface, a short crest rolling on downwind and leaving foam
      // behind it as it fades.
      const shoal = Fn(() => {
        const out = float(0).toVar();
        If(fogF.greaterThan(0.02), () => {
          const p = positionWorld.xz;
          const q = p.mul(1.1);
          const cell = floor(q);
          const h = fract(sin(dot(cell, vec2(127.1, 311.7))).mul(43758.5453));
          const h2 = fract(h.mul(13.37));
          const h3 = fract(h.mul(71.13));
          const rel = q.sub(cell.add(vec2(h, h2).mul(0.5).add(0.25))).div(1.1);
          const u = dot(rel, windDir);
          const v = dot(rel, vec2(windDir.y.negate(), windDir.x));
          const period = h3.mul(5).add(7);
          const age = fract(time.div(period).add(h.mul(3.1))).mul(period);
          const front = age.mul(0.1).sub(0.06);
          const width = smoothstep(0.24, 0.04, abs(v).add(age.mul(0.012)));
          const crest = smoothstep(0.045, 0.0, abs(u.sub(front))).mul(smoothstep(0.0, 0.3, age)).mul(exp(age.mul(-0.75)));
          const trail = smoothstep(0.0, -0.05, u.sub(front)).mul(smoothstep(-0.32, -0.08, u.sub(front))).mul(exp(age.mul(-1.1))).mul(0.55);
          const lumps = smoothstep(-0.2, 0.5, mx_noise_float(vec3(p.mul(11), time.mul(0.6))));
          out.assign(max(crest, trail).mul(width).mul(lumps).mul(smoothstep(0.33, 0.37, h3)).mul(smoothstep(0.1, 0.6, fogF)));
        });
        return out;
      })();
      const surgeFoam = Fn(() => {
        const out = float(0).toVar();
        If(this.surgeWaves.greaterThan(0.005), () => {
          const p = positionWorld.xz;
          const s = sdfF;
          const warp = surfWarp(p);
          const phase = fract(s.mul(1.4).add(time.mul(0.6)).add(warp.mul(0.6)));
          const stretch = smoothstep(0.4, 0.75, mx_noise_float(vec3(p.mul(1.3), time.mul(0.15))).mul(0.5).add(0.5));
          const front = smoothstep(0.0, 0.05, phase).mul(smoothstep(0.28, 0.06, phase)).mul(smoothstep(2.6, 0.6, s)).mul(smoothstep(0.2, 0.7, s)).mul(stretch);
          const foamy = mx_noise_float(vec3(p.mul(6.5), time.mul(0.6))).mul(0.5).add(0.5).add(mx_noise_float(vec3(p.mul(17), time.mul(0.9))).mul(0.2));
          const lumps = smoothstep(0.45, 0.8, foamy);
          const shallow = smoothstep(0.13, 0.015, thickness.add(foamy.sub(0.5).mul(0.06))).mul(smoothstep(0.5, -0.05, s));
          out.assign(clamp(max(front.mul(lumps.mul(0.8).add(0.2)), shallow.mul(lumps).mul(0.85)).mul(reachF).mul(this.surgeWaves), 0, 1));
        });
        return out;
      })();
      const boil = Fn(() => {
        const out = float(0).toVar();
        If(shoalF.greaterThan(0.01), () => {
          const p = positionWorld.xz;
          const churn = smoothstep(0.15, 0.6, mx_noise_float(vec3(p.mul(3.4), time.mul(1.1))).add(mx_noise_float(vec3(p.mul(9), time.mul(1.7))).mul(0.35)));
          const bubbles = smoothstep(0.55, 0.8, mx_noise_float(vec3(p.mul(26), time.mul(2.6))));
          out.assign(max(churn.mul(0.55), bubbles.mul(churn.mul(0.6).add(0.25))).mul(shoalF));
        });
        return out;
      })();
      const settled = Fn(() => {
        const out = float(1).toVar();
        const near = this.emerging.z.mul(smoothstep(1.55, 1.05, positionWorld.xz.sub(this.emerging.xy).length()));
        If(near.greaterThan(0.01), () => {
          const p = positionWorld.xz;
          const n = mx_noise_float(vec3(p.mul(4.2), time.mul(0.7))).mul(0.5).add(0.5).add(mx_noise_float(vec3(p.mul(13), time.mul(1.3))).mul(0.18));
          out.assign(mix(float(1), smoothstep(near.mul(0.75).sub(0.05), near.mul(0.75).add(0.18), n), near));
        });
        return out;
      })();
      const foamAll = max(max(max(foam, contactFoam).mul(settled), max(whitecap, plumeBoil)), max(max(shoal, surgeFoam), boil));
      // Keep normalNode free of screen-space derivatives on foamAll so the fragment shader stays
      // light across open water; foam relief is shaded directly into foamAlbedo below.
      const normalNode = transformNormalToView(worldNormal);

      const body = Fn(() => {
        const s = sdfF;
        const depthApprox = smoothstep(-0.02, 1.8, s);
        const refrThick = thickness.toVar();
        const refr = vec3(0.009, 0.055, 0.095).toVar();
        // Open deep sea (thickness >= 4.5) has near-zero Beer-Lambert floor visibility, so skip
        // refracted depth + scene texture fetches across the outer ocean (ships/whales/reefs keep < 4.5).
        If(thickness.lessThan(4.5), () => {
          const offset = refractShift.mul(depthApprox.oneMinus().mul(0.7).add(0.3)).mul(smoothstep(0.0, 0.08, thickness)).div(swellF.mul(8).add(1));
          const rawUV = screenUV.add(offset).clamp(0.002, 0.998);
          // Single refracted depth fetch performs both silhouette safety (above-water guard) and
          // exact refracted water thickness — zero redundant seaSafeUV depth samples.
          const rawViewZ = perspectiveDepthToViewZ(seaDepth.sample(rawUV), cameraNear, cameraFar);
          const rawThick = positionView.z.sub(rawViewZ);
          const safe = rawThick.greaterThan(0.0);
          const baseUV = safe.select(rawUV, screenUV);
          refrThick.assign(safe.select(rawThick, thickness).max(0));
          const baseRefr = seaRefr.sample(baseUV).level(float(0));
          refr.assign(baseRefr.rgb);
          if (!low) {
            // Ultra subtle prismatic RGB refraction in clear shallows (plain TextureNode taps reuse
            // baseRefr's binding with zero extra framebuffer copies or samplers).
            If(ultraTier.greaterThan(0.5).and(refrThick.lessThan(0.75)).and(refrThick.greaterThan(0.04)), () => {
              const disp = offset.mul(0.11).mul(smoothstep(0.04, 0.2, refrThick));
              const uvR = baseUV.add(disp).clamp(0.002, 0.998);
              const uvB = baseUV.sub(disp).clamp(0.002, 0.998);
              refr.assign(vec3(texture(baseRefr.value, uvR).level(float(0)).r, refr.g, texture(baseRefr.value, uvB).level(float(0)).b));
            });
          }
        });
        const farShelf = smoothstep(1.2, 2.4, s);
        const optical = mix(refrThick.mul(0.95), refrThick.mul(0.85).add(depthApprox.mul(0.75)), farShelf);
        const deep = vec3(0.009, 0.082, 0.158);
        const mid = vec3(0.015, 0.22, 0.31);
        const shallow = vec3(0.058, 0.43, 0.44);
        const tint = mix(shallow, mix(mid, deep, smoothstep(0.5, 1.6, optical)), smoothstep(0.05, 0.6, optical));
        // True spectral Beer-Lambert transmittance: red absorbs first, then green, leaving crystal-clear shallows.
        const T = exp(vec3(-2.35, -0.74, -0.44).mul(optical));
        const silt = Fn(() => {
          const c = vec4(0, 0, 0, 0).toVar();
          If(silted.greaterThan(0.001), () => {
            const p = positionWorld.xz;
            const swirl = mx_noise_float(vec3(p.mul(1.7).add(vec2(sdfF.mul(1.2), 0)), time.mul(0.35))).mul(0.5).add(0.5);
            const fine = mx_noise_float(vec3(p.mul(6.3), time.mul(0.6))).mul(0.5).add(0.5);
            const mud = mix(vec3(0.1, 0.066, 0.03), vec3(0.19, 0.14, 0.072), swirl.mul(0.7).add(fine.mul(0.3)));
            const plume = smoothstep(2.9, 0.2, sdfF.add(swirl.sub(0.5).mul(2.2)));
            c.assign(vec4(mix(mud, vec3(0.1, 0.16, 0.13), smoothstep(0.5, 1.9, sdfF)), plume.mul(swirl.mul(0.4).add(0.6))));
          });
          return c;
        })();
        const muddy = silted.mul(silt.w).mul(mix(float(1), smoothstep(0.004, 0.07, refrThick), smoothstep(0.04, -0.12, sdfF)));
        const inscatter = tint.mul(vec3(1).sub(T)).mul(smoothstep(0.0, 0.035, refrThick).mul(0.82).add(0.18));
        const clear = refr.mul(T).mul(vec3(0.88, 0.98, 0.99)).add(inscatter);
        // Layer 1 of two-layer foam: submerged aerated turquoise bubble veil under surf, whitecaps and waterfall plumes.
        const subBubble = max(bubbleCloud, max(foam.mul(0.52), plumeF.mul(0.75)));
        const aerated = mix(clear, vec3(0.16, 0.45, 0.47), plumeF.mul(0.52)).add(vec3(0.055, 0.21, 0.22).mul(subBubble).mul(0.14));
        // Subtle waterline contact meniscus occlusion right where pier pilings, cliff toes and hulls enter the sea.
        const meniscus = mix(float(0.84), float(1.0), smoothstep(0.008, 0.14, thickness));
        const col = mix(aerated, silt.xyz, muddy.mul(0.85)).mul(meniscus);
        // The swell seen from above: modulate water body subtly by wave facet orientation before SSS.
        const swellLit = dot(swellNormal, this.sunDir);
        const facet = swellLit.sub(this.sunDir.y).add(dot(worldNormal, this.sunDir).sub(swellLit).mul(0.4)).mul(mix(float(1.8), float(0.7), farFade));
        const waved = col.mul(facet.add(1).max(0));
        const murk = vec3(0.026, 0.04, 0.05).add(vec3(luminance(col)).mul(vec3(0.4, 0.45, 0.5)));
        const pale = mix(waved, waved.mul(0.5).add(vec3(0.05, 0.34, 0.36)), shoalF.mul(0.7));
        return mix(pale, murk, fogF.mul(0.82));
      })();

      // Schlick Fresnel: grazing angles reflect the sky instead of showing the water body.
      const fresnel = Fn(() => {
        const view = normalize(cameraPosition.sub(positionWorld));
        const ndv = max(dot(worldNormal, view), 0);
        return float(0.02).add(float(0.98).mul(pow(float(1).sub(ndv), 5)));
      })();

      // Dual-lobe anisotropic Cox-Munk sun/moon glitter + Ultra pinpoint diamond micro-glints,
      // plus 2-term wave subsurface scattering (grazing backlit + steep-angle tabletop crown glow),
      // shadowed cleanly by exact PCF + cloud shadow visibility inside OceanLightingModel.
      const sunTerm = Fn(() => {
        const view = normalize(cameraPosition.sub(positionWorld));
        const microN = normalize(vec3(worldNormal.x.sub(microSlope.x), worldNormal.y, worldNormal.z.sub(microSlope.y)));
        const H = normalize(view.add(this.sunDir));
        const ndh = max(dot(worldNormal, H), 0);
        const ndhMicro = max(dot(microN, H), 0);
        const T = vec3(windDir.x, 0, windDir.y);
        const B = vec3(windDir.y.negate(), 0, windDir.x);
        const tdh = dot(T, H);
        const bdh = dot(B, H);
        const ax = mix(float(0.046), float(0.112), gustNorm).mul(mix(float(1), float(1.7), farFade)).mul(mix(float(1), float(1.45), moonGlow)).mul(float(1).sub(flukeSlick.mul(0.45)));
        const ay = ax.mul(0.72);
        const dTerm = tdh.mul(tdh).div(ax.mul(ax)).add(bdh.mul(bdh).div(ay.mul(ay))).add(ndh.mul(ndh));
        const broadPath = float(1).div(max(dTerm.mul(dTerm).mul(ax).mul(ay).mul(14), 0.38)).mul(mix(float(0.26), float(0.17), farFade));
        let raw: Node<'float'> = broadPath;
        if (!low) {
          const aM = mix(float(0.016), float(0.027), gustNorm);
          const dm = float(1).sub(ndhMicro.mul(ndhMicro)).div(aM.mul(aM)).add(ndhMicro.mul(ndhMicro));
          const diamonds = float(1).div(max(dm.mul(dm).mul(aM).mul(aM).mul(88), 0.42)).mul(farFade.oneMinus()).mul(mix(float(0.58), float(0.82), ultraTier));
          raw = broadPath.add(diamonds);
        }
        const glint = min(raw.div(raw.mul(0.65).add(1)), float(1.22));
        const sunGlintGain = smoothstep(-0.04, 0.14, this.sunDir.y).mul(float(1).add(smoothstep(0.32, 0.04, this.sunDir.y).mul(0.14)));
        const glintGain = max(sunGlintGain.mul(this.daylight.mul(0.45).add(0.55)), moonGlow.mul(0.58));
        const sparkle = this.sunColor.mul(glint).mul(glintGain);
        // 2-term wave SSS: grazing backlit turquoise + steep-angle crest-face crown glow (visible at 53° table view).
        const grazing = pow(float(1).sub(max(dot(vec3(0, 1, 0), view), 0)), 1.3);
        const backDir = normalize(this.sunDir.negate().add(worldNormal.mul(0.55)));
        const back = pow(max(dot(view, backDir), 0), 3.0);
        const crestH = smoothstep(-0.01, 0.068, positionWorld.y.sub(SEA_LEVEL));
        const crestMask = max(crestH, crestPinch.mul(0.78));
        const sunElevVis = smoothstep(-0.02, 0.2, this.sunDir.y);
        const lowSunBoost = float(1).add(float(1).sub(this.sunDir.y.clamp(0, 1)).mul(0.48));
        const steepCrown = pow(max(dot(worldNormal, this.sunDir.negate().add(vec3(0, 0.35, 0)).normalize()), 0), 2.2).mul(crestPinch.mul(0.24).add(breakerCrest.mul(0.35)));
        const sssCol = vec3(0.038, 0.46, 0.41).mul(back.mul(grazing).mul(0.56).add(steepCrown)).mul(crestMask).mul(this.sunColor).mul(sunElevVis).mul(lowSunBoost).mul(silted.oneMinus()).mul(fogF.oneMinus());
        return sparkle.add(sssCol).mul(foamAll.oneMinus());
      })();

      // Passing cloud shadows deepen the sea into cool sapphire-teal rather than dimming neutrally.
      const cloudSea = mix(vec3(0.58, 0.68, 0.82), vec3(1, 1, 1), shade.mul(0.65).add(0.35));
      const lit = mix(body.mul(night.mul(1.1)), body, this.daylight).mul(cloudSea).mul(mix(vec3(1, 1, 1), this.lightTint, 0.5));
      // Lightning bolts throw an electric-blue specular sheen across the storm wave facets.
      const flashSpec = Fn(() => {
        const out = vec3(0, 0, 0).toVar();
        If(this.flash.greaterThan(0.005), () => {
          const view = normalize(cameraPosition.sub(positionWorld));
          const r = reflect(view.negate(), worldNormal);
          out.assign(vec3(0.65, 0.76, 1.0).mul(pow(max(dot(r, this.flashDir), 0), 28)).mul(this.flash).mul(1.2).mul(foamAll.oneMinus()));
        });
        return out;
      })();
      // Sweeping golden lighthouse searchlight catching night ocean swells (0 ms by day).
      const lhSpec = Fn(() => {
        const out = vec3(0, 0, 0).toVar();
        If(this.lighthouseOn.greaterThan(0.01), () => {
          const toP = positionWorld.xz.sub(this.lighthousePos.xz);
          const d = toP.length().max(0.01);
          const dir = toP.div(d);
          const cone = pow(max(dot(dir, this.lighthouseDir.xz), 0), 22.0);
          const falloff = exp(d.negate().mul(0.095)).mul(smoothstep(0.6, 2.2, d));
          const facet = pow(max(dot(worldNormal, normalize(vec3(dir.x.negate().mul(0.4), 0.9, dir.y.negate().mul(0.4)))), 0), 10.0).mul(0.7).add(0.3);
          out.assign(vec3(1.0, 0.86, 0.54).mul(cone).mul(falloff).mul(facet).mul(this.lighthouseOn).mul(0.85).mul(foamAll.oneMinus()));
        });
        return out;
      })();
      // Without the mirror (Low/Medium), blend grazing Fresnel reflection toward the unified sky/fog
      // horizon colour so distant water shimmers seamlessly into the horizon without a dark band.
      const emissivePlain = Fn(() => {
        const baseCol = lit.mul(fresnel.oneMinus()).toVar();
        if (opts.fogColorAt) {
          const view = normalize(cameraPosition.sub(positionWorld));
          const rDir = reflect(view.negate(), worldNormal);
          const skyCol = opts.fogColorAt(normalize(vec3(rDir.x, max(rDir.y, 0.01), rDir.z)));
          const horAmt = fresnel.mul(mix(float(0.36), float(0.88), farFade)).mul(silted.mul(0.45).oneMinus()).mul(fogF.mul(0.6).oneMinus());
          baseCol.assign(mix(lit, skyCol, horAmt));
        }
        return baseCol.mul(foamAll.oneMinus()).add(flashSpec).add(lhSpec);
      })();
      const foamShade = mix(float(0.84), float(1.06), smoothstep(0.18, 0.72, foamAll));
      const foamAlbedo = foamColor.mul(foamAll).mul(foamShade);
      return {
        normalNode,
        colorNode: vec4(foamAlbedo, 1),
        foamAlbedo,
        sunTerm,
        // Cat's paws gusts + whale flukeprint slick + far-sea Toksvig roughness + matte bubbly foam.
        roughnessNode: mix(
          max(mix(mix(float(0.10), float(0.18), gustNorm), float(0.26), farFade).mul(float(1).sub(flukeSlick.mul(0.6))), silted.mul(0.32)),
          float(0.82),
          foamAll,
        ),
        emissivePlain,
        mirrorSlope,
        mirrored: (mirror: ReturnType<typeof reflector>) => {
          // Transform wave slope into view space so reflection distortion stays camera-aligned and
          // stretches vertically like real water ripples; damp right at waterlines so cliff bases,
          // piers and boat hulls stay glued cleanly to their reflections.
          const view = normalize(cameraPosition.sub(positionWorld));
          const ndv = max(dot(vec3(0, 1, 0), view), 0.35);
          const vSlope = transformNormalToView(vec3(mirrorSlope.x, 0, mirrorSlope.y));
          const contactDamp = smoothstep(0.0, 0.24, thickness).mul(smoothstep(0.0, 0.22, sdfF).mul(0.55).add(0.45));
          const ripOff = vec2(vSlope.x.mul(0.032), vSlope.y.mul(0.088).div(ndv)).mul(contactDamp);
          const rippled = mirror.uvNode!.add(ripOff).clamp(0.002, 0.998);
          mirror.uvNode = rippled;
          const mirrorDepth = mirror.getDepthNode();
          mirrorDepth.uvNode = rippled;
          // Smooth sky-to-object silhouette transition removes the 3x bright cyan halo around cliffs & masts.
          const isSky = smoothstep(0.99985, 0.99999, mirrorDepth.r);
          // Anisotropic vertical planar reflection blur on reflected cliffs, piers, trees and ships
          // (2 taps High, 3 symmetric taps Ultra); smooth half-res sky & calm waterlines stay 1 tap.
          // Plain `texture(mirror.value, uv)` shares `mirror`'s live binding by texture uuid (0 extra samplers).
          const blurY = float(0.0018).add(gustNorm.mul(0.006)).add(farFade.mul(0.004)).mul(contactDamp).mul(float(1).sub(flukeSlick.mul(0.75)));
          const mirrorRgb = Fn(() => {
            const c = mirror.rgb.toVar();
            const needBlur = isSky.lessThan(0.95).and(blurY.greaterThan(0.002)).and(foamAll.lessThan(0.85));
            If(needBlur, () => {
              const uvDn = rippled.sub(vec2(0, blurY)).clamp(0.002, 0.998);
              If(ultraTier.greaterThan(0.5), () => {
                const uvUp = rippled.add(vec2(0, blurY)).clamp(0.002, 0.998);
                c.assign(c.mul(0.46).add(texture(mirror.value, uvUp).level(float(0)).rgb.add(texture(mirror.value, uvDn).level(float(0)).rgb).mul(0.27)));
              }).Else(() => {
                c.assign(c.mul(0.58).add(texture(mirror.value, uvDn).level(float(0)).rgb.mul(0.42)));
              });
            });
            return c;
          })();
          const skyBoost = mix(this.skyGain.mul(0.85), this.skyGain.mul(1.18), fresnel);
          const rawRefl = mix(mirrorRgb.mul(vec3(0.84, 0.92, 0.97)), mirrorRgb.mul(skyBoost), isSky);
          const reflPeak = max(rawRefl.r, max(rawRefl.g, rawRefl.b));
          // Gently compress bright sky reflections so grazing water keeps rich colour instead of clipping white.
          const reflected = rawRefl.div(reflPeak.mul(0.34).add(1));
          // Grazing angles reflect drifting clouds & sky richly while steep views keep the island's shallows clear.
          const skyAmt = mix(fresnel.mul(0.65), fresnel.mul(0.92), farFade).mul(silted.mul(0.45).oneMinus());
          const objAmt = mix(float(0.24), float(0.76), fresnel).mul(raised.oneMinus());
          const amount = mix(objAmt, skyAmt, isSky).mul(fogF.mul(0.6).oneMinus());
          return mix(lit, reflected, amount).mul(foamAll.oneMinus()).add(flashSpec).add(lhSpec);
        },
      };
    };

    const full = surface(false);
    // Use the lighter shore-foam shader on Low for WebGL2 as well as WebGPU.
    this.tiers = { full, low: surface(true) };
    this.mirror = reflector({ resolutionScale: 0.5, bounces: false, depth: true });
    this.mirror.target.rotation.x = -Math.PI / 2;
    this.mirror.target.position.y = SEA_LEVEL;
    this.mirror.target.updateMatrixWorld();
    const base = this.mirror.reflector as unknown as { getVirtualCamera(c: THREE.Camera): THREE.Camera; updateBefore(frame: { camera?: THREE.Camera }): unknown };
    const virtualCamera = base.getVirtualCamera.bind(base);
    base.getVirtualCamera = (c) => {
      const v = virtualCamera(c);
      v.layers.disable(DETAIL_LAYER);
      return v;
    };
    const renderMirror = base.updateBefore.bind(base);
    const lastView = new THREE.Matrix4();
    base.updateBefore = (frame) => {
      const cam = frame.camera;
      let still = false;
      if (this.mirrorRefresh > 0) {
        this.mirrorRefresh--;
      } else if (frameState.dry) {
        lastView.identity();
      } else if (cam) {
        const m = cam.matrixWorld.elements, l = lastView.elements;
        still = true;
        for (let i = 0; i < 16 && still; i++) still = Math.abs(m[i] - l[i]) < 1e-4;
        lastView.copy(cam.matrixWorld);
        const wakeMirror = this.flash.value > 0.01 || this.surge.value > 0.01;
        if (still && !wakeMirror && frameState.frame % 2 === 1) return undefined;
      }
      const shadow = opts.sun.shadow;
      const auto = shadow.autoUpdate;
      shadow.autoUpdate = false;
      // Align TRAA subpixel jitter with ReflectorNode's screenUV.flipX(): zero jitter when held
      // across still frames (stopping odd/even jump), negate horizontal jitter when moving so it
      // matches the main pass after flipX(). (Only the jitter: the lens's shift for the HUD, in
      // the same two places, stays as it is, or the reflection jumps by it as the camera stops.)
      const pe = cam ? cam.projectionMatrix.elements : null;
      const jx = pe ? pe[8] : 0;
      const jy = pe ? pe[9] : 0;
      if (pe) {
        const lens = cam!.userData.lensShift as { x: number; y: number } | undefined;
        const lx = lens?.x ?? 0, ly = lens?.y ?? 0;
        if (still) {
          pe[8] = lx;
          pe[9] = ly;
        } else {
          pe[8] = lx - (jx - lx);
        }
      }
      const prevDetail = opts.skyDetail?.value ?? 1;
      // 0.5 skips cirrus & sun-march while keeping unified horizon mist so reflected sky meets the horizon seamlessly.
      if (opts.skyDetail) opts.skyDetail.value = 0.5;
      try {
        return renderMirror(frame);
      } finally {
        if (opts.skyDetail) opts.skyDetail.value = prevDetail;
        if (pe) {
          pe[8] = jx;
          pe[9] = jy;
        }
        shadow.autoUpdate = auto;
      }
    };
    this.emissiveMirror = full.mirrored(this.mirror);
    const tier = this.tiers.full;
    mat.normalNode = tier.normalNode;
    mat.colorNode = tier.colorNode;
    mat.roughnessNode = tier.roughnessNode;
    mat.emissiveNode = tier.emissivePlain;
    mat.opacityNode = float(1);
    mat.setupLightingModel = () => new OceanLightingModel(this.sunDir, this.sunDirectLum, tier.foamAlbedo, tier.sunTerm, false);

    this.mesh = new THREE.Mesh(makeOceanGeometry(), mat);
    this.mesh.renderOrder = 10;
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    // Not in its own mirror: from below, the surface lies on the mirror's clipping plane, and
    // drawing it there would cost a second pass of the sea's shading and a copy of the mirror's
    // frame for its refraction, and bind the mirror's texture while it was being drawn into.
    this.mesh.layers.set(DETAIL_LAYER);

    // ----------------------------------------------------------------- seabed
    const bedGeo = makeSeabedGeometry();
    bedGeo.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(bedGeo.getAttribute('position').count * 3), 3));
    bedGeo.setAttribute('aTile', new THREE.Float32BufferAttribute(new Float32Array(bedGeo.getAttribute('position').count), 1));
    bedGeo.setAttribute('aLift', new THREE.Float32BufferAttribute(new Float32Array(bedGeo.getAttribute('position').count), 1));
    this.shapeSeabed(bedGeo, opts.sdf, opts.tiles);
    const bedMat = new THREE.MeshStandardNodeMaterial({ roughness: 1 });
    // The floor under the island travels with its tile, so a rising tile lifts its own patch of
    // sand instead of punching up through a fixed seabed.
    bedMat.positionNode = positionLocal.add(
      vec3(
        0,
        (opts.rise.element(int(attribute<'float'>('aTile', 'float'))) as unknown as Node<'float'>)
          .mul(this.bedFollow)
          .mul(attribute<'float'>('aLift', 'float'))
          .add(this.bankLift(positionLocal.xz)),
        0,
      ),
    );
    // Wave-formed sand ripples (warped so they never look ruled) and darker weed patches. Only
    // near the island: further out the floor lies under metres of water that let nothing through.
    // (Worked out in a branch, but its slope is taken outside it, where derivatives are defined.)
    const ripple = Fn(() => {
      const p = positionWorld.xz;
      const r = float(0.5).toVar();
      If(sdfAt(p).lessThan(2.2), () => {
        const warp = mx_noise_float(vec3(p.mul(0.9), 0)).mul(2.2);
        const w = sin(p.x.mul(9).add(p.y.mul(5.5)).add(warp.mul(4)));
        r.assign(w.mul(0.5).add(0.5).pow(1.6).add(mx_noise_float(vec3(p.mul(6), 1)).mul(0.25)));
      });
      return r;
    })();
    bedMat.normalNode = bumpedNormal(ripple, 0.012);
    bedMat.colorNode = Fn(() => {
      const p = positionWorld.xz;
      // Past the shelf the floor lies 3.6 units down and the water lets about 0.2% of it
      // through, so its weed and pebbles are only worked out near the island.
      const patch = float(0).toVar();
      const pebbles = float(0).toVar();
      If(sdfAt(p).lessThan(2), () => {
        patch.assign(smoothstep(0.15, 0.55, mx_noise_float(vec3(p.mul(0.55), 2))));
        pebbles.assign(smoothstep(0.55, 0.75, mx_worley_noise_float(vec3(p.mul(7), 0)).oneMinus()));
      });
      // (Squared: the sand was tuned under three's second vertex-colour multiply.)
      const base = attribute<'vec3'>('color', 'vec3').mul(attribute<'vec3'>('color', 'vec3'));
      const weed = base.mul(vec3(0.55, 0.72, 0.5));
      const c = mix(base.mul(ripple.mul(0.18).add(0.88)), weed, patch.mul(0.6));
      return vec4(mix(c, c.mul(0.7), pebbles.mul(0.35)), 1);
    })();
    // Shadow-coupled energy-conserving underwater caustics: real pier, boat, cliff and whale
    // shadows carve cleanly through the dancing caustic webs on the seabed with true N·L shading.
    withUnderwaterCaustics(bedMat, this.sunDir, 1.65);
    this.seabed = new THREE.Mesh(bedGeo, bedMat);
    this.seabed.receiveShadow = true;
    // Under the water plane, so never in the mirror (whose camera leaves this layer out).
    this.seabed.layers.set(DETAIL_LAYER);
  }

  private shapeSeabed(bedGeo: THREE.BufferGeometry, sdf: SdfField, tiles: SeabedTile[]) {
    const bp = bedGeo.getAttribute('position');
    const col = bedGeo.getAttribute('color');
    const tileAttr = bedGeo.getAttribute('aTile');
    const liftAttr = bedGeo.getAttribute('aLift');
    const sand = new THREE.Color('#c7b685');
    const reefRock = new THREE.Color('#667765');
    const deepSand = new THREE.Color('#3b5a5c');
    const c = new THREE.Color();
    for (let i = 0; i < bp.count; i++) {
      const x = bp.getX(i), z = bp.getZ(i);
      const s = sdf.sample(x, z);
      const { depth, shelf, reef } = seabedDepth(x, z, s);
      bp.setY(i, SEA_LEVEL - depth);
      // Warm sunlit shoal sandbars beside cooler dark-olive rocky reefs in clear shallows.
      const reefTone = (1 - reef) * THREE.MathUtils.smoothstep(s, 0.1, 0.5) * (1 - shelf) * 0.65;
      c.copy(sand).lerp(reefRock, reefTone).lerp(deepSand, shelf);
      col.setXYZ(i, c.r, c.g, c.b);
      // Under the land and a short skirt beyond it, follow the nearest tile.
      const lift = 1 - THREE.MathUtils.smoothstep(s, 0.05, 0.6);
      let best = 0, bestD = Infinity;
      if (lift > 0) {
        for (const t of tiles) {
          const d = (t.x - x) ** 2 + (t.z - z) ** 2;
          if (d < bestD) (bestD = d), (best = t.id);
        }
      }
      tileAttr.setX(i, best);
      liftAttr.setX(i, lift);
    }
    bp.needsUpdate = true;
    col.needsUpdate = true;
    tileAttr.needsUpdate = true;
    liftAttr.needsUpdate = true;
    bedGeo.computeVertexNormals();
    bedGeo.computeBoundingSphere();
  }

  /**
   * Re-shape for a new island without rebuilding materials. (Rebuilding would leak:
   * three's viewport texture nodes allocate a screen-sized texture per material.)
   */
  /**
   * The sea reflects the sky environment at its own strength, independent of the (much
   * weaker) diffuse share the rest of the scene gets.
   */
  setReflections(env: THREE.Texture | null, intensity: number) {
    const mat = this.mesh.material as THREE.MeshStandardNodeMaterial;
    if (env && mat.envMap !== env) {
      mat.envMap = env;
      mat.needsUpdate = true;
    }
    // The real planar mirror carries sky and clouds on High/Ultra (where PMREM is skipped in
    // OceanLightingModel); keep full PMREM on Low/Medium where the mirror is off.
    mat.envMapIntensity = intensity * (this.mirrorOn ? 0 : 1);
    this.skyGain.value = intensity * 1.16;
  }

  /**
   * Mirror reflections at `scale` of the screen resolution, or off (sky only) at 0; and the
   * sea's tier, `low` (by default the current preset's, see Stage): two of the three wave
   * cascades, plainer foam and no gust patches. (With the mirror on, the full tier is kept.)
   */
  setMirror(scale: number, low = frameState.seaLow) {
    this.mirrorOn = scale > 0;
    if (this.mirrorOn) {
      this.mirror.reflector.resolutionScale = scale;
      this.mirrorRefresh = 3;
    } else {
      // Its render targets (screen-sized, half-float, with depth) go back until it is used again.
      for (const target of (this.mirror.reflector as unknown as { renderTargets: Map<unknown, THREE.RenderTarget> }).renderTargets.values()) target.dispose();
    }
    this.low = low && !this.mirrorOn;
    this.sim?.setCascades(this.low ? 2 : 3);
    this.applyShading();
  }

  private applyShading() {
    const mat = this.mesh.material as THREE.MeshStandardNodeMaterial;
    const tier = this.low ? this.tiers.low : this.tiers.full;
    const emissive = this.mirrorOn ? this.emissiveMirror : tier.emissivePlain;
    if (mat.emissiveNode === emissive && mat.normalNode === tier.normalNode) return;
    mat.normalNode = tier.normalNode;
    mat.colorNode = tier.colorNode;
    mat.roughnessNode = tier.roughnessNode;
    mat.emissiveNode = emissive;
    mat.setupLightingModel = () => new OceanLightingModel(this.sunDir, this.sunDirectLum, tier.foamAlbedo, tier.sunTerm, this.mirrorOn);
    mat.needsUpdate = true;
  }

  setIsland(sdf: SdfField, tiles: SeabedTile[]) {
    this.extent = this.extentU.value = sdf.extent;
    const data = this.sdfTex.image.data as Uint16Array;
    for (let i = 0; i < sdf.data.length; i++) data[i * 4] = THREE.DataUtils.toHalfFloat(sdf.data[i]);
    this.sdfTex.needsUpdate = true;
    this.shapeSeabed(this.seabed.geometry, sdf, tiles);
  }

  /**
   * Write one of the texture's sea layers (1 = fog, 2 = flood, 3 = river outfalls) from a field
   * over the same grid as the SDF (or clear it, with null).
   */
  setLayer(channel: 1 | 2 | 3, field: Float32Array | null) {
    const data = this.sdfTex.image.data as Uint16Array;
    const n = data.length / 4;
    const zero = THREE.DataUtils.toHalfFloat(0);
    for (let i = 0; i < n; i++) data[i * 4 + channel] = field ? THREE.DataUtils.toHalfFloat(field[i]) : zero;
    this.sdfTex.needsUpdate = true;
  }

  /** The grid the sea layers are drawn on: texels per side and the half-width they cover. */
  get layerGrid() {
    return { size: this.sdfTex.image.width as number, extent: this.extent };
  }

  dispose() {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
    this.seabed.geometry.dispose();
    (this.seabed.material as THREE.Material).dispose();
    this.sdfTex.dispose();
    this.normalTex.dispose();
    this.mirror.dispose();
    this.sim?.dispose();
  }
}


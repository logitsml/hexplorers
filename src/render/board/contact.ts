// Contact map: a world-space texture over the island recording where things meet the
// ground. R = soft occlusion under trees, rocks and buildings; G = worn, trampled ground
// around buildings and at road ends; B = tree canopy overhead (for sunflecks); A = how far up
// the shore the last flood reached (see setFlood). The terrain darkens and wears where objects
// stand, so they sit in the land instead of floating on it.
// Decor is splatted once per board (the static layer); buildings and roads change during
// play and are re-splatted when they do.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { float, renderGroup, texture, uniform, vec2 } from 'three/tsl';
import { frameState } from '../util/frame';

type TexNode = ReturnType<typeof texture>;

/**
 * The texture node and world extent every material samples the contact map through. Shared across
 * boards so cached materials automatically pick up larger archipelagos and Ultra 1024² maps
 * without recompiling shaders.
 */
let sharedNode: TexNode | null = null;
const sharedExtent = uniform(7).setGroup(renderGroup);
const sharedCentre = uniform(new THREE.Vector2(0, 0)).setGroup(renderGroup);

/** How many textures the maps take turns with (see make). */
const RING = 3;

/**
 * Ring pools keyed by texture resolution (512 normally, 1024 on Ultra). Kept for the session so
 * textures bound by cached materials are never disposed while referenced.
 */
const rings = new Map<number, THREE.DataTexture[]>();
let turn = 0;

export class ContactMap {
  /** Half-width of the covered square (world units), centred on `(cx, cz)`. */
  readonly extent: number;
  readonly cx: number;
  readonly cz: number;
  private readonly size: number;
  // RGBA, 8 bits each (A the flood's mark): plenty for soft shade and wear, half the upload of floats.
  private data: Uint8Array;
  private base: Float32Array[];
  private live: Float32Array[];
  private node: TexNode;
  private current: THREE.Texture;
  private dirty: number[] | null = null;
  private liveBox: number[] | null = null;

  constructor(extent = 7, cx = 0, cz = 0) {
    this.extent = Math.max(7, extent);
    this.cx = cx;
    this.cz = cz;
    // Ultra gets 4× sharper contact AO at zero per-frame GPU cost.
    this.size = frameState.ultra ? 1024 : 512;
    this.data = new Uint8Array(this.size * this.size * 4);
    this.base = [0, 0, 0].map(() => new Float32Array(this.size * this.size));
    this.live = [0, 0, 0].map(() => new Float32Array(this.size * this.size));
    sharedExtent.value = this.extent;
    sharedCentre.value.set(cx, cz);
    this.current = this.make();
    if (sharedNode) sharedNode.value = this.current;
    else sharedNode = texture(this.current);
    this.node = sharedNode;
  }

  private static union(box: number[] | null, x0: number, z0: number, x1: number, z1: number) {
    return box ? [Math.min(box[0], x0), Math.min(box[1], z0), Math.max(box[2], x1), Math.max(box[3], z1)] : [x0, z0, x1, z1];
  }

  /** The next texture of the ring, filled with the map as it is now. */
  private make() {
    turn = (turn + 1) % RING;
    let pool = rings.get(this.size);
    if (!pool) rings.set(this.size, (pool = []));
    let t = pool[turn];
    if (!t) {
      t = pool[turn] = new THREE.DataTexture(new Uint8Array(this.size * this.size * 4), this.size, this.size, THREE.RGBAFormat, THREE.UnsignedByteType);
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    }
    (t.image.data as Uint8Array).set(this.data);
    t.needsUpdate = true;
    return t;
  }

  /** Occlusion, wear and canopy at a world xz position (0..1 each). */
  sample(xz: Node<'vec2'>): Node<'vec3'> {
    const s = this.node.sample(xz.sub(sharedCentre).div(sharedExtent.mul(2)).add(vec2(0.5, 0.5))) as unknown as Node<'vec4'>;
    return s.xyz;
  }

  /**
   * How far up the shore a flood reached at a world xz position (0 dry, 1 at the water's edge),
   * from the last `setFlood`: the coast's wetness after it drains is graded by it.
   */
  flood(xz: Node<'vec2'>): Node<'float'> {
    return (this.node.sample(xz.sub(sharedCentre).div(sharedExtent.mul(2)).add(vec2(0.5, 0.5))) as unknown as Node<'vec4'>).w;
  }

  setFlood(at: ((x: number, z: number) => number) | null) {
    const S = this.size;
    const k = (this.extent * 2) / S;
    for (let j = 0; j < S; j++) {
      const z = (j + 0.5) * k - this.extent + this.cz;
      for (let i = 0; i < S; i++) {
        const v = at ? at((i + 0.5) * k - this.extent + this.cx, z) : 0;
        this.data[(j * S + i) * 4 + 3] = v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255);
      }
    }
    this.current = this.make();
    this.node.value = this.current;
  }

  /** Clear one layer inside a world-space box (x0, z0)..(x1, z1), so what stood there can be splatted afresh. */
  clearBox(layer: 'base' | 'live', x0: number, z0: number, x1: number, z1: number) {
    const S = this.size;
    const k = S / (this.extent * 2);
    const i0 = Math.max(0, Math.floor((x0 - this.cx + this.extent) * k)), i1 = Math.min(S - 1, Math.ceil((x1 - this.cx + this.extent) * k));
    const j0 = Math.max(0, Math.floor((z0 - this.cz + this.extent) * k)), j1 = Math.min(S - 1, Math.ceil((z1 - this.cz + this.extent) * k));
    if (i0 > i1 || j0 > j1) return;
    for (const a of this[layer]) for (let j = j0; j <= j1; j++) a.fill(0, j * S + i0, j * S + i1 + 1);
    this.dirty = ContactMap.union(this.dirty, i0, j0, i1, j1);
  }

  clear(layer: 'base' | 'live') {
    const S = this.size;
    for (const a of this[layer]) a.fill(0);
    if (layer === 'base') this.dirty = [0, 0, S - 1, S - 1];
    else if (this.liveBox) {
      const [x0, z0, x1, z1] = this.liveBox;
      this.dirty = ContactMap.union(this.dirty, x0, z0, x1, z1);
      this.liveBox = null;
    }
  }

  /** A round blot, full strength inside and soft at the rim, combined by maximum. */
  splat(layer: 'base' | 'live', x: number, z: number, radius: number, ao: number, wear: number, canopy = 0) {
    const S = this.size;
    const [A, W, K] = this[layer];
    const k = S / (this.extent * 2);
    const cx = (x - this.cx + this.extent) * k, cz = (z - this.cz + this.extent) * k, r = radius * k;
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(S - 1, Math.ceil(cx + r));
    const z0 = Math.max(0, Math.floor(cz - r)), z1 = Math.min(S - 1, Math.ceil(cz + r));
    if (x0 > x1 || z0 > z1) return;
    this.dirty = ContactMap.union(this.dirty, x0, z0, x1, z1);
    if (layer === 'live') this.liveBox = ContactMap.union(this.liveBox, x0, z0, x1, z1);
    for (let j = z0; j <= z1; j++) {
      for (let i = x0; i <= x1; i++) {
        const d = Math.hypot(i + 0.5 - cx, j + 0.5 - cz) / r;
        if (d >= 1) continue;
        // Two-scale contact profile: crisp dark seam directly under the footing (d < 0.52)
        // blending into a soft ambient penumbra out to the rim (wear & canopy use the soft disk).
        const e = Math.min(1, Math.max(0, (d - 0.4) / 0.6));
        const soft = 1 - e * e * (3 - 2 * e);
        const cCore = Math.min(1, Math.max(0, (d - 0.18) / 0.42));
        const sharp = 1 - cCore * cCore * (3 - 2 * cCore);
        const aoF = sharp * 0.62 + soft * 0.38;
        const o = j * S + i;
        if (ao * aoF > A[o]) A[o] = ao * aoF;
        if (wear * soft > W[o]) W[o] = wear * soft;
        if (canopy * soft > K[o]) K[o] = canopy * soft;
      }
    }
  }

  commit() {
    if (!this.dirty) return;
    const S = this.size;
    const [x0, z0, x1, z1] = this.dirty;
    this.dirty = null;
    for (let j = z0; j <= z1; j++) {
      for (let i = x0; i <= x1; i++) {
        const o = j * S + i;
        for (let c = 0; c < 3; c++) {
          const v = Math.max(this.base[c][o], this.live[c][o]);
          this.data[o * 4 + c] = v >= 1 ? 255 : Math.round(v * 255);
        }
      }
    }
    this.current = this.make();
    this.node.value = this.current;
  }

  /** (The ring's textures are kept for the next map.) */
  dispose() {}

  /**
   * Untrack destroyed bind groups left behind on inactive ring textures.
   *
   * three r186 adds each sampling BindGroup to the new texture's `bindGroups` set when a shared
   * TextureNode rotates to the next ring slot, without removing it from the previous slot's set;
   * disposing a board then removes each BindGroup only from whichever slot was active at that
   * moment, retaining the rest forever on the other slots of the ring.
   */
  static pruneBindGroups(renderer: THREE.WebGPURenderer) {
    type MapLike<T> = { has(k: unknown): boolean; get(k: unknown): T };
    const r = renderer as unknown as {
      _textures?: MapLike<{ bindGroups?: Set<unknown> }>;
      _bindings?: MapLike<unknown>;
    };
    if (typeof r._textures?.has !== 'function' || typeof r._bindings?.has !== 'function') return;
    for (const pool of rings.values()) {
      for (const tex of pool) {
        if (!tex || !r._textures.has(tex)) continue;
        const bgs = r._textures.get(tex).bindGroups;
        if (!bgs) continue;
        for (const bg of bgs) if (!r._bindings.has(bg)) bgs.delete(bg);
      }
    }
  }
}

const TRAIL = 256;

/**
 * Trails: where sheep and travellers have walked, lain or grazed. Unlike the contact map this
 * one has a memory that fades, as the sea's foam does: each step presses the grass down a
 * little, and it springs back over the following minute.
 */
export class TrailMap {
  extent = 7;
  cx = 0;
  cz = 0;
  private extentU = uniform(7).setGroup(renderGroup);
  private centreU = uniform(new THREE.Vector2(0, 0)).setGroup(renderGroup);
  private wear = new Float32Array(TRAIL * TRAIL);
  private bytes = new Uint8Array(TRAIL * TRAIL);
  private node: TexNode;
  private tex: THREE.DataTexture;
  private since = 0;
  private active = false;

  constructor() {
    // One texture, its contents rewritten a few times a second (not a new texture each time).
    const t = (this.tex = new THREE.DataTexture(this.bytes, TRAIL, TRAIL, THREE.RedFormat, THREE.UnsignedByteType));
    t.magFilter = THREE.LinearFilter;
    t.minFilter = THREE.LinearFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.needsUpdate = true;
    this.node = texture(t);
  }

  /** Frame the trail map around the current island or archipelago without reallocating its texture. */
  setBounds(extent: number, cx = 0, cz = 0) {
    this.extent = Math.max(7, extent);
    this.cx = cx;
    this.cz = cz;
    this.extentU.value = this.extent;
    this.centreU.value.set(cx, cz);
  }

  /** How trodden the ground is at a world xz position (0..1). */
  sample(xz: Node<'vec2'>): Node<'float'> {
    return (this.node.sample(xz.sub(this.centreU).div(this.extentU.mul(2)).add(vec2(0.5, 0.5))) as unknown as Node<'vec4'>).x;
  }

  /** The same, for the vertex stage (no derivatives there to pick a mip level from). */
  sampleLevel(xz: Node<'vec2'>): Node<'float'> {
    return (this.node.sample(xz.sub(this.centreU).div(this.extentU.mul(2)).add(vec2(0.5, 0.5))).level(float(0)) as unknown as Node<'vec4'>).x;
  }

  /** Forget every trail (a new board). */
  clear() {
    this.wear.fill(0);
    this.bytes.fill(0);
    this.tex.needsUpdate = true;
    this.active = false;
  }

  /** Press the ground at (x, z): soft-edged, adding up to fully trodden. */
  stamp(x: number, z: number, radius: number, amount: number) {
    const k = TRAIL / (this.extent * 2);
    const cx = (x - this.cx + this.extent) * k, cz = (z - this.cz + this.extent) * k, r = Math.max(radius * k, 0.75);
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(TRAIL - 1, Math.ceil(cx + r));
    const z0 = Math.max(0, Math.floor(cz - r)), z1 = Math.min(TRAIL - 1, Math.ceil(cz + r));
    for (let j = z0; j <= z1; j++) {
      for (let i = x0; i <= x1; i++) {
        const d = Math.hypot(i + 0.5 - cx, j + 0.5 - cz) / r;
        if (d >= 1) continue;
        const o = j * TRAIL + i;
        this.wear[o] = Math.min(1, this.wear[o] + amount * (1 - d * d));
      }
    }
    this.active = true;
  }

  /** Fade the trails and upload them a few times a second. */
  update(dt: number) {
    this.since += dt;
    if (!this.active || this.since < 0.25) return;
    // Half-life of about 40 seconds.
    const keep = Math.exp(-this.since / 58);
    this.since = 0;
    let any = false;
    for (let o = 0; o < this.wear.length; o++) {
      if (this.wear[o] === 0) continue;
      const v = this.wear[o] * keep;
      this.wear[o] = v < 0.002 ? 0 : v;
      this.bytes[o] = Math.round(this.wear[o] * 255);
      any = true;
    }
    this.active = any;
    this.tex.needsUpdate = true;
  }

  dispose() {
    this.tex.dispose();
  }
}

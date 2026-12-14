// Seagrass and kelp swaying on the shallow shelf around the island. Visible through the
// clear shallows; meadows undulate together as travelling underwater surges pass over them.

import * as THREE from 'three/webgpu';
import { Fn, attribute, clamp, cos, dot, mix, positionGeometry, positionLocal, positionWorld, sin, time, uniform, vec3 } from 'three/tsl';
import { DETAIL_LAYER, SEA_LEVEL, type SdfField } from '../board/layout';
import { instancedMesh } from '../board/instancing';
import { windDir, windStrength } from './wind';
import { cloudShadeHere } from './clouds';
import { frameState } from '../util/frame';

const MAX = 720;

function bladeGeometry(): THREE.BufferGeometry {
  // A clump of tapered, gently curved ribbons around the origin.
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const SEG = 6;
  const blades = 5;
  for (let b = 0; b < blades; b++) {
    const a = (b / blades) * Math.PI * 2 + b * 0.7;
    const ox = Math.cos(a) * 0.035, oz = Math.sin(a) * 0.035;
    const h = 0.22 + (((b * 37) % 11) / 11) * 0.16;
    const lean = 0.05 + (((b * 13) % 7) / 7) * 0.05;
    const w0 = 0.022;
    const base = pos.length / 3;
    for (let i = 0; i <= SEG; i++) {
      const t = i / SEG;
      const w = w0 * (1 - t * 0.85);
      const y = t * h;
      const bend = lean * t * t;
      const cx = ox + Math.cos(a) * bend, cz = oz + Math.sin(a) * bend;
      const px = -Math.sin(a) * w, pz = Math.cos(a) * w;
      pos.push(cx - px, y, cz - pz, cx + px, y, cz + pz);
      const g = 0.28 + t * 0.20;
      col.push(0.12 + t * 0.09, g, 0.11 + t * 0.04, 0.12 + t * 0.09, g, 0.11 + t * 0.04);
      if (i < SEG) {
        const k = base + i * 2;
        idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

export class Seagrass {
  mesh: THREE.InstancedMesh;
  /** 0..1 daylight level for underwater backlit emerald dapple (set from World). */
  daylight = uniform(1);
  private phase: THREE.InstancedBufferAttribute;

  constructor(sdf: SdfField) {
    const geo = bladeGeometry();
    this.phase = new THREE.InstancedBufferAttribute(new Float32Array(MAX), 1);
    geo.setAttribute('aPhase', this.phase);
    const mat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.82, side: THREE.DoubleSide });
    const ph = attribute<'float'>('aPhase', 'float');
    mat.positionNode = Fn(() => {
      const p = positionLocal.toVar();
      const h = clamp(positionGeometry.y.div(0.35), 0, 1);
      const h2 = h.mul(h);
      // Coherent world-space underwater surge wave travelling along windDir, plus a gentle local flutter.
      const wavePhase = dot(positionWorld.xz, windDir).mul(2.4).sub(time.mul(1.35));
      const amp = mix(0.055, 0.095, clamp(windStrength.sub(0.8).mul(0.5), 0, 1));
      const surge = sin(wavePhase).mul(amp).add(sin(wavePhase.mul(1.9).add(ph)).mul(0.018));
      const crossSurge = cos(wavePhase.mul(0.75).add(ph.mul(1.3))).mul(0.028);
      p.x.addAssign(surge.mul(windDir.x).sub(crossSurge.mul(windDir.y)).mul(h2));
      p.z.addAssign(surge.mul(windDir.y).add(crossSurge.mul(windDir.x)).mul(h2));
      return p;
    })();
    // Backlit olive-emerald translucency & caustic light dapple through shallow sunlit water.
    mat.emissiveNode = Fn(() => {
      const h = clamp(positionGeometry.y.div(0.35), 0, 1);
      const dapple = sin(positionWorld.x.mul(5.2).add(time.mul(1.1))).mul(sin(positionWorld.z.mul(4.7).sub(time.mul(0.85)))).mul(0.32).add(0.68);
      return vec3(0.014, 0.048, 0.025).mul(h.mul(0.75).add(0.25)).mul(dapple).mul(this.daylight).mul(cloudShadeHere);
    })();
    this.mesh = instancedMesh(geo, mat, MAX);
    this.mesh.frustumCulled = false;
    this.mesh.receiveShadow = true;
    // All under water: kept out of the sea's mirror.
    this.mesh.layers.set(DETAIL_LAYER);
    this.place(sdf);
  }

  place(sdf: SdfField) {
    // Deterministic spatial-hash grid: each coastal cell owns its own clump seed so revealing a
    // fog hex never shifts RNG counts or teleports existing seagrass meadows around the island.
    const hash = (ix: number, iz: number, salt: number) => {
      let h = Math.imul(ix ^ 0x9e3779b1, 0x85ebca6b) ^ Math.imul(iz ^ 0xc2b2ae35, 0x27d4eb2f) ^ Math.imul(salt, 0x165667b1);
      h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
      return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
    };
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const v = new THREE.Vector3();
    const sc = new THREE.Vector3();
    let n = 0;
    const cap = Math.min(MAX, frameState.ultra ? MAX : frameState.seaLow ? 360 : 540);
    const R = sdf.extent * 0.95;
    const step = frameState.ultra ? 0.24 : frameState.seaLow ? 0.34 : 0.28;
    const cells = Math.ceil(R / step);
    for (let iz = -cells; iz <= cells && n < cap; iz++) {
      for (let ix = -cells; ix <= cells && n < cap; ix++) {
        const x = (ix + hash(ix, iz, 1)) * step;
        const z = (iz + hash(ix, iz, 2)) * step;
        if (Math.abs(x) > R || Math.abs(z) > R) continue;
        const s = sdf.sample(x, z);
        // Place in the clear coastal shallows (s = 0.22..0.92, weighted toward 0.25..0.68) where refraction reveals the meadows.
        if (s < 0.22 || s > 0.92) continue;
        if (s > 0.68 && hash(ix, iz, 3) > 0.35) continue;
        // Patchy meadows rather than an even carpet.
        const patch = Math.sin(x * 1.7 + Math.sin(z * 1.3) * 2) * Math.cos(z * 1.9 - x * 0.6);
        if (patch < 0.12) continue;
        const shelf = THREE.MathUtils.smoothstep(s, 0.05, 1.8);
        const depth = 0.42 + shelf * 3.2;
        const y = SEA_LEVEL - depth;
        const k = 0.8 + hash(ix, iz, 4) * 0.9;
        // Tallest blade is ~0.38 (+ sway); keep every tip well under the surface so meadows nestle beneath the reef.
        const sy = Math.min(k * (0.62 + hash(ix, iz, 5) * 0.48), (depth - 0.2) / 0.48);
        if (sy < 0.3) continue;
        q.setFromAxisAngle(up, hash(ix, iz, 6) * Math.PI * 2);
        m.compose(v.set(x, y - 0.01, z), q, sc.set(k, sy, k));
        this.mesh.setMatrixAt(n, m);
        this.phase.setX(n, hash(ix, iz, 7) * Math.PI * 2);
        n++;
      }
    }
    this.mesh.count = n;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.phase.needsUpdate = true;
  }

  dispose() {
    this.mesh.geometry.dispose();
    (this.mesh.material as THREE.Material).dispose();
  }
}

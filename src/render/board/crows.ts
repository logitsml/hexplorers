// Crows circling over the robber's hex: a few black birds wheeling on the air above where he
// stands, flapping now and then and gliding between. They fly in when he lands and off when
// he leaves (or the island goes under). Bodies and wings are two instanced draws in all.

import * as THREE from 'three/webgpu';
import { MeshBuilder, compose, smoothSphere } from './geom';
import { DETAIL_LAYER } from './layout';
import { easeAngle, follow } from '../util/angle';
import { instancedMesh } from './instancing';
import { WIND, windStrength } from '../env/wind';

const COUNT = 5;
const C = (h: string) => new THREE.Color(h);

/** A crow's body, head, beak and fanned wedge tail, facing +x, about 0.07 long. */
function makeBody(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  const black = C('#1e1f26'), sheen = C('#2c303e'), beak = C('#342f2a');
  const add = (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color) => {
    b.addGeometry(g, m, c);
    g.dispose();
  };
  add(smoothSphere(0.012, 1), compose(0, 0, 0, 0, 0, 0, 2.0, 0.85, 0.85), black);
  add(smoothSphere(0.0085, 1), compose(0.024, 0.004, 0), sheen);
  add(new THREE.ConeGeometry(0.0034, 0.013, 5), compose(0.0355, 0.003, 0, 0, 0, -Math.PI / 2), beak);
  // Fanned wedge of tail feathers (narrow root widening to a rounded dark fan).
  const t0 = b.vertex(-0.016, 0, 0.005, black), t1 = b.vertex(-0.041, -0.001, 0.013, sheen);
  const t2 = b.vertex(-0.044, -0.001, 0, sheen), t3 = b.vertex(-0.041, -0.001, -0.013, sheen);
  const t4 = b.vertex(-0.016, 0, -0.005, black);
  b.tri(t0, t1, t2);
  b.tri(t0, t2, t4);
  b.tri(t4, t2, t3);
  b.tri(t0, t2, t1);
  b.tri(t0, t4, t2);
  b.tri(t4, t3, t2);
  return b.build(false);
}

/** One cambered crow wing with three slotted outer primary finger feathers along +z. */
function makeWing(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  const dark = C('#181920'), sheen = C('#272b3a');
  // Cambered inner arm + hand panel.
  const rows: [number, number, number, number][] = [
    [0.013, -0.013, 0.0, 0.0],
    [0.012, -0.014, 0.024, 0.0022],
    [0.005, -0.013, 0.044, 0.0015],
  ];
  const vs = rows.map(([le, te, z, y]) => [b.vertex(le, y, z, sheen), b.vertex(te, y - 0.001, z, dark)]);
  for (let i = 0; i < vs.length - 1; i++) {
    b.quad(vs[i][0], vs[i + 1][0], vs[i + 1][1], vs[i][1]);
    b.quad(vs[i][0], vs[i][1], vs[i + 1][1], vs[i + 1][0]);
  }
  // Three splayed primary finger feathers at the wingtip for an unmistakable corvid silhouette.
  for (const [le, te, zTip, yTip] of [
    [0.005, 0.0, 0.062, 0.004],
    [-0.001, -0.006, 0.064, 0.0032],
    [-0.007, -0.012, 0.058, 0.0022],
  ] as const) {
    const a = b.vertex(le, 0.0014, 0.042, sheen);
    const c = b.vertex(te, 0.0008, 0.042, dark);
    const tip = b.vertex((le + te) * 0.5 - 0.003, yTip, zTip, dark);
    b.tri(a, tip, c);
    b.tri(a, c, tip);
  }
  return b.build(false);
}

let shared: { body: THREE.BufferGeometry; wing: THREE.BufferGeometry; material: THREE.MeshStandardNodeMaterial } | null = null;

/** The crows' geometry and material, made once and kept for every game. */
function parts() {
  return (shared ??= {
    body: makeBody(),
    wing: makeWing(),
    material: new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.1 }),
  });
}

interface Crow {
  angle: number;
  speed: number;
  radius: number;
  height: number;
  phase: number;
  /** Seconds of flapping left, then of gliding. */
  flap: number;
  glide: number;
  /** Continuous integrated wingbeat phase (no snap on glide->flap transitions). */
  beat: number;
  amp: number;
  wing: number;
  px: number;
  py: number;
  pz: number;
  yaw: number;
  pitch: number;
  bank: number;
  inited: boolean;
}

const _m = new THREE.Matrix4();
const _w = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3();

export class Crows {
  group = new THREE.Group();
  private bodies: THREE.InstancedMesh;
  private wings: THREE.InstancedMesh;
  private crows: Crow[] = [];
  /** Where they circle (eased toward the target), and whether they should be there at all. */
  private centre = new THREE.Vector3();
  private target = new THREE.Vector3();
  private wanted = false;
  /** 0 away .. 1 circling. */
  private presence = 0;
  /** The way they come in from (and go off to). */
  private from = new THREE.Vector3(1, 0, 0);
  /** Brief excited burst when the robber blocks a roll. */
  private alarm = 0;

  constructor() {
    const p = parts();
    this.bodies = instancedMesh(p.body, p.material, COUNT);
    this.wings = instancedMesh(p.wing, p.material, COUNT * 2);
    for (const m of [this.bodies, this.wings]) {
      m.castShadow = true;
      m.frustumCulled = false;
      m.layers.set(DETAIL_LAYER);
      m.count = 0;
      this.group.add(m);
    }
    for (let i = 0; i < COUNT; i++) {
      this.crows.push({
        angle: (i / COUNT) * Math.PI * 2 + Math.random() * 0.6,
        speed: (0.7 + Math.random() * 0.35) * (i % 4 === 3 ? -1 : 1),
        radius: 0.28 + Math.random() * 0.3,
        height: 0.55 + Math.random() * 0.3,
        phase: Math.random() * 6,
        flap: Math.random() * 1.5,
        glide: 0,
        beat: Math.random() * 6,
        amp: 0.5,
        wing: 0,
        px: 0,
        py: 0,
        pz: 0,
        yaw: 0,
        pitch: 0,
        bank: 0,
        inited: false,
      });
    }
  }

  /**
   * A hidden crow for the game-start precompile (see BoardView.standIns): a body and its wings,
   * each at the flock's own capacity and layer, which are part of the shader (a one-slot stand-in
   * compiled a pipeline the flock never used).
   */
  standIn(): THREE.Group {
    const p = parts();
    const g = new THREE.Group();
    for (const [geo, slots] of [[p.body, COUNT], [p.wing, COUNT * 2]] as const) {
      const m = instancedMesh(geo, p.material, slots);
      m.count = 1;
      m.castShadow = true;
      m.frustumCulled = false;
      m.layers.set(DETAIL_LAYER);
      g.add(m);
    }
    return g;
  }

  /** Circle over (x, y, z) (the robber's spot), or fly off with null. */
  set(at: THREE.Vector3 | null) {
    if (!at) {
      this.wanted = false;
      return;
    }
    if (this.presence <= 0.001) {
      // Arriving: straight to the new spot, from a random quarter of the sky.
      this.centre.copy(at);
      const a = Math.random() * Math.PI * 2;
      this.from.set(Math.cos(a), 0, Math.sin(a));
      for (const c of this.crows) c.inited = false;
    }
    this.target.copy(at);
    this.wanted = true;
  }

  /** Startle the murder (when the robber blocks a roll): quick flapping climb before resettling. */
  startle() {
    this.alarm = 1;
    for (const c of this.crows) c.flap = Math.max(c.flap, 1.2 + Math.random() * 0.9);
  }

  update(dt: number, t: number) {
    this.presence = this.wanted ? Math.min(1, this.presence + dt / 2.2) : Math.max(0, this.presence - dt / 1.8);
    this.alarm = Math.max(0, this.alarm - dt * 0.55);
    const shown = this.presence > 0.001;
    this.bodies.count = shown ? COUNT : 0;
    this.wings.count = shown ? COUNT * 2 : 0;
    if (!shown) return;
    this.centre.lerp(this.target, follow(dt, 0.9));
    // Eased in and out: far off and high up, then round the hex.
    const k = this.presence * this.presence * (3 - 2 * this.presence);
    const windOffX = WIND.x * Math.sin(t * 0.35) * 0.06 * windStrength.value;
    const windOffZ = WIND.y * Math.sin(t * 0.35) * 0.06 * windStrength.value;
    this.crows.forEach((c, i) => {
      const surge = 1 + this.alarm * 0.7;
      c.angle += ((c.speed * surge * dt) / Math.max(0.2, c.radius)) * 0.35;
      if (c.flap > 0) {
        c.flap -= dt;
        if (c.flap <= 0) c.glide = 1.6 + Math.random() * 2.4;
      } else if ((c.glide -= dt) <= 0) c.flap = 0.65 + Math.random() * 1.1;
      const activelyFlapping = c.flap > 0 || this.presence < 0.85 || !this.wanted;
      c.amp += ((activelyFlapping ? 1 : 0) - c.amp) * follow(dt, activelyFlapping ? 8 : 3.5);
      // Integrated beat phase: smooth deceleration into glides with zero phase jump.
      c.beat += dt * (12.5 + this.alarm * 4) * (0.2 + 0.8 * c.amp);
      const stroke = Math.sin(c.beat) - Math.sin(c.beat * 2) * 0.18;
      c.wing = stroke * 0.78 * c.amp + (0.14 + Math.sin(t * 1.6 + c.phase) * 0.04) * (1 - c.amp);
      const r = c.radius * (1 + Math.sin(t * 0.37 + c.phase) * 0.15 + this.alarm * 0.25);
      const dir = Math.sign(c.speed);
      const cx = this.centre.x + windOffX + Math.cos(c.angle) * r, cz = this.centre.z + windOffZ + Math.sin(c.angle) * r;
      const bodyBob = -stroke * 0.008 * c.amp;
      const cy = this.centre.y + c.height + this.alarm * 0.16 + Math.sin(t * 0.9 + c.phase) * 0.06 + bodyBob;
      const far = (1 - k) * (5 + i * 0.4);
      const nx = cx + this.from.x * far;
      const ny = cy + (1 - k) * 2.5;
      const nz = cz + this.from.z * far;
      if (!c.inited) {
        c.px = nx;
        c.py = ny;
        c.pz = nz;
        c.yaw = Math.atan2(-this.from.z, -this.from.x);
        c.pitch = -0.2;
        c.bank = 0;
        c.inited = true;
      }
      const vx = dt > 1e-4 ? (nx - c.px) / dt : 0;
      const vy = dt > 1e-4 ? (ny - c.py) / dt : 0;
      const vz = dt > 1e-4 ? (nz - c.pz) / dt : 0;
      c.px = nx;
      c.py = ny;
      c.pz = nz;
      const horiz = Math.hypot(vx, vz);
      if (horiz > 0.01) {
        const wantYaw = Math.atan2(vz, vx);
        c.yaw = easeAngle(c.yaw, wantYaw, follow(dt, 9));
        const wantPitch = THREE.MathUtils.clamp(Math.atan2(vy, horiz), -0.45, 0.45);
        c.pitch += (wantPitch - c.pitch) * follow(dt, 6);
      }
      const wantBank = -0.4 * dir * k;
      c.bank += (wantBank - c.bank) * follow(dt, 5);
      _p.set(nx, ny, nz);
      _e.set(c.bank, -c.yaw, c.pitch, 'YXZ');
      _q.setFromEuler(_e);
      const size = 0.62 * Math.min(1, this.presence * 4);
      this.bodies.setMatrixAt(i, _m.compose(_p, _q, _s.setScalar(size)));
      for (const side of [1, -1]) {
        _w.makeRotationX(side > 0 ? -c.wing : Math.PI + c.wing);
        _w.setPosition(0.004, 0.004, 0);
        this.wings.setMatrixAt(i * 2 + (side > 0 ? 0 : 1), _w.premultiply(_m));
      }
    });
    this.bodies.instanceMatrix.needsUpdate = true;
    this.wings.instanceMatrix.needsUpdate = true;
  }

  dispose() {
    this.bodies.dispose();
    this.wings.dispose();
    this.group.removeFromParent();
  }
}

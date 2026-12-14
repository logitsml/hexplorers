// CoC-gated tilt-shift depth of field for High and Ultra.
//
// three's stock DepthOfFieldNode runs nine passes and 160 full-res RGBA16F fetches per half-res
// pixel even across the ~65% of the screen where the board is crisp in focus. This replaces it
// with three lean passes (no full-res pre-copy):
//   1. Low-res pack (half-res capped at 800×500): reads TRAA beauty directly (clamping <= 6) and
//      packs signed CoC into alpha.
//   2. Low-res gather: checks local near-field bleed, early-outs completely across in-focus pixels,
//      and otherwise gathers a precomputed 16-tap Vogel disk rotated per pixel by IGN (zero trig
//      inside the loop).
//   3. Full-res composite: keeps in-focus pixels 1:1 sharp from beauty while blending blurred areas
//      smoothly by full-resolution depth CoC.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  clamp,
  context,
  cos,
  float,
  int,
  interleavedGradientNoise,
  ivec2,
  max,
  min,
  mix,
  passTexture,
  screenCoordinate,
  sin,
  smoothstep,
  step,
  texture,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

const _size = new THREE.Vector2();
const GOLDEN_ANGLE = 2.399963229728653;
const TAPS = 16;
const VOGEL_DISK = Array.from({ length: TAPS }, (_, i) => {
  const r = Math.sqrt((i + 0.5) / TAPS);
  const a = (i + 0.5) * GOLDEN_ANGLE;
  return new THREE.Vector2(Math.cos(a) * r, Math.sin(a) * r);
});
/** Precomputed unit Vogel disk shared across all pipeline rebuilds (zero trig per tap). */
const vogelPoints = uniformArray(VOGEL_DISK, 'vec2');
let _state: unknown;

type RendererUtils = { resetRendererState(r: THREE.Renderer, s?: unknown): unknown; restoreRendererState(r: THREE.Renderer, s: unknown): void };
type Builder = { getSharedContext(): object };

export class TiltShiftDofNode extends THREE.TempNode {
  static get type() {
    return 'TiltShiftDofNode';
  }

  private packRT = new THREE.RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType });
  private gatherRT = new THREE.RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType });
  private compositeRT = new THREE.RenderTarget(1, 1, { depthBuffer: false, type: THREE.HalfFloatType });

  private packMat = new THREE.NodeMaterial();
  private gatherMat = new THREE.NodeMaterial();
  private compositeMat = new THREE.NodeMaterial();
  private quad = new THREE.QuadMesh(this.packMat);

  private packTex = texture(this.packRT.texture);
  private gatherTex = texture(this.gatherRT.texture);
  private result = passTexture(this as unknown as THREE.PassNode, this.compositeRT.texture);
  /** Bokeh disk step in UV units, scaled from full-res pixels so blur width matches across presets. */
  private invFull = uniform(new THREE.Vector2(1 / 1600, 1 / 1000));

  constructor(
    private beauty: THREE.TextureNode,
    private viewZ: Node<'float'>,
    private focus: Node<'float'>,
    private focalRange: Node<'float'>,
    private bokeh: Node<'float'>,
  ) {
    super('vec4');
    this.packRT.texture.name = 'TiltShiftDof.pack';
    this.gatherRT.texture.name = 'TiltShiftDof.gather';
    this.compositeRT.texture.name = 'TiltShiftDof.composite';
    this.updateBeforeType = THREE.NodeUpdateType.FRAME;
  }

  getTextureNode() {
    return this.result;
  }

  updateBefore(frame: THREE.NodeFrame): undefined {
    const renderer = frame.renderer!;
    const r = renderer as unknown as THREE.WebGPURenderer;
    const { width, height } = r.getDrawingBufferSize(_size);
    // Out-of-focus bokeh is inherently low-frequency: cap the internal gather buffer at 800×500
    // (0.5× on High, ~0.33× on supersampled Ultra) so Ultra doesn't waste fill-rate blurring blur.
    const scale = Math.min(0.5, 800 / Math.max(1, width), 500 / Math.max(1, height));
    const hw = Math.max(2, Math.round(width * scale));
    const hh = Math.max(2, Math.round(height * scale));
    if (this.packRT.width !== hw || this.packRT.height !== hh) {
      this.packRT.setSize(hw, hh);
      this.gatherRT.setSize(hw, hh);
    }
    if (this.compositeRT.width !== width || this.compositeRT.height !== height) {
      this.compositeRT.setSize(width, height);
    }
    this.invFull.value.set(1 / Math.max(1, width), 1 / Math.max(1, height));
    const utils = (THREE as unknown as { RendererUtils: RendererUtils }).RendererUtils;
    _state = utils.resetRendererState(renderer, _state);

    this.quad.material = this.packMat;
    r.setRenderTarget(this.packRT);
    this.quad.render(r);

    this.quad.material = this.gatherMat;
    r.setRenderTarget(this.gatherRT);
    this.quad.render(r);

    this.quad.material = this.compositeMat;
    r.setRenderTarget(this.compositeRT);
    this.quad.render(r);

    utils.restoreRendererState(renderer, _state);
    return undefined;
  }

  setup(builder: unknown) {
    const sharedContext = context((builder as Builder).getSharedContext());

    // 1. Low-res pack: firefly-clamped beauty + signed CoC (-1 near .. 0 sharp .. +1 far).
    const pack = Fn(() => {
      const u = uv();
      const col = min(this.beauty.sample(u).rgb, vec3(6));
      const signedDist = this.viewZ.negate().sub(this.focus);
      const mag = smoothstep(float(0), this.focalRange, abs(signedDist));
      const signedCoc = signedDist.lessThan(0).select(mag.negate(), mag);
      return vec4(col, signedCoc);
    });
    this.packMat.contextNode = sharedContext;
    this.packMat.fragmentNode = pack();
    this.packMat.name = 'TiltShiftDof.pack';
    this.packMat.needsUpdate = true;

    // 2. CoC-gated gather: early-outs across the in-focus island; 16-tap precomputed Vogel disk elsewhere.
    const gather = Fn(() => {
      const u = uv();
      const center = this.packTex.sample(u).level(float(0));
      const coc = center.a;
      // Probe 4 diagonal neighbours so out-of-focus foreground water/rocks bleed softly past sharp edges.
      const probe = this.invFull.mul(this.bokeh.mul(1.8).max(3.0));
      const n0 = max(this.packTex.sample(clamp(u.add(vec2(probe.x, probe.y)), 0.001, 0.999)).level(float(0)).a.negate(), 0);
      const n1 = max(this.packTex.sample(clamp(u.add(vec2(probe.x.negate(), probe.y)), 0.001, 0.999)).level(float(0)).a.negate(), 0);
      const n2 = max(this.packTex.sample(clamp(u.add(vec2(probe.x, probe.y.negate())), 0.001, 0.999)).level(float(0)).a.negate(), 0);
      const n3 = max(this.packTex.sample(clamp(u.add(vec2(probe.x.negate(), probe.y.negate())), 0.001, 0.999)).level(float(0)).a.negate(), 0);
      const nearBleed = max(max(n0, n1), max(n2, n3));
      const eff = max(abs(coc), nearBleed.mul(0.75));
      const outCol = center.rgb.toVar();
      If(eff.greaterThan(0.015), () => {
        const radius = this.invFull.mul(this.bokeh).mul(eff).mul(2.15);
        const rot = interleavedGradientNoise(screenCoordinate.xy).mul(6.2831853);
        const cr = cos(rot);
        const sr = sin(rot);
        const acc = center.rgb.mul(0.25).toVar();
        const wSum = float(0.25).toVar();
        const centerFar = step(0, coc);
        Loop({ start: int(0), end: int(TAPS), type: 'int', condition: '<' }, ({ i }: { i: Node<'int'> }) => {
          const pt = vogelPoints.element(i) as unknown as Node<'vec2'>;
          const rx = pt.x.mul(cr).sub(pt.y.mul(sr));
          const ry = pt.x.mul(sr).add(pt.y.mul(cr));
          const sUV = clamp(u.add(vec2(rx, ry).mul(radius)), 0.001, 0.999);
          const tap = this.packTex.sample(sUV).level(float(0));
          // Near bokeh bleeds freely; far bokeh rejects sharp foreground taps so island rims stay crisp.
          const farAccept = smoothstep(0.02, 0.22, max(tap.a, 0)).max(smoothstep(0.02, 0.22, tap.a.negate()).mul(0.4));
          const w = mix(float(1), farAccept, centerFar).mul(max(abs(tap.a), 0.15));
          acc.addAssign(tap.rgb.mul(w));
          wSum.addAssign(w);
        });
        outCol.assign(acc.div(wSum.max(1e-4)));
      });
      return vec4(outCol, max(eff, nearBleed));
    });
    this.gatherMat.contextNode = sharedContext;
    this.gatherMat.fragmentNode = gather();
    this.gatherMat.name = 'TiltShiftDof.gather';
    this.gatherMat.needsUpdate = true;

    // 3. Full-res composite: razor-sharp beauty in focus, silky gathered bokeh outside focus.
    const composite = Fn(() => {
      const u = uv();
      const beauty = min(this.beauty.load(ivec2(screenCoordinate.xy)).rgb, vec3(6));
      const signedDist = this.viewZ.negate().sub(this.focus);
      const mag = smoothstep(float(0), this.focalRange, abs(signedDist));
      const gathered = this.gatherTex.sample(u).level(float(0));
      const nearBlend = step(signedDist, 0).mul(max(mag, gathered.a.mul(0.85)));
      const farBlend = step(0, signedDist).mul(mag);
      const blend = min(max(nearBlend, farBlend), 0.5).mul(2);
      return vec4(mix(beauty, gathered.rgb, blend), 1);
    });
    this.compositeMat.contextNode = sharedContext;
    this.compositeMat.fragmentNode = composite();
    this.compositeMat.name = 'TiltShiftDof.composite';
    this.compositeMat.needsUpdate = true;

    return this.result;
  }

  dispose() {
    super.dispose();
    this.packRT.dispose();
    this.gatherRT.dispose();
    this.compositeRT.dispose();
    this.packMat.dispose();
    this.gatherMat.dispose();
    this.compositeMat.dispose();
  }
}

export function tiltShiftDof(
  beauty: THREE.TextureNode,
  viewZ: Node<'float'>,
  focus: Node<'float'>,
  focalRange: Node<'float'>,
  bokeh: Node<'float'>,
) {
  return new TiltShiftDofNode(beauty, viewZ, focus, focalRange, bokeh);
}

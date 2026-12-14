// The Sea Glass panels' frost, drawn into the frame under each panel instead of by the browser.
//
// Each glass panel of the HUD shows the island under it blurred, flattened and lifted (its CSS
// backdrop-filter: blur(7px) contrast() brightness() saturate(1.8), see styles/glass.css). The
// browser can only do that by reading the frame back from under every panel and filtering it, every
// frame, since the frame under them changes every frame: a large share of the GPU's time, the blur
// nearly all of it, its radius hardly at all.
//
// Here the frame (as shown: graded, tone-mapped) is drawn once more at half a texel per CSS pixel,
// blurred to the same 7 CSS pixels, given the same contrast, brightness and saturation, and laid in
// under the panels' rounded boxes as the frame goes to the screen. The panels keep their tint, grain
// and rim over it; app/frost.ts says where they are and takes the browser's filter off them.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { Fn, If, Loop, abs, clamp, convertToTexture, dot, float, int, length, max, min, mix, screenCoordinate, screenUV, uniform, uniformArray, vec3, vec4 } from 'three/tsl';
import { gaussianBlur } from 'three/addons/tsl/display/GaussianBlurNode.js';
import { frameState } from '../util/frame';

/** The most panels frosted at once. */
export const FROST_MAX = 20;
/** The CSS blur's radius (its standard deviation), in CSS pixels. */
const BLUR_CSS = 7;
/** Texels per CSS pixel of the frame drawn for the frost. */
const DENSITY = 0.5;

type RTTLike = { setResolutionScale(k: number): void; updateBefore?(frame: THREE.NodeFrame): boolean | undefined };
type BlurLike = { getTextureNode(): { sample(uv: Node<'vec2'>): { level(l: Node<'float'>): Node<'vec4'> } }; updateBefore?(frame: THREE.NodeFrame): boolean | undefined };

export class Frost {
  /** Each panel's box in the canvas's pixels (left, top, right, bottom). */
  readonly boxes = uniformArray(Array.from({ length: FROST_MAX }, () => new THREE.Vector4()), 'vec4');
  /** Each panel's corner radius (canvas pixels) and how much of it shows (its opacity). */
  readonly looks = uniformArray(Array.from({ length: FROST_MAX }, () => new THREE.Vector4()), 'vec4');
  readonly count = uniform(0, 'int');
  /** Inner HUD-free canvas rectangle (left, top, right, bottom) where no frosted panel lies. */
  readonly safeRect = uniform(new THREE.Vector4(0, 0, 0, 0));
  /** The CSS filter's contrast and brightness, as app/glassLight.ts sets them from the sky. */
  readonly contrast = uniform(0.25);
  readonly brightness = uniform(1.65);
  /** The frame drawn small for the blur (sized by setScale), while the chain has one. */
  private source: RTTLike | null = null;
  private pixelRatio = 1;
  private active = false;

  /**
   * `frame` (the shown frame's colour, sRGB) with the frost laid in under the panels; the nodes that
   * own render targets are handed to `own`.
   */
  apply(shown: Node<'vec4'>, frame: Node<'vec3'>, own: <T>(node: T) => T): Node<'vec3'> {
    // Frost operates strictly in display-encoded 0..1 sRGB, so 8-bit targets (inherited by
    // gaussianBlur) halve memory bandwidth with identical visual fidelity. Always a copy of its
    // own: handed a texture (the reproject chain's finished frame), convertToTexture would give
    // that texture back, and the skipping and shrinking below would then stop or shrink the frame
    // itself, leaving the screen black wherever no panel is frosted (the title).
    const source = own(convertToTexture(vec4(shown.rgb, 1), null, null, { type: THREE.UnsignedByteType } as never)) as unknown as RTTLike;
    this.source = source;
    this.setScale();
    // Skip the source copy and both Gaussian blur passes completely when no panels are frosted
    // (still run during dry precompile frames so every pipeline builds ahead of time).
    if (typeof source.updateBefore === 'function') {
      const origSource = source.updateBefore.bind(source);
      source.updateBefore = (f) => (this.active || frameState.dry ? origSource(f) : undefined);
    }
    // (three's blur spreads over (3 + 2s) / 3 texels: 3.5, the CSS radius at half a texel a pixel.)
    const blurNode = own(gaussianBlur(source as unknown as Node<'vec4'>, null, (3 * BLUR_CSS * DENSITY - 3) / 2)) as unknown as BlurLike;
    if (typeof blurNode.updateBefore === 'function') {
      const origBlur = blurNode.updateBefore.bind(blurNode);
      blurNode.updateBefore = (f) => (this.active || frameState.dry ? origBlur(f) : undefined);
    }
    const blurred = blurNode.getTextureNode();
    const { boxes, looks, count, safeRect } = this;
    const cover = Fn(() => {
      const m = float(0).toVar();
      const insideSafe = screenCoordinate.x.greaterThan(safeRect.x)
        .and(screenCoordinate.x.lessThan(safeRect.z))
        .and(screenCoordinate.y.greaterThan(safeRect.y))
        .and(screenCoordinate.y.lessThan(safeRect.w));
      If(insideSafe.not(), () => {
        Loop({ start: int(0), end: count, type: 'int', condition: '<' }, ({ i }: { i: Node<'int'> }) => {
          const box = boxes.element(i) as unknown as Node<'vec4'>;
          const look = looks.element(i) as unknown as Node<'vec4'>;
          const half = box.zw.sub(box.xy).mul(0.5);
          const q = abs(screenCoordinate.sub(box.xy.add(half))).sub(half.sub(look.x));
          const d = length(max(q, 0)).add(min(max(q.x, q.y), 0)).sub(look.x);
          m.assign(max(m, clamp(float(0.5).sub(d), 0, 1).mul(look.y)));
        });
      });
      return m;
    })();
    // Short-circuit the blur texture read and filter math outside panel boxes (~80% of pixels).
    // Explicit mip level 0 is required in WGSL for texture sampling inside per-pixel control flow.
    return Fn(() => {
      const out = frame.toVar();
      If(cover.greaterThan(0.001), () => {
        const c = blurred.sample(screenUV).level(float(0)).rgb;
        const lifted = clamp(clamp(c.sub(0.5).mul(this.contrast).add(0.5), 0, 1).mul(this.brightness), 0, 1);
        const grey = dot(lifted, vec3(0.213, 0.715, 0.072));
        out.assign(mix(frame, clamp(mix(vec3(grey), lifted, 1.8), 0, 1), cover));
      });
      return out;
    })();
  }

  /** Update contrast and brightness directly from glassLight.ts without reading computed CSS. */
  setFilter(contrast: number, brightness: number) {
    this.contrast.value = contrast;
    this.brightness.value = brightness;
  }

  /** The canvas's pixels per CSS pixel (the renderer's pixel ratio), for the small frame's size. */
  setPixelRatio(pr: number) {
    this.pixelRatio = pr;
    this.setScale();
  }

  /** Whether any panel is frosted here: without one, the small frame is shrunk and skipped. */
  setActive(on: boolean) {
    if (on === this.active) return;
    this.active = on;
    this.setScale();
  }

  private setScale() {
    this.source?.setResolutionScale(this.active ? DENSITY / Math.max(0.5, this.pixelRatio) : 0.01);
  }
}

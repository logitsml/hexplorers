// No lighting in the ambient-occlusion prepass.
//
// High and Ultra draw the opaque scene once more before the main pass, for its depth and its normals
// (Stage.buildPipeline: the prepass's one target is the packed view normal). three r186 builds
// every material there as it would for the screen all the same: its lighting (the sun and its
// shadow map, the lamps' clusters, the sky's light, the AO itself), fog and tone mapping, assigned
// to an output the prepass then replaces with the normal. Nothing of it reaches the target, but it
// would be set up, analysed, written into the shader and compiled on the GPU: a good part of a game's
// start at High.
//
// So a material built while the prepass's buffers are the renderer's gets no lighting: its depth,
// its normal (the material's own normal node, its displacement and its alpha cut-out are set up
// before lighting, as before) and so the AO come out the same. `?prepasslit` builds them lit, to compare.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { uniform, vec3 } from 'three/tsl';

type Builder = { renderer: { getMRT(): unknown } };
type EnvBuilder = {
  material?: { envMap?: unknown };
  context?: {
    radiance?: Node<'vec3'> & { mulAssign(v: Node<'float'>): void };
    lightingModel?: { clearcoatRadiance?: (Node<'vec3'> & { mulAssign(v: Node<'float'>): void }) | null };
  };
};

/**
 * Specular IBL multiplier relative to diffuse IBL for materials reading `scene.environment`.
 * Because `scene.environmentIntensity` is attenuated by `DIFFUSE_ENV` so sky irradiance doesn't
 * flatten shadows, boosting specular and clearcoat radiance restores true physical reflections on
 * brass, iron, window glass, terracotta tiles, wet stone, ceramic dice and glossy eyes at 0 ms.
 */
export const envSpecularBoost = uniform(1);

/** The prepass's buffers, while there is a prepass. */
let prepassMRT: unknown = null;

export function setPrepassMRT(mrt: unknown) {
  prepassMRT = mrt;
}

let installed = false;
let splitInstalled = false;

export function splitEnvironmentIBL() {
  if (splitInstalled) return;
  const proto = (THREE as unknown as { EnvironmentNode?: { prototype: { setup?: (b: EnvBuilder) => unknown } } }).EnvironmentNode?.prototype;
  const orig = proto?.setup;
  if (!proto || typeof orig !== 'function') {
    if (import.meta.env.DEV) console.warn("Specular IBL split skipped: three's EnvironmentNode internals changed.");
    return;
  }
  splitInstalled = true;
  proto.setup = function (this: unknown, builder: EnvBuilder) {
    const res = orig.call(this, builder);
    // Materials with their own explicit envMap (such as Low/Medium Ocean) already supply their own
    // specular envMapIntensity; only scale materials inheriting scene.environment.
    if (!builder.material?.envMap) {
      builder.context?.radiance?.mulAssign(envSpecularBoost);
      builder.context?.lightingModel?.clearcoatRadiance?.mulAssign(envSpecularBoost);
    }
    return res;
  };
}

export function skipPrepassLighting() {
  if (installed || new URLSearchParams(location.search).has('prepasslit')) return;
  const proto = THREE.NodeMaterial.prototype as unknown as { setupLighting?: (builder: Builder) => unknown };
  const setupLighting = proto.setupLighting;
  if (typeof setupLighting !== 'function') {
    if (import.meta.env.DEV) console.warn("The AO prepass builds every material's lighting: three's internals changed (see render/core/prepassLighting.ts).");
    return;
  }
  installed = true;
  proto.setupLighting = function (this: THREE.NodeMaterial, builder: Builder) {
    if (prepassMRT !== null && builder.renderer.getMRT() === prepassMRT) return vec3(0);
    return setupLighting.call(this, builder);
  };
}

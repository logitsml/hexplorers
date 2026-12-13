// A uniform array is sent to the GPU only when it has changed.
//
// three r186 writes every uniform array (a `buffer()` node: an instanced mesh's matrices, the
// tiles' per-tile effects, a few kilobytes each) to its GPU buffer for every object, in every
// pass, every frame: NodeUniformBuffer has no change check of its own (Buffer.update() is always
// true), unlike the groups of single uniforms, which compare value by value. Most of a frame's
// buffer writes are these arrays, and most of them haven't changed since the last frame: skipping
// those halves the writes, sends a fraction of the bytes and takes real time off Stage.render.
//
// So the backend's updateBinding notes which contents each GPU buffer was last given (by the GPU
// buffer, so a buffer made afresh is always written) and passes on a write of the same bits.
// Only whole-array writes are checked; one with update ranges goes through as it is. `?alluploads`
// turns it off, to compare.
//
// WebGL's backend makes the same writes (a buffer re-made with bufferData for each one), which a
// phone's CPU feels more than anything else the frame costs there: it is skipped the same way.
//
// It reaches into three's internals, so it checks for them and leaves three alone (with one
// warning in a dev build) when they aren't there.

import type * as THREE from 'three/webgpu';

type Binding = { isNodeUniformBuffer?: boolean; buffer?: unknown; updateRanges?: readonly unknown[]; groupNode?: { name?: string } };
type Backend = { isWebGPUBackend?: boolean; isWebGLBackend?: boolean; updateBinding?(binding: Binding): void; get?(o: object): { buffer?: GPUBuffer; bufferGPU?: WebGLBuffer } };

/**
 * Each array, as last seen: its bits, the frame or call it was last looked at in, and a stamp
 * that changes whenever its bits (or tracked version) do.
 */
const seen = new WeakMap<ArrayBufferView, { tick: number; stamp: number; version?: number; bits?: Uint32Array; copy?: Uint32Array }>();
/** Version getters for arrays whose owner already bumps a version integer on mutation (e.g. InstancedMesh matrices). */
const versions = new WeakMap<ArrayBufferView, () => number>();
/** The stamp of the contents each GPU buffer (WebGPU's or WebGL's) was last given. */
const written = new WeakMap<object, number>();
let stamps = 0;
let uniformFrame = 0;

/** Advance the frame stamp at the start of Stage.render() so per-frame arrays are checked at most once per frame. */
export function beginUniformFrame() {
  uniformFrame++;
}

/** Register an O(1) version counter for a uniform array (skips byte-comparing unchanged instance matrices). */
export function trackBufferVersion(array: ArrayBufferView, versionOf: () => number) {
  versions.set(array, versionOf);
}

export function skipUnchangedUniformArrays(renderer: THREE.WebGPURenderer) {
  const backend = (renderer as unknown as { backend?: Backend }).backend;
  if (!backend || new URLSearchParams(location.search).has('alluploads')) return;
  const webgpu = !!backend.isWebGPUBackend;
  if (typeof backend.updateBinding !== 'function' || typeof backend.get !== 'function') {
    if (import.meta.env.DEV) console.warn("Uniform arrays are written every frame: three's backend has no updateBinding (three's internals changed: see render/core/uniformUploads.ts).");
    return;
  }
  const update = backend.updateBinding;
  const get = backend.get;
  const info = renderer.info as unknown as { calls: number; compute: { calls: number } };
  backend.updateBinding = function (this: Backend, binding: Binding) {
    const array = binding.buffer;
    if (binding.isNodeUniformBuffer && !binding.updateRanges?.length && ArrayBuffer.isView(array) && array.byteLength % 4 === 0) {
      const data = get.call(this, binding);
      const gpu = webgpu ? data.buffer : data.bufferGPU;
      if (gpu) {
        // Render-group arrays (clipping planes, per-pass light lists) can change between passes
        // within a frame; object/frame arrays only mutate between frames, before Stage.render().
        const tick = binding.groupNode?.name === 'render' ? info.calls + info.compute.calls : uniformFrame;
        let a = seen.get(array);
        const versionOf = versions.get(array);
        if (versionOf) {
          const v = versionOf();
          if (!a) {
            seen.set(array, (a = { tick, stamp: ++stamps, version: v }));
          } else if (a.tick !== tick) {
            a.tick = tick;
            if (a.version !== v) {
              a.version = v;
              a.stamp = ++stamps;
            }
          }
        } else if (!a) {
          const bits = new Uint32Array(array.buffer, array.byteOffset, array.byteLength >> 2);
          seen.set(array, (a = { tick, stamp: ++stamps, bits, copy: bits.slice() }));
        } else if (a.tick !== tick) {
          a.tick = tick;
          if (!same(a.copy!, a.bits!)) {
            a.copy!.set(a.bits!);
            a.stamp = ++stamps;
          }
        }
        if (written.get(gpu) === a.stamp) return;
        written.set(gpu, a.stamp);
      }
    }
    update.call(this, binding);
  };
}

function same(a: Uint32Array, b: Uint32Array) {
  const n = a.length;
  if (n !== b.length) return false;
  let i = 0;
  for (; i + 3 < n; i += 4) {
    if (((a[i] ^ b[i]) | (a[i + 1] ^ b[i + 1]) | (a[i + 2] ^ b[i + 2]) | (a[i + 3] ^ b[i + 3])) !== 0) return false;
  }
  for (; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

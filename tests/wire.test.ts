import { describe, expect, it } from 'vitest';
import { canonical, viewHash, wireView, type WireView } from '../src/engine/wire';
import { beginnerGame } from './helpers';

// The hash as it was first written, over canonical()'s text. A client of one release meets a
// server of the next while a deploy rolls out, so the streamed hash must give the same digits.
function textHash(w: unknown): string {
  const str = canonical(w);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

describe('viewHash', () => {
  it('matches the hash of the canonical text, for a game’s views and odd strings', () => {
    const s = beginnerGame();
    for (const viewer of [null, 0, 1, 2, 3] as const) {
      const w = wireView(s, viewer);
      expect(viewHash(w)).toBe(textHash(w));
      expect(viewHash(JSON.parse(JSON.stringify(w)))).toBe(textHash(w));
    }
    // (A name cut short mid-emoji holds a lone surrogate, which JSON escapes.)
    const odd = [{ name: 'Ana 😀' }, { name: 'Ana \ud83d' }, { name: 'q"b\\s\n\t\u0001é ' }, { x: [1, undefined, null, -0, NaN, 1e21] }, { a: undefined, b: { c: undefined } }];
    for (const v of odd) expect(viewHash(v as unknown as WireView)).toBe(textHash(v));
  });
});

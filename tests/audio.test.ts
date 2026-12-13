import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyVolume, setMuted } from '../src/audio/mute';
import { SFX_NAMES, sfx, specLevel } from '../src/audio/sfx';
import { RECIPES } from '../src/audio/sounds';
import { useUI } from '../src/game/store';

describe('audio routing, palette normalization and fast-play lifecycle', () => {
  afterEach(() => {
    setMuted(false);
    sfx.setFastMode(1, false);
    vi.restoreAllMocks();
  });

  it('wires ambience volume to the Music and ambience slider, not Effects', () => {
    const spy = vi.spyOn(sfx, 'setVolume');
    useUI.getState().set({
      settings: { ...useUI.getState().settings, sound: 0.9, music: 0.4 },
    });
    setMuted(false);
    spy.mockClear();
    applyVolume();
    expect(spy).toHaveBeenCalledTimes(1);
    const [sfxVol, ambVol, musicVol] = spy.mock.calls[0];
    expect(sfxVol).toBeCloseTo(0.9, 4);
    expect(musicVol).toBeCloseTo(0.4, 4);
    // Ambience follows music (0.4 * 0.85 = 0.34), never sound (0.9 * 0.8 = 0.72).
    expect(ambVol).toBeCloseTo(0.34, 4);
    expect(ambVol).toBeLessThan(sfxVol * 0.5);
  });

  it('silences all three buses when muted and restores them on unmute', () => {
    const spy = vi.spyOn(sfx, 'setVolume');
    useUI.getState().set({
      settings: { ...useUI.getState().settings, sound: 0.8, music: 0.5 },
    });
    setMuted(true);
    expect(spy).toHaveBeenLastCalledWith(0, 0, 0);
    setMuted(false);
    const [sfxVol, ambVol, musicVol] = spy.mock.calls.at(-1)!;
    expect(sfxVol).toBeCloseTo(0.8, 4);
    expect(ambVol).toBeCloseTo(0.425, 4);
    expect(musicVol).toBeCloseTo(0.5, 4);
  });

  it('keeps every sound spec level normalized at or below 1.0 with a matching recipe', () => {
    expect(SFX_NAMES.length).toBeGreaterThanOrEqual(47);
    for (const name of SFX_NAMES) {
      expect(typeof RECIPES[name]).toBe('function');
      const level = specLevel(name);
      expect(level).toBeGreaterThan(0);
      expect(level).toBeLessThanOrEqual(1.0);
    }
    for (const added of ['defeat', 'warden', 'step', 'plop', 'bell'] as const) {
      expect(SFX_NAMES).toContain(added);
    }
  });
});

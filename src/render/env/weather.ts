// Weather: every few minutes a shower passes over the island. Cloud cover thickens and the
// light dims, rain streaks fall (animated entirely on the GPU), drops ring the sea, the ground
// darkens and turns glossy, and if the sun is up as it clears, a rainbow arcs over the sea.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { windDir, windStrength, windTravel } from './wind';
import { Fn, attribute, cameraPosition, dot, float, fract, mix, mod, normalize, positionGeometry, positionWorld, sin, smoothstep, step, time, uniform, vec2, vec3, vec4 } from 'three/tsl';
import type { Stage } from '../core/stage';
import { keepNormals } from '../util/mrt';
import { DETAIL_LAYER, SEA_LEVEL } from '../board/layout';
import { frameState } from '../util/frame';
import { Lightning } from './lightning';

/** The haze lit by lightning: a cold blue-white. */
const FLASH = new THREE.Color('#d8e2ff');
const FLASH_NIGHT = new THREE.Color('#5a6688');
const FLASH_HEMI = new THREE.Color('#bcd4ff');

/** Shadow tint under cloud: a soft grey (#8f9aa3) at unit luminance. */
const OVERCAST_SHADE = (() => {
  const c = new THREE.Color('#8f9aa3');
  return c.multiplyScalar(1 / (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b));
})();
/** Cooler slate shadow tint during storms (#617084) at unit luminance. */
const STORM_SHADE = (() => {
  const c = new THREE.Color('#617084');
  return c.multiplyScalar(1 / (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b));
})();

const LOW_DROPS = 1000;
const DROPS = 2400;
const ULTRA_DROPS = 3600;
/** Half the side of the square of rain, centred on where the camera looks. */
const AREA = 10;
const TOP = 6;

type Phase = 'clear' | 'gathering' | 'raining' | 'clearing';

/**
 * A change the player makes in Settings runs this much quicker (see Weather.pace) until the sky,
 * the rain and the ground have come to it (at most RUSH_SECONDS), then eases back over a second.
 */
const RUSH_SECONDS = 12;
const RUSH_PACE = 6;

/** 'changing' brings passing showers now and then; the others hold one kind of weather. */
export type WeatherMode = 'changing' | 'clear' | 'cloudy' | 'rain' | 'storm';

/** Cloud and rain each held mode settles to. */
const HELD: Record<Exclude<WeatherMode, 'changing'>, { cloud: number; rain: number; storm: number }> = {
  clear: { cloud: 0, rain: 0, storm: 0 },
  cloudy: { cloud: 0.75, rain: 0, storm: 0 },
  rain: { cloud: 1, rain: 0.75, storm: 0 },
  storm: { cloud: 1, rain: 1, storm: 1 },
};

export class Weather {
  /** 0..1 how hard it is raining. */
  rain = uniform(0);
  /** 0..1 how wet surfaces are (follows rain, dries slowly). */
  wet = uniform(0);
  /** 0..1 cloud cover beyond the fair-weather baseline. */
  overcast = 0;
  rainbow = uniform(0);
  /** 0..1 how stormy: stronger wind and lightning. */
  storm = 0;
  /**
   * How fast the weather is turning now: 1 as it comes and goes in play, several times that for a
   * few seconds after the player picks the weather in Settings (see setMode), so the sky, the rain,
   * the wet ground, the puddles and the sea come to it in a few seconds rather than half a minute.
   * The puddles and the sea's swell read it too (World, OceanSim).
   */
  pace = 1;
  private rush = 0;
  /** How fast wet ground and puddles dry now: as in play, or in a rush a good deal faster still (drying is the slowest part). */
  get dryPace() {
    return this.pace > 1 ? this.pace * 1.6 : 1;
  }
  mode: WeatherMode = 'changing';
  private nextFlash = 3;
  /** How much light the strike throws on the scene now, eased (see update). */
  private flashLevel = 0;
  /** Called with the rain level for the ambience. */
  onRain: ((level: number) => void) | null = null;
  /** Called at each strike with seconds until thunder, nearness (0..1), and world strike point if a bolt hit. */
  onThunder: ((delay: number, near: number, at?: { x: number; z: number }) => void) | null = null;
  /** Called where a bolt meets the sea, with how near it is (0..1). */
  onStrike: ((at: THREE.Vector3, near: number) => void) | null = null;
  /** Softer lightning, one slow glow and no flicker, for players who reduce motion. */
  gentle: () => boolean = () => false;
  /** How far the island's coast reaches from its middle (bolts strike the sea beyond it). */
  coast = 5;
  /** The island's middle (on the sea plane: x and z), which `coast` is measured from. */
  readonly centre = new THREE.Vector2();
  private bolt = new Lightning();
  /** The strike under way: its age, when each stroke fires, how hard the scene flashes. */
  private strike: { t: number; strokes: number[]; flash: number; bolt: boolean; gentle: boolean } | null = null;

  group = new THREE.Group();
  private phase: Phase = 'clear';
  private timer = 70 + Math.random() * 110;
  private rainbowHold = 0;
  private drops: THREE.Mesh;
  private bow: THREE.Mesh;
  private disposables: { dispose(): void }[] = [];
  /** Where the rain falls round: the point on the sea the camera looks at. */
  private rainCentre = uniform(new THREE.Vector2());
  /** 0 by day, 1 at night: darkens rain streaks after sunset so they don't glow pale in the dark. */
  private nightU = uniform(0);
  /** 0..1 active storm level (stretches streaks and drives gust squall sheets). */
  private stormU = uniform(0);
  /** 0..1.2 lightning flash lighting the falling rain curtains. */
  private flashU = uniform(0);
  /** Warm sun backlighting on rain during sunshowers / clearing. */
  private sunBackU = uniform(0);
  /** Low-sun warmth tint for the rainbow. */
  private bowSun = uniform(new THREE.Color(1, 1, 1));
  private look = new THREE.Vector3();
  private seaPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -SEA_LEVEL);
  private ray = new THREE.Ray();

  constructor(private stage: Stage) {
    // ---- rain streaks: thin camera-facing quads; position, speed, gusts and far Ultra curtains on the GPU.
    const geo = new THREE.PlaneGeometry(0.0075, 0.22);
    geo.translate(0, 0.11, 0);
    // 2400 foreground drops inside AREA, plus 1200 wider misty curtain streaks (w = 1) shown on Ultra.
    const seeds = new Float32Array(ULTRA_DROPS * 4);
    for (let i = 0; i < ULTRA_DROPS; i++) {
      const far = i >= DROPS ? 1 : 0;
      const span = far ? AREA * 2.15 : AREA;
      seeds.set([(Math.random() * 2 - 1) * span, Math.random(), (Math.random() * 2 - 1) * span, far], i * 4);
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    const mat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    const seed = attribute<'vec4'>('aSeed', 'vec4');
    const rain = this.rain;
    const around = this.rainCentre;
    const isFar = step(0.5, seed.w);
    // Deterministic per-drop speed jitter (0.85..1.35) so rain never falls as a uniform sheet.
    const dropHash = fract(sin(seed.x.mul(12.9898).add(seed.z.mul(78.233))).mul(43758.5453));
    mat.positionNode = Fn(() => {
      const h = mix(float(TOP - SEA_LEVEL), float(TOP * 1.45 - SEA_LEVEL), isFar);
      const speed = mix(float(0.85), float(1.35), dropHash).mul(float(1.12).add(this.stormU.mul(0.28)));
      const y = fract(seed.y.sub(time.mul(speed))).mul(h).add(SEA_LEVEL);
      const fallen = h.sub(y.sub(SEA_LEVEL));
      const area = mix(float(AREA), float(AREA * 2.15), isFar);
      const x = mod(seed.x.sub(around.x).add(area), area.mul(2)).sub(area).add(around.x);
      const z = mod(seed.z.sub(around.y).add(area), area.mul(2)).sub(area).add(around.y);
      const slant = windDir.mul(windStrength.mul(0.14).add(0.04));
      const centre = vec3(x.add(fallen.mul(slant.x)), y, z.add(fallen.mul(slant.y)));
      const toCam = normalize(vec2(cameraPosition.x.sub(centre.x), cameraPosition.z.sub(centre.z)));
      const right = vec3(toCam.y.negate(), 0, toCam.x);
      const widthScale = mix(float(1.0), float(1.4), isFar);
      const lenScale = mix(float(1.0).add(this.stormU.mul(0.28)), float(1.35), isFar);
      return centre
        .add(right.mul(positionGeometry.x.mul(widthScale)))
        .add(vec3(slant.x.negate(), 1, slant.y.negate()).mul(positionGeometry.y.mul(lenScale)));
    })();
    mat.colorNode = Fn(() => {
      const base = mix(vec3(0.82, 0.88, 0.95), vec3(0.32, 0.42, 0.56), this.nightU);
      const sunlit = mix(base, vec3(1.0, 0.93, 0.78), this.sunBackU.mul(0.45));
      // Rain sheets catch a cool silver-blue glint during lightning flashes without blowing out white.
      return vec4(sunlit.add(vec3(0.55, 0.68, 0.95).mul(this.flashU).mul(0.7)), 1);
    })();
    mat.opacityNode = Fn(() => {
      const along = positionGeometry.y.div(0.22);
      const dist = positionWorld.sub(cameraPosition).length();
      // Fade foreground streaks well before the near plane so none swell into thick foreground bars,
      // and keep the misty Ultra far curtains genuinely in the distance behind the island.
      const near = mix(smoothstep(2.0, 5.2, dist), smoothstep(17.0, 27.0, dist), isFar);
      // Travelling downwind squall waves modulate rain density like real gusting sheets.
      const gustWave = sin(dot(positionWorld.xz, windDir).mul(0.42).sub(windTravel.mul(0.58))).mul(0.28).add(0.76);
      const sheetAlpha = mix(float(0.42), float(0.16), isFar);
      return rain.mul(sheetAlpha).mul(gustWave).mul(smoothstep(0, 0.4, along)).mul(smoothstep(1, 0.6, along)).mul(near);
    })();
    mat.forceSinglePass = true;
    keepNormals(mat);
    this.drops = new THREE.Mesh(geo, mat);
    this.drops.count = frameState.seaLow ? LOW_DROPS : frameState.ultra ? ULTRA_DROPS : DROPS;
    this.drops.frustumCulled = false;
    this.drops.renderOrder = 30;
    this.drops.layers.set(DETAIL_LAYER);
    this.drops.visible = false;
    this.group.add(this.drops);
    this.disposables.push(geo, mat);

    // ---- double rainbow: primary arc (78..85), subtle bright interior (Alexander's band), and
    // faint reversed secondary bow (92..98) with downwind mist shimmer in one draw call.
    const inner = 70, outer = 99;
    const bowGeo = new THREE.RingGeometry(inner, outer, 96, 1, 0, Math.PI);
    const bowMat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    bowMat.fog = false;
    const bow = this.rainbow;
    const spectrum = (t: Node<'float'>) => {
      const red = vec3(0.96, 0.26, 0.2), orange = vec3(1.0, 0.6, 0.16), yellow = vec3(1.0, 0.92, 0.32);
      const green = vec3(0.3, 0.85, 0.36), blue = vec3(0.25, 0.52, 1.0), violet = vec3(0.55, 0.3, 0.92);
      const c = mix(violet, blue, smoothstep(0.0, 0.2, t));
      const c2 = mix(c, green, smoothstep(0.2, 0.4, t));
      const c3 = mix(c2, yellow, smoothstep(0.4, 0.6, t));
      const c4 = mix(c3, orange, smoothstep(0.6, 0.78, t));
      return mix(c4, red, smoothstep(0.78, 0.96, t));
    };
    bowMat.colorNode = Fn(() => {
      const r = positionGeometry.xy.length();
      const t1 = r.sub(78).div(7).clamp(0, 1);
      // Secondary rainbow reverses the spectrum (red inside, violet outside).
      const t2 = float(1).sub(r.sub(92).div(6).clamp(0, 1));
      const inSec = step(88.5, r);
      const inInner = step(r, 78.2);
      const arcCol = mix(spectrum(t1), spectrum(t2), inSec);
      // Subtle warm sky brightening inside the primary bow (Alexander's bright interior).
      const col = mix(arcCol, vec3(0.95, 0.92, 0.88), inInner).mul(this.bowSun);
      return vec4(col, 1);
    })();
    bowMat.opacityNode = Fn(() => {
      const r = positionGeometry.xy.length();
      const t1 = r.sub(78).div(7);
      const primary = smoothstep(0.0, 0.12, t1).mul(smoothstep(1.0, 0.85, t1));
      const t2 = r.sub(92).div(6);
      const secondary = smoothstep(0.0, 0.18, t2).mul(smoothstep(1.0, 0.82, t2)).mul(0.24);
      const alexander = smoothstep(70.5, 77.5, r).mul(smoothstep(79.0, 77.6, r)).mul(0.09);
      const band = primary.add(secondary).add(alexander);
      // Gentle downwind mist-curtain shimmer across the arc.
      const along = positionGeometry.x.div(outer);
      const shimmer = sin(along.mul(18).sub(windTravel.mul(0.32))).mul(sin(along.mul(31).add(time.mul(0.35)))).mul(0.18).add(0.84);
      const height = positionGeometry.y.div(outer);
      return bow.mul(0.38).mul(band).mul(shimmer).mul(smoothstep(0.0, 0.32, height));
    })();
    bowMat.forceSinglePass = true;
    keepNormals(bowMat);
    this.bow = new THREE.Mesh(bowGeo, bowMat);
    // After the sea (10): drawn before it, the water painted over the arc wherever it lay behind.
    // (Its feet still go under the sea's surface, which writes depth.)
    this.bow.renderOrder = 11;
    this.bow.visible = false;
    this.group.add(this.bow);
    this.disposables.push(bowGeo, bowMat);
    this.group.add(this.bolt.mesh);
  }

  /** Start a shower now (debug / testing). */
  forceShower() {
    this.phase = 'gathering';
    this.timer = 6;
  }

  /** `quick`: the player chose it, so it comes on in a few seconds (see pace). */
  setMode(mode: WeatherMode, night = 0, quick = false) {
    if (mode === this.mode) return;
    const wasRaining = this.rain.value > 0.3;
    this.mode = mode;
    if (quick) {
      this.rush = RUSH_SECONDS;
      // (A storm chosen strikes soon, rather than after the usual wait.)
      if (mode === 'storm') this.nextFlash = Math.min(this.nextFlash, 2.5);
    }
    if (mode === 'changing') {
      // Carry on from the weather as it is now.
      this.phase = wasRaining ? 'raining' : this.overcast > 0.4 ? 'clearing' : 'clear';
      this.timer = wasRaining ? 30 : 40;
    } else if (wasRaining && HELD[mode].rain === 0 && night < 0.2 && this.stage.sunDir.y > 0.05) {
      // Rain stopping in daylight leaves a rainbow, as it does when a shower passes.
      this.rainbowHold = 32;
      if (this.rainbow.value < 0.02) this.bowPlaced = false;
    }
  }

  /**
   * Advance the weather and apply it on top of the time-of-day lighting (which TimeOfDay
   * rewrites every frame, so this only ever scales its values).
   */
  update(dt: number, night: number) {
    this.timer -= dt;
    // (The rush eases off over its last second, so the weather settles rather than stops short.)
    this.rush = Math.max(0, this.rush - dt);
    this.pace = 1 + (RUSH_PACE - 1) * Math.min(1, this.rush);
    switch (this.mode === 'changing' ? this.phase : null) {
      case 'clear':
        if (this.timer <= 0) {
          this.phase = 'gathering';
          this.timer = 14 + Math.random() * 8;
        }
        break;
      case 'gathering':
        if (this.timer <= 0) {
          this.phase = 'raining';
          this.timer = 35 + Math.random() * 40;
        }
        break;
      case 'raining':
        if (this.timer <= 0) {
          this.phase = 'clearing';
          this.timer = 18;
          // A rainbow needs the sun out. (Artistic licence: it is placed where the camera can
          // see it, in the sky behind the island, rather than exactly opposite the sun.)
          this.rainbowHold = night < 0.2 && this.stage.sunDir.y > 0.05 ? 32 : 0;
          if (this.rainbow.value < 0.02) this.bowPlaced = false;
        }
        break;
      case 'clearing':
        if (this.timer <= 0) {
          this.phase = 'clear';
          this.timer = 160 + Math.random() * 200;
        }
        break;
    }
    const k = Math.min(1, dt * 0.25 * this.pace);
    const held = this.mode === 'changing' ? null : HELD[this.mode];
    // (Settled: the rush winds down. Its last second eases the pace back to play's.)
    if (this.rush > 1 && Math.abs(this.overcast - (held ? held.cloud : this.overcast)) < 0.03 && Math.abs(this.rain.value - (held ? held.rain : this.rain.value)) < 0.03 && Math.abs(this.wet.value - (this.rain.value > 0.15 ? 1 : 0)) < 0.05) this.rush = 1;
    const wantCloud = held ? held.cloud : this.phase === 'gathering' || this.phase === 'raining' ? 1 : this.phase === 'clearing' ? 0.35 : 0;
    const wantRain = held ? held.rain : this.phase === 'raining' ? 1 : 0;
    this.storm += ((held?.storm ?? 0) - this.storm) * k;
    this.overcast += (wantCloud - this.overcast) * k;
    this.rain.value += (wantRain - this.rain.value) * Math.min(1, dt * 0.35 * this.pace);
    // Wet quickly in rain, dry slowly afterwards (and quickly too when the player clears the sky).
    const wetTarget = this.rain.value > 0.15 ? 1 : 0;
    this.wet.value += (wetTarget - this.wet.value) * Math.min(1, dt * (wetTarget ? 0.2 * this.pace : 0.03 * this.dryPace));
    this.nightU.value = night;
    this.stormU.value = this.storm;
    this.sunBackU.value = (1 - night) * Math.max(0, 1 - this.overcast * 0.95);
    this.drops.count = frameState.seaLow ? LOW_DROPS : frameState.ultra ? ULTRA_DROPS : DROPS;
    if (night > 0.35 && this.rainbowHold > 0) this.rainbowHold = 0;
    this.rainbowHold = Math.max(0, this.rainbowHold - dt);
    const bowTarget = this.rainbowHold > 4 ? 1 : 0;
    this.rainbow.value += (bowTarget - this.rainbow.value) * Math.min(1, dt * 0.3 * Math.min(2, this.pace));
    this.drops.visible = this.rain.value > 0.01;
    if (this.drops.visible) this.followCamera();
    this.bow.visible = this.rainbow.value > 0.01;
    if (this.bow.visible) this.bowSun.value.setRGB(1, 1, 1).lerp(this.stage.sun.color, 0.45);
    this.onRain?.(this.rain.value);

    // Light and sky.
    const st = this.stage;
    const o = this.overcast;
    const s = this.storm;
    st.sun.intensity *= 1 - 0.65 * o - 0.12 * s;
    st.hemi.intensity *= 1 + 0.25 * o - 0.1 * s;
    // Overcast reads soft rather than just dark: the sun is already cut, so the grade greys
    // and desaturates instead of the exposure dropping too. Storms pull shadows cooler slate.
    st.grade.saturation.value *= 1 - 0.15 * o - 0.06 * s;
    const sh = st.grade.shadows.value;
    const shadeR = OVERCAST_SHADE.r + (STORM_SHADE.r - OVERCAST_SHADE.r) * s;
    const shadeG = OVERCAST_SHADE.g + (STORM_SHADE.g - OVERCAST_SHADE.g) * s;
    const shadeB = OVERCAST_SHADE.b + (STORM_SHADE.b - OVERCAST_SHADE.b) * s;
    sh.set(sh.x + (shadeR - sh.x) * o, sh.y + (shadeG - sh.y) * o, sh.z + (shadeB - sh.z) * o, sh.w + 0.04 * s);
    st.scene.environmentIntensity *= 1 - 0.35 * o;
    st.sky.cloudCoverage.value = 0.38 + 0.5 * o + 0.08 * s;
    st.sky.cloudDensity.value = 0.5 + 0.4 * o + 0.18 * s;
    st.sky.cloudElevation.value = 0.5 - 0.22 * s;
    st.sky.overcast.value = o;
    st.sky.storm.value = s;
    st.sky.mieCoefficient.value = 0.004 + 0.004 * o + 0.005 * s;
    if (st.scene.fog instanceof THREE.Fog) {
      // (The overcast grey in the light there is: a storm closes in darker slate-blue, night-dimmed.)
      this.greyNow.copy(this.grey).lerp(this.stormGrey, s).multiplyScalar(1 - 0.88 * night);
      st.scene.fog.color.lerp(this.greyNow, Math.min(0.85, 0.55 * o + 0.22 * s));
      // Damp directional solar haze under heavy cloud so storms don't leave a phantom yellow patch.
      st.fogSun.value.lerp(st.scene.fog.color, Math.min(1, 0.85 * o + 0.15 * s));
      st.scene.fog.near = 38 - 24 * this.rain.value - 4 * s;
      st.scene.fog.far = 210 - 90 * this.rain.value - 18 * s;
    }
    // Rain and coastal humidity broaden lamp and highlight halation softly.
    const humidity = Math.min(1, this.rain.value * 0.75 + this.wet.value * 0.35 + s * 0.25);
    st.boostBloomHumidity(humidity, night);
    // Storm: now and then lightning, mostly a bolt down to the sea, sometimes the clouds lit
    // from within; the whole scene flashes with each stroke, and the thunder follows.
    if (this.storm > 0.6) {
      this.nextFlash -= dt;
      if (this.nextFlash <= 0 && !this.strike) {
        this.begin(Math.random() < 0.72);
        this.nextFlash = 5 + Math.random() * 10;
      }
    }
    const raw = this.lightning(dt);
    const gentleFlash = this.strike?.gentle ?? this.gentle();
    const atk = gentleFlash ? 0.14 : 0.025;
    const dec = gentleFlash ? 0.5 : 0.22;
    this.flashLevel += (raw - this.flashLevel) * (1 - Math.exp(-dt / (raw > this.flashLevel ? atk : dec)));
    const f = this.flashLevel < 0.002 ? 0 : this.flashLevel;
    // The flash lights the clouds from within, and illuminates falling rain sheets.
    st.sky.flash.value = f;
    this.flashU.value = f;
    if (f > 0) {
      st.hemi.intensity *= 1 + 1.6 * f;
      st.hemi.color.lerp(FLASH_HEMI, Math.min(0.65, 0.65 * f));
      st.renderer.toneMappingExposure *= 1 + 0.1 * f;
      // (At night the flash lights the haze a cold blue-grey, not white.)
      if (st.scene.fog instanceof THREE.Fog) st.scene.fog.color.lerp(this.greyNow.copy(FLASH).lerp(FLASH_NIGHT, night), Math.min(0.3, 0.3 * f));
    }
    if (this.bow.visible && !this.bowPlaced) this.placeRainbow();
  }

  /** Centre the rain continuously along the camera view ray (clamped so horizon tilts never snap 40u). */
  private followCamera() {
    const cam = this.stage.camera;
    this.ray.origin.copy(cam.position);
    cam.getWorldDirection(this.ray.direction);
    const hit = this.ray.intersectPlane(this.seaPlane, this.look);
    const dist = hit ? Math.min(hit.distanceTo(cam.position), 34) : 14;
    const p = this.look.copy(cam.position).addScaledVector(this.ray.direction, dist);
    this.rainCentre.value.set(p.x, p.z);
  }

  /** Strike now (debug / testing). */
  forceStrike(bolt = true) {
    this.strike = null;
    this.begin(bolt);
  }

  private begin(bolt: boolean) {
    const gentle = this.gentle();
    const eye = this.stage.camera.position;
    // Return strokes follow the first down the same channel a few hundredths of a second later:
    // the flicker of real lightning. Never more than three, for players sensitive to flashing.
    const strokes = [0];
    if (!gentle) {
      if (Math.random() < 0.8) strokes.push(0.05 + Math.random() * 0.06);
      if (Math.random() < 0.45) strokes.push(strokes[strokes.length - 1] + 0.06 + Math.random() * 0.1);
    }
    let near = 0;
    const sky = this.stage.sky.flashDirection.value;
    if (bolt) {
      const at = this.strikePoint();
      // The cloud it comes from: above the strike, as seen from the camera.
      sky.set(at.x - eye.x, 34 - eye.y, at.z - eye.z).normalize();
      const d = eye.distanceTo(at);
      near = THREE.MathUtils.clamp(1 - (d - 10) / 70, 0, 1);
      this.bolt.shape(at, eye);
      this.onStrike?.(at, near);
      // Sound lags the light: a near crack at once, a far roll seconds later, from where the bolt hit.
      this.onThunder?.(THREE.MathUtils.clamp(d * 0.035, 0.12, 4.5), near, { x: at.x, z: at.z });
    } else {
      // Sheet lightning somewhere in the cloud ahead.
      this.stage.camera.getWorldDirection(sky).setY(0);
      if (sky.lengthSq() < 1e-6) sky.set(0, 0, -1);
      sky.normalize().applyAxisAngle(THREE.Object3D.DEFAULT_UP, (Math.random() - 0.5) * 1.6);
      sky.setY(0.35 + Math.random() * 0.4).normalize();
      this.onThunder?.(2 + Math.random() * 2.5, 0);
    }
    this.strike = { t: 0, strokes, flash: bolt ? 0.7 + 0.5 * near : 0.35, bolt, gentle };
  }

  /** Advance the strike under way: drives the bolt, and returns how much the scene flashes. */
  private lightning(dt: number) {
    const s = this.strike;
    if (!s) {
      this.bolt.mesh.visible = false;
      return 0;
    }
    s.t += dt;
    let pulse = 0;
    if (s.gentle) pulse = 0.6 * THREE.MathUtils.smoothstep(s.t, 0, 0.15) * Math.exp(-Math.max(0, s.t - 0.15) * 2.4);
    else {
      for (const t0 of s.strokes) if (s.t >= t0) pulse += Math.exp(-(s.t - t0) * 24) * (t0 === 0 ? 1 : 0.8);
      // The channel glows on a moment after the strokes.
      pulse += 0.18 * Math.exp(-s.t * 3.5);
    }
    this.bolt.mesh.visible = s.bolt && pulse > 0.01;
    this.bolt.glow.value = Math.min(1.6, pulse);
    this.bolt.branches.value = s.t < (s.strokes[1] ?? 1) ? 1 : 0.35;
    // Rapid 30 ms downward leader sweep on the opening stroke (skipped under reduced motion).
    this.bolt.leader.value = s.gentle ? 1.25 : Math.min(1.25, (s.t / 0.032) * 1.25);
    if (s.t > 1.8) {
      this.strike = null;
      this.bolt.mesh.visible = false;
      return 0;
    }
    return Math.min(1.2, pulse) * s.flash * (s.gentle ? 0.5 : 1);
  }

  /**
   * Mostly into the sea just off the coast, somewhere the camera can see (the nearest water
   * likeliest); otherwise, or when none is in view, out on the horizon ahead.
   */
  private strikePoint() {
    const cam = this.stage.camera;
    const p = new THREE.Vector3();
    const offshore = Math.random() < 0.6;
    for (let i = 0; offshore && i < 24; i++) {
      const a = Math.random() * Math.PI * 2, r = this.coast + 0.4 + Math.pow(Math.random(), 1.6) * 14;
      p.set(this.centre.x + Math.cos(a) * r, SEA_LEVEL, this.centre.y + Math.sin(a) * r);
      const s = p.clone().project(cam);
      if (Math.abs(s.x) < 0.85 && s.y > -0.6 && s.y < 0.8 && s.z < 1) return p;
    }
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    fwd.setY(0).normalize().applyAxisAngle(THREE.Object3D.DEFAULT_UP, (Math.random() - 0.5) * 0.9);
    const d = 70 + Math.random() * 60;
    return p.set(cam.position.x + fwd.x * d, SEA_LEVEL, cam.position.z + fwd.z * d);
  }

  private bowPlaced = false;

  private grey = new THREE.Color('#8f9aa3');
  private stormGrey = new THREE.Color('#596675');
  private greyNow = new THREE.Color();

  /**
   * Stand the arc in the sky the camera faces, behind the island, with its crown low (~3°)
   * so it shows at the lowest camera tilt players can reach.
   */
  private placeRainbow() {
    const cam = this.stage.camera;
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    fwd.y = 0;
    if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1);
    fwd.normalize();
    const D = 140;
    const crown = Math.tan(THREE.MathUtils.degToRad(3)) * D;
    this.bow.position.set(fwd.x * D, crown - 85, fwd.z * D);
    this.bow.lookAt(0, this.bow.position.y, 0);
    this.bowPlaced = true;
  }

  dispose() {
    this.disposables.forEach((d) => d.dispose());
    this.bolt.dispose();
    this.group.removeFromParent();
  }
}

// The sky dome: three's SkyMesh (Preetham daylight with fbm clouds; Copyright © 2010-2026 three.js
// authors, MIT License, LICENSES/MIT-three.js.txt),
// extended for the island: spherical two-layer cumulus and cirrus clouds drifting with the wind
// and lit by directional sun-shadow marching, twilight afterglow and Belt of Venus, nocturnal
// airglow and Milky Way band, a sculpted gibbous moon with atmospheric corona, horizon mist
// seamless with the fog, storm cloud underbellies, and cloud-crevice sheet lightning.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import {
  Fn,
  float,
  floor,
  fract,
  vec2,
  vec3,
  abs,
  acos,
  add,
  mul,
  clamp,
  cos,
  cross,
  dot,
  exp,
  max,
  min,
  mix,
  modelViewProjection,
  normalize,
  positionWorld,
  pow,
  smoothstep,
  sqrt,
  sub,
  varyingProperty,
  vec4,
  uniform,
  cameraPosition,
  If,
  Loop,
} from 'three/tsl';
import { cloudEvolve, cloudTravel, windDir } from './wind';
import { ultraTier } from '../util/frame';

// three's cloud noise: a sinless hash gradient noise and multi-octave fbm helpers.
const gradient = Fn(([i]: [Node<'vec2'>]) => {
  const p = fract(i.xyx.mul(vec3(0.1031, 0.103, 0.0973))).toVar();
  p.addAssign(dot(p, p.yzx.add(33.33)));
  return fract(p.xx.add(p.yz).mul(p.zy)).mul(2.0).sub(1.0);
});
const noise = Fn(([p]: [Node<'vec2'>]) => {
  const i = floor(p);
  const f = fract(p);
  const u = f.mul(f).mul(f).mul(f.mul(f.mul(6.0).sub(15.0)).add(10.0));
  const a = dot(gradient(i), f);
  const b = dot(gradient(i.add(vec2(1.0, 0.0))), f.sub(vec2(1.0, 0.0)));
  const c2 = dot(gradient(i.add(vec2(0.0, 1.0))), f.sub(vec2(0.0, 1.0)));
  const d = dot(gradient(i.add(vec2(1.0, 1.0))), f.sub(vec2(1.0, 1.0)));
  return mix(mix(a, b, u.x), mix(c2, d, u.x), u.y).mul(1.6);
});
const fbm2 = Fn(([position, drift]: [Node<'vec2'>, Node<'float'>]) => {
  const p = vec2(position).toVar();
  const n0 = noise(p);
  p.mulAssign(2.05);
  p.addAssign(drift);
  return n0.add(noise(p).mul(0.5));
});
const fbm3 = Fn(([position, drift]: [Node<'vec2'>, Node<'float'>]) => {
  const p = vec2(position).toVar();
  const result = float(0.0).toVar();
  const amplitude = float(1.0).toVar();
  Loop(3, () => {
    result.addAssign(amplitude.mul(noise(p)));
    amplitude.mulAssign(0.5);
    p.mulAssign(2.02);
    p.addAssign(drift);
  });
  return result;
});
const fbm = Fn(([position, drift]: [Node<'vec2'>, Node<'float'>]) => {
  const p = vec2(position).toVar();
  const result = float(0.0).toVar();
  const amplitude = float(1.0).toVar();
  Loop(4, () => {
    result.addAssign(amplitude.mul(noise(p)));
    amplitude.mulAssign(0.5);
    p.mulAssign(2.0);
    p.addAssign(drift);
  });
  return result;
});

/** Dual-lobe Henyey-Greenstein phase function (strong forward silver lining + subtle back-scatter). */
const cloudPhase = (cosTheta: Node<'float'>) => {
  const hg = (g: number) => {
    const g2 = g * g;
    return float((1 - g2) / (4 * Math.PI)).div(pow(max(float(1 + g2).sub(cosTheta.mul(2 * g)), 0.02), 1.5));
  };
  return mix(hg(0.78), hg(-0.22), 0.25).mul(2.4).clamp(0.0, 3.6);
};

export class IslandSky extends THREE.Mesh {
  turbidity = uniform(2);
  rayleigh = uniform(1);
  mieCoefficient = uniform(0.005);
  mieDirectionalG = uniform(0.8);
  sunPosition = uniform(new THREE.Vector3());
  cloudScale = uniform(0.0002);
  cloudCoverage = uniform(0.4);
  cloudDensity = uniform(0.4);
  cloudElevation = uniform(0.5);
  showSunDisc = uniform(1);
  /** Towards the moon (normalised), and how much of it shows (0 by day). */
  moonDirection = uniform(new THREE.Vector3(0, 1, 0));
  moonLight = uniform(0);
  /** A lightning flash lighting the clouds (0..~1.2), brightest towards `flashDirection`. */
  flash = uniform(0);
  flashDirection = uniform(new THREE.Vector3(0, 1, 0));
  /** 0..1 overcast and storm intensity (deepens thunderhead underbellies and sky mist). */
  overcast = uniform(0);
  storm = uniform(0);
  /** Fog horizon colour, solar/lunar scatter, so the sky melts into the distant sea mist with no seam. */
  horizonColor = uniform(new THREE.Color(0xbcd6e6));
  horizonSun = uniform(new THREE.Color(1, 0.9, 0.75));
  horizonSunDir = uniform(new THREE.Vector3(0, 1, 0));
  horizonMoonStrength = uniform(0);
  /** 1 on full sky dome (Med/High/Ultra), 0.5 on Low (fast cumulus + horizon), 0 on PMREM bake sky. */
  detail = uniform(1);
  readonly isSkyMesh = true;

  /** Ray distance from the viewer to a spherical cloud shell of altitude `H` above a planet of radius `R`. */
  private shellDist(direction: Node<'vec3'>, H: Node<'float'>) {
    const R = float(22.0);
    const y = direction.y.max(0.0);
    return sqrt(R.mul(R).mul(y).mul(y).add(R.mul(2.0).mul(H)).add(H.mul(H))).sub(R.mul(y));
  }

  private shellUV(direction: Node<'vec3'>, H: Node<'float'>) {
    return direction.xz.mul(this.shellDist(direction, H)).mul(this.cloudScale);
  }

  /**
   * Lightweight 3-octave cloud opacity on the spherical shell for stars, so star shading stays
   * fast without running full directional sun-marching or cirrus wisps.
   */
  cloudAlphaFast(direction: Node<'vec3'>) {
    const H = mix(float(2.2), float(0.72), this.cloudElevation);
    const cloudUV = this.shellUV(direction, H).add(cloudTravel);
    const cloudNoise = fbm3(cloudUV.mul(1000.0), cloudEvolve).mul(0.72).add(0.5).clamp(0.0, 1.0);
    const region = noise(cloudUV.mul(300.0)).mul(0.37).add(0.5);
    const cov = clamp(this.cloudCoverage.add(region.sub(0.5).mul(0.6)), 0.0, 1.0);
    const threshold = sub(1.0, cov);
    const horizonFade = smoothstep(0.0, add(0.025, mul(0.05, this.cloudElevation)), direction.y);
    const depth = max(0.0, cloudNoise.sub(threshold));
    return sub(1.0, exp(depth.mul(this.cloudDensity).mul(-12.0))).mul(horizonFade);
  }

  /**
   * The cumulus cloud layer in a view direction (above the horizon): spherical projection,
   * optional Ultra billowed cauliflower octaves, coverage threshold, mask, thickness and opacity.
   */
  clouds(direction: Node<'vec3'>) {
    const H = mix(float(2.2), float(0.72), this.cloudElevation);
    const tShell = this.shellDist(direction, H);
    const cloudUV = direction.xz.mul(tShell).mul(this.cloudScale).add(cloudTravel).toVar();
    const base = fbm(cloudUV.mul(1000.0), cloudEvolve).toVar();
    // Crisp billowed cauliflower octave (1 - |noise|) sculpts cloud silhouettes on High & Ultra.
    If(this.detail.greaterThan(0.75), () => {
      const p5 = cloudUV.mul(16000.0).add(cloudEvolve.mul(4.0));
      const billow5 = float(1.0).sub(abs(noise(p5))).sub(0.55);
      base.addAssign(billow5.mul(mix(float(0.08), float(0.13), ultraTier)));
    });
    const cloudNoise = base.mul(0.7).add(0.5).clamp(0.0, 1.0).toVar();
    const region = noise(cloudUV.mul(300.0)).mul(0.37).add(0.5);
    const cov = clamp(this.cloudCoverage.add(region.sub(0.5).mul(0.6)), 0.0, 1.0);
    const threshold = sub(1.0, cov).toVar();
    const cloudMask = smoothstep(threshold, threshold.add(0.28), cloudNoise).toVar();
    const horizonFade = smoothstep(0.0, add(0.025, mul(0.055, this.cloudElevation)), direction.y);
    cloudMask.mulAssign(horizonFade);
    const depth = max(0.0, cloudNoise.sub(threshold)).toVar();
    const alpha = sub(1.0, exp(depth.mul(this.cloudDensity).mul(-12.5))).mul(horizonFade).toVar();
    return { cloudUV, cloudNoise, threshold, cloudMask, horizonFade, depth, alpha, tShell };
  }

  constructor() {
    const material = new THREE.NodeMaterial();
    super(new THREE.BoxGeometry(1, 1, 1), material);

    const vSunDirection = varyingProperty('vec3');
    const vSunE = varyingProperty('float');
    const vBetaR = varyingProperty('vec3');
    const vBetaM = varyingProperty('vec3');

    const vertexNode = Fn(() => {
      const e = float(2.718281828459045);
      const totalRayleigh = vec3(5.804542996261093e-6, 1.3562911419845635e-5, 3.0265902468824876e-5);
      const MieConst = vec3(1.8399918514433978e14, 2.7798023919660528e14, 4.0790479543861094e14);
      const cutoffAngle = float(1.6110731556870734);
      const steepness = float(1.5);
      const EE = float(1000.0);
      const sunDirection = normalize(this.sunPosition);
      vSunDirection.assign(sunDirection);
      const angle = sunDirection.y;
      const zenithAngleCos = clamp(angle, -1, 1);
      const sunIntensity = EE.mul(max(0.0, float(1.0).sub(pow(e, cutoffAngle.sub(acos(zenithAngleCos)).div(steepness).negate()))));
      vSunE.assign(sunIntensity);
      // Normalised sun altitude matches Preetham's 400k/450k scale (our sunPosition sits at r = 400).
      const sunfade = float(1.0).sub(clamp(float(1.0).sub(exp(sunDirection.y.mul(0.889))), 0, 1));
      const rayleighCoefficient = this.rayleigh.sub(float(1.0).mul(float(1.0).sub(sunfade)));
      vBetaR.assign(totalRayleigh.mul(rayleighCoefficient));
      const c = float(0.2).mul(this.turbidity).mul(10e-18);
      const totalMie = float(0.434).mul(c).mul(MieConst);
      vBetaM.assign(totalMie.mul(this.mieCoefficient));
      const position = modelViewProjection as unknown as Node<'vec4'>;
      position.z.assign(position.w);
      return position;
    })();

    const colorNode = Fn(() => {
      const direction = normalize(positionWorld.sub(cameraPosition));
      // Pixels below the ocean horizon (covered by water at renderOrder 10) skip Preetham math completely.
      const texColor = vec3(this.horizonColor.r, this.horizonColor.g, this.horizonColor.b).toVar();
      If(direction.y.greaterThan(-0.03), () => {
        const pi = float(3.141592653589793);
        const rayleighZenithLength = float(8.4e3);
        const mieZenithLength = float(1.25e3);
        const sunAngularDiameterCos = float(0.9999566769464484);
        const THREE_OVER_SIXTEENPI = float(0.05968310365946075);
        const ONE_OVER_FOURPI = float(0.07957747154594767);
        const dirY = max(0.0, direction.y);
        const zenithAngle = acos(dirY);
        const inverse = float(1.0).div(cos(zenithAngle).add(float(0.15).mul(pow(float(93.885).sub(zenithAngle.mul(180.0).div(pi)), -1.253))));
        const sR = rayleighZenithLength.mul(inverse);
        const sM = mieZenithLength.mul(inverse);
        // Analytical Chappuis ozone band absorbs muddy yellow-green near twilight horizons and deepens zenith cobalt.
        const betaO3 = vec3(0.65e-6, 1.88e-6, 0.085e-6);
        const Fex = exp(mul(vBetaR, sR).add(mul(vBetaM, sM)).add(mul(betaO3, sR.mul(1.15))).negate());
        const cosTheta = dot(direction, vSunDirection);
        const c = cosTheta.mul(0.5).add(0.5);
        const rPhase = THREE_OVER_SIXTEENPI.mul(float(1.0).add(pow(c, 2.0)));
        const betaRTheta = vBetaR.mul(rPhase);
        const g2 = pow(this.mieDirectionalG, 2.0);
        const inv = float(1.0).div(pow(float(1.0).sub(float(2.0).mul(this.mieDirectionalG).mul(cosTheta)).add(g2), 1.5));
        const mPhase = ONE_OVER_FOURPI.mul(float(1.0).sub(g2)).mul(inv);
        const betaMTheta = vBetaM.mul(mPhase);
        const Lin = pow(vSunE.mul(add(betaRTheta, betaMTheta).div(add(vBetaR, vBetaM))).mul(sub(1.0, Fex)), vec3(1.5));
        Lin.mulAssign(mix(vec3(1.0), pow(vSunE.mul(add(betaRTheta, betaMTheta).div(add(vBetaR, vBetaM))).mul(Fex), vec3(1.0 / 2.0)), clamp(pow(sub(1.0, vSunDirection.y), 5.0), 0.0, 1.0)));
        const L0 = vec3(0.1).mul(Fex);
        const sundisc = clamp(cosTheta.sub(sunAngularDiameterCos).mul(50000.0), 0.0, 1.0).mul(this.showSunDisc);
        const sundiscColor = min(vSunE.mul(Fex), 80.0).mul(760.0).mul(sundisc);

        // ---- Twilight afterglow, Belt of Venus, and nocturnal sky dome ----
        // Preetham collapses to near-black below -2.3°; these analytical bands bridge golden hour
        // through civil/nautical twilight into a deep moonlit indigo sky.
        const twiBell = smoothstep(-0.27, -0.02, vSunDirection.y).mul(smoothstep(0.16, -0.01, vSunDirection.y));
        const sunBelow = smoothstep(0.06, -0.14, vSunDirection.y);
        const twiBand = exp(dirY.negate().mul(mix(float(15.0), float(6.5), sunBelow)));
        const sunAz = pow(max(cosTheta, 0.0), 2.4).mul(0.75).add(0.25);
        const afterglowCol = mix(vec3(0.95, 0.34, 0.12), vec3(0.38, 0.13, 0.24), sunBelow);
        const afterglow = afterglowCol.mul(twiBell).mul(twiBand).mul(sunAz).mul(0.22).mul(this.overcast.mul(0.65).oneMinus());
        // Belt of Venus (soft rose opposition arch above Earth's slate-blue shadow wedge).
        const antiSun = pow(max(cosTheta.negate(), 0.0), 2.0);
        const venusArch = exp(pow(dirY.sub(0.075), 2.0).mul(-240.0)).mul(twiBell).mul(antiSun).mul(this.overcast.mul(0.75).oneMinus());
        const earthShadow = smoothstep(0.055, 0.005, dirY).mul(twiBell).mul(antiSun).mul(0.32);
        // Night zenith indigo -> horizon airglow blue + lunar atmospheric Rayleigh scatter.
        const nightFactor = smoothstep(0.06, -0.18, vSunDirection.y);
        const nightDome = mix(vec3(0.024, 0.042, 0.078), vec3(0.005, 0.010, 0.024), pow(dirY, 0.55)).mul(nightFactor);
        const cosMoon = dot(direction, this.moonDirection);
        const lunarScatter = vec3(0.036, 0.052, 0.095).mul(pow(max(cosMoon, 0.0), 4.0)).mul(this.moonLight).mul(this.overcast.mul(0.5).oneMinus());

        // ---- Moon: orthonormal tangent projection, sculpted maria, gibbous phase, and corona ----
        const moonR = float(0.021);
        const moonColor = vec3(0.0).toVar();
        If(this.moonLight.greaterThan(0.002), () => {
          // Soft lunar aureole + subtle diffraction corona outside the disc.
          const innerHalo = pow(max(cosMoon, 0.0), 900.0).mul(0.085);
          const outerHalo = pow(max(cosMoon, 0.0), 55.0).mul(0.018);
          const coronaDist = acos(clamp(cosMoon, -1, 1)).div(moonR);
          const coronaRing = exp(pow(coronaDist.sub(2.4), 2.0).mul(-1.6)).mul(0.022);
          const coronaCol = mix(vec3(0.55, 0.65, 0.90), vec3(0.88, 0.78, 0.62), smoothstep(1.6, 3.0, coronaDist));
          moonColor.assign(vec3(0.62, 0.70, 0.95).mul(innerHalo.add(outerHalo)).add(coronaCol.mul(coronaRing)));
          If(cosMoon.greaterThan(0.9985), () => {
            const fromCentre = coronaDist;
            const disc = smoothstep(1.0, 0.93, fromCentre);
            // Orthonormal basis on the lunar disc so surface features never distort with azimuth.
            const moonRight = normalize(cross(vec3(0.0, 1.0, 0.0), this.moonDirection));
            const moonUp = cross(this.moonDirection, moonRight);
            const off = direction.sub(this.moonDirection).div(moonR);
            const discUV = vec2(dot(off, moonRight), dot(off, moonUp));
            const r2 = dot(discUV, discUV).clamp(0.0, 1.0);
            const nz = sqrt(max(0.0, float(1.0).sub(r2)));
            const moonN = normalize(vec3(discUV.x, discUV.y, nz));
            // Gently gibbous illumination (~88% lit) so the moon reads as a lit sphere, not a flat sticker.
            const gibbous = clamp(dot(moonN, normalize(vec3(0.32, 0.18, 0.93))).mul(0.65).add(0.48), 0.25, 1.0);
            const limb = mix(float(0.68), float(1.0), pow(nz, 0.45));
            const mariaN = fbm3(discUV.mul(2.8).add(vec2(1.4, -0.7)), float(0.0));
            const maria = smoothstep(-0.08, 0.52, mariaN).mul(0.34);
            const highlands = noise(discUV.mul(8.5)).mul(0.05);
            const surface = float(1.0).sub(maria).add(highlands).clamp(0.55, 1.08);
            moonColor.addAssign(vec3(1.0, 0.97, 0.91).mul(disc.mul(limb).mul(gibbous).mul(surface).mul(1.38)));
          });
          moonColor.mulAssign(this.moonLight);
        });

        texColor.assign(
          add(Lin, L0)
            .mul(0.04)
            .add(nightDome)
            .add(lunarScatter)
            .add(afterglow)
            .add(vec3(0.36, 0.19, 0.28).mul(venusArch).mul(0.24))
            .mul(float(1.0).sub(earthShadow))
            .add(sundiscColor)
            .add(moonColor)
            .add(vec3(0.0, 0.0003, 0.00075)),
        );

        // ---- Milky Way band (night only, full sky dome only: 0ms by day and on Low/PMREM) ----
        If(vSunDirection.y.lessThan(0.02).and(direction.y.greaterThan(0.01)).and(this.detail.greaterThan(0.75)), () => {
          const mwVis = smoothstep(0.01, -0.14, vSunDirection.y).mul(this.overcast.mul(0.85).oneMinus());
          // Tilted galactic frame sweeping obliquely across the island's night sky.
          const galY = dot(direction, normalize(vec3(0.52, 0.62, -0.58)));
          const galX = dot(direction, normalize(vec3(0.76, -0.12, 0.64)));
          const band = exp(galY.mul(galY).mul(-16.0));
          const starCloud = fbm3(vec2(galX.mul(4.2), galY.mul(6.5)), float(0.0)).mul(0.5).add(0.5).clamp(0.0, 1.0);
          // Dark dust lane (Great Rift) threading through the luminous core.
          const rift = smoothstep(0.02, 0.14, abs(galY.add(noise(vec2(galX.mul(5.5), 1.3)).mul(0.045))));
          const dust = mix(float(0.32), float(1.0), rift);
          const moonWash = float(1.0).sub(pow(max(cosMoon, 0.0), 3.0).mul(0.78).mul(this.moonLight));
          const horExt = smoothstep(0.02, 0.26, dirY);
          const coreWarmth = smoothstep(-0.3, 0.65, galX);
          const mwCol = mix(vec3(0.16, 0.22, 0.36), vec3(0.30, 0.27, 0.24), coreWarmth);
          texColor.addAssign(mwCol.mul(band).mul(starCloud.mul(0.75).add(0.25)).mul(dust).mul(horExt).mul(moonWash).mul(mwVis).mul(0.055));
        });

        // ---- High-altitude wispy cirrus layer (full sky dome, catches alpenglow down to -7°) ----
        If(direction.y.greaterThan(0.015).and(this.detail.greaterThan(0.75)), () => {
          const cirrusUV = this.shellUV(direction, float(4.2)).add(cloudTravel.mul(0.42));
          // Stretch 3.2:1 along the wind vector and gently domain-warp for feathery streaks.
          const along = dot(cirrusUV, windDir);
          const across = cirrusUV.x.mul(windDir.y.negate()).add(cirrusUV.y.mul(windDir.x));
          const stretched = vec2(along.mul(360.0), across.mul(1150.0));
          const warp = noise(stretched.mul(0.45).add(vec2(cloudEvolve.mul(0.25), 0.0)));
          const cNoise = fbm2(stretched.add(vec2(warp.mul(0.85), warp.mul(0.35))), cloudEvolve.mul(0.35));
          const cirrusMask = smoothstep(0.32, 0.92, cNoise.mul(0.55).add(0.45));
          const cirrusHor = smoothstep(0.015, 0.16, dirY);
          const cirrusAlpha = cirrusMask.mul(cirrusHor).mul(mix(float(0.30), float(0.14), this.overcast));
          // High cirrus stays sunlit deep into twilight (alpenglow).
          const highSun = smoothstep(-0.13, 0.16, vSunDirection.y);
          const alpen = smoothstep(0.14, -0.07, vSunDirection.y).mul(smoothstep(-0.15, -0.02, vSunDirection.y));
          const cirrusSun = vSunE.mul(Fex).mul(0.011).add(vec3(0.42, 0.16, 0.12).mul(alpen));
          const cirrusCol = cirrusSun.mul(highSun.add(alpen.mul(0.8))).add(vec3(0.016, 0.024, 0.044).mul(this.moonLight.add(0.25)));
          texColor.assign(mix(texColor, cirrusCol, cirrusAlpha));
        });

        // ---- Volumetric-feel cumulus layer with 3D parallax crown relief, sun-shadow march & multi-scattering ----
        If(direction.y.greaterThan(0.0).and(this.cloudCoverage.greaterThan(0.0)), () => {
          const { cloudUV, cloudMask, threshold, depth, alpha, tShell } = this.clouds(direction);
          // Allow sunlit cloud flanks & undersides to blaze into twilight (-5°) before cooling to night.
          const sunElev = vSunDirection.y;
          const dayFactor = smoothstep(-0.10, 0.22, sunElev);
          const twilightWarm = smoothstep(0.16, -0.02, sunElev).mul(smoothstep(-0.12, -0.01, sunElev));
          const sunColor = vSunE.mul(Fex).mul(0.22).mul(0.04).add(vec3(0.68, 0.24, 0.10).mul(twilightWarm).mul(this.overcast.mul(0.55).oneMinus())).toVar();
          const skyAmbient = Lin.mul(0.04).add(nightDome.mul(0.65)).add(vec3(0.0, 0.0003, 0.00075)).toVar();

          // Directional sun-shadow march + parallax upper-crown thickness on Med/High/Ultra.
          const sunOpt = depth.mul(1.2).toVar();
          const crownBoost = float(0.0).toVar();
          If(this.detail.greaterThan(0.75).and(alpha.greaterThan(0.005)), () => {
            const sunStep = vSunDirection.xz.div(max(sunElev.abs(), 0.24)).mul(this.cloudScale);
            const march2 = (dist: number, weight: number) => {
              const sampleUV = cloudUV.add(sunStep.mul(dist));
              const sn = fbm2(sampleUV.mul(1000.0), cloudEvolve).mul(0.68).add(0.5).clamp(0.0, 1.0);
              return max(0.0, sn.sub(threshold)).mul(weight);
            };
            sunOpt.assign(march2(0.15, 0.85).add(march2(0.42, 1.15)));
            // Subtle 3D view-parallax top extrusion reveals bright cumulus crowns above shaded flat bases.
            const topUV = cloudUV.add(direction.xz.mul(this.cloudScale.mul(0.26)));
            const topN = fbm2(topUV.mul(1000.0), cloudEvolve.mul(1.04)).mul(0.68).add(0.5).clamp(0.0, 1.0);
            const topDepth = max(0.0, topN.sub(threshold));
            crownBoost.assign(smoothstep(-0.08, 0.22, depth.sub(topDepth)).mul(0.24));
            If(ultraTier.greaterThan(0.5), () => {
              const farUV = cloudUV.add(sunStep.mul(1.05));
              const farN = noise(farUV.mul(1000.0).add(cloudEvolve)).mul(0.68).add(0.5).clamp(0.0, 1.0);
              sunOpt.addAssign(max(0.0, farN.sub(threshold)).mul(0.95));
              sunOpt.mulAssign(0.76);
            });
          });

          const beer = exp(depth.mul(-4.2)).toVar();
          // Schneider two-octave multi-scattering keeps thick cumulus interiors luminous and velvety.
          const opt = sunOpt.mul(this.cloudDensity.mul(3.4).add(1.6));
          const sunTrans = max(exp(opt.negate()), exp(opt.mul(-0.26)).mul(0.36));
          const powder = sub(1.0, exp(depth.mul(-8.5)));
          const directLit = mix(float(0.28), float(1.08), sunTrans.mul(mix(float(0.65), float(1.32), powder)).add(crownBoost).clamp(0.0, 1.0));
          const phase = cloudPhase(cosTheta);
          const edge = cloudMask.mul(sub(1.0, cloudMask)).mul(4.0);
          const thinRim = exp(depth.mul(-3.2)).mul(edge.add(0.22));

          // Base shading + cool azure-slate cumulus shadow depth + silver lining + warm horizon bounce.
          const underBounce = mix(this.horizonColor.mul(0.28), vec3(0.48, 0.22, 0.14), twilightWarm).mul(float(1.0).sub(beer)).mul(0.22);
          const shadedBelly = skyAmbient.mul(mix(vec3(0.76, 0.85, 1.04), vec3(0.62, 0.65, 0.72), this.storm));
          const cloudColor = mix(shadedBelly, skyAmbient, sunTrans).add(sunColor.mul(directLit)).add(underBounce).toVar();
          cloudColor.addAssign(sunColor.mul(phase).mul(thinRim).mul(0.32));
          // Twilight underlighting catches golden-rose on cloud bottoms while tops stay deep violet-blue.
          cloudColor.addAssign(vec3(0.55, 0.18, 0.12).mul(twilightWarm).mul(powder).mul(dirY.mul(3.5).clamp(0.0, 1.0).oneMinus().mul(0.55).add(0.35)).mul(this.overcast.mul(0.65).oneMinus()).mul(0.32));
          cloudColor.mulAssign(dayFactor.max(0.04));
          // Soft highlight compression keeps silver-lined cloud rims luminous without hard RGB clipping.
          const cloudPeak = max(cloudColor.r, max(cloudColor.g, cloudColor.b));
          cloudColor.assign(cloudColor.div(cloudPeak.mul(0.28).add(1.0)));

          // Brooding storm underbelly on thick clouds.
          const stormBelly = mix(vec3(0.055, 0.068, 0.095), vec3(0.008, 0.012, 0.022), nightFactor);
          cloudColor.assign(mix(cloudColor, stormBelly, this.storm.mul(float(1.0).sub(beer)).mul(0.68)));

          texColor.subAssign(L0.mul(0.04).add(sundiscColor).add(moonColor).mul(alpha));
          // Distance-bounded cloud aerial transmittance (rather than full-atmosphere space Fex) keeps
          // distant golden-hour clouds creamy and luminous as they soften into horizon haze.
          const cloudHaze = exp(tShell.negate().mul(mix(float(0.065), float(0.14), this.overcast)));
          const cloudAerial = mix(texColor, cloudColor, cloudHaze);
          texColor.assign(mix(texColor, cloudAerial, alpha));

          // Nocturnal moonlight silvering + thin-cloud lunar corona boost + internal crevice sheet lightning.
          const low = smoothstep(0.02, 0.18, direction.y);
          const moonSilver = pow(max(cosMoon, 0.0), 14.0).mul(edge.add(0.35));
          const moonCorona = pow(max(cosMoon, 0.0), 48.0).mul(thinRim).mul(1.8);
          const moonlit = vec3(0.022, 0.028, 0.048).mul(directLit.mul(0.55).add(0.35).add(moonSilver.mul(2.2)).add(moonCorona)).mul(this.moonLight);
          const toFlash = max(dot(direction, this.flashDirection), 0.0);
          // Thick thunderheads silhouette dark against electric-blue crevices lit behind them.
          const crevice = pow(beer, 1.45).mul(0.78).add(edge.mul(0.68));
          const flashLit = vec3(0.64, 0.72, 1.0).mul(pow(toFlash, 5.0).mul(0.82).add(0.18).mul(this.flash)).mul(crevice);
          texColor.addAssign(moonlit.add(flashLit).mul(alpha).mul(low));
        });

        // ---- Unified directional horizon mist (exact match with stage.fogColorAt across all visible tiers) ----
        If(this.detail.greaterThan(0.25), () => {
          const hs = max(dot(direction, this.horizonSunDir), 0.0);
          const hGlow = pow(hs, 32.0).mul(0.42).add(pow(hs, 8.0).mul(0.52)).add(pow(hs, 2.0).mul(0.16)).clamp(0.0, 1.0);
          const horCol = mix(this.horizonColor, this.horizonSun, hGlow).toVar();
          If(this.horizonMoonStrength.greaterThan(0.005), () => {
            const hm = max(dot(direction, this.moonDirection), 0.0);
            const moonHaze = pow(hm, 6.0).mul(0.24).mul(this.horizonMoonStrength);
            horCol.assign(mix(horCol, vec3(0.32, 0.42, 0.68), moonHaze));
          });
          const mistBand = exp(dirY.negate().mul(mix(float(26.0), float(9.5), this.overcast))).mul(0.92);
          const belowHor = smoothstep(0.015, -0.02, direction.y);
          texColor.assign(mix(texColor, horCol, max(mistBand, belowHor)));
        });
      });

      // On the PMREM environment bake sky (detail < 0.25): add a smooth clamped solar aureole so
      // brass, iron, windows, ceramic dice and glossy eyes catch a real warm sun reflection without
      // fireflies, and paint the lower hemisphere with warm sunlit island bounce grading to coastal
      // sea near the horizon so underside shadows stay warm and naturalistic.
      If(this.detail.lessThan(0.25), () => {
        const dayK = smoothstep(-0.04, 0.14, vSunDirection.y);
        const sunAureole = pow(max(dot(direction, vSunDirection), 0.0), 36.0).mul(2.4).mul(dayK).mul(this.overcast.mul(0.7).oneMinus());
        const sunWarm = mix(vec3(1.0, 0.62, 0.34), vec3(1.0, 0.96, 0.88), smoothstep(0.02, 0.35, vSunDirection.y));
        texColor.assign(min(texColor.add(sunWarm.mul(sunAureole)), vec3(4.2)));
        const lowerK = smoothstep(0.02, -0.38, direction.y);
        const downK = smoothstep(-0.08, -0.65, direction.y);
        const nightK = smoothstep(0.06, -0.18, vSunDirection.y);
        const coastTint = vec3(this.horizonColor.r, this.horizonColor.g, this.horizonColor.b).mul(vec3(0.26, 0.36, 0.42));
        const islandWarm = vec3(0.26, 0.24, 0.14);
        const dayBounce = mix(coastTint, islandWarm, downK).mul(this.overcast.mul(0.35).oneMinus());
        const seaBounce = mix(dayBounce, vec3(0.012, 0.018, 0.032), nightK);
        texColor.assign(mix(texColor, seaBounce, lowerK));
      });

      return vec4(texColor, 1.0);
    })();

    material.side = THREE.BackSide;
    material.depthWrite = false;
    material.fog = false;
    material.vertexNode = vertexNode;
    material.colorNode = colorNode;
  }
}

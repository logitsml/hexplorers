// What kind of frame the stage is drawing, for passes that run inside it and may skip work.

import { renderGroup, uniform } from 'three/tsl';

/** 1 on the Ultra quality preset, 0 otherwise: lets shaders branch into extra Ultra detail without compiling extra material variants. */
export const ultraTier = uniform(0).setGroup(renderGroup);

export const frameState = {
  /** A dry frame of a precompile (Stage.dryRun): nothing is drawn, every pass must run once. */
  dry: false,
  /** Counts frames actually drawn. */
  frame: 0,
  /** The current preset asks for the sea's low tier (set by the stage; see Ocean.setMirror). */
  seaLow: false,
  /** The current preset is Ultra (set by the stage alongside ultraTier). */
  ultra: false,
};

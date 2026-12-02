// Config: the parameter set the bot races with. Chosen on the dev window with tools/sweep.ts for a
// wide profitable plateau rather than the single best point (see README, "How the parameters were
// picked").

import { DEFAULT_PARAMS, type Params } from './strategy.ts';
import { DEFAULT_RISK, type RiskParams } from './risk.ts';

export const PARAMS: Params = {
  ...DEFAULT_PARAMS,
  fastSpan: 30,
  slowSpan: 120,
  volSpan: 120,
  breakoutBars: 180,
  hurdleMult: 1.5,
  trailSigma: 1.5,
  minTrailBps: 30,
  cooldownBars: 60,
};

export const RISK: RiskParams = { ...DEFAULT_RISK };

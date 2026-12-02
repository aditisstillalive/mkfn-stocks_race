// Config: the parameter set the bot races with. Chosen with tools/robust.ts: profitable on the dev
// window (the gate), guardrails met on every stress day, and the best mean net PnL over 30
// hour-shuffled and mirrored copies of the dev day (see README, "How the parameters were picked").

import { DEFAULT_PARAMS, type Params } from './strategy.ts';
import { DEFAULT_RISK, type RiskParams } from './risk.ts';

export const PARAMS: Params = {
  ...DEFAULT_PARAMS,
  fastSpan: 30,
  slowSpan: 240,
  volSpan: 120,
  breakoutBars: 240,
  hurdleMult: 2.5,
  trailSigma: 1,
  minTrailBps: 30,
  maxWeightBps: 2000,
  cooldownBars: 60,
};

export const RISK: RiskParams = { ...DEFAULT_RISK };

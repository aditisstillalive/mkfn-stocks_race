// mkfn-stocks_race: a cost-aware trend follower for the make.fun xStocks race (NVDAX, QQQX, SPYX,
// TSLAX against USDC, one-minute bars, long only).
//
// Entry point the grader runs as `node /bot/main.ts`. The SDK shim (vendor/makefun-bars.ts, a
// byte-for-byte copy of the kit's) speaks the agent-fun/bars-replay/v1 protocol; everything the bot
// decides lives in src/:
//   src/indicators.ts  EMAs, EW variance, rolling highs
//   src/strategy.ts    entry/exit rules: trend + breakout + cost hurdle, trailing and hard stops
//   src/risk.ts        drawdown guard (flatten and stand aside) and the 20-trade guardrail floor
//   src/engine.ts      fills in, intents through risk, orders sized against cash, caps and depth
//   src/config.ts      the one parameter set the bot runs with
// Diagnostics go to stderr only; stdout carries the protocol replies.

import { runBars } from './vendor/makefun-bars.ts';
import { Engine } from './src/engine.ts';
import { PARAMS, RISK } from './src/config.ts';

const engine = new Engine(PARAMS, RISK);

const { state } = await runBars({
  onBatch(st, batch) {
    return engine.onBatch(st, batch.t, batch.bars, batch.fills);
  },
});

process.stderr.write(`mkfn-stocks_race done: equity ${state.equity} trades ${engine.floor.filled} ${JSON.stringify(engine.stats)}\n`);

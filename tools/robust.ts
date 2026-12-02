// Robust sweep: scores parameter sets on the dev day AND on the 30 hour-shuffled (and mirrored)
// days tools/stress.ts builds, so a set is chosen for how it does on days it was not tuned on.
// Keeps only sets that are profitable on the dev day (the dev gate) and meet the guardrails
// everywhere; ranks them by mean net PnL over the shuffled days.
//
//   node tools/robust.ts <dataset-dir> [top=15]

import { loadDataset, run } from './backtest.ts';
import { buildVariants } from './stress.ts';
import { PARAMS, RISK } from '../src/config.ts';
import type { Params } from '../src/strategy.ts';

const GRID: Partial<Record<keyof Params, number[]>> = {
  hurdleMult: [1.5, 2, 2.5, 3],
  maxWeightBps: [2000, 3000, 4000],
  trailSigma: [1, 1.5, 2.5],
  breakoutBars: [120, 180, 240],
  slowSpan: [120, 240],
};

const ds = loadDataset(process.argv[2]);
const top = Number(process.argv[3] ?? 15);
const days = buildVariants(ds).filter(([n]) => n.startsWith('shuffle'));
const keys = Object.keys(GRID) as (keyof Params)[];
let combos: Params[] = [{ ...PARAMS }];
for (const k of keys) combos = combos.flatMap((p) => GRID[k]!.map((v) => ({ ...p, [k]: v })));

const rows = [];
for (const p of combos) {
  const dev = run(ds, p, RISK);
  if (dev.pnl <= 0 || dev.trades < 20) continue;
  const pnls: number[] = [];
  let worstDd = dev.maxDd;
  let ok = true;
  for (const [, d] of days) {
    const r = run(d, p, RISK);
    pnls.push(r.pnl);
    worstDd = Math.max(worstDd, r.maxDd);
    if (r.trades < 20 || r.maxDd > 0.25) ok = false;
  }
  if (!ok) continue;
  pnls.sort((a, b) => a - b);
  const mean = pnls.reduce((a, b) => a + b, 0) / pnls.length;
  rows.push({ p, dev: dev.pnl, mean, worst: pnls[0], best: pnls[pnls.length - 1], worstDd });
}
rows.sort((a, b) => b.mean - a.mean);
console.log(`${combos.length} sets; ${rows.length} pass the dev gate and the guardrails on every shuffled day`);
for (const r of rows.slice(0, top)) {
  const desc = keys.map((k) => `${k}=${r.p[k]}`).join(' ');
  console.log(`mean ${r.mean.toFixed(2)} worst ${r.worst.toFixed(2)} best ${r.best.toFixed(2)} dev ${r.dev.toFixed(2)} dd ${(100 * r.worstDd).toFixed(2)}% | ${desc}`);
}

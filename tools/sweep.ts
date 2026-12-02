// Sweep: grid search over the strategy's parameters on a dataset, scored for robustness.
// For each grid point it records net PnL at 1x and 2x fees; a point's plateau score is the worst
// net PnL among itself and its grid neighbours (one step on one axis), so a lone spike ranks low.
//
//   node tools/sweep.ts <dataset-dir> [top=15]

import { loadDataset, run } from './backtest.ts';
import { PARAMS, RISK } from '../src/config.ts';
import type { Params } from '../src/strategy.ts';

const GRID: Partial<Record<keyof Params, number[]>> = {
  fastSpan: [15, 20, 30],
  slowSpan: [90, 120, 180],
  breakoutBars: [90, 120, 180],
  hurdleMult: [1, 1.25, 1.5],
  trailSigma: [1, 1.5, 2],
  minTrailBps: [30, 45],
  volSpan: [60, 120, 240],
};

const ds = loadDataset(process.argv[2]);
const top = Number(process.argv[3] ?? 15);
const keys = Object.keys(GRID) as (keyof Params)[];
const sizes = keys.map((k) => GRID[k]!.length);
const total = sizes.reduce((a, b) => a * b, 1);
const pnl = new Float64Array(total);
const pnl2 = new Float64Array(total);
const trades = new Int32Array(total);
const dd = new Float64Array(total);

function decode(i: number): number[] {
  const idx: number[] = [];
  for (const n of sizes) {
    idx.push(i % n);
    i = Math.floor(i / n);
  }
  return idx;
}
function encode(idx: number[]): number {
  let i = 0;
  for (let k = sizes.length - 1; k >= 0; k--) i = i * sizes[k] + idx[k];
  return i;
}
function params(idx: number[]): Params {
  const p = { ...PARAMS };
  keys.forEach((k, j) => ((p as unknown as Record<string, number>)[k] = GRID[k]![idx[j]]));
  return p;
}

for (let i = 0; i < total; i++) {
  const p = params(decode(i));
  const r = run(ds, p, RISK);
  pnl[i] = r.pnl;
  trades[i] = r.trades;
  dd[i] = r.maxDd;
  pnl2[i] = run(ds, p, RISK, 2n).pnl;
}

const rows = [];
for (let i = 0; i < total; i++) {
  const idx = decode(i);
  let worst = pnl[i];
  for (let k = 0; k < sizes.length; k++) {
    for (const d of [-1, 1]) {
      const j = idx[k] + d;
      if (j < 0 || j >= sizes[k]) continue;
      const n = idx.slice();
      n[k] = j;
      worst = Math.min(worst, pnl[encode(n)]);
    }
  }
  rows.push({ i, worst, pnl: pnl[i], pnl2: pnl2[i], trades: trades[i], dd: dd[i] });
}
const positive = rows.filter((r) => r.pnl > 0).length;
console.log(`grid ${total} points; profitable on this window: ${positive} (${((100 * positive) / total).toFixed(1)}%)`);
rows.sort((a, b) => b.worst - a.worst);
for (const r of rows.slice(0, top)) {
  const idx = decode(r.i);
  const desc = keys.map((k, j) => `${k}=${GRID[k]![idx[j]]}`).join(' ');
  console.log(`worst ${r.worst.toFixed(2)} pnl ${r.pnl.toFixed(2)} 2x ${r.pnl2.toFixed(2)} trades ${r.trades} dd ${(100 * r.dd).toFixed(2)}% | ${desc}`);
}

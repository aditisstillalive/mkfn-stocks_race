// Stress: runs the bot on transformed copies of a dataset to see how it behaves on days it was not
// tuned on, and checks the guardrails (>= 20 filled trades, max drawdown <= 25%) on every one.
//
// Variants (all deterministic, seeded):
//   base          the dataset as it is
//   mirror        every log return negated: the same day, falling where it rose
//   reverse       the day played backwards
//   vol x2        every log return doubled: a day twice as volatile
//   drift ±1%     a steady ±1% a day added to every symbol
//   noise 3bp     independent 3 bp noise on every open and close
//   shuffle k     hour blocks reordered (all symbols together, so cross-correlation stays)
//   gaps 2%       2% of each symbol's bars removed (the most a graded window may miss)
//   reject 20%    one order in five refused at the fill
//   SPYX outage   the probe symbol silent right after a probe buy (60 bars, or to the end)
//
//   node tools/stress.ts <dataset-dir>

import { loadDataset, run, SYMBOLS, type Dataset } from './backtest.ts';
import { PARAMS, RISK } from '../src/config.ts';

type RawBar = NonNullable<ReturnType<Dataset['get']>> extends Map<string, infer B> ? B : never;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rnd: () => number): number {
  return Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());
}

/** Per symbol, bars in time order as [open-from-prev-close, close-from-open] log returns. */
interface Path { times: number[]; first: number; legs: [number, number][]; raw: RawBar[] }

function paths(ds: Dataset): Map<string, Path> {
  const out = new Map<string, Path>();
  for (const s of SYMBOLS) {
    const raw: RawBar[] = [];
    const times: number[] = [];
    for (const [t, m] of ds) {
      const b = m.get(s);
      if (b !== undefined) {
        raw.push(b);
        times.push(t);
      }
    }
    const legs: [number, number][] = [];
    let prev = Number(raw[0].o);
    for (const b of raw) {
      legs.push([Math.log(Number(b.o) / prev), Math.log(Number(b.c) / Number(b.o))]);
      prev = Number(b.c);
    }
    out.set(s, { times, first: Number(raw[0].o), legs, raw });
  }
  return out;
}

function rebuild(ps: Map<string, Path>, legsOf: (s: string, p: Path) => [number, number][]): Dataset {
  const ds: Dataset = new Map();
  for (const [s, p] of ps) {
    const legs = legsOf(s, p);
    let px = p.first;
    legs.forEach(([ro, rc], i) => {
      const o = px * Math.exp(ro);
      const c = o * Math.exp(rc);
      px = c;
      const src = p.raw[i];
      const t = p.times[i];
      let m = ds.get(t);
      if (m === undefined) ds.set(t, (m = new Map()));
      m.set(s, { ...src, o: String(Math.round(o)), c: String(Math.round(c)) });
    });
  }
  return new Map([...ds.entries()].sort((a, b) => a[0] - b[0]));
}

function shuffleHours(ps: Map<string, Path>, seed: number): Dataset {
  const n = ps.get(SYMBOLS[0])!.legs.length;
  const blocks = Math.ceil(n / 60);
  const order = [...Array(blocks).keys()];
  const rnd = mulberry32(seed);
  for (let i = blocks - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return rebuild(ps, (_s, p) => {
    const out: [number, number][] = [];
    for (const b of order) out.push(...p.legs.slice(b * 60, b * 60 + 60));
    return out.slice(0, p.legs.length);
  });
}

function dropBars(ds: Dataset, rate: number, seed: number): Dataset {
  const rnd = mulberry32(seed);
  const out: Dataset = new Map();
  let i = 0;
  for (const [t, m] of ds) {
    const n = new Map(m);
    // Never drop the first bars: the harness needs each symbol seen before it is traded.
    if (i++ > 5) for (const s of SYMBOLS) if (rnd() < rate) n.delete(s);
    if (n.size > 0) out.set(t, n);
  }
  return out;
}

/** Remove one symbol's bars for bar indices [from, to): an outage of its pool. */
function outage(ds: Dataset, symbol: string, from: number, to: number): Dataset {
  const out: Dataset = new Map();
  let i = 0;
  for (const [t, m] of ds) {
    const n = new Map(m);
    if (i >= from && i < to) n.delete(symbol);
    i++;
    if (n.size > 0) out.set(t, n);
  }
  return out;
}

export function buildVariants(ds: Dataset): [string, Dataset, number][] {
const ps = paths(ds);
const variants: [string, Dataset, number][] = [
  ['base', ds, 0],
  ['mirror', rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [-a, -b])), 0],
  ['reverse', rebuild(ps, (_s, p) => p.legs.slice().reverse().map(([a, b]) => [-b, -a])), 0],
  ['vol x2', rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [2 * a, 2 * b])), 0],
  ['vol x2 mirror', rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [-2 * a, -2 * b])), 0],
  ['drift +1%/day', rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [a, b + 0.01 / 1440])), 0],
  ['drift -1%/day', rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [a, b - 0.01 / 1440])), 0],
  ['noise 3bp', (() => { const rnd = mulberry32(7); return rebuild(ps, (_s, p) => p.legs.map(([a, b]) => [a + 3e-4 * gauss(rnd), b + 3e-4 * gauss(rnd)])); })(), 0],
  ['gaps 2%', dropBars(ds, 0.019, 11), 0],
  ['reject 20%', ds, 0.2],
  ['gaps 2% + reject 20%', dropBars(ds, 0.019, 12), 0.2],
  // The probe symbol (SPYX) goes silent the bar after a probe buy fills on the dev day (bar 799):
  // probes must move on to another symbol and sell the stranded one when it returns (or at the end).
  ['SPYX outage 60 bars', outage(ds, 'SPYX', 800, 860), 0],
  ['SPYX outage to end', outage(ds, 'SPYX', 800, 1440), 0],
];
for (let k = 1; k <= 20; k++) variants.push([`shuffle ${k}`, shuffleHours(ps, k), 0]);
for (let k = 1; k <= 10; k++) variants.push([`shuffle ${k} mirror`, rebuild(paths(shuffleHours(ps, 100 + k)), (_s, p) => p.legs.map(([a, b]) => [-a, -b])), 0]);
return variants;
}

function main(): void {
const variants = buildVariants(loadDataset(process.argv[2]));
let fails = 0;
const shuffled: number[] = [];
console.log('variant                  net PnL  trades  maxDD   entries halts rejected');
for (const [name, d, rej] of variants) {
  const r = run(d, PARAMS, RISK, 1n, rej);
  const ok = r.trades >= 20 && r.maxDd <= 0.25;
  if (!ok) fails++;
  if (name.startsWith('shuffle')) shuffled.push(r.pnl);
  console.log(`${name.padEnd(22)} ${r.pnl.toFixed(2).padStart(9)} ${String(r.trades).padStart(7)} ${(100 * r.maxDd).toFixed(2).padStart(6)}% ${String(r.stats.entries).padStart(8)} ${String(r.stats.halts).padStart(5)} ${String(r.stats.rejected).padStart(8)}${ok ? '' : '  GUARDRAIL MISSED'}`);
}
shuffled.sort((a, b) => a - b);
const mean = shuffled.reduce((a, b) => a + b, 0) / shuffled.length;
console.log(`shuffles: mean ${mean.toFixed(2)}, worst ${shuffled[0].toFixed(2)}, best ${shuffled[shuffled.length - 1].toFixed(2)}, profitable ${shuffled.filter((x) => x > 0).length}/${shuffled.length}`);
console.log(fails === 0 ? 'guardrails met on every variant' : `${fails} variant(s) missed a guardrail`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();

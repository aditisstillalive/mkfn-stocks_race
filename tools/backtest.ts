// Backtest: replays a bars dataset through the bot's Engine with the harness's fill model
// (fill at the next bar's open, 10 bps fee, 5 bps slippage, constant-product impact against the
// open depth, integer math) so parameter sweeps run in milliseconds. The kit's grade-local is the
// reference; this mirrors it closely enough to rank parameter sets (checked against it in README).
//
//   node tools/backtest.ts <dataset-dir> ['{"fastSpan":30}'] ['{"haltBps":200}']

import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { Engine, type BarIn, type FillIn, type OrderOut, type View } from '../src/engine.ts';
import type { Params } from '../src/strategy.ts';
import type { RiskParams } from '../src/risk.ts';
import { PARAMS, RISK } from '../src/config.ts';

export const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const BPS = 10_000n;
const FEE = 10n;
const SLIP = 5n;
// price is USDC raw (1e-6) per 1e8 raw token units; qty in raw token units.
const QTY_SCALE = 100_000_000n;

interface RawBar { t: number; o: string; c: string; o_depth: string[]; c_depth: string[] }
export type Dataset = Map<number, Map<string, RawBar>>;

export function loadDataset(dir: string): Dataset {
  const byT: Dataset = new Map();
  for (const s of SYMBOLS) {
    const text = gunzipSync(readFileSync(`${dir}/bars/${s}.ndjson.gz`)).toString('utf8');
    for (const line of text.split('\n')) {
      if (line === '') continue;
      const b = JSON.parse(line) as RawBar;
      let m = byT.get(b.t);
      if (m === undefined) byT.set(b.t, (m = new Map()));
      m.set(s, b);
    }
  }
  return new Map([...byT.entries()].sort((a, b) => a[0] - b[0]));
}

export interface Result {
  pnl: number;
  trades: number;
  maxDd: number;
  fees: number;
  stats: Engine['stats'];
  equity: number[];
  log: { t: number; symbol: string; side: string; price: number; quote: number; client_id: string }[];
}

/** Constant-product price factor for `a` quote units against depth D: 1 + a/D, as a fraction. */
function impact(a: bigint, d: bigint): [bigint, bigint] {
  return [d + a, d];
}

export function run(ds: Dataset, p: Params, r: RiskParams, feeMult = 1n, rejectRate = 0): Result {
  const engine = new Engine(p, r);
  let orderNo = 0;
  const fee = FEE * feeMult;
  let cash = 1_000_000_000n;
  const positions = new Map<string, { qty: bigint; cost: bigint }>();
  const last = new Map<string, RawBar>();
  const times = [...ds.keys()];
  const value = (s: string, q: bigint, px?: bigint): bigint => (q * (px ?? BigInt(last.get(s)!.c))) / QTY_SCALE;
  const equityNow = (): bigint => {
    let e = cash;
    for (const [s, pos] of positions) e += value(s, pos.qty);
    return e;
  };
  let pending: OrderOut[] = [];
  let peak = 1_000_000_000n;
  let maxDd = 0;
  let trades = 0;
  let fees = 0n;
  const eq: number[] = [];
  const log: Result['log'] = [];
  const view = {
    hello: {
      symbols: SYMBOLS.map((symbol) => ({ symbol })),
      caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 5000 },
      fees: { min_notional_quote_units: '1000000' },
      first_close_ms: times[0],
    },
    cash,
    equity: cash,
    positions,
    warmingUp: false,
    value: (s: string, q: bigint) => value(s, q),
  };
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    const bars = ds.get(t)!;
    const fills: FillIn[] = [];
    // Fill the orders decided on the previous batch at this bar's open.
    const pool = new Map<string, bigint>();
    for (const o of pending) {
      const b = bars.get(o.symbol);
      const ref = BigInt(last.get(o.symbol)!.c);
      const reject = (): void => {
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: 'rejected', qty: '0' });
      };
      if (b === undefined) { reject(); continue; }
      // Stress: refuse a deterministic share of orders, as a max_slippage or no_bar refusal would.
      if (rejectRate > 0 && ((++orderNo * 2654435761) % 1000) / 1000 < rejectRate) { reject(); continue; }
      const open = BigInt(b.o);
      const d = pool.get(o.symbol) ?? BigInt(b.o_depth[0]);
      if (o.side === 'buy') {
        if (o.notional_quote_units > cash) { reject(); continue; }
        const spend = (o.notional_quote_units * (BPS - fee)) / BPS;
        const [num, den] = impact(spend, d);
        const price = (open * (BPS + SLIP) * num) / (BPS * den);
        if ((price - ref) * BPS > ref * BigInt(o.max_slippage_bps)) { reject(); continue; }
        const qty = (spend * QTY_SCALE) / price;
        cash -= o.notional_quote_units;
        fees += o.notional_quote_units - spend;
        const pos = positions.get(o.symbol) ?? { qty: 0n, cost: 0n };
        pos.qty += qty;
        pos.cost += o.notional_quote_units;
        positions.set(o.symbol, pos);
        pool.set(o.symbol, d + spend);
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'filled', qty: qty.toString() });
        log.push({ t, symbol: o.symbol, side: 'buy', price: Number(price), quote: Number(o.notional_quote_units), client_id: o.client_id });
      } else {
        const pos = positions.get(o.symbol);
        if (pos === undefined || o.qty > pos.qty) { reject(); continue; }
        const v = value(o.symbol, o.qty, open);
        const [num, den] = impact(v, d);
        const price = (open * (BPS - SLIP) * den) / (BPS * num);
        if ((ref - price) * BPS > ref * BigInt(o.max_slippage_bps)) { reject(); continue; }
        const gross = (o.qty * price) / QTY_SCALE;
        const proceeds = (gross * (BPS - fee)) / BPS;
        cash += proceeds;
        fees += gross - proceeds;
        pos.qty -= o.qty;
        if (pos.qty === 0n) positions.delete(o.symbol);
        pool.set(o.symbol, d > v ? d - v : 1n);
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'filled', qty: o.qty.toString() });
        log.push({ t, symbol: o.symbol, side: 'sell', price: Number(price), quote: Number(proceeds), client_id: o.client_id });
      }
      trades++;
    }
    for (const [s, b] of bars) last.set(s, b);
    const e = equityNow();
    if (e > peak) peak = e;
    const dd = Number(peak - e) / Number(peak);
    if (dd > maxDd) maxDd = dd;
    eq.push(Number(e) / 1e6);
    view.cash = cash;
    view.equity = e;
    const barsIn: BarIn[] = [...bars.values()].map((b, k) => ({ symbol: [...bars.keys()][k], t, c: b.c }));
    pending = i === times.length - 1 ? [] : engine.onBatch(view as View, t, barsIn, fills);
  }
  // Final sale at each last close against its close depth.
  for (const [s, pos] of positions) {
    const b = last.get(s)!;
    const close = BigInt(b.c);
    const v = value(s, pos.qty, close);
    const [num, den] = impact(v, BigInt(b.c_depth[0]));
    const price = (close * (BPS - SLIP) * den) / (BPS * num);
    const gross = (pos.qty * price) / QTY_SCALE;
    const proceeds = (gross * (BPS - fee)) / BPS;
    fees += gross - proceeds;
    cash += proceeds;
  }
  positions.clear();
  const finalDd = Number(peak - cash) / Number(peak);
  if (finalDd > maxDd) maxDd = finalDd;
  return { pnl: Number(cash - 1_000_000_000n) / 1e6, trades, maxDd, fees: Number(fees) / 1e6, stats: engine.stats, equity: eq, log };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = process.argv[2];
  const p = { ...PARAMS, ...JSON.parse(process.argv[3] ?? '{}') } as Params;
  const r = { ...RISK, ...JSON.parse(process.argv[4] ?? '{}') } as RiskParams;
  const res = run(loadDataset(dir), p, r);
  const res2 = run(loadDataset(dir), p, r, 2n);
  console.log(JSON.stringify({ pnl: res.pnl, pnl2xFees: res2.pnl, trades: res.trades, maxDd: res.maxDd, fees: res.fees, stats: res.stats }));
  for (const l of res.log.filter((x) => x.client_id[0] !== 'p')) console.log(new Date(l.t).toISOString().slice(11, 16), l.side, l.symbol, l.quote / 1e6);
}

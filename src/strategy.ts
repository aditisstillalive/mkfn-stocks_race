// Strategy: a cost-aware trend follower that holds cash unless a move is big enough to pay for itself.
//
// Per symbol, on each one-minute close:
//   - Entry gate (all must hold):
//       trend     fast EMA above slow EMA by at least `trendMarginBps`, and the slow EMA rising
//       breakout  the close above the highest close of the previous `breakoutBars` bars
//       hurdle    the expected move over `horizonBars` (sigma from an EW variance of 1m log
//                 returns) at least `hurdleMult` times the round-trip cost: SPYX and QQQX rarely
//                 pass it, the volatile names pass it when they trend, and nothing passes when flat
//       cooldown  at least `cooldownBars` since this symbol's last exit
//   - Exit (any): trailing stop `trailSigma` sigmas (floored at `minTrailBps`) under the peak close
//     since entry, a hard stop `stopSigma` sigmas under the entry, or the fast EMA dropping under
//     the slow one.
//   - Size: risk parity per position: equity * riskBps / stop distance, capped at `maxWeightBps`.
// The risk layer (risk.ts) sits on top and can veto entries or force everything flat.

import { SymbolSeries } from './indicators.ts';

export interface Params {
  fastSpan: number;
  slowSpan: number;
  volSpan: number;
  breakoutBars: number;
  trendMarginBps: number;
  horizonBars: number;
  hurdleMult: number;
  roundTripBps: number;
  trailSigma: number;
  minTrailBps: number;
  stopSigma: number;
  riskBps: number;
  maxWeightBps: number;
  cooldownBars: number;
  warmupBars: number;
  maxSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  fastSpan: 20,
  slowSpan: 90,
  volSpan: 120,
  breakoutBars: 60,
  trendMarginBps: 5,
  horizonBars: 60,
  hurdleMult: 1.0,
  roundTripBps: 42,
  trailSigma: 1.5,
  minTrailBps: 40,
  stopSigma: 1.5,
  riskBps: 50,
  maxWeightBps: 4000,
  cooldownBars: 30,
  warmupBars: 120,
  maxSlippageBps: 80,
};

/** What the strategy wants this bar, before the risk layer and the order builder. */
export interface Intent {
  symbol: string;
  action: 'enter' | 'exit';
  /** Entry only: target position size as a fraction of equity. */
  weight?: number;
  reason: string;
}

interface Trade {
  entry: number;
  peak: number;
  stopDist: number;
}

export class TrendStrategy {
  readonly p: Params;
  readonly series = new Map<string, SymbolSeries>();
  private readonly slowPrev = new Map<string, number>();
  private readonly open = new Map<string, Trade>();
  private readonly lastExit = new Map<string, number>();
  bar = 0;

  constructor(p: Params) {
    this.p = p;
  }

  private seriesOf(symbol: string): SymbolSeries {
    let s = this.series.get(symbol);
    if (s === undefined) {
      s = new SymbolSeries(this.p.fastSpan, this.p.slowSpan, this.p.volSpan, this.p.breakoutBars);
      this.series.set(symbol, s);
    }
    return s;
  }

  /** Feed one bar's close. Call for every bar, every batch, before decide(). */
  observe(symbol: string, close: number): void {
    const s = this.seriesOf(symbol);
    if (s.slow.value !== null) this.slowPrev.set(symbol, s.slow.value);
    s.push(close);
    const t = this.open.get(symbol);
    if (t !== undefined && close > t.peak) t.peak = close;
  }

  /** The intents for this batch. `held` says which symbols currently hold a position; `fresh` which got a bar. */
  decide(fresh: ReadonlySet<string>, held: ReadonlySet<string>): Intent[] {
    this.bar++;
    const p = this.p;
    const out: Intent[] = [];
    for (const [symbol, s] of this.series) {
      if (!fresh.has(symbol) || s.last === null) continue;
      const fast = s.fast.value!;
      const slow = s.slow.value!;
      const sigma = s.vol.sigma(p.horizonBars);
      const trade = this.open.get(symbol);
      if (held.has(symbol)) {
        // A position we did not record (a fill after a missed exit, a restart): track it from here.
        const t: Trade = trade ?? { entry: s.last, peak: s.last, stopDist: Math.max(p.stopSigma * sigma, p.minTrailBps / 1e4) };
        if (trade === undefined) this.open.set(symbol, t);
        const trail = Math.max(p.trailSigma * sigma, p.minTrailBps / 1e4);
        let reason = '';
        if (s.last < t.peak * (1 - trail)) reason = 'trail';
        else if (s.last < t.entry * (1 - t.stopDist)) reason = 'stop';
        else if (fast < slow) reason = 'trend';
        if (reason !== '') out.push({ symbol, action: 'exit', reason });
        continue;
      }
      if (trade !== undefined) {
        // The position is gone (an exit filled): start the cooldown.
        this.open.delete(symbol);
        this.lastExit.set(symbol, this.bar);
      }
      if (s.bars < p.warmupBars) continue;
      const since = this.lastExit.get(symbol);
      if (since !== undefined && this.bar - since < p.cooldownBars) continue;
      const prev = this.slowPrev.get(symbol);
      const trend = fast > slow * (1 + p.trendMarginBps / 1e4) && prev !== undefined && slow > prev;
      const breakout = s.last > s.priorHigh;
      const hurdle = sigma * 1e4 >= p.hurdleMult * p.roundTripBps;
      if (!(trend && breakout && hurdle)) continue;
      const stopDist = Math.max(p.stopSigma * sigma, p.minTrailBps / 1e4);
      const weight = Math.min(p.maxWeightBps / 1e4, p.riskBps / 1e4 / stopDist);
      out.push({ symbol, action: 'enter', weight, reason: 'breakout' });
    }
    return out;
  }

  /** Record that an entry was sent at the given close: the trade's stop is fixed from here. */
  entered(symbol: string): void {
    const s = this.series.get(symbol)!;
    const sigma = s.vol.sigma(this.p.horizonBars);
    const stopDist = Math.max(this.p.stopSigma * sigma, this.p.minTrailBps / 1e4);
    this.open.set(symbol, { entry: s.last!, peak: s.last!, stopDist });
  }

  /** Record that an entry did not fill (rejected): forget the trade so it can signal again. */
  entryFailed(symbol: string): void {
    this.open.delete(symbol);
  }
}

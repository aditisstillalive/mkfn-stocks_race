// Engine: one batch in, one list of orders out. It reads fills, feeds the strategy, applies the risk
// layer and sizes orders against cash, the weight cap, the order cap and the pool's depth.
// It talks to the account through `View`, which the SDK's BarsState satisfies, so the live bot
// (main.ts) and the fast backtester (tools/backtest.ts) run the very same code.

import { DrawdownGuard, TradeFloor, type RiskParams } from './risk.ts';
import { TrendStrategy, type Params } from './strategy.ts';

export interface View {
  readonly hello: {
    readonly symbols: readonly { symbol: string }[];
    readonly caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
    readonly fees: { min_notional_quote_units: string };
    readonly first_close_ms: number;
  };
  readonly cash: bigint;
  readonly equity: bigint;
  readonly positions: ReadonlyMap<string, { qty: bigint; cost: bigint }>;
  readonly warmingUp: boolean;
  value(symbol: string, qty: bigint): bigint;
}

export interface BarIn { symbol: string; t: number; c: string }
export interface FillIn { client_id: string; symbol: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; qty: string }

export type OrderOut =
  | { side: 'buy'; symbol: string; notional_quote_units: bigint; max_slippage_bps: number; client_id: string }
  | { side: 'sell'; symbol: string; qty: bigint; max_slippage_bps: number; client_id: string };

/** Slippage cap on strategy exits and drawdown halts: none, so a position always gets out. */
const EXIT_SLIPPAGE_BPS = 10_000;
/** Bars without a bar for the open probe's symbol before probes move on to another symbol. */
const STALE_BARS = 5;

/** Counters the dossier and the logs report. */
export interface Stats {
  entries: number;
  exits: Record<string, number>;
  probes: number;
  halts: number;
  rejected: number;
}

export class Engine {
  readonly strategy: TrendStrategy;
  readonly guard: DrawdownGuard;
  readonly floor: TradeFloor;
  readonly stats: Stats = { entries: 0, exits: {}, probes: 0, halts: 0, rejected: 0 };
  private next = 1;
  /** Bar index of each symbol's latest bar. */
  private readonly lastSeen = new Map<string, number>();
  private flattening = false;
  private readonly entrySent = new Set<string>();

  constructor(p: Params, r: RiskParams) {
    this.strategy = new TrendStrategy(p);
    this.guard = new DrawdownGuard(r);
    this.floor = new TradeFloor(r);
  }

  private id(kind: string): string {
    return `${kind}${this.next++}`;
  }

  onBatch(v: View, t: number, bars: readonly BarIn[], fills: readonly FillIn[]): OrderOut[] {
    // 1. Fills: count trades, settle probes, forget entries the market refused.
    for (const f of fills) {
      if (f.client_id.startsWith('_')) continue;
      const kind = f.client_id[0];
      if (f.status === 'filled') {
        this.floor.filled++;
        if (kind === 'p') {
          if (f.side === 'buy') this.floor.probe = { symbol: f.symbol, qty: BigInt(f.qty) };
          else this.floor.probe = null;
          this.floor.pending = false;
          this.stats.probes++;
        }
        // A stale probe sold on its symbol's return.
        if (kind === 'q') {
          this.floor.stale = this.floor.stale.filter((s) => s.symbol !== f.symbol);
          this.stats.probes++;
        }
      } else {
        this.stats.rejected++;
        if (kind === 'p') this.floor.pending = false;
        if (kind === 'e') this.strategy.entryFailed(f.symbol);
      }
      if (kind === 'e') this.entrySent.delete(f.symbol);
    }

    // 2. Indicators.
    const fresh = new Set<string>();
    const bar = Math.round((t - v.hello.first_close_ms) / 60_000);
    for (const b of bars) {
      this.strategy.observe(b.symbol, Number(b.c));
      fresh.add(b.symbol);
      this.lastSeen.set(b.symbol, bar);
    }
    if (v.warmingUp) return [];

    // Strategy positions: everything held except the probes' quantities (open and stale).
    const probeQty = (symbol: string): bigint => {
      let q = 0n;
      const pr = this.floor.probe;
      if (pr !== null && pr.symbol === symbol) q += pr.qty;
      for (const s of this.floor.stale) if (s.symbol === symbol) q += s.qty;
      return q;
    };
    const held = new Set<string>();
    for (const [symbol, pos] of v.positions) {
      if (pos.qty - probeQty(symbol) > 0n) held.add(symbol);
    }

    const { caps, fees } = v.hello;
    const p = this.strategy.p;
    const orders: OrderOut[] = [];
    const sellAll = (symbol: string, why: string): void => {
      const pos = v.positions.get(symbol);
      if (pos === undefined || pos.qty === 0n || !fresh.has(symbol)) return;
      const own = pos.qty - probeQty(symbol);
      if (own <= 0n) return;
      // Exits and halts must get out: no slippage cap (entries keep theirs).
      orders.push({ side: 'sell', symbol, qty: own, max_slippage_bps: EXIT_SLIPPAGE_BPS, client_id: this.id('x') });
      this.stats.exits[why] = (this.stats.exits[why] ?? 0) + 1;
    };

    // 3. Risk: a tripped guard sells everything; while blocked, keep selling what is left.
    if (this.guard.update(bar, v.equity)) {
      this.stats.halts++;
      this.flattening = true;
    }
    const blocked = this.guard.blocked(bar);
    if (this.flattening || blocked) {
      for (const symbol of held) sellAll(symbol, 'halt');
      if (held.size === 0) this.flattening = false;
    }

    // 4. Strategy intents.
    const intents = this.strategy.decide(fresh, held);
    if (!this.flattening && !blocked) {
      for (const it of intents) if (it.action === 'exit') sellAll(it.symbol, it.reason);
      let cash = v.cash;
      let open = v.positions.size;
      // No new entries in the last horizonBars of the window: too little time left to pay the cost.
      const lateWindow = bar >= this.floor.r.windowBars - p.horizonBars;
      for (const it of intents) {
        if (lateWindow) break;
        if (it.action !== 'enter' || this.entrySent.has(it.symbol)) continue;
        if (orders.length >= caps.max_orders_per_bar - 1 || open >= caps.max_open_positions) break;
        const cap = (BigInt(caps.max_weight_bps) * v.equity) / 10_000n;
        let notional = BigInt(Math.floor(Number(v.equity) * (it.weight ?? 0)));
        if (notional > cap) notional = cap;
        // Keep a little cash back for probes and rounding.
        const spendable = cash - 5_000_000n;
        if (notional > spendable) notional = spendable;
        if (notional < 20n * BigInt(fees.min_notional_quote_units)) continue;
        orders.push({ side: 'buy', symbol: it.symbol, notional_quote_units: notional, max_slippage_bps: p.maxSlippageBps, client_id: this.id('e') });
        this.strategy.entered(it.symbol);
        this.entrySent.add(it.symbol);
        this.stats.entries++;
        cash -= notional;
        open++;
      }
    }

    // 5. Trade floor. A stale probe (set aside below) is sold as soon as its symbol has a bar again.
    for (const s of this.floor.stale) {
      if (fresh.has(s.symbol) && orders.length < caps.max_orders_per_bar) {
        orders.push({ side: 'sell', symbol: s.symbol, qty: s.qty, max_slippage_bps: 10_000, client_id: this.id('q') });
      }
    }
    // The open probe's symbol silent for STALE_BARS bars: set it aside so probes go on elsewhere.
    const active = this.floor.probe;
    if (active !== null && !this.floor.pending && bar - (this.lastSeen.get(active.symbol) ?? -Infinity) >= STALE_BARS) {
      this.floor.stale.push(active);
      this.floor.probe = null;
    }
    // One leg of a minimum-size round trip per bar when due.
    if (!this.floor.pending && this.floor.due(bar) && orders.length < caps.max_orders_per_bar) {
      const pr = this.floor.probe;
      if (pr !== null) {
        if (fresh.has(pr.symbol)) {
          orders.push({ side: 'sell', symbol: pr.symbol, qty: pr.qty, max_slippage_bps: 10_000, client_id: this.id('p') });
          this.floor.pending = true;
        }
      } else {
        // The deepest-trading, calmest symbol with a bar now (and no stale probe): the cheapest round trip.
        const staleSyms = new Set(this.floor.stale.map((s) => s.symbol));
        const order = ['SPYX', 'QQQX', 'NVDAX', 'TSLAX'];
        const sym = order.find((s) => fresh.has(s) && !staleSyms.has(s)) ?? [...fresh].find((s) => !staleSyms.has(s));
        const probeQuote = this.floor.r.probeQuote;
        if (sym !== undefined && v.cash >= probeQuote) {
          orders.push({ side: 'buy', symbol: sym, notional_quote_units: probeQuote, max_slippage_bps: 10_000, client_id: this.id('p') });
          this.floor.pending = true;
        }
      }
    }
    return orders;
  }
}

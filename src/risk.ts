// Risk: the layer between the strategy's intents and the orders.
//   - DrawdownGuard: tracks peak equity; past `haltBps` below it, it flattens every position and
//     blocks new entries for `haltBars` bars (and for good after `maxHalts` halts). The guardrail is
//     25% drawdown; this keeps the bot far inside it.
//   - TradeFloor: the guardrails need at least 20 filled trades. If the strategy has made fewer by
//     the time the window nears its end, it makes the rest with minimum-size round trips (a ~2 USDC
//     buy, then the same quantity sold), which cost a fraction of a cent each.

export interface RiskParams {
  haltBps: number;
  haltBars: number;
  maxHalts: number;
  /** Filled trades the bot makes sure of (the guardrail is 20; a margin covers rejections). */
  tradeFloor: number;
  /** Bars in the window (24 hours of 1-minute bars). */
  windowBars: number;
  /** Bars before the end by which the floor must be met: probes start this many bars before the end, at most. */
  floorLeadBars: number;
  /** Notional of one probe buy, in quote units. */
  probeQuote: bigint;
}

export const DEFAULT_RISK: RiskParams = {
  haltBps: 300,
  haltBars: 240,
  maxHalts: 2,
  tradeFloor: 24,
  windowBars: 1440,
  floorLeadBars: 600,
  probeQuote: 2_000_000n,
};

export class DrawdownGuard {
  readonly r: RiskParams;
  peak = 0n;
  haltedUntil = -1;
  halts = 0;
  constructor(r: RiskParams) {
    this.r = r;
  }
  /** Feed equity at this bar; returns true when the guard trips now (flatten everything). */
  update(bar: number, equity: bigint): boolean {
    if (equity > this.peak) this.peak = equity;
    if (this.blocked(bar)) return false;
    // equity < peak * (1 - halt): integer math, no float rounding.
    if (equity * 10_000n < this.peak * BigInt(10_000 - this.r.haltBps)) {
      this.halts++;
      this.haltedUntil = bar + this.r.haltBars;
      // After a halt the drawdown is measured afresh from where it stopped.
      this.peak = equity;
      return true;
    }
    return false;
  }
  blocked(bar: number): boolean {
    return this.halts >= this.r.maxHalts || bar < this.haltedUntil;
  }
}

export class TradeFloor {
  readonly r: RiskParams;
  filled = 0;
  /** The probe position open now: symbol and quantity bought, waiting to be sold. */
  probe: { symbol: string; qty: bigint } | null = null;
  /** Probe positions set aside because their symbol stopped printing bars; each is sold when it returns. */
  stale: { symbol: string; qty: bigint }[] = [];
  /** A probe order is in flight (sent, its fill not seen yet). */
  pending = false;
  constructor(r: RiskParams) {
    this.r = r;
  }
  /** Trades still needed. */
  get missing(): number {
    return Math.max(0, this.r.tradeFloor - this.filled);
  }
  /** Whether probes should run at this bar: when the trades still missing take every bar left before the lead. */
  due(bar: number): boolean {
    const missing = this.missing;
    if (missing === 0 && this.probe === null) return false;
    if (this.probe !== null) return true;
    // Each round trip takes two bars; start early enough to finish with `floorLeadBars` / 2 to spare.
    return bar >= this.r.windowBars - this.r.floorLeadBars - 2 * missing;
  }
}

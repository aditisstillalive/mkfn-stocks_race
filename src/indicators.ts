// Indicators: per-symbol running statistics over one-minute closes.
// Everything is float64 on + - * / and Math.log/Math.sqrt of deterministic inputs, so two runs on
// the same bars give the same numbers (the grader runs every entry twice and compares action logs).

/** Exponential moving average seeded with the first value it sees. */
export class Ema {
  readonly alpha: number;
  value: number | null = null;
  constructor(span: number) {
    this.alpha = 2 / (span + 1);
  }
  push(x: number): number {
    this.value = this.value === null ? x : this.value + this.alpha * (x - this.value);
    return this.value;
  }
}

/** Exponentially weighted mean of squared one-minute log returns: per-minute variance. */
export class EwVar {
  readonly alpha: number;
  value = 0;
  n = 0;
  constructor(span: number) {
    this.alpha = 2 / (span + 1);
  }
  push(r: number): void {
    const r2 = r * r;
    this.value = this.n === 0 ? r2 : this.value + this.alpha * (r2 - this.value);
    this.n++;
  }
  /** Standard deviation of a log return over `minutes` minutes, random-walk scaled. */
  sigma(minutes: number): number {
    return Math.sqrt(this.value * minutes);
  }
}

/** Fixed-length window of the latest values, for rolling highs and lows. */
export class Window {
  readonly size: number;
  private buf: number[] = [];
  constructor(size: number) {
    this.size = size;
  }
  push(x: number): void {
    this.buf.push(x);
    if (this.buf.length > this.size) this.buf.shift();
  }
  get full(): boolean {
    return this.buf.length === this.size;
  }
  max(): number {
    let m = -Infinity;
    for (const x of this.buf) if (x > m) m = x;
    return m;
  }
  first(): number {
    return this.buf[0];
  }
}

/** Everything the strategy tracks per symbol. */
export class SymbolSeries {
  readonly fast: Ema;
  readonly slow: Ema;
  readonly vol: EwVar;
  readonly highs: Window;
  last: number | null = null;
  bars = 0;
  constructor(fastSpan: number, slowSpan: number, volSpan: number, breakoutBars: number) {
    this.fast = new Ema(fastSpan);
    this.slow = new Ema(slowSpan);
    this.vol = new EwVar(volSpan);
    this.highs = new Window(breakoutBars);
  }
  /** The rolling high of the closes before this one (so a breakout compares against the past). */
  priorHigh = -Infinity;
  push(close: number): void {
    this.priorHigh = this.highs.full ? this.highs.max() : Infinity;
    if (this.last !== null) this.vol.push(Math.log(close / this.last));
    this.fast.push(close);
    this.slow.push(close);
    this.highs.push(close);
    this.last = close;
    this.bars++;
  }
}

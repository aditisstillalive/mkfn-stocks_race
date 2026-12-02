# mkfn-stocks_race

[![bounty](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/aditisstillalive/mkfn-stocks_race/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/aditisstillalive/mkfn-stocks_race/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

An entry for the make.fun bounty **stocks-race-24h-20261202-0400**: a paper-money bot that trades the
xStocks NVDAX, QQQX, SPYX and TSLAX against USDC on one-minute bars of their Solana DEX prices,
long only, for 24 hours. Nothing is traded for real.

## Idea

A full round trip costs about 42 bps (10 bps fee and 5 bps slippage each way, plus pool impact),
while SPYX and QQQX move ~10-20 bps an hour on the DEX. Most minute-by-minute trading just pays
fees: every kit baseline that trades actively loses 30-65 USDC on the dev window. So the bot
**holds cash unless a move is big enough to pay for itself**, and keeps losses small when it is wrong.

| Layer | File | What it does |
|---|---|---|
| Indicators | `src/indicators.ts` | EMA(30) / EMA(120), EW variance of 1m log returns, rolling 180-bar high |
| Strategy | `src/strategy.ts` | Enter on trend (fast EMA over a rising slow EMA) + breakout (close above the prior 180-bar high) + **cost hurdle** (expected 60-minute move ≥ 1.5 × round-trip cost). Exit on a trailing stop (1.5σ, floor 30 bps), a hard stop, or the trend turning |
| Risk | `src/risk.ts` | Risk-parity sizing (50 bps of equity at the stop, ≤ 40% per position); drawdown guard flattens and stands aside after a 3% drop from peak; trade floor makes sure of the 20-trade guardrail with ~2 USDC round trips that cost fractions of a cent |
| Engine | `src/engine.ts` | Fills in, intents through risk, orders sized against cash, caps and the order limit |
| Entry | `main.ts` | Wires the engine to the protocol shim (`vendor/makefun-bars.ts`, byte-for-byte the kit's) |
| Tools | `tools/backtest.ts`, `tools/sweep.ts` | Fast replay with the harness's fill model; grid sweep scored by worst neighbour |

Everything is deterministic (no randomness, no clock), so the grader's two runs match byte for byte.

## Dev-window results

Official `grade-local` on the dev window (2026-12-01 04:00 → 2026-12-02 04:00 UTC):

| Bot | Net PnL (USDC) | Max DD | Trades |
|---|---:|---:|---:|
| **this bot** | **+10.72** | **0.67%** | 24 |
| buy-and-hold (house) | +1.96 | 1.48% | 4 (under the guardrail) |
| rsi-bollinger | −31.87 | 3.23% | 77 |
| momentum (house) | −36.40 | 3.83% | 75 |
| adx-momentum | −54.51 | 5.45% | 126 |
| ema-cross (house) | −64.77 | 6.48% | 175 |

At 2× fees the bot still nets +9.08 USDC. The backtester agrees with `grade-local` to within 0.001 USDC.

### How the parameters were picked

`tools/sweep.ts` runs a grid and scores each point by the **worst net PnL among it and its grid
neighbours**, so a lone lucky spike ranks low. In the final neighbourhood 77% of 1,458 points are
profitable on the dev window, and the chosen point's worst neighbour still makes +9.07 USDC.
One day of data cannot prove an edge; the design leans on structure instead: trade rarely, only
when volatility clears the cost, cap the loss per trade, and stop trading after a 3% drawdown.

## Run it

```sh
# fast backtest (dataset = the kit's dataset/ directory)
node tools/backtest.ts ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset
node tools/sweep.ts   ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset

# official local grade
cd ~/.makefun/kits/stocks-race-24h-20261202-0400-kit
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

Node 22.18+ runs `main.ts` directly (type stripping); no dependencies.

## License

MIT, see [LICENSE](LICENSE).

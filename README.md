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
| Indicators | `src/indicators.ts` | EMA(30) / EMA(240), EW variance of 1m log returns, rolling 240-bar high |
| Strategy | `src/strategy.ts` | Enter on trend (fast EMA over a rising slow EMA) + breakout (close above the prior 240-bar high) + **cost hurdle** (expected 60-minute move ≥ 2.5 × round-trip cost). Exit on a trailing stop (1σ, floor 30 bps), a hard stop, or the trend turning |
| Risk | `src/risk.ts` | Risk-parity sizing (50 bps of equity at the stop, ≤ 20% per position); drawdown guard flattens and stands aside after a 3% drop from peak; trade floor makes sure of the 20-trade guardrail (it aims for 24, finishing at least 600 bars before the end) with ~2 USDC round trips that cost fractions of a cent |
| Engine | `src/engine.ts` | Fills in, intents through risk, orders sized against cash, caps and the order limit. Entries cap slippage at 80 bps; exits and halts have no cap (they must get out); no new entries in the last 60 bars; a probe whose symbol goes silent for 5 bars is set aside, probes move to another symbol, and the stranded one is sold when its symbol returns |
| Entry | `main.ts` | Wires the engine to the protocol shim (`vendor/makefun-bars.ts`, byte-for-byte the kit's) |
| Tools | `tools/backtest.ts`, `tools/sweep.ts`, `tools/stress.ts`, `tools/robust.ts` | Fast replay with the harness's fill model; grid sweep scored by worst neighbour; stress days (mirrored, reversed, 2× volatility, drift, noise, hour-shuffled, 2% missing bars, 20% refused orders); a sweep scored on the stress days |

Everything is deterministic (no randomness, no clock), so the grader's two runs match byte for byte.

## Dev-window results

Official `grade-local` on the dev window (2026-12-01 04:00 → 2026-12-02 04:00 UTC):

| Bot | Net PnL (USDC) | Max DD | Trades |
|---|---:|---:|---:|
| **this bot** | **+3.38** | **0.37%** | 26 |
| buy-and-hold (house) | +1.96 | 1.48% | 4 (under the guardrail) |
| rsi-bollinger | −31.87 | 3.23% | 77 |
| momentum (house) | −36.40 | 3.83% | 75 |
| adx-momentum | −54.51 | 5.45% | 126 |
| ema-cross (house) | −64.77 | 6.48% | 175 |

At 2× fees the bot still nets +2.53 USDC. The backtester agrees with `grade-local` to within 0.001 USDC.

### How the parameters were picked

Pass 1 tuned on the dev day alone (`tools/sweep.ts`, scored by the worst grid neighbour) and made
+10.72 there, but `tools/stress.ts` showed it averaging −7.3 USDC (worst −18.2) on 30
hour-shuffled and mirrored copies of the day: the edge was the dev day's, not the bot's.

Pass 2 picks with `tools/robust.ts`: of 216 parameter sets, keep those that are profitable on the
dev day and meet the guardrails on every stress day, then rank by **mean net PnL over the 30
shuffled days**. The finding was blunt: on unseen days every set loses a little on average, and the
less it trades the less it loses. So the bot trades only when the expected move clears **2.5×** the
round-trip cost, holds at most 20% per position, and otherwise sits in cash.

| Stress day (`node tools/stress.ts`) | Net PnL | Max DD | Trades |
|---|---:|---:|---:|
| dev day as recorded | +3.38 | 0.37% | 26 |
| mirrored (falls where it rose) | −3.19 | 0.32% | 24 |
| played backwards | −3.42 | 0.34% | 24 |
| 2× volatility | +13.20 | 0.59% | 26 |
| 2× volatility, mirrored | −11.99 | 1.34% | 32 |
| ±1%/day drift | +3.74 / +2.99 | 0.37% | 26 |
| 3 bp noise on every price | +4.22 | 0.28% | 24 |
| 2% of bars missing | +3.12 | 0.26% | 24 |
| 20% of orders refused | +3.38 | 0.37% | 26 |
| 2% missing + 20% refused | +3.38 | 0.37% | 26 |
| SPYX silent 60 bars right after a probe buy | +3.39 | 0.37% | 26 |
| SPYX silent from a probe buy to the end | +3.39 | 0.37% | 25 |
| 30 hour-shuffled days | mean −1.09, worst −4.51, best +3.73 | ≤ 0.49% | ≥ 24 |

The guardrails (≥ 20 trades, ≤ 25% drawdown) hold on every one of the 43 stress days.

## Run it

```sh
# fast backtest (dataset = the kit's dataset/ directory)
node tools/backtest.ts ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset
node tools/sweep.ts   ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset
node tools/stress.ts  ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset
node tools/robust.ts  ~/.makefun/kits/stocks-race-24h-20261202-0400-kit/dataset

# official local grade
cd ~/.makefun/kits/stocks-race-24h-20261202-0400-kit
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver docker
```

Node 22.18+ runs `main.ts` directly (type stripping); no dependencies.

## License

MIT, see [LICENSE](LICENSE).

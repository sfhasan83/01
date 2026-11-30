# Backtest report: baseline vs advanced

Generated 2026-11-30 11:37 UTC from MEXC USDT-M perpetual 1h data for BTC_USDT, ETH_USDT, SOL_USDT.

**Out-of-sample window:** 2022-03-25 to 2026-11-30. Everything in the comparison table was traded on data the models had not seen: the HMM and ML filter are refitted every 3 months on prior data only (first 18 months are training only), with purging and a 48h embargo.

**Costs modelled:** taker 0.040%, maker 0.010%, slippage 2/3/5 bps (BTC/ETH/SOL) on every market fill, gap-through stops fill at the open, stop assumed before target when both are touched in one bar, historical funding every 8h.

**Risk:** 1% per trade max, max 2 positions, 3% daily loss stop, leverage capped 3x BTC/ETH and 2x SOL, starting equity $10,000.

## Headline

* Baseline: expectancy **-0.029R** per trade over 1260 trades, return -44.5%, max drawdown -64.5%.
* Advanced: expectancy **-0.111R** per trade over 385 trades, return -31.1%, max drawdown -36.2%.

## Comparison (out-of-sample)

| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |
|---|---|---|---|---|---|---|---|---|---|
| Baseline | 1260 | 39.5% | -0.029 | 0.94 | -44.5% | -11.8% | -64.5% | -0.31 | -0.18 |
| + Regime filter | 865 | 39.7% | -0.041 | 0.94 | -29.0% | -7.1% | -56.7% | -0.22 | -0.12 |
| + Mean-reversion ensemble | 1386 | 38.2% | -0.117 | 0.84 | -80.5% | -29.5% | -84.8% | -1.22 | -0.35 |
| + Vol-target sizing | 1390 | 38.3% | -0.118 | 0.83 | -79.3% | -28.5% | -83.6% | -1.30 | -0.34 |
| Advanced (+ ML filter) | 385 | 39.2% | -0.111 | 0.77 | -31.1% | -7.6% | -36.2% | -0.98 | -0.21 |

Each row adds one component to the row above it, so you can see what each part contributes.

![equity](equity_curve.png)

## Cost stress test (fees and slippage doubled)

| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |
|---|---|---|---|---|---|---|---|---|---|
| Baseline, 2x costs | 1264 | 38.5% | -0.143 | 0.83 | -85.6% | -33.9% | -88.3% | -1.31 | -0.38 |
| Advanced, 2x costs | 385 | 38.7% | -0.207 | 0.65 | -45.6% | -12.2% | -48.3% | -1.57 | -0.25 |

## Where the edge goes (baseline)

* Before any costs the baseline makes **+0.097R** per trade (return 142.1%, max drawdown -36.5%).
* Fees cost **0.067R** per trade and funding **0.009R**; slippage takes the rest, leaving **-0.029R** after costs.
* On 1h bars a 1.5 ATR stop is often only about 1% from entry, so a round trip of taker fees plus slippage is a large slice of each 1R. Lower fees (maker entries, a VIP tier) or a slower timeframe with wider stops are the most direct levers.


## Monte Carlo (5,000 reshuffles of the trade sequence)

| Variant | Median max DD | Bad-case max DD (95th pct) | 5th pct return | Median return | P(loss) |
|---|---|---|---|---|---|
| Baseline | -60.4% | -80.5% | -76.2% | -42.2% | 82.7% |
| Advanced (+ ML filter) | -35.1% | -48.5% | -46.7% | -31.7% | 99.2% |

## Yearly returns (out-of-sample)

| Year | Baseline | Advanced |
|---|---|---|
| 2022 | 14.8% | 1.0% |
| 2023 | 4.1% | -19.9% |
| 2024 | -20.4% | -6.3% |
| 2025 | -19.1% | -1.1% |
| 2026 | -27.8% | -8.0% |

## By symbol and setup (advanced, out-of-sample)

| Symbol | Setup | Trades | Win rate | Expectancy (R) | PnL (USDT) |
|---|---|---|---|---|---|
| BTC_USDT | mr | 24 | 29.2% | -0.377 | -491 |
| BTC_USDT | trend | 85 | 40.0% | -0.145 | -607 |
| ETH_USDT | mr | 44 | 36.4% | -0.325 | -803 |
| ETH_USDT | trend | 104 | 40.4% | +0.009 | -711 |
| SOL_USDT | mr | 26 | 38.5% | -0.193 | -391 |
| SOL_USDT | trend | 102 | 41.2% | -0.028 | -102 |

Exit reasons: stop 230, trail 91, target 33, breakeven 27, time 4

## Baseline over the full history (includes the training period)

| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |
|---|---|---|---|---|---|---|---|---|---|
| Baseline, full history | 1659 | 41.6% | +0.029 | 1.01 | 24.1% | 3.4% | -64.5% | 0.26 | 0.05 |

## Walk-forward folds (ML filter)

| Test window | Training candidates | Test candidates | Taken |
|---|---|---|---|
| 2022-03-25 to 2022-06-25 | 540 | 77 | 28 |
| 2022-06-25 to 2022-09-25 | 619 | 87 | 38 |
| 2022-09-25 to 2022-12-25 | 697 | 90 | 39 |
| 2022-12-25 to 2023-03-25 | 774 | 62 | 19 |
| 2023-03-25 to 2023-06-25 | 818 | 105 | 27 |
| 2023-06-25 to 2023-09-25 | 918 | 88 | 32 |
| 2023-09-25 to 2023-12-25 | 993 | 102 | 33 |
| 2023-12-25 to 2024-03-25 | 1090 | 93 | 35 |
| 2024-03-25 to 2024-06-25 | 1181 | 80 | 12 |
| 2024-06-25 to 2024-09-25 | 1248 | 88 | 16 |
| 2024-09-25 to 2024-12-25 | 1334 | 67 | 16 |
| 2024-12-25 to 2025-03-25 | 1402 | 100 | 19 |
| 2025-03-25 to 2025-06-25 | 1496 | 80 | 18 |
| 2025-06-25 to 2025-09-25 | 1574 | 80 | 14 |
| 2025-09-25 to 2025-12-25 | 1647 | 103 | 33 |
| 2025-12-25 to 2026-03-25 | 1750 | 79 | 11 |
| 2026-03-25 to 2026-06-25 | 1827 | 100 | 7 |
| 2026-06-25 to 2026-09-25 | 1912 | 100 | 6 |
| 2026-09-25 to 2026-11-30 | 1999 | 45 | 4 |

ML filter check on out-of-sample candidates: kept 407 with stand-alone expectancy -0.127R and win rate 38.8%; rejected 1219 with -0.093R and 38.6%. A useful filter keeps the better half.

## How to read this

* **Expectancy (R)** is the average result per trade in units of the amount risked. Above zero after costs is the bar a strategy must clear; win rate alone says little, because a 35% win rate with 2.5R winners beats a 70% win rate with 0.3R winners.
* Past results, even out-of-sample, do not guarantee future results. Crypto regimes change, and a live account adds latency, partial fills, outages and API limits that no backtest captures.
* Run paper mode for several weeks and compare its trades with this report before risking money.

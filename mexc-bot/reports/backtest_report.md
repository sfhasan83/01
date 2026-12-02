# Backtest report: baseline vs advanced

Generated 2026-11-30 13:40 UTC from MEXC USDT-M perpetual 1h data for BTC_USDT, ETH_USDT, SOL_USDT.

**Out-of-sample window:** 2022-03-25 to 2026-11-30. Everything in the comparison table was traded on data the models had not seen: the HMM and ML filter are refitted every 3 months on prior data only (first 18 months are training only), with purging and a 48h embargo.

**Costs modelled:** taker 0.040%, maker 0.010%, slippage 2/3/5 bps (BTC/ETH/SOL) on every market fill, gap-through stops fill at the open, stop assumed before target when both are touched in one bar, historical funding every 8h.

**Risk:** 1% per trade max, max 2 positions, 3% daily loss stop, leverage capped 3x BTC/ETH and 2x SOL, starting equity $10,000.

## Headline

* Baseline: expectancy **-0.029R** per trade over 1260 trades, return -44.5%, max drawdown -64.5%.
* Advanced: expectancy **-0.111R** per trade over 385 trades, return -31.1%, max drawdown -36.2%.
* High win rate (4h): win rate **89.5%**, expectancy **+0.031R** over 325 trades, return 10.4%, max drawdown -7.4%.

## Comparison (out-of-sample)

| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |
|---|---|---|---|---|---|---|---|---|---|
| Baseline | 1260 | 39.5% | -0.029 | 0.94 | -44.5% | -11.8% | -64.5% | -0.31 | -0.18 |
| + Regime filter | 865 | 39.7% | -0.041 | 0.94 | -29.0% | -7.1% | -56.7% | -0.22 | -0.12 |
| + Mean-reversion ensemble | 1386 | 38.2% | -0.117 | 0.84 | -80.5% | -29.5% | -84.8% | -1.22 | -0.35 |
| + Vol-target sizing | 1390 | 38.3% | -0.118 | 0.83 | -79.3% | -28.5% | -83.6% | -1.30 | -0.34 |
| Advanced (+ ML filter) | 385 | 39.2% | -0.111 | 0.77 | -31.1% | -7.6% | -36.2% | -0.98 | -0.21 |
| High win rate (4h) | 325 | 89.5% | +0.031 | 1.27 | 10.4% | 2.1% | -7.4% | 0.66 | 0.29 |

The advanced rows each add one component to the row above, so you can see what each part contributes. The last row is a separate strategy: the same pullback entry on 4h bars, one target at 0.5 x 4h ATR and a stop at 3.0 x 4h ATR, closed after 48 four-hour bars if neither is hit.

![equity](equity_curve.png)

## Cost stress test (fees and slippage doubled)

| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |
|---|---|---|---|---|---|---|---|---|---|
| Baseline, 2x costs | 1264 | 38.5% | -0.143 | 0.83 | -85.6% | -33.9% | -88.3% | -1.31 | -0.38 |
| Advanced, 2x costs | 385 | 38.7% | -0.207 | 0.65 | -45.6% | -12.2% | -48.3% | -1.57 | -0.25 |
| High win rate (4h), 2x costs | 324 | 89.5% | +0.019 | 1.16 | 6.2% | 1.3% | -8.3% | 0.40 | 0.16 |

## High win rate (4h): how it was chosen

The first version was picked using only data **before 2022-03-25** with the rule "win rate at least 75% and the highest expectancy" in that period (target 1.0, stop 3.0, hold 48). The current setting (target 0.5) is the highest win rate with positive expectancy before the split. It was adopted after this table had been seen, so treat its out-of-sample numbers as somewhat optimistic. The table shows every combination tried. Targets and stops are in multiples of the 4h ATR; hold is in 4h bars.

An ML filter (gradient boosting on the same features, walk-forward) was also tested on these trades. Out-of-sample it did not separate winners from losers (kept trades won 77.3%, rejected ones 76.9%), so it is not used.

| Target | Stop | Hold | Trades (before) | Win rate (before) | Expectancy (before) | Trades (after) | Win rate (after) | Expectancy (after) | Return (after) | Max DD (after) |
|---|---|---|---|---|---|---|---|---|---|---|
| 0.5 | 1.5 | 12 | 95 | 76.8% | +0.024 | 333 | 80.5% | +0.058 | 20.8% | -5.4% |
| 0.5 | 1.5 | 48 | 95 | 77.9% | +0.018 | 333 | 81.7% | +0.062 | 22.2% | -5.4% |
| 0.5 | 2.0 | 12 | 95 | 81.1% | +0.024 | 329 | 83.0% | +0.033 | 10.9% | -6.7% |
| 0.5 | 2.0 | 48 | 94 | 84.0% | +0.035 | 329 | 84.5% | +0.036 | 12.1% | -7.2% |
| 0.5 | 3.0 | 12 | 92 | 82.6% | +0.006 | 327 | 85.3% | +0.030 | 10.1% | -6.2% |
| 0.5 **(chosen)** | 3.0 | 48 | 91 | 89.0% | +0.032 | 325 | 89.5% | +0.031 | 10.4% | -7.4% |
| 0.75 | 1.5 | 12 | 94 | 71.3% | +0.061 | 330 | 69.4% | +0.039 | 12.8% | -9.2% |
| 0.75 | 1.5 | 48 | 94 | 72.3% | +0.062 | 329 | 71.7% | +0.045 | 14.7% | -9.3% |
| 0.75 | 2.0 | 12 | 94 | 75.5% | +0.044 | 325 | 72.6% | +0.028 | 8.9% | -11.1% |
| 0.75 | 2.0 | 48 | 93 | 78.5% | +0.063 | 322 | 76.7% | +0.032 | 10.0% | -13.0% |
| 0.75 | 3.0 | 12 | 91 | 79.1% | +0.036 | 323 | 75.2% | +0.028 | 9.1% | -7.7% |
| 0.75 | 3.0 | 48 | 90 | 86.7% | +0.075 | 315 | 84.1% | +0.036 | 11.6% | -9.4% |
| 1.0 | 1.5 | 12 | 93 | 64.5% | +0.069 | 329 | 60.8% | +0.021 | 6.0% | -16.0% |
| 1.0 | 1.5 | 48 | 93 | 65.6% | +0.066 | 327 | 64.5% | +0.041 | 12.9% | -15.9% |
| 1.0 | 2.0 | 12 | 92 | 67.4% | +0.034 | 324 | 64.5% | +0.018 | 5.1% | -15.6% |
| 1.0 | 2.0 | 48 | 91 | 71.4% | +0.051 | 319 | 70.2% | +0.028 | 8.3% | -16.5% |
| 1.0 | 3.0 | 12 | 89 | 70.8% | +0.019 | 320 | 67.2% | +0.020 | 6.2% | -11.3% |
| 1.0 | 3.0 | 48 | 88 | 80.7% | +0.071 | 308 | 77.9% | +0.022 | 6.4% | -13.1% |
| 1.5 | 1.5 | 12 | 92 | 51.1% | +0.017 | 325 | 52.0% | +0.021 | 5.5% | -14.8% |
| 1.5 | 1.5 | 48 | 91 | 50.5% | -0.021 | 320 | 53.4% | +0.027 | 6.8% | -18.8% |
| 1.5 | 2.0 | 12 | 91 | 53.8% | -0.011 | 316 | 56.3% | +0.026 | 7.5% | -16.9% |
| 1.5 | 2.0 | 48 | 88 | 56.8% | -0.020 | 305 | 60.7% | +0.028 | 7.6% | -21.1% |
| 1.5 | 3.0 | 12 | 88 | 56.8% | -0.018 | 309 | 58.9% | +0.028 | 8.4% | -12.5% |
| 1.5 | 3.0 | 48 | 82 | 67.1% | +0.020 | 289 | 68.5% | +0.010 | 2.1% | -16.9% |

The trade-off is visible in every row: a closer target raises the win rate and lowers the profit per win, so a 75-85% win rate comes with a thin edge of a few hundredths of R per trade.


## Where the edge goes (baseline)

* Before any costs the baseline makes **+0.097R** per trade (return 142.1%, max drawdown -36.5%).
* Fees cost **0.067R** per trade and funding **0.009R**; slippage takes the rest, leaving **-0.029R** after costs.
* On 1h bars a 1.5 ATR stop is often only about 1% from entry, so a round trip of taker fees plus slippage is a large slice of each 1R. Lower fees (maker entries, a VIP tier) or a slower timeframe with wider stops are the most direct levers.


## Is the edge real? (statistics)

Bootstrap of the out-of-sample trades (10,000 resamples). If the interval includes zero, the edge could be luck.

| Variant | Trades | Expectancy (R) | 95% interval | t-stat | Chance the edge is zero or negative |
|---|---|---|---|---|---|
| Baseline | 1260 | -0.029 | -0.117 to +0.061 | -0.64 | 74.1% |
| Advanced (+ ML filter) | 385 | -0.111 | -0.248 to +0.031 | -1.58 | 94.1% |
| High win rate (4h) | 325 | +0.031 | -0.009 to +0.068 | 1.56 | 6.1% |

For the high-win-rate strategy, all 24 target and stop settings in the sensitivity table were also positive out-of-sample. That is extra evidence beyond one setting's interval, but the edge per trade is small, so a few hundred more trades (paper or small live) are needed to confirm it.

### Filters tested and rejected

| Filter | Trades (before) | Win rate (before) | Expectancy (before) | Trades (after) | Win rate (after) | Expectancy (after) |
|---|---|---|---|---|---|---|
| None (current) | 91 | 89.0% | +0.032 | 325 | 89.5% | +0.031 |
| Daily 50 EMA must agree | 78 | 92.3% | +0.067 | 278 | 88.8% | +0.024 |

The daily-trend filter looked better before 2022 and worse after it, a classic sign of overfitting, so it is not used. The ML filter on these trades (see above) was rejected for the same reason.


## Monte Carlo (5,000 reshuffles of the trade sequence)

| Variant | Median max DD | Bad-case max DD (95th pct) | 5th pct return | Median return | P(loss) |
|---|---|---|---|---|---|
| Baseline | -60.4% | -80.5% | -76.2% | -42.2% | 82.7% |
| Advanced (+ ML filter) | -35.1% | -48.5% | -46.7% | -31.7% | 99.2% |
| High win rate (4h) | -4.8% | -9.1% | -0.8% | 10.5% | 6.4% |

## Yearly returns (out-of-sample)

| Year | Baseline | Advanced | High win rate (4h) |
|---|---|---|---|
| 2022 | 14.8% | 1.0% | 2.7% |
| 2023 | 4.1% | -19.9% | 2.6% |
| 2024 | -20.4% | -6.3% | 6.0% |
| 2025 | -19.1% | -1.1% | -1.4% |
| 2026 | -27.8% | -8.0% | 0.3% |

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


## By symbol and setup (high win rate 4h, out-of-sample)

| Symbol | Setup | Trades | Win rate | Expectancy (R) | PnL (USDT) |
|---|---|---|---|---|---|
| BTC_USDT | fixed | 120 | 90.0% | +0.034 | 418 |
| ETH_USDT | fixed | 109 | 89.0% | +0.025 | 266 |
| SOL_USDT | fixed | 96 | 89.6% | +0.035 | 359 |

Exit reasons: target 291, stop 34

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

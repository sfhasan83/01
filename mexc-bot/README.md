# MEXC futures bot (BTC, ETH, SOL)

A rules-based trading bot for MEXC USDT-M perpetual futures on BTC_USDT, ETH_USDT and SOL_USDT, with:

* the **baseline** strategy agreed in chat, and
* an **advanced** layer that adds regime detection, a trend + mean-reversion ensemble, a machine-learning trade filter and volatility-targeted sizing,

plus a realistic backtester, walk-forward validation, paper trading and (off by default) live trading.

> **Read this first.** No algorithm can guarantee profit or a high win rate in live markets. The goal here is a
> positive *expectancy* after costs with controlled drawdowns, verified on data the models never saw. Judge it on
> expectancy (average R per trade), drawdown and stability across years, not on win rate alone. Futures with
> leverage can lose money quickly. Only trade money you can afford to lose, and run paper mode first.

The latest results are in [`reports/backtest_report.md`](reports/backtest_report.md).

### Current results, in short (out-of-sample, March 2022 to November 2026)

| | Trades | Win rate | Expectancy | Return | Max drawdown |
|---|---|---|---|---|---|
| Baseline (1h) | 1260 | 39.5% | -0.029R | -44.5% | -64.5% |
| Advanced (1h, regime + ML) | 385 | 39.2% | -0.111R | -31.1% | -36.2% |
| **High win rate (4h)**, the default | 325 | **89.5%** | **+0.031R** | +10.4% | -7.4% |

* **High win rate (4h)** uses the same pullback entry on 4h candles. It takes the whole position at 0.5x 4h ATR
  and keeps a wide 3x ATR stop. It won about 90% of trades in 2022-2026 and stayed slightly profitable after fees.
  Every year was positive except 2025 (-1.4%), and all three coins were profitable. An earlier setting (1.0x target) was
  chosen strictly on 2020-2022 data and won 77.9% out-of-sample. The current 0.5x setting was picked after seeing
  the sensitivity table, so its numbers are somewhat optimistic. It also had the highest win rate before 2022 (89.0%).
* The catch with a high win rate: each win is about 0.17R and each loss is a full 1R, so about 6 wins pay for
  1 loss. The profit per trade is small (+10% over 4.7 years at 1% risk), and a run of losses still hurts.
* **Is it luck?** Statistically, the 4h edge has about a 6% chance of being zero or negative (95% interval
  -0.009R to +0.068R). That is encouraging but not proof. Paper trading adds the extra trades needed to confirm it.
* An ML filter on these trades was tested and did not help (kept and rejected trades won at the same rate), so it
  is not used. Above about 90%, the win rate can only rise by making wins even smaller, which costs profit.
* The 1h baseline has a small edge before costs (+0.097R), but fees, slippage and funding (about 0.13R per
  trade) make it lose. The regime/ML layer cut drawdown but added no edge.

---|---|---|---|---|---|
| Baseline | 1260 | 39.5% | -0.029R | -44.5% | -64.5% |
| Advanced | 385 | 39.2% | -0.111R | -31.1% | -36.2% |

* The baseline has a small real edge before costs (+0.097R per trade), but fees, slippage and funding cost about
  0.13R per trade on 1h stops, so it loses money net.
* The advanced layer cuts trades and drawdown, but it does not add edge: the mean-reversion leg loses, and the
  ML filter's out-of-sample picks were no better than the trades it rejected.
* The framework (honest costs, walk-forward, no look-ahead) is the valuable part. It is what showed this before
  any money was at risk, and it is what any next idea should be tested with.

---

## Strategy

### Baseline (as agreed)

| Part | Rule |
|---|---|
| Trend filter | Last completed 4h close above the 4h 200 EMA = longs only, below = shorts only |
| Entry | 1h pullback that touched the 21 EMA in the last 3 bars, then RSI(14) crosses up through 45 (longs) or down through 55 (shorts), with the close back on the trend side of the 21 EMA. Market order at the next 1h open |
| Stop | 1.5 x ATR(14) from entry |
| Exits | Half at 1.5R (resting limit), stop to breakeven, the rest trails the 21 EMA (exit at the next open after a 1h close through it) |
| Risk | 1% of equity per trade, isolated margin, max 3x leverage BTC/ETH and 2x SOL, max 2 positions (one per symbol), 3% daily loss stop (flatten and stop for the rest of the UTC day) |

### Advanced layer

Each part can be switched off in `mexcbot/config.py` (`AdvancedConfig`), and the report shows what each one adds.

1. **Market-regime detection.** A 3-state Gaussian hidden Markov model on 4h returns and volatility, fitted with
   Baum-Welch and used only through its *forward-filtered* probabilities (no look-ahead), plus 4h ADX.
   Trend entries are allowed only when ADX ≥ 20; mean-reversion entries only in calm ranges; risk is halved when
   the HMM puts > 60% probability on the turbulent state.
2. **Ensemble.** The trend-pullback setup plus a Bollinger-band mean-reversion setup (re-entry into the band after an
   RSI extreme, target the mid-band, 1.5 ATR stop, 24h time stop), routed by regime.
3. **ML signal filter (meta-labelling).** Gradient-boosted trees (`HistGradientBoostingClassifier`, shallow and
   regularised) estimate the probability that each candidate trade ends with R > 0 after costs. About 27 features,
   all known at the signal bar's close: momentum, distance to EMAs in ATRs, volatility and its ratio, Bollinger
   position and width, efficiency ratio, volume z-score, time of day, funding rate, BTC's own move, ADX and the HMM
   state probabilities. Trades below 50% are skipped; size scales from 50% to 100% of base risk with confidence.
4. **Volatility-targeted sizing.** Risk shrinks when 1-week realised volatility is above a 60% annualised target
   (down to 35% of base). Sizing can only **reduce** risk; it never goes above the agreed 1%.

### High win rate (4h)

The pullback rules on 4h candles (4h 200 EMA trend, pullback to the 4h 21 EMA, RSI 45/55 cross). The whole
position is closed at 0.5x 4h ATR profit (resting limit order), with a 3.0x 4h ATR stop and an 8-day time stop.
Same 1% risk, leverage caps, 2-position limit and 3% daily stop. Stops and targets are checked on 1h bars.

### Professional safeguards

* **Drawdown circuit breaker** (paper and live): if equity falls 12% below its peak, the bot stops opening trades.
  12% is about 1.6x the worst out-of-sample drawdown of the 4h strategy, so hitting it means the market is behaving
  differently from the test. Open positions keep their exchange-side stops. After you review what happened, run
  `python -m mexcbot reset-halt` to resume.
* **Statistics in the report:** a bootstrap confidence interval for each strategy's edge and the chance it is luck,
  plus a list of the filters that were tested and rejected.

### Validation

* **Walk-forward:** the first 18 months are training only. After that, the HMM and ML filter are refitted every
  3 months on past data only and traded on the next 3 months. All comparison numbers are out-of-sample.
* **Purging and embargo:** a training trade must have *finished* at least 48h before the test window starts, so no
  label overlaps the test period.
* **Costs:** taker 0.04%, maker 0.01% (set your real tier in `CostConfig`), 2/3/5 bps slippage on BTC/ETH/SOL market
  fills, historical funding every 8h (longs pay positive funding). MEXC only serves about 18 months of funding
  history; before that a 0.01% per 8h cost is charged to longs and shorts alike. Stops that gap fill at the worse open, and if a
  bar touches both stop and target, the stop is assumed to fill first.
* **Stress test** with doubled fees and slippage, and a **Monte Carlo** reshuffle of the trade sequence for a
  realistic range of drawdowns.
* **Unit tests** check that no feature, signal or regime probability changes when future data is removed, plus the
  trade mechanics, risk caps and the daily stop.

---

## Windows: one-click install

1. Unzip `MEXC-Bot-Windows.zip` somewhere simple, such as `C:\MEXC-Bot` (not inside OneDrive).
2. Open the `windows` folder and double-click **`INSTALL.bat`**. It installs Python 3.12 if needed (via winget),
   creates a private Python environment, installs the packages, runs the self-tests, downloads MEXC price
   history and puts shortcuts on your desktop. If Windows SmartScreen warns about the file, choose
   *More info* then *Run anyway*.
3. Double-click **MEXC Bot - Start Paper Trading** on your desktop. Keep the window open; the bot acts a
   minute after every hour. No API keys are needed and no real orders are sent.

The installer also adds **MEXC Bot - Signals Dashboard** (see below).

Other scripts in `windows\`: `Signals Report.bat`, `Backtest Report.bat`, `Bot Log.bat`, `Live Dry Run.bat` (needs API keys in `.env`,
still sends nothing) and `Reset Circuit Breaker.bat`. There is deliberately no shortcut for real live trading.

## Signals dashboard

`python -m mexcbot dashboard` (or the **MEXC Bot - Signals Dashboard** shortcut) opens a live page at
http://127.0.0.1:8765. It shows signals only and never places orders.

* **Header:** BTC dominance and 24h market-cap change (CoinGecko), Fear & Greed (alternative.me), last update and a
  *Refresh now* button. Auto-refresh runs every minute.
* **Banner:** the next "swing windows", the hours of the day with the biggest average moves per coin over the last
  60 days, and the last hour with a 2%+ move.
* **Tested 4h strategy strip:** the latest signal of the backtested strategy per coin, and the paper account if it
  is running.
* **One row per coin and timeframe (5m, 15m, 1h):**
  * the prediction for the next bar (LONG/SHORT) and its confidence;
  * *Bot says* UP/DOWN only at 60%+ confidence;
  * a TradingView-style rating, computed locally from moving averages and oscillators. It approximates TradingView's
    method, not their data;
  * the bar close time, entry, take profit (1.5 ATR) and stop loss (1.0 ATR);
  * the TP/SL result of the last finished call, and whether the previous call's direction was right;
  * the walk-forward hit rate and total R after costs;
  * the nearest support and resistance with bounces/touches.
* **Interactive:** filter coins and timeframes, show only "bot says" calls, sort by clicking a column header, and
  click a row to see its chart with entry, TP, SL, support and resistance lines.
* Choose coins with `DASHBOARD_COINS` in `.env` (e.g. add `XRP_USDT,DOGE_USDT`).

**Honest result:** walk-forward on a year of real 1h data, the short-term predictions were right 50-51% of the time.
Trading the TP/SL calls lost about 0.2 to 0.3R per trade after costs (`reports/signals_report.md`). 5m and 15m
calls pay relatively more in fees, so expect them to be worse; `python -m mexcbot signals-report` measures them on
your PC. Use the dashboard as market context. The strategy with a tested edge is the 4h one.

## Setup

Python 3.10 or newer.

```bash
cd mexc-bot
python -m venv .venv
# Windows: .venv\Scripts\activate     macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
python -m pytest -q tests          # should print "13 passed"
```

### API keys (only for live trading)

Backtest and paper modes use public market data and need **no keys**.

1. On MEXC, create an API key with **futures trading permission only**.
   * **Do not enable withdrawals** (or transfers).
   * **Bind the key to your server's IP address** (IP whitelist). A key without an IP whitelist can be used from anywhere if it leaks.
2. Copy `.env.example` to `.env` and fill in `MEXC_API_KEY` and `MEXC_API_SECRET`.
   `.env` is in `.gitignore` and must never be committed or shared.

---

## Running each mode

All commands run from the `mexc-bot` folder.

### 1. Download data

```bash
python -m mexcbot download              # 1h candles + funding since 2020 into data/
```

Run it again any time to append the newest candles.

### 2. Backtest

```bash
python -m mexcbot backtest                        # high-win-rate 4h (default), full history
python -m mexcbot backtest --strategy baseline    # agreed 1h baseline
python -m mexcbot backtest --strategy advanced    # regime/ML layer, walk-forward out-of-sample
python -m mexcbot report                # full comparison -> reports/backtest_report.md
```

`report` writes `backtest_report.md`, `equity_curve.png`, `metrics.json` and the trade lists to `reports/`.

### 3. Paper trading (recommended for several weeks before going live)

```bash
python -m mexcbot paper                         # high-win-rate 4h (default)
python -m mexcbot paper --strategy baseline     # or advanced (run "python -m mexcbot train" first)
```

The bot wakes a minute after each hour, updates the data, manages simulated positions with exactly the same rules
as the backtest and logs to `state/bot.log`. Trades go to `state/paper_<variant>_trades.csv`. State survives
restarts. Use `--once` to run a single cycle from cron or Windows Task Scheduler instead of keeping it running.
Re-run `train` about once a month so the models see recent data.

### 4. Live trading (off by default)

Live orders are sent only when **both** are true:

* `MEXC_LIVE_TRADING=true` in `.env`, **and**
* the command includes `--i-understand-the-risks`.

```bash
python -m mexcbot live                            # DRY-RUN: logs the orders it would send
python -m mexcbot live --i-understand-the-risks   # real orders, if MEXC_LIVE_TRADING=true
```

How live works:

* Entries are market orders. A **stop-market trigger order is placed on MEXC** immediately, so the position stays
  protected even if your computer or the bot goes down. A reduce-only limit order sits at the 1.5R target.
* Every hour the bot syncs positions, moves the stop to breakeven after the partial fill, exits on the 21 EMA trail,
  refreshes trigger orders before MEXC's 7-day expiry, and enforces the 3% daily loss stop.
* Leverage is set per symbol (3x BTC/ETH, 2x SOL, isolated). Position size comes from the 1% risk rule, so
  leverage only sets the margin used.

Before going live:

1. Run `live` in dry-run and read the logged orders.
2. Check the endpoints in `mexcbot/exchange.py` against MEXC's current futures API documentation. MEXC has at
   times limited futures order placement through the API to approved accounts; if order calls return an
   error saying so, live mode will not work on your account, while backtest and paper still do.
3. Start with the smallest possible balance and compare live fills with paper trades.

---

## Files

| Path | What it does |
|---|---|
| `mexcbot/config.py` | All settings: symbols, leverage caps, risk, costs, strategy and advanced parameters |
| `mexcbot/data.py` | MEXC public data download and CSV cache |
| `mexcbot/indicators.py` | EMA, RSI, ATR, ADX, Bollinger, efficiency ratio, causal multi-timeframe alignment |
| `mexcbot/signals.py` | Indicator frame, baseline and mean-reversion signals, ML features |
| `mexcbot/regime.py` | Gaussian HMM (Baum-Welch fit, causal forward filter), 4h ADX |
| `mexcbot/strategy.py` | Regime routing, ML meta-labelling, walk-forward, sizing, live decisions |
| `mexcbot/trade.py` | Trade state machine (stop, partial, breakeven, trail, fees, funding) |
| `mexcbot/backtest.py` | Portfolio engine shared by backtest and paper trading |
| `mexcbot/metrics.py` | Expectancy, profit factor, drawdown, Sharpe, Monte Carlo |
| `mexcbot/report.py` | Baseline vs advanced report |
| `mexcbot/exchange.py` | Signed MEXC futures REST client with dry-run |
| `mexcbot/runner.py` | Paper and live loops |
| `tests/` | Unit tests on synthetic data |

## Known limits

* The daily loss stop is checked on hourly closes, so a fast intrabar move can overshoot 3% before it triggers
  (each position's exchange-side stop still caps that position's loss).
* Backtests use 1h bars; the real order of highs and lows inside a bar is unknown, so fills are assumed
  pessimistically.
* The ML filter learns from a few hundred to a few thousand past trades. That is a small, noisy sample, which is
  why the trees are shallow and the threshold is fixed rather than tuned.

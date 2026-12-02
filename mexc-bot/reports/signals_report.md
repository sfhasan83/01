# Dashboard signals: do they hold up after costs?

Generated 2026-11-30 14:46 UTC. Every prediction comes from a model trained only on earlier bars. TP/SL trades use the dashboard's 1.5 ATR target and 1.0 ATR stop, a 12-bar time limit, stop-first when a bar touches both, and about 0.14% fees plus slippage per round trip.

| Coin | Timeframe | Bars tested | Direction hit rate | Share of 'bot says' calls | Costs per trade (R) | TP/SL trades | Avg R per trade | Total R |
|---|---|---|---|---|---|---|---|---|
| BTC_USDT | 1h | 8761 | 51.0% | 7.3% | 0.24 | 301 | -0.226 | -68.2 |
| ETH_USDT | 1h | 8761 | 51.0% | 8.9% | 0.18 | 325 | -0.192 | -62.5 |
| SOL_USDT | 1h | 8761 | 49.7% | 8.9% | 0.16 | 343 | -0.281 | -96.4 |

**How to read it.** A direction hit rate near 50% is a coin flip. Costs per trade show how much of each 1R risked goes to fees and slippage: on 5m bars the stop is so close that costs eat a large part of every trade. If the average R per trade is negative, trading these calls loses money, whatever the hit rate looks like. Use the dashboard as market context; the tested strategy is the 4h one in backtest_report.md.


**5m and 15m.** This report was built from the 1h history already downloaded. MEXC's API cannot be reached from the
machine that built it, so the 5m and 15m rows are missing here. Run `python -m mexcbot signals-report` (or the
"Signals Report" script in the `windows` folder) on your PC to add them. The dashboard also shows the same live
numbers in its "Hit rate · R" column. Expect them to be worse than 1h: a typical BTC 5m ATR is about a quarter
of the 1h ATR, so the same 0.14% round-trip cost takes roughly 0.6 to 1.0R per trade instead of about 0.2R.

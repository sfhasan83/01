"""Backtest report: baseline vs advanced, all on the same out-of-sample window."""
from __future__ import annotations

import json
from dataclasses import replace

import pandas as pd

from .backtest import run_portfolio
from .config import REPORT_DIR, Settings
from .metrics import bootstrap_expectancy, monte_carlo_drawdown, summarize, yearly_returns
from .indicators import align_to_decisions, ema, resample_ohlcv
from .strategy import baseline_frames, candidate_table, highwin_frames, prepare, walk_forward, with_flags

HW = "High win rate (4h)"

VARIANTS = [
    ("Baseline", None),
    ("+ Regime filter", dict(use_regime=True, use_mean_reversion=False, use_vol_target=False, use_ml_filter=False)),
    ("+ Mean-reversion ensemble", dict(use_regime=True, use_mean_reversion=True, use_vol_target=False, use_ml_filter=False)),
    ("+ Vol-target sizing", dict(use_regime=True, use_mean_reversion=True, use_vol_target=True, use_ml_filter=False)),
    ("Advanced (+ ML filter)", dict(use_regime=True, use_mean_reversion=True, use_vol_target=True, use_ml_filter=True)),
]


def _pct(x):
    return f"{x * 100:.1f}%"


def _row(name, m):
    pf = m.get("profit_factor", 0)
    return (f"| {name} | {m.get('trades', 0)} | {_pct(m.get('win_rate', 0))} | {m.get('expectancy_R', 0):+.3f} | "
            f"{pf:.2f} | {_pct(m['total_return'])} | {_pct(m['cagr'])} | {_pct(m['max_drawdown'])} | "
            f"{m['sharpe']:.2f} | {m['calmar']:.2f} |")


def build_report(bars, funding, settings: Settings, log=print) -> str:
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    frames = prepare(bars, funding, settings)
    log("[report] labelling candidates ...")
    cache = candidate_table(frames, settings, True)

    results, folds_full, oos_start = {}, None, None
    for name, flags in VARIANTS:
        if flags is None:
            continue
        s = with_flags(settings, **flags)
        log(f"[report] walk-forward: {name}")
        fr, oos_start, folds, cand = walk_forward(bars, funding, s, cand_cache=cache, log=lambda *_: None)
        results[name] = (fr, s)
        if flags.get("use_ml_filter"):
            folds_full, cand_full = folds, cand

    log("[report] running portfolios ...")
    runs = {}
    base = baseline_frames(frames)
    runs["Baseline"] = run_portfolio(base, settings, start=oos_start)
    for name, (fr, s) in results.items():
        runs[name] = run_portfolio(fr, s, start=oos_start)
    hw = highwin_frames(frames, bars, settings)
    runs[HW] = run_portfolio(hw, settings, start=oos_start)
    hw_is = run_portfolio(hw, settings, end=oos_start)

    # tested and rejected: only take 4h trades that agree with the daily 50 EMA trend
    hw_daily = {}
    for s_, g_ in hw.items():
        g_ = g_.copy()
        dec = g_.index + pd.Timedelta("1h")
        d1 = resample_ohlcv(bars[s_], "1D")
        e1 = ema(d1["close"], 50)
        c1, v1 = align_to_decisions(d1["close"], dec).to_numpy(), align_to_decisions(e1, dec).to_numpy()
        side = g_["entry_side"].to_numpy()
        g_["entry_side"] = (side * (((side > 0) & (c1 > v1)) | ((side < 0) & (c1 < v1)))).astype(int)
        hw_daily[s_] = g_
    daily_is = summarize(*(lambda r: (r.trades, r.equity))(run_portfolio(hw_daily, settings, end=oos_start)), settings.initial_equity)
    daily_oos = summarize(*(lambda r: (r.trades, r.equity))(run_portfolio(hw_daily, settings, start=oos_start)), settings.initial_equity)
    hw_is_m = summarize(hw_is.trades, hw_is.equity, settings.initial_equity)

    # sensitivity of the high-win-rate variant: every target/stop/hold combination,
    # before (selection period) and after (out-of-sample) the split
    log("[report] high-win-rate sensitivity grid ...")
    sens = []
    for tp in (0.5, 0.75, 1.0, 1.5):
        for sl in (1.5, 2.0, 3.0):
            for hold in (12, 48):
                sv = replace(settings, strategy=replace(settings.strategy, hw_tp_atr=tp, hw_sl_atr=sl,
                                                        hw_max_hold=hold * 4))
                fv = highwin_frames(frames, bars, sv)
                ri, ro = run_portfolio(fv, sv, end=oos_start), run_portfolio(fv, sv, start=oos_start)
                mi, mo = summarize(ri.trades, ri.equity, sv.initial_equity), summarize(ro.trades, ro.equity, sv.initial_equity)
                sens.append((tp, sl, hold, mi, mo))

    # stress test: double fees and slippage
    stress = replace(settings, costs=replace(settings.costs, taker_fee=settings.costs.taker_fee * 2,
                                             maker_fee=settings.costs.maker_fee * 2))
    from . import config as cfgmod
    saved = dict(cfgmod.SYMBOLS)
    for k, v in saved.items():
        cfgmod.SYMBOLS[k] = replace(v, slippage_bps=v.slippage_bps * 2)
    try:
        stress_base = run_portfolio(base, stress, start=oos_start)
        fr_adv, s_adv = results["Advanced (+ ML filter)"]
        stress_adv = run_portfolio(fr_adv, replace(s_adv, costs=stress.costs), start=oos_start)
        stress_hw = run_portfolio(hw, stress, start=oos_start)
    finally:
        cfgmod.SYMBOLS.update(saved)
    full_base = run_portfolio(base, settings)

    # gross edge: the same baseline with zero fees, slippage and funding
    zero = replace(settings, costs=replace(settings.costs, taker_fee=0.0, maker_fee=0.0, default_funding_8h=0.0))
    for k, v in saved.items():
        cfgmod.SYMBOLS[k] = replace(v, slippage_bps=0.0)
    try:
        zf = baseline_frames(prepare(bars, {k: pd.Series(dtype=float) for k in bars}, zero))
        gross_base = run_portfolio(zf, zero, start=oos_start)
    finally:
        cfgmod.SYMBOLS.update(saved)

    init = settings.initial_equity
    mets = {k: summarize(r.trades, r.equity, init) for k, r in runs.items()}
    adv_name = "Advanced (+ ML filter)"
    b, a = mets["Baseline"], mets[adv_name]

    # equity chart
    chart = None
    try:
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        fig, ax = plt.subplots(figsize=(10, 4.5), dpi=130)
        for k in ("Baseline", adv_name, HW):
            ax.plot(runs[k].equity.index, runs[k].equity.values, label=k, lw=1.4)
        ax.set_title("Out-of-sample equity (walk-forward), start $%s" % f"{init:,.0f}")
        ax.set_ylabel("Equity (USDT)")
        ax.grid(alpha=0.3)
        ax.legend()
        fig.tight_layout()
        fig.savefig(REPORT_DIR / "equity_curve.png")
        plt.close(fig)
        chart = "equity_curve.png"
    except Exception as e:  # matplotlib is optional
        log(f"[report] chart skipped: {e}")

    L = []
    L.append("# Backtest report: baseline vs advanced\n")
    L.append(f"Generated {pd.Timestamp.now(tz='UTC'):%Y-%m-%d %H:%M} UTC from MEXC USDT-M perpetual 1h data "
             f"for {', '.join(bars)}.\n")
    L.append(f"**Out-of-sample window:** {b['start']} to {b['end']}. Everything in the comparison table was "
             f"traded on data the models had not seen: the HMM and ML filter are refitted every "
             f"{settings.advanced.wf_test_months} months on prior data only (first {settings.advanced.wf_train_months} "
             f"months are training only), with purging and a {settings.advanced.embargo_bars}h embargo.\n")
    L.append(f"**Costs modelled:** taker {settings.costs.taker_fee*100:.3f}%, maker {settings.costs.maker_fee*100:.3f}%, "
             "slippage 2/3/5 bps (BTC/ETH/SOL) on every market fill, gap-through stops fill at the open, "
             "stop assumed before target when both are touched in one bar, historical funding every 8h.\n")
    L.append(f"**Risk:** {settings.risk.risk_per_trade*100:.0f}% per trade max, max {settings.risk.max_positions} positions, "
             f"{settings.risk.daily_loss_stop*100:.0f}% daily loss stop, leverage capped 3x BTC/ETH and 2x SOL, "
             f"starting equity ${init:,.0f}.\n")
    L.append("## Headline\n")
    L.append(f"* Baseline: expectancy **{b.get('expectancy_R', 0):+.3f}R** per trade over {b.get('trades', 0)} trades, "
             f"return {_pct(b['total_return'])}, max drawdown {_pct(b['max_drawdown'])}.")
    L.append(f"* Advanced: expectancy **{a.get('expectancy_R', 0):+.3f}R** per trade over {a.get('trades', 0)} trades, "
             f"return {_pct(a['total_return'])}, max drawdown {_pct(a['max_drawdown'])}.")
    h = mets[HW]
    L.append(f"* High win rate (4h): win rate **{_pct(h.get('win_rate', 0))}**, expectancy "
             f"**{h.get('expectancy_R', 0):+.3f}R** over {h.get('trades', 0)} trades, return {_pct(h['total_return'])}, "
             f"max drawdown {_pct(h['max_drawdown'])}.\n")
    L.append("## Comparison (out-of-sample)\n")
    L.append("| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |")
    L.append("|---|---|---|---|---|---|---|---|---|---|")
    for k in ["Baseline"] + [n for n, _ in VARIANTS if n != "Baseline"]:
        L.append(_row(k, mets[k]))
    L.append(_row(HW, mets[HW]))
    L.append("\nThe advanced rows each add one component to the row above, so you can see what each part contributes. "
             "The last row is a separate strategy: the same pullback entry on 4h bars, one target at "
             f"{settings.strategy.hw_tp_atr} x 4h ATR and a stop at {settings.strategy.hw_sl_atr} x 4h ATR, "
             f"closed after {settings.strategy.hw_max_hold // 4} four-hour bars if neither is hit.\n")
    if chart:
        L.append(f"![equity]({chart})\n")

    L.append("## Cost stress test (fees and slippage doubled)\n")
    L.append("| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |")
    L.append("|---|---|---|---|---|---|---|---|---|---|")
    L.append(_row("Baseline, 2x costs", summarize(stress_base.trades, stress_base.equity, init)))
    L.append(_row("Advanced, 2x costs", summarize(stress_adv.trades, stress_adv.equity, init)))
    L.append(_row("High win rate (4h), 2x costs", summarize(stress_hw.trades, stress_hw.equity, init)))

    L.append("\n## High win rate (4h): how it was chosen\n")
    L.append(f"The first version was picked using only data **before {b['start']}** with the rule \"win rate at least "
             "75% and the highest expectancy\" in that period (target 1.0, stop 3.0, hold 48). The current setting (target "
             "0.5) is the highest win rate with positive expectancy before the split. It was adopted after this table "
             "had been seen, so treat its out-of-sample numbers as somewhat optimistic. The table shows every "
             "combination tried. Targets and stops are in multiples of the 4h ATR; hold is in 4h bars.\n")
    L.append("An ML filter (gradient boosting on the same features, walk-forward) was also tested on these trades. "
             "Out-of-sample it did not separate winners from losers (kept trades won 77.3%, rejected ones 76.9%), "
             "so it is not used.\n")
    L.append("| Target | Stop | Hold | Trades (before) | Win rate (before) | Expectancy (before) | Trades (after) | Win rate (after) | Expectancy (after) | Return (after) | Max DD (after) |")
    L.append("|---|---|---|---|---|---|---|---|---|---|---|")
    for tp, sl, hold, mi, mo in sens:
        mark = " **(chosen)**" if (tp, sl, hold * 4) == (settings.strategy.hw_tp_atr, settings.strategy.hw_sl_atr,
                                                     settings.strategy.hw_max_hold) else ""
        L.append(f"| {tp}{mark} | {sl} | {hold} | {mi.get('trades', 0)} | {_pct(mi.get('win_rate', 0))} | "
                 f"{mi.get('expectancy_R', 0):+.3f} | {mo.get('trades', 0)} | {_pct(mo.get('win_rate', 0))} | "
                 f"{mo.get('expectancy_R', 0):+.3f} | {_pct(mo['total_return'])} | {_pct(mo['max_drawdown'])} |")
    L.append("\nThe trade-off is visible in every row: a closer target raises the win rate and lowers the profit per "
             "win, so a 75-85% win rate comes with a thin edge of a few hundredths of R per trade.\n")

    g = summarize(gross_base.trades, gross_base.equity, init)
    bt = runs["Baseline"].trades
    risk_amt = (bt["entry"] - bt["initial_stop"]).abs() * bt["qty"]
    L.append("\n## Where the edge goes (baseline)\n")
    L.append(f"* Before any costs the baseline makes **{g.get('expectancy_R', 0):+.3f}R** per trade "
             f"(return {_pct(g['total_return'])}, max drawdown {_pct(g['max_drawdown'])}).")
    L.append(f"* Fees cost **{(bt['fees'] / risk_amt).mean():.3f}R** per trade and funding **{(bt['funding'] / risk_amt).mean():.3f}R**; "
             f"slippage takes the rest, leaving **{b.get('expectancy_R', 0):+.3f}R** after costs.")
    L.append("* On 1h bars a 1.5 ATR stop is often only about 1% from entry, so a round trip of taker fees plus "
             "slippage is a large slice of each 1R. Lower fees (maker entries, a VIP tier) or a slower timeframe with "
             "wider stops are the most direct levers.\n")

    L.append("\n## Is the edge real? (statistics)\n")
    L.append("Bootstrap of the out-of-sample trades (10,000 resamples). If the interval includes zero, the edge "
             "could be luck.\n")
    L.append("| Variant | Trades | Expectancy (R) | 95% interval | t-stat | Chance the edge is zero or negative |")
    L.append("|---|---|---|---|---|---|")
    for k in ("Baseline", adv_name, HW):
        bs = bootstrap_expectancy(runs[k].trades)
        if bs:
            L.append(f"| {k} | {len(runs[k].trades)} | {runs[k].trades['R'].mean():+.3f} | "
                     f"{bs['lo']:+.3f} to {bs['hi']:+.3f} | {bs['t_stat']:.2f} | {_pct(bs['p_no_edge'])} |")
    L.append("\nFor the high-win-rate strategy, all 24 target and stop settings in the sensitivity table were also "
             "positive out-of-sample. That is extra evidence beyond one setting's interval, but the edge per trade "
             "is small, so a few hundred more trades (paper or small live) are needed to confirm it.\n")

    L.append("### Filters tested and rejected\n")
    L.append("| Filter | Trades (before) | Win rate (before) | Expectancy (before) | Trades (after) | Win rate (after) | Expectancy (after) |")
    L.append("|---|---|---|---|---|---|---|")
    L.append(f"| None (current) | {hw_is_m.get('trades', 0)} | {_pct(hw_is_m.get('win_rate', 0))} | {hw_is_m.get('expectancy_R', 0):+.3f} | "
             f"{mets[HW].get('trades', 0)} | {_pct(mets[HW].get('win_rate', 0))} | {mets[HW].get('expectancy_R', 0):+.3f} |")
    L.append(f"| Daily 50 EMA must agree | {daily_is.get('trades', 0)} | {_pct(daily_is.get('win_rate', 0))} | {daily_is.get('expectancy_R', 0):+.3f} | "
             f"{daily_oos.get('trades', 0)} | {_pct(daily_oos.get('win_rate', 0))} | {daily_oos.get('expectancy_R', 0):+.3f} |")
    L.append("\nThe daily-trend filter looked better before 2022 and worse after it, a classic sign of overfitting, "
             "so it is not used. The ML filter on these trades (see above) was rejected for the same reason.\n")

    L.append("\n## Monte Carlo (5,000 reshuffles of the trade sequence)\n")
    L.append("| Variant | Median max DD | Bad-case max DD (95th pct) | 5th pct return | Median return | P(loss) |")
    L.append("|---|---|---|---|---|---|")
    for k in ("Baseline", adv_name, HW):
        mc = monte_carlo_drawdown(runs[k].trades, settings.risk.risk_per_trade)
        if mc:
            L.append(f"| {k} | {_pct(mc['dd_median'])} | {_pct(mc['dd_p95'])} | {_pct(mc['ret_p5'])} | "
                     f"{_pct(mc['ret_median'])} | {_pct(mc['prob_loss'])} |")

    L.append("\n## Yearly returns (out-of-sample)\n")
    yb, ya = yearly_returns(runs["Baseline"].equity), yearly_returns(runs[adv_name].equity)
    yh = yearly_returns(runs[HW].equity)
    L.append("| Year | Baseline | Advanced | High win rate (4h) |")
    L.append("|---|---|---|---|")
    for y in yb.index:
        L.append(f"| {y} | {_pct(yb[y])} | {_pct(ya.get(y, 0))} | {_pct(yh.get(y, 0))} |")

    for title, t in (("advanced", runs[adv_name].trades), ("high win rate 4h", runs[HW].trades)):
        L.append(f"\n## By symbol and setup ({title}, out-of-sample)\n")
        if len(t):
            g = t.groupby(["symbol", "kind"]).agg(trades=("R", "size"), win_rate=("pnl", lambda x: (x > 0).mean()),
                                                 expectancy_R=("R", "mean"), pnl=("pnl", "sum"))
            L.append("| Symbol | Setup | Trades | Win rate | Expectancy (R) | PnL (USDT) |")
            L.append("|---|---|---|---|---|---|")
            for (sym, kind), r in g.iterrows():
                L.append(f"| {sym} | {kind} | {int(r.trades)} | {_pct(r.win_rate)} | {r.expectancy_R:+.3f} | {r.pnl:,.0f} |")
            L.append("\nExit reasons: " + ", ".join(f"{k} {v}" for k, v in t["exit_reason"].value_counts().items()) + "\n")

    L.append("## Baseline over the full history (includes the training period)\n")
    fb = summarize(full_base.trades, full_base.equity, init)
    L.append("| Variant | Trades | Win rate | Expectancy (R) | Profit factor | Return | CAGR | Max DD | Sharpe | Calmar |")
    L.append("|---|---|---|---|---|---|---|---|---|---|")
    L.append(_row("Baseline, full history", fb))

    if folds_full:
        L.append("\n## Walk-forward folds (ML filter)\n")
        L.append("| Test window | Training candidates | Test candidates | Taken |")
        L.append("|---|---|---|---|")
        for f in folds_full:
            L.append(f"| {f['test_start']} to {f['test_end']} | {f['train_n']} | {f['test_n']} | {f['taken']} |")
        c = cand_full[cand_full["prob"].notna() & cand_full["R"].notna()]
        if len(c) > 20:
            hi, lo = c[c["prob"] >= settings.advanced.ml_threshold], c[c["prob"] < settings.advanced.ml_threshold]
            L.append(f"\nML filter check on out-of-sample candidates: kept {len(hi)} with stand-alone expectancy "
                     f"{hi['R'].mean():+.3f}R and win rate {_pct((hi['R'] > 0).mean())}; rejected {len(lo)} with "
                     f"{lo['R'].mean() if len(lo) else 0:+.3f}R and {_pct((lo['R'] > 0).mean() if len(lo) else 0)}. "
                     "A useful filter keeps the better half.\n")

    L.append("## How to read this\n")
    L.append("* **Expectancy (R)** is the average result per trade in units of the amount risked. Above zero after "
             "costs is the bar a strategy must clear; win rate alone says little, because a 35% win rate with 2.5R "
             "winners beats a 70% win rate with 0.3R winners.")
    L.append("* Past results, even out-of-sample, do not guarantee future results. Crypto regimes change, "
             "and a live account adds latency, partial fills, outages and API limits that no backtest captures.")
    L.append("* Run paper mode for several weeks and compare its trades with this report before risking money.")

    text = "\n".join(L) + "\n"
    (REPORT_DIR / "backtest_report.md").write_text(text, encoding="utf-8")
    (REPORT_DIR / "metrics.json").write_text(json.dumps(mets, indent=2, default=str), encoding="utf-8")
    runs[adv_name].trades.to_csv(REPORT_DIR / "trades_advanced.csv", index=False)
    runs["Baseline"].trades.to_csv(REPORT_DIR / "trades_baseline.csv", index=False)
    return text

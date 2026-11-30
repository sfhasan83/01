"""Honest walk-forward check of the dashboard's short-term signals, after costs.

``python -m mexcbot signals-report`` downloads recent 5m/15m/1h bars from MEXC and
writes reports/signals_report.md.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import numpy as np
import pandas as pd

from .config import REPORT_DIR
from .data import drop_unclosed, fetch_klines
from .indicators import atr
from .signals_engine import ROUND_TRIP_COST, SL_ATR, STRONG_CONF, evaluate, walk_forward_probs

HISTORY = {"5m": ("Min5", timedelta(days=30)), "15m": ("Min15", timedelta(days=90)), "1h": ("Min60", timedelta(days=365))}


def evaluate_frame(df: pd.DataFrame) -> dict:
    p = walk_forward_probs(df)
    ev = evaluate(df, p, window=len(df))
    a = atr(df, 14)
    cost_r = float((df["close"] * ROUND_TRIP_COST / (SL_ATR * a)).median())
    conf = np.maximum(p, 1 - p)
    return {**ev, "strong_share": float((conf >= STRONG_CONF).mean()), "cost_R": cost_r,
            "R_per_trade": ev["total_R"] / ev["trades"] if ev["trades"] else np.nan, "bars": len(df)}


def build(coins: list[str], log=print) -> str:
    now = datetime.now(timezone.utc)
    rows = []
    for c in coins:
        for tf, (code, span) in HISTORY.items():
            log(f"[signals] {c} {tf} ...")
            df = drop_unclosed(fetch_klines(c, now - span, now, interval=code).astype(float), pd.Timestamp(now))
            rows.append({"coin": c, "tf": tf, **evaluate_frame(df)})
    return write(rows)


def write(rows: list[dict]) -> str:
    L = ["# Dashboard signals: do they hold up after costs?\n",
         f"Generated {pd.Timestamp.now(tz='UTC'):%Y-%m-%d %H:%M} UTC. Every prediction comes from a model trained only "
         "on earlier bars. TP/SL trades use the dashboard's 1.5 ATR target and 1.0 ATR stop, a 12-bar time limit, "
         "stop-first when a bar touches both, and about 0.14% fees plus slippage per round trip.\n",
         "| Coin | Timeframe | Bars tested | Direction hit rate | Share of 'bot says' calls | Costs per trade (R) | TP/SL trades | Avg R per trade | Total R |",
         "|---|---|---|---|---|---|---|---|---|"]
    for r in rows:
        L.append(f"| {r['coin']} | {r['tf']} | {r['bars']} | {r['hit_rate']*100:.1f}% | {r['strong_share']*100:.1f}% | "
                 f"{r['cost_R']:.2f} | {r['trades']} | {r['R_per_trade']:+.3f} | {r['total_R']:+.1f} |")
    L.append("\n**How to read it.** A direction hit rate near 50% is a coin flip. Costs per trade show how much of each 1R "
             "risked goes to fees and slippage: on 5m bars the stop is so close that costs eat a large part of every trade. "
             "If the average R per trade is negative, trading these calls loses money, whatever the hit rate looks like. "
             "Use the dashboard as market context; the tested strategy is the 4h one in backtest_report.md.\n")
    text = "\n".join(L) + "\n"
    REPORT_DIR.mkdir(parents=True, exist_ok=True)
    (REPORT_DIR / "signals_report.md").write_text(text, encoding="utf-8")
    return text

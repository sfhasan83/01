"""Portfolio backtester (bar by bar, 1h).

Each symbol frame must carry, per bar (decided at that bar's close):
``entry_side`` (+1/-1/0), ``entry_kind`` ("trend"/"mr"), ``risk_mult`` (0..1)
and ``target_dist`` (distance to the first target, mr only), plus OHLC,
``ema21``, ``atr`` and ``fund_rate`` (funding charged at that bar's close).

Portfolio rules (agreed in chat): 1% equity risk per trade at most, isolated
margin with per-symbol leverage caps, max 2 open positions, one per symbol,
and a 3% daily loss stop that flattens everything until the next UTC day.
"""
from __future__ import annotations

from dataclasses import dataclass

import numpy as np
import pandas as pd

from .config import SYMBOLS, Settings
from .trade import Trade

BAR = pd.Timedelta("1h")


def funding_per_bar(index: pd.DatetimeIndex, funding: pd.Series | None, default_8h: float):
    """Funding settled at each bar's close (0 when no settlement).

    Returns (rates, assumed) where ``assumed`` marks settlements with no history,
    which are charged as a cost to longs and shorts alike.
    """
    close_t = index + BAR
    is_settle = (close_t.hour % 8 == 0) & (close_t.minute == 0)
    if funding is not None and len(funding):
        f = funding.copy()
        f.index = f.index.floor("h")
        f = f[~f.index.duplicated(keep="last")]
        vals = f.reindex(close_t).to_numpy()
        covered = (close_t >= f.index[0]) & (close_t <= f.index[-1] + pd.Timedelta("8h"))
        assumed = is_settle & ~covered
        out = np.where(~np.isnan(vals), vals, np.where(assumed, default_8h, 0.0))
    else:
        assumed = np.asarray(is_settle)
        out = np.where(assumed, default_8h, 0.0)
    return out, np.asarray(assumed)


@dataclass
class Result:
    trades: pd.DataFrame
    equity: pd.Series
    settings: Settings


def max_hold_for(kind: str, st) -> int:
    return {"trend": st.max_hold_bars, "mr": st.mr_max_hold, "fixed": st.hw_max_hold}[kind]


class Engine:
    """Portfolio state machine. ``step`` processes one 1h bar for every symbol.

    The backtester and paper trading both drive this class, so paper results
    follow exactly the same fill and risk rules as the backtest.
    """

    def __init__(self, settings: Settings, dd_halt: float | None = None):
        self.settings = settings
        self.dd_halt = dd_halt          # None in backtests; set for paper trading
        self.peak_eq = settings.initial_equity
        self.halted_dd = False
        self.equity0 = settings.initial_equity
        self.closed_pnl = 0.0
        self.open: dict[str, Trade] = {}
        self.pending: list[dict] = []
        self.done: list[Trade] = []
        self.eq_times: list = []
        self.eq_vals: list = []
        self.day = None
        self.day_start_eq = self.equity0
        self.halted_day = None
        self.last_close: dict[str, float] = {}
        self.last_t = None

    def mtm(self) -> float:
        e = self.equity0 + self.closed_pnl
        for s, tr in self.open.items():
            e += tr.realized_pnl() + tr.unrealized(self.last_close.get(s, tr.entry_price))
        return e

    def _finish(self, s):
        tr = self.open.pop(s)
        self.closed_pnl += tr.realized_pnl()
        self.done.append(tr)
        return tr

    def _open(self, p: dict, t, o: float):
        risk, costs, st = self.settings.risk, self.settings.costs, self.settings.strategy
        s = p["symbol"]
        spec = SYMBOLS[s]
        slip = spec.slippage_bps / 1e4
        side = p["side"]
        entry = o * (1 + side * slip)
        stop_dist = p["stop_dist"]
        eq = self.mtm()
        qty = eq * risk.risk_per_trade * p["mult"] / stop_dist
        max_notional = spec.max_leverage * eq / risk.max_positions  # isolated-margin budget per slot
        qty = min(qty, max_notional / entry)
        if qty <= 0:
            return None
        if p["kind"] == "trend":
            target = entry + side * st.partial_r * stop_dist
        else:
            target = entry + side * p["tdist"]
        tr = Trade(symbol=s, side=side, kind=p["kind"], signal_time=p["time"], entry_time=t,
                   entry_price=entry, stop=entry - side * stop_dist, qty=qty, target=target,
                   risk_amount=qty * stop_dist, partial_fraction=st.partial_fraction,
                   max_hold=max_hold_for(p["kind"], st),
                   taker_fee=costs.taker_fee, maker_fee=costs.maker_fee, slippage=slip,
                   meta={"mult": p["mult"], "prob": p.get("prob", np.nan)})
        self.open[s] = tr
        return tr

    def step(self, t: pd.Timestamp, bars: dict[str, dict], signals: list[dict] | None = None) -> list[str]:
        """Process the bar that opened at ``t``.

        ``bars[symbol]`` holds o, h, l, c, ema21, fund (funding rate settled at the close).
        ``signals`` are entry candidates decided at this bar's close (dicts with
        symbol, time, side, kind, stop_dist, mult, tdist); they fill next bar.
        Returns human-readable events.
        """
        risk = self.settings.risk
        events = []
        d = (t + BAR).normalize()
        if d != self.day:
            self.day = d
            self.day_start_eq = self.mtm()

        # 1) fill pending entries at this open
        for p in self.pending:
            s = p["symbol"]
            if s not in bars or s in self.open or len(self.open) >= risk.max_positions or self.halted_day == d:
                continue
            tr = self._open(p, t, bars[s]["o"])
            if tr:
                events.append(f"OPEN {s} {'LONG' if tr.side > 0 else 'SHORT'} {tr.kind} qty={tr.qty:.6g} "
                              f"@ {tr.entry_price:.6g} stop {tr.stop:.6g} target {tr.target:.6g}")
        self.pending = []

        # 2) advance open trades
        for s in list(self.open):
            b = bars.get(s)
            if b is None:
                continue
            tr = self.open[s]
            n_before = len(tr.fills)
            tr.on_bar(t, b["o"], b["h"], b["l"], b["c"], b["ema21"])
            for f in tr.fills[n_before:]:
                events.append(f"{f.reason.upper()} {s} qty={f.qty:.6g} @ {f.price:.6g}")
            if not tr.closed and b.get("fund"):
                tr.apply_funding(b["c"], b["fund"], b.get("fund_assumed", False))
            if tr.closed:
                self._finish(s)
        for s, b in bars.items():
            self.last_close[s] = b["c"]

        # 3) daily loss stop
        eq = self.mtm()
        if eq <= self.day_start_eq * (1 - risk.daily_loss_stop) and self.halted_day != d:
            self.halted_day = d
            events.append(f"DAILY LOSS STOP hit (equity {eq:,.2f} vs day start {self.day_start_eq:,.2f})")
            for s in list(self.open):
                self.open[s].force_close(t, self.last_close[s], "daily_stop")
                self._finish(s)
            eq = self.mtm()
        self.eq_times.append(t + BAR)
        self.eq_vals.append(eq)
        self.last_t = t
        self.peak_eq = max(getattr(self, "peak_eq", eq), eq)
        if getattr(self, "dd_halt", None) and not getattr(self, "halted_dd", False) \
                and eq <= self.peak_eq * (1 - self.dd_halt):
            self.halted_dd = True
            events.append(f"DRAWDOWN CIRCUIT BREAKER: equity {eq:,.2f} is {self.dd_halt:.0%} below peak "
                          f"{self.peak_eq:,.2f}; no new trades until reset-halt")

        # 4) queue new signals
        if self.halted_day != d and not getattr(self, "halted_dd", False) and signals:
            cands = [c for c in signals if c["symbol"] not in self.open and c["mult"] > 0
                     and np.isfinite(c["stop_dist"]) and c["stop_dist"] > 0]
            self.pending = sorted(cands, key=lambda x: -x["mult"])
        return events

    def result(self) -> "Result":
        trades = trades_frame(self.done)
        return Result(trades, pd.Series(self.eq_vals, index=pd.DatetimeIndex(self.eq_times), name="equity"),
                      self.settings)


def run_portfolio(frames: dict[str, pd.DataFrame], settings: Settings,
                  start: pd.Timestamp | None = None, end: pd.Timestamp | None = None) -> Result:
    st = settings.strategy
    syms = list(frames)
    timeline = pd.DatetimeIndex(sorted(set().union(*[frames[s].index for s in syms])))
    if start is not None:
        timeline = timeline[timeline >= start]
    if end is not None:
        timeline = timeline[timeline < end]

    arr = {}
    for s in syms:
        f = frames[s]
        arr[s] = {"pos": {t: i for i, t in enumerate(f.index)},
                  **{k: f[col].to_numpy() for k, col in
                     [("o", "open"), ("h", "high"), ("l", "low"), ("c", "close"), ("ema21", "ema21"),
                      ("atr", "atr"), ("side", "entry_side"), ("kind", "entry_kind"), ("mult", "risk_mult"),
                      ("tdist", "target_dist"), ("fund", "fund_rate"),
                      ("fund_assumed", "fund_assumed")]}}
        arr[s]["sd"] = (f["stop_dist"].to_numpy() if "stop_dist" in f
                        else st.stop_atr * f["atr"].to_numpy())

    eng = Engine(settings)
    for t in timeline:
        bars, sigs = {}, []
        for s in syms:
            a = arr[s]
            i = a["pos"].get(t)
            if i is None:
                continue
            bars[s] = {"o": a["o"][i], "h": a["h"][i], "l": a["l"][i], "c": a["c"][i],
                       "ema21": a["ema21"][i], "fund": a["fund"][i],
                       "fund_assumed": bool(a["fund_assumed"][i])}
            if a["side"][i] != 0 and np.isfinite(a["atr"][i]):
                sigs.append({"symbol": s, "time": t, "side": int(a["side"][i]), "kind": a["kind"][i],
                             "stop_dist": float(a["sd"][i]), "mult": float(a["mult"][i]),
                             "tdist": float(a["tdist"][i])})
        eng.step(t, bars, sigs)
    for s in list(eng.open):  # mark open trades at the last close
        eng.open[s].force_close(timeline[-1], eng.last_close[s], "end")
        eng._finish(s)
    return eng.result()


def trades_frame(trades: list[Trade]) -> pd.DataFrame:
    rows = []
    for tr in trades:
        rows.append({
            "symbol": tr.symbol, "side": "long" if tr.side > 0 else "short", "kind": tr.kind,
            "signal_time": tr.signal_time, "entry_time": tr.entry_time, "exit_time": tr.exit_time,
            "entry": tr.entry_price, "initial_stop": tr.initial_stop, "qty": tr.qty,
            "pnl": tr.realized_pnl(), "fees": tr.fees(), "funding": tr.funding_paid,
            "R": tr.r_multiple(), "exit_reason": tr.exit_reason(), "bars": tr.bars_held,
            "risk_mult": tr.meta.get("mult", 1.0),
        })
    df = pd.DataFrame(rows)
    if len(df):
        df = df.sort_values("entry_time").reset_index(drop=True)
    return df

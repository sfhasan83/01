"""Trade state machine shared by the backtester, the ML labeller and paper trading.

One ``Trade`` follows the agreed exit rules bar by bar:

* initial stop at 1.5x ATR from entry;
* trend trades take ``partial_fraction`` at ``partial_r`` R (resting limit, maker fee),
  then move the stop to breakeven and trail the rest: exit at the next open after
  a 1h close on the wrong side of the 21 EMA;
* mean-reversion trades take everything at the Bollinger mid-band, with a time stop.

Fill assumptions are deliberately pessimistic: if a bar touches both the stop
and the target, the stop is assumed to fill first, and stops that gap fill at
the (worse) open, plus slippage.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import pandas as pd


@dataclass
class Fill:
    time: pd.Timestamp
    price: float
    qty: float          # positive quantity closed (or opened, for the entry fill)
    fee: float
    reason: str


@dataclass
class Trade:
    symbol: str
    side: int                 # +1 long, -1 short
    kind: str                 # "trend" | "mr" | "fixed" (one target, no trail)
    signal_time: pd.Timestamp
    entry_time: pd.Timestamp
    entry_price: float
    stop: float
    qty: float
    target: float             # partial target (trend) or full target (mr)
    risk_amount: float        # money at risk at the initial stop (for R multiples)
    partial_fraction: float = 0.5
    max_hold: int = 24 * 14
    taker_fee: float = 0.0004
    maker_fee: float = 0.0001
    slippage: float = 0.0002  # fraction of price
    meta: dict = field(default_factory=dict)

    remaining: float = field(init=False)
    initial_stop: float = field(init=False)
    partial_done: bool = field(init=False, default=False)
    exit_next_open: str | None = field(init=False, default=None)
    bars_held: int = field(init=False, default=0)
    fills: list[Fill] = field(init=False, default_factory=list)
    funding_paid: float = field(init=False, default=0.0)
    closed: bool = field(init=False, default=False)
    exit_time: pd.Timestamp | None = field(init=False, default=None)

    def __post_init__(self):
        self.remaining = self.qty
        self.initial_stop = self.stop
        self.fills.append(Fill(self.entry_time, self.entry_price, self.qty,
                               self.entry_price * self.qty * self.taker_fee, "entry"))

    # ----------------------------------------------------------------- helpers
    def _close(self, time, price, qty, fee_rate, reason):
        qty = min(qty, self.remaining)
        if qty <= 0:
            return
        self.fills.append(Fill(time, price, qty, price * qty * fee_rate, reason))
        self.remaining -= qty
        if self.remaining <= 1e-12:
            self.remaining = 0.0
            self.closed = True
            self.exit_time = time

    def _slip(self, price: float, closing: bool) -> float:
        # Closing a long sells (worse = lower); closing a short buys (worse = higher).
        direction = -self.side if closing else self.side
        return price * (1 + direction * self.slippage)

    # --------------------------------------------------------------- bar logic
    def on_bar(self, t: pd.Timestamp, o: float, h: float, l: float, c: float,
               trail_ref: float | None) -> None:
        """Advance the trade through one bar (indexed by open time ``t``)."""
        if self.closed:
            return
        s = self.side

        # 1) exits decided at the previous close fill at this open
        if self.exit_next_open:
            self._close(t, self._slip(o, True), self.remaining, self.taker_fee, self.exit_next_open)
            return

        self.bars_held += 1

        # 2) stop first (pessimistic)
        stop_hit = (l <= self.stop) if s > 0 else (h >= self.stop)
        if stop_hit:
            gap = (o <= self.stop) if s > 0 else (o >= self.stop)
            px = o if gap else self.stop
            reason = "breakeven" if self.partial_done else "stop"
            self._close(t, self._slip(px, True), self.remaining, self.taker_fee, reason)
            return

        # 3) target (resting limit: no slippage, maker fee, better price on gaps)
        if not (self.kind == "trend" and self.partial_done):
            tgt_hit = (h >= self.target) if s > 0 else (l <= self.target)
            if tgt_hit:
                px = max(o, self.target) if s > 0 else min(o, self.target)
                if self.kind == "trend":
                    self._close(t, px, self.qty * self.partial_fraction, self.maker_fee, "partial")
                    self.partial_done = True
                    self.stop = self.entry_price
                    # unknown intrabar order: if it closed back through entry, assume BE hit
                    if (c <= self.entry_price) if s > 0 else (c >= self.entry_price):
                        self._close(t, self._slip(self.entry_price, True), self.remaining,
                                    self.taker_fee, "breakeven")
                        return
                else:
                    self._close(t, px, self.remaining, self.maker_fee, "target")
                    return

        # 4) decisions at the close, executed next open
        if self.kind == "trend" and self.partial_done and trail_ref is not None:
            if (c < trail_ref) if s > 0 else (c > trail_ref):
                self.exit_next_open = "trail"
        if self.bars_held >= self.max_hold:
            self.exit_next_open = "time"

    def force_close(self, t, price, reason):
        if not self.closed:
            self._close(t, self._slip(price, True), self.remaining, self.taker_fee, reason)

    def apply_funding(self, mark: float, rate: float, always_pay: bool = False) -> float:
        """Longs pay positive funding, shorts receive it. Returns the cost (+ = paid).

        ``always_pay`` charges the rate to either side; used where history is missing,
        so the backtest never earns funding it cannot prove.
        """
        if self.closed or self.remaining <= 0:
            return 0.0
        cost = self.remaining * mark * (abs(rate) if always_pay else self.side * rate)
        self.funding_paid += cost
        return cost

    # -------------------------------------------------------------- reporting
    def unrealized(self, mark: float) -> float:
        return self.side * (mark - self.entry_price) * self.remaining

    def realized_pnl(self) -> float:
        gross = sum(self.side * (f.price - self.entry_price) * f.qty
                    for f in self.fills if f.reason != "entry")
        fees = sum(f.fee for f in self.fills)
        return gross - fees - self.funding_paid

    def fees(self) -> float:
        return sum(f.fee for f in self.fills)

    def r_multiple(self) -> float:
        return self.realized_pnl() / self.risk_amount if self.risk_amount else 0.0

    def exit_reason(self) -> str:
        return self.fills[-1].reason if self.closed else "open"

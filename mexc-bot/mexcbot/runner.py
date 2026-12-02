"""Paper and live trading loops. Both act once per hour, just after the 1h close."""
from __future__ import annotations

import json
import logging
import pickle
import time
from datetime import datetime, timezone

import numpy as np
import pandas as pd

from .backtest import Engine, max_hold_for
from .config import MODEL_DIR, STATE_DIR, SYMBOLS, Settings, live_trading_enabled
from .data import download, load_bars, load_funding
from .exchange import CLOSE_LONG, CLOSE_SHORT, OPEN_LONG, OPEN_SHORT, MexcFutures
from .strategy import latest_decisions, prepare, train_final_model

log = logging.getLogger("mexcbot")


def _load_market(settings: Settings, refresh: bool = True):
    if refresh:
        download(settings.symbols)
    bars = {s: load_bars(s) for s in settings.symbols}
    funding = {s: load_funding(s) for s in settings.symbols}
    return bars, funding


def _bundle(settings, bars, funding, variant):
    if variant != "advanced":
        return None
    path = MODEL_DIR / "advanced.pkl"
    if path.exists():
        with open(path, "rb") as fh:
            return pickle.load(fh)
    log.info("no trained model found, training on all history ...")
    return train_final_model(bars, funding, settings)


def _sleep_to_next_hour(offset_s: int = 60):
    now = datetime.now(timezone.utc)
    nxt = (pd.Timestamp(now).floor("h") + pd.Timedelta(hours=1, seconds=offset_s)).to_pydatetime()
    time.sleep(max(5.0, (nxt - now).total_seconds()))


# ------------------------------------------------------------------- paper
def run_paper(settings: Settings, variant: str, once: bool = False, refresh: bool = True):
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    tag = variant
    path = STATE_DIR / f"paper_{tag}.pkl"
    eng: Engine
    if path.exists():
        with open(path, "rb") as fh:
            eng = pickle.load(fh)
        log.info("paper[%s] resumed: equity %.2f, %d open, %d closed", tag, eng.mtm(), len(eng.open), len(eng.done))
    else:
        eng = Engine(settings, dd_halt=settings.risk.max_drawdown_halt)
        log.info("paper[%s] new account with %.2f USDT", tag, settings.initial_equity)
    while True:
        bars, funding = _load_market(settings, refresh)
        bundle = _bundle(settings, bars, funding, variant)
        frames = prepare(bars, funding, settings)
        times = sorted(set().union(*[f.index for f in frames.values()]))
        new = [t for t in times if eng.last_t is None or t > eng.last_t]
        if eng.last_t is None:
            new = new[-1:]  # start fresh from the latest closed bar
        for k, t in enumerate(new):
            rows = {}
            for s, f in frames.items():
                if t in f.index:
                    r = f.loc[t]
                    rows[s] = {"o": r["open"], "h": r["high"], "l": r["low"], "c": r["close"],
                               "ema21": r["ema21"], "fund": r["fund_rate"],
                               "fund_assumed": bool(r["fund_assumed"])}
            sigs = latest_decisions(bars, funding, settings, bundle, variant) if k == len(new) - 1 else []
            for ev in eng.step(t, rows, sigs):
                log.info("paper[%s] %s %s", tag, (t + pd.Timedelta("1h")).strftime("%Y-%m-%d %H:%M"), ev)
            for sg in sigs:
                log.info("paper[%s] signal %s %s %s risk x%.2f%s", tag, sg["symbol"],
                         "LONG" if sg["side"] > 0 else "SHORT", sg["kind"], sg["mult"],
                         f" p(win)={sg['prob']:.2f}" if np.isfinite(sg.get("prob", np.nan)) else "")
        with open(path, "wb") as fh:
            pickle.dump(eng, fh)
        res = eng.result()
        if len(res.trades):
            res.trades.to_csv(STATE_DIR / f"paper_{tag}_trades.csv", index=False)
        log.info("paper[%s] equity %.2f | open: %s", tag, eng.mtm(), ", ".join(eng.open) or "none")
        if once:
            return eng
        _sleep_to_next_hour()


# -------------------------------------------------------------------- live
class LiveTrader:
    """Places real orders on MEXC. Only constructed when live trading is explicitly enabled.

    Protective stops are placed on the exchange as trigger orders, so a crash of
    this process never leaves a position without a stop.
    """

    def __init__(self, settings: Settings, variant: str, dry_run: bool):
        self.settings = settings
        self.variant = variant
        self.ex = MexcFutures(dry_run=dry_run)
        self.dry_run = dry_run
        self.path = STATE_DIR / f"live_{variant}.json"
        self.state = {"positions": {}, "day": None, "day_start_equity": None, "halted_day": None,
                      "peak_equity": None, "halted_dd": False}
        if self.path.exists():
            self.state = json.loads(self.path.read_text())

    def save(self):
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        self.path.write_text(json.dumps(self.state, indent=2, default=str))

    def _close_all(self, symbol: str, pos: dict, vol: int, reason: str):
        side = CLOSE_LONG if pos["side"] > 0 else CLOSE_SHORT
        lev = int(SYMBOLS[symbol].max_leverage)
        self.ex.cancel_all(symbol)
        if vol > 0:
            self.ex.market_order(symbol, side, vol, lev, tag=f"{reason}")
        log.warning("LIVE close %s (%s) vol=%s", symbol, reason, vol)
        self.state["positions"].pop(symbol, None)

    def cycle(self, bars, funding, bundle):
        st, risk = self.settings.strategy, self.settings.risk
        frames = prepare(bars, funding, self.settings)
        eq = self.ex.equity()
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        if self.state["day"] != today:
            self.state.update(day=today, day_start_equity=eq)
        live_pos = {p["symbol"]: p for p in self.ex.positions()}

        # daily loss stop
        if eq <= self.state["day_start_equity"] * (1 - risk.daily_loss_stop) and self.state["halted_day"] != today:
            self.state["halted_day"] = today
            log.warning("LIVE daily loss stop: equity %.2f vs %.2f", eq, self.state["day_start_equity"])
            for s, pos in list(self.state["positions"].items()):
                self._close_all(s, pos, int(live_pos.get(s, {}).get("holdVol", 0)), "daily_stop")

        # manage open positions
        for s, pos in list(self.state["positions"].items()):
            lp = live_pos.get(s)
            if not lp or float(lp.get("holdVol", 0)) == 0:
                log.info("LIVE %s closed on exchange (stop or target)", s)
                self.ex.cancel_all(s)
                self.state["positions"].pop(s)
                continue
            vol = int(lp["holdVol"])
            pos["bars_held"] = pos.get("bars_held", 0) + 1
            f = frames[s]
            close, ema21 = f["close"].iat[-1], f["ema21"].iat[-1]
            lev = int(SYMBOLS[s].max_leverage)
            close_side = CLOSE_LONG if pos["side"] > 0 else CLOSE_SHORT
            if pos["kind"] == "trend" and not pos["partial_done"] and vol < pos["vol"] * 0.75:
                pos["partial_done"] = True  # half was taken at 1.5R: move stop to breakeven
                self.ex.cancel_all(s)
                self.ex.stop_market(s, close_side, vol, pos["entry"], lev)
                pos["stop"] = pos["entry"]
                pos["stop_placed"] = time.time()
                log.info("LIVE %s partial filled, stop -> breakeven %.6g", s, pos["entry"])
            trail_exit = pos["kind"] == "trend" and pos["partial_done"] and (
                close < ema21 if pos["side"] > 0 else close > ema21)
            time_exit = pos["bars_held"] >= max_hold_for(pos["kind"], st)
            if trail_exit or time_exit:
                self._close_all(s, pos, vol, "trail" if trail_exit else "time")
                continue
            if time.time() - pos.get("stop_placed", 0) > 5 * 86400:  # trigger orders expire after 7 days
                self.ex.cancel_all(s)
                self.ex.stop_market(s, close_side, vol, pos["stop"], lev)
                if not pos["partial_done"]:
                    tp_vol = max(1, int(vol * st.partial_fraction)) if pos["kind"] == "trend" else vol
                    self.ex.limit_close(s, close_side, tp_vol, pos["target"], lev)
                pos["stop_placed"] = time.time()

        # drawdown circuit breaker
        self.state["peak_equity"] = max(self.state.get("peak_equity") or eq, eq)
        if not self.state.get("halted_dd") and eq <= self.state["peak_equity"] * (1 - risk.max_drawdown_halt):
            self.state["halted_dd"] = True
            log.warning("LIVE drawdown circuit breaker: equity %.2f vs peak %.2f. No new trades until reset-halt.",
                        eq, self.state["peak_equity"])

        # new entries
        if self.state["halted_day"] == today or self.state.get("halted_dd"):
            self.save()
            return
        decisions = latest_decisions(bars, funding, self.settings, bundle, self.variant)
        for d in decisions:
            s = d["symbol"]
            if s in self.state["positions"] or s in live_pos or len(self.state["positions"]) >= risk.max_positions:
                continue
            spec = SYMBOLS[s]
            price = frames[s]["close"].iat[-1]
            qty = eq * risk.risk_per_trade * d["mult"] / d["stop_dist"]
            qty = min(qty, spec.max_leverage * eq / risk.max_positions / price)
            vol = self.ex.to_contracts(s, qty)
            if vol <= 0:
                log.info("LIVE %s signal skipped: size below exchange minimum", s)
                continue
            lev = int(spec.max_leverage)
            self.ex.set_leverage(s, lev)
            self.ex.market_order(s, OPEN_LONG if d["side"] > 0 else OPEN_SHORT, vol, lev, tag="entry")
            entry = price
            if not self.dry_run:
                time.sleep(1.0)
                for p in self.ex.positions(s):
                    entry = float(p.get("holdAvgPrice", price))
            stop = entry - d["side"] * d["stop_dist"]
            target = (entry + d["side"] * st.partial_r * d["stop_dist"]) if d["kind"] == "trend" \
                else entry + d["side"] * d["tdist"]
            close_side = CLOSE_LONG if d["side"] > 0 else CLOSE_SHORT
            self.ex.stop_market(s, close_side, vol, stop, lev)
            tp_vol = max(1, int(vol * st.partial_fraction)) if d["kind"] == "trend" else vol
            self.ex.limit_close(s, close_side, tp_vol, target, lev)
            self.state["positions"][s] = {"side": d["side"], "kind": d["kind"], "entry": entry, "stop": stop,
                                          "target": target, "vol": vol, "partial_done": False, "bars_held": 0,
                                          "opened": datetime.now(timezone.utc).isoformat(),
                                          "stop_placed": time.time()}
            log.warning("LIVE open %s %s %s vol=%d entry~%.6g stop %.6g target %.6g", s,
                        "LONG" if d["side"] > 0 else "SHORT", d["kind"], vol, entry, stop, target)
        self.save()


def run_live(settings: Settings, variant: str, confirm: bool, once: bool = False):
    real = live_trading_enabled() and confirm
    if not real:
        log.warning("Live trading is OFF (needs MEXC_LIVE_TRADING=true in .env AND --i-understand-the-risks). "
                    "Running in DRY-RUN: orders are only logged.")
    trader = LiveTrader(settings, variant, dry_run=not real)
    while True:
        try:
            bars, funding = _load_market(settings)
            bundle = _bundle(settings, bars, funding, variant)
            trader.cycle(bars, funding, bundle)
        except Exception:
            log.exception("live cycle failed; will retry next hour (exchange-side stops stay in place)")
        if once:
            return trader
        _sleep_to_next_hour()


def reset_halt(variant: str) -> str:
    """Clear the drawdown circuit breaker and restart the peak from current equity."""
    done = []
    pp = STATE_DIR / f"paper_{variant}.pkl"
    if pp.exists():
        with open(pp, "rb") as fh:
            eng = pickle.load(fh)
        eng.halted_dd = False
        eng.peak_eq = eng.mtm()
        with open(pp, "wb") as fh:
            pickle.dump(eng, fh)
        done.append("paper")
    lp = STATE_DIR / f"live_{variant}.json"
    if lp.exists():
        st = json.loads(lp.read_text())
        st["halted_dd"], st["peak_equity"] = False, None
        lp.write_text(json.dumps(st, indent=2))
        done.append("live")
    return f"circuit breaker reset for {variant}: {', '.join(done) or 'no saved state found'}"

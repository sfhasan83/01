import numpy as np
import pandas as pd
import pytest

from synth import synthetic_bars
from mexcbot.backtest import Engine, run_portfolio
from mexcbot.config import Settings, live_trading_enabled
from mexcbot.exchange import MexcFutures
from mexcbot.regime import GaussianHMM, hmm_features
from mexcbot.signals import baseline_signals, build_frame, mean_reversion_signals
from mexcbot.strategy import baseline_frames, prepare
from mexcbot.trade import Trade

COLS = ["ema21", "rsi", "atr", "ema200_4h", "close_4h", "rv_168", "bb_mid", "dist_ema200"]


@pytest.fixture(scope="module")
def bars():
    return synthetic_bars(n=24 * 200, seed=3)


def test_no_lookahead_in_features_and_signals(bars):
    """Values at time t must not change when data after t is removed."""
    cfg = Settings().strategy
    full = build_frame(bars, cfg)
    sig_full = baseline_signals(full, cfg)
    mr_full = mean_reversion_signals(full, cfg)
    for cut in (24 * 120 + 5, 24 * 150 + 17, 24 * 199 + 3):
        part = build_frame(bars.iloc[:cut], cfg)
        t = part.index[-1]
        for c in COLS:
            a, b = full.at[t, c], part.at[t, c]
            assert (np.isnan(a) and np.isnan(b)) or np.isclose(a, b), (c, t, a, b)
        assert sig_full[t] == baseline_signals(part, cfg)[t]
        assert mr_full[t] == mean_reversion_signals(part, cfg)[t]


def test_hmm_filter_is_causal(bars):
    X = hmm_features(bars).to_numpy()
    m = GaussianHMM(3).fit(X[:600])
    full = m.filter(X)
    part = m.filter(X[:700])
    assert np.allclose(full[:700], part)
    assert np.allclose(full.sum(1), 1)
    # states ordered by volatility
    assert np.all(np.diff(m.mu_[:, -1]) >= 0)


def _trade(side=1):
    t0 = pd.Timestamp("2024-01-01", tz="UTC")
    return Trade("BTC_USDT", side, "trend", t0, t0, 100.0, 100.0 - side * 2, 1.0, 100.0 + side * 3, 2.0,
                 taker_fee=0.0, maker_fee=0.0, slippage=0.0), t0


def test_trend_trade_partial_breakeven_and_trail():
    tr, t0 = _trade()
    h = pd.Timedelta("1h")
    tr.on_bar(t0, 100, 103.5, 99.5, 103, trail_ref=101)   # hits 1.5R target
    assert tr.partial_done and tr.stop == 100 and tr.remaining == 0.5
    tr.on_bar(t0 + h, 103, 104, 102, 100.5, trail_ref=101)  # closes under EMA -> exit next open
    assert tr.exit_next_open == "trail"
    tr.on_bar(t0 + 2 * h, 100.4, 101, 100.2, 100.8, trail_ref=101)
    assert tr.closed
    assert tr.realized_pnl() == pytest.approx(0.5 * 3 + 0.5 * 0.4)


def test_stop_first_when_bar_hits_both():
    tr, t0 = _trade()
    tr.on_bar(t0, 100, 104, 97, 101, trail_ref=100)
    assert tr.closed and tr.exit_reason() == "stop"
    assert tr.r_multiple() == pytest.approx(-1.0)


def test_gap_through_stop_fills_at_open():
    tr, t0 = _trade(side=-1)
    tr.on_bar(t0, 105, 106, 104, 105.5, trail_ref=100)
    assert tr.fills[-1].price == 105 and tr.r_multiple() == pytest.approx(-2.5)


def test_portfolio_risk_limits():
    bars = {s: synthetic_bars(n=24 * 300, seed=i, price=p)
            for i, (s, p) in enumerate([("BTC_USDT", 30000), ("ETH_USDT", 2000), ("SOL_USDT", 50)])}
    st = Settings()
    frames = baseline_frames(prepare(bars, {s: pd.Series(dtype=float) for s in bars}, st))
    res = run_portfolio(frames, st)
    t = res.trades
    assert len(t) > 20
    # at most two positions at any time
    events = sorted([(x, 1) for x in t.entry_time] + [(x, -1) for x in t.exit_time], key=lambda e: (e[0], e[1]))
    open_n, peak = 0, 0
    for _, d in events:
        open_n += d
        peak = max(peak, open_n)
    assert peak <= 2
    # risk per trade never above 1% of equity at entry; R of a plain stop-out is about -1
    eq = res.equity
    for _, r in t.iterrows():
        e = eq[eq.index <= r.entry_time]
        equity_at_entry = e.iloc[-1] if len(e) else st.initial_equity
        risk = abs(r.entry - r.initial_stop) * r.qty
        assert risk <= 0.0101 * equity_at_entry * 1.05
        lev = 2.0 if r.symbol == "SOL_USDT" else 3.0
        assert r.entry * r.qty <= lev * equity_at_entry / 2 * 1.05


def test_daily_loss_stop_halts_trading():
    st = Settings()
    eng = Engine(st)
    t = pd.Timestamp("2024-01-01 00:00", tz="UTC")
    bar = {"o": 100, "h": 100, "l": 100, "c": 100, "ema21": 100, "fund": 0}
    sig = [{"symbol": "BTC_USDT", "time": t, "side": 1, "kind": "trend", "stop_dist": 10.0, "mult": 1.0, "tdist": np.nan}]
    eng.step(t, {"BTC_USDT": bar}, sig)
    eng.step(t + pd.Timedelta("1h"), {"BTC_USDT": bar}, [])
    assert "BTC_USDT" in eng.open
    eng.equity0 -= 400  # simulate a 4% loss elsewhere
    eng.step(t + pd.Timedelta("2h"), {"BTC_USDT": bar}, sig)
    assert not eng.open and eng.halted_day is not None and not eng.pending


def test_live_off_by_default(monkeypatch):
    monkeypatch.delenv("MEXC_LIVE_TRADING", raising=False)
    assert live_trading_enabled() is False
    monkeypatch.setenv("MEXC_LIVE_TRADING", "true")
    assert live_trading_enabled() is True


def test_dry_run_never_sends(monkeypatch):
    ex = MexcFutures("k", "s", dry_run=True)
    monkeypatch.setattr(ex.s, "request", lambda *a, **k: (_ for _ in ()).throw(AssertionError("sent")))
    assert ex.market_order("BTC_USDT", 1, 1, 3) == {"dry_run": True}


def test_signature_format():
    ex = MexcFutures("key", "secret")
    import hashlib, hmac
    assert ex._sign("123", "a=1") == hmac.new(b"secret", b"key123a=1", hashlib.sha256).hexdigest()


def test_highwin_signals_causal(bars):
    from mexcbot.signals import highwin_signals
    cfg = Settings().strategy
    sig, atr4 = highwin_signals(bars, cfg)
    for cut in (24 * 160 + 4, 24 * 199 + 8):
        s2, a2 = highwin_signals(bars.iloc[:cut], cfg)
        common = s2.index.intersection(sig.index)
        assert (s2[common] == sig[common]).all()
        assert np.allclose(a2[common].dropna(), atr4[common].dropna())
    # each signal sits on a 1h bar whose close is a 4h boundary
    assert all(((t + pd.Timedelta("1h")).hour % 4 == 0) for t in sig.index)


def test_drawdown_circuit_breaker_blocks_new_trades():
    st = Settings()
    eng = Engine(st, dd_halt=0.12)
    t = pd.Timestamp("2024-01-01 00:00", tz="UTC")
    bar = {"o": 100, "h": 100, "l": 100, "c": 100, "ema21": 100, "fund": 0}
    sig = [{"symbol": "BTC_USDT", "time": t, "side": 1, "kind": "fixed", "stop_dist": 10.0, "mult": 1.0, "tdist": 5.0}]
    eng.step(t, {"BTC_USDT": bar}, [])
    eng.equity0 -= 1300        # 13% below peak, spread over days so the daily stop is not the trigger
    eng.day_start_eq = eng.mtm()
    ev = eng.step(t + pd.Timedelta("1h"), {"BTC_USDT": bar}, sig)
    assert eng.halted_dd and not eng.pending and any("CIRCUIT" in e for e in ev)


def test_dashboard_signals_are_causal(bars):
    from mexcbot.signals_engine import walk_forward_probs, support_resistance, tv_rating, analyse
    d = bars.tail(1200)
    full = walk_forward_probs(d)
    part = walk_forward_probs(d.iloc[:1000])
    common = part.dropna().index
    assert np.allclose(full[common], part[common])
    out = analyse(d, pd.Timedelta("1h"))
    assert out["prediction"] in ("LONG", "SHORT") and 0.5 <= out["confidence"] <= 1
    assert (out["tp"] - out["entry"]) * (1 if out["prediction"] == "LONG" else -1) > 0
    score, label = tv_rating(d)
    assert -1 <= score <= 1 and label

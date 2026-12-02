"""Short-term signal engine for the dashboard (signals only, never places orders).

For each coin and timeframe it produces:
* a next-bar direction prediction (LONG/SHORT) with a confidence, from a logistic
  model refitted on recent bars only (walk-forward, no look-ahead);
* "bot says": UP/DOWN only when confidence is high enough, otherwise NEUTRAL;
* a TradingView-style technical rating computed locally from moving averages and
  oscillators (an approximation of TradingView's method, not their data);
* entry, take profit and stop loss from the timeframe's ATR;
* what happened to the previous call (TP/SL hit, direction right or wrong);
* the walk-forward hit rate and total R of recent calls after fees and slippage;
* nearest support and resistance with bounce counts.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler

from .indicators import adx, atr, bollinger, ema, rsi

TP_ATR = 1.5           # take profit distance in ATRs of the timeframe
SL_ATR = 1.0           # stop distance in ATRs
MAX_HOLD = 12          # a call expires after this many bars
STRONG_CONF = 0.60     # "bot says" UP/DOWN only at or above this confidence
TRAIN_BARS = 600       # model sees only the last 600 bars before each prediction
REFIT_EVERY = 50
ROUND_TRIP_COST = 0.0004 * 2 + 0.0003 * 2   # taker in+out plus slippage both ways (fraction of price)


# ------------------------------------------------------------------ features
def features(df: pd.DataFrame) -> pd.DataFrame:
    c = df["close"]
    a = atr(df, 14)
    e9, e21 = ema(c, 9), ema(c, 21)
    mid, up, lo = bollinger(c, 20, 2.0)
    lv = np.log(df["volume"] + 1)
    x = pd.DataFrame(index=df.index)
    x["ret1"] = np.log(c).diff()
    x["ret3"] = np.log(c / c.shift(3))
    x["ret12"] = np.log(c / c.shift(12))
    x["rsi"] = rsi(c, 14) - 50
    x["d21"] = (c - e21) / a
    x["slope"] = (e9 - e21) / a
    x["atrp"] = a / c
    x["bbpos"] = (c - lo) / (up - lo) - 0.5
    x["volz"] = (lv - lv.rolling(96).mean()) / lv.rolling(96).std()
    x["range"] = (df["high"] - df["low"]) / a
    return x


def walk_forward_probs(df: pd.DataFrame, train: int = TRAIN_BARS, every: int = REFIT_EVERY) -> pd.Series:
    """P(next close > this close) for every bar, each from a model trained only on earlier bars."""
    x = features(df)
    y = (df["close"].shift(-1) > df["close"]).astype(float)
    y[df["close"].shift(-1).isna()] = np.nan
    ok = x.notna().all(axis=1).to_numpy()
    X = x.to_numpy()
    Y = y.to_numpy()
    probs = np.full(len(df), np.nan)
    model = None
    for i in range(train, len(df)):
        if model is None or (i - train) % every == 0:
            # rows up to i-2 have a known label at time i-1 (label of row i-1 needs close i, unknown)
            lo = max(0, i - 1 - train)
            m = ok[lo:i - 1] & ~np.isnan(Y[lo:i - 1])
            if m.sum() > 100 and len(np.unique(Y[lo:i - 1][m])) == 2:
                model = make_pipeline(StandardScaler(), LogisticRegression(C=0.05, max_iter=200))
                model.fit(X[lo:i - 1][m], Y[lo:i - 1][m])
        if model is not None and ok[i]:
            probs[i] = model.predict_proba(X[i:i + 1])[0, 1]
    return pd.Series(probs, index=df.index)


# -------------------------------------------------------- TradingView-style
def tv_rating(df: pd.DataFrame) -> tuple[float, str]:
    """Approximation of TradingView's technical rating: average of MA votes and oscillator votes."""
    c = df["close"]
    last = c.iat[-1]
    ma_votes = []
    for n in (10, 20, 30, 50, 100, 200):
        for m in (c.rolling(n).mean(), ema(c, n)):
            v = m.iat[-1]
            if np.isfinite(v):
                ma_votes.append(1 if last > v else -1 if last < v else 0)
    osc = []
    r = rsi(c, 14)
    osc.append(1 if r.iat[-1] < 30 and r.iat[-1] > r.iat[-2] else -1 if r.iat[-1] > 70 and r.iat[-1] < r.iat[-2] else 0)
    ll, hh = df["low"].rolling(14).min(), df["high"].rolling(14).max()
    k = 100 * (c - ll) / (hh - ll)
    d = k.rolling(3).mean()
    osc.append(1 if k.iat[-1] < 20 and k.iat[-1] > d.iat[-1] else -1 if k.iat[-1] > 80 and k.iat[-1] < d.iat[-1] else 0)
    tp = (df["high"] + df["low"] + c) / 3
    cci = (tp - tp.rolling(20).mean()) / (0.015 * tp.rolling(20).apply(lambda s: np.abs(s - s.mean()).mean(), raw=True))
    osc.append(1 if cci.iat[-1] < -100 and cci.iat[-1] > cci.iat[-2] else -1 if cci.iat[-1] > 100 and cci.iat[-1] < cci.iat[-2] else 0)
    macd = ema(c, 12) - ema(c, 26)
    sig = ema(macd, 9)
    osc.append(1 if macd.iat[-1] > sig.iat[-1] else -1 if macd.iat[-1] < sig.iat[-1] else 0)
    mom = c - c.shift(10)
    osc.append(1 if mom.iat[-1] > mom.iat[-2] else -1 if mom.iat[-1] < mom.iat[-2] else 0)
    wr = -100 * (hh - c) / (hh - ll)
    osc.append(1 if wr.iat[-1] < -80 and wr.iat[-1] > wr.iat[-2] else -1 if wr.iat[-1] > -20 and wr.iat[-1] < wr.iat[-2] else 0)
    ao = (df["high"] + df["low"]).div(2).rolling(5).mean() - (df["high"] + df["low"]).div(2).rolling(34).mean()
    osc.append(1 if ao.iat[-1] > 0 and ao.iat[-1] > ao.iat[-2] else -1 if ao.iat[-1] < 0 and ao.iat[-1] < ao.iat[-2] else 0)
    ax = adx(df, 14)
    pdm = df["high"].diff()
    osc.append(0 if not np.isfinite(ax.iat[-1]) or ax.iat[-1] < 20 else (1 if pdm.iat[-1] > 0 else -1))
    score = (np.mean(ma_votes) if ma_votes else 0) / 2 + np.mean(osc) / 2
    if score > 0.5:
        label = "Strong Buy"
    elif score > 0.1:
        label = "Buy"
    elif score < -0.5:
        label = "Strong Sell"
    elif score < -0.1:
        label = "Sell"
    else:
        label = "Neutral"
    return float(score), label


# -------------------------------------------------------- support/resistance
def support_resistance(df: pd.DataFrame, lookback: int = 500, wing: int = 3):
    """Nearest swing-based support below and resistance above the last close.

    Bounces: how many times price touched the level and turned away, out of all touches.
    """
    d = df.tail(lookback)
    h, l, c = d["high"].to_numpy(), d["low"].to_numpy(), d["close"].to_numpy()
    a = float(atr(d, 14).iat[-1])
    tol = 0.25 * a
    pivots = []
    for i in range(wing, len(d) - wing):
        if l[i] == l[i - wing:i + wing + 1].min():
            pivots.append(l[i])
        if h[i] == h[i - wing:i + wing + 1].max():
            pivots.append(h[i])
    if not pivots or not np.isfinite(a):
        return None, None
    pivots.sort()
    clusters, cur = [], [pivots[0]]
    for p in pivots[1:]:
        if p - cur[-1] <= tol:
            cur.append(p)
        else:
            clusters.append(cur)
            cur = [p]
    clusters.append(cur)
    levels = [float(np.mean(cl)) for cl in clusters if len(cl) >= 2] or [float(np.mean(cl)) for cl in clusters]
    last = c[-1]

    def stats(level, support):
        touches = bounces = 0
        for i in range(len(d) - 3):
            touched = (l[i] <= level + tol and h[i] >= level - tol)
            if not touched:
                continue
            touches += 1
            nxt = c[i + 1:i + 4]
            if support and nxt.max() > level + tol:
                bounces += 1
            if not support and nxt.min() < level - tol:
                bounces += 1
        return {"price": level, "bounces": bounces, "touches": touches}

    below = [x for x in levels if x < last - tol]
    above = [x for x in levels if x > last + tol]
    sup = stats(max(below), True) if below else None
    res = stats(min(above), False) if above else None
    return sup, res


# ------------------------------------------------------------- call outcomes
def simulate_call(df: pd.DataFrame, i: int, side: int, atr_i: float):
    """Outcome of a call made at the close of bar i: ('tp'|'sl'|'expired'|'open', R after costs)."""
    entry = df["close"].iat[i]
    tp = entry + side * TP_ATR * atr_i
    sl = entry - side * SL_ATR * atr_i
    risk = SL_ATR * atr_i
    cost_r = entry * ROUND_TRIP_COST / risk
    h, l, c = df["high"].to_numpy(), df["low"].to_numpy(), df["close"].to_numpy()
    for j in range(i + 1, min(len(df), i + 1 + MAX_HOLD)):
        hit_sl = l[j] <= sl if side > 0 else h[j] >= sl
        hit_tp = h[j] >= tp if side > 0 else l[j] <= tp
        if hit_sl:                       # pessimistic: stop first when both are touched
            return "sl", -1.0 - cost_r, j
        if hit_tp:
            return "tp", TP_ATR / SL_ATR - cost_r, j
    if i + MAX_HOLD < len(df):
        j = i + MAX_HOLD
        return "expired", side * (c[j] - entry) / risk - cost_r, j
    return "open", np.nan, None


def evaluate(df: pd.DataFrame, probs: pd.Series, window: int = 300) -> dict:
    """Walk-forward stats of the last `window` calls: direction hit rate and total R of TP/SL trades."""
    a = atr(df, 14)
    p = probs.to_numpy()
    c = df["close"].to_numpy()
    n = len(df)
    start = max(0, n - 1 - window)
    hits = total = 0
    R, trades, i = 0.0, 0, start
    while i < n - 1:
        if np.isfinite(p[i]):
            side = 1 if p[i] > 0.5 else -1
            total += 1
            hits += int((c[i + 1] - c[i]) * side > 0)
        i += 1
    # non-overlapping TP/SL trades on calls at or above the "bot says" threshold
    i = start
    while i < n - 1:
        if np.isfinite(p[i]) and max(p[i], 1 - p[i]) >= STRONG_CONF and np.isfinite(a.iat[i]):
            side = 1 if p[i] > 0.5 else -1
            status, r, j = simulate_call(df, i, side, a.iat[i])
            if status == "open":
                break
            R += r
            trades += 1
            i = j + 1
        else:
            i += 1
    return {"hit_rate": hits / total if total else np.nan, "calls": total, "total_R": R, "trades": trades}


def analyse(df: pd.DataFrame, bar: pd.Timedelta) -> dict:
    """Everything one dashboard row needs. ``df`` holds closed bars only, indexed by open time (UTC)."""
    probs = walk_forward_probs(df)
    a = atr(df, 14)
    p_now = probs.iat[-1]
    side = 1 if p_now > 0.5 else -1
    conf = max(p_now, 1 - p_now) if np.isfinite(p_now) else np.nan
    entry = float(df["close"].iat[-1])
    atr_now = float(a.iat[-1])
    score, label = tv_rating(df)
    sup, res = support_resistance(df)

    # previous call (made one bar ago): direction result and TP/SL status so far
    prev = {}
    if len(df) > 2 and np.isfinite(probs.iat[-2]):
        ps = 1 if probs.iat[-2] > 0.5 else -1
        prev["side"] = "LONG" if ps > 0 else "SHORT"
        prev["hit"] = bool((df["close"].iat[-1] - df["close"].iat[-2]) * ps > 0)
        prev["lean"] = bool(max(probs.iat[-2], 1 - probs.iat[-2]) < STRONG_CONF)
    # status of the most recent strong call that has had time to play out
    last_call_status = None
    for k in range(len(df) - 2, max(0, len(df) - 2 - MAX_HOLD * 4), -1):
        if np.isfinite(probs.iat[k]) and max(probs.iat[k], 1 - probs.iat[k]) >= 0.5:
            s2 = 1 if probs.iat[k] > 0.5 else -1
            st, _, _ = simulate_call(df, k, s2, a.iat[k])
            if st == "open":
                continue  # show the most recent call that has finished
            last_call_status = {"status": st, "time": df.index[k] + bar, "side": "LONG" if s2 > 0 else "SHORT"}
            break
    ev = evaluate(df, probs)
    return {
        "prediction": "LONG" if side > 0 else "SHORT",
        "confidence": float(conf) if np.isfinite(conf) else None,
        "bot_says": ("UP" if side > 0 else "DOWN") if np.isfinite(conf) and conf >= STRONG_CONF else "NEUTRAL",
        "tv_score": score, "tv_label": label,
        "closes": df.index[-1] + 2 * bar,     # close time of the bar this call is about
        "entry": entry,
        "tp": entry + side * TP_ATR * atr_now,
        "sl": entry - side * SL_ATR * atr_now,
        "prev": prev, "last_call": last_call_status,
        "hit_rate": ev["hit_rate"], "calls": ev["calls"], "total_R": ev["total_R"], "trades": ev["trades"],
        "support": sup, "resistance": res,
        "spark": [float(x) for x in df["close"].tail(120)],
        "spark_t": [int(t.timestamp()) for t in df.index[-120:]],
    }


# ----------------------------------------------------------------- banner
def swing_windows(h1: pd.DataFrame, days: int = 60, top: int = 3) -> list[int]:
    """UTC hours of day with the largest average absolute move over the last `days`."""
    d = h1.tail(days * 24)
    r = np.log(d["close"]).diff().abs()
    by_hour = r.groupby(d.index.hour).mean()
    return sorted(by_hour.sort_values(ascending=False).head(top).index.tolist())


def last_big_move(h1_by_coin: dict[str, pd.DataFrame], threshold: float = 0.02):
    best = None
    for coin, d in h1_by_coin.items():
        r = d["close"] / d["open"] - 1
        big = r[r.abs() >= threshold]
        if len(big):
            t = big.index[-1]
            if best is None or t > best["time"]:
                best = {"coin": coin, "time": t, "move": float(big.iat[-1])}
    return best

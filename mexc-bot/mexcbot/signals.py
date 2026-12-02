"""Indicator frame, entry signals and ML features.

Row ``t`` of every frame describes the bar that opened at ``t`` and is only
used **after** it closes (``t + 1h``). Orders from a signal at row ``t`` fill at
the open of row ``t + 1``.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .config import StrategyConfig
from .indicators import (align_to_decisions, atr, bollinger, efficiency_ratio, ema,
                         realized_vol, resample_ohlcv, rsi)

BAR = pd.Timedelta("1h")


def build_frame(df: pd.DataFrame, cfg: StrategyConfig, funding: pd.Series | None = None,
                btc: pd.DataFrame | None = None) -> pd.DataFrame:
    f = df[["open", "high", "low", "close", "volume"]].copy()
    decision = f.index + BAR  # when each row becomes known
    c = f["close"]

    f["ema21"] = ema(c, cfg.pullback_ema)
    f["rsi"] = rsi(c, cfg.rsi_len)
    f["atr"] = atr(f, cfg.atr_len)
    f["bb_mid"], f["bb_up"], f["bb_lo"] = bollinger(c, cfg.bb_len, cfg.bb_std)

    # 4h trend filter from completed 4h bars only
    h4 = resample_ohlcv(f, "4h")
    ema200 = ema(h4["close"], cfg.trend_ema_4h)
    f["ema200_4h"] = align_to_decisions(ema200, decision).to_numpy()
    f["close_4h"] = align_to_decisions(h4["close"], decision).to_numpy()
    f["ema200_4h_slope"] = align_to_decisions(ema200.pct_change(6), decision).to_numpy()

    # funding rate known at decision time
    if funding is not None and len(funding):
        f["funding"] = align_to_decisions(funding, decision).fillna(0.0).to_numpy()
    else:
        f["funding"] = 0.0

    # ---------------------------------------------------------- engineered
    r = np.log(c).diff()
    f["ret_1"] = r
    for n in (4, 24, 72):
        f[f"ret_{n}"] = np.log(c / c.shift(n))
    f["rv_24"] = realized_vol(c, 24)
    f["rv_168"] = realized_vol(c, 168)
    f["rv_ratio"] = f["rv_24"] / f["rv_168"]
    f["atr_pct"] = f["atr"] / c
    f["dist_ema21"] = (c - f["ema21"]) / f["atr"]
    f["dist_ema200"] = (c - f["ema200_4h"]) / f["atr"]
    f["bb_width"] = (f["bb_up"] - f["bb_lo"]) / f["bb_mid"]
    f["bb_pos"] = (c - f["bb_lo"]) / (f["bb_up"] - f["bb_lo"])
    f["er_48"] = efficiency_ratio(c, 48)
    lv = np.log(f["volume"] + 1)
    f["vol_z"] = (lv - lv.rolling(168).mean()) / lv.rolling(168).std()
    f["rsi_chg3"] = f["rsi"] - f["rsi"].shift(3)
    hour = decision.hour
    f["hour_sin"] = np.sin(2 * np.pi * hour / 24)
    f["hour_cos"] = np.cos(2 * np.pi * hour / 24)
    f["dow"] = decision.dayofweek
    if btc is not None:
        bc = btc["close"].reindex(f.index)
        f["btc_ret_24"] = np.log(bc / bc.shift(24))
        f["btc_rv_24"] = realized_vol(bc, 24)
    else:
        f["btc_ret_24"] = f["ret_24"]
        f["btc_rv_24"] = f["rv_24"]
    return f


def baseline_signals(f: pd.DataFrame, cfg: StrategyConfig) -> pd.Series:
    """+1 long / -1 short / 0 at the close of each bar (agreed baseline rules)."""
    c, e21, r = f["close"], f["ema21"], f["rsi"]
    up = f["close_4h"] > f["ema200_4h"]
    dn = f["close_4h"] < f["ema200_4h"]
    tol = cfg.pullback_tolerance
    k = cfg.pullback_lookback
    touched_long = (f["low"] <= e21 * (1 + tol)).astype(int).rolling(k).max() > 0
    touched_short = (f["high"] >= e21 * (1 - tol)).astype(int).rolling(k).max() > 0
    rsi_up = (r.shift() <= cfg.rsi_long_cross) & (r > cfg.rsi_long_cross)
    rsi_dn = (r.shift() >= cfg.rsi_short_cross) & (r < cfg.rsi_short_cross)
    long_ = up & touched_long & rsi_up & (c > e21)
    short = dn & touched_short & rsi_dn & (c < e21)
    sig = pd.Series(0, index=f.index)
    sig[long_.fillna(False)] = 1
    sig[short.fillna(False)] = -1
    sig[f["atr"].isna() | f["ema200_4h"].isna()] = 0
    return sig


def highwin_signals(df_1h: pd.DataFrame, cfg: StrategyConfig):
    """The pullback rules applied to completed 4h bars.

    Returns (signal, atr_4h), both indexed by the 1h bar whose close is the 4h close,
    so the engine enters at the next 1h open, exactly when the 4h bar is known.
    """
    h4 = resample_ohlcv(df_1h, "4h")              # indexed by 4h close time
    g = pd.DataFrame(index=h4.index)
    g["open"], g["high"], g["low"], g["close"] = h4["open"], h4["high"], h4["low"], h4["close"]
    g["ema21"] = ema(h4["close"], cfg.pullback_ema)
    g["rsi"] = rsi(h4["close"], cfg.rsi_len)
    g["atr"] = atr(h4, cfg.atr_len)
    e200 = ema(h4["close"], cfg.trend_ema_4h)
    g["ema200_4h"], g["close_4h"] = e200, h4["close"]
    sig = baseline_signals(g, cfg)
    sig.index = sig.index - BAR
    atr4 = g["atr"].copy()
    atr4.index = atr4.index - BAR
    return sig, atr4


def mean_reversion_signals(f: pd.DataFrame, cfg: StrategyConfig) -> pd.Series:
    """Bollinger re-entry with RSI extreme. Only traded in range regimes."""
    c, lo, up, r = f["close"], f["bb_lo"], f["bb_up"], f["rsi"]
    rsi_min3 = r.rolling(3).min()
    rsi_max3 = r.rolling(3).max()
    long_ = (c.shift() <= lo.shift()) & (c > lo) & (rsi_min3 < cfg.mr_rsi_low)
    short = (c.shift() >= up.shift()) & (c < up) & (rsi_max3 > cfg.mr_rsi_high)
    # require at least 0.6R of room to the mid-band target
    room = (f["bb_mid"] - c).abs() / (cfg.stop_atr * f["atr"])
    sig = pd.Series(0, index=f.index)
    sig[(long_ & (room >= 0.6)).fillna(False)] = 1
    sig[(short & (room >= 0.6)).fillna(False)] = -1
    sig[f["atr"].isna()] = 0
    return sig


# Features fed to the ML filter. Directional ones are multiplied by the trade
# side so one model serves longs and shorts.
DIRECTIONAL = ["ret_1", "ret_4", "ret_24", "ret_72", "dist_ema21", "dist_ema200",
               "ema200_4h_slope", "bb_pos_c", "funding", "btc_ret_24", "rsi_c", "rsi_chg3"]
NEUTRAL = ["rv_24", "rv_168", "rv_ratio", "atr_pct", "bb_width", "er_48", "vol_z",
           "hour_sin", "hour_cos", "dow", "btc_rv_24", "adx_4h",
           "hmm_p0", "hmm_p1", "hmm_p2"]


def feature_matrix(f: pd.DataFrame, idx: pd.Index, side: pd.Series, kind: pd.Series) -> pd.DataFrame:
    x = f.loc[idx].copy()
    x["bb_pos_c"] = x["bb_pos"] - 0.5
    x["rsi_c"] = x["rsi"] - 50
    s = side.loc[idx].astype(float)
    out = pd.DataFrame(index=idx)
    for col in DIRECTIONAL:
        out[col] = x[col] * s
    for col in NEUTRAL:
        out[col] = x[col] if col in x else np.nan
    out["is_mr"] = (kind.loc[idx] == "mr").astype(float)
    return out

"""Synthetic regime-switching price data, for tests only (not market data)."""
import numpy as np
import pandas as pd


def synthetic_bars(n=24 * 365 * 3, seed=0, start="2021-01-01", price=100.0):
    rng = np.random.default_rng(seed)
    idx = pd.date_range(start, periods=n, freq="1h", tz="UTC")
    regime = np.zeros(n, int)
    r = 0
    for i in range(n):
        if rng.random() < 1 / 400:
            r = rng.integers(0, 3)
        regime[i] = r
    drift = np.array([0.0, 0.0004, -0.0004])[regime]
    vol = np.array([0.004, 0.007, 0.012])[regime]
    ret = drift + vol * rng.standard_normal(n)
    close = price * np.exp(np.cumsum(ret))
    open_ = np.concatenate([[price], close[:-1]])
    wick = np.abs(rng.standard_normal((2, n))) * vol * close * 0.6
    high = np.maximum(open_, close) + wick[0]
    low = np.minimum(open_, close) - wick[1]
    volume = rng.lognormal(10, 0.5, n)
    return pd.DataFrame({"open": open_, "high": high, "low": low, "close": close, "volume": volume}, index=idx)

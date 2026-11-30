"""Market data: download from MEXC's public futures API and cache to CSV.

Bars are indexed by their **open time** (UTC). A bar opened at 10:00 closes at
11:00, and the bot only acts on it after 11:00.
"""
from __future__ import annotations

import time
from datetime import datetime, timezone

import pandas as pd
import requests

from .config import DATA_DIR

BASE = "https://contract.mexc.com"
INTERVAL = "Min60"
BAR = pd.Timedelta("1h")
MAX_BARS_PER_CALL = 2000


def _get(path: str, params: dict, retries: int = 5) -> dict:
    delay = 1.0
    for attempt in range(retries):
        try:
            r = requests.get(BASE + path, params=params, timeout=20)
            r.raise_for_status()
            js = r.json()
            if js.get("success") is False:
                raise RuntimeError(f"MEXC error {js.get('code')}: {js.get('message')}")
            return js
        except Exception:
            if attempt == retries - 1:
                raise
            time.sleep(delay)
            delay *= 2
    raise RuntimeError("unreachable")


INTERVAL_SECONDS = {"Min1": 60, "Min5": 300, "Min15": 900, "Min30": 1800, "Min60": 3600,
                    "Hour4": 14400, "Day1": 86400}


def fetch_klines(symbol: str, start: datetime, end: datetime | None = None, interval: str = INTERVAL) -> pd.DataFrame:
    """Download klines for a USDT-M perpetual between start and end (UTC). Default 1h."""
    end = end or datetime.now(timezone.utc)
    start_s, end_s = int(start.timestamp()), int(end.timestamp())
    step = MAX_BARS_PER_CALL * INTERVAL_SECONDS[interval]
    frames = []
    t = start_s
    while t < end_s:
        t2 = min(t + step, end_s)
        js = _get(f"/api/v1/contract/kline/{symbol}", {"interval": interval, "start": t, "end": t2})
        d = js.get("data") or {}
        if d.get("time"):
            frames.append(pd.DataFrame({
                "time": d["time"], "open": d["open"], "high": d["high"],
                "low": d["low"], "close": d["close"], "volume": d["vol"],
            }))
        t = t2
        time.sleep(0.15)  # stay well under public rate limits
    if not frames:
        return pd.DataFrame(columns=["open", "high", "low", "close", "volume"])
    df = pd.concat(frames)
    df["time"] = pd.to_datetime(df["time"], unit="s", utc=True)
    df = df.drop_duplicates("time").set_index("time").sort_index().astype(float)
    return df


def fetch_funding(symbol: str, max_pages: int = 200) -> pd.Series:
    """Funding-rate history (rate per settlement, usually every 8h)."""
    rows = []
    for page in range(1, max_pages + 1):
        js = _get("/api/v1/contract/funding_rate/history",
                  {"symbol": symbol, "page_num": page, "page_size": 100})
        d = js.get("data") or {}
        lst = d.get("resultList") or []
        rows += [(x["settleTime"], float(x["fundingRate"])) for x in lst]
        if page >= int(d.get("totalPage", page)) or not lst:
            break
        time.sleep(0.15)
    if not rows:
        return pd.Series(dtype=float, name="funding")
    s = pd.Series({pd.to_datetime(t, unit="ms", utc=True): r for t, r in rows}, name="funding")
    return s[~s.index.duplicated()].sort_index()


def csv_path(symbol: str, kind: str = "1h"):
    return DATA_DIR / f"{symbol}_{kind}.csv"


def download(symbols: list[str], since: str = "2020-01-01") -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    for sym in symbols:
        path = csv_path(sym)
        start = pd.Timestamp(since, tz="UTC").to_pydatetime()
        old = None
        if path.exists():
            old = load_bars(sym)
            if len(old):
                start = (old.index[-1] - 5 * BAR).to_pydatetime()
        print(f"[data] {sym}: klines from {start:%Y-%m-%d}")
        new = fetch_klines(sym, start)
        df = new if old is None else pd.concat([old, new])
        df = df[~df.index.duplicated(keep="last")].sort_index()
        df = drop_unclosed(df)
        df.to_csv(path, index_label="time")
        print(f"[data] {sym}: {len(df)} bars {df.index[0]} -> {df.index[-1]}")
        try:
            f = fetch_funding(sym)
            f.to_csv(csv_path(sym, "funding"), index_label="time")
            print(f"[data] {sym}: {len(f)} funding records")
        except Exception as e:  # funding is optional; the backtest falls back to a default rate
            print(f"[data] {sym}: funding download failed ({e}); default rate will be used")


def drop_unclosed(df: pd.DataFrame, now: pd.Timestamp | None = None) -> pd.DataFrame:
    """Remove the bar that is still forming."""
    now = now or pd.Timestamp.now(tz="UTC")
    return df[df.index + BAR <= now]


def load_bars(symbol: str) -> pd.DataFrame:
    df = pd.read_csv(csv_path(symbol), index_col="time", parse_dates=["time"])
    if df.index.tz is None:
        df.index = df.index.tz_localize("UTC")
    return df[["open", "high", "low", "close", "volume"]].astype(float)


def load_funding(symbol: str) -> pd.Series:
    p = csv_path(symbol, "funding")
    if not p.exists():
        return pd.Series(dtype=float, name="funding")
    s = pd.read_csv(p, index_col="time", parse_dates=["time"])["funding"]
    if s.index.tz is None:
        s.index = s.index.tz_localize("UTC")
    return s

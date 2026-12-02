"""Local signals dashboard: http://127.0.0.1:8765  (signals only, never places orders).

Run with ``python -m mexcbot dashboard``. Data comes from MEXC's public API plus
CoinGecko (BTC dominance, market cap) and alternative.me (Fear & Greed). If a
source is unreachable that tile shows "n/a" and the rest keeps working.
"""
from __future__ import annotations

import json
import logging
import math
import os
import pickle
import threading
import time
import webbrowser
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import numpy as np
import pandas as pd
import requests

from ..config import STATE_DIR, Settings
from ..data import drop_unclosed, fetch_klines
from ..signals_engine import analyse, last_big_move, swing_windows

log = logging.getLogger("mexcbot.dashboard")
HERE = Path(__file__).resolve().parent
TIMEFRAMES = [("5m", "Min5", pd.Timedelta("5min")), ("15m", "Min15", pd.Timedelta("15min")),
              ("1h", "Min60", pd.Timedelta("1h"))]
BARS = 1500


def coins() -> list[str]:
    raw = os.environ.get("DASHBOARD_COINS", "")
    return [c.strip().upper() for c in raw.split(",") if c.strip()] or ["BTC_USDT", "ETH_USDT", "SOL_USDT"]


def _clean(o):
    if isinstance(o, dict):
        return {k: _clean(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_clean(v) for v in o]
    if isinstance(o, (pd.Timestamp, datetime)):
        return o.isoformat()
    if isinstance(o, (np.floating, float)):
        return None if not math.isfinite(float(o)) else float(o)
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, np.bool_):
        return bool(o)
    return o


def market_header() -> dict:
    out = {"btc_dominance": None, "mcap_change_24h": None, "fear_greed": None, "fear_greed_label": None}
    try:
        g = requests.get("https://api.coingecko.com/api/v3/global", timeout=10).json()["data"]
        out["btc_dominance"] = g["market_cap_percentage"]["btc"]
        out["mcap_change_24h"] = g["market_cap_change_percentage_24h_usd"]
    except Exception as e:
        log.warning("CoinGecko unavailable: %s", e)
    try:
        f = requests.get("https://api.alternative.me/fng/?limit=1", timeout=10).json()["data"][0]
        out["fear_greed"] = int(f["value"])
        out["fear_greed_label"] = f["value_classification"]
    except Exception as e:
        log.warning("Fear & Greed unavailable: %s", e)
    return out


def strategy_status(h1: dict[str, pd.DataFrame]) -> dict:
    """The tested 4h strategy: current signal per coin, and the paper account if it is running."""
    out = {"signals": {}, "paper": None}
    try:
        from ..signals import highwin_signals
        st = Settings().strategy
        for c, d in h1.items():
            sig, _ = highwin_signals(d, st)
            last = sig[sig != 0]
            out["signals"][c] = {"last_signal": "LONG" if len(last) and last.iat[-1] > 0 else "SHORT" if len(last) else None,
                                 "time": (last.index[-1] + pd.Timedelta("1h")) if len(last) else None}
    except Exception as e:
        log.warning("strategy status failed: %s", e)
    p = STATE_DIR / "paper_highwin.pkl"
    if p.exists():
        try:
            with open(p, "rb") as fh:
                eng = pickle.load(fh)
            out["paper"] = {"equity": eng.mtm(), "start": eng.equity0, "open": [
                {"symbol": s, "side": "LONG" if t.side > 0 else "SHORT", "entry": t.entry_price, "stop": t.stop,
                 "target": t.target} for s, t in eng.open.items()], "closed": len(eng.done),
                "wins": sum(1 for t in eng.done if t.realized_pnl() > 0),
                "halted": bool(getattr(eng, "halted_dd", False))}
        except Exception as e:
            log.warning("paper state unreadable: %s", e)
    return out


class Store:
    def __init__(self):
        self.lock = threading.Lock()
        self.state: dict = {"status": "loading"}
        self.busy = False

    def refresh(self):
        if self.busy:
            return
        self.busy = True
        try:
            now = datetime.now(timezone.utc)
            rows, h1_all, errors = [], {}, []
            for c in coins():
                for name, code, bar in TIMEFRAMES:
                    try:
                        df = fetch_klines(c, now - bar.to_pytimedelta() * (BARS + 5), now, interval=code)
                        df = drop_unclosed(df.astype(float), pd.Timestamp(now)) if len(df) else df
                        if bar == pd.Timedelta("1h"):
                            h1_all[c] = df
                        if len(df) < 700:
                            raise RuntimeError(f"only {len(df)} bars")
                        rows.append({"coin": c, "tf": name, **analyse(df, bar)})
                    except Exception as e:
                        errors.append(f"{c} {name}: {e}")
                        log.warning("row %s %s failed: %s", c, name, e)
            # longer 1h history for swing windows
            windows = {}
            for c in coins():
                try:
                    d = fetch_klines(c, now - timedelta(days=200), now)
                    windows[c] = swing_windows(d)
                    h1_all.setdefault(c, d)
                except Exception as e:
                    errors.append(f"{c} swing windows: {e}")
            state = {"status": "ok", "updated": now, "coins": coins(), "market": market_header(), "rows": rows,
                     "windows_utc": windows, "big_move": last_big_move(h1_all), "strategy": strategy_status(h1_all),
                     "errors": errors,
                     "settings": {"tp_atr": 1.5, "sl_atr": 1.0, "strong_conf": 0.6, "cost_pct": 0.14}}
            with self.lock:
                self.state = _clean(state)
        finally:
            self.busy = False

    def get(self):
        with self.lock:
            return self.state


STORE = Store()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body: bytes, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/api/state"):
            self._send(200, json.dumps(STORE.get()).encode(), "application/json")
        elif self.path in ("/", "/index.html"):
            self._send(200, (HERE / "index.html").read_bytes(), "text/html; charset=utf-8")
        else:
            self._send(404, b"not found", "text/plain")

    def do_POST(self):
        if self.path.startswith("/api/refresh"):
            threading.Thread(target=STORE.refresh, daemon=True).start()
            self._send(202, b'{"ok":true}', "application/json")
        else:
            self._send(404, b"not found", "text/plain")


def serve(port: int = 8765, open_browser: bool = True, every: int = 60):
    def loop():
        while True:
            try:
                STORE.refresh()
            except Exception:
                log.exception("refresh failed")
            time.sleep(every)

    threading.Thread(target=loop, daemon=True).start()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    url = f"http://127.0.0.1:{port}"
    print(f"Dashboard running at {url}  (close this window to stop)")
    if open_browser:
        threading.Timer(1.5, lambda: webbrowser.open(url)).start()
    httpd.serve_forever()

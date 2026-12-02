"""Thin MEXC USDT-M futures (contract API v1) client.

Only the handful of calls the bot needs. Before trusting it with money, check
each endpoint against MEXC's current futures API docs and test with the
smallest size: exchanges change these APIs, and MEXC has at times limited
futures order placement through the API to approved accounts.

Signing (contract API v1): ``Signature = HMAC_SHA256(secret, apiKey + timestampMs + paramString)``
where ``paramString`` is the sorted, ``&``-joined query for GET and the raw
JSON body for POST.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import time
from urllib.parse import urlencode

import requests

BASE = "https://contract.mexc.com"
log = logging.getLogger("mexcbot.exchange")

# MEXC order sides
OPEN_LONG, CLOSE_SHORT, OPEN_SHORT, CLOSE_LONG = 1, 2, 3, 4
TYPE_LIMIT, TYPE_POST_ONLY, TYPE_MARKET = 1, 2, 5
ISOLATED = 1


class MexcError(RuntimeError):
    pass


class MexcFutures:
    def __init__(self, api_key: str | None = None, api_secret: str | None = None, dry_run: bool = True):
        self.key = api_key or os.environ.get("MEXC_API_KEY", "")
        self.secret = api_secret or os.environ.get("MEXC_API_SECRET", "")
        self.dry_run = dry_run
        self.s = requests.Session()
        self._details: dict = {}

    # ------------------------------------------------------------- transport
    def _sign(self, ts: str, param_str: str) -> str:
        return hmac.new(self.secret.encode(), (self.key + ts + param_str).encode(), hashlib.sha256).hexdigest()

    def _request(self, method: str, path: str, params: dict | None = None, body=None, private=False):
        url = BASE + path
        headers = {"Content-Type": "application/json"}
        data = None
        if private:
            if not self.key or not self.secret:
                raise MexcError("MEXC_API_KEY / MEXC_API_SECRET are not set")
            ts = str(int(time.time() * 1000))
            if method == "GET":
                param_str = urlencode(sorted((params or {}).items()))
            else:
                data = json.dumps(body if body is not None else {}, separators=(",", ":"))
                param_str = data
            headers.update({"ApiKey": self.key, "Request-Time": ts, "Signature": self._sign(ts, param_str)})
        elif body is not None:
            data = json.dumps(body, separators=(",", ":"))
        r = self.s.request(method, url, params=params if method == "GET" else None, data=data,
                           headers=headers, timeout=15)
        r.raise_for_status()
        js = r.json()
        if not js.get("success", False):
            raise MexcError(f"{path}: code={js.get('code')} msg={js.get('message')}")
        return js.get("data")

    def _write(self, path: str, body):
        """Private POST that changes state. In dry-run it only logs."""
        if self.dry_run:
            log.info("DRY-RUN %s %s", path, body)
            return {"dry_run": True}
        return self._request("POST", path, body=body, private=True)

    # ---------------------------------------------------------------- public
    def contract(self, symbol: str) -> dict:
        if symbol not in self._details:
            self._details[symbol] = self._request("GET", "/api/v1/contract/detail", {"symbol": symbol})
        return self._details[symbol]

    def to_contracts(self, symbol: str, qty_base: float) -> int:
        """Convert a base-asset quantity (e.g. BTC) into whole contracts, rounded down."""
        d = self.contract(symbol)
        size = float(d["contractSize"])
        vol = int(qty_base / size)
        return vol if vol >= int(d.get("minVol", 1)) else 0

    def round_price(self, symbol: str, price: float) -> float:
        unit = float(self.contract(symbol).get("priceUnit", 0.01))
        return round(round(price / unit) * unit, 10)

    # --------------------------------------------------------------- private
    def equity(self) -> float:
        d = self._request("GET", "/api/v1/private/account/asset/USDT", private=True)
        return float(d.get("equity", d.get("availableBalance", 0.0)))

    def positions(self, symbol: str | None = None) -> list[dict]:
        p = {"symbol": symbol} if symbol else {}
        return self._request("GET", "/api/v1/private/position/open_positions", p, private=True) or []

    def set_leverage(self, symbol: str, leverage: int):
        for pos_type in (1, 2):  # long and short sides
            self._write("/api/v1/private/position/change_leverage",
                        {"symbol": symbol, "leverage": int(leverage), "openType": ISOLATED, "positionType": pos_type})

    def market_order(self, symbol: str, side: int, vol: int, leverage: int, tag: str = ""):
        return self._write("/api/v1/private/order/submit",
                           {"symbol": symbol, "price": 0, "vol": vol, "leverage": int(leverage), "side": side,
                            "type": TYPE_MARKET, "openType": ISOLATED, "externalOid": tag[:32] or None})

    def limit_close(self, symbol: str, side: int, vol: int, price: float, leverage: int):
        return self._write("/api/v1/private/order/submit",
                           {"symbol": symbol, "price": self.round_price(symbol, price), "vol": vol,
                            "leverage": int(leverage), "side": side, "type": TYPE_LIMIT,
                            "openType": ISOLATED, "reduceOnly": True})

    def stop_market(self, symbol: str, close_side: int, vol: int, trigger: float, leverage: int):
        """Exchange-side stop: a trigger order that closes at market. Lives on MEXC even if the bot dies."""
        trigger_type = 2 if close_side == CLOSE_LONG else 1   # long stop: price <= trigger
        return self._write("/api/v1/private/planorder/place",
                           {"symbol": symbol, "vol": vol, "leverage": int(leverage), "side": close_side,
                            "openType": ISOLATED, "triggerPrice": self.round_price(symbol, trigger),
                            "triggerType": trigger_type, "executeCycle": 2, "orderType": TYPE_MARKET,
                            "trend": 1})

    def cancel_all(self, symbol: str):
        self._write("/api/v1/private/order/cancel_all", {"symbol": symbol})
        self._write("/api/v1/private/planorder/cancel_all", {"symbol": symbol})

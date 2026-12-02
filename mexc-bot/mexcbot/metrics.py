"""Performance statistics. Expectancy and drawdown matter more than win rate."""
from __future__ import annotations

import numpy as np
import pandas as pd


def max_drawdown(equity: pd.Series) -> float:
    peak = equity.cummax()
    return float((equity / peak - 1).min()) if len(equity) else 0.0


def summarize(trades: pd.DataFrame, equity: pd.Series, initial: float) -> dict:
    out: dict = {}
    if len(equity) == 0:
        return out
    years = max((equity.index[-1] - equity.index[0]).days / 365.25, 1e-9)
    final = float(equity.iloc[-1])
    daily = equity.resample("1D").last().ffill()
    dr = daily.pct_change().dropna()
    sd = dr.std()
    downside = dr[dr < 0].std()
    out["start"] = equity.index[0].strftime("%Y-%m-%d")
    out["end"] = equity.index[-1].strftime("%Y-%m-%d")
    out["total_return"] = final / initial - 1
    out["cagr"] = (final / initial) ** (1 / years) - 1 if final > 0 else -1.0
    out["max_drawdown"] = max_drawdown(equity)
    out["sharpe"] = float(dr.mean() / sd * np.sqrt(365)) if sd > 0 else 0.0
    out["sortino"] = float(dr.mean() / downside * np.sqrt(365)) if downside and downside > 0 else 0.0
    out["calmar"] = out["cagr"] / abs(out["max_drawdown"]) if out["max_drawdown"] < 0 else 0.0
    n = len(trades)
    out["trades"] = n
    if n:
        wins = trades[trades["pnl"] > 0]
        losses = trades[trades["pnl"] <= 0]
        out["win_rate"] = len(wins) / n
        out["expectancy_R"] = float(trades["R"].mean())
        out["avg_win_R"] = float(wins["R"].mean()) if len(wins) else 0.0
        out["avg_loss_R"] = float(losses["R"].mean()) if len(losses) else 0.0
        gl = -losses["pnl"].sum()
        out["profit_factor"] = float(wins["pnl"].sum() / gl) if gl > 0 else float("inf")
        out["fees"] = float(trades["fees"].sum())
        out["funding"] = float(trades["funding"].sum())
        out["trades_per_month"] = n / (years * 12)
        out["avg_bars_held"] = float(trades["bars"].mean())
    return out


def yearly_returns(equity: pd.Series) -> pd.Series:
    y = equity.resample("YE").last()
    first = equity.iloc[0]
    prev = pd.concat([pd.Series([first]), y.iloc[:-1]]).to_numpy()
    return pd.Series(y.to_numpy() / prev - 1, index=y.index.year)


def monte_carlo_drawdown(trades: pd.DataFrame, risk_per_trade: float, n: int = 5000, seed: int = 1) -> dict:
    """Bootstrap the trade sequence (returns as % of equity) to see how bad drawdowns can get."""
    if len(trades) < 10:
        return {}
    rets = (trades["R"] * risk_per_trade * trades.get("risk_mult", 1.0)).to_numpy()
    rng = np.random.default_rng(seed)
    dds, finals = [], []
    for _ in range(n):
        path = np.cumprod(1 + rng.choice(rets, size=len(rets), replace=True))
        peak = np.maximum.accumulate(np.concatenate([[1.0], path]))[1:]
        dds.append((path / peak - 1).min())
        finals.append(path[-1] - 1)
    dds, finals = np.array(dds), np.array(finals)
    return {
        "dd_median": float(np.median(dds)), "dd_p95": float(np.quantile(dds, 0.05)),
        "ret_p5": float(np.quantile(finals, 0.05)), "ret_median": float(np.median(finals)),
        "prob_loss": float((finals < 0).mean()),
    }


def bootstrap_expectancy(trades: pd.DataFrame, n: int = 10000, seed: int = 0) -> dict:
    """95% confidence interval of the average R, and the chance the true edge is zero or less."""
    if len(trades) < 10:
        return {}
    r = trades["R"].to_numpy()
    rng = np.random.default_rng(seed)
    means = rng.choice(r, size=(n, len(r)), replace=True).mean(axis=1)
    return {"lo": float(np.quantile(means, 0.025)), "hi": float(np.quantile(means, 0.975)),
            "p_no_edge": float((means <= 0).mean()), "t_stat": float(r.mean() / (r.std(ddof=1) / np.sqrt(len(r))))}

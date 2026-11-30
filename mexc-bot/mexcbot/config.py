"""Settings for the bot.

Everything that changes risk or behaviour lives here so it is easy to audit.
Secrets (API keys) are never stored here: they come from the environment or a
local ``.env`` file that git ignores.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT / "data"
STATE_DIR = ROOT / "state"
REPORT_DIR = ROOT / "reports"
MODEL_DIR = ROOT / "models"


def load_dotenv(path: Path | None = None) -> None:
    """Minimal .env loader (KEY=VALUE lines). Existing env vars win."""
    path = path or ROOT / ".env"
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        os.environ.setdefault(key, value)


@dataclass(frozen=True)
class SymbolSpec:
    symbol: str          # MEXC contract symbol, e.g. BTC_USDT
    max_leverage: float  # hard cap agreed for this market
    slippage_bps: float  # assumed slippage per market fill, in basis points


SYMBOLS: dict[str, SymbolSpec] = {
    "BTC_USDT": SymbolSpec("BTC_USDT", 3.0, 2.0),
    "ETH_USDT": SymbolSpec("ETH_USDT", 3.0, 3.0),
    "SOL_USDT": SymbolSpec("SOL_USDT", 2.0, 5.0),
}


@dataclass
class RiskConfig:
    risk_per_trade: float = 0.01      # 1% of equity at the stop (hard ceiling)
    max_positions: int = 2            # across all symbols
    daily_loss_stop: float = 0.03     # flat and no new trades for the rest of the UTC day
    # Circuit breaker for paper/live: stop opening trades if equity falls this far below
    # its peak (about 1.6x the worst out-of-sample drawdown of the 4h strategy). Open
    # trades keep their stops. Resume with `python -m mexcbot reset-halt`.
    max_drawdown_halt: float = 0.12
    margin_mode: str = "isolated"


@dataclass
class CostConfig:
    # Conservative defaults. MEXC futures fees vary by VIP tier and promotions;
    # set these to your real rates.
    taker_fee: float = 0.0004         # 0.04% per market fill
    maker_fee: float = 0.0001         # 0.01% per resting limit fill (take-profit)
    default_funding_8h: float = 0.0001  # used when funding history is missing


@dataclass
class StrategyConfig:
    # Baseline (agreed in chat)
    trend_ema_4h: int = 200
    pullback_ema: int = 21
    rsi_len: int = 14
    rsi_long_cross: float = 45.0
    rsi_short_cross: float = 55.0
    pullback_lookback: int = 3        # bars in which price must have touched the 21 EMA
    pullback_tolerance: float = 0.002 # "touch" = within 0.2% of the EMA
    atr_len: int = 14
    stop_atr: float = 1.5
    partial_r: float = 1.5            # take half at 1.5R
    partial_fraction: float = 0.5
    max_hold_bars: int = 24 * 14      # safety time stop (two weeks)

    # High-win-rate 4h variant: same pullback entry on 4h bars, one fixed target,
    # wide stop. Chosen on 2020-2022 data only (see the report's sensitivity table).
    hw_tp_atr: float = 0.5            # take everything at 0.5x 4h ATR
    hw_sl_atr: float = 3.0            # stop at 3.0x 4h ATR
    hw_max_hold: int = 48 * 4         # 48 four-hour bars, in 1h bars

    # Mean-reversion leg (advanced only)
    bb_len: int = 20
    bb_std: float = 2.0
    mr_rsi_low: float = 30.0
    mr_rsi_high: float = 70.0
    mr_max_hold: int = 24


@dataclass
class AdvancedConfig:
    use_regime: bool = True
    use_mean_reversion: bool = True
    use_ml_filter: bool = True
    use_vol_target: bool = True
    hmm_states: int = 3
    target_vol_annual: float = 0.60   # crypto-scale target for vol-targeted sizing
    vol_scale_min: float = 0.35       # never shrink risk below 35% of base
    ml_threshold: float = 0.50        # minimum P(win) to take a signal
    ml_min_train: int = 150           # minimum labelled candidates to fit a model
    wf_train_months: int = 18         # minimum history before the first test fold
    wf_test_months: int = 3           # walk-forward step
    embargo_bars: int = 48            # gap after training data (purging + embargo)


@dataclass
class Settings:
    symbols: list[str] = field(default_factory=lambda: list(SYMBOLS))
    risk: RiskConfig = field(default_factory=RiskConfig)
    costs: CostConfig = field(default_factory=CostConfig)
    strategy: StrategyConfig = field(default_factory=StrategyConfig)
    advanced: AdvancedConfig = field(default_factory=AdvancedConfig)
    initial_equity: float = 10_000.0


def live_trading_enabled() -> bool:
    """Live trading needs an explicit opt-in in the environment."""
    return os.environ.get("MEXC_LIVE_TRADING", "false").strip().lower() == "true"

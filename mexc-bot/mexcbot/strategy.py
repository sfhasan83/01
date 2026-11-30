"""Baseline and advanced strategy pipelines.

Baseline: the rules agreed in chat, unchanged.

Advanced (each part can be switched off in ``AdvancedConfig`` for ablation):
1. Regime detection: 4h ADX plus a causal Gaussian HMM on 4h return/volatility.
   Trend entries only in trending regimes; mean-reversion entries only in calm
   ranges; risk is halved when the HMM says the market is turbulent.
2. Ensemble: trend-pullback and Bollinger mean-reversion signals, routed by regime.
3. ML meta-label filter: gradient-boosted trees estimate P(trade ends with R > 0)
   for each candidate. Trained walk-forward on past candidates only, with purging
   (no training trade may end inside the embargo before the test window).
4. Volatility-targeted sizing: risk shrinks when realised volatility is above
   target. Risk never goes above the 1% base, it can only be reduced.
"""
from __future__ import annotations

import pickle
from dataclasses import replace

import numpy as np
import pandas as pd
from sklearn.ensemble import HistGradientBoostingClassifier

from .backtest import BAR, funding_per_bar, max_hold_for
from .config import MODEL_DIR, SYMBOLS, Settings
from .regime import adx_4h, fit_hmm, hmm_probs
from .signals import (baseline_signals, build_frame, feature_matrix, highwin_signals,
                      mean_reversion_signals)
from .trade import Trade

ADX_TREND = 20.0          # fixed a priori, not optimised
TURBULENT_P = 0.6
MR_MAX_TURBULENT_P = 0.5


# ---------------------------------------------------------------- frames
def prepare(bars: dict[str, pd.DataFrame], funding: dict[str, pd.Series], settings: Settings) -> dict[str, pd.DataFrame]:
    btc = bars.get("BTC_USDT")
    frames = {}
    for s, df in bars.items():
        f = build_frame(df, settings.strategy, funding.get(s), btc)
        f["fund_rate"], f["fund_assumed"] = funding_per_bar(f.index, funding.get(s), settings.costs.default_funding_8h)
        f["adx_4h"] = adx_4h(df, f.index + BAR).to_numpy()
        f["sig_trend"] = baseline_signals(f, settings.strategy)
        f["sig_mr"] = mean_reversion_signals(f, settings.strategy)
        frames[s] = f
    return frames


def baseline_frames(frames: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame]:
    out = {}
    for s, f in frames.items():
        g = f.copy()
        g["entry_side"] = g["sig_trend"]
        g["entry_kind"] = "trend"
        g["risk_mult"] = 1.0
        g["target_dist"] = np.nan
        out[s] = g
    return out


def highwin_frames(frames: dict[str, pd.DataFrame], bars: dict[str, pd.DataFrame],
                   settings: Settings) -> dict[str, pd.DataFrame]:
    """4h pullback entries with one fixed target and a wide stop (high-win-rate variant)."""
    st = settings.strategy
    out = {}
    for s, f in frames.items():
        g = f.copy()
        sig, atr4 = highwin_signals(bars[s], st)
        g["entry_side"] = sig.reindex(g.index).fillna(0).astype(int)
        g["entry_kind"] = "fixed"
        g["risk_mult"] = 1.0
        a = atr4.reindex(g.index)
        g["target_dist"] = st.hw_tp_atr * a
        g["stop_dist"] = st.hw_sl_atr * a
        out[s] = g
    return out


# -------------------------------------------------------------- labelling
def simulate_label(f: pd.DataFrame, i: int, side: int, kind: str, settings: Settings, symbol: str):
    """Run one candidate on its own (qty 1) and return (R net of costs, exit time)."""
    st, costs = settings.strategy, settings.costs
    if i + 1 >= len(f):
        return np.nan, None
    slip = SYMBOLS[symbol].slippage_bps / 1e4 if symbol in SYMBOLS else 0.0003
    o = f["open"].to_numpy(); h = f["high"].to_numpy(); l = f["low"].to_numpy()
    c = f["close"].to_numpy(); e = f["ema21"].to_numpy(); fr = f["fund_rate"].to_numpy()
    fa = f["fund_assumed"].to_numpy()
    idx = f.index
    stop_dist = st.stop_atr * f["atr"].iat[i]
    entry = o[i + 1] * (1 + side * slip)
    if kind == "trend":
        target = entry + side * st.partial_r * stop_dist
    else:
        target = entry + side * abs(f["bb_mid"].iat[i] - f["close"].iat[i])
    tr = Trade(symbol, side, kind, idx[i], idx[i + 1], entry, entry - side * stop_dist, 1.0, target,
               stop_dist, st.partial_fraction,
               max_hold_for(kind, st),
               costs.taker_fee, costs.maker_fee, slip)
    for j in range(i + 1, len(f)):
        tr.on_bar(idx[j], o[j], h[j], l[j], c[j], e[j])
        if tr.closed:
            break
        if fr[j]:
            tr.apply_funding(c[j], fr[j], bool(fa[j]))
    if not tr.closed:
        return np.nan, None  # unfinished trades cannot be labelled
    return tr.r_multiple(), tr.exit_time


def candidate_table(frames: dict[str, pd.DataFrame], settings: Settings, use_mr: bool) -> pd.DataFrame:
    """All raw candidates with their stand-alone outcome (cached by the caller)."""
    rows = []
    for s, f in frames.items():
        pos = {t: k for k, t in enumerate(f.index)}
        for kind, col in (("trend", "sig_trend"), ("mr", "sig_mr")):
            if kind == "mr" and not use_mr:
                continue
            for t in f.index[f[col] != 0]:
                i = pos[t]
                side = int(f[col].iat[i])
                R, exit_t = simulate_label(f, i, side, kind, settings, s)
                rows.append({"symbol": s, "time": t, "side": side, "kind": kind, "R": R, "exit_time": exit_t})
    return pd.DataFrame(rows)


# ------------------------------------------------------------------ model
def make_model(seed: int = 0) -> HistGradientBoostingClassifier:
    # Shallow, heavily regularised trees: the data is small and noisy.
    return HistGradientBoostingClassifier(max_depth=3, learning_rate=0.04, max_iter=250,
                                          min_samples_leaf=40, l2_regularization=1.0,
                                          early_stopping=False, random_state=seed)


def regime_gate(f: pd.DataFrame, cand: pd.DataFrame, adv) -> pd.Series:
    """True where a candidate is allowed by the regime router."""
    if not adv.use_regime:
        return pd.Series(True, index=cand.index)
    adx = f["adx_4h"].reindex(cand["time"]).to_numpy()
    turb = f["hmm_p2"].reindex(cand["time"]).to_numpy() if "hmm_p2" in f else np.zeros(len(cand))
    is_trend = cand["kind"].to_numpy() == "trend"
    ok_trend = is_trend & (adx >= ADX_TREND)
    ok_mr = (~is_trend) & (adx < ADX_TREND) & (np.nan_to_num(turb) < MR_MAX_TURBULENT_P)
    return pd.Series(ok_trend | ok_mr, index=cand.index)


def risk_multiplier(f: pd.DataFrame, cand: pd.DataFrame, prob: np.ndarray, settings: Settings) -> np.ndarray:
    adv = settings.advanced
    m = np.ones(len(cand))
    if adv.use_vol_target:
        rv = f["rv_168"].reindex(cand["time"]).to_numpy()
        m *= np.clip(adv.target_vol_annual / np.where(rv > 0, rv, np.nan), adv.vol_scale_min, 1.0)
    if adv.use_regime and "hmm_p2" in f:
        turb = f["hmm_p2"].reindex(cand["time"]).to_numpy()
        m *= np.where(np.nan_to_num(turb) > TURBULENT_P, 0.5, 1.0)
    if adv.use_ml_filter:
        thr = adv.ml_threshold
        m *= np.clip(0.5 + (prob - thr) / 0.2 * 0.5, 0.5, 1.0)
    return np.nan_to_num(m, nan=adv.vol_scale_min)


def _features_for(frames, cand):
    xs = []
    for s, grp in cand.groupby("symbol", sort=False):
        f = frames[s]
        side = pd.Series(grp["side"].to_numpy(), index=grp["time"])
        kind = pd.Series(grp["kind"].to_numpy(), index=grp["time"])
        x = feature_matrix(f, pd.Index(grp["time"]), side, kind)
        x.index = grp.index
        xs.append(x)
    return pd.concat(xs).loc[cand.index]


def add_hmm(frames, bars, until, settings):
    for s, f in frames.items():
        model = fit_hmm(bars[s], until=until, n_states=settings.advanced.hmm_states)
        p = hmm_probs(model, bars[s], f.index + BAR)
        for col in p:
            f[col] = p[col].to_numpy()


def walk_forward(bars: dict[str, pd.DataFrame], funding: dict[str, pd.Series], settings: Settings,
                 cand_cache: pd.DataFrame | None = None, log=print):
    """Out-of-sample advanced frames, built fold by fold.

    Returns (frames_with_entries, oos_start, fold_log, candidates_with_probs).
    """
    adv = settings.advanced
    frames = prepare(bars, funding, settings)
    cand = cand_cache.copy() if cand_cache is not None else candidate_table(frames, settings, True)
    if not adv.use_mean_reversion:
        cand = cand[cand["kind"] == "trend"]
    cand = cand.reset_index(drop=True)

    start = max(f.index[0] for f in frames.values())
    end = min(f.index[-1] for f in frames.values())
    first_test = (start + pd.DateOffset(months=adv.wf_train_months)).normalize()
    bounds = []
    t0 = first_test
    while t0 < end:
        t1 = t0 + pd.DateOffset(months=adv.wf_test_months)
        bounds.append((t0, min(t1, end + BAR)))
        t0 = t1

    out = {s: f.copy() for s, f in frames.items()}
    for g in out.values():
        g["entry_side"] = 0
        g["entry_kind"] = "trend"
        g["risk_mult"] = 0.0
        g["target_dist"] = np.nan
    cand["prob"] = np.nan
    cand["taken"] = False
    fold_log = []
    embargo = adv.embargo_bars * BAR

    for t0, t1 in bounds:
        fold_frames = {s: f.copy() for s, f in frames.items()}
        if adv.use_regime:
            add_hmm(fold_frames, bars, t0 - embargo, settings)
        else:
            for f in fold_frames.values():
                for k in range(3):
                    f[f"hmm_p{k}"] = np.nan

        gate = pd.Series(False, index=cand.index)
        for s, f in fold_frames.items():
            m = cand["symbol"] == s
            gate[m] = regime_gate(f, cand[m], adv).to_numpy()
        test = cand[gate & (cand["time"] >= t0) & (cand["time"] < t1)]
        train = cand[gate & (cand["time"] < t0) & cand["exit_time"].notna() & cand["R"].notna()]
        train = train[pd.to_datetime(train["exit_time"], utc=True) < t0 - embargo]

        probs = np.full(len(test), 1.0)
        info = {"test_start": t0.date(), "test_end": t1.date(), "train_n": len(train), "test_n": len(test)}
        if adv.use_ml_filter and len(test):
            if len(train) >= adv.ml_min_train and train["R"].gt(0).nunique() == 2:
                Xtr = _features_for(fold_frames, train)
                ytr = (train["R"] > 0).astype(int)
                model = make_model()
                model.fit(Xtr, ytr)
                probs = model.predict_proba(_features_for(fold_frames, test))[:, 1]
                info["train_win_rate"] = float(ytr.mean())
            else:
                probs = np.full(len(test), adv.ml_threshold)  # not enough history: neutral, half size
                info["note"] = "too little training data, no filter"
        cand.loc[test.index, "prob"] = probs
        keep = probs >= (adv.ml_threshold if adv.use_ml_filter else -1)
        info["taken"] = int(keep.sum())
        fold_log.append(info)
        log(f"[wf] {t0.date()}..{t1.date()} train={len(train)} test={len(test)} kept={int(keep.sum())}")

        for s, f in fold_frames.items():
            sel = test[(test["symbol"] == s) & keep]
            if not len(sel):
                continue
            mult = risk_multiplier(f, sel, cand.loc[sel.index, "prob"].to_numpy(), settings)
            g = out[s]
            # one entry per bar: trend wins if both fire on the same bar
            sel = sel.assign(mult=mult).sort_values("kind", ascending=False)
            sel = sel[~sel["time"].duplicated(keep="first")]
            g.loc[sel["time"], "entry_side"] = sel["side"].to_numpy()
            g.loc[sel["time"], "entry_kind"] = sel["kind"].to_numpy()
            g.loc[sel["time"], "risk_mult"] = sel["mult"].to_numpy()
            tdist = (f.loc[sel["time"], "bb_mid"] - f.loc[sel["time"], "close"]).abs().to_numpy()
            g.loc[sel["time"], "target_dist"] = tdist
            cand.loc[sel.index, "taken"] = True

    return out, first_test, fold_log, cand


# ----------------------------------------------------- live/paper model
def train_final_model(bars, funding, settings: Settings, path=None):
    """Fit the HMMs and ML filter on all history, for paper/live trading."""
    adv = settings.advanced
    frames = prepare(bars, funding, settings)
    hmms = {s: fit_hmm(bars[s], n_states=adv.hmm_states) for s in bars}
    for s, f in frames.items():
        p = hmm_probs(hmms[s], bars[s], f.index + BAR)
        for col in p:
            f[col] = p[col].to_numpy()
    cand = candidate_table(frames, settings, adv.use_mean_reversion)
    gate = pd.Series(False, index=cand.index)
    for s, f in frames.items():
        m = cand["symbol"] == s
        gate[m] = regime_gate(f, cand[m], adv).to_numpy()
    train = cand[gate & cand["R"].notna()]
    model = None
    if adv.use_ml_filter and len(train) >= adv.ml_min_train:
        model = make_model().fit(_features_for(frames, train), (train["R"] > 0).astype(int))
    bundle = {"hmms": hmms, "model": model, "settings": settings,
              "trained_until": str(min(f.index[-1] for f in frames.values())), "n_train": len(train)}
    path = path or MODEL_DIR / "advanced.pkl"
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "wb") as fh:
        pickle.dump(bundle, fh)
    return bundle


def latest_decisions(bars, funding, settings: Settings, bundle: dict | None, variant: str) -> list[dict]:
    """Entry decisions at the close of the most recent completed bar.

    ``variant`` is "baseline", "advanced" or "highwin".
    """
    frames = prepare(bars, funding, settings)
    decisions = []
    if variant == "highwin":
        for s, g in highwin_frames(frames, bars, settings).items():
            r = g.iloc[-1]
            if r["entry_side"] != 0 and np.isfinite(r["stop_dist"]):
                decisions.append({"symbol": s, "time": g.index[-1], "side": int(r["entry_side"]), "kind": "fixed",
                                  "stop_dist": float(r["stop_dist"]), "mult": 1.0,
                                  "tdist": float(r["target_dist"]), "prob": np.nan})
        return decisions
    for s, f in frames.items():
        t = f.index[-1]
        row = f.iloc[-1]
        if variant == "baseline":
            if row["sig_trend"] != 0:
                decisions.append({"symbol": s, "time": t, "side": int(row["sig_trend"]), "kind": "trend",
                                  "stop_dist": settings.strategy.stop_atr * row["atr"], "mult": 1.0,
                                  "tdist": np.nan, "prob": np.nan})
            continue
        p = hmm_probs(bundle["hmms"][s], bars[s], f.index + BAR)
        for col in p:
            f[col] = p[col].to_numpy()
        cands = []
        for kind, col in (("trend", "sig_trend"), ("mr", "sig_mr")):
            if kind == "mr" and not settings.advanced.use_mean_reversion:
                continue
            if f[col].iat[-1] != 0:
                cands.append({"symbol": s, "time": t, "side": int(f[col].iat[-1]), "kind": kind})
        if not cands:
            continue
        cand = pd.DataFrame(cands)
        cand = cand[regime_gate(f, cand, settings.advanced).to_numpy()]
        if not len(cand):
            continue
        prob = np.full(len(cand), 1.0)
        if bundle.get("model") is not None and settings.advanced.use_ml_filter:
            prob = bundle["model"].predict_proba(_features_for({s: f}, cand))[:, 1]
            keep = prob >= settings.advanced.ml_threshold
            cand, prob = cand[keep], prob[keep]
        if not len(cand):
            continue
        mult = risk_multiplier(f, cand, prob, settings)
        r = cand.iloc[0]
        decisions.append({"symbol": s, "time": t, "side": int(r["side"]), "kind": r["kind"],
                          "stop_dist": settings.strategy.stop_atr * row["atr"], "mult": float(mult[0]),
                          "tdist": abs(row["bb_mid"] - row["close"]), "prob": float(prob[0])})
    decisions.sort(key=lambda d: -d["mult"])
    return decisions


def with_flags(settings: Settings, **flags) -> Settings:
    return replace(settings, advanced=replace(settings.advanced, **flags))

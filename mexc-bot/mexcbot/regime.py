"""Market-regime detection.

A small Gaussian hidden Markov model (diagonal covariance) is fitted with
Baum-Welch on 4h returns and volatility. For trading we only ever use the
**forward-filtered** state probabilities P(state_t | data up to t), never the
smoothed/Viterbi path, which would look into the future.

States are ordered by their volatility mean, so state 0 is the calmest and the
last state is the most turbulent.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

from .indicators import adx, align_to_decisions, resample_ohlcv


def hmm_features(df_1h: pd.DataFrame) -> pd.DataFrame:
    h4 = resample_ohlcv(df_1h, "4h")
    r = np.log(h4["close"]).diff()
    vol = np.log(r.rolling(6).std() + 1e-6)
    return pd.DataFrame({"ret": r, "logvol": vol}).dropna()


class GaussianHMM:
    def __init__(self, n_states: int = 3, n_iter: int = 60, seed: int = 7):
        self.k = n_states
        self.n_iter = n_iter
        self.seed = seed

    # ------------------------------------------------------------- internals
    def _loglik(self, X: np.ndarray) -> np.ndarray:
        var = self.var_[None, :, :]
        diff = X[:, None, :] - self.mu_[None, :, :]
        return -0.5 * (np.log(2 * np.pi * var) + diff ** 2 / var).sum(axis=2)

    def _forward(self, B: np.ndarray):
        T = len(B)
        alpha = np.zeros((T, self.k))
        scale = np.zeros(T)
        a = self.pi_ * B[0]
        scale[0] = a.sum()
        alpha[0] = a / scale[0]
        for t in range(1, T):
            a = (alpha[t - 1] @ self.A_) * B[t]
            scale[t] = a.sum() + 1e-300
            alpha[t] = a / scale[t]
        return alpha, scale

    # ---------------------------------------------------------------- public
    def fit(self, X: np.ndarray) -> "GaussianHMM":
        X = np.asarray(X, float)
        self.mean_, self.std_ = X.mean(0), X.std(0) + 1e-9
        Z = (X - self.mean_) / self.std_
        T, d = Z.shape
        # initialise states on volatility quantiles (last column)
        qs = np.quantile(Z[:, -1], np.linspace(0, 1, self.k + 1))
        lab = np.clip(np.searchsorted(qs[1:-1], Z[:, -1]), 0, self.k - 1)
        self.mu_ = np.array([Z[lab == s].mean(0) if (lab == s).any() else Z.mean(0) for s in range(self.k)])
        self.var_ = np.array([Z[lab == s].var(0) + 1e-3 if (lab == s).sum() > 1 else np.ones(d) for s in range(self.k)])
        self.A_ = np.full((self.k, self.k), 0.05 / (self.k - 1))
        np.fill_diagonal(self.A_, 0.95)
        self.pi_ = np.full(self.k, 1 / self.k)
        prev = -np.inf
        for _ in range(self.n_iter):
            L = self._loglik(Z)
            rowmax = L.max(axis=1, keepdims=True)
            B = np.exp(L - rowmax)
            alpha, scale = self._forward(B)
            beta = np.ones((T, self.k))
            for t in range(T - 2, -1, -1):
                beta[t] = (self.A_ @ (B[t + 1] * beta[t + 1])) / scale[t + 1]
            gamma = alpha * beta
            gamma /= gamma.sum(1, keepdims=True)
            xi = self.A_ * np.einsum("ti,tj->ij", alpha[:-1], (B[1:] * beta[1:]) / scale[1:, None])
            self.pi_ = gamma[0] + 1e-6
            self.pi_ /= self.pi_.sum()
            self.A_ = xi / xi.sum(1, keepdims=True)
            w = gamma.sum(0) + 1e-9
            self.mu_ = (gamma.T @ Z) / w[:, None]
            self.var_ = np.maximum((gamma.T @ (Z ** 2)) / w[:, None] - self.mu_ ** 2, 1e-3)
            ll = np.log(scale).sum() + rowmax.sum()
            if abs(ll - prev) < 1e-4:
                break
            prev = ll
        # order states by volatility mean: 0 = calm ... k-1 = turbulent
        order = np.argsort(self.mu_[:, -1])
        self.mu_, self.var_ = self.mu_[order], self.var_[order]
        self.A_ = self.A_[order][:, order]
        self.pi_ = self.pi_[order]
        return self

    def filter(self, X: np.ndarray) -> np.ndarray:
        """Causal state probabilities: row t uses observations 0..t only."""
        Z = (np.asarray(X, float) - self.mean_) / self.std_
        L = self._loglik(Z)
        B = np.exp(L - L.max(axis=1, keepdims=True))
        alpha, _ = self._forward(B)
        return alpha


_HMM_CACHE: dict = {}


def fit_hmm(df_1h: pd.DataFrame, until: pd.Timestamp | None = None, n_states: int = 3) -> GaussianHMM:
    key = (id(df_1h), len(df_1h), str(until), n_states)
    if key in _HMM_CACHE:
        return _HMM_CACHE[key]
    feats = hmm_features(df_1h)
    if until is not None:
        feats = feats[feats.index <= until]
    model = GaussianHMM(n_states).fit(feats.to_numpy())
    _HMM_CACHE[key] = model
    return model


def hmm_probs(model: GaussianHMM, df_1h: pd.DataFrame, decision_times: pd.DatetimeIndex) -> pd.DataFrame:
    feats = hmm_features(df_1h)
    probs = model.filter(feats.to_numpy())
    out = {}
    for s in range(probs.shape[1]):
        out[f"hmm_p{s}"] = align_to_decisions(pd.Series(probs[:, s], index=feats.index), decision_times).to_numpy()
    return pd.DataFrame(out, index=decision_times)


def adx_4h(df_1h: pd.DataFrame, decision_times: pd.DatetimeIndex, n: int = 14) -> pd.Series:
    h4 = resample_ohlcv(df_1h, "4h")
    return align_to_decisions(adx(h4, n), decision_times)

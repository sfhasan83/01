"""Command line entry point: ``python -m mexcbot <command>``."""
from __future__ import annotations

import argparse
import logging

from .config import STATE_DIR, Settings, load_dotenv


def main(argv=None):
    load_dotenv()
    ap = argparse.ArgumentParser(prog="mexcbot", description="MEXC USDT-M futures bot (BTC, ETH, SOL)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    d = sub.add_parser("download", help="download / update 1h klines and funding history from MEXC")
    d.add_argument("--since", default="2020-01-01")

    b = sub.add_parser("backtest", help="backtest one variant over the full history")

    sub.add_parser("report", help="baseline vs advanced comparison report (walk-forward, out-of-sample)")
    sub.add_parser("train", help="fit the HMMs and ML filter on all history for paper/live use")

    p = sub.add_parser("paper", help="paper trading on live MEXC prices (no orders)")
    p.add_argument("--once", action="store_true", help="run one cycle and exit (for cron / Task Scheduler)")

    lv = sub.add_parser("live", help="live trading. Dry-run unless explicitly enabled")
    lv.add_argument("--once", action="store_true")
    lv.add_argument("--i-understand-the-risks", dest="confirm", action="store_true",
                    help="required (with MEXC_LIVE_TRADING=true) to send real orders")

    db = sub.add_parser("dashboard", help="interactive signals dashboard in your browser (signals only)")
    db.add_argument("--port", type=int, default=8765)
    db.add_argument("--no-browser", action="store_true")
    sub.add_parser("signals-report", help="walk-forward check of the dashboard signals after costs")

    rh = sub.add_parser("reset-halt", help="clear the drawdown circuit breaker (paper and live state)")

    for sp in (b, p, lv, rh):
        sp.add_argument("--strategy", choices=["baseline", "advanced", "highwin"], default="highwin",
                        help="highwin = 4h high-win-rate variant (default); advanced = regime/ML layer")
        sp.add_argument("--advanced", dest="strategy", action="store_const", const="advanced",
                        help="shortcut for --strategy advanced")
        sp.add_argument("--equity", type=float, default=None, help="starting equity (backtest/paper)")

    args = ap.parse_args(argv)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s",
                        handlers=[logging.StreamHandler(), logging.FileHandler(STATE_DIR / "bot.log")])
    settings = Settings()
    if getattr(args, "equity", None):
        settings.initial_equity = args.equity

    if args.cmd == "dashboard":
        from .dashboard.server import serve
        serve(args.port, open_browser=not args.no_browser)
        return
    if args.cmd == "signals-report":
        from .dashboard.server import coins
        from .signals_report import build
        print(build(coins()))
        return

    if args.cmd == "reset-halt":
        from .runner import reset_halt
        print(reset_halt(args.strategy))
        return

    if args.cmd == "download":
        from .data import download
        download(settings.symbols, args.since)
        return

    from .data import load_bars, load_funding
    if args.cmd in ("backtest", "report", "train"):
        bars = {s: load_bars(s) for s in settings.symbols}
        funding = {s: load_funding(s) for s in settings.symbols}

    if args.cmd == "backtest":
        from .backtest import run_portfolio
        from .metrics import summarize
        from .strategy import baseline_frames, highwin_frames, prepare, walk_forward
        if args.strategy == "advanced":
            frames, start, _, _ = walk_forward(bars, funding, settings)
            res = run_portfolio(frames, settings, start=start)
        elif args.strategy == "highwin":
            res = run_portfolio(highwin_frames(prepare(bars, funding, settings), bars, settings), settings)
        else:
            res = run_portfolio(baseline_frames(prepare(bars, funding, settings)), settings)
        for k, v in summarize(res.trades, res.equity, settings.initial_equity).items():
            print(f"{k:>18}: {v:.4f}" if isinstance(v, float) else f"{k:>18}: {v}")
    elif args.cmd == "report":
        from .report import build_report
        print(build_report(bars, funding, settings))
    elif args.cmd == "train":
        from .strategy import train_final_model
        b = train_final_model(bars, funding, settings)
        print(f"trained on {b['n_train']} candidates up to {b['trained_until']}")
    elif args.cmd == "paper":
        from .runner import run_paper
        run_paper(settings, args.strategy, once=args.once)
    elif args.cmd == "live":
        from .runner import run_live
        run_live(settings, args.strategy, confirm=args.confirm, once=args.once)


if __name__ == "__main__":
    main()

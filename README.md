# Solana Hourly Trend-Tilt Bot

[![make.fun](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Nghyuu/solana-hourly2-entry-1/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Nghyuu/solana-hourly2-entry-1/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b)

A deterministic bars-replay trading bot for the make.fun Solana hourly
sprint: seven symbols, hourly bars, 72-hour scored window, 10,000 USDC.

Strategy: cross-sectional risk-adjusted momentum (8/16/32h horizons, plus a
short-horizon dip term) tilts an equal-weight base portfolio, while market
breadth sets total exposure — near-full in a rising tape, mostly cash in a
falling one. Volatility-aware sizing, a 24.5% single-name cap, trend-break
and trailing-drawdown exits, and a portfolio drawdown brake keep risk well
inside the guardrails (at least 8 trades, max drawdown at most 25%).

Run: `node main.ts` speaking the agent-fun/bars-replay/v1 line protocol on
stdin/stdout via the vendored SDK shim in `vendor/makefun-bars.ts`.

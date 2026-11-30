[![make.fun · btc-race-4h-20261129-1500](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/xxstealz/btc-race-4h-20261129-1500/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/xxstealz/btc-race-4h-20261129-1500/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261129-1500)

# DualGrid — BTC scalp race bot

A dual-spacing mean-reversion grid bot for the make.fun competition
`btc-race-4h-20261129-1500`: trade Coinbase Wrapped BTC (cbBTC) on 1-minute
bars, $1,000 paper, long only, every order fills at the next bar's open.

## Strategy

Two grids share one anchor (the first tradable close) and one 10-lot cap
($100 lots = 100% of equity):

- **Fast grid** — 5 bps spacing, sells 5 bps above its buy level, max 3 lots.
  Harvests the small 1-minute oscillations and keeps the trade count up
  toward the race guardrail (20 trades in 240 bars).
- **Slow grid** — 15 bps spacing, sells 15 bps above its buy level, up to the
  10-lot total cap. Harvests the larger swings.

A lot is bought when the close crosses down through its grid level and sold
when the close reaches its level + spacing. No stop-loss, no trend filter, no
time exit — backtests on the frozen dev window showed every one of those
costs more than it saves (stops sell the bottom of dips that recover; the
grid's edge is the oscillation itself).

All decisions are integer arithmetic on bar closes (BigInt, price scale 5);
no randomness, no wall clock, no network — two runs on the same data produce
the same orders.

## Files

- `main.ts` — the bot (Node 22, stdlib only, erasable TypeScript).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay/v1
  SDK shim (excluded from authorship counts as a kit shim).

## Verification (frozen dev window, 2026-11-28T15:00Z–2026-11-29T15:00Z)

Own simulator with the exact fee/slippage/impact model (4 bps fee, 2 bps
slippage, constant-product impact on the bar's open depth, fills aggregated
per open):

- Net PnL **+$5.90** after all fees (dev gate: > $0 — passes).
- **108 trades**, max drawdown **1.57%** (race guardrail: ≤ 25%).
- Rolling 240-bar windows: trade count ≥ 20 in 14 of 21 windows.

Official check: `node cli/makefun.mjs grade-local --kit <kit> --bot <dir>
--driver process` (see the competition kit). The race window is one unseen
4-hour window; no win is claimed.

## License

MIT — see `LICENSE`.

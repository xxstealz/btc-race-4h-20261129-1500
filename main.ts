// DualGrid — a dual-spacing mean-reversion grid for cbBTC 1-minute bars.
//
// Strategy (written fresh for btc-race-4h-20261129-1500, $100 top 50, 4h race):
//   Long only, $1,000 paper, one asset (CBBTC/USDC), every order fills at the
//   NEXT bar's open, so the bot can only react to closes it has already seen.
//   Two grids share one anchor (the first tradable close) and one 10-lot cap:
//     - FAST grid: 5 bps spacing, sells 5 bps above its buy level, max 3 lots.
//       It harvests the small 1-minute oscillations and keeps the trade count
//       up toward the race guardrail (20 trades in 240 bars).
//     - SLOW grid: 15 bps spacing, sells 15 bps above its buy level, up to the
//       10-lot total cap. It harvests the larger swings; on the frozen dev
//       window a 15 bps grid alone nets about +$9.5 after all fees.
//   A lot is bought when the close crosses DOWN through its grid level and
//   sold when the close is at or above its level + spacing. No stop-loss, no
//   trend filter, no time exit: backtests on the dev window showed every one
//   of those costs more than it saves (stops sell the bottom of dips that
//   recover; the grid's edge IS the oscillation). No randomness, no wall
//   clock, no network: every decision is integer arithmetic on bar closes,
//   so two runs on the same data produce the same orders.
//
// Backtest (own simulator, exact fee/slippage/impact model, aggregated fills
// per open, on the frozen dev window 2026-11-28T15:00Z-2026-11-29T15:00Z):
//   dev net PnL +$5.90 after all fees, 108 trades, max drawdown 1.57%.
//   Rolling 240-bar windows: trade count >= 20 in 14 of 21 windows.
//   The race window is one unseen 4h window; no win is claimed.
//
//   Bot folder: ~/workspace/makefun/btc-race-4h-20261129-1500-bot/
//   (built by a subagent; the parent handles push/bundle/check/submit.)

import { runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One lot: $100 = 100,000,000 quote units (the minimum buy notional). */
const LOT_QUOTE_UNITS = 100_000_000n;
/** At most 10 lots = 100% of the $1,000 equity, in $100 lots. */
const MAX_LOTS = 10;
/** The fast grid holds at most 3 lots at once (limits its waterfall loss). */
const FAST_CAP = 3;
/** Fast grid spacing, basis points. */
const FAST_BPS = 5n;
/** Slow grid spacing, basis points. */
const SLOW_BPS = 15n;
/** Max slippage from the latest close, bps (1%): fills normally land within
 *  ~10-20 bps, so this only refuses a buy/sell into a violent 1-minute gap. */
const MAX_SLIPPAGE_BPS = 100;
const BPS_DEN = 10_000n;

/** Floor division for bigint (b > 0); BigInt / truncates toward zero. */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b === 0n || a >= 0n ? q : q - 1n;
}

/** Ceiling division for bigint (b > 0). */
function ceilDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b === 0n || a <= 0n ? q : q + 1n;
}

/** Grid level for index k: anchor * (10000 + k*G) / 10000, in price units. */
function levelAt(anchor: bigint, k: bigint, g: bigint): bigint {
  return floorDiv(anchor * (BPS_DEN + k * g), BPS_DEN);
}

interface Lot {
  grid: 'f' | 's';
  /** Level index k (not the price): the lot's identity in its grid. */
  k: bigint;
  level: bigint;
  sellLevel: bigint;
  qty: bigint;
}

interface PendingBuy {
  grid: 'f' | 's';
  k: bigint;
  level: bigint;
  sellLevel: bigint;
}

type LotKey = string;
function lotKey(grid: 'f' | 's', k: bigint): LotKey {
  return `${grid}:${k.toString()}`;
}

// ---------------------------------------------------------------- state
let anchor: bigint | null = null;
let prevClose: bigint | null = null;
/** Held lots, by grid + level index. */
const lots = new Map<LotKey, Lot>();
/** Buys sent, awaiting their fill, by client id. */
const pendingBuys = new Map<string, PendingBuy>();
/** Sells sent, awaiting their fill, by client id -> lot key. */
const pendingSells = new Map<string, LotKey>();
/** Monotonic order counter: every client id is unique across the run. */
let nextOrder = 1;

/** Fold this batch's fills into our lot book. */
function applyFills(batch: { fills: Array<{ client_id: string; side: string; status: string; qty: string }> }): void {
  for (const fill of batch.fills) {
    if (fill.side === 'buy') {
      const p = pendingBuys.get(fill.client_id);
      if (p === undefined) continue;
      pendingBuys.delete(fill.client_id);
      if (fill.status === 'filled') {
        lots.set(lotKey(p.grid, p.k), { grid: p.grid, k: p.k, level: p.level, sellLevel: p.sellLevel, qty: BigInt(fill.qty) });
      }
      // A rejected buy simply never becomes a lot; the level stays open.
    } else if (fill.side === 'sell') {
      const key = pendingSells.get(fill.client_id);
      if (key === undefined) continue;
      pendingSells.delete(fill.client_id);
      if (fill.status === 'filled') lots.delete(key);
      // A rejected sell leaves the lot held; the level-based rule retries it.
    }
  }
}

/** How many lots (held + pending buys) one grid currently accounts for. */
function gridCount(grid: 'f' | 's'): number {
  let n = 0;
  for (const lot of lots.values()) if (lot.grid === grid) n++;
  for (const p of pendingBuys.values()) if (p.grid === grid) n++;
  return n;
}

/** Decide this batch's orders. Sells first (they never fund this reply's
 *  buys), then buys, capped at the harness's 16 orders per reply. */
function decide(state: BarsState, close: bigint, prev: bigint): Array<BuyInput | SellInput> {
  const orders: Array<BuyInput | SellInput> = [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  // --- sells: any lot whose close is at or above its sell level.
  for (const [key, lot] of lots) {
    if (close < lot.sellLevel) continue;
    // A sell must be worth the minimum notional unless it empties the whole
    // position; a lot is ~$100 at its sell level, so this almost never binds.
    if (state.value(SYMBOL, lot.qty) < minNotional && lots.size > 1) continue;
    const id = `s${nextOrder++}`;
    pendingSells.set(id, key);
    orders.push({ side: 'sell', symbol: SYMBOL, qty: lot.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
  }

  // --- buys: one grid at a time, levels crossed down through this bar.
  let cashLeft = state.cash;
  const totalHeld = (): number => lots.size + pendingBuys.size;
  for (const [grid, g, cap] of [['f', FAST_BPS, FAST_CAP], ['s', SLOW_BPS, MAX_LOTS]] as const) {
    if (gridCount(grid) >= cap) continue;
    // k range crossed down: prev above the level, close at or below it.
    const denom = anchor! * g;
    const kHi = floorDiv((prev - anchor!) * BPS_DEN, denom);
    const kLo = ceilDiv((close - anchor!) * BPS_DEN, denom);
    for (let k = kHi; k >= kLo; k--) {
      if (totalHeld() >= MAX_LOTS) break;
      if (gridCount(grid) >= cap) break;
      if (cashLeft < LOT_QUOTE_UNITS) break;
      if (state.weightRoom(SYMBOL) < LOT_QUOTE_UNITS) break;
      const key = lotKey(grid, k);
      if (lots.has(key)) continue;
      if ([...pendingBuys.values()].some((p) => p.grid === grid && p.k === k)) continue;
      const level = levelAt(anchor!, k, g);
      const sellLevel = level + floorDiv(level * g, BPS_DEN);
      const id = `b${nextOrder++}`;
      pendingBuys.set(id, { grid, k, level, sellLevel });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LOT_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cashLeft -= LOT_QUOTE_UNITS;
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    applyFills(batch);
    const bar: Bar | undefined = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    if (state.warmingUp) return [];
    const close = BigInt(bar.c);
    if (anchor === null) {
      anchor = close;
      prevClose = close;
      return [];
    }
    const prev = prevClose!;
    prevClose = close;
    return decide(state, close, prev);
  },
});

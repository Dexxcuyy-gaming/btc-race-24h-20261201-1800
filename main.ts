// BTC 24h scalp bot for cbBTC vs USDC on 1-minute bars (btc-race-24h-20261201-1800).
// Long only, trend rider, full cash on entry: fast EMA(30) above slow EMA(120) plus a
// 60-bar momentum confirmation enters; a +5% take-profit or a 1.5% trailing stop exits,
// then a 30-bar re-entry cooldown. Speaks agent-fun/bars-replay/v1 through the kit
// SDK shim in vendor/. Deterministic: float64 EMAs on the closes alone, no clock,
// no environment, no randomness.
//
// Rules (per bar, on its close; a fill lands at the next bar's open):
//   - Fast EMA(30) and slow EMA(120), each seeded as the mean of its first span of closes.
//   - Entry, when flat: fast EMA above slow EMA AND the close at least 0.5% above the
//     close 60 bars ago. Buys the whole cash (one full-size order).
//   - Exit, when holding: the close reaches 5% above the entry close (take-profit),
//     or falls 1.5% under the highest close since entry (trailing stop). Sells the
//     whole position. A sell starts a 30-bar cooldown before the next entry.
//   - max_slippage_bps 200 (2%) on every order: wide enough that a normal 1-minute
//     move never rejects the fill, tight enough to refuse a fill into a gap.
//   - Warm-up bars seed history only (no orders while warming up). A bar missing
//     for the symbol (a gap minute) leaves history untouched.
//   - All price comparisons use integer basis-point arithmetic on the raw close
//     values, so the same closes always decide the same way.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_SPAN = 30;
const SLOW_SPAN = 120;
const MOMENTUM_BARS = 60;
const MOMENTUM_BPS = 50; // entry needs the close 0.5% above the close 60 bars ago
const TAKE_PROFIT_BPS = 500; // exit at +5% over the entry close
const TRAILING_BPS = 150; // exit at 1.5% under the highest close since entry
const COOLDOWN_BARS = 30; // bars to wait after a sell before the next entry
const MAX_SLIPPAGE_BPS = 200;
const BPS = 10_000;

// Closes of the symbol, in raw price units, oldest first. A gap minute adds nothing.
const closes: number[] = [];
let fastEma: number | null = null;
let slowEma: number | null = null;
// The close of the bar that decided the current entry, and the highest close
// since then. Null while flat.
let entryClose: number | null = null;
let highestClose: number | null = null;
// Entry is allowed again once this many closes have been seen.
let cooldownUntil = 0;

function mean(values: number[]): number {
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function seedEmas(): void {
  if (fastEma === null && closes.length >= FAST_SPAN) {
    fastEma = mean(closes.slice(0, FAST_SPAN));
  }
  if (slowEma === null && closes.length >= SLOW_SPAN) {
    slowEma = mean(closes.slice(0, SLOW_SPAN));
  }
}

function updateEmas(close: number): void {
  if (fastEma !== null && closes.length > FAST_SPAN) {
    const alpha = 2 / (FAST_SPAN + 1);
    fastEma = alpha * close + (1 - alpha) * fastEma;
  }
  if (slowEma !== null && closes.length > SLOW_SPAN) {
    const alpha = 2 / (SLOW_SPAN + 1);
    slowEma = alpha * close + (1 - alpha) * slowEma;
  }
}

// True when the current close hits either exit: 5% above the entry close
// (take-profit) or 1.5% under the highest close since entry (trailing stop).
function exitReached(close: number): boolean {
  if (entryClose === null || highestClose === null) return false;
  const takeProfit = close * BPS >= entryClose * (BPS + TAKE_PROFIT_BPS);
  const trailing = close * BPS <= highestClose * (BPS - TRAILING_BPS);
  return takeProfit || trailing;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch) {
    const bar = state.latest.get(SYMBOL);
    // No bar for the symbol this minute: history untouched, no decision.
    if (bar === undefined) return [];
    const close = Number(bar.c);
    closes.push(close);
    seedEmas();
    updateEmas(close);

    // Warm-up bars seed history only; orders decided on one are rejected.
    if (state.warmingUp) return [];

    const position = state.positions.get(SYMBOL);
    const holding = position !== undefined && position.qty > 0n;

    if (holding) {
      if (entryClose === null || highestClose === null) {
        // Defensive: a position with no entry record (should not happen) is
        // treated as entered at this close so the exits still work.
        entryClose = close;
        highestClose = close;
      }
      if (close > highestClose) highestClose = close;
      if (exitReached(close)) {
        cooldownUntil = closes.length + COOLDOWN_BARS;
        entryClose = null;
        highestClose = null;
        return [{ side: 'sell', symbol: SYMBOL, qty: position.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Flat: enter only once both EMAs are seeded, the cooldown has passed,
    // the fast EMA is above the slow one, and the close is at least 0.5%
    // above the close 60 bars ago.
    if (fastEma === null || slowEma === null) return [];
    if (closes.length < cooldownUntil) return [];
    if (closes.length <= MOMENTUM_BARS) return [];
    if (fastEma <= slowEma) return [];
    const close60Ago = closes[closes.length - 1 - MOMENTUM_BARS];
    if (close * BPS < close60Ago * (BPS + MOMENTUM_BPS)) return [];
    if (state.cash <= 0n) return [];
    entryClose = close;
    highestClose = close;
    return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  },
});

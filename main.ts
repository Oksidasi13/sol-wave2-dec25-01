// SPDX-License-Identifier: MIT
// Trend basket whose total exposure scales with market breadth, built for
// the solana-bars-1h paper template.
//
// The graded window runs just 72 hourly bars and ships no warm-up, while
// the house buy-and-hold baseline sits fully invested from bar one. Sitting
// in cash until a slow indicator "confirms" would hand a rally to that
// baseline, so the bot opens with a diversified starter basket (9% of
// equity in each priced symbol) and afterwards lets breadth decide how
// much risk to carry:
//
//   - Every 12 bars it counts how many symbols close above their 24-bar EMA.
//     Breadth maps to a total exposure target: 90% when nearly everything is
//     trending up, stepping down to a 9% scout basket when nothing is.
//   - Inside the basket, weight goes to symbols that are above their EMA or
//     have positive 12-bar momentum, sized inversely to their 24-bar hourly
//     volatility (capped at 24% each, under the 25% house weight cap), so a
//     calm JITOSOL/SOL leg carries more than a wild meme leg.
//   - Hysteresis against whipsaw: targets only change on the 12-bar
//     rebalance (plus an 8% trailing stop per symbol), and resizing an
//     existing position needs a gap of at least 4% of equity before an
//     order is sent, so hourly noise does not churn fees.
//   - Drawdown brake: if equity is 4.5% under its peak the next rebalance
//     carries 60% of the breadth exposure, and 35% beyond a 7% drawdown.
//
// Everything is a pure function of the bars received: no clock, no random,
// no environment. Orders fill at the next bar's open under the house model
// (10 bps fee, 5 bps slippage, pool impact); max_slippage_bps is set wide
// enough that ordinary hourly gaps still fill.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const STARTER_WEIGHT = 0.09; // per symbol on the first tradable batch
const MAX_SYMBOL_WEIGHT = 0.24;
const REBALANCE_EVERY = 12;
const FIRST_REBALANCE = 12;
const TRAILING_STOP = 0.08;
const RESIZE_DEADBAND = 0.04; // fraction of equity
const MAX_SLIPPAGE_BPS = 800;

// Total exposure by breadth (symbols above their 24-bar EMA, out of 7;
// scaled proportionally if the universe size ever differs).
const EXPOSURE_BY_BREADTH = [0.09, 0.16, 0.35, 0.55, 0.72, 0.85, 0.9, 0.9];

interface SymbolState {
  closes: number[];
  ema24: number;
  peakSinceHeld: number;
}

const symbols = new Map<string, SymbolState>();
const targets = new Map<string, number>(); // symbol -> target weight of equity
let started = false;
let peakEquity = 0;

function emaStep(previous: number, value: number, period: number): number {
  const k = 2 / (period + 1);
  return previous + k * (value - previous);
}

function momentum(closes: number[], bars: number): number {
  if (closes.length < 2) return 0;
  const back = closes[Math.max(0, closes.length - 1 - bars)]!;
  return back > 0 ? closes[closes.length - 1]! / back - 1 : 0;
}

function hourlyVolatility(closes: number[], bars: number): number {
  const from = Math.max(1, closes.length - bars);
  const returns: number[] = [];
  for (let i = from; i < closes.length; i++) {
    if (closes[i - 1]! > 0 && closes[i]! > 0) returns.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (returns.length < 3) return 0.01;
  const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
  const variance = returns.reduce((a, r) => a + (r - mean) ** 2, 0) / returns.length;
  return Math.sqrt(variance);
}

await runBars({
  onBatch(state, batch) {
    // Record every bar, warm-up included, so indicators are warm if the
    // window ever ships with a warm-up phase.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      if (!(close > 0)) continue;
      let s = symbols.get(bar.symbol);
      if (!s) {
        s = { closes: [], ema24: close, peakSinceHeld: close };
        symbols.set(bar.symbol, s);
      }
      s.closes.push(close);
      s.ema24 = emaStep(s.ema24, close, 24);
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const priced = state.hello.symbols.map((s) => s.symbol).filter((sym) => symbols.has(sym));

    if (!started) {
      if (priced.length === 0) return [];
      started = true;
      for (const sym of priced) targets.set(sym, STARTER_WEIGHT);
    } else {
      // Trailing stop, checked every bar: a held symbol that falls 8% from
      // its best close since entry is cut to zero until the next rebalance
      // decides whether the trend has actually repaired.
      for (const sym of priced) {
        const s = symbols.get(sym)!;
        const held = state.positions.get(sym);
        const close = s.closes[s.closes.length - 1]!;
        if (held && held.qty > 0n && (targets.get(sym) ?? 0) > 0.03) {
          if (close > s.peakSinceHeld) s.peakSinceHeld = close;
          if (close < s.peakSinceHeld * (1 - TRAILING_STOP)) targets.set(sym, 0);
        } else if (!held || held.qty === 0n) {
          s.peakSinceHeld = close;
        }
      }

      if (rel >= FIRST_REBALANCE && rel % REBALANCE_EVERY === 0 && priced.length > 0) {
        const above = priced.filter((sym) => {
          const s = symbols.get(sym)!;
          return s.closes[s.closes.length - 1]! > s.ema24;
        });
        const breadthShare = above.length / priced.length;
        const breadthIndex = Math.min(7, Math.round(breadthShare * 7));
        let total = EXPOSURE_BY_BREADTH[breadthIndex]!;
        if (drawdown > 0.07) total *= 0.35;
        else if (drawdown > 0.045) total *= 0.6;

        let eligible = priced.filter((sym) => {
          const s = symbols.get(sym)!;
          return s.closes[s.closes.length - 1]! > s.ema24 || momentum(s.closes, 12) > 0;
        });
        if (eligible.length === 0) {
          eligible = [...priced]
            .sort((a, b) => momentum(symbols.get(b)!.closes, 12) - momentum(symbols.get(a)!.closes, 12))
            .slice(0, 3);
        }
        const inverseVol = new Map(
          eligible.map((sym) => [sym, 1 / Math.max(hourlyVolatility(symbols.get(sym)!.closes, 24), 0.003)]),
        );
        const inverseSum = [...inverseVol.values()].reduce((a, b) => a + b, 0);
        for (const sym of priced) targets.set(sym, 0);
        for (const sym of eligible) {
          targets.set(sym, Math.min(MAX_SYMBOL_WEIGHT, (total * inverseVol.get(sym)!) / inverseSum));
          symbols.get(sym)!.peakSinceHeld = symbols.get(sym)!.closes[symbols.get(sym)!.closes.length - 1]!;
        }
      }
    }

    // Turn target weights into orders. Sells go first in the list, but the
    // house model does not let a sell fund a same-bar buy, so buys are
    // additionally capped by the cash actually on hand.
    const orders: OrderInput[] = [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const deadband = BigInt(Math.floor(equity * RESIZE_DEADBAND));
    let cashLeft = state.cash;

    for (const sym of priced) {
      const targetValue = BigInt(Math.floor(equity * (targets.get(sym) ?? 0)));
      const held = state.positions.get(sym);
      const currentValue = held ? state.value(sym, held.qty) : 0n;
      if (held && held.qty > 0n && currentValue > targetValue) {
        const excess = currentValue - targetValue;
        const isExit = targetValue === 0n;
        if (excess > deadband || isExit || excess * 2n > currentValue) {
          const qty = isExit ? held.qty : (held.qty * excess) / currentValue;
          if (qty > 0n) orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }
    for (const sym of priced) {
      const targetValue = BigInt(Math.floor(equity * (targets.get(sym) ?? 0)));
      const held = state.positions.get(sym);
      const currentValue = held ? state.value(sym, held.qty) : 0n;
      if (targetValue > currentValue) {
        const gap = targetValue - currentValue;
        const isNew = currentValue === 0n;
        if ((gap > deadband || isNew) && gap >= minNotional) {
          let spend = gap;
          const room = state.weightRoom(sym);
          if (spend > room) spend = room;
          if (spend > cashLeft) spend = cashLeft;
          if (spend >= minNotional) {
            orders.push({ side: 'buy', symbol: sym, notional_quote_units: spend, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= spend;
          }
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

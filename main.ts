// Solana hourly bars bot: cross-sectional, risk-adjusted trend following.
//
// Idea in one paragraph: over a 72-hour scored window the biggest lever is
// exposure control, not prediction. When most of the seven symbols trend up
// together, this bot is almost fully invested with weights tilted toward the names
// whose multi-horizon momentum is strongest per unit of realised
// volatility. When breadth collapses it steps aside into cash, which is how
// it can finish ahead of an always-invested equal-weight basket in a falling
// tape, while still participating in a rising one. Positions are sized down
// for volatile symbols, trimmed on trend breaks and trailing drawdowns, and
// a portfolio-level drawdown brake halves then removes exposure. Everything
// is a pure function of the bars received: no clock, no randomness, no
// environment reads, so two runs produce byte-identical order logs.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const MAX_SLIPPAGE_BPS = 250; // generous vs 5bps model slippage; impact is tiny at our size
const MIN_TRADE_FRAC = 0.03; // ignore rebalances smaller than 1.2% of equity (fee churn)
const REBALANCE_EVERY = 6; // bars between scheduled rebalances
const SINGLE_CAP = 0.245; // stay under the 25% per-symbol weight cap

interface Series {
  closes: number[]; // normalised close prices, oldest first
  peakSinceEntry: number; // highest close seen while holding (0 when flat)
  entryBar: number; // tradable-bar index of the last buy, -1 when flat
}

const book = new Map<string, Series>();
let peakEquity = 0;
let filledTrades = 0;
let cooldownUntil = -1; // tradable-bar index until which new buys are paused
let pendingBuys = false; // sells went out last bar; buys wait for their proceeds

function series(symbol: string): Series {
  let s = book.get(symbol);
  if (!s) {
    s = { closes: [], peakSinceEntry: 0, entryBar: -1 };
    book.set(symbol, s);
  }
  return s;
}

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0]!;
  for (let i = 1; i < values.length; i++) e += k * (values[i]! - e);
  return e;
}

function logReturn(closes: number[], horizon: number): number | null {
  if (closes.length <= horizon) return null;
  return Math.log(closes[closes.length - 1]! / closes[closes.length - 1 - horizon]!);
}

function realisedVol(closes: number[], lookback: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - lookback); i < closes.length; i++) {
    rets.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015); // floor avoids div-by-tiny blowups
}

interface Signal {
  symbol: string;
  score: number; // risk-adjusted momentum composite
  vol: number; // hourly realised volatility
  trendUp: boolean;
  overextended: boolean;
  drawdownFromHigh: number; // fraction below the recent high
}

function signalFor(symbol: string, s: Series): Signal | null {
  const closes = s.closes;
  if (closes.length < 8) return null;
  const vol = realisedVol(closes, 24);
  // Risk-adjusted momentum at three horizons; missing horizons (short
  // history, no warm-up) simply drop out and the weights renormalise.
  const parts: Array<[number, number]> = [];
  const horizons: Array<[number, number]> = [
    [8, 0.3],
    [16, 0.35],
    [32, 0.35],
  ];
  for (const [h, w] of horizons) {
    const r = logReturn(closes, h);
    if (r !== null) parts.push([r / (vol * Math.sqrt(h)), w]);
  }
  if (parts.length === 0) return null;
  const wSum = parts.reduce((a, [, w]) => a + w, 0);
  let score = parts.reduce((a, [v, w]) => a + v * w, 0) / wSum;
  // Short-horizon dip term: hourly crypto moves partly reverse, so a name
  // that just dropped hard gets a modest boost (and a vertical spike a
  // modest penalty) on top of its multi-horizon trend score. This speeds
  // re-entry after V-shaped bottoms that pure momentum would chase late.
  const r4 = logReturn(closes, 4);
  if (r4 !== null) score -= 0.3 * Math.max(-2, Math.min(2, r4 / (vol * 2)));
  score = Math.max(-3, Math.min(3, score));

  const fast = ema(closes.slice(-36), 8);
  const slow = ema(closes.slice(-36), Math.min(24, closes.length));
  const last = closes[closes.length - 1]!;
  const trendUp = fast > slow && last > slow;

  const recent = closes.slice(-24);
  const high = Math.max(...recent);
  const drawdownFromHigh = high > 0 ? 1 - last / high : 0;
  // A vertical 6h move far beyond what volatility justifies is usually
  // exhausted; don't chase it, wait for the next rebalance.
  const r6 = logReturn(closes, 6) ?? 0;
  const overextended = r6 > 4.5 * vol * Math.sqrt(6) && r6 > 0.07;

  return { symbol, score, vol, trendUp, overextended, drawdownFromHigh };
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record history first, warm-up bars included.
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const price = Number(bar.c) / 10 ** meta.price_scale;
      if (price > 0) series(bar.symbol).closes.push(price);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];
    const barIndex = state.seq - state.warmupBars; // 0-based scored bar
    const equity = Number(state.equity) / 1e6;
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const portfolioDrawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const signals = new Map<string, Signal>();
    for (const meta of state.hello.symbols) {
      const sig = signalFor(meta.symbol, series(meta.symbol));
      if (sig) signals.set(meta.symbol, sig);
    }
    if (signals.size === 0) return [];

    // Current weights and trailing-peak bookkeeping.
    const weights = new Map<string, number>();
    for (const meta of state.hello.symbols) {
      const pos = state.positions.get(meta.symbol);
      const value = pos ? Number(state.value(meta.symbol, pos.qty)) / 1e6 : 0;
      weights.set(meta.symbol, value / equity);
      const s = series(meta.symbol);
      const last = s.closes[s.closes.length - 1] ?? 0;
      if (pos && pos.qty > 0n) s.peakSinceEntry = Math.max(s.peakSinceEntry, last);
      else {
        s.peakSinceEntry = 0;
        s.entryBar = -1;
      }
    }

    // ---- regime: breadth + median trend decide total exposure ----
    const all = [...signals.values()];
    const breadth = all.filter((s) => s.trendUp).length / all.length;
    const sortedScores = all.map((s) => s.score).sort((a, b) => a - b);
    const medianScore = sortedScores[Math.floor(sortedScores.length / 2)]!;
    let exposure: number;
    if (breadth >= 0.7 && medianScore > 0.1) exposure = 0.97;
    else if (breadth >= 0.5 && medianScore > -0.1) exposure = 0.93;
    else if (breadth >= 0.35) exposure = 0.72;
    else if (medianScore > -0.5) exposure = 0.48;
    else exposure = 0.22;

    // Portfolio drawdown brake: protect the guardrail (25% max DD) with
    // plenty of margin, and pause re-entry briefly after a hard cut.
    if (portfolioDrawdown > 0.12) {
      exposure = 0;
      cooldownUntil = Math.max(cooldownUntil, barIndex + 12);
    } else if (portfolioDrawdown > 0.07) {
      exposure = Math.min(exposure, 0.35);
    }
    if (barIndex < cooldownUntil) exposure = Math.min(exposure, 0.15);

    // ---- target weights: top names by score, vol-scaled ----
    // Targets start from an equal-weight base (the buy-and-hold shape) and
    // tilt by momentum: weight grows exponentially with the risk-adjusted
    // score, shrinks for volatile names, and drops to zero only for names
    // in a clear downtrend. Incumbents get a small tilt bonus (hysteresis)
    // so holdings are not rotated out on noise. This keeps participation
    // high in a rising tape while the regime exposure above does the
    // defensive work in a falling one.
    const eligible = all.filter(
      (s) => !(s.score < -1.0 || (s.score < -0.6 && !s.trendUp)) && !s.overextended,
    );
    const targets = new Map<string, number>();
    if (eligible.length > 0 && exposure > 0) {
      const raw = eligible.map((s) => {
        const tilt = Math.exp(0.7 * Math.max(-1.5, Math.min(1.5, s.score)));
        const volAdj = Math.pow(Math.max(s.vol, 0.003) / 0.01, -0.25);
        const incumbent = (weights.get(s.symbol) ?? 0) > 0.01 ? 1.25 : 1;
        return tilt * volAdj * incumbent;
      });
      const rawSum = raw.reduce((a, b) => a + b, 0);
      eligible.forEach((s, i) => {
        targets.set(s.symbol, Math.min(SINGLE_CAP, (exposure * raw[i]!) / rawSum));
      });
      // If caps clipped the total below the intended exposure, hand the
      // remainder to names still under the cap, strongest first.
      let assigned = [...targets.values()].reduce((a, b) => a + b, 0);
      const byScore = [...eligible].sort((a, b) => b.score - a.score);
      for (const s of byScore) {
        if (assigned >= exposure - 0.01) break;
        const room = SINGLE_CAP - (targets.get(s.symbol) ?? 0);
        const add = Math.min(room, exposure - assigned);
        if (add > 0) {
          targets.set(s.symbol, (targets.get(s.symbol) ?? 0) + add);
          assigned += add;
        }
      }
    }

    // ---- exits that should not wait for the rebalance clock ----
    const urgentSell = new Set<string>();
    for (const meta of state.hello.symbols) {
      const held = (weights.get(meta.symbol) ?? 0) > 0.005;
      if (!held) continue;
      const sig = signals.get(meta.symbol);
      const s = series(meta.symbol);
      const last = s.closes[s.closes.length - 1] ?? 0;
      const trailingDrop = s.peakSinceEntry > 0 ? 1 - last / s.peakSinceEntry : 0;
      if (exposure === 0) urgentSell.add(meta.symbol);
      else if (sig && sig.score < -0.9) urgentSell.add(meta.symbol);
      else if (trailingDrop > Math.max(0.085, 6 * (sig?.vol ?? 0.01))) urgentSell.add(meta.symbol);
    }

    const scheduled = barIndex % REBALANCE_EVERY === 0 || pendingBuys;
    if (!scheduled && urgentSell.size === 0) return [];

    const orders: OrderInput[] = [];
    let cashLeft = Number(state.cash) / 1e6;

    // Sells first; their proceeds only fund buys from the next bar, so when
    // any material sell goes out, buys are deferred one bar (pendingBuys).
    let soldMaterially = false;
    for (const meta of state.hello.symbols) {
      const pos = state.positions.get(meta.symbol);
      if (!pos || pos.qty === 0n) continue;
      const current = weights.get(meta.symbol) ?? 0;
      const target = urgentSell.has(meta.symbol) ? 0 : (targets.get(meta.symbol) ?? 0);
      const excess = current - target;
      if (excess < MIN_TRADE_FRAC && !urgentSell.has(meta.symbol)) continue;
      if (excess <= 0) continue;
      const fraction = Math.min(1, excess / current);
      const qty = fraction >= 0.985 ? pos.qty : BigInt(Math.floor(Number(pos.qty) * fraction));
      if (qty <= 0n) continue;
      orders.push({ side: 'sell', symbol: meta.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      if (excess * equity > 40) soldMaterially = true;
    }
    if (soldMaterially && !pendingBuys) {
      pendingBuys = true;
      return orders;
    }
    pendingBuys = false;

    // Buys toward target, strongest signal first, respecting cash on hand
    // (sell proceeds from earlier bars are already in cash).
    const buyList = eligible
      .map((s) => ({ symbol: s.symbol, deficit: (targets.get(s.symbol) ?? 0) - (weights.get(s.symbol) ?? 0) }))
      .filter((b) => b.deficit >= MIN_TRADE_FRAC)
      .sort((a, b) => b.deficit - a.deficit || (a.symbol < b.symbol ? -1 : 1));
    for (const buy of buyList) {
      // Fresh entries go in at 85% of target, topped up at the next
      // rebalance if the signal still holds: a small confirmation step
      // that avoids committing fully to a one-bar signal.
      const isFresh = (weights.get(buy.symbol) ?? 0) < 0.005;
      const spend = Math.min(buy.deficit * equity * (isFresh ? 0.85 : 1), cashLeft * 0.995);
      if (spend < 25) continue; // well above the $1 minimum notional
      const notional = BigInt(Math.floor(spend * 1e6));
      orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
      const s = series(buy.symbol);
      if (s.entryBar < 0) s.entryBar = barIndex;
    }

    // Late-window guardrail insurance: if fills are somehow still scarce
    // deep into the window, take small diversified positions in the best
    // available names rather than risk the minimum-trades rule.
    if (barIndex >= 52 && filledTrades + orders.length < 10 && exposure > 0) {
      for (const sig of [...all].sort((a, b) => b.score - a.score)) {
        if (filledTrades + orders.length >= 12) break;
        if ((weights.get(sig.symbol) ?? 0) > 0.01 || cashLeft < 80) continue;
        const spend = Math.min(70, cashLeft * 0.5);
        orders.push({
          side: 'buy',
          symbol: sig.symbol,
          notional_quote_units: BigInt(Math.floor(spend * 1e6)),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        cashLeft -= spend;
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

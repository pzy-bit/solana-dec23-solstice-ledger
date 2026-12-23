// Solstice Ledger — a deterministic hourly-bar bot for the solana-bars-1h replay.
//
// Idea: in a 72-hour final window of mostly meme-asset hourly bars, the only
// durable edges are (1) not holding whatever is falling, and (2) letting a
// confirmed up-move run at a size the volatility can afford. So the bot keeps
// a small quality basket: every six bars it ranks all seven symbols by a
// blend of 12h and 36h momentum, discounted by realised volatility and gated
// by price sitting above its 24h EMA. It holds the best three that clear a
// positive bar, sized inversely to volatility under a hard gross cap, and it
// exits a position early on a volatility-scaled trailing stop or a trend
// break instead of waiting for the next rebalance. Cash is a position: when
// nothing clears the bar, the bot sits in cash, which is how it can finish
// ahead of buy-and-hold in a falling window while still participating in a
// rising one. Everything is a pure function of the bars seen so far, so two
// runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

interface Series {
  closes: number[];
  ema24: number;
  peakSinceEntry: number;
  entryBar: number;
}

const REBALANCE_EVERY = 6;
const MAX_HOLDINGS = 3;
const GROSS_CAP = 0.55; // at most 55% of equity invested at target
const PER_NAME_CAP = 0.28;
const MIN_TRADE_FRAC = 0.012; // ignore dust rebalances below 1.2% of equity
const SLIPPAGE_BPS = 300;

const book = new Map<string, Series>();
let barIndex = -1;

function seriesFor(symbol: string): Series {
  let s = book.get(symbol);
  if (!s) {
    s = { closes: [], ema24: 0, peakSinceEntry: 0, entryBar: -1 };
    book.set(symbol, s);
  }
  return s;
}

function priceOf(state: BarsState, symbol: string): number | null {
  const meta = state.symbols.get(symbol);
  const close = state.close(symbol);
  if (!meta || close === null) return null;
  return Number(close) / 10 ** meta.price_scale;
}

function momentum(closes: number[], lookback: number): number {
  if (closes.length <= lookback) return 0;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - lookback]!;
  return then > 0 ? now / then - 1 : 0;
}

function realisedVol(closes: number[], lookback: number): number {
  const n = Math.min(lookback, closes.length - 1);
  if (n < 4) return 0.02;
  let mean = 0;
  const rets: number[] = [];
  for (let i = closes.length - n; i < closes.length; i++) {
    const r = Math.log(closes[i]! / closes[i - 1]!);
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) ** 2;
  return Math.max(0.004, Math.sqrt(varSum / rets.length));
}

interface Signal {
  symbol: string;
  score: number;
  vol: number;
  price: number;
}

function rankSymbols(state: BarsState): Signal[] {
  const out: Signal[] = [];
  for (const symbol of state.symbols.keys()) {
    const s = seriesFor(symbol);
    const price = priceOf(state, symbol);
    if (price === null || s.closes.length < 40) continue;
    const fast = momentum(s.closes, 12);
    const slow = momentum(s.closes, 36);
    const vol = realisedVol(s.closes, 24);
    const trendGate = s.ema24 > 0 && price > s.ema24 ? 1 : 0.25;
    // Momentum per unit of hourly volatility, trend-gated. A name that rose
    // 6% calmly outranks one that rose 9% in a single violent hour.
    const score = ((0.6 * fast + 0.4 * slow) / (vol * 10)) * trendGate;
    out.push({ symbol, score, vol, price });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

function heldValue(state: BarsState, symbol: string): bigint {
  const pos = state.positions.get(symbol);
  return pos ? state.value(symbol, pos.qty) : 0n;
}

runBars({
  onBatch(state, batch) {
    barIndex += 1;
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const close = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const s = seriesFor(bar.symbol);
      s.closes.push(close);
      if (s.closes.length > 240) s.closes.shift();
      const k = 2 / (24 + 1);
      s.ema24 = s.ema24 === 0 ? close : close * k + s.ema24 * (1 - k);
      if (state.positions.has(bar.symbol) && close > s.peakSinceEntry) {
        s.peakSinceEntry = close;
      }
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    // --- exits first: trailing stop / trend break, checked every bar ---
    const exiting = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      const s = seriesFor(symbol);
      const price = priceOf(state, symbol);
      if (price === null) continue;
      const vol = realisedVol(s.closes, 24);
      const stopDistance = Math.min(0.16, Math.max(0.05, 3.2 * vol));
      const trailedOut = s.peakSinceEntry > 0 && price < s.peakSinceEntry * (1 - stopDistance);
      const trendBroken = s.ema24 > 0 && price < s.ema24 * 0.97 && momentum(s.closes, 12) < -0.02;
      const heldLongEnough = barIndex - s.entryBar >= 3;
      if (heldLongEnough && (trailedOut || trendBroken) && orders.length < maxOrders) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
        exiting.add(symbol);
        s.peakSinceEntry = 0;
        s.entryBar = -1;
      }
    }

    // --- rebalance into the quality basket every six bars ---
    const isRebalance = barIndex % REBALANCE_EVERY === 0;
    if (!isRebalance) return orders;

    const ranked = rankSymbols(state);
    const picks = ranked.filter((r) => r.score > 0.12).slice(0, MAX_HOLDINGS);
    const pickSet = new Set(picks.map((p) => p.symbol));

    // Sell holdings that fell out of the basket.
    for (const [symbol, pos] of state.positions) {
      if (exiting.has(symbol) || pickSet.has(symbol)) continue;
      if (orders.length >= maxOrders) break;
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      const s = seriesFor(symbol);
      s.peakSinceEntry = 0;
      s.entryBar = -1;
      exiting.add(symbol);
    }

    // Size picks inversely to volatility under the gross cap.
    const invVolSum = picks.reduce((acc, p) => acc + 1 / p.vol, 0);
    let cashLeft = Number(state.cash);
    for (const pick of picks) {
      if (orders.length >= maxOrders) break;
      const weight = Math.min(PER_NAME_CAP, (GROSS_CAP * (1 / pick.vol)) / Math.max(invVolSum, 1e-9));
      const target = equity * weight;
      const current = exiting.has(pick.symbol) ? 0 : Number(heldValue(state, pick.symbol));
      const delta = target - current;
      if (delta < equity * MIN_TRADE_FRAC) continue;
      const room = Number(state.weightRoom(pick.symbol));
      const spend = Math.floor(Math.min(delta, room, cashLeft * 0.98));
      const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
      if (spend < Math.max(minNotional, equity * MIN_TRADE_FRAC)) continue;
      orders.push({
        side: 'buy',
        symbol: pick.symbol,
        notional_quote_units: BigInt(spend),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cashLeft -= spend;
      const s = seriesFor(pick.symbol);
      if (s.entryBar < 0) {
        s.entryBar = barIndex;
        s.peakSinceEntry = pick.price;
      }
    }
    return orders;
  },
});

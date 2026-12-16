// main.ts: a long-only, momentum-ranked pullback bot for the agent-fun/bars-replay/v1 protocol.
//
//   node main.ts          (stdin: hello, then one batch per hourly bar; stdout: one reply per batch)
//
// The universe is 7 Solana assets quoted in USDC. Every decision is made on a bar's close and fills
// at the next bar's open (latency 1), so the bot only ever reads bars it was already sent.
//
// The shape of the strategy, learned on the kit's dev window (see README):
//   - Hourly returns reverse: after a sharp multi-bar drop the next several hours are, on average,
//     up, and after a sharp rally they are down. Long-only, the bot can only take the first side,
//     so it buys assets that are pulled back (close at or under their fast EMA) and sells into
//     strength.
//   - Among the assets that qualify it prefers the strongest 24h momentum, risk-adjusted by the
//     realized hourly volatility: the cross-section keeps trending over the following day.
//   - The market's own regime (an equal-weight index, fast EMA over slow EMA) scales the book: full
//     exposure while the market trends up, a fraction of it while it does not.
//   - Positions leave on a rank drop, a fast-EMA flip, a stop, a take-profit or a maximum hold, and
//     the drawdown guard halves exposure at 12% off the peak and goes to cash at 18% (the hard cap
//     is 25%).
//
// Sizing: notional = equity x clamp(target_vol / realized_vol, 0, max weight), scaled by the regime
// and the drawdown guard, capped by the weight room, the cash left and the pool impact budget
// (state.impactBps, which keeps an order under its max_slippage_bps).
//
// Determinism: no clock, no environment, no Math.random; fixed arrays and total-order sorts only, so
// the same bars give the same replies byte for byte.

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

/** Every tunable in one place (sweep.ts rewrites this block to tune it). */
const P = {
  emaFast: 8,
  emaSlow: 21,
  /** A pullback entry needs the close at most this far above the fast EMA (bps; 0 = at or below). */
  entryPullbackBps: -50,
  momentumBars: 24,
  volBars: 24,
  /** Bars a symbol must have seen before it can be bought. */
  minHistoryBars: 8,
  /** Hourly volatility a full-size position is scaled to (0.008 = 0.8%). */
  targetVol: 0.008,
  /** Cap on one position's weight, in bps of equity (the harness caps at 2500 too). */
  maxWeightBps: 2500,
  /** Most symbols held at once (the harness allows 10). */
  maxPositions: 4,
  /** A held symbol leaves once its rank falls past maxPositions + rankBuffer. */
  rankBuffer: 2,
  /** Minimum bars before a rank or flip exit may fire. */
  minHoldBars: 8,
  /** Maximum bars one position is held. */
  holdBars: 24,
  /** Sell once the unrealized profit reaches this (bps of cost). */
  takeProfitBps: 400,
  /** Hard stop under the position's cost, in bps. */
  stopBps: 600,
  /** 1: a per-symbol fast-EMA flip also exits, with the market regime on / off. */
  exitTrendOn: 1,
  exitTrendOff: 1,
  /** Regime lines on the equal-weight market index. */
  regimeFast: 8,
  regimeSlow: 24,
  /** Gross exposure (bps of the normal book) while the market regime is off. */
  regimeOffBps: 5000,
  /** 1: a risk-off regime sells the whole book. */
  regimeExit: 0,
  /** Drawdown (bps off the peak) where exposure is halved / goes to cash. */
  ddHalfBps: 1200,
  ddCashBps: 1800,
  /** Slippage caps: tight on entries, looser on exits so a stop is not stuck behind a gap. */
  maxSlippageEntryBps: 100,
  maxSlippageExitBps: 250,
  /** Price impact (bps) an order may add on top of the harness slippage. */
  impactCapBps: 40,
  /** Bars a symbol is skipped after an exit (whipsaw guard). */
  cooldownBars: 3,
};

interface Ema {
  span: number;
  value: number | null;
}

function makeEma(span: number): Ema {
  return { span, value: null };
}

/** One EMA step, seeded on its first input (so it is usable from the window's first bars). */
function emaStep(e: Ema, x: number): number {
  e.value = e.value === null ? x : e.value + (2 / (e.span + 1)) * (x - e.value);
  return e.value;
}

interface Series {
  fast: Ema;
  slow: Ema;
  /** Recent closes, newest last (momentum lookback). */
  closes: number[];
  /** Recent hourly returns, newest last (volatility). */
  rets: number[];
  prev: number | null;
  /** The bar's own return, null on the first bar. */
  ret: number | null;
  bars: number;
  /** Bars left of the post-exit cooldown. */
  cooldown: number;
}

const series = new Map<string, Series>();

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = { fast: makeEma(P.emaFast), slow: makeEma(P.emaSlow), closes: [], rets: [], prev: null, ret: null, bars: 0, cooldown: 0 };
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  s.ret = s.prev !== null && s.prev > 0 ? c / s.prev - 1 : null;
  emaStep(s.fast, c);
  emaStep(s.slow, c);
  if (s.ret !== null) {
    s.rets.push(s.ret);
    if (s.rets.length > P.volBars) s.rets.shift();
  }
  s.closes.push(c);
  const keep = P.momentumBars + 1;
  if (s.closes.length > keep) s.closes.shift();
  s.prev = c;
  s.bars++;
  return s;
}

/** Realized hourly volatility: the stdev of the recent returns, 0 until there are two. */
function volOf(s: Series): number {
  const n = s.rets.length;
  if (n < 2) return 0;
  let mean = 0;
  for (const r of s.rets) mean += r;
  mean /= n;
  let ss = 0;
  for (const r of s.rets) ss += (r - mean) * (r - mean);
  return Math.sqrt(ss / (n - 1));
}

/** The momentum return over the lookback, or since the start while the history is short. */
function momentumOf(s: Series): number {
  const n = s.closes.length;
  if (n < 2) return 0;
  const lb = Math.min(P.momentumBars, n - 1);
  const past = s.closes[n - 1 - lb]!;
  return past > 0 ? s.closes[n - 1]! / past - 1 : 0;
}

/** Risk-adjusted momentum: the return over the realized volatility. */
function scoreOf(s: Series): number {
  const vol = volOf(s);
  const mom = momentumOf(s);
  return vol > 0 ? mom / vol : mom > 0 ? 1 : 0;
}

/** The close's distance above the fast EMA, in bps. */
function devOf(s: Series): number | null {
  if (s.fast.value === null || s.closes.length === 0) return null;
  return (s.closes[s.closes.length - 1]! / s.fast.value - 1) * 10000;
}

// ---------------------------------------------------------------- market regime

const market = { idx: 1, fast: makeEma(P.regimeFast), slow: makeEma(P.regimeSlow), riskOn: false };

/** Fold one batch's returns into the equal-weight market index and update the regime. */
function updateMarket(rets: number[]): void {
  if (rets.length === 0) return;
  let sum = 0;
  for (const r of rets) sum += r;
  market.idx *= 1 + sum / rets.length;
  const fast = emaStep(market.fast, market.idx);
  const slow = emaStep(market.slow, market.idx);
  // Risk-on once the fast line is above the slow one, kept while the index stays above it.
  market.riskOn = market.idx > slow && (fast > slow || market.riskOn);
}

/** The drawdown off the equity peak, in bps. */
function drawdownBps(peak: bigint, equity: bigint): number {
  if (peak <= 0n) return 0;
  return Number(((peak - equity) * 10000n) / peak);
}

/** Size one buy: volatility-scaled, capped by the weight room, the cash left and the impact budget. */
function sizeBuy(state: BarsState, symbol: string, maxBps: number, cashLeft: bigint): bigint {
  const s = series.get(symbol);
  if (s === undefined) return 0n;
  const vol = volOf(s);
  const volBps = vol > 0 ? Math.round((P.targetVol / vol) * 10000) : P.maxWeightBps;
  const bps = Math.floor(Math.min(P.maxWeightBps, maxBps, volBps));
  let amount = (state.equity * BigInt(Math.max(0, bps))) / BPS;
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  if (amount > cashLeft) amount = cashLeft;
  // Keep the pool impact under its budget: impact is linear in the amount, one rescale is exact.
  const impact = state.impactBps(symbol, amount);
  if (impact !== null && impact > BigInt(P.impactCapBps)) amount = (amount * BigInt(P.impactCapBps)) / impact;
  return amount;
}

/** Bars each held symbol has been held for. */
const heldBars = new Map<string, number>();
let peak = 0n;

await runBars({
  onHello(state) {
    peak = state.equity;
  },
  onBatch(state, batch) {
    const rets: number[] = [];
    for (const bar of batch.bars) {
      const s = push(bar);
      if (s.ret !== null) rets.push(s.ret);
    }
    updateMarket(rets);
    for (const s of series.values()) if (s.cooldown > 0) s.cooldown--;
    // Age the holding clocks; one whose position is gone (sold at this open) is dropped.
    for (const [symbol, n] of heldBars) {
      if (state.positions.has(symbol)) heldBars.set(symbol, n + 1);
      else heldBars.delete(symbol);
    }
    if (state.warmingUp) return [];
    if (state.equity > peak) peak = state.equity;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const dd = drawdownBps(peak, state.equity);
    const ddScaleBps = dd >= P.ddCashBps ? 0 : dd >= P.ddHalfBps ? Math.floor(P.maxWeightBps / 2) : P.maxWeightBps;
    const forceExit = ddScaleBps === 0 || (P.regimeExit === 1 && !market.riskOn);
    const exposureBps = market.riskOn ? 10000 : P.regimeOffBps;

    // The cross-sectional ranking every decision reads: risk-adjusted momentum, best first.
    const ranked: { symbol: string; score: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      const s = series.get(symbol);
      if (s === undefined || s.bars < P.minHistoryBars) continue;
      ranked.push({ symbol, score: scoreOf(s) });
    }
    ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
    const rankOf = new Map(ranked.map((r, i) => [r.symbol, i]));
    const slots = P.maxPositions;

    // 1) Exits: out of the holding band, fast-EMA flip, stop, take-profit, held too long, or forced.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      if (held === undefined) continue;
      const s = series.get(symbol);
      if (s === undefined) continue;
      const value = state.value(symbol, held.qty);
      const rank = rankOf.get(symbol) ?? Number.MAX_SAFE_INTEGER;
      const heldFor = heldBars.get(symbol) ?? 0;
      const dropped = heldFor >= P.minHoldBars && rank >= slots + P.rankBuffer;
      const flip = heldFor >= P.minHoldBars && (market.riskOn ? P.exitTrendOn : P.exitTrendOff) === 1 && !(s.fast.value !== null && s.slow.value !== null && s.fast.value > s.slow.value);
      const rich = value * BPS >= held.cost * (BPS + BigInt(P.takeProfitBps));
      const stopped = value * BPS <= held.cost * (BPS - BigInt(P.stopBps));
      const old = heldFor >= P.holdBars;
      if (forceExit || dropped || flip || rich || stopped || old) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: P.maxSlippageExitBps } satisfies SellInput);
        s.cooldown = P.cooldownBars;
      }
    }
    if (orders.length >= caps.max_orders_per_bar) return orders;

    // 2) Entries: pulled-back symbols, best rank first, sized by the regime exposure.
    let cashLeft = state.cash;
    const maxNew = Math.min(slots - state.positions.size, caps.max_open_positions - state.positions.size);
    let taken = 0;
    for (const cand of ranked) {
      if (taken >= maxNew || orders.length >= caps.max_orders_per_bar) break;
      if (state.positions.has(cand.symbol)) continue;
      const s = series.get(cand.symbol)!;
      if (s.cooldown > 0) continue;
      const dev = devOf(s);
      if (dev === null || dev > P.entryPullbackBps) continue;
      const amount = sizeBuy(state, cand.symbol, (ddScaleBps * exposureBps) / 10000, cashLeft);
      if (amount < minNotional) continue;
      orders.push({ side: 'buy', symbol: cand.symbol, notional_quote_units: amount, max_slippage_bps: P.maxSlippageEntryBps } satisfies BuyInput);
      cashLeft -= amount;
      heldBars.set(cand.symbol, 0);
      taken++;
    }
    return orders;
  },
});

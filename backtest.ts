// backtest.ts: a small offline replay of the competition's dev window for a bars-replay/v1 bot.
//
//   node backtest.ts [--bot main.ts] [--kit <kit dir>] [--json]
//
// It reads the kit's dev dataset (dataset/bars/<SYMBOL>.ndjson.gz + manifest.json), spawns the bot
// on the agent-fun/bars-replay/v1 line protocol exactly as the grader does (hello, then one batch
// per hourly bar, lockstep), and resolves every order with the same market model the harness uses
// (fills at the next bar's open, constant-product impact against the bar's pool depth, 10 bps fee,
// 5 bps slippage, 1 bar latency, final flatten at the last close). It prints net PnL, trades, max
// drawdown and per-asset PnL, plus a buy-and-hold reference over the same window.
//
// This is a development tool: main.ts never imports it. It keeps its own copy of the wire types so
// it can run any bot, not only this repository's.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';

// ---------------------------------------------------------------- wire types (the subset used here)

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface WireBar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface WirePosition { symbol: string; qty: string; cost_quote_units: string }
interface WireAccount { cash_quote_units: string; positions: WirePosition[]; equity_quote_units: string }
interface WireFill {
  client_id: string; symbol: string; side: 'buy' | 'sell'; status: 'filled' | 'rejected'; reason: string | null;
  decided_bar: number; fill_bar: number; price: string; qty: string; notional_quote_units: string; fee_quote_units: string;
}
interface WireOrder { side: 'buy' | 'sell'; client_id: string; symbol: string; notional_quote_units?: string; qty?: string; max_slippage_bps: number }
interface WireReply { type: 'reply'; seq: number; orders: WireOrder[] }
interface DatasetBar { t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface ManifestSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number; bars: number }

interface Scales { price_scale: number; qty_scale: number }

const BPS = 10_000n;
const QUOTE_SCALE = 6;
const CAPITAL = 10_000_000_000n; // 10,000 USDC
const FEE_BPS = 10n;
const SLIPPAGE_BPS = 5n;
const MIN_NOTIONAL = 1_000_000n;
const MAX_OPEN_POSITIONS = 10;
const MAX_ORDERS_PER_BAR = 16;
const MAX_WEIGHT_BPS = 2500n;
const BAR_MS = 3_600_000;

// ---------------------------------------------------------------- exact market model (sim/bars/engine.ts)

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

/** One open's pool: hops in series, USDC side y against x y = D^2 (BarsPool). */
class Pool {
  readonly yn: bigint;
  readonly yd: bigint;
  readonly kn: bigint;
  readonly kd: bigint;
  readonly unit: bigint;

  constructor(yn: bigint, yd: bigint, kn: bigint, kd: bigint, unit: bigint) {
    this.yn = yn;
    this.yd = yd;
    this.kn = kn;
    this.kd = kd;
    this.unit = unit;
  }

  static of(depth: readonly bigint[], quoteScale: number): Pool {
    const d = depth.map((x) => x * 10n ** BigInt(quoteScale));
    const prod = d.reduce((p, x) => p * x, 1n);
    const sum = d.map((_, i) => d.reduce((p, x, j) => (j === i ? p : p * x), 1n)).reduce((s, x) => s + x, 0n);
    const g = gcd(prod, sum);
    return new Pool(prod / g, sum / g, (prod / g) ** 2n, (sum / g) ** 2n, 10n ** 6n);
  }

  buy(spend: bigint): { num: bigint; den: bigint; after: Pool } {
    const yn2 = this.yn + spend * this.unit * this.yd;
    return { num: this.yn * yn2 * this.kd, den: this.yd * this.yd * this.kn, after: new Pool(yn2, this.yd, this.kn, this.kd, this.unit) };
  }

  sell(value: bigint): { num: bigint; den: bigint; after: Pool } {
    const t = this.kn * this.yd + value * this.unit * this.yn * this.kd;
    return { num: t * this.yd, den: this.kd * this.yn * this.yn, after: new Pool(this.kn * this.yn, t, this.kn, this.kd, this.unit) };
  }
}

function valueAt(qty: bigint, price: bigint, s: Scales): bigint {
  return (qty * price * 10n ** BigInt(QUOTE_SCALE)) / 10n ** BigInt(s.qty_scale + s.price_scale);
}

function buyFill(notional: bigint, open: bigint, pool: Pool, s: Scales): { price: bigint; qty: bigint; after: Pool } {
  const spend = (notional * (BPS - FEE_BPS)) / BPS;
  const m = pool.buy(spend);
  const price = (open * (BPS + SLIPPAGE_BPS) * m.num) / (BPS * m.den);
  const qty = (spend * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** BigInt(QUOTE_SCALE));
  return { price, qty, after: m.after };
}

function sellFill(qty: bigint, open: bigint, pool: Pool, s: Scales): { price: bigint; gross: bigint; proceeds: bigint; after: Pool } {
  const m = pool.sell(valueAt(qty, open, s));
  const slipped = (open * (BPS - SLIPPAGE_BPS) * m.den) / (BPS * m.num);
  const price = slipped < 1n ? 1n : slipped;
  const gross = valueAt(qty, price, s);
  const proceeds = (gross * (BPS - FEE_BPS)) / BPS;
  return { price, gross, proceeds, after: m.after };
}

// ---------------------------------------------------------------- the replay

interface SymbolRt {
  symbol: string;
  scales: Scales;
  bars: Map<number, DatasetBar>;
  qty: bigint;
  cost: bigint;
  close: bigint | null;
  closeDepth: bigint[] | null;
  pnl: bigint;
  trades: number;
  fees: bigint;
}

interface Pending {
  order: WireOrder;
  seq: number;
  index: number;
  decidedBar: number;
  fillBar: number;
  reject: string | null;
  amount: bigint;
  close: bigint | null;
}

/** Reads one line at a time from the bot's stdout. */
class LineReader {
  private readonly lines: string[] = [];
  private readonly waiters: ((line: string) => void)[] = [];
  constructor(stream: NodeJS.ReadableStream) {
    createInterface({ input: stream }).on('line', (line) => {
      const w = this.waiters.shift();
      if (w !== undefined) w(line);
      else this.lines.push(line);
    });
  }
  next(): Promise<string> {
    const l = this.lines.shift();
    if (l !== undefined) return Promise.resolve(l);
    return new Promise((res) => this.waiters.push(res));
  }
}

interface Result {
  netPnl: bigint;
  fees: bigint;
  trades: number;
  rejected: number;
  maxDrawdown: number;
  perSymbol: { symbol: string; pnl: bigint; trades: number; fees: bigint }[];
  marks: bigint[];
  replies: number;
}
class Replay {
  private readonly syms: SymbolRt[];
  private readonly bySymbol = new Map<string, SymbolRt>();
  private cash = CAPITAL;
  private readonly marks: bigint[] = [CAPITAL];
  private readonly usedIds = new Set<string>();
  private pending: Pending[] = [];
  private readonly resolutions: WireFill[] = [];
  private filledOrders = 0;
  private rejectedOrders = 0;
  private seq = 0;
  trace = false;
  private readonly count: number;
  private readonly firstClose: number;
  private readonly bot: ChildProcessWithoutNullStreams;
  private readonly reader: LineReader;

  constructor(symbols: { symbol: string; mint: string; scales: Scales; bars: DatasetBar[] }[], botPath: string, firstClose: number) {
    this.count = Math.max(...symbols.map((s) => s.bars.length));
    this.firstClose = firstClose;
    this.syms = symbols.map((s) => ({
      symbol: s.symbol,
      scales: s.scales,
      bars: new Map(s.bars.map((b) => [b.t, b])),
      qty: 0n,
      cost: 0n,
      close: null,
      closeDepth: null,
      pnl: 0n,
      trades: 0,
      fees: 0n,
    }));
    for (const s of this.syms) this.bySymbol.set(s.symbol, s);
    this.bot = spawn(process.execPath, [botPath], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.reader = new LineReader(this.bot.stdout);
  }

  private send(msg: unknown): void {
    this.bot.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private async recv(): Promise<WireReply> {
    const line = await this.reader.next();
    const msg = JSON.parse(line) as WireReply;
    if (msg.type !== 'reply' || msg.seq !== this.seq) throw new Error(`bad reply at seq ${this.seq}: ${line.slice(0, 200)}`);
    return msg;
  }

  private account(): WireAccount {
    const positions = this.syms
      .filter((s) => s.qty > 0n)
      .map((s) => ({ symbol: s.symbol, qty: s.qty.toString(), cost_quote_units: s.cost.toString() }));
    let equity = this.cash;
    for (const s of this.syms) if (s.qty > 0n) equity += valueAt(s.qty, s.close!, s.scales);
    return { cash_quote_units: this.cash.toString(), positions, equity_quote_units: equity.toString() };
  }

  /** The decision checks of one reply, in the protocol's order. */
  private decide(reply: WireReply): void {
    const equity = BigInt(this.account().equity_quote_units);
    const isLast = this.seq === this.count - 1;
    let buys = 0n;
    const boughtBy = new Map<string, bigint>();
    const soldBy = new Map<string, bigint>();
    const open = new Set(this.syms.filter((s) => s.qty > 0n).map((s) => s.symbol));
    reply.orders.forEach((order, index) => {
      const s = this.bySymbol.get(order.symbol);
      const written = BigInt(order.side === 'buy' ? order.notional_quote_units! : order.qty!);
      let reject: string | null = null;
      if (index >= MAX_ORDERS_PER_BAR) reject = 'max_orders_per_bar';
      else if (this.usedIds.has(order.client_id)) reject = 'duplicate_client_id';
      else if (s === undefined) reject = 'not_in_universe';
      else if (written === 0n) reject = 'zero_amount';
      else if (isLast) reject = 'after_end';
      else if (s.close === null) reject = 'no_bar';
      else if (order.side === 'buy') {
        const cashLeft = this.cash - buys;
        const heldValue = valueAt(s.qty, s.close, s.scales);
        const bought = boughtBy.get(s.symbol) ?? 0n;
        if (written < MIN_NOTIONAL) reject = 'below_min_notional';
        else if (written > cashLeft) reject = 'insufficient_cash';
        else if (!open.has(s.symbol) && open.size >= MAX_OPEN_POSITIONS) reject = 'max_open_positions';
        else if ((heldValue + bought + written) * BPS > MAX_WEIGHT_BPS * equity) reject = 'max_weight';
        if (reject === null) {
          buys += written;
          boughtBy.set(s.symbol, bought + written);
          open.add(s.symbol);
        }
      } else {
        const sold = soldBy.get(s.symbol) ?? 0n;
        const available = s.qty - sold;
        if (written === 0n || written > available) reject = 'insufficient_position';
        else if (written !== available && valueAt(written, s.close, s.scales) < MIN_NOTIONAL) reject = 'below_min_notional';
        if (reject === null) soldBy.set(s.symbol, sold + written);
      }
      this.usedIds.add(order.client_id);
      this.pending.push({ order, seq: this.seq, index, decidedBar: this.firstClose + this.seq * BAR_MS, fillBar: this.firstClose + (this.seq + 1) * BAR_MS, reject, amount: written, close: s?.close ?? null });
    });
  }

  /** Resolve one order at its fill bar's open, against that open's pool as earlier fills left it. */
  private resolve(p: Pending, bar: DatasetBar | undefined, pools: Map<string, Pool>): void {
    const s = this.bySymbol.get(p.order.symbol)!;
    const base: WireFill = {
      client_id: p.order.client_id, symbol: p.order.symbol, side: p.order.side, status: 'rejected', reason: null,
      decided_bar: p.decidedBar, fill_bar: p.fillBar, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0',
    };
    const reject = (reason: string): void => {
      this.rejectedOrders++;
      if (this.trace) console.log(`#${p.seq} ${p.order.symbol} ${p.order.side} rejected ${reason}`);
      this.resolutions.push({ ...base, reason });
    };
    if (p.reject !== null) return reject(p.reject);
    if (bar === undefined) return reject('no_bar');
    const close = p.close!;
    const maxSlip = BigInt(p.order.max_slippage_bps);
    const pool = pools.get(s.symbol) ?? Pool.of(bar.o_depth.map(BigInt), QUOTE_SCALE);
    const open = BigInt(bar.o);
    if (p.order.side === 'buy') {
      const fill = buyFill(p.amount, open, pool, s.scales);
      if (fill.price * BPS > close * (BPS + maxSlip)) return reject('max_slippage');
      if (fill.qty === 0n) return reject('zero_amount');
      pools.set(s.symbol, fill.after);
      this.filledOrders++;
      if (this.trace) console.log(`#${p.seq} ${s.symbol} buy filled price=${fill.price} qty=${fill.qty} notional=${p.amount}`);
      this.cash -= p.amount;
      s.qty += fill.qty;
      s.cost += p.amount;
      s.trades++;
      s.fees += p.amount - ((p.amount * (BPS - FEE_BPS)) / BPS);
      s.pnl -= p.amount;
      this.resolutions.push({ ...base, status: 'filled', price: fill.price.toString(), qty: fill.qty.toString(), notional_quote_units: p.amount.toString(), fee_quote_units: (p.amount - (p.amount * (BPS - FEE_BPS)) / BPS).toString() });
    } else {
      const fill = sellFill(p.amount, open, pool, s.scales);
      if (fill.price * BPS < close * (BPS - maxSlip)) return reject('max_slippage');
      pools.set(s.symbol, fill.after);
      this.filledOrders++;
      if (this.trace) console.log(`#${p.seq} ${s.symbol} sell filled price=${fill.price} qty=${p.amount} proceeds=${fill.proceeds}`);
      const before = s.qty;
      this.cash += fill.proceeds;
      s.qty -= p.amount;
      s.cost = (s.cost * s.qty) / before;
      s.trades++;
      s.fees += fill.gross - fill.proceeds;
      s.pnl += fill.proceeds;
      this.resolutions.push({ ...base, status: 'filled', price: fill.price.toString(), qty: p.amount.toString(), notional_quote_units: fill.proceeds.toString(), fee_quote_units: (fill.gross - fill.proceeds).toString() });
    }
  }

  async run(): Promise<Result> {
    const symbols = this.syms.map((s) => ({ symbol: s.symbol, mint: this.mints.get(s.symbol)!, price_scale: s.scales.price_scale, qty_scale: s.scales.qty_scale }));
    this.send({
      type: 'hello', protocol: 'agent-fun/bars-replay/v1', seed: '1', symbols,
      capital: { quote: 'USDC', quote_scale: QUOTE_SCALE, quote_units: CAPITAL.toString() },
      bar_interval: '1h', first_close_ms: this.firstClose,
      caps: { max_open_positions: MAX_OPEN_POSITIONS, max_orders_per_bar: MAX_ORDERS_PER_BAR, max_weight_bps: Number(MAX_WEIGHT_BPS), shorts: false, leverage: false },
      fees: { fee_bps: Number(FEE_BPS), slippage_bps: Number(SLIPPAGE_BPS), min_notional_quote_units: MIN_NOTIONAL.toString() },
      latency_bars: 1,
    });
    for (this.seq = 0; this.seq < this.count; this.seq++) {
      const t = this.firstClose + this.seq * BAR_MS;
      const now = new Map<string, DatasetBar>();
      for (const s of this.syms) {
        const b = s.bars.get(t);
        if (b !== undefined) now.set(s.symbol, b);
      }
      const pools = new Map<string, Pool>();
      for (const p of this.pending) this.resolve(p, now.get(p.order.symbol), pools);
      this.pending = [];
      for (const [symbol, b] of now) {
        const s = this.bySymbol.get(symbol)!;
        s.close = BigInt(b.c);
        s.closeDepth = b.c_depth.map(BigInt);
      }
      const bars: WireBar[] = this.syms.filter((s) => now.has(s.symbol)).map((s) => {
        const b = now.get(s.symbol)!;
        return { symbol: s.symbol, t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, o_depth: b.o_depth, c_depth: b.c_depth };
      });
      const fills = this.resolutions.splice(0);
      const account = this.account();
      this.send({ type: 'batch', seq: this.seq, t, bars, fills, account });
      this.marks.push(BigInt(account.equity_quote_units));
      this.decide(await this.recv());
    }
    // The last batch's orders never fill, and every position is flattened at the last close.
    for (const p of this.pending) {
      this.resolutions.push({
        client_id: p.order.client_id, symbol: p.order.symbol, side: p.order.side, status: 'rejected', reason: p.reject ?? 'after_end',
        decided_bar: p.decidedBar, fill_bar: p.fillBar, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0',
      });
    }
    this.pending = [];
    for (const s of this.syms) {
      if (s.qty === 0n) continue;
      const pool = Pool.of(s.closeDepth!, QUOTE_SCALE);
      const fill = sellFill(s.qty, s.close!, pool, s.scales);
      this.cash += fill.proceeds;
      s.fees += fill.gross - fill.proceeds;
      s.pnl += fill.proceeds;
      s.trades++;
      s.qty = 0n;
      s.cost = 0n;
    }
    this.marks.push(this.cash);
    this.send({ type: 'done', seq: this.seq, reason: 'end_of_data', account: this.account() });
    this.bot.stdin.end();
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error('the bot did not exit after done')), 30_000);
      this.bot.on('exit', () => {
        clearTimeout(timer);
        res();
      });
    });
    let peak = 0n;
    let maxDd = 0;
    for (const m of this.marks) {
      if (m > peak) peak = m;
      if (peak > 0n) maxDd = Math.max(maxDd, Number(((peak - m) * 1_000_000n) / peak) / 1e6);
    }
    return {
      netPnl: this.cash - CAPITAL,
      fees: this.syms.reduce((a, s) => a + s.fees, 0n),
      trades: this.filledOrders,
      rejected: this.rejectedOrders,
      maxDrawdown: maxDd,
      perSymbol: this.syms.map((s) => ({ symbol: s.symbol, pnl: s.pnl, trades: s.trades, fees: s.fees })),
      marks: this.marks,
      replies: this.seq,
    };
  }

  private readonly mints = new Map<string, string>();
  setMints(m: Map<string, string>): void {
    for (const [k, v] of m) this.mints.set(k, v);
  }
}

/**
 * The window mirrored in time: every hourly return negated (a bear window becomes a bull one with
 * the same absolute moves), so a strategy's behaviour in the opposite regime can be checked. The
 * depths stay as recorded; this is a stress test, not a second dataset.
 */
function mirrorBars(bars: DatasetBar[]): DatasetBar[] {
  const start = BigInt(bars[0]!.o);
  const mirrored: bigint[] = bars.map((b) => (start * start) / BigInt(b.c));
  return bars.map((b, i) => {
    const o = i === 0 ? start : mirrored[i - 1]!;
    const c = mirrored[i]!;
    const hi = o > c ? o : c;
    const lo = o > c ? c : o;
    return { ...b, o: o.toString(), c: c.toString(), h: hi.toString(), l: lo.toString() };
  });
}

/** Buy-and-hold over the same window: equal slices of every symbol at the first open, then flat. */
function buyAndHold(symbols: { symbol: string; scales: Scales; bars: DatasetBar[] }[]): bigint {
  const n = BigInt(Math.min(symbols.length, MAX_OPEN_POSITIONS, MAX_ORDERS_PER_BAR));
  const slice = CAPITAL / n < (MAX_WEIGHT_BPS * CAPITAL) / BPS ? CAPITAL / n : (MAX_WEIGHT_BPS * CAPITAL) / BPS;
  let net = 0n;
  for (const s of symbols.slice(0, Number(n))) {
    // Decided on bar 0's close, filled at bar 1's open against bar 1's depth, like the baseline.
    const openBar = s.bars[1]!;
    const pool = Pool.of(openBar.o_depth.map(BigInt), QUOTE_SCALE);
    const fill = buyFill(slice, BigInt(openBar.o), pool, s.scales);
    const last = s.bars[s.bars.length - 1]!;
    const exit = sellFill(fill.qty, BigInt(last.c), Pool.of(last.c_depth.map(BigInt), QUOTE_SCALE), s.scales);
    net += exit.proceeds - slice;
  }
  return net;
}

// ---------------------------------------------------------------- main

function parseArgs(argv: string[]): { bot: string; kit: string; json: boolean; trace: boolean; mirror: boolean; from: number; to: number } {
  let bot = 'main.ts';
  let kit = '../u-kestrel-forge-free-solana-hourly-cf30086b-kit';
  let json = false;
  let trace = false;
  let mirror = false;
  let from = 0;
  let to = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--bot') bot = argv[++i]!;
    else if (argv[i] === '--kit') kit = argv[++i]!;
    else if (argv[i] === '--json') json = true;
    else if (argv[i] === '--trace') trace = true;
    else if (argv[i] === '--mirror') mirror = true;
    else if (argv[i] === '--from') from = Number(argv[++i]);
    else if (argv[i] === '--to') to = Number(argv[++i]);
  }
  return { bot: resolve(bot), kit: resolve(kit), json, trace, mirror, from, to };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(readFileSync(join(args.kit, 'dataset', 'manifest.json'), 'utf8')) as { symbols: ManifestSymbol[] };
  const cut = JSON.parse(readFileSync(join(args.kit, 'dataset', 'cut.json'), 'utf8')) as { window: { start_ms: number } };
  const symbols = manifest.symbols.map((m) => {
    const raw = readFileSync(join(args.kit, 'dataset', 'bars', `${m.symbol}.ndjson.gz`));
    const bars = gunzipSync(raw).toString('utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as DatasetBar);
    const transformed = args.mirror ? mirrorBars(bars) : bars;
    return { symbol: m.symbol, mint: m.mint, scales: { price_scale: m.price_scale, qty_scale: m.qty_scale }, bars: transformed.slice(args.from, args.to) };
  });
  const firstClose = symbols[0]!.bars[0]!.t;
  const replay = new Replay(symbols, args.bot, firstClose);
  replay.trace = args.trace;
  replay.setMints(new Map(symbols.map((s) => [s.symbol, s.mint])));
  const r = await replay.run();
  const bh = buyAndHold(symbols);
  const usd = (x: bigint): string => (Number(x) / 1e6).toFixed(6);
  if (args.json) {
    console.log(JSON.stringify({ net_pnl: r.netPnl.toString(), trades: r.trades, rejected: r.rejected, max_drawdown: r.maxDrawdown, buy_and_hold: bh.toString(), per_symbol: r.perSymbol.map((p) => ({ symbol: p.symbol, pnl: p.pnl.toString(), trades: p.trades })) }, null, 2));
    return;
  }
  console.log(`bot ${args.bot}`);
  console.log(`bars ${r.replies} over ${symbols.length} symbols   fees ${usd(r.fees)} USDC`);
  console.log(`net PnL       ${usd(r.netPnl)} USDC  (return ${(Number(r.netPnl) / Number(CAPITAL)).toFixed(6)})`);
  console.log(`buy and hold  ${usd(bh)} USDC  (margin ${usd(r.netPnl - bh)})`);
  console.log(`trades        ${r.trades} filled, ${r.rejected} rejected`);
  console.log(`max drawdown  ${r.maxDrawdown.toFixed(6)}`);
  for (const p of r.perSymbol) console.log(`  ${p.symbol.padEnd(8)} ${usd(p.pnl).padStart(14)} USDC  ${String(p.trades).padStart(3)} trades  fees ${usd(p.fees)}`);
}

await main();

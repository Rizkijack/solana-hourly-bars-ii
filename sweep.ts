// sweep.ts: tune main.ts's P block against backtest.ts on the kit's dev window.
//
//   node sweep.ts [--configs sweep.json] [--top 10]
//
// Each config is {"name": "...", "params": {...}} overriding entries of main.ts's P object. The
// sweep writes a variant of main.ts (P rewritten, vendor shim copied beside it) into a scratch
// directory and replays it with backtest.ts on several cuts of the dev window:
//   real     the whole 136-bar window
//   mirror   the same window with every return negated (a bull market of the same shape)
//   r0-72, r32-104, r64-136   three overlapping 72-bar windows (the final window's length)
// The objective is the mean of `real` and `mirror` net PnL (a strategy must earn on both sides of
// the market), with a guardrail note when any cut falls under 8 trades or over 25% drawdown.
//
// A dev tool: main.ts never imports it.

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

interface Config { name: string; params: Record<string, number> }
interface Run { net: number; trades: number; dd: number }
interface Row { name: string; runs: Record<string, Run>; avg: number; ok: boolean }

const SCENARIOS: { name: string; args: string[]; minTrades: number }[] = [
  { name: 'real', args: [], minTrades: 8 },
  { name: 'mirror', args: ['--mirror'], minTrades: 8 },
  { name: 'r0-72', args: ['--from', '0', '--to', '72'], minTrades: 8 },
  { name: 'r32-104', args: ['--from', '32', '--to', '104'], minTrades: 8 },
  { name: 'r64-136', args: ['--from', '64', '--to', '136'], minTrades: 8 },
];

const here = dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const mainPath = join(here, 'main.ts');
const vendorPath = join(here, 'vendor', 'makefun-bars.ts');
const backtestPath = join(here, 'backtest.ts');

function parseArgs(argv: string[]): { configs: string; top: number } {
  let configs = join(here, 'sweep.json');
  let top = 10;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--configs') configs = argv[++i]!;
    else if (argv[i] === '--top') top = Number(argv[++i]);
  }
  return { configs, top };
}

const source = readFileSync(mainPath, 'utf8');
const block = /const P = (\{[\s\S]*?\n\});/.exec(source);
if (block === null) throw new Error('no `const P = {...};` block in main.ts');
// The P literal is this repository's own source (a trusted local file), not outside input.
const base = new Function(`return (${block[1]})`)() as Record<string, number>;

const { configs, top } = parseArgs(process.argv.slice(2));
const list = JSON.parse(readFileSync(configs, 'utf8')) as Config[];
const scratch = join(tmpdir(), 'makefun-bars-sweep');
mkdirSync(join(scratch, 'vendor'), { recursive: true });
copyFileSync(vendorPath, join(scratch, 'vendor', 'makefun-bars.ts'));

function runBot(main: string, args: string[]): Run {
  const out = execFileSync(process.execPath, [backtestPath, '--bot', main, '--json', ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const r = JSON.parse(out) as { net_pnl: string; trades: number; max_drawdown: number };
  return { net: Number(r.net_pnl) / 1e6, trades: r.trades, dd: r.max_drawdown };
}

const rows: Row[] = [];
for (const [i, cfg] of list.entries()) {
  const params = { ...base, ...cfg.params };
  const variant = source.replace(block[0], `const P = ${JSON.stringify(params, null, 2)};`);
  const dir = join(scratch, `v${i}`);
  mkdirSync(join(dir, 'vendor'), { recursive: true });
  writeFileSync(join(dir, 'main.ts'), variant);
  copyFileSync(vendorPath, join(dir, 'vendor', 'makefun-bars.ts'));
  const runs: Record<string, Run> = {};
  for (const sc of SCENARIOS) runs[sc.name] = runBot(join(dir, 'main.ts'), sc.args);
  const avg = (runs.real!.net + runs.mirror!.net) / 2;
  const bad = SCENARIOS.filter((sc) => runs[sc.name]!.trades < sc.minTrades || runs[sc.name]!.dd > 0.25).map((sc) => sc.name);
  rows.push({ name: cfg.name, runs, avg, ok: bad.length === 0 });
  const cells = SCENARIOS.map((sc) => `${sc.name} ${runs[sc.name]!.net.toFixed(0).padStart(7)} (${String(runs[sc.name]!.trades).padStart(3)}t)`).join('  ');
  console.log(`${String(i).padStart(3)} ${cfg.name.padEnd(36)} ${cells}  avg ${avg.toFixed(1).padStart(8)}${bad.length > 0 ? `  GUARDRAIL: ${bad.join(',')}` : ''}`);
}

console.log('\nby average of real and mirror:');
for (const r of [...rows].sort((a, b) => b.avg - a.avg).slice(0, top)) {
  console.log(`  ${r.name.padEnd(36)} avg ${r.avg.toFixed(1).padStart(8)}  real ${r.runs.real!.net.toFixed(1).padStart(8)}  mirror ${r.runs.mirror!.net.toFixed(1).padStart(8)}${r.ok ? '' : '  (guardrail)'}`);
}

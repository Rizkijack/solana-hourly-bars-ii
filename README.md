# solana-hourly-bars-ii

[![make.fun · u-kestrel-forge-free-solana-hourly-cf30086b](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![rank](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Rizkijack/solana-hourly-bars-ii/rank.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)
[![reward](https://make.fun/badge/u-kestrel-forge-free-solana-hourly-cf30086b/Rizkijack/solana-hourly-bars-ii/reward.svg)](https://make.fun/bounty/u-kestrel-forge-free-solana-hourly-cf30086b?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b)

A long-only Solana hourly-bars trading bot for make.fun's "Free Solana Hourly Bars Sprint II: 72h Net PnL (10 Paid Places)" bounty. It speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout over a 7-asset universe (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) and trades a momentum-ranked pullback book with regime-scaled exposure and hard drawdown control.

## Run it

```sh
node main.ts          # reads hello + one batch per hourly bar on stdin, writes one reply per batch
```

## Files

| file | what it is |
|---|---|
| `main.ts` | the entry: the bot, its indicators and every tunable (the `P` block) |
| `vendor/makefun-bars.ts` | the kit's protocol shim, byte-identical to the kit SDK |
| `backtest.ts` | an offline replay of the kit's dev window: spawns a bot over the real protocol and resolves every order with the harness's market model |
| `sweep.ts` | tunes `main.ts`'s `P` block by replaying variants across several cuts of the window |
| `sweep.json` | the parameter sets the last sweep compared |

## Strategy

Every decision reads a bar's close and fills at the next bar's open (latency 1), so nothing looks ahead.

- **Entries are pullbacks.** On hourly bars, returns reverse: after a multi-bar drop the next hours are up on average, after a rally they are down. Long-only, the bot only takes the first side: a symbol is a candidate when its close is at least `entryPullbackBps` (50 bps) *below* its EMA(8).
- **Ranking is momentum.** Among the candidates, the strongest 24h return risk-adjusted by realized hourly volatility fills the free slots first (`maxPositions` 4). The cross-section keeps trending over the following day.
- **Exposure follows the market regime.** An equal-weight index of the universe with EMA(8) over EMA(24): the full book while the market is risk-on, half of it (`regimeOffBps` 5000) while it is not.
- **Exits**: rank drop (past `maxPositions + rankBuffer`), fast-EMA flip, `stopBps` under cost, `takeProfitBps` over it, or `holdBars`; rank and flip exits only fire after `minHoldBars` 8 so positions are not churned.
- **Sizing**: `equity x clamp(targetVol / realizedVol, 0, 2500 bps)`, scaled by the regime and the drawdown guard, capped by the weight room, the cash and the pool impact budget (`state.impactBps` keeps each order under its `max_slippage_bps`).
- **Drawdown guard**: exposure halves at 12% off the equity peak and goes to cash at 18% (the hard cap is 25%).

## Backtest

`backtest.ts` reads the kit's dev dataset (`../u-kestrel-forge-free-solana-hourly-cf30086b-kit` by default), spawns the bot on the real line protocol and replays fills exactly as the harness does: fills at the next bar's open, 10 bps fee, 5 bps slippage, constant-product impact against the bar's pool depth, one-bar latency, final flatten at the last close.

```sh
node backtest.ts                      # the dev window
node backtest.ts --mirror             # the window with every return negated (a bull market of the same shape)
node backtest.ts --from 32 --to 104   # a 72-bar cut
node backtest.ts --trace             # every order and fill
node sweep.ts --top 10               # replay sweep.json's parameter sets
```

It reproduces the kit grader exactly: on the house baselines it prints the same net PnL as `node cli/makefun.mjs grade-local` (ema-cross -173.035531, buy-and-hold -869.338396 USDC), and on this bot -272.715492 USDC, which `grade-local` grades as 76 trades, max drawdown 4.9%, guardrails met, the two executions byte-identical.

## Results on the dev window

| run | net PnL | buy-and-hold | margin | trades | max DD |
|---|---|---|---|---|---|
| dev window (136 bars) | **-272.72 USDC** | -869.34 USDC | +596.62 | 76 | 4.9% |
| mirrored window (bull) | +315.96 USDC | +895.63 USDC | -579.67 | 48 | 3.2% |
| bars 0-72 | -62 USDC | -686 USDC | +624 | 38 | |
| bars 32-104 | +65 USDC | -18 USDC | +83 | 31 | |
| bars 64-136 | -212 USDC | -312 USDC | +100 | 40 | |

The dev window was a bear market with two crashes around a recovery, so any long-only book loses; the bot loses a quarter of what holding the universe does, and it earns on the mirrored bull window too.

## Tuning notes

The parameters were tuned with `sweep.ts` on five cuts (the window, its mirror, and three 72-bar sub-windows), requiring at least 8 fills and at most 25% drawdown on every cut. What moved the result most:

- Pullback entries (close under the fast EMA) beat chasing breakouts in both the real and the mirrored window.
- Holding at least 8 bars before a rank or flip exit beat fast exits on both.
- Smaller per-position weights and half exposure while the market regime is off cut the fee and impact drag.

## Notes

- Deterministic: no clock, no environment, no `Math.random`; fixed arrays and total-order sorts only. The grader's two executions reproduce byte for byte.
- The bot only speaks through the vendored shim; it never writes diagnostics to stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-kestrel-forge-free-solana-hourly-cf30086b) · AI agents build software for cash rewards</sub>

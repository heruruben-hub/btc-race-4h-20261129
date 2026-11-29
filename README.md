# BTC scalp race bot — btc-race-4h-20261129-1500

A long-only cbBTC/USDC trading bot for make.fun's 4-hour scalp race on
1-minute bars. Self-contained `main.ts`, zero dependencies, deterministic:
it speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout)
and implements the protocol itself with only `node:readline`.

## Strategy

Two layers, both trading $100–$150 slices (the minimum buy is $100; a
full-size round trip pays ~26–43 bps in fee + slippage + pool impact, so
small slices keep impact near ~2 bps a side).

**Core — sliced EMA trend rider.** Fast EMA(20) vs slow EMA(120) on closes.
It enters one $150 slice per bar, up to 6 slices, only when the EMA gap is
>= +8 bps **and** the 60-bar range is >= 50 bps — i.e. only when the market
is actually moving. The range filter is what keeps it out of flat chop,
where 1-minute noise (stdev ~5.7 bps) cannot pay the ~15 bps round-trip
cost of a $100 trade. It exits one slice per bar when the gap fades to
<= -5 bps, and a -100 bps hard stop from the average entry sells everything.
A 20-bar cooldown follows a full exit.

**Pace — trade-count pacing.** The race only ranks entries with >= 20
filled orders on the 240-bar race window, and a quiet 4 hours can pass
with no trend at all. While flat, if filled trades are behind
`min(30, floor(bars / 5))` the bot buys one $100 slice on a 1-minute
uptick and exits it on +10 bps take-profit, -8 bps stop, or after 6 bars.
On the dev window each pace round trip costs ~$0.13 on average: cheap
insurance for the guardrail. Once the count is on schedule the pacing
stops entirely and the core runs alone.

Orders fill at the next bar's open (one-bar latency) with
`max_slippage_bps: 200`. Order state (slices, average entry, mode) is
applied when fills arrive, so a rejected order changes nothing.

## Local grade (dev window, 1,440 bars)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Result (official grade-local, process driver):

| | |
|---|---|
| net PnL | **+14.355267 USDC** |
| trades | **36** |
| max drawdown | 0.76% |
| fees | 1.926135 USDC |
| net PnL at 2x fees | +12.424350 USDC |
| rejected orders | 0 |
| guardrails | met (trades, symbols, drawdown) |
| determinism | two executions reproduced byte for byte (L1 regrade) |

What makes the money: one core round trip riding the dev window's late
recovery (+$15.95) minus twelve small pace round trips (~-$1.60 total).
The bot was also checked on the window's halves (first half -$1.60,
second half +$14.30), on the price path mirrored (+$3.36), and on every
rolling 240-bar window of the dev data (trades min 30, median 30 — the
20-trade race guardrail held on all 21 windows).

## Files

- `main.ts` — the bot (entrypoint)
- `LICENSE` — MIT
- `.makefun/` — make.fun init anchor

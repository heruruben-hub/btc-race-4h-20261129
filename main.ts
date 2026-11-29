// BTC scalp race bot — make.fun btc-race-4h-20261129-1500
//
// Strategy (long only, cbBTC/USDC, 1-minute bars, one-bar fill latency):
//   CORE — sliced EMA trend rider. Fast EMA(20) vs slow EMA(120) on closes.
//     Enter (one $150 slice per bar, up to 6 slices = $900) only when the
//     EMA gap is >= +8 bps AND the 60-bar range is >= 50 bps, i.e. the
//     market is actually moving, not flat chop. Exit one slice per bar when
//     the gap fades to <= -5 bps; hard stop -100 bps from the average entry
//     sells everything. A 20-bar cooldown follows a full exit.
//   PACE — trade-count pacing. The race ranks only entries with >= 20
//     filled orders, and a 240-bar window can pass with no trend at all.
//     While flat, if filled trades are behind min(30, floor(bars/5)) the bot
//     buys one $100 slice on a 1-minute uptick and exits it on +10 bps
//     take-profit, -8 bps stop or after 6 bars. Each pace round trip costs
//     ~$0.13 on average on the dev window: cheap insurance for the bar.
//   Fills cost ~15 bps per $100 round trip (4 bps fee + 2 bps slippage +
//   ~2 bps impact at the ~$640k pool depth), so a trade must catch a move
//   bigger than that; the core only swings when a real move is underway.
//
// Deterministic: all state derives from the bars, fills and account the
// harness sends. No clock, no randomness, no network, no files. State
// changes from orders are applied when their fills arrive (one batch
// later), so a rejected order changes nothing.
//
// Protocol: agent-fun/bars-replay/v1, newline-delimited JSON on stdin/stdout.
// Erasable TypeScript only, node:readline only, no dependencies.

import { createInterface } from "node:readline";

const SYMBOL = "CBBTC";
const FAST_PERIOD = 20;
const SLOW_PERIOD = 120;
const ENTRY_GAP_BPS = 8;
const EXIT_GAP_BPS = -5;
const RANGE_BPS = 50;
const RANGE_BARS = 60;
const CORE_SLICE = 150_000_000n; // $150, quote units (1e6 per USDC)
const MAX_SLICES = 6;
const CORE_STOP_BPS = -100;
const COOLDOWN_BARS = 20;
const PACE_TARGET = 30;
const PACE_RATE = 5; // one trade per 5 bars while behind schedule
const PACE_SLICE = 100_000_000n; // $100
const PACE_TP_BPS = 10;
const PACE_SL_BPS = -8;
const PACE_HOLD_BARS = 6;
const MAX_SLIPPAGE_BPS = 200;
const MIN_NOTIONAL = 100_000_000n; // $100

type Mode = "core" | "pace" | null;
type OrderKind = "core-buy" | "core-sell" | "pace-buy" | "pace-sell";

interface PendingOrder {
  kind: OrderKind;
  entryClose: number;
  first: boolean;
  seq: number;
  full: boolean;
}

interface OrderOut {
  side: "buy" | "sell";
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}

const state = {
  seq: -1,
  warmupBars: 0,
  priceScale: 5,
  qtyScale: 8,
  quoteScale: 6,
  closes: [] as number[],
  closeRaw: 0n,
  emaFast: 0,
  emaSlow: 0,
  hasEma: false,
  cash: 0n,
  qty: 0n,
  trades: 0,
  mode: null as Mode,
  slices: 0,
  avgEntry: 0,
  lastBuy: -1e9,
  lastSell: -1e9,
  cooldown: 0,
  paceEntry: 0,
  paceHold: 0,
  nextId: 1,
  pending: new Map<string, PendingOrder>(),
};

function clientId(): string {
  return "o" + String(state.nextId++);
}

function valueAt(qty: bigint, price: bigint): bigint {
  return (
    (qty * price * 10n ** BigInt(state.quoteScale)) /
    10n ** BigInt(state.qtyScale + state.priceScale)
  );
}

function closeOf(bar: { c: string }): { n: number; raw: bigint } {
  const raw = BigInt(bar.c);
  return { n: Number(raw) / 10 ** state.priceScale, raw };
}

function emaGapBps(): number {
  return ((state.emaFast - state.emaSlow) / state.emaSlow) * 10000;
}

function rangeBps(): number {
  const cs = state.closes;
  const start = Math.max(0, cs.length - RANGE_BARS - 1);
  const w = cs.slice(start);
  let hi = -Infinity;
  let lo = Infinity;
  for (const c of w) {
    if (c > hi) hi = c;
    if (c < lo) lo = c;
  }
  return ((hi - lo) / w[0]) * 10000;
}

function decide(): OrderOut[] {
  const i = state.seq;
  const closes = state.closes;
  const c = closes[closes.length - 1];
  const gap = emaGapBps();
  if (state.cooldown > 0) state.cooldown--;
  const qty = state.qty;
  const cash = state.cash;

  if (qty === 0n) {
    state.slices = 0;
    state.mode = null;
  }

  // --- in a pace position: exit on TP / SL / max hold
  if (state.mode === "pace" && qty > 0n) {
    state.paceHold++;
    const ret = ((c - state.paceEntry) / state.paceEntry) * 10000;
    if (
      ret >= PACE_TP_BPS ||
      ret <= PACE_SL_BPS ||
      state.paceHold >= PACE_HOLD_BARS
    ) {
      const id = clientId();
      state.pending.set(id, { kind: "pace-sell", entryClose: c, first: false, seq: i, full: true });
      return [
        {
          side: "sell",
          client_id: id,
          symbol: SYMBOL,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }

  // --- in a core position: stop, add slices, or exit slices
  if (state.mode === "core" && qty > 0n) {
    const ret = ((c - state.avgEntry) / state.avgEntry) * 10000;
    if (ret <= CORE_STOP_BPS) {
      const id = clientId();
      state.pending.set(id, { kind: "core-sell", entryClose: c, first: false, seq: i, full: true });
      return [
        {
          side: "sell",
          client_id: id,
          symbol: SYMBOL,
          qty: qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    if (
      gap >= ENTRY_GAP_BPS &&
      state.slices < MAX_SLICES &&
      i - state.lastBuy >= 1 &&
      cash >= CORE_SLICE
    ) {
      const id = clientId();
      state.pending.set(id, {
        kind: "core-buy",
        entryClose: c,
        first: false,
        seq: i,
        full: false,
      });
      return [
        {
          side: "buy",
          client_id: id,
          symbol: SYMBOL,
          notional_quote_units: CORE_SLICE.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    if (gap <= EXIT_GAP_BPS && i - state.lastSell >= 1) {
      let q = qty / BigInt(state.slices > 0 ? state.slices : 1);
      if (q <= 0n) q = qty;
      // A partial sell must be worth >= $100 at the latest close; if a
      // slice fell below that, sell the whole position instead (exempt).
      if (q !== qty && valueAt(q, state.closeRaw) < MIN_NOTIONAL) q = qty;
      const id = clientId();
      state.pending.set(id, { kind: "core-sell", entryClose: c, first: false, seq: i, full: true });
      return [
        {
          side: "sell",
          client_id: id,
          symbol: SYMBOL,
          qty: q.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        },
      ];
    }
    return [];
  }

  // --- flat: core entry (trend + range filter) or pace entry
  if (
    i >= SLOW_PERIOD &&
    gap >= ENTRY_GAP_BPS &&
    state.cooldown === 0 &&
    cash >= CORE_SLICE &&
    rangeBps() >= RANGE_BPS
  ) {
    const id = clientId();
    state.pending.set(id, { kind: "core-buy", entryClose: c, first: true, seq: i, full: false });
    return [
      {
        side: "buy",
        client_id: id,
        symbol: SYMBOL,
        notional_quote_units: CORE_SLICE.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
  const desired = Math.min(PACE_TARGET, Math.floor(i / PACE_RATE));
  if (
    state.trades < desired &&
    cash >= PACE_SLICE &&
    closes.length >= 2 &&
    closes[closes.length - 1] > closes[closes.length - 2]
  ) {
    const id = clientId();
    state.pending.set(id, { kind: "pace-buy", entryClose: c, first: true, seq: i, full: false });
    return [
      {
        side: "buy",
        client_id: id,
        symbol: SYMBOL,
        notional_quote_units: PACE_SLICE.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      },
    ];
  }
  return [];
}

function applyFill(fill: {
  client_id: string;
  status: string;
}): void {
  const rec = state.pending.get(fill.client_id);
  if (fill.status === "filled") state.trades++;
  if (rec === undefined) return;
  state.pending.delete(fill.client_id);
  if (fill.status !== "filled") return; // a rejection changes nothing
  if (rec.kind === "core-buy") {
    if (rec.first) {
      state.mode = "core";
      state.slices = 1;
      state.avgEntry = rec.entryClose;
    } else {
      state.avgEntry =
        (state.avgEntry * state.slices + rec.entryClose) / (state.slices + 1);
      state.slices++;
    }
    state.lastBuy = rec.seq;
  } else if (rec.kind === "core-sell") {
    state.lastSell = rec.seq;
    if (rec.full) {
      // The whole position is gone (stop, or the min-notional guard):
      // cool down before any re-entry, as the sim does at decide time.
      state.slices = 0;
      state.mode = null;
      state.cooldown = COOLDOWN_BARS;
    } else {
      state.slices--;
      if (state.slices <= 0) {
        state.slices = 0;
        state.mode = null;
        state.cooldown = COOLDOWN_BARS;
      }
    }
  } else if (rec.kind === "pace-buy") {
    state.mode = "pace";
    state.paceEntry = rec.entryClose;
    state.paceHold = 0;
  } else if (rec.kind === "pace-sell") {
    state.mode = null;
  }
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const kFast = 2 / (FAST_PERIOD + 1);
  const kSlow = 2 / (SLOW_PERIOD + 1);
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const msg = JSON.parse(line) as {
      type: string;
      seq?: number;
      symbols?: { symbol: string; price_scale: number; qty_scale: number }[];
      capital?: { quote_scale: number };
      warmup_bars?: number;
      bars?: { symbol: string; c: string }[];
      fills?: { client_id: string; status: string }[];
      account?: {
        cash_quote_units: string;
        positions: { symbol: string; qty: string }[];
      };
    };
    if (msg.type === "hello") {
      state.warmupBars = msg.warmup_bars ?? 0;
      if (msg.capital !== undefined) state.quoteScale = msg.capital.quote_scale;
      const s = (msg.symbols ?? []).find((x) => x.symbol === SYMBOL);
      if (s !== undefined) {
        state.priceScale = s.price_scale;
        state.qtyScale = s.qty_scale;
      }
      continue;
    }
    if (msg.type === "done") {
      lines.close();
      process.stdin.destroy();
      return;
    }
    if (msg.type !== "batch") throw new Error("unknown message type " + msg.type);
    state.seq = msg.seq ?? 0;
    // Fills first: they resolve the previous batch's orders at this bar.
    for (const f of msg.fills ?? []) applyFill(f);
    // Account as sent.
    if (msg.account !== undefined) {
      state.cash = BigInt(msg.account.cash_quote_units);
      const pos = (msg.account.positions ?? []).find(
        (p) => p.symbol === SYMBOL,
      );
      state.qty = pos === undefined ? 0n : BigInt(pos.qty);
    }
    // The bar that just closed.
    const bar = (msg.bars ?? []).find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) {
      const { n, raw } = closeOf(bar);
      state.closeRaw = raw;
      state.closes.push(n);
      if (!state.hasEma) {
        state.emaFast = n;
        state.emaSlow = n;
        state.hasEma = true;
      } else {
        state.emaFast = n * kFast + state.emaFast * (1 - kFast);
        state.emaSlow = n * kSlow + state.emaSlow * (1 - kSlow);
      }
    }
    let orders: OrderOut[] = [];
    if (state.seq >= state.warmupBars && bar !== undefined) {
      orders = decide();
    }
    const text = JSON.stringify({ type: "reply", seq: state.seq, orders });
    if (!process.stdout.write(text + "\n")) {
      await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
    }
  }
  throw new Error("input ended before done");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

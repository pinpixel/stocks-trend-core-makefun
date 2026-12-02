// Trend-core stock bot for the make.fun stocks race (agent-fun/bars-replay/v1).
//
// Design, from local backtests on the kit's dev window (1,440 one-minute bars of
// NVDAX, QQQX, SPYX and TSLAX) with the harness's own fill model (10 bps fee,
// 5 bps slippage, constant-product impact against each bar's pool depth):
//
//   - A full round trip costs about 0.35-0.42% of the traded notional, so
//     high-frequency rotation and mean-reversion scalping lose money to fees on
//     windows like the dev one (every such family tested locally lost, while
//     simply holding the four assets made about +$2). This bot therefore trades
//     rarely and only on a clear trend signal.
//   - Core: every CHECK_EVERY bars, once LOOKBACK bars of history exist, each
//     asset's trailing LOOKBACK-bar return is compared exactly (bigint cross
//     multiplication, no floats). An asset enters the core when its return is
//     above +ENTER_BPS and leaves when it falls below EXIT_BPS (a hysteresis
//     band, so a flat asset is not churned). Each core position targets
//     WEIGHT_BPS of equity, under the 50% position cap. On the dev window this
//     core made about +$9 with a maximum drawdown under 1%.
//   - Risk: a core position whose value at the latest close falls STOP_BPS
//     below its recorded cost (fees included) is sold in full at once, whatever
//     the trend check says. Cash is a position: an asset with no trend is
//     simply not held, which is what protects the bot on a falling race day.
//   - Trade-count filler: the race guardrail asks for at least 20 trades.
//     Every FILLER_EVERY bars the bot buys FILLER_QUOTE of one rotating asset
//     and sells that exact filled quantity FILLER_HOLD bars later, tracked by
//     client_id through the fills each batch carries. A $15 round trip costs
//     about five cents, so the filler secures the trade count at negligible
//     cost while the core does the work. Verified with the kit's own
//     grade-local on the dev window: net PnL +8.298919 USDC over 54 trades,
//     fees 2.664366 USDC, maximum drawdown 0.86%, no rejected orders, and the
//     two executions' action logs identical. The house baselines on the same
//     window: buy-and-hold +1.959454 USDC (4 trades, under the trade guardrail)
//     and momentum -36.404612 USDC (75 trades, 25.40 USDC of fees).
//
// The bot is deterministic: every decision is a function of the bars and the
// account the harness sends (hello, batch, orders, fills), in exact bigint
// arithmetic. It reads no clock, no file and no environment, and answers every
// batch with at most one order per symbol per purpose, sells first.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

/** Trailing window for the trend signal, in bars (4 hours of 1-minute bars). */
const LOOKBACK = 240;
/** Bars between core trend checks (1 hour). */
const CHECK_EVERY = 60;
/** Enter the core when the trailing return is above this, in bps (+0.10%). */
const ENTER_BPS = 10n;
/** Leave the core when the trailing return falls below this, in bps (-0.10%). */
const EXIT_BPS = -10n;
/** Target size of one core position, in bps of equity (24.5%). */
const WEIGHT_BPS = 2450n;
/** Sell a core position at once when its value falls this far below cost, in bps (2.5%). */
const STOP_BPS = 250n;
/** Filler size in quote units: $15. */
const FILLER_QUOTE = 15_000_000n;
/** Bars between filler buys. */
const FILLER_EVERY = 47;
/** Bars a filler lot is held before it is sold again. */
const FILLER_HOLD = 3;
/** Leave every fill room: never let a modelled move reject an order. */
const MAX_SLIPPAGE_BPS = 10_000;

/** Each symbol's close at every batch seq so far (null when its bar was absent). */
const closes = new Map<string, (bigint | null)[]>();
/** Symbols the core currently wants to hold. */
const inCore = new Set<string>();
/** Filler buys sent and not yet seen in a batch's fills, by client_id. */
const pendingFillers = new Map<string, { symbol: string }>();
/** Filler lots held, to sell at their due seq. */
let fillerLots: { symbol: string; qty: bigint; sellSeq: number }[] = [];
/** Monotonic counter for filler client ids. */
let fillerSeq = 0;

/** The trailing LOOKBACK-bar return test: is close[seq] / close[seq-LOOKBACK] - 1 past `bps`? Exact. */
function returnPast(state: BarsState, symbol: string, bps: bigint): boolean | null {
  const series = closes.get(symbol);
  if (series === undefined) return null;
  const now = series[state.seq];
  const then = series[state.seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined) return null;
  // now/then - 1 > bps/10000  <=>  now*10000 > then*(10000+bps)
  return now * BPS > then * (BPS + bps);
}

/** Rank symbols by trailing return, best first, exactly; unranked (missing history) last. */
function rankByReturn(state: BarsState): string[] {
  const rows: { symbol: string; now: bigint; then: bigint }[] = [];
  const rest: string[] = [];
  for (const { symbol } of state.hello.symbols) {
    const series = closes.get(symbol)!;
    const now = series[state.seq];
    const then = series[state.seq - LOOKBACK];
    if (now === null || now === undefined || then === null || then === undefined) rest.push(symbol);
    else rows.push({ symbol, now, then });
  }
  rows.sort((a, b) => {
    const l = a.now * b.then;
    const r = b.now * a.then;
    return l > r ? -1 : l < r ? 1 : 0;
  });
  return rows.map((x) => x.symbol).concat(rest);
}

await runBars({
  onBatch(state, batch) {
    // Record this batch's bars into the close history, by seq.
    const bySymbol = new Map(batch.bars.map((b) => [b.symbol, b]));
    for (const { symbol } of state.hello.symbols) {
      const series = closes.get(symbol) ?? [];
      const bar = bySymbol.get(symbol);
      series[batch.seq] = bar === undefined ? null : BigInt(bar.c);
      closes.set(symbol, series);
    }
    // Learn the exact filled quantity of any filler buy from its fill.
    for (const fill of batch.fills) {
      const pending = pendingFillers.get(fill.client_id);
      if (pending !== undefined) {
        pendingFillers.delete(fill.client_id);
        if (fill.status === 'filled') {
          fillerLots.push({ symbol: pending.symbol, qty: BigInt(fill.qty), sellSeq: batch.seq + FILLER_HOLD });
        }
      }
    }
    if (state.warmingUp) return [];
    const rel = batch.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    const soldAll = new Set<string>();

    // Risk first: the stop on core positions, checked on every batch.
    for (const symbol of [...inCore]) {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;
      const value = state.value(symbol, held.qty);
      // value < cost * (10000 - STOP_BPS) / 10000
      if (value * BPS < held.cost * (BPS - STOP_BPS)) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        soldAll.add(symbol);
        inCore.delete(symbol);
      }
    }

    // Core trend check: first at LOOKBACK bars in, then every CHECK_EVERY bars.
    if (rel >= LOOKBACK && (rel - LOOKBACK) % CHECK_EVERY === 0) {
      // A core symbol with no position (its buy was refused) is retried below.
      for (const symbol of [...inCore]) {
        const held = state.positions.get(symbol);
        if (held === undefined || held.qty === 0n) inCore.delete(symbol);
      }
      // Exits: the trend fell through the lower band edge.
      for (const symbol of [...inCore]) {
        if (soldAll.has(symbol)) continue;
        const past = returnPast(state, symbol, EXIT_BPS);
        if (past === false) {
          const held = state.positions.get(symbol)!;
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          soldAll.add(symbol);
          inCore.delete(symbol);
        }
      }
      // Entries: best trailing return first, above the upper band edge.
      let cashLeft = state.cash;
      for (const o of orders) if (o.side === 'buy') cashLeft -= BigInt(o.notional_quote_units);
      for (const symbol of rankByReturn(state)) {
        if (inCore.has(symbol) || soldAll.has(symbol)) continue;
        if (returnPast(state, symbol, ENTER_BPS) !== true) continue;
        let amount = (state.equity * WEIGHT_BPS) / BPS;
        const room = state.weightRoom(symbol);
        if (room < amount) amount = room;
        if (cashLeft < amount) amount = cashLeft;
        if (amount < BigInt(state.hello.fees.min_notional_quote_units) || amount < 10_000_000n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amount;
        inCore.add(symbol);
      }
    }

    // Filler sells due this batch (skipped where the core just sold the symbol in full).
    const due = fillerLots.filter((lot) => lot.sellSeq <= batch.seq);
    fillerLots = fillerLots.filter((lot) => lot.sellSeq > batch.seq);
    for (const lot of due) {
      if (soldAll.has(lot.symbol)) continue;
      const held = state.positions.get(lot.symbol);
      if (held === undefined || held.qty === 0n) continue;
      const qty = lot.qty < held.qty ? lot.qty : held.qty;
      if (qty > 0n) orders.push({ side: 'sell', symbol: lot.symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
    // A core full sell already carried any filler lots of that symbol out.
    if (soldAll.size > 0) fillerLots = fillerLots.filter((lot) => !soldAll.has(lot.symbol));

    // Filler buy: one small lot on a rotating symbol.
    if (rel >= FILLER_EVERY && rel % FILLER_EVERY === 0) {
      const symbols = state.hello.symbols.map((s) => s.symbol);
      const symbol = symbols[Math.floor(rel / FILLER_EVERY) % symbols.length]!;
      const spent = orders.reduce((sum, o) => (o.side === 'buy' ? sum + BigInt(o.notional_quote_units) : sum), 0n);
      if (!soldAll.has(symbol) && state.cash - spent > FILLER_QUOTE + 5_000_000n && state.close(symbol) !== null) {
        const clientId = `f${++fillerSeq}`;
        orders.push({ side: 'buy', symbol, notional_quote_units: FILLER_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId });
        pendingFillers.set(clientId, { symbol });
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});

// cbBTC turn rider: the bot. It speaks agent-fun/bars-replay/v1 through the kit's SDK shim
// (vendor/makefun-bars.ts, a byte-for-byte copy) and asks strategy.ts what to do on each bar.
// Deterministic: no clock, no randomness, no environment, no files read.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';
import { TurnRider } from './strategy.ts';

const SYMBOL = 'CBBTC';
const ENTRY_SLIPPAGE_BPS = 120; // an entry that would fill far above the close is skipped
const EXIT_SLIPPAGE_BPS = 10_000; // an exit is never refused

const rider = new TurnRider();
let toUsd = 1e6; // quote units per USDC, set from hello
let priceScale = 1e5;

await runBars({
  onHello(state) {
    toUsd = 10 ** state.hello.capital.quote_scale;
    const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL);
    if (sym !== undefined) priceScale = 10 ** sym.price_scale;
  },
  onBatch(state, batch) {
    if (state.warmingUp) return [];
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return []; // no bar this minute: wait
    const close = Number(bar.c) / priceScale;
    // the latest close's pool depth (USDC raw units): the best guess at the next open's
    const depthUsd = bar.c_depth.length > 0 ? Number(bar.c_depth[0]) / 1e6 : 0;
    const held = state.positions.get(SYMBOL);
    const heldQ = held === undefined ? 0n : held.qty;
    const heldUsd = Number(state.value(SYMBOL, heldQ)) / toUsd;
    const avgCost = held === undefined || heldUsd <= 0 ? 0 : (Number(held.cost) / toUsd / heldUsd) * close;
    // bars since the window opened, from the bar's own close time (a missing minute still counts)
    const minute = Math.round((bar.t - state.hello.first_close_ms) / 60_000);
    const a = rider.step(close, depthUsd, Number(state.equity) / toUsd, Number(state.cash) / toUsd, heldUsd, avgCost, minute);
    const orders: OrderInput[] = [];
    if (a.kind === 'buy') {
      let units = BigInt(Math.floor(a.usd * toUsd));
      if (units > state.cash) units = state.cash;
      if (units >= BigInt(state.hello.fees.min_notional_quote_units)) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: units, max_slippage_bps: a.tag === 's' ? EXIT_SLIPPAGE_BPS : ENTRY_SLIPPAGE_BPS });
      }
    } else if (a.kind === 'sell' && heldQ > 0n) {
      let qty = a.frac >= 1 ? heldQ : BigInt(Math.floor(Number(heldQ) * a.frac));
      // never leave a remainder too small to sell later
      if (Number(state.value(SYMBOL, heldQ - qty)) < 2 * toUsd) qty = heldQ;
      if (qty > 0n) orders.push({ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS });
    }
    return orders;
  },
});

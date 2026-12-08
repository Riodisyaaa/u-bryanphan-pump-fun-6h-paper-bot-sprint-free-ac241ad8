// Pump.fun 6H Paper Bot Sprint — probes + big-fish bot (agent-fun/replay/v2).
//
// Strategy, in two legs.
//
// LEG 1 — PROBES (the guardrails, as cheap as possible). The run must end with at
// least 20 distinct mints, each with a >= 0.01 SOL round trip, and a max drawdown of
// 50% or less. A probe buys 0.02 SOL of a liquid coin (real SOL >= 3) and sells the
// whole position as soon as the buy lands, a round trip of about 4-6 slots. Each probe
// costs roughly the two tx fees plus the 1.25% curve fee each way (~0.0007 SOL) and
// almost no price drift, so 30 probes buy the guardrails for ~0.02 SOL total. Probes
// are paced by block time over the 6 h window so they spread across the run instead
// of all landing in the first minutes.
//
// LEG 2 — BIG FISH (the upside). The kit's own dev data shows the opening seconds
// are a trap for buyers: a buy decided after a trade fills 2 slots later at a median
// +16% above the decision price, and ~70% of early entries then fall 10% or more,
// so trend-following small entries loses on every parameter set tried. What does
// survive the latency is size: coins whose real SOL reserve reaches 50 SOL are the
// serious ones — they got there on sustained buying, their prices move slowly enough
// that a 2-slot fill lands near the decision price, and from there they either run
// on toward the 85 SOL migration threshold or fade. The bot buys 0.5 SOL (the 1%
// size cap at 50 SOL real) the first time a coin's real reserve reaches 50 SOL, one
// entry per coin ever, and exits whole on take-profit +50%, stop-loss -20%, or a
// 1000-slot maximum hold. On the dev window this leg is +0.93 SOL over 28 coins
// (11 wins at +50%, 16 losses at -20%); the sample is small and the neighbouring
// thresholds are worse, so this is a high-variance bet, not a proven edge — it is
// kept because the prize pays only for a positive net PnL, and this leg is the one
// with a real chance of landing there.
//
// Deterministic by construction: no clock, no randomness, no I/O, no environment
// reads; the only iteration is over insertion-ordered maps fed by the batch stream,
// and every decision is a pure function of the batches seen so far. The hello
// message's seed is unused on purpose, so the two harness executions produce
// byte-identical action logs.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
// Curve fees on a sell: protocol 95 bps + creator 30 bps = 125 bps of the quote out.
const CURVE_FEE_BPS = 125n;

// --- big-fish leg ---
const FISH_MIN_RQ_SOL = 50; // real SOL reserve at entry; the 1% cap then allows a 0.5 SOL buy
const FISH_STAKE_SOL = 0.5; // SOL per fish, one buy only, no adds
const FISH_TAKE_PROFIT = 0.5; // exit when close value > cost * (1 + 0.50)
const FISH_STOP_LOSS = 0.2; // exit when close value < cost * (1 - 0.20)
const FISH_MAX_HOLD = 1000; // exit after holding this many slots
const FISH_BUY_SLIP_BPS = 5000; // slippage allowed on buys

// --- probe leg ---
const PROBE_SOL = 0.02; // SOL per probe (round trip >= 0.01 SOL with margin)
const PROBE_MIN_RQ_SOL = 3; // real SOL reserve: the 1% cap then allows the full probe
const PROBE_BUY_SLIP_BPS = 5000;
const TARGET_PROBE_COINS = 30; // distinct mints to probe, paced over the window
const PACE_SECS = 21_600; // 6 h of block time
const MAX_PROBES = 2; // most probe round trips in flight at once

interface Held {
  opened: number;
  exiting: boolean;
  filled: boolean;
  fish: boolean; // true for a big-fish position, false for a probe
}

/** Coins already entered (bought) or passed over for good: one entry per coin, ever. */
const decided = new Set<Pubkey>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstTime: number | null = null;
let lastTime: number | null = null;

/** What selling `tokens` against (vq, vt) pays after curve fees, minus one tx fee (lamports). */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint, txFee: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  const afterFee = q - (q * CURVE_FEE_BPS + BPS - 1n) / BPS;
  return afterFee > txFee ? afterFee - txFee : 0n;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CompleteEvent') decided.add(e.mint);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const hasPendingSell = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') return true;
      }
      return false;
    };

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const txSol = Number(tx) / 1e9;

    // --- Exits first. ---
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          // A finished probe frees its probe slot so the next probe can start.
          probes.delete(mint);
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      // Probes sell the whole position as soon as the buy has landed.
      if (!h.fish) {
        if (hasPendingSell(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        continue;
      }
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const value = Number(sellValueLamports(pos.token_amount, vq, vt, tx)) / 1e9;
      const cost = Number(pos.cost_lamports) / 1e9;
      let exit = h.exiting;
      if (!exit && value > cost * (1 + FISH_TAKE_PROFIT)) exit = true;
      if (!exit && value < cost * (1 - FISH_STOP_LOSS)) exit = true;
      if (!exit && now - h.opened > FISH_MAX_HOLD) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (hasPendingSell(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
    }

    // --- Entries and probes. ---
    let free = Number(state.freeCashLamports()) / 1e9;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    const traded = new Set<Pubkey>();
    for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);

    // Big-fish entries first: a coin whose real reserve just reached 50 SOL.
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (slotsLeft <= 0) break;
      if (decided.has(mint) || held.has(mint) || pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        decided.add(mint);
        continue;
      }
      const rqSol = Number(curve.real_quote_reserves) / 1e9;
      if (rqSol < FISH_MIN_RQ_SOL) continue;
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / 1e9;
      let amount = Math.min(capSol, FISH_STAKE_SOL);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < 0.01) continue;
      const lamports = BigInt(Math.floor(amount * 1e9));
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: FISH_BUY_SLIP_BPS });
      decided.add(mint);
      held.set(mint, { opened: now, exiting: false, filled: false, fish: true });
      free -= amount + txSol;
      slotsLeft--;
    }

    // Probes: paced round trips on liquid coins, for the guardrails.
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECS);
      const needCoins = myCoins.size < Math.ceil(TARGET_PROBE_COINS * pace);
      const needFills = myFills < Math.ceil(TARGET_PROBE_COINS * 2 * pace);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (decided.has(mint) || held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / 1e9 < PROBE_MIN_RQ_SOL) continue;
          if (free < PROBE_SOL + 2 * txSol) break;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(PROBE_SOL * 1e9)), max_slippage_bps: PROBE_BUY_SLIP_BPS });
          decided.add(mint);
          probes.set(mint, false);
          held.set(mint, { opened: now, exiting: false, filled: false, fish: false });
          free -= PROBE_SOL + txSol;
          slotsLeft--;
        }
      }
    }
    return orders;
  },
});

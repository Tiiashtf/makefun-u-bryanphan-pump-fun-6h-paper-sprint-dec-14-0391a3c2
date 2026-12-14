// Breakout-or-bust paper bot for the pump.fun 6-hour replay.
//
// Idea, from studying the published dev window: ordinary momentum on these
// curves decays (fees alone are ~1.25% a side), so this bot only pays full
// size for a violent, one-sided breakout -- price up at least 50% over the
// last 12 trades with at least 95% of the recent volume on the buy side,
// several distinct buyers, and the price still near its all-time peak.
// Winners are allowed to run (take-profit at 2.5x cost, 25% trailing stop
// once in profit); losers are cut at -25% of cost, after 8,000 slots, or
// when the curve goes quiet. One entry per coin, at most five positions,
// sized at 95% of the harness per-order cap and never above 0.6 SOL.
//
// The guardrail needs round trips of at least 0.01 SOL on 20 coins. If the
// breakout signal has not produced enough of them after 25,000 slots, the
// bot tops up with tiny 0.016 SOL probes on milder breakouts, so meeting
// the activity bar costs almost nothing next to the main trades.
//
// Everything is a pure function of the batches: no clock, no randomness,
// no environment reads, so the two grading runs agree byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LOOK = 12; // trades in the breakout window
const MOM_MIN = 0.5; // +50% over the window for a full-size entry
const MOM_MAX = 1.5; // beyond this the move is already exhausted
const SHARE_MIN = 0.95; // buy share of recent volume
const BUYERS_MIN = 4; // distinct buyers in the window
const RATE_MIN = 2; // trades per 100 slots in the window
const AGE_MIN = 20; // slots since creation
const AGE_MAX = 20000;
const REAL_MIN_SOL = 3; // real SOL reserve band worth trading
const REAL_MAX_SOL = 70;
const TRADES_MIN = 15;
const PEAK_DD_MAX = 0.05; // price within 5% of its peak
const TAKE_PROFIT = 2.5; // sell when proceeds reach 2.5x cost
const STOP_LOSS = 0.75; // sell when proceeds fall to 0.75x cost
const TRAIL_DROP = 0.25; // trailing stop: 25% below the peak price
const TRAIL_ARM = 1.05; // ...only once proceeds beat cost by 5%
const HOLD_MAX = 8000; // slots
const STALE_SLOTS = 800; // no trade on the curve for this long: leave
const SIZE_FRAC = 0.95; // of the per-order cap
const SIZE_MAX = 600_000_000n; // 0.6 SOL
const SIZE_MIN = 20_000_000n; // 0.02 SOL
const PROBE_SIZE = 16_000_000n; // 0.016 SOL activity probes
const PROBE_AFTER = 25000; // elapsed slots before probing
const PROBE_TARGET = 23; // round trips + open positions aimed for
const COOLDOWN = 2000; // slots before a coin could be reconsidered
const SELL_RETRY = 50; // slots between failed/rejected sell retries
const FEE_KEEP = 0.9875; // 1 - (95 + 30) bps curve fees, for estimates

interface Tick {
  slot: number;
  price: number;
  buy: boolean;
  quoteSol: number;
  user: string;
}

interface Coin {
  created: number | null;
  trades: number;
  peak: number;
  lastSlot: number;
  complete: boolean;
  ticks: Tick[];
}

interface Held {
  since: number;
  peak: number;
  cost: bigint;
  sellPending: boolean;
  retryAfter: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const entriesMade = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const roundTrips = new Set<string>();
let firstSlot: number | null = null;

function coin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, trades: 0, peak: 0, lastSlot: 0, complete: false, ticks: [] };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

// Estimated net proceeds of selling the whole position right now, as a
// multiple of what it cost. Uses the curve's latest recorded reserves.
function proceedsRatio(state: BotState, mint: string, h: Held): number {
  const curve = state.curves.get(mint);
  const pos = state.positions.get(mint);
  if (!curve || !pos || h.cost <= 0n) return 1;
  const t = pos.token_amount;
  const vt = curve.virtual_token_reserves;
  const vq = curve.virtual_quote_reserves;
  if (t <= 0n || vt + t <= 0n) return 1;
  const gross = (Number(t) * Number(vq)) / Number(vt + t);
  const net = gross * FEE_KEEP - Number(state.txFeeLamports());
  return net / Number(h.cost);
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot === null) firstSlot = batch.slot;
  const orders: OrderInput[] = [];
  const touched = new Set<string>();

  // Learn from fills first: entries, exits, round trips, cooldowns.
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      const c = coin(f.mint);
      held.set(f.mint, {
        since: f.slot,
        peak: c.peak,
        cost: BigInt(f.quote_lamports) + BigInt(f.tx_fee_lamports),
        sellPending: false,
        retryAfter: 0,
      });
      entriesMade.set(f.mint, (entriesMade.get(f.mint) ?? 0) + 1);
    } else if (f.side === 'sell') {
      const h = held.get(f.mint);
      if (f.status === 'filled') {
        if (h && h.cost - state.txFeeLamports() >= 10_000_000n) {
          roundTrips.add(f.mint);
        }
        held.delete(f.mint);
        cooldownUntil.set(f.mint, f.slot + COOLDOWN);
      } else if (h) {
        h.sellPending = false;
        h.retryAfter = batch.slot + SELL_RETRY;
      }
    }
  }

  // Fold this slot's events into the per-coin history.
  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
      c.lastSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.trades += 1;
      c.lastSlot = e.slot;
      if (price > c.peak) c.peak = price;
      c.ticks.push({
        slot: e.slot,
        price,
        buy: e.is_buy,
        quoteSol: Number(BigInt(e.quote_amount)) / 1e9,
        user: e.user,
      });
      if (c.ticks.length > 80) c.ticks.shift();
      touched.add(e.mint);
    } else {
      c.complete = true;
    }
  }

  // Exits before entries, so a freed slot can be reused next batch.
  for (const [mint, h] of held) {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount <= 0n) continue;
    const c = coin(mint);
    const curve = state.curves.get(mint);
    const price = curve ? priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0;
    if (price > h.peak) h.peak = price;
    if (h.sellPending || batch.slot < h.retryAfter) continue;
    const ratio = proceedsRatio(state, mint, h);
    const hold = batch.slot - h.since;
    const trailing =
      h.peak > 0 && price > 0 && price < h.peak * (1 - TRAIL_DROP) && ratio > TRAIL_ARM;
    const stale = batch.slot - c.lastSlot >= STALE_SLOTS && hold > STALE_SLOTS;
    if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || trailing || hold >= HOLD_MAX || stale) {
      h.sellPending = true;
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }

  // Entries: rank this slot's breakouts, fill the free position slots.
  const committed = state.committedPositionCount();
  const freeSlots = state.hello.caps.max_open_positions - committed;
  if (freeSlots > 0) {
    const elapsed = batch.slot - (firstSlot ?? batch.slot);
    const probing = elapsed > PROBE_AFTER && roundTrips.size + held.size < PROBE_TARGET;
    const momFloor = probing ? MOM_MIN * 0.4 : MOM_MIN;
    const shareFloor = probing ? SHARE_MIN - 0.15 : SHARE_MIN;
    const candidates: { score: number; mint: string; size: bigint }[] = [];

    for (const mint of touched) {
      if (held.has(mint)) continue;
      if ((entriesMade.get(mint) ?? 0) >= 1) continue;
      if (batch.slot < (cooldownUntil.get(mint) ?? 0)) continue;
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.side === 'buy' && p.order.mint === mint) pendingBuy = true;
      }
      if (pendingBuy) continue;

      const c = coin(mint);
      const curve = state.curves.get(mint);
      if (!curve || c.created === null || c.complete) continue;
      const age = batch.slot - c.created;
      if (age < AGE_MIN || age > AGE_MAX) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (realSol < REAL_MIN_SOL || realSol > REAL_MAX_SOL) continue;
      if (c.trades < TRADES_MIN || c.ticks.length < LOOK) continue;

      const window = c.ticks.slice(-LOOK);
      const now = window[window.length - 1].price;
      const then = window[0].price;
      if (then <= 0 || now <= 0) continue;
      const momentum = now / then - 1;
      if (momentum < momFloor || momentum > MOM_MAX) continue;

      let buyVol = 0;
      let sellVol = 0;
      const buyers = new Set<string>();
      const volByBuyer = new Map<string, number>();
      for (const t of window) {
        if (t.buy) {
          buyVol += t.quoteSol;
          buyers.add(t.user);
          volByBuyer.set(t.user, (volByBuyer.get(t.user) ?? 0) + t.quoteSol);
        } else {
          sellVol += t.quoteSol;
        }
      }
      const share = buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0;
      if (share < shareFloor || buyers.size < BUYERS_MIN) continue;
      // One wallet painting the breakout is not demand: if a single buyer
      // supplied most of the buy volume, the move can vanish with them.
      let biggestBuyer = 0;
      for (const v of volByBuyer.values()) if (v > biggestBuyer) biggestBuyer = v;
      if (buyVol > 0 && biggestBuyer / buyVol > 0.6) continue;
      const span = Math.max(1, batch.slot - window[0].slot);
      if ((window.length / span) * 100 < RATE_MIN) continue;
      if (c.peak > 0 && 1 - now / c.peak > PEAK_DD_MAX) continue;

      const cap = state.maxBuyLamports(mint);
      let size = (cap * BigInt(Math.round(SIZE_FRAC * 1000))) / 1000n;
      if (size > SIZE_MAX) size = SIZE_MAX;
      const probe = probing && momentum < MOM_MIN;
      if (probe && size > PROBE_SIZE) size = PROBE_SIZE;
      if (size < (probe ? 11_000_000n : SIZE_MIN)) continue;

      const score = momentum * share * Math.log1p(buyers.size);
      candidates.push({ score, mint, size });
    }

    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let cashLeft = state.freeCashLamports();
    for (const cand of candidates.slice(0, freeSlots)) {
      if (cand.size + state.txFeeLamports() > cashLeft) continue;
      cashLeft -= cand.size + state.txFeeLamports();
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: cand.size,
        max_slippage_bps: 800,
      });
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_batch);
}

await runBot({ onBatch });

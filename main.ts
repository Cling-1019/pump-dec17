// Pump.fun 6H paper bot (Dec 17 round): join only fresh launches
// where the creator staked real money and outsiders followed, take
// profits on a ladder, cut fast on creator dump or drawdown.
// Deterministic: no clock, no randomness, sorted iteration.
import {
  runBot, LAMPORTS_PER_SOL,
  type Batch, type BotState, type OrderInput,
} from './vendor/makefun-bot.ts';

const TICKET = LAMPORTS_PER_SOL / 25n;       // 0.04 SOL
const MIN_TICKET = LAMPORTS_PER_SOL / 50n;
const MAX_AGE = 6;                            // slots after create
const CREATOR_MIN = LAMPORTS_PER_SOL / 2n;
const CREATOR_MAX = LAMPORTS_PER_SOL * 6n;
const OUTSIDER_MIN = LAMPORTS_PER_SOL / 8n;
const MAX_CONCURRENT = 6;
const HARD_STOP = 900;                        // slots held at most
const STAGNANT = 240;
const STOP_BPS = 5500n;                       // -45%
const LADDER: Array<[bigint, bigint]> = [
  [15000n, 5000n], [24000n, 5000n], [38000n, 10000n],
];

interface Watch {
  slot: number; creator: string; creatorBought: bigint;
  creatorSold: boolean; outsiders: Set<string>;
  outsiderBought: bigint; tried: boolean;
}
interface Held { since: number; rung: number; peakBps: bigint }

const watching = new Map<string, Watch>();
const held = new Map<string, Held>();

function valueOf(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0n;
  const vq = curve.virtual_quote_reserves, vt = curve.virtual_token_reserves;
  return vq > 0n && vt > 0n ? (vq * tokens) / (vt + tokens) : 0n;
}

function observe(batch: Batch): void {
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!watching.has(e.mint)) watching.set(e.mint, {
        slot: e.slot, creator: e.creator, creatorBought: 0n,
        creatorSold: false, outsiders: new Set(), outsiderBought: 0n,
        tried: false,
      });
    } else if (e.event === 'TradeEvent') {
      const w = watching.get(e.mint);
      if (!w) continue;
      const amt = BigInt(e.quote_amount) > 0n
        ? BigInt(e.quote_amount) : BigInt(e.sol_amount);
      if (e.user === w.creator) {
        if (e.is_buy) w.creatorBought += amt; else w.creatorSold = true;
      } else if (e.is_buy) {
        w.outsiders.add(e.user);
        w.outsiderBought += amt;
      }
    }
  }
}

function exits(state: BotState, batch: Batch,
               pending: Map<string, Set<string>>): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const mint of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(mint);
    if (!pos || pos.token_amount <= 0n || pending.get(mint)?.has('sell')) continue;
    let meta = held.get(mint);
    if (!meta) { meta = { since: batch.slot, rung: 0, peakBps: 0n }; held.set(mint, meta); }
    const age = batch.slot - meta.since;
    const value = valueOf(state, mint, pos.token_amount);
    const bps = pos.cost_lamports > 0n ? (value * 10000n) / pos.cost_lamports : 0n;
    if (bps > meta.peakBps) meta.peakBps = bps;
    const dumped = watching.get(mint)?.creatorSold === true;
    const trailed = meta.peakBps >= 15000n && bps * 100n <= meta.peakBps * 65n;
    if (dumped || trailed || age >= HARD_STOP || bps <= STOP_BPS ||
        (age >= STAGNANT && bps < 10500n)) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount,
                    max_slippage_bps: 3000 });
      continue;
    }
    const rung = LADDER[meta.rung];
    if (rung && bps >= rung[0]) {
      const amount = (pos.token_amount * rung[1]) / 10000n;
      if (amount > 0n) {
        meta.rung += 1;
        orders.push({ side: 'sell', mint, token_amount: amount,
                      max_slippage_bps: 2000 });
      }
    }
  }
  return orders;
}

function entries(state: BotState, batch: Batch,
                 pending: Map<string, Set<string>>,
                 slotsLeft: number): OrderInput[] {
  if (slotsLeft <= 0) return [];
  const room = Math.min(MAX_CONCURRENT, state.hello.caps.max_open_positions)
    - state.committedPositionCount();
  if (room <= 0) return [];
  const cands: Array<{ mint: string; score: bigint; size: bigint }> = [];
  for (const [mint, w] of watching) {
    if (w.tried || w.creatorSold || batch.slot - w.slot > MAX_AGE) continue;
    if (w.creatorBought < CREATOR_MIN || w.creatorBought > CREATOR_MAX) continue;
    if (w.outsiders.size < 1 || w.outsiderBought < OUTSIDER_MIN) continue;
    if (state.positions.has(mint) || pending.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const cap = state.maxBuyLamports(mint);
    const size = cap < TICKET ? cap : TICKET;
    if (size < MIN_TICKET) continue;
    cands.push({ mint, size,
      score: w.outsiderBought + BigInt(w.outsiders.size) * (LAMPORTS_PER_SOL / 20n) });
  }
  cands.sort((a, b) => a.score === b.score
    ? (a.mint < b.mint ? -1 : 1) : a.score > b.score ? -1 : 1);
  const orders: OrderInput[] = [];
  let cash = state.freeCashLamports();
  const fee = state.txFeeLamports();
  for (const c of cands) {
    if (orders.length >= Math.min(3, room, slotsLeft)) break;
    if (cash < c.size + fee) continue;
    const w = watching.get(c.mint);
    if (w) w.tried = true;
    cash -= c.size + fee;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.size,
                  max_slippage_bps: 2500 });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    const pending = new Map<string, Set<string>>();
    for (const p of state.pending.values()) {
      if (!pending.has(p.order.mint)) pending.set(p.order.mint, new Set());
      pending.get(p.order.mint)!.add(p.order.side);
    }
    const out = exits(state, batch, pending);
    const cap = state.hello.caps.max_orders_per_batch;
    const inn = entries(state, batch, pending, cap - out.length);
    for (const [mint, w] of watching) {
      if (!state.positions.has(mint) && batch.slot - w.slot > MAX_AGE + 20) {
        watching.delete(mint);
      }
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint)) held.delete(mint);
    }
    return [...out, ...inn].slice(0, cap);
  },
});

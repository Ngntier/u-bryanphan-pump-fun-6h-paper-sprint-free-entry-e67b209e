// Ladder-climber: a deterministic paper-trading bot for agent-fun/replay/v2.
//
// Idea: on pump.fun most newborn coins die, and chasing every spike pays the
// fee toll to the curve. This bot waits for one specific proof of paid-for,
// broad demand — a coin freshly crossing 10 SOL of real reserve with at least
// eight distinct buyers and little cumulative selling — buys once per coin at
// the harness cap of 1% of that reserve, and otherwise sits in cash. Exits
// are mechanical:
// take profit on a spike, trail a strong peak, cut a loser, and never hold
// long — the curve punishes patience. A fallback mode guarantees the
// 20-coin round-trip guardrail with small quick trades if the ladder has not
// produced enough distinct coins early in the window.
//
// Wire contract: hello arrives first, then one batch per slot; each batch
// carries events, marks, fills and the account, and we answer with orders.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const RUNGS_SOL = [10];
const MAX_TICKET_SOL = 0.11;
const MIN_TICKET_SOL = 0.012;
const TAKE_PROFIT = 1.55; // value/cost ratio that banks the trade
const TRAIL_ARM = 1.35; // peak ratio that arms the trailing exit
const TRAIL_GIVEBACK = 0.88; // exit when price falls to this share of peak
const STOP_LOSS = 0.87; // value/cost ratio that cuts the trade
const MAX_HOLD_SLOTS = 700;
const MAX_ENTRIES_PER_COIN = 1;
const MAX_COIN_AGE_SLOTS = 4000;
const MIN_UNIQUE_BUYERS = 14;
const MIN_TRADES_SEEN = 18;
const MAX_SINGLE_BUY_SHARE = 0.3; // no whale: largest buy vs all buy volume
const MAX_CUMULATIVE_SELL_SHARE = 0.35;
const STALE_SLOTS = 260; // no trades for this long while underwater: leave
const COOLDOWN_SLOTS = 90;
const FLOW_WINDOW_SLOTS = 60;
const GUARDRAIL_COINS = 24; // aim a little past the 20-coin minimum
const FALLBACK_AFTER_SLOTS = 6000;

interface CoinWatch {
  bornSlot: number;
  lastTradeSlot: number;
  realSol: number;
  peakRealSol: number;
  price: number;
  rungsUsed: Set<number>;
  entriesUsed: number;
  buyers: Set<string>;
  cumBuySol: number;
  cumSellSol: number;
  largestBuySol: number;
  tradesSeen: number;
  crossedRung: number; // highest rung crossed upward in crossedSlot, else -1
  crossedSlot: number;
  firstCrossSlot: number; // slot of the first-ever upward rung crossing
  cooldownUntil: number;
  flow: { slot: number; buySol: number; sellSol: number }[];
  reserveTrail: { slot: number; realSol: number }[];
}

interface OpenTrade {
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number;
  fallback: boolean;
}

const watches = new Map<string, CoinWatch>();
const openTrades = new Map<string, OpenTrade>();
const boughtEnough = new Set<string>(); // mints with a filled buy >= 0.01 SOL
const roundTripped = new Set<string>(); // boughtEnough mints later sold
let firstSlot = -1;
let peakEquitySol = 10;

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watches.get(mint);
  if (!w) {
    w = {
      bornSlot: slot,
      lastTradeSlot: slot,
      realSol: 0,
      peakRealSol: 0,
      price: 0,
      rungsUsed: new Set(),
      entriesUsed: 0,
      buyers: new Set(),
      cumBuySol: 0,
      cumSellSol: 0,
      largestBuySol: 0,
      tradesSeen: 0,
      crossedRung: -1,
      crossedSlot: -1,
      firstCrossSlot: -1,
      cooldownUntil: 0,
      flow: [],
      reserveTrail: [],
    };
    watches.set(mint, w);
  }
  return w;
}

function absorbBatch(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    const quoteSol = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
    if (fill.side === 'buy' && quoteSol >= 0.01) boughtEnough.add(fill.mint);
    if (fill.side === 'sell' && boughtEnough.has(fill.mint)) roundTripped.add(fill.mint);
    if (fill.side === 'sell') openTrades.delete(fill.mint);
  }
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const w = watchFor(ev.mint, ev.slot);
      w.bornSlot = ev.slot;
    } else if (ev.event === 'TradeEvent') {
      const w = watchFor(ev.mint, ev.slot);
      const realSol = Number(BigInt(ev.real_quote_reserves)) / LAMPORTS;
      // A rung only counts the slot it is freshly crossed upward; buying a
      // stale crossing later means buying somebody else's exit.
      for (let i = 0; i < RUNGS_SOL.length; i++) {
        if (w.realSol < RUNGS_SOL[i] && realSol >= RUNGS_SOL[i]) {
          w.crossedRung = i;
          w.crossedSlot = ev.slot;
          if (w.firstCrossSlot < 0) w.firstCrossSlot = ev.slot;
        }
      }
      w.realSol = realSol;
      w.peakRealSol = Math.max(w.peakRealSol, realSol);
      w.lastTradeSlot = ev.slot;
      const vt = Number(BigInt(ev.virtual_token_reserves));
      if (vt > 0) w.price = Number(BigInt(ev.virtual_quote_reserves)) / vt;
      const amt = Number(BigInt(ev.quote_amount)) / LAMPORTS;
      w.tradesSeen++;
      if (ev.is_buy) {
        w.buyers.add(ev.user);
        w.cumBuySol += amt;
        w.largestBuySol = Math.max(w.largestBuySol, amt);
      } else {
        w.cumSellSol += amt;
      }
      w.flow.push({ slot: ev.slot, buySol: ev.is_buy ? amt : 0, sellSol: ev.is_buy ? 0 : amt });
      w.reserveTrail.push({ slot: ev.slot, realSol });
      const cutoff = ev.slot - 400;
      while (w.flow.length > 0 && w.flow[0].slot < cutoff) w.flow.shift();
      while (w.reserveTrail.length > 0 && w.reserveTrail[0].slot < cutoff) w.reserveTrail.shift();
      if (w.flow.length > 400) w.flow.splice(0, w.flow.length - 400);
      if (w.reserveTrail.length > 400) w.reserveTrail.splice(0, w.reserveTrail.length - 400);
    }
  }
}

function buyShare(w: CoinWatch, slot: number): number {
  let buy = 0;
  let sell = 0;
  for (const f of w.flow) {
    if (f.slot >= slot - FLOW_WINDOW_SLOTS) {
      buy += f.buySol;
      sell += f.sellSol;
    }
  }
  const total = buy + sell;
  return total <= 0 ? 0.5 : buy / total;
}

function reserveVelocity(w: CoinWatch, slot: number): number {
  // Fractional reserve growth over roughly the last FLOW_WINDOW_SLOTS slots.
  let past: number | null = null;
  for (const p of w.reserveTrail) {
    if (p.slot >= slot - FLOW_WINDOW_SLOTS) {
      past = p.realSol;
      break;
    }
  }
  if (past === null || past <= 0.2) return 0;
  return (w.realSol - past) / past;
}

function equitySol(state: BotState): number {
  let total = Number(state.cash) / LAMPORTS;
  for (const [mint, holding] of state.positions) {
    const w = watches.get(mint);
    if (w && w.price > 0) total += (Number(holding.token_amount) * w.price) / LAMPORTS;
    else total += Number(holding.cost_lamports) / LAMPORTS;
  }
  return total;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  absorbBatch(batch);
  const orders: OrderInput[] = [];
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const pendingMints = new Set<string>();
  const pendingSells = new Set<string>();
  for (const p of state.pending.values()) {
    pendingMints.add(p.order.mint);
    if (p.order.side === 'sell') pendingSells.add(p.order.mint);
  }

  // ---- exits first: free the five position slots for fresher coins ----
  for (const [mint, holding] of state.positions) {
    if (orders.length >= maxOrders) break;
    if (pendingSells.has(mint)) continue;
    const w = watches.get(mint);
    const trade = openTrades.get(mint) ?? {
      entrySlot: slot,
      entryRealSol: w?.realSol ?? 0,
      peakRatio: 1,
      fallback: false,
    };
    openTrades.set(mint, trade);
    const cost = Number(holding.cost_lamports);
    const value = w && w.price > 0 ? Number(holding.token_amount) * w.price : cost;
    const ratio = cost > 0 ? value / cost : 1;
    trade.peakRatio = Math.max(trade.peakRatio, ratio);
    const heldSlots = slot - trade.entrySlot;
    const holdLimit = trade.fallback ? 90 : MAX_HOLD_SLOTS;
    const reserveCollapsed =
      trade.entryRealSol > 0 && w !== undefined && w.realSol < 0.45 * trade.entryRealSol;
    const stale = w !== undefined && slot - w.lastTradeSlot > STALE_SLOTS && ratio < 1;
    const shouldExit =
      (trade.fallback && (ratio >= 1.12 || ratio <= 0.92)) ||
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (trade.peakRatio >= TRAIL_ARM && ratio <= trade.peakRatio * TRAIL_GIVEBACK) ||
      heldSlots >= holdLimit ||
      reserveCollapsed ||
      stale;
    if (shouldExit && holding.token_amount > 0n) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 4000,
      });
      if (w) w.cooldownUntil = slot + COOLDOWN_SLOTS;
    }
  }

  // ---- entries ----
  const equity = equitySol(state);
  peakEquitySol = Math.max(peakEquitySol, equity);
  const drawdown = peakEquitySol > 0 ? 1 - equity / peakEquitySol : 0;
  const elapsed = slot - firstSlot;
  const guardrailShort =
    elapsed > FALLBACK_AFTER_SLOTS && roundTripped.size + state.positions.size < GUARDRAIL_COINS;
  const freeSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
  if (freeSlots <= 0 || drawdown > 0.35) return orders;

  interface Candidate {
    mint: string;
    score: number;
    ticketSol: number;
    rung: number;
    fallback: boolean;
  }
  const candidates: Candidate[] = [];
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;

  for (const [mint, w] of watches) {
    if (state.positions.has(mint) || pendingMints.has(mint)) continue;
    if (slot < w.cooldownUntil) continue;
    if (slot - w.lastTradeSlot > 25) continue; // must be actively trading now
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    if (capSol < MIN_TICKET_SOL) continue;

    // Only a rung crossed upward in this very slot, on a young coin we have
    // not already climbed twice, is a buy signal.
    let rung = -1;
    if (
      w.crossedSlot === slot &&
      w.firstCrossSlot === slot && // re-crossings after a dip are not fresh proof
      w.entriesUsed < MAX_ENTRIES_PER_COIN &&
      slot - w.bornSlot <= MAX_COIN_AGE_SLOTS
    ) {
      for (let i = 0; i <= w.crossedRung; i++) {
        if (!w.rungsUsed.has(i)) rung = i;
      }
    }
    const share = buyShare(w, slot);
    const velocity = reserveVelocity(w, slot);
    const cumSellShare = w.cumSellSol / Math.max(w.cumBuySol + w.cumSellSol, 1e-9);
    // Selectivity is the strategy: broad organic buying (many distinct
    // buyers, little cumulative selling) or no trade at all. Chasing every
    // spike pays the 1.25%-per-side fee toll to the curve.
    if (
      rung >= 0 &&
      share >= 0.55 &&
      velocity > 0 &&
      w.buyers.size >= MIN_UNIQUE_BUYERS &&
      w.tradesSeen >= MIN_TRADES_SEEN &&
      w.largestBuySol <= MAX_SINGLE_BUY_SHARE * Math.max(w.cumBuySol, 1e-9) &&
      cumSellShare <= MAX_CUMULATIVE_SELL_SHARE &&
      equity > 9.2
    ) {
      const brake = equity < 9.6 ? 0.5 : 1; // halve size after a rough start
      const ticket = Math.min(capSol * 0.98, MAX_TICKET_SOL, freeCashSol - 0.05) * brake;
      if (ticket >= MIN_TICKET_SOL) {
        candidates.push({
          mint,
          score: Math.min(w.buyers.size, 40) + share * 4 - Math.min(velocity, 2),
          ticketSol: ticket,
          rung,
          fallback: false,
        });
        continue;
      }
    }
    // Guardrail fallback: a small, quick round trip on any live coin we have
    // not already counted, purely to secure breadth.
    if (
      guardrailShort &&
      !roundTripped.has(mint) &&
      !boughtEnough.has(mint) &&
      w.realSol >= 12 &&
      share >= 0.4
    ) {
      const ticket = Math.min(capSol * 0.98, 0.02, freeCashSol - 0.05);
      if (ticket >= MIN_TICKET_SOL) {
        candidates.push({ mint, score: -10 + share, ticketSol: ticket, rung: -1, fallback: true });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  let slotsLeft = freeSlots;
  for (const c of candidates) {
    if (slotsLeft <= 0 || orders.length >= maxOrders) break;
    const lamports = BigInt(Math.floor(c.ticketSol * LAMPORTS));
    if (lamports < BigInt(Math.floor(MIN_TICKET_SOL * LAMPORTS))) continue;
    // Tight buy slippage: if the price ran away during the 2-slot latency,
    // the order rejects instead of filling at the top of the spike.
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: 350 });
    const w = watches.get(c.mint);
    if (w) w.entriesUsed++;
    if (w && c.rung >= 0) {
      // Mark this and every lower rung as spent: we only climb, never re-buy
      // the same level of proof twice.
      for (let i = 0; i <= c.rung; i++) w.rungsUsed.add(i);
    }
    openTrades.set(c.mint, {
      entrySlot: slot,
      entryRealSol: w?.realSol ?? 0,
      peakRatio: 1,
      fallback: c.fallback,
    });
    slotsLeft--;
  }
  return orders;
}

await runBot({
  onHello(_state) {
    // hello tells us caps, fees and capital; the ladder parameters above are
    // already sized for the 10 SOL / 5-position shape it describes.
  },
  onBatch(state, batch) {
    return decide(state, batch);
  },
});

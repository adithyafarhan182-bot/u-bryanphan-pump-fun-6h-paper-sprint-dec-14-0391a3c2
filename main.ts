// Pump.fun 6H paper sprint bot (agent-fun/replay/v2).
//
// Protocol recap: the harness sends one `hello` line, then `batch` lines
// (each with a slot, events, marks, fills and the account), and this bot
// answers every batch with exactly one reply echoing the batch seq and
// carrying its orders. Orders fill a few slots later (latency), so the
// bot never assumes an order it sent is already a position.
//
// Strategy: buy the first real demand on a brand-new coin, nothing else.
// Chasing momentum on coins that already ran loses to fees and latency,
// and dip-buying established coins catches falling knives; the one
// pocket with positive expectancy in replay is the first minutes of a
// coin's life, while its real reserve is still small:
//  - age under ~3 minutes, real reserve roughly 1.2-4 SOL (enough that
//    the 1%-of-reserve order cap still allows a >=0.01 SOL order),
//  - flow over the last 45s at least ~85% buys from several wallets,
//    no single wallet dominating that flow,
//  - the creator has bought a meaningful amount and has not sold yet.
// Size is the harness cap (just under 1% of real reserve), so each bet
// is small; the edge is the right tail, so exits let winners run:
// take-profit at +25%, a wide trailing stop for runners, stop-loss at
// -30% (young coins swing hard; a tight stop just pays fees), and a
// 15-minute time stop. If the strict filter is not producing the 20
// round trips the guardrails need, filters relax in stages as the
// sprint clock runs down rather than forcing trades early.

import { createInterface } from "node:readline";

const LAMPORTS = 1_000_000_000;

// ---- tunables -----------------------------------------------------------
const P = {
  minRealReserveSol: 1.2, // below this the order cap is under 0.01 SOL
  maxRealReserveSol: 4, // the edge lives while the reserve is small
  maxAgeSec: 180, // first minutes of the coin's life only
  flowWindowSec: 45,
  minBuyShare: 0.85, // buy SOL / total SOL in the flow window
  minWindowBuySol: 0.6,
  minWindowBuyers: 4,
  maxSingleBuyShare: 0.45, // one wallet must not be the whole flow
  minCreatorBuySol: 0.3, // creator has skin in the game...
  positionSol: 0.013, // small size: fees/slippage eat young-coin flow, so
  // keep each bet near the 0.01 SOL guardrail minimum and let the
  // pyramid adds (which only fire on proven winners) do the scaling
  reserveFraction: 0.0095, // stay under the 1%-of-real-reserve cap
  minOrderSol: 0.011,
  takeProfit: 0.18,
  trailArm: 0.3, // trailing stop arms after +30%...
  trailGap: 0.14, // ...and exits 14% below the peak mark
  stopLoss: -0.18,
  hardHoldSec: 720, // 12 minutes max; young coins resolve fast
  cooldownSec: 900, // no re-entry into the same mint
  maxEntries: 160,
  lossBudgetSol: 1.2, // stop opening new trades after this much damage
  buySlippageBps: 800,
  sellSlippageBps: 900,
  // Pyramid add: top up a winner once its reserve (and thus the order
  // cap) has grown, at most twice, only while flow stays buy-heavy.
  addMinGain: 0.08,
  addReserveMultiple: 1.8,
  maxAdds: 3,
  // Extra guards added after reviewing the first draft: never buy into a
  // price that is already rolling over, recycle slots stuck in dead flow,
  // and be flat before the 6h window ends so no inventory is left marked
  // at a curve price nobody would actually pay us.
  maxTrendDrop30s: 0.06, // price vs ~30s ago may not be down more than 6%
  deadFlowSec: 90, // no trade for this long while underwater -> exit
  deadFlowMinHoldSec: 180,
  flattenAfterSec: 5 * 3600 + 45 * 60, // start flattening at 5h45m
  noEntryAfterSec: 5 * 3600 + 30 * 60, // no fresh entries after 5h30m
};

type Trade = { t: number; sol: number; buy: boolean; user: string };

type Coin = {
  mint: string;
  creator: string;
  bornAt: number; // seconds, first time we saw it
  price: number; // SOL per token unit (virtual reserves ratio)
  peakPrice: number;
  realReserveSol: number;
  trades: number;
  buyers: Set<string>;
  creatorBuySol: number;
  creatorSold: boolean;
  recent: Trade[]; // last few minutes of flow
  history: { t: number; price: number }[]; // sparse price samples
  lastTradeAt: number;
  complete: boolean;
};

type Position = {
  mint: string;
  entryAt: number;
  entryPrice: number;
  peakGain: number;
  costSol: number;
  entryReserveSol: number;
  adds: number;
};

const coins = new Map<string, Coin>();
const positions = new Map<string, Position>();
const pendingBuy = new Map<string, number>(); // mint -> batch slot sent
const pendingSell = new Map<string, number>();
const cooldownUntil = new Map<string, number>();
const tradedMints = new Set<string>();

let capitalSol = 10;
let maxOpen = 5;
let maxOrdersPerBatch = 16;
let cashSol = 10;
let entriesSent = 0;
let realizedSol = 0;
let orderSeq = 0;
let firstBatchAt = 0;
let nowSec = 0;

function coinFor(mint: string, t: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      creator: "",
      bornAt: t,
      price: 0,
      peakPrice: 0,
      realReserveSol: 0,
      trades: 0,
      buyers: new Set(),
      creatorBuySol: 0,
      creatorSold: false,
      recent: [],
      history: [],
      lastTradeAt: t,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function priceAt(c: Coin, t: number): number {
  // Last sampled price at or before t (0 when we have nothing that old).
  let p = 0;
  for (const h of c.history) {
    if (h.t <= t) p = h.price;
    else break;
  }
  return p;
}

function sample(c: Coin, t: number) {
  const last = c.history[c.history.length - 1];
  if (!last || t - last.t >= 5) {
    c.history.push({ t, price: c.price });
    while (c.history.length > 2 && c.history[0].t < t - 900) c.history.shift();
  } else {
    last.price = c.price;
  }
}

function pruneFlow(c: Coin, t: number) {
  while (c.recent.length && c.recent[0].t < t - 300) c.recent.shift();
}

function flowStats(c: Coin, t: number, windowSec: number) {
  let buySol = 0;
  let sellSol = 0;
  const perBuyer = new Map<string, number>();
  for (const tr of c.recent) {
    if (tr.t < t - windowSec) continue;
    if (tr.buy) {
      buySol += tr.sol;
      perBuyer.set(tr.user, (perBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
  }
  let biggestBuyer = 0;
  for (const v of perBuyer.values()) biggestBuyer = Math.max(biggestBuyer, v);
  return { buySol, sellSol, biggestBuyer, buyers: perBuyer.size };
}

function onCreate(ev: any, t: number) {
  const c = coinFor(ev.mint, t);
  c.creator = ev.creator ?? "";
  c.bornAt = t;
  const vSol = Number(BigInt(ev.virtual_sol_reserves ?? "0")) / LAMPORTS;
  const vTok = Number(BigInt(ev.virtual_token_reserves ?? "0"));
  if (vTok > 0) c.price = vSol / vTok;
  c.peakPrice = Math.max(c.peakPrice, c.price);
  sample(c, t);
}

function onTrade(ev: any, t: number) {
  const c = coinFor(ev.mint, t);
  const sol = Number(BigInt(ev.sol_amount ?? "0")) / LAMPORTS;
  const vSol = Number(BigInt(ev.virtual_sol_reserves ?? "0")) / LAMPORTS;
  const vTok = Number(BigInt(ev.virtual_token_reserves ?? "0"));
  if (vTok > 0 && vSol > 0) c.price = vSol / vTok;
  c.realReserveSol = Number(BigInt(ev.real_sol_reserves ?? "0")) / LAMPORTS;
  c.peakPrice = Math.max(c.peakPrice, c.price);
  c.trades += 1;
  c.lastTradeAt = t;
  if (ev.is_buy) c.buyers.add(ev.user);
  if (c.creator && ev.user === c.creator) {
    if (ev.is_buy) c.creatorBuySol += sol;
    else c.creatorSold = true;
  }
  c.recent.push({ t, sol, buy: !!ev.is_buy, user: ev.user });
  pruneFlow(c, t);
  sample(c, t);
}

function onMark(mark: any, t: number) {
  const c = coinFor(mark.mint, t);
  const vSol = Number(BigInt(mark.virtual_quote_reserves ?? "0")) / LAMPORTS;
  const vTok = Number(BigInt(mark.virtual_token_reserves ?? "0"));
  if (vTok > 0 && vSol > 0) c.price = vSol / vTok;
  c.realReserveSol = Number(BigInt(mark.real_quote_reserves ?? "0")) / LAMPORTS;
  c.peakPrice = Math.max(c.peakPrice, c.price);
  sample(c, t);
}

function relaxStage(t: number): number {
  // The guardrails want round trips on at least 20 coins. The strict
  // filter should get there in a 6h sprint; if the pace says otherwise,
  // loosen in stages instead of missing the bar entirely.
  const elapsed = t - firstBatchAt;
  // Pace-based: we need ~20 round trips in 6h, i.e. ~3.4 coins/hour.
  // Relax as soon as the projected finish falls short, not hours later.
  const projected = elapsed > 0 ? (tradedMints.size / elapsed) * 6 * 3600 : 99;
  if (elapsed > 3600 && projected < 18) return 2;
  if (elapsed > 1800 && projected < 26) return 1;
  return 0;
}

function entryScore(c: Coin, t: number): number {
  // Returns -1 when the coin fails a hard filter, else a ranking score.
  if (c.complete || c.price <= 0) return -1;
  const stage = relaxStage(t);
  const maxAge = stage === 0 ? P.maxAgeSec : stage === 1 ? 420 : 900;
  const maxReserve = stage === 0 ? P.maxRealReserveSol : stage === 1 ? 8 : 14;
  const minBuyShare = stage === 0 ? P.minBuyShare : stage === 1 ? 0.75 : 0.62;
  const minCreatorBuy = stage === 0 ? P.minCreatorBuySol : stage === 1 ? 0.1 : 0;
  const maxDominance = stage === 2 ? 0.6 : P.maxSingleBuyShare;
  const minBuyers = stage === 0 ? P.minWindowBuyers : 3;
  const minWindowBuy = stage === 0 ? P.minWindowBuySol : 0.35;

  const age = t - c.bornAt;
  if (age > maxAge) return -1;
  if (c.realReserveSol < P.minRealReserveSol) return -1;
  if (c.realReserveSol > maxReserve) return -1;
  if (t - c.lastTradeAt > 30) return -1; // flow already died
  if (c.creatorSold) return -1; // creator dumping: never buy
  if (c.creatorBuySol < minCreatorBuy) return -1;

  const flow = flowStats(c, t, P.flowWindowSec);
  const total = flow.buySol + flow.sellSol;
  if (flow.buySol < minWindowBuy || total <= 0) return -1;
  const buyShare = flow.buySol / total;
  if (buyShare < minBuyShare) return -1;
  if (flow.biggestBuyer > flow.buySol * maxDominance) return -1;
  if (flow.buyers < minBuyers) return -1;

  // Flow can look buy-heavy while the price is already rolling over
  // (early buyers exiting into later ones). Require the mark to be
  // holding up against where it was ~30 seconds ago.
  const refPrice = priceAt(c, t - 30);
  if (refPrice > 0 && c.price < refPrice * (1 - P.maxTrendDrop30s)) return -1;

  // Prefer the most buy-dominated, broadest flow; younger is better.
  return buyShare * 2 + Math.min(flow.buyers, 12) / 12 - age / 600;
}

function decide(batch: any): any[] {
  const orders: any[] = [];
  const slot: number = batch.slot ?? 0;
  const t = nowSec;
  const accountPositions: any[] = batch.account?.positions ?? [];
  cashSol = Number(BigInt(batch.account?.cash_lamports ?? "0")) / LAMPORTS;

  // Sync positions with the account the harness reports: fills may have
  // landed (or failed) since our last reply, and the account is truth.
  const held = new Map<string, any>();
  for (const p of accountPositions) held.set(p.mint, p);
  for (const mint of [...positions.keys()]) {
    if (!held.has(mint)) positions.delete(mint);
  }
  for (const [mint, p] of held) {
    const existing = positions.get(mint);
    if (existing) {
      // Refresh average cost after a pyramid add fills.
      const tokens = Number(BigInt(p.token_amount));
      const cost = Number(BigInt(p.cost_lamports)) / LAMPORTS;
      if (tokens > 0 && cost > existing.costSol) {
        existing.costSol = cost;
        existing.entryPrice = cost / tokens;
      }
      pendingBuy.delete(mint);
    }
    if (!positions.has(mint)) {
      const tokens = Number(BigInt(p.token_amount));
      const cost = Number(BigInt(p.cost_lamports)) / LAMPORTS;
      positions.set(mint, {
        mint,
        entryAt: t,
        entryPrice: tokens > 0 ? cost / tokens : 0,
        peakGain: 0,
        costSol: cost,
        entryReserveSol: coins.get(mint)?.realReserveSol ?? 0,
        adds: 0,
      });
      pendingBuy.delete(mint);
      tradedMints.add(mint);
    }
  }
  for (const f of batch.fills ?? []) {
    if (f.side === "buy") pendingBuy.delete(f.mint);
    if (f.side === "sell") {
      pendingSell.delete(f.mint);
      if (f.status === "filled") {
        cooldownUntil.set(f.mint, t + P.cooldownSec);
      }
    }
  }
  // Pending orders that never filled (rejected / slipped) free the slot.
  for (const [mint, sentSlot] of [...pendingBuy]) {
    if (slot - sentSlot > 60) pendingBuy.delete(mint);
  }
  for (const [mint, sentSlot] of [...pendingSell]) {
    if (slot - sentSlot > 60) pendingSell.delete(mint);
  }

  // ---- exits first: freeing a slot matters more than opening one ----
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSell.has(mint)) continue;
    const c = coins.get(mint);
    const heldPos = held.get(mint);
    if (!c || !heldPos || c.price <= 0 || pos.entryPrice <= 0) continue;
    const gain = c.price / pos.entryPrice - 1;
    pos.peakGain = Math.max(pos.peakGain, gain);
    const heldSec = t - pos.entryAt;
    let exit = false;
    const sprintElapsed = firstBatchAt ? t - firstBatchAt : 0;
    if (sprintElapsed >= P.flattenAfterSec) exit = true; // be flat at the bell
    else if (c.complete || c.creatorSold) exit = true;
    else if (
      heldSec >= P.deadFlowMinHoldSec &&
      t - c.lastTradeAt >= P.deadFlowSec &&
      gain < 0.05
    )
      exit = true; // dead flow: recycle the slot instead of hoping
    else if (gain >= P.takeProfit && pos.peakGain < P.trailArm) exit = true;
    else if (pos.peakGain >= P.trailArm && gain <= pos.peakGain - P.trailGap) exit = true;
    else if (gain <= P.stopLoss) exit = true;
    else if (heldSec >= P.hardHoldSec) exit = true;
    if (!exit) continue;
    orders.push({
      side: "sell",
      client_id: `s${++orderSeq}`,
      mint,
      token_amount: String(heldPos.token_amount),
      max_slippage_bps: P.sellSlippageBps,
    });
    pendingSell.set(mint, slot);
  }

  // ---- pyramid adds into winners whose reserve (order cap) grew ----
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (pos.adds >= P.maxAdds || pos.entryReserveSol <= 0) continue;
    const c = coins.get(mint);
    if (!c || c.complete || c.creatorSold || pos.entryPrice <= 0) continue;
    const gain = c.price / pos.entryPrice - 1;
    if (gain < P.addMinGain) continue;
    if (c.realReserveSol < pos.entryReserveSol * P.addReserveMultiple) continue;
    const flow = flowStats(c, t, P.flowWindowSec);
    const total = flow.buySol + flow.sellSol;
    if (total <= 0 || flow.buySol / total < 0.65) continue;
    const sizeSol = Math.min(c.realReserveSol * P.reserveFraction, P.positionSol, cashSol * 0.35);
    if (sizeSol < P.minOrderSol) continue;
    orders.push({
      side: "buy",
      client_id: `a${++orderSeq}`,
      mint,
      quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
      max_slippage_bps: P.buySlippageBps,
    });
    pendingBuy.set(mint, slot);
    pos.adds += 1;
    pos.entryReserveSol = c.realReserveSol;
  }

  // ---- entries ----
  // Equity estimate: cash plus open positions marked at the curve price.
  // If the sprint has already cost the loss budget, stop opening trades
  // and only manage exits; net PnL is what is ranked, not activity.
  let equitySol = cashSol;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c && pos.entryPrice > 0) equitySol += pos.costSol * (c.price / pos.entryPrice);
    else equitySol += pos.costSol;
  }
  const openCount = positions.size + pendingBuy.size;
  const mayEnter =
    (!firstBatchAt || t - firstBatchAt < P.noEntryAfterSec) &&
    entriesSent < P.maxEntries &&
    equitySol > capitalSol - P.lossBudgetSol &&
    cashSol > 0.2 &&
    openCount < maxOpen;
  if (mayEnter) {
    const candidates: { c: Coin; score: number }[] = [];
    for (const c of coins.values()) {
      if (positions.has(c.mint) || pendingBuy.has(c.mint)) continue;
      if ((cooldownUntil.get(c.mint) ?? 0) > t) continue;
      if (t - c.lastTradeAt > 60) continue;
      const score = entryScore(c, t);
      if (score >= 0) candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score);
    let slotsLeft = maxOpen - openCount;
    for (const { c } of candidates) {
      if (slotsLeft <= 0 || orders.length >= maxOrdersPerBatch) break;
      const byReserve = c.realReserveSol * P.reserveFraction;
      const budget = Math.min(P.positionSol, cashSol * 0.35);
      const sizeSol = Math.min(byReserve, budget);
      if (sizeSol < P.minOrderSol) continue;
      orders.push({
        side: "buy",
        client_id: `b${++orderSeq}`,
        mint: c.mint,
        quote_lamports: String(Math.floor(sizeSol * LAMPORTS)),
        max_slippage_bps: P.buySlippageBps,
      });
      pendingBuy.set(c.mint, slot);
      entriesSent += 1;
      slotsLeft -= 1;
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    capitalSol = Number(BigInt(msg.capital?.lamports ?? "10000000000")) / LAMPORTS;
    cashSol = capitalSol;
    maxOpen = msg.caps?.max_open_positions ?? 5;
    maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? 16;
    return;
  }
  if (msg.type === "done") return;
  if (msg.type !== "batch") return;

  // Event timestamps are seconds; fall back to slot-derived time.
  let batchTime = 0;
  for (const ev of msg.events ?? []) {
    const ts = Number(ev.timestamp ?? ev.block_time ?? 0);
    if (ts > batchTime) batchTime = ts;
  }
  if (batchTime > 0) nowSec = Math.max(nowSec, batchTime);
  else nowSec += 1;
  if (!firstBatchAt) firstBatchAt = nowSec;

  for (const ev of msg.events ?? []) {
    const t = Number(ev.timestamp ?? ev.block_time ?? nowSec) || nowSec;
    if (ev.event === "CreateEvent") onCreate(ev, t);
    else if (ev.event === "TradeEvent") onTrade(ev, t);
    else if (ev.event === "CompleteEvent") {
      const c = coinFor(ev.mint, t);
      c.complete = true;
    }
  }
  for (const mark of msg.marks ?? []) onMark(mark, nowSec);
  for (const f of msg.fills ?? []) {
    if (f.status !== "filled") continue;
    const quote = Number(BigInt(f.quote_lamports ?? "0")) / LAMPORTS;
    const fee = Number(BigInt(f.fee_lamports ?? "0")) / LAMPORTS;
    const txFee = Number(BigInt(f.tx_fee_lamports ?? "0")) / LAMPORTS;
    if (f.side === "sell") realizedSol += quote - fee - txFee;
    else realizedSol -= quote + fee + txFee;
  }

  const orders = decide(msg);
  process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
});

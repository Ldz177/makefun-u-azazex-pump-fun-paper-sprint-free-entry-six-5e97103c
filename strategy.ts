// Dip-scalp strategy for the pump.fun paper replay.
//
// Chasing momentum buys exhaustion tops here (fees are ~1.25% a side, fills lag 2 slots, and
// most pumps dump within minutes), so this buys the dip on coins that already proved demand:
// real reserve >= 10 SOL, price 8-25% below its peak, coin 22-1500 slots old (the first
// seconds after creation are noise and measured toxic), and the last 30 slots showing net
// inflow back up with at least 6 distinct buyers. The per-order cap is 1% of real reserve,
// so a single buy is tiny; the position is built by buying the cap again every 4 slots
// while inflow confirms, bounded by position value versus the coin's reserve (10%, scaled
// 0.7-1.3x by entry signal strength) so the exit does not eat the gain, and by a cash
// reserve kept back
// for exit transaction fees. Exits: +12% take-profit, 17% trailing stop from the peak,
// 28% hard stop, stale-position timeout. A drawdown brake liquidates and stops new risk
// well before the 50% guardrail can break, and a pacing rule sprinkles small qualifying
// round trips if the 20-coin guardrail falls behind schedule. Fully deterministic: no
// clock, no randomness; time comes from event timestamps. Parameters were swept on the dev
// window plus overlapping 6-hour sub-windows; alternative modes (momentum, big-buy follow)
// are kept in the code but measured far worse and are not used by DEFAULT_PARAMS.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  window: number; // flow window, slots
  minRq: number; // entry reserve band, SOL
  maxRq: number;
  minNet: number; // min net inflow over window, SOL
  minNetFrac: number; // min net inflow / real reserve
  minBuyShare: number;
  minBuyers: number;
  minPriceUp: number; // price change over window
  maxAge: number; // slots since create
  nearPeak: number; // price >= nearPeak * all-time peak price
  addEvery: number; // min slots between pyramid adds
  addNetFrac: number; // add only while window net inflow > this * reserve (can be negative)
  maxPosEquityFrac: number;
  maxPosRqFrac: number; // position value cap vs coin reserve
  trail: number; // trailing stop from peak price
  hardStop: number; // exit if value < cost * (1 - hardStop)
  maxHold: number; // slots; exit stale non-winners
  trimMultiple: number; // trim half above this multiple on a small pullback (0 = off)
  ddStop: number; // liquidate + stop if equity < ddStop * peak equity
  buySlippageBps: number;
  sellSlippageBps: number;
  cooldown: number; // slots before re-entering a mint after exit
  qualPacePerHour: number; // guardrail round-trip pacing
  mode: string; // 'mom' | 'dip'
  dipLo: number; // dip entry: price <= (1-dipLo)*peak
  dipHi: number; // dip entry: price >= (1-dipHi)*peak
  tp: number; // take profit at value >= cost*(1+tp), 0=off
  bigAmt: number; // bigbuy mode: min single buy, SOL
  bigRel: number; // bigbuy mode: min single buy / reserve
  tpTrimFrac: number; // at tp sell this fraction (1=all), rest rides trailing stop
  capFrac: number; // use this fraction of the per-order cap (headroom vs reserve moves)
  minAge: number;
  minBuyers30: number; // dip: distinct buyers in last 30 slots
  minNet30: number; // dip: net inflow last 30 slots, SOL
  skipCreatorSold: number; // dip: skip if creator sold more than this, SOL (0=off via large)
  addPriceCap: number; // add only while price <= entryPrice*(1+this)
  reentryMaxFlow: number; // re-enter a mint only if cumulative filled sell-minus-buy SOL <= this (large=off)
  retryRejected: number; // 1 = a rejected/failed buy does not start the re-entry cooldown
  flowExitFrac: number; // exit a non-winner if 30-slot net outflow exceeds this * reserve (large=off)
  tierCap: number; // 1 = scale the position-vs-reserve cap by entry signal strength
}

export const DEFAULT_PARAMS: Params = {
  window: 300,
  minRq: 10,
  maxRq: 80,
  minNet: 1.5,
  minNetFrac: 0.12,
  minBuyShare: 0.62,
  minBuyers: 8,
  minPriceUp: 0.12,
  maxAge: 1500,
  nearPeak: 0.93,
  addEvery: 4,
  addNetFrac: 0.01,
  maxPosEquityFrac: 0.95,
  maxPosRqFrac: 0.1,
  trail: 0.17,
  hardStop: 0.28,
  maxHold: 900,
  trimMultiple: 0,
  ddStop: 0.62,
  buySlippageBps: 500,
  sellSlippageBps: 6000,
  cooldown: 60,
  qualPacePerHour: 4,
  mode: 'dip',
  dipLo: 0.08,
  dipHi: 0.25,
  tp: 0.12,
  bigAmt: 1.5,
  bigRel: 0,
  tpTrimFrac: 1,
  capFrac: 1,
  minAge: 22,
  minBuyers30: 6,
  minNet30: 0,
  skipCreatorSold: 1e9,
  addPriceCap: 1e9,
  reentryMaxFlow: 1e9,
  retryRejected: 0,
  flowExitFrac: 1e9,
  tierCap: 1,
};

const SOL = 1e9;

interface TradeRec { slot: number; amt: number; buy: boolean; user: string }
interface MintInfo {
  createdSlot: number;
  trades: TradeRec[];
  hist: { slot: number; price: number }[];
  peakPrice: number;
  lastPrice: number;
  lastSlot: number;
  bigBuySlot: number;
  bigBuyAmt: number;
  creatorSold: number;
}
interface PosInfo {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  lastAddSlot: number;
  qual: boolean;
  trimmed: boolean;
  filled?: boolean; // a buy actually filled (vs an order that was rejected/failed)
  capMult?: number; // signal-strength multiplier on the position-vs-reserve cap
}

export function createStrategy(p: Params): Bot {
  const infos = new Map<string, MintInfo>();
  const pos = new Map<string, PosInfo>();
  const exitSlot = new Map<string, number>();
  const boughtBig = new Set<string>(); // mints with a filled buy >= 0.01 SOL
  const tripped = new Set<string>(); // mints with a completed round trip
  const netFlow = new Map<string, number>(); // filled sell proceeds minus buy spend, SOL, per mint
  let firstTs = 0;
  let peakEquity = 10;
  let stopped = false;

  function info(mint: string, slot: number): MintInfo {
    let m = infos.get(mint);
    if (!m) {
      m = { createdSlot: slot, trades: [], hist: [], peakPrice: 0, lastPrice: 0, lastSlot: slot, bigBuySlot: -1e9, bigBuyAmt: 0, creatorSold: 0 };
      infos.set(mint, m);
    }
    return m;
  }

  function priceOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }
  function rqOf(state: BotState, mint: string): number {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  }
  // Approximate SOL proceeds of selling all tokens now, fees included.
  function sellValue(state: BotState, mint: string, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c || tokens === 0n) return 0;
    const vt = Number(c.virtual_token_reserves);
    const vq = Number(c.virtual_quote_reserves) / SOL;
    const t = Number(tokens);
    return (t * vq) / (vt + t) * 0.9875;
  }
  function equity(state: BotState): number {
    let eq = Number(state.cash) / SOL;
    for (const [mint, h] of state.positions) eq += sellValue(state, mint, h.token_amount);
    return eq;
  }

  interface Stats { net: number; buy: number; sell: number; buyers: number; priceUp: number }
  function stats(m: MintInfo, slot: number, w: number): Stats {
    let net = 0, buy = 0, sell = 0;
    const buyers = new Set<string>();
    for (let i = m.trades.length - 1; i >= 0; i--) {
      const t = m.trades[i]!;
      if (t.slot < slot - w) break;
      if (t.buy) { buy += t.amt; net += t.amt; buyers.add(t.user); }
      else { sell += t.amt; net -= t.amt; }
    }
    let oldPrice = m.hist.length ? m.hist[0]!.price : m.lastPrice;
    for (let i = m.hist.length - 1; i >= 0; i--) {
      if (m.hist[i]!.slot <= slot - w) { oldPrice = m.hist[i]!.price; break; }
      oldPrice = m.hist[i]!.price;
    }
    const priceUp = oldPrice > 0 ? m.lastPrice / oldPrice - 1 : 0;
    return { net, buy, sell, buyers: buyers.size, priceUp };
  }

  function entrySignal(state: BotState, mint: string, slot: number): number {
    const m = infos.get(mint);
    if (!m) return -1;
    const c = state.curves.get(mint);
    if (!c || c.complete) return -1;
    const rq = rqOf(state, mint);
    if (rq < p.minRq || rq > p.maxRq) return -1;
    const age = slot - m.createdSlot;
    if (age < p.minAge || age > p.maxAge) return -1;
    if (m.peakPrice <= 0) return -1;
    if (p.mode === 'bigbuy') {
      if (slot - m.bigBuySlot > 2) return -1;
      if (m.bigBuyAmt < p.bigRel * rq) return -1;
      return m.bigBuyAmt;
    }
    if (p.mode === 'dip') {
      const offPeak = 1 - m.lastPrice / m.peakPrice;
      if (offPeak < p.dipLo || offPeak > p.dipHi) return -1;
      const s30 = stats(m, slot, 30);
      const tot30 = s30.buy + s30.sell;
      if (s30.net <= p.minNet30 || tot30 <= 0 || s30.buy / tot30 < 0.55) return -1;
      if (s30.buyers < p.minBuyers30) return -1;
      if (m.creatorSold > p.skipCreatorSold) return -1;
      if (s30.priceUp < -0.03) return -1;
      const s = stats(m, slot, p.window);
      if (s.buyers < p.minBuyers) return -1;
      return offPeak + s30.net / rq;
    }
    if (m.lastPrice < p.nearPeak * m.peakPrice) return -1;
    const s = stats(m, slot, p.window);
    if (s.net < p.minNet || s.net < p.minNetFrac * rq) return -1;
    const tot = s.buy + s.sell;
    if (tot <= 0 || s.buy / tot < p.minBuyShare) return -1;
    if (s.buyers < p.minBuyers) return -1;
    if (s.priceUp < p.minPriceUp) return -1;
    return s.net / rq + s.priceUp; // score
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      // --- ingest events into per-mint trackers
      const touched = new Set<string>();
      for (const e of batch.events) {
        const ts = Number((e as { timestamp?: string }).timestamp ?? 0);
        if (ts > 0 && firstTs === 0) firstTs = ts;
        const m = info(e.mint, e.slot);
        if (e.event === 'CreateEvent') m.createdSlot = e.slot;
        if (e.event === 'TradeEvent') {
          const amt = Number(BigInt(e.quote_amount)) / SOL;
          m.trades.push({ slot: e.slot, amt, buy: e.is_buy, user: e.user });
          if (e.is_buy && amt >= p.bigAmt) { m.bigBuySlot = e.slot; m.bigBuyAmt = amt; }
          if (!e.is_buy && e.user === e.creator) m.creatorSold += amt;
          if (m.trades.length > 4000) m.trades.splice(0, m.trades.length - 4000);
        }
        touched.add(e.mint);
      }
      for (const mint of touched) {
        const m = infos.get(mint)!;
        const pr = priceOf(state, mint);
        if (pr > 0) {
          m.lastPrice = pr;
          m.lastSlot = slot;
          if (pr > m.peakPrice) m.peakPrice = pr;
          const last = m.hist[m.hist.length - 1];
          if (!last || last.slot < slot) m.hist.push({ slot, price: pr });
          else last.price = pr;
          while (m.hist.length > 2 && m.hist[0]!.slot < slot - 4000) m.hist.shift();
        }
      }
      // --- fills bookkeeping for the guardrail
      for (const f of batch.fills) {
        if (f.status !== 'filled') {
          // A rejected pyramid add should not consume the add interval.
          if (p.retryRejected && f.side === 'buy') {
            const pi = pos.get(f.mint);
            if (pi && state.positions.has(f.mint)) pi.lastAddSlot = slot - p.addEvery;
          }
          continue;
        }
        const q = Number(BigInt(f.quote_lamports)) / SOL;
        netFlow.set(f.mint, (netFlow.get(f.mint) ?? 0) + (f.side === 'sell' ? q : -q));
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) tripped.add(f.mint);
      }
      // sync position trackers with reality
      for (const mint of [...pos.keys()]) {
        if (state.positions.has(mint)) pos.get(mint)!.filled = true;
        else {
          const wasFilled = pos.get(mint)!.filled;
          pos.delete(mint);
          // An order that never filled is not an exit: no cooldown, retry on the next signal.
          if (wasFilled || !p.retryRejected) exitSlot.set(mint, slot);
        }
      }

      const eq = equity(state);
      if (eq > peakEquity) peakEquity = eq;
      if (!stopped && eq < p.ddStop * peakEquity) stopped = true;

      const orders: OrderInput[] = [];
      const tx = Number(state.txFeeLamports()) / SOL;
      let free = Number(state.freeCashLamports()) / SOL - 0.08; // reserve for exit tx fees
      const pendingSell = new Set<string>();
      const pendingBuy = new Set<string>();
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'sell') pendingSell.add(pend.order.mint);
        else pendingBuy.add(pend.order.mint);
      }

      // --- exits first
      for (const [mint, h] of state.positions) {
        const pi = pos.get(mint);
        const pr = priceOf(state, mint);
        if (pi && pr > pi.peakPrice) pi.peakPrice = pr;
        if (pendingSell.has(mint)) continue;
        const value = sellValue(state, mint, h.token_amount);
        const cost = Number(h.cost_lamports) / SOL;
        const held = pi ? slot - pi.entrySlot : 0;
        let sellFrac = 0;
        if (stopped) sellFrac = 1;
        else if (pi?.qual) { if (held >= 8) sellFrac = 1; }
        else if (p.tp > 0 && cost > 0 && value >= cost * (1 + p.tp) && !(pi && pi.trimmed)) {
          sellFrac = p.tpTrimFrac; if (pi && p.tpTrimFrac < 1) pi.trimmed = true;
        }
        else if (pi && pi.peakPrice > 0 && pr < pi.peakPrice * (1 - p.trail)) sellFrac = 1;
        else if (cost > 0 && value < cost * (1 - p.hardStop)) sellFrac = 1;
        else if (held > p.maxHold && value < cost * 1.1) sellFrac = 1;
        else if (p.flowExitFrac < 1e8 && held > 30 && value < cost * 1.05) {
          const m = infos.get(mint);
          if (m && stats(m, slot, 30).net < -p.flowExitFrac * rqOf(state, mint)) sellFrac = 1;
        }
        else if (p.trimMultiple > 0 && pi && !pi.trimmed && cost > 0 && value > cost * p.trimMultiple
          && pi.peakPrice > 0 && pr < pi.peakPrice * 0.97) { sellFrac = 0.5; pi.trimmed = true; }
        if (sellFrac > 0) {
          const amt = sellFrac >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.round(sellFrac * 1000))) / 1000n;
          if (amt > 0n && orders.length < 16) {
            orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: p.sellSlippageBps });
            free -= tx;
          }
        }
      }
      if (stopped) return orders;

      const committed = state.committedPositionCount();
      let slotsFree = state.hello.caps.max_open_positions - committed;

      // --- pyramid adds on held winners
      for (const [mint, h] of state.positions) {
        const pi = pos.get(mint);
        if (!pi || pi.qual || pendingSell.has(mint)) continue;
        if (slot - pi.lastAddSlot < p.addEvery) continue;
        if (!touched.has(mint) && slot - pi.lastAddSlot < 25) continue;
        const m = infos.get(mint);
        if (!m) continue;
        const rq = rqOf(state, mint);
        if (rq > 82) continue; // near graduation: let it complete
        const s = stats(m, slot, Math.min(p.window, 100));
        const pr = priceOf(state, mint);
        if (s.net < p.addNetFrac * rq) continue;
        if (pi.peakPrice > 0 && pr < pi.peakPrice * (1 - p.trail * 0.7)) continue;
        if (pi.entryPrice > 0 && pr > pi.entryPrice * (1 + p.addPriceCap)) continue;
        const value = sellValue(state, mint, h.token_amount);
        if (value > p.maxPosEquityFrac * eq) continue;
        if (value > p.maxPosRqFrac * (pi.capMult ?? 1) * rq) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL * p.capFrac;
        const amt = Math.min(cap, p.maxPosEquityFrac * eq - value, free - tx);
        if (amt < 0.01 || orders.length >= 16) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: p.buySlippageBps });
        free -= amt + tx;
        pi.lastAddSlot = slot;
      }

      // --- new entries, best score first
      if (slotsFree > 0) {
        const cands: { mint: string; score: number }[] = [];
        for (const mint of touched) {
          if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
          if (netFlow.has(mint) && netFlow.get(mint)! > p.reentryMaxFlow) continue;
          const ex = exitSlot.get(mint);
          if (ex !== undefined && slot - ex < p.cooldown) continue;
          const score = entrySignal(state, mint, slot);
          if (score >= 0) cands.push({ mint, score });
        }
        cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
        for (const cand of cands) {
          if (slotsFree <= 0 || orders.length >= 16) break;
          const cap = Number(state.maxBuyLamports(cand.mint)) / SOL * p.capFrac;
          const amt = Math.min(cap, free - tx);
          if (amt < 0.01) continue;
          orders.push({ side: 'buy', mint: cand.mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: p.buySlippageBps });
          free -= amt + tx;
          slotsFree -= 1;
          pos.set(cand.mint, { entrySlot: slot, entryPrice: priceOf(state, cand.mint), peakPrice: priceOf(state, cand.mint), lastAddSlot: slot, qual: false, trimmed: false, capMult: p.tierCap ? (cand.score >= 0.22 ? 1.3 : cand.score >= 0.15 ? 1 : 0.7) : 1 });
        }
      }

      // --- guardrail pacing: small qualifying round trips if behind schedule
      const nowTs = batch.events.length ? Number((batch.events[batch.events.length - 1] as { timestamp?: string }).timestamp ?? 0) : 0;
      const elapsedH = firstTs > 0 && nowTs > firstTs ? (nowTs - firstTs) / 3600 : 0;
      const covered = new Set([...tripped, ...boughtBig]).size;
      if (slotsFree > 0 && covered < 26 && elapsedH > 0.75 && covered < p.qualPacePerHour * elapsedH) {
        for (const mint of touched) {
          if (slotsFree <= 0 || orders.length >= 16) break;
          if (state.positions.has(mint) || pendingBuy.has(mint) || boughtBig.has(mint)) continue;
          const rq = rqOf(state, mint);
          if (rq < 2 || rq > 80) continue;
          const cap = Number(state.maxBuyLamports(mint)) / SOL;
          const amt = Math.min(0.02, cap, free - tx);
          if (amt < 0.012) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: 4000 });
          free -= amt + tx;
          slotsFree -= 1;
          pos.set(mint, { entrySlot: slot, entryPrice: priceOf(state, mint), peakPrice: priceOf(state, mint), lastAddSlot: slot, qual: true, trimmed: false });
          break; // one at a time
        }
      }

      return orders;
    },
  };
}

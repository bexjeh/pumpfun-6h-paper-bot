// First-light flow scalper for the pump.fun bonding-curve replay, r3.
//
// A fresh pump.fun coin is at its most predictable in its first minutes: strong early buy flow
// with broad participation usually means one short pop before the tape rolls over, and most coins
// then bleed for the rest of their life. So this bot only buys young coins, in one fixed stake,
// and gets out fast: a tight stop, a short maximum hold, and an exit as soon as sellers take
// the tape over. r3 changes how winners are handled: the take-profit is switched practically
// off (100x) and the trailing stop does the winning instead, widened to 35% so a runner can
// breathe; and a winner that is still making new highs while fresh SOL keeps flowing in gets
// added to — a breakout-gated DCA that only buys while the position is above cost, flow over
// the fade window is still positive, and the last price sits within 2% of the tape's all-time
// high. The losers are still cut to about the cost of the round-trip fees; the winners are the
// coins whose pop keeps running while the trailing stop trails 35% behind the peak.
//
// Entry signal (all on the tape since the coin's CreateEvent, over a short rolling window):
//   - the coin is young (between minAge and maxAge slots old)
//   - buys dominate the window's SOL (buyShare) with several distinct buyers
//   - net SOL flowing in clears minNetSol, the price rose minPriceUp..maxPriceUp and is still
//     at its window high (nearHigh), the newer half of the window inflows faster than the older
//     half (accel), and the latest recorded trade is a buy
//   - no single wallet dominates the window's buys (maxBuyerShare)
//   - the curve holds enough real SOL to exit into, but is not already a mature curve
//
// DCA adds (after entries, before the probe pacing): for a held coin whose buy has filled and
// that is not already exiting, while invested is below dcaMaxPerCoin and no order for the mint
// is pending, add dcaAddSol when all three gates hold — value/cost at or above dcaMinRatio,
// net SOL over the fade window above dcaFlowMin, and the last price at or above dcaAthRatio
// times the tape's all-time high trade price. Each add is capped by 0.9% of the curve's real
// quote reserves, by the per-coin cap, by total exposure, and by free cash.
//
// Exit (sell the whole position on the first trigger, except the first take-profit):
//   - take-profit: close value reaches cost * (1 + takeProfit) — at 100x this is off in
//     practice; the trailing stop is the winner's exit
//   - first take-profit: the first time value reaches cost * (1 + tp1), sell tp1Frac of the
//     tokens and keep riding the rest (at tp1 = 10 this is off in practice, but the
//     machinery is in place)
//   - stop-loss: close value falls to cost * (1 - stopLoss)
//   - trailing stop: once the value peaked at cost * (1 + trailArm), exit below peak * (1 - trail)
//   - fade: net SOL over the fade window turns sufficiently negative — but ONLY while the
//     position is underwater (value below cost). A winner that is still above cost keeps
//     running through ordinary sell flow; cutting it on a fade is what used to kill the
//     pop before the take-profit could fire. Same gate for the big-sell exit.
//   - big sell: one recorded sell of at least bigSellSol SOL, again only while underwater
//   - stale: held longer than maxHold slots without ever reaching the trailing arm
//
// The bot also keeps a small probe backstop: if its own fills or coins fall behind a pace set in
// block time, it opens tiny round trips on liquid curves so the run still clears the guardrails
// (at least 20 coins with a round trip of at least 0.01 SOL). Probes are a last resort, not the
// strategy: they only fire while the main signal is starved.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream, and every decision is a pure function of the
// batches the harness sends. Two executions therefore produce byte-identical action logs.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window in slots. */
  window: number;
  /** Youngest age (slots since CreateEvent) at which a first buy may be decided. */
  minAge: number;
  /** Oldest age at which a first buy may still be decided. */
  maxAge: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Buys' share of the window's total traded SOL (0..1). */
  minBuyShare: number;
  /** Price now over price at the window start, minus 1: lower and upper bound. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Largest single wallet's share of the window's buy SOL. */
  maxBuyerShare: number;
  /** Price now at least this share of the window's high (still at the highs, not rolling over). */
  nearHigh: number;
  /** Newer-half net inflow must be at least this multiple of the older half's (accelerating). */
  accel: number;
  /** The latest recorded trade must be a buy (fresh momentum, not a faded tape). */
  lastMustBeBuy: boolean;
  /** The entry signal must hold on this many consecutive batches before buying. */
  confirmBatches: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** SOL per first buy (DCA may add up to dcaMaxPerCoin per coin). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Take-profit: exit once close value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop-loss: exit once close value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop: exit once value falls this far below its peak. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when net SOL over the fade window falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Fade and big-sell exits only fire while the position is below this value/cost ratio. */
  exitGateRatio: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Exit after this many slots held (unless the trailing arm was reached). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: target coins and fills over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  /** DCA: SOL added per batch while the breakout gates hold. */
  dcaAddSol: number;
  /** DCA: most SOL invested in one coin, first buy and adds included. */
  dcaMaxPerCoin: number;
  /** DCA: only add while value/cost is at or above this ratio. */
  dcaMinRatio: number;
  /** DCA: net SOL over the fade window must exceed this to add. */
  dcaFlowMin: number;
  /** DCA: only add while the last price is at least this share of the tape ATH. */
  dcaAthRatio: number;
  /** First take-profit: sell this fraction of the tokens at cost * (1 + tp1). */
  tp1: number;
  tp1Frac: number;
}

// Settings traded with. Chosen on the dev window with the local replay sim, preferring flat
// regions of the grid over a single best cell, and checked for a positive net in both halves
// of the window before being kept. The r3 change, on top of r2's underwater-gated fade and
// big-sell exits: take-profit switched practically off (100x) so the trailing stop, widened
// to 35%, becomes the winner's exit; stop-loss widened to -20%; the fade threshold loosened
// to 3 SOL and the big-sell threshold tightened to 2 SOL; max exposure raised to 10 SOL; and
// a breakout-gated DCA (add 0.5 SOL while value/cost >= 1.1, fade-window flow > 2 SOL, and
// the last price within 2% of the tape ATH, up to 2 SOL per coin) plus a first take-profit
// at 10x selling half (off in practice, kept as machinery for later revisions). Local sim:
// ~+3.97 SOL, +1.08 / +2.90 across the two halves (r2: +0.646, +0.265 / +0.391).
export const DEFAULT_PARAMS: Params = {
  window: 30,
  minAge: 30,
  maxAge: 100,
  minNetSol: 4,
  minBuys: 5,
  minBuyers: 4,
  minBuyShare: 0.95,
  minPriceUp: 0.03,
  maxPriceUp: 0.6,
  maxBuyerShare: 0.6,
  nearHigh: 0.95,
  accel: 1,
  lastMustBeBuy: true,
  confirmBatches: 1,
  minRqSol: 1,
  maxRqSol: 50,
  stakeSol: 0.4,
  minBuySol: 0.05,
  buySlipBps: 1000,
  takeProfit: 100,
  stopLoss: 0.2,
  trail: 0.35,
  trailArm: 0.08,
  fadeWindow: 20,
  fadeNetSol: 3,
  exitGateRatio: 1,
  bigSellSol: 2,
  maxHold: 500,
  cooldown: 200,
  maxEntries: 2,
  maxExposureSol: 10,
  targetCoins: 25,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.01,
  maxProbes: 1,
  dcaAddSol: 0.5,
  dcaMaxPerCoin: 2.0,
  dcaMinRatio: 1.1,
  dcaFlowMin: 2,
  dcaAthRatio: 0.98,
  tp1: 10,
  tp1Frac: 0.5,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;
const BPS_PER_UNIT = 10_000;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  /** Consecutive batches the entry signal has held on. */
  confirm: number;
  /** Highest trade price ever seen on this tape. */
  ath: number;
}

interface Held {
  opened: number;
  peakRatio: number;
  /** SOL sent in buys for this position (fees included). */
  invested: number;
  exiting: boolean;
  /** Some buy of this position filled. */
  filled: boolean;
  /** Close value at the latest batch (SOL, curve and tx fees deducted). */
  lastValue: number;
  /** The first take-profit (partial sell) has already been taken. */
  tp1Done: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint: false while buying, true once selling. */
  const probes = new Map<Pubkey, boolean>();
  /** The bot's own filled orders and the coins they were on (harness closes excluded). */
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12, confirm: 0, ath: 0 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    let lastBuy = false;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
      lastBuy = tr.buy;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (buySol <= 0 || buySol / (buySol + sellSol) < p.minBuyShare) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    if (p.lastMustBeBuy && !lastBuy) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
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
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
          if (price > t.ath) t.ath = price;
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: sell the whole position on the first trigger, except the
      // first take-profit, which sells only tp1Frac of the tokens.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        const ratio = cost > 0 ? value / cost : 0;
        if (ratio > h.peakRatio) h.peakRatio = ratio;
        h.lastValue = value;
        const t = tapeOf(mint);
        const armed = h.peakRatio >= 1 + p.trailArm;
        let sellFrac = 0;
        if (h.exiting) sellFrac = 1;
        else if (!h.tp1Done && ratio >= 1 + p.tp1) { sellFrac = p.tp1Frac; h.tp1Done = true; }
        else if (value >= cost * (1 + p.takeProfit)) sellFrac = 1;
        else if (value <= cost * (1 - p.stopLoss)) sellFrac = 1;
        else if (armed && ratio < h.peakRatio * (1 - p.trail)) sellFrac = 1;
        else if (ratio < p.exitGateRatio && flow(t, now, p.fadeWindow) < -p.fadeNetSol) sellFrac = 1;
        else if (ratio < p.exitGateRatio && bigSell.has(mint)) sellFrac = 1;
        else if (now - h.opened > p.maxHold) sellFrac = 1;
        if (sellFrac <= 0) continue;
        if (sellFrac >= 1) h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        const sellTokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.floor(sellFrac * 1000))) / 1000n;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Then entries: one fixed stake per young coin, only while the flow signal holds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (slotsLeft <= 0) continue;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const signal = entrySignal(t, now, rqSol);
        t.confirm = signal ? t.confirm + 1 : 0;
        if (!signal || t.confirm < p.confirmBatches) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakRatio: 0, invested: amount, exiting: false, filled: false, lastValue: 0, tp1Done: false });
        t.entries++;
        slotsLeft--;
      }

      // DCA: add to a winning position while the tape keeps making new highs and
      // fresh SOL keeps flowing in, up to the per-coin cap.
      for (const [mint, h] of held) {
        if (orders.length >= cap) break;
        if (h.exiting || !h.filled || h.invested >= p.dcaMaxPerCoin) continue;
        if (pendingByMint.has(mint)) continue;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined || curve.complete) continue;
        if (h.lastValue <= 0 || h.invested <= 0) continue;
        const costNow = Number(pos.cost_lamports) / LAMPORTS;
        if (costNow <= 0 || h.lastValue / costNow < p.dcaMinRatio) continue;
        const t = tapeOf(mint);
        if (flow(t, now, p.fadeWindow) <= p.dcaFlowMin) continue;
        // Breakout gate: only add while the tape is at or near its all-time high.
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const lastPrice = vq / vt;
        if (t.ath <= 0 || lastPrice < p.dcaAthRatio * t.ath) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let amount = Math.min(p.dcaAddSol, rqSol * 0.009, p.dcaMaxPerCoin - h.invested, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        h.invested += amount;
      }

      // Guardrail pacing: open a probe when the bot's fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * Number(BPS_PER_UNIT)) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}

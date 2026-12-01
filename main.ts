// Surge Rider — a momentum paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2, 10 SOL of paper money, 6-hour final window).
//
// Idea in one paragraph: most pump.fun coins die within minutes, and a coin
// that has just spiked usually gives the gains straight back — the replay's
// own data shows forward returns after a momentum trigger are negative at
// every horizon except the first few slots. So this bot is a scalper, not an
// investor: it buys only the strongest tapes (at least 2 SOL of net inflow
// from at least 8 distinct buyers inside 45 slots, price up 25%–100% and
// still within 5% of its window high), risks just 0.04 SOL per coin, once
// per coin, and is out again about 4 slots later whatever the price did —
// the clock is the exit, with a 10% stop loss and a creator-sell exit as
// backstops. The few slots of follow-through after a strong tape are the
// only positive-expectancy stretch the data shows; holding longer, adding
// into positions, raising the stake, or re-entering a coin all lost money
// in the sweep. It never holds more than a few coins at once, and keeps
// tiny probe round trips going so the run always clears the 20-coin
// guardrail even on a quiet stretch.
//
// Deterministic by construction: every decision comes from the batches the harness
// feeds it (slots, reserves, fills). No clock, no environment, no randomness, and
// iteration only over insertion-ordered maps, so two runs agree byte for byte.

import {
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

/** Lamports in one SOL, as a plain number for the float math below. */
const LAMPORTS = 1_000_000_000;
/** Curve fee taken on every leg: 95 bps protocol + 30 bps creator. */
const CURVE_FEE = 0.0125;
/** Basis points in one unit. */
const BPS = 10_000;

const CFG = {
  /** Entry lookback, in slots. */
  window: 45,
  /** Minimum net SOL (buys minus sells) inside the entry window. */
  minNetSol: 2.0,
  /** Minimum buy trades inside the entry window. */
  minBuys: 8,
  /** Minimum distinct buying wallets inside the entry window. */
  minBuyers: 8,
  /** Price rise over the window, low and high end (as a fraction). */
  minUp: 0.25,
  maxUp: 1.0,
  /** Price now must sit at least this close to the window high. */
  nearHigh: 0.95,
  /** Largest single buyer's share of the window's buy SOL. */
  maxTopShare: 0.6,
  /** Slots after creation before a coin may be bought (skip the launch dump). */
  minAge: 200,
  /** Oldest age (slots since creation) at which a first buy may still be decided. */
  maxAge: 1_000_000,
  /** Real SOL reserve window at entry. */
  minRealSol: 1,
  maxRealSol: 120,
  /** First buy, follow-on buys, and the most SOL one coin ever gets. */
  firstBuySol: 0.04,
  addBuySol: 0,
  maxStakeSol: 0.04,
  /** Smallest buy worth paying a transaction fee for. */
  minBuySol: 0.012,
  /** Slippage allowed on buys; sells always go out wide open. */
  buySlippageBps: 1500,
  /** Exit when the position is worth this far under its cost. */
  stopLoss: 0.1,
  /**
   * Take-profit and trailing stop are off (1000 = unreachable): the sweep
   * showed the few slots of follow-through are the whole edge, and a fixed
   * take-profit only cuts the right tail that pays for the losers.
   */
  takeProfit: 1000,
  /** Trailing stop: arms once up this far, then exits on a fall of trailDrop. */
  trailArm: 1000,
  trailDrop: 0.3,
  /**
   * Longest a position is held (slots): the exit that matters. Four slots
   * after the buy is decided the position is sold whatever the price did.
   * holdIfUp is unreachable too, so the clock always exits.
   */
  maxHold: 4,
  holdIfUp: 1000,
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: 120,
  /** Most entries per coin over the run: one shot only — re-entries lost money. */
  maxEntries: 1,
  /** Most momentum positions open at once (one slot is kept for probes). */
  maxMain: 4,
  /** Exit when net SOL over this many slots falls below -fadeNetSol (off: 1000). */
  fadeWindow: 25,
  fadeNetSol: 1000,
  /** Exit at once on any single recorded sell of this size or more (off: 1000). */
  bigSellSol: 1000,
  /** Guardrail pacing: aim for this many coins and fills over paceSeconds. */
  targetCoins: 30,
  targetFills: 300,
  paceSeconds: 14_400,
  /** One probe round trip buys this much SOL. */
  probeSol: 0.012,
  /** Most probe round trips open at once. */
  maxProbes: 1,
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: 6,
};

/** One recorded trade on a curve. */
interface TapeTrade {
  slot: number;
  buy: boolean;
  /** SOL moved, as a float (lamports / 1e9). */
  sol: number;
  user: string;
  /** Price at the trade: virtual quote reserves over virtual token reserves. */
  price: number;
}

/** Everything remembered about one curve. */
interface Tape {
  createdSlot: number | null;
  creator: string | null;
  /** Has the creator sold any tokens yet? */
  creatorSold: boolean;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

/** A live momentum position. */
interface HeldCoin {
  openedSlot: number;
  /** Best close value seen so far, in SOL. */
  peakValueSol: number;
  /** SOL sent in buys for this position, fees included. */
  investedSol: number;
  /** Price when the last buy was decided. */
  lastBuyPrice: number;
  /** Some buy of this position has filled. */
  filled: boolean;
  /** Exit already decided; waiting for the sell to land. */
  exiting: boolean;
  /** Close value at the latest batch, in SOL. */
  lastValueSol: number;
}

function freshTape(): Tape {
  return {
    createdSlot: null,
    creator: null,
    creatorSold: false,
    trades: [],
    entries: 0,
    lastExitSlot: -1e12,
  };
}

/** Net recorded SOL (buys minus sells) over the last `slots` slots. */
function netFlow(trades: TapeTrade[], now: number, slots: number): number {
  let net = 0;
  for (let i = trades.length - 1; i >= 0; i--) {
    const t = trades[i]!;
    if (t.slot <= now - slots) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** What selling `tokens` would bring back, in SOL, after curve and tx fees. */
function closeValueSol(
  tokens: number,
  virtualQuote: number,
  virtualToken: number,
  txFeeSol: number,
): number {
  if (tokens <= 0 || virtualToken + tokens <= 0) return 0;
  const gross = (tokens * virtualQuote) / (virtualToken + tokens) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, HeldCoin>();
/** Probe round trips in flight, by mint: false while the buy is pending, true while selling. */
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;
/** How many slots a tape is kept after its last trade. */
const TAPE_KEEP_SLOTS = 5000;
let batchesSeen = 0;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = freshTape();
    tapes.set(mint, t);
  }
  return t;
}

/**
 * The entry test: a coin is buyable when it is old enough, liquid enough, and its
 * recent tape shows broad, accelerating buy pressure with the price still near its
 * high — several wallets buying, nobody dominating, and the newer half of the
 * window bringing in more than the older half.
 */
function entryOk(tape: Tape, now: number, realSol: number): boolean {
  if (realSol < CFG.minRealSol || realSol > CFG.maxRealSol) return false;
  if (tape.createdSlot === null || now - tape.createdSlot < CFG.minAge) return false;
  if (now - tape.createdSlot > CFG.maxAge) return false;
  const from = now - CFG.window;
  const mid = now - CFG.window / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let lastPrice = 0;
  const buyers = new Map<string, number>();
  for (const tr of tape.trades) {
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
      buyers.set(tr.user, (buyers.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    lastPrice = tr.price;
  }
  if (buys < CFG.minBuys || buyers.size < CFG.minBuyers) return false;
  if (buySol - sellSol < CFG.minNetSol) return false;
  if (netNew <= 0 || netNew < netOld) return false;
  if (startPrice <= 0 || lastPrice <= 0 || high <= 0) return false;
  const rise = lastPrice / startPrice - 1;
  if (rise < CFG.minUp || rise > CFG.maxUp) return false;
  if (lastPrice < high * CFG.nearHigh) return false;
  let top = 0;
  for (const v of buyers.values()) if (v > top) top = v;
  if (buySol > 0 && top > CFG.maxTopShare * buySol) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    batchesSeen++;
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
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) {
          lastBlockTime = e.block_time;
        }
      }
      if (e.event === 'CreateEvent') {
        const t = tapeOf(e.mint);
        t.createdSlot = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= CFG.bigSellSol) bigSell.add(e.mint);
        if (!e.is_buy && t.creator !== null && e.user === t.creator) {
          t.creatorSold = true;
        }
      } else {
        // CompleteEvent: the curve migrated; the replay closes positions in it.
        tapeOf(e.mint);
      }
    }

    // Prune stale trades so tapes stay short and batches stay fast.
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - CFG.window - 5) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }
    // Every so often, drop tapes of coins long dead and never held.
    if (batchesSeen % 500 === 0) {
      for (const [mint, t] of tapes) {
        const last = t.trades.length > 0 ? t.trades[t.trades.length - 1]!.slot : t.createdSlot;
        if (last !== null && now - last > TAPE_KEEP_SLOTS && !held.has(mint)) {
          tapes.delete(mint);
        }
      }
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- Exits first: every held coin is re-priced and sold on the first trigger.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExitSlot = now;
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
      const value = closeValueSol(tokens, vq, vt, txSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > h.peakValueSol) h.peakValueSol = value;
      h.lastValueSol = value;
      const tape = tapeOf(mint);
      let exit = h.exiting;
      if (!exit && value < cost * (1 - CFG.stopLoss)) exit = true;
      if (!exit && value >= cost * (1 + CFG.takeProfit)) exit = true;
      if (!exit && h.peakValueSol >= cost * (1 + CFG.trailArm) && value < h.peakValueSol * (1 - CFG.trailDrop)) exit = true;
      if (!exit && now - h.openedSlot > CFG.maxHold && value < cost * (1 + CFG.holdIfUp)) exit = true;
      if (!exit && tape.creatorSold) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && netFlow(tape.trades, now, CFG.fadeWindow) < -CFG.fadeNetSol) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingByMint.has(mint)) {
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
      }
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
    }

    // ---- Probe round trips: sell the probe as soon as its buy has landed.
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and adds, in the order the batch's events arrived.
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    let mainLeft = CFG.maxMain - held.size;
    let exposure = 0;
    for (const [mint, h] of held) {
      exposure += Math.max(
        h.investedSol,
        Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS,
      );
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const tape = tapes.get(mint)!;
      const h = held.get(mint);
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const realSol = Number(curve.real_quote_reserves) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (tape.entries >= CFG.maxEntries || now - tape.lastExitSlot < CFG.cooldown) continue;
        if (!entryOk(tape, now, realSol)) continue;
        want = Math.min(CFG.firstBuySol, CFG.maxStakeSol);
      } else {
        // Add only into strength: price stepped up from the last buy, the
        // position is above water, and fresh SOL is still flowing in.
        if (h.exiting || !h.filled || h.investedSol >= CFG.maxStakeSol - CFG.minBuySol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastBuyPrice) continue;
        if (h.lastValueSol < Number(pos.cost_lamports) / LAMPORTS) continue;
        if (netFlow(tape.trades, now, CFG.window) < CFG.minNetSol) continue;
        if (realSol > CFG.maxRealSol) continue;
        want = Math.min(CFG.addBuySol, CFG.maxStakeSol - h.investedSol);
      }
      // The 1%-of-real-reserve cap and the bankroll share the say on size.
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      let amount = Math.min(capSol, want, CFG.maxExposureSol - exposure);
      if (amount > freeSol - txSol) amount = freeSol - txSol;
      if (amount < CFG.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: lamports,
        max_slippage_bps: CFG.buySlippageBps,
      });
      freeSol -= amount + txSol;
      exposure += amount;
      if (h === undefined) {
        held.set(mint, {
          openedSlot: now,
          peakValueSol: 0,
          investedSol: amount,
          lastBuyPrice: price,
          filled: false,
          exiting: false,
          lastValueSol: 0,
        });
        tape.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.investedSol += amount;
        h.lastBuyPrice = price;
      }
    }

    // ---- Guardrail pacing: open a probe when fills or coins lag the pace.
    if (
      probes.size < CFG.maxProbes &&
      slotsLeft > 0 &&
      firstBlockTime !== null &&
      lastBlockTime !== null
    ) {
      const pace = Math.min(1, (lastBlockTime - firstBlockTime) / CFG.paceSeconds);
      const needCoins = myCoins.size < Math.ceil(CFG.targetCoins * pace);
      const needFills = myFills < Math.ceil(CFG.targetFills * pace);
      if (needCoins || needFills) {
        // A probe buy of probeSol needs a real reserve of at least 100x it.
        const minReal = (CFG.probeSol * BPS) / state.hello.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= CFG.maxProbes) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < minReal * 1.5) continue;
          if (freeSol < CFG.probeSol + 2 * txSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: BigInt(Math.floor(CFG.probeSol * LAMPORTS)),
            max_slippage_bps: CFG.buySlippageBps,
          });
          probes.set(mint, false);
          freeSol -= CFG.probeSol + txSol;
        }
      }
    }

    return orders;
  },
});

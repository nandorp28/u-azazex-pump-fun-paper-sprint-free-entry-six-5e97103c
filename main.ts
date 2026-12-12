// Reserve-gated momentum with convex exits and a scale-out.
//
// Idea: pump.fun winners reveal themselves in the first seconds, when real SOL
// reserves blast through a band that a random launch almost never reaches.
// We buy only that demonstrated, broad-based demand (fresh coin, reserves in
// band, many distinct buyers, no single whale, buy flow dominating), then
// manage for the right tail under two-slot fill latency: a tight stop and a
// flow-reversal exit cut losers before they gap, half the position is sold
// into a large move, and the rest runs behind a trailing stop toward a far
// target or graduation. (Pyramiding was tested and rejected: adds decided
// on strength fill two slots later, at the top, right before the dump.)
// One shot per mint, an hourly entry budget, and per-coin/total exposure
// caps keep fills selective and drawdown small.
// A deterministic late fallback relaxes the gate if round trips are pacing
// below the 20-coin minimum bar. No clock, no randomness, no network: every
// decision derives from event slots/timestamps and account state, so the
// two grading executions agree byte for byte.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- entry gate -----------------------------------------------------------
const BAND_LO = 25; // real SOL reserves: demonstrated demand, past the sniper zone
const BAND_HI = 55; // above this the convex part is mostly spent
const MAX_AGE_SLOTS = 110; // fresh launches only (~44 s at 2.5 slots/s)
const FLOW_WINDOW_SEC = 30;
const MAX_SELL_RATIO = 0.45; // sells / buys inside the flow window
const MIN_BUYS = 3;
const MIN_UNIQUE_BUYERS = 5; // broad demand, not one bundled wallet
const MAX_SINGLE_BUY_SHARE = 0.5; // largest buy / total buy SOL in window
const BUY_SLIPPAGE_BPS = 400; // refuse to chase a price that already ran
// ---- sizing ---------------------------------------------------------------
const FIRST_TRANCHE_SOL = 0.25;
const MAX_TOTAL_COST_SOL = 4.2; // summed cost of open positions
// ---- exits ----------------------------------------------------------------
const STOP_RET = -0.12; // exits gap through latency: cut early, not late
const FLOW_EXIT_NET_SOL = -1.0; // net flow over 10 s below this: demand left
const FLOW_EXIT_MAX_RET = 0.2;
const SCALE_OUT_RET = 0.6; // sell half into strength, let the rest run
const TRAIL_ARM_RET = 0.7;
const TRAIL_DROP = 0.25; // exit if mark falls this far from its peak
const FAR_TP_RET = 3.0;
const TIME_STOP_SEC = 12 * 60;
const TIME_STOP_MAX_RET = 0.15;
const STALE_SEC = 180;
const STALE_MAX_RET = 0.3;
// ---- selectivity / safety -------------------------------------------------
const ENTRY_BUDGET_PER_HOUR = 5; // rolling cap on new mints
const EQUITY_HALVE_SOL = 7.5; // below this, halve new tranches
const EQUITY_STOP_SOL = 6.0; // below this, no new entries (bar fallback aside)
// ---- minimum-bar fallback -------------------------------------------------
// Only late, and only if round trips are clearly pacing below the 20-coin
// bar for a six-hour window: missing the bar ranks below every entry that
// meets it, so a few small relaxed entries late beat a selective shutout.
const BAR_COINS = 20;
const BAR_SOFT_SEC = 3.5 * 3600; // relax moderately if progress < 12 by then
const BAR_SOFT_PROGRESS = 12;
const BAR_HARD_SEC = 5 * 3600; // relax strongly if progress < 19 by then
const BAR_HARD_PROGRESS = 19;

interface FlowTick {
  t: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintWatch {
  createdSlot: number | null;
  lastTradeT: number;
  flow: FlowTick[];
  peakReal: number;
}

interface PositionWatch {
  entryT: number;
  peakValue: number; // peak mark value of the held tokens, lamports
  scaled: boolean; // half already sold into strength
  lastTradeT: number;
}

const watches = new Map<string, MintWatch>();
const positions = new Map<string, PositionWatch>();
const tradedMints = new Set<string>(); // one shot per mint, ever
const boughtMints = new Set<string>(); // filled buys >= 0.01 SOL
const roundTripMints = new Set<string>(); // bought, then sold
const entryTimes: number[] = []; // event-time of each new-mint entry
let firstT: number | null = null;
let nowT = 0;

function watch(mint: string): MintWatch {
  let w = watches.get(mint);
  if (!w) {
    w = { createdSlot: null, lastTradeT: 0, flow: [], peakReal: 0 };
    watches.set(mint, w);
  }
  return w;
}

/** Mark value (lamports) of a holding at the curve's latest reserves. */
function markValue(state: BotState, mint: string): number | null {
  const curve = state.curves.get(mint);
  const holding = state.positions.get(mint);
  if (!curve || !holding || curve.virtual_token_reserves === 0n) return null;
  // tokens * (virtual quote / virtual token), scaled to stay in float range
  const priceScaled =
    (Number(curve.virtual_quote_reserves / 1_000_000n) * 1e12) /
    Number(curve.virtual_token_reserves);
  return (Number(holding.token_amount) * priceScaled) / 1e6;
}

function equitySol(state: BotState): number {
  let eq = Number(state.cash) / SOL;
  for (const mint of state.positions.keys()) {
    const v = markValue(state, mint);
    if (v !== null) eq += v / SOL;
  }
  return eq;
}

function openCostSol(state: BotState): number {
  let total = 0;
  for (const h of state.positions.values()) total += Number(h.cost_lamports) / SOL;
  return total;
}

function pendingMints(state: BotState): Set<string> {
  const s = new Set<string>();
  for (const p of state.pending.values()) s.add(p.order.mint);
  return s;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const pending = pendingMints(state);

    // Fold fills into round-trip bookkeeping.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        boughtMints.add(f.mint);
      }
      if (f.side === 'sell' && boughtMints.has(f.mint)) {
        roundTripMints.add(f.mint);
      }
    }

    // Fold events into per-mint watches; note which mints traded this batch.
    const tradedNow: string[] = [];
    for (const e of batch.events) {
      const t = e.block_time ?? nowT;
      if (firstT === null) firstT = t;
      if (t > nowT) nowT = t;
      const w = watch(e.mint);
      if (e.event === 'CreateEvent') {
        w.createdSlot = e.slot;
        w.lastTradeT = t;
      } else if (e.event === 'TradeEvent') {
        w.lastTradeT = t;
        const real = Number(BigInt(e.real_quote_reserves)) / SOL;
        if (real > w.peakReal) w.peakReal = real;
        w.flow.push({ t, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
        while (w.flow.length > 0 && w.flow[0].t < t - 120) w.flow.shift();
        tradedNow.push(e.mint);
        const pw = positions.get(e.mint);
        if (pw) pw.lastTradeT = t;
      }
    }
    if (firstT === null) return orders;
    const elapsed = nowT - firstT;

    // ---- exits first: free slots before considering entries -------------
    for (const [mint, holding] of state.positions) {
      if (pending.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      let pw = positions.get(mint);
      if (!pw) {
        pw = { entryT: nowT, peakValue: 0, scaled: false, lastTradeT: nowT };
        positions.set(mint, pw);
      }
      const value = markValue(state, mint);
      if (value === null) continue;
      if (value > pw.peakValue) pw.peakValue = value;
      const cost = Number(holding.cost_lamports);
      const ret = value / cost - 1;
      const fromPeak = pw.peakValue > 0 ? value / pw.peakValue - 1 : 0;
      const peakRet = pw.peakValue / cost - 1;
      // Net flow over the last 10 s: demand leaving is an earlier exit
      // signal than price, which gaps through the two-slot fill latency.
      let recentNet = 0;
      const w = watches.get(mint);
      if (w) {
        for (const tick of w.flow) {
          if (tick.t >= nowT - 10) recentNet += tick.buy ? tick.sol : -tick.sol;
        }
      }
      let sellFrac = 0;
      let slippage = 1500;
      if (ret <= STOP_RET) {
        sellFrac = 1;
        slippage = 3000; // a dumping coin: getting out matters more than price
      } else if (ret >= FAR_TP_RET) {
        sellFrac = 1;
      } else if (peakRet >= TRAIL_ARM_RET && fromPeak <= -TRAIL_DROP) {
        sellFrac = 1;
        slippage = 2500;
      } else if (recentNet < FLOW_EXIT_NET_SOL && ret < FLOW_EXIT_MAX_RET) {
        sellFrac = 1;
        slippage = 2500;
      } else if (nowT - pw.entryT >= TIME_STOP_SEC && ret < TIME_STOP_MAX_RET) {
        sellFrac = 1;
      } else if (nowT - pw.lastTradeT >= STALE_SEC && ret < STALE_MAX_RET) {
        sellFrac = 1;
      } else if (!pw.scaled && ret >= SCALE_OUT_RET) {
        sellFrac = 0.5; // bank half; the rest keeps the convex tail
      }
      if (sellFrac > 0) {
        const amount =
          sellFrac >= 1 ? holding.token_amount : holding.token_amount / 2n;
        if (amount > 0n) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: amount,
            max_slippage_bps: slippage,
          });
          pending.add(mint);
          if (sellFrac >= 1) {
            positions.delete(mint);
          } else {
            pw.scaled = true;
            pw.peakValue = value / 2; // remaining half, same return basis
          }
        }
      }
    }

    const equity = equitySol(state);
    const sizeScale = equity < EQUITY_HALVE_SOL ? 0.5 : 1;
    const totalCost = openCostSol(state);

    // ---- new entries -------------------------------------------------------
    const barProgress = roundTripMints.size + state.positions.size;
    const hardFallback = elapsed >= BAR_HARD_SEC && barProgress < BAR_HARD_PROGRESS;
    const softFallback =
      !hardFallback && elapsed >= BAR_SOFT_SEC && barProgress < BAR_SOFT_PROGRESS;
    const fallback = hardFallback || softFallback;
    const bandLo = hardFallback ? 8 : softFallback ? 15 : BAND_LO;
    const bandHi = fallback ? 60 : BAND_HI;
    const maxAge = hardFallback ? 750 : softFallback ? 250 : MAX_AGE_SLOTS;
    const maxSellRatio = hardFallback ? 0.7 : softFallback ? 0.5 : MAX_SELL_RATIO;
    const fallbackSizeCap = hardFallback ? 0.1 : 0.15;

    if (equity >= EQUITY_STOP_SOL || fallback) {
      // Rolling hourly entry budget (fallback entries bypass it: the bar
      // outranks selectivity, and they are small).
      while (entryTimes.length > 0 && entryTimes[0] < nowT - 3600) entryTimes.shift();
      let budgetLeft = fallback ? 99 : ENTRY_BUDGET_PER_HOUR - entryTimes.length;

      interface Candidate {
        mint: string;
        real: number;
        score: number;
      }
      const candidates: Candidate[] = [];
      const seen = new Set<string>();
      for (const mint of tradedNow) {
        if (seen.has(mint)) continue;
        seen.add(mint);
        if (tradedMints.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        const curve = state.curves.get(mint);
        const w = watches.get(mint);
        if (!curve || !w || curve.complete) continue;
        if (w.createdSlot === null) continue; // unknown age: not a fresh launch we saw
        if (batch.slot - w.createdSlot > maxAge) continue;
        const real = Number(curve.real_quote_reserves) / SOL;
        if (real < bandLo || real > bandHi) continue;
        let buys = 0;
        let sells = 0;
        let netSol = 0;
        let buySol = 0;
        let largestBuy = 0;
        const buyers = new Set<string>();
        for (const tick of w.flow) {
          if (tick.t < nowT - FLOW_WINDOW_SEC) continue;
          if (tick.buy) {
            buys += 1;
            netSol += tick.sol;
            buySol += tick.sol;
            if (tick.sol > largestBuy) largestBuy = tick.sol;
            buyers.add(tick.user);
          } else {
            sells += 1;
            netSol -= tick.sol;
          }
        }
        if (buys < MIN_BUYS) continue;
        if (sells / buys > maxSellRatio) continue;
        if (netSol <= 0) continue;
        if (!fallback && buyers.size < MIN_UNIQUE_BUYERS) continue;
        if (!fallback && buySol > 0 && largestBuy / buySol > MAX_SINGLE_BUY_SHARE) continue;
        // Prefer strong net flow into a still-convex reserve level.
        candidates.push({ mint, real, score: netSol / (1 + real / 20) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

      let slotsLeft =
        state.hello.caps.max_open_positions - state.committedPositionCount();
      for (const c of candidates) {
        if (slotsLeft <= 0 || budgetLeft <= 0 || orders.length >= 12) break;
        if (totalCost >= MAX_TOTAL_COST_SOL && !fallback) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const size = Math.min(
          cap * 0.97,
          FIRST_TRANCHE_SOL * sizeScale,
          fallback ? fallbackSizeCap : FIRST_TRANCHE_SOL,
        );
        if (size < 0.05) continue; // round trips must clear 0.01 with room
        if (Number(state.freeCashLamports()) / SOL < size + 0.01) break;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(size * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        pending.add(c.mint);
        tradedMints.add(c.mint);
        entryTimes.push(nowT);
        budgetLeft -= 1;
        positions.set(c.mint, { entryT: nowT, peakValue: 0, scaled: false, lastTradeT: nowT });
        slotsLeft -= 1;
      }
    }

    return orders;
  },
});

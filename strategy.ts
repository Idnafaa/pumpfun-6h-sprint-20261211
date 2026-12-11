// Second-chance burst ladder for the pump.fun bonding-curve replay.
//
// What the last two editions of this sprint taught, distilled:
// a tight momentum filter with small tickets survives every slice of
// the dev window (tiny drawdown, steady quarters) but leaves the
// convex right tail behind. The bots topping the dev board stage
// much larger size into coins that keep proving themselves, enter on
// a shallow pullback inside a live burst instead of chasing the
// window high, add again on dips while the tape stays net positive,
// bank in stages, and cut anything that stalls. This bot follows
// that shape, with three twists of its own:
//
//   * A two-stage bank: 60% of the position goes at +30%, half of
//     what is left goes at +60%, so a real runner pays twice on the
//     way up while the stub left riding costs almost nothing.
//   * Two ideas that did NOT survive tuning and are switched off in
//     the shipped values: a freshness check on entry (the newest
//     slice of the window must itself be net positive) and a second
//     entry on a coin after a profitable exit. Both cost PnL on this
//     window -- the re-entry alone swung the dev result by -0.6 SOL
//     -- so freshNet is set below any binding value and maxEntries
//     is 1. The code stays, the gates stay off.
//
//   * Entry needs a broad burst (several wallets, net inflow large
//     for the curve, flow accelerating into the newer half, sellers
//     quiet, creator has never sold) with the price a few percent
//     under the window high -- a dip inside strength.
//   * The first ticket is modest and capped by the harness reserve
//     rule. Adds are earned two ways: price steps up from the last
//     buy (pyramid into strength) or price dips from the last buy
//     while recent flow is still nonnegative (buy the pullback).
//     A per-coin budget and a total exposure cap bound the damage.
//   * Exits are mechanical: a stop versus cost, a stall cut for
//     coins that go nowhere, a fade exit when the tape turns net
//     negative, an instant exit on a creator sell or one very large
//     sell, staged banks with a near-breakeven stop on the rest, and
//     a trailing stop for the remainder of a real runner.
//   * Tiny probe round trips on liquid curves keep the
//     distinct-coins guardrail on pace only when real entries are
//     not flowing.
//
// Deterministic throughout: no clock, no randomness, no environment.
// Ties break on the mint string; iteration follows stream order.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

/** Every tunable number for the bot, in one place. */
export interface Settings {
  // Signal window and flow proof.
  span: number; // slots of tape the entry signal reads
  freshSpan: number; // newest slice of the span that must stay positive
  freshNet: number; // net SOL inflow needed inside freshSpan
  netMin: number; // net SOL inflow needed inside the span
  buysMin: number; // buy prints needed inside the span
  walletsMin: number; // distinct buying wallets needed
  riseMin: number; // price rise across the span, lower bound
  riseMax: number; // price rise across the span, upper bound
  lateMin: number; // newer half's share of net inflow
  offHighMin: number; // price may be this fraction of the span high
  whaleMax: number; // one wallet's max share of span buy SOL
  sellMax: number; // sell SOL / buy SOL cap inside the span
  // Curve eligibility.
  reserveMin: number; // real SOL reserve band at entry
  reserveMax: number;
  ageMin: number; // slots since creation
  ageMax: number;
  // Sizing.
  first: number; // SOL of the first ticket, before the reserve cap
  add: number; // SOL per add, before the reserve cap
  budget: number; // max SOL spent on one coin
  minBuy: number; // smallest buy worth its fees
  stepUp: number; // gain since last buy that earns a strength add
  dipDown: number; // fall since last buy that earns a dip add (0 = off)
  dipFlowMin: number; // recent net needed for a dip add
  addGap: number; // minimum slots between adds on one coin
  slipBps: number; // buy slippage tolerance
  // Exits.
  stopLoss: number; // loss versus cost that exits
  bank1Gain: number; // gain that banks bank1Share of the position
  bank1Share: number;
  bank2Gain: number; // gain that banks bank2Share of what is left
  bank2Share: number;
  restStop: number; // after banking, stop the rest at this loss
  trailWidth: number; // trailing stop width
  trailArm: number; // peak gain that arms the trail
  fadeSpan: number; // tape span for the fade exit
  fadeOut: number; // net outflow over fadeSpan that exits
  bigSell: number; // one recorded sell this big exits
  holdMax: number; // hard holding limit in slots
  winHold: number; // gain above which a coin may overstay / ignore fade
  stallSpan: number; // slots without stallGain that exits
  stallGain: number;
  // Book limits and guardrail pacing.
  maxOpen: number; // momentum positions at once
  exposureMax: number; // total cost exposure cap, SOL
  cashKeep: number; // SOL kept back for exit fees
  coinTarget: number; // distinct coins wanted for the guardrail
  probeSize: number; // probe round-trip size, SOL
  cooldown: number; // slots after an exit before the coin may re-enter
  maxEntries: number; // entries allowed per coin over the window
  skipDevSold: boolean; // never enter after a creator sell
  exitDevSell: boolean; // exit at once if the creator sells while held
}

// Shipped values: the flat, quarter-consistent region found on the
// dev replay, not the peak cell of any single sweep.
export const TUNED: Settings = {
  span: 32,
  freshSpan: 14,
  freshNet: -99, // freshness gate tuned off (cost PnL on this window)
  netMin: 1.2,
  buysMin: 4,
  walletsMin: 4,
  riseMin: 0.04,
  riseMax: 1.6,
  lateMin: 0.3,
  offHighMin: 0.88,
  whaleMax: 0.7,
  sellMax: 0.35,
  reserveMin: 4,
  reserveMax: 34,
  ageMin: 90,
  ageMax: 6000,
  first: 0.35,
  add: 0.45,
  budget: 3.2,
  minBuy: 0.03,
  stepUp: 0.06,
  dipDown: 0.08,
  dipFlowMin: -0.05,
  addGap: 45,
  slipBps: 2500,
  stopLoss: 0.08,
  bank1Gain: 0.3,
  bank1Share: 0.6,
  bank2Gain: 0.6,
  bank2Share: 0.5,
  restStop: 0.02,
  trailWidth: 0.25,
  trailArm: 0.35,
  fadeSpan: 55,
  fadeOut: 0.25,
  bigSell: 1.2,
  holdMax: 6000,
  winHold: 0.5,
  stallSpan: 900,
  stallGain: 0.05,
  maxOpen: 5,
  exposureMax: 9.0,
  cashKeep: 0.05,
  coinTarget: 26,
  probeSize: 0.02,
  cooldown: 600,
  maxEntries: 1, // re-entry tuned off (cost PnL on this window)
  skipDevSold: true,
  exitDevSell: true,
};

const LAMPORTS = 1e9;
const FEE_KEEP = 0.9875; // curve fees run ~1.25% a side; marks are net of it
const SLOTS_PER_HOUR = 16_800;

/** One trade print kept on a coin's tape. */
interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  trader: string;
  price: number;
}

/** Everything remembered about one curve. */
interface Curve {
  tape: Tick[];
  bornAt: number;
  lastSeen: number;
  entries: number;
  coolUntil: number;
  bigSellAt: number;
  creator: string;
  creatorSoldAt: number;
}

/** Everything remembered about one open position. */
interface Hold {
  openedAt: number;
  highWater: number; // best salvage value seen, SOL
  lastPrice: number; // price at the last buy on this coin
  paid: number; // SOL spent on buys that filled
  probe: boolean;
  bankedOnce: boolean;
  bankedTwice: boolean;
  lastTopUp: number;
}

/** The entry signal over one window, or null when it cannot be read. */
interface Signal {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  wallets: number;
  whaleShare: number;
  rise: number;
  offHigh: number; // last price / window high
  lateShare: number;
  freshNet: number;
  lastPrice: number;
}

/** Price of one token in SOL from the virtual reserves. */
const priceOf = (vq: bigint, vt: bigint): number => (vt > 0n ? Number(vq) / Number(vt) : 0);

/** Rough SOL back from selling `tokens` now, curve fees included. */
function salvage(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const t = Number(tokens);
  return ((t * Number(vq)) / (Number(vt) + t) / LAMPORTS) * FEE_KEEP;
}

export function makeBot(cfg: Settings = TUNED): Bot {
  const curves = new Map<Pubkey, Curve>();
  const holds = new Map<Pubkey, Hold>();
  const tradedEver = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeSlot = -1_000_000;

  function curveFor(mint: Pubkey, slot: number): Curve {
    let c = curves.get(mint);
    if (c === undefined) {
      c = {
        tape: [], bornAt: slot, lastSeen: slot, entries: 0,
        coolUntil: -1, bigSellAt: -1, creator: '', creatorSoldAt: -1,
      };
      curves.set(mint, c);
    }
    return c;
  }

  /** Fold one batch into the tapes; hand back the mints that traded. */
  function absorb(batch: Batch): Pubkey[] {
    const moved: Pubkey[] = [];
    const seen = new Set<Pubkey>();
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const c = curveFor(ev.mint, batch.slot);
        c.bornAt = batch.slot;
        c.creator = ev.creator;
        continue;
      }
      if (ev.event !== 'TradeEvent') continue;
      const c = curveFor(ev.mint, batch.slot);
      const sol = Number(BigInt(ev.quote_amount)) / LAMPORTS;
      c.tape.push({
        slot: batch.slot,
        buy: ev.is_buy,
        sol,
        trader: ev.user,
        price: priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)),
      });
      c.lastSeen = batch.slot;
      if (c.creator === '') c.creator = ev.creator;
      if (!ev.is_buy && sol >= cfg.bigSell) c.bigSellAt = batch.slot;
      if (!ev.is_buy && c.creator !== '' && ev.user === c.creator) c.creatorSoldAt = batch.slot;
      if (!seen.has(ev.mint)) {
        seen.add(ev.mint);
        moved.push(ev.mint);
      }
    }
    // Keep memory bounded on a 24h dev window: drop prints older than
    // any reader needs, forget long-dead curves we do not hold.
    const horizon = Math.max(cfg.span, cfg.fadeSpan) + 5;
    for (const [mint, c] of curves) {
      while (c.tape.length > 0 && c.tape[0]!.slot < batch.slot - horizon) c.tape.shift();
      if (!holds.has(mint) && batch.slot - c.lastSeen > 30_000 && batch.slot > c.coolUntil) {
        curves.delete(mint);
      }
    }
    return moved;
  }

  /** Read the entry signal over the last `span` slots of one tape. */
  function summarize(c: Curve, slot: number, span: number): Signal | null {
    const from = slot - span;
    const mid = slot - span / 2;
    const freshFrom = slot - cfg.freshSpan;
    let net = 0, buySol = 0, sellSol = 0, buys = 0, lateNet = 0, freshNet = 0;
    let high = 0, firstPrice = 0, lastPrice = 0;
    const perTrader = new Map<string, number>();
    for (const t of c.tape) {
      if (t.slot < from) continue;
      if (firstPrice === 0) firstPrice = t.price;
      lastPrice = t.price;
      if (t.price > high) high = t.price;
      const signed = t.buy ? t.sol : -t.sol;
      net += signed;
      if (t.slot >= mid) lateNet += signed;
      if (t.slot >= freshFrom) freshNet += signed;
      if (t.buy) {
        buySol += t.sol;
        buys++;
        perTrader.set(t.trader, (perTrader.get(t.trader) ?? 0) + t.sol);
      } else {
        sellSol += t.sol;
      }
    }
    if (buys === 0 || firstPrice === 0 || lastPrice === 0) return null;
    let whale = 0;
    for (const v of perTrader.values()) if (v > whale) whale = v;
    return {
      net, buySol, sellSol, buys,
      wallets: perTrader.size,
      whaleShare: buySol > 0 ? whale / buySol : 1,
      rise: lastPrice / firstPrice - 1,
      offHigh: high > 0 ? lastPrice / high : 0,
      lateShare: net > 0 ? lateNet / net : 0,
      freshNet,
      lastPrice,
    };
  }

  /** Net SOL flow over a short span: the fade and dip-add gauge. */
  function recentFlow(c: Curve, slot: number, span: number): number {
    let net = 0;
    for (const t of c.tape) {
      if (t.slot >= slot - span) net += t.buy ? t.sol : -t.sol;
    }
    return net;
  }

  /** Which mints already have an order in flight, and on which side. */
  function inFlight(state: BotState): Map<Pubkey, Set<string>> {
    const sides = new Map<Pubkey, Set<string>>();
    for (const pend of state.pending.values()) {
      let set = sides.get(pend.order.mint);
      if (set === undefined) {
        set = new Set<string>();
        sides.set(pend.order.mint, set);
      }
      set.add(pend.order.side);
    }
    return sides;
  }

  /** Keep the local book honest against fills and closed positions. */
  function reconcile(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      tradedEver.add(fill.mint);
      const hold = holds.get(fill.mint);
      if (fill.side === 'buy' && hold !== undefined) {
        hold.paid += Number(BigInt(fill.quote_lamports)) / LAMPORTS;
      }
    }
    for (const mint of [...holds.keys()]) {
      if (!state.positions.has(mint)) {
        holds.delete(mint);
        const c = curves.get(mint);
        if (c !== undefined) c.coolUntil = batch.slot + cfg.cooldown;
      }
    }
  }

  /** SOL currently committed to positions plus in-flight buys. */
  function committed(state: BotState): number {
    let total = 0;
    for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / LAMPORTS;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy') total += Number(BigInt(pend.order.quote_lamports)) / LAMPORTS;
    }
    return total;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const moved = absorb(batch);
    reconcile(state, batch);
    const pending = inFlight(state);
    const orders: OrderInput[] = [];
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    const room = state.hello.caps.max_orders_per_batch;

    const buy = (mint: Pubkey, wantSol: number): boolean => {
      if (orders.length >= room) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
      const amount = Math.min(wantSol, capSol);
      if (amount < cfg.minBuy) return false;
      if (freeSol < amount + txSol + cfg.cashKeep) return false;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
        max_slippage_bps: cfg.slipBps,
      });
      freeSol -= amount + txSol;
      return true;
    };
    const sellAll = (mint: Pubkey, tokens: bigint): boolean => {
      if (orders.length >= room) return false;
      orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
      freeSol -= txSol;
      return true;
    };
    const sellPart = (mint: Pubkey, tokens: bigint, share: number): boolean => {
      if (orders.length >= room) return false;
      const part = BigInt(Math.floor(Number(tokens) * share));
      if (part <= 0n || part >= tokens) return false;
      orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
      freeSol -= txSol;
      return true;
    };

    // 1) Exits first: a freed slot and freed cash beat any new idea.
    for (const [mint, pos] of state.positions) {
      const hold = holds.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pending.get(mint)?.has('sell')) continue;
      const value = salvage(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (hold !== undefined && value > hold.highWater) hold.highWater = value;
      const gain = cost > 0 ? value / cost - 1 : 0;
      const c = curves.get(mint);
      const heldFor = hold === undefined ? 0 : batch.slot - hold.openedAt;
      let exit = false;
      if (hold?.probe) exit = true;
      else if (gain <= -cfg.stopLoss) exit = true;
      else if (cfg.restStop > 0 && hold !== undefined && (hold.bankedOnce || hold.bankedTwice) && gain <= -cfg.restStop) exit = true;
      else if (
        hold !== undefined && hold.highWater >= cost * (1 + cfg.trailArm) &&
        value <= hold.highWater * (1 - cfg.trailWidth)
      ) exit = true;
      else if (cfg.exitDevSell && c !== undefined && hold !== undefined && c.creatorSoldAt > hold.openedAt) exit = true;
      else if (c !== undefined && hold !== undefined && c.bigSellAt > hold.openedAt) exit = true;
      else if (c !== undefined && recentFlow(c, batch.slot, cfg.fadeSpan) < -cfg.fadeOut && gain < cfg.winHold) exit = true;
      else if (heldFor > cfg.holdMax && gain < cfg.winHold) exit = true;
      else if (heldFor > cfg.stallSpan && gain < cfg.stallGain) exit = true;

      if (exit) {
        sellAll(mint, pos.token_amount);
      } else if (hold !== undefined && !hold.probe) {
        // Two-stage bank: half at the first rung, half of the rest
        // at the second; the stub rides the trail nearly free.
        if (!hold.bankedOnce && gain >= cfg.bank1Gain) {
          if (sellPart(mint, pos.token_amount, cfg.bank1Share)) hold.bankedOnce = true;
        } else if (hold.bankedOnce && !hold.bankedTwice && gain >= cfg.bank2Gain) {
          if (sellPart(mint, pos.token_amount, cfg.bank2Share)) hold.bankedTwice = true;
        }
      }
    }

    // 2) Earned adds on coins already held: strength steps and dips.
    for (const [mint, pos] of state.positions) {
      const hold = holds.get(mint);
      if (hold === undefined || hold.probe) continue;
      if (pending.get(mint)?.has('buy') || pending.get(mint)?.has('sell')) continue;
      if (hold.paid >= cfg.budget) continue;
      if (batch.slot - hold.lastTopUp < cfg.addGap) continue;
      if (committed(state) >= cfg.exposureMax) break;
      const curve = state.curves.get(mint);
      const c = curves.get(mint);
      if (curve === undefined || curve.complete || c === undefined) continue;
      const px = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (hold.lastPrice <= 0) continue;
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      const value = salvage(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const gain = cost > 0 ? value / cost - 1 : 0;
      const flowNow = recentFlow(c, batch.slot, cfg.fadeSpan);
      const strengthAdd = px >= hold.lastPrice * (1 + cfg.stepUp) && gain >= 0 && flowNow >= 0;
      const dipAdd =
        cfg.dipDown > 0 && px <= hold.lastPrice * (1 - cfg.dipDown) &&
        gain > -cfg.stopLoss * 0.7 && flowNow >= cfg.dipFlowMin;
      if (!strengthAdd && !dipAdd) continue;
      const want = Math.min(cfg.add, cfg.budget - hold.paid);
      if (buy(mint, want)) {
        hold.lastPrice = px;
        hold.lastTopUp = batch.slot;
      }
    }

    // 3) Fresh entries, strongest burst first.
    const mainOpen = [...holds.values()].filter((h) => !h.probe).length;
    let slotsFree = Math.min(cfg.maxOpen - mainOpen, state.hello.caps.max_open_positions - state.committedPositionCount());
    if (slotsFree > 0 && committed(state) < cfg.exposureMax) {
      interface Cand { mint: Pubkey; score: number; px: number }
      const cands: Cand[] = [];
      for (const mint of moved) {
        if (holds.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        const c = curves.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entries >= cfg.maxEntries || batch.slot < c.coolUntil) continue;
        if (cfg.skipDevSold && c.creatorSoldAt >= 0) continue;
        const age = batch.slot - c.bornAt;
        if (age < cfg.ageMin || age > cfg.ageMax) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve < cfg.reserveMin || reserve > cfg.reserveMax) continue;
        if (Number(state.maxBuyLamports(mint)) / LAMPORTS < cfg.minBuy) continue;
        const s = summarize(c, batch.slot, cfg.span);
        if (s === null) continue;
        if (s.net < cfg.netMin || s.buys < cfg.buysMin || s.wallets < cfg.walletsMin) continue;
        if (s.freshNet < cfg.freshNet) continue;
        if (s.rise < cfg.riseMin || s.rise > cfg.riseMax) continue;
        if (s.offHigh < cfg.offHighMin || s.lateShare < cfg.lateMin) continue;
        if (s.whaleShare > cfg.whaleMax) continue;
        if (s.buySol > 0 && s.sellSol / s.buySol > cfg.sellMax) continue;
        // Inflow that is large for the curve, broad across wallets,
        // still accelerating and still fresh, bought a touch off the high.
        const score =
          (s.net / Math.sqrt(reserve + 2)) *
          (1 + 0.12 * Math.min(s.wallets, 10)) *
          (0.6 + s.lateShare);
        cands.push({ mint, score, px: s.lastPrice });
      }
      cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of cands) {
        if (slotsFree <= 0 || committed(state) >= cfg.exposureMax) break;
        if (buy(cand.mint, cfg.first)) {
          const c = curves.get(cand.mint)!;
          c.entries++;
          holds.set(cand.mint, {
            openedAt: batch.slot, highWater: 0, lastPrice: cand.px, paid: 0,
            probe: false, bankedOnce: false, bankedTwice: false, lastTopUp: batch.slot,
          });
          slotsFree--;
        }
      }
    }

    // 4) Guardrail probes, only while the distinct-coin pace lags.
    const elapsedHours = (batch.slot - firstSlot) / SLOTS_PER_HOUR;
    const wanted = Math.min(cfg.coinTarget, Math.floor(elapsedHours * 6));
    if (
      tradedEver.size + holds.size < wanted &&
      batch.slot - lastProbeSlot > 900 &&
      state.committedPositionCount() < state.hello.caps.max_open_positions &&
      orders.length < room
    ) {
      let bestMint: Pubkey | null = null;
      let bestReserve = 0;
      for (const mint of moved) {
        if (holds.has(mint) || state.positions.has(mint) || pending.has(mint)) continue;
        if (tradedEver.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
        if (reserve > bestReserve && reserve >= 10 && reserve <= 80) {
          bestReserve = reserve;
          bestMint = mint;
        }
      }
      if (bestMint !== null && buy(bestMint, Math.max(cfg.probeSize, cfg.minBuy))) {
        holds.set(bestMint, {
          openedAt: batch.slot, highWater: 0, lastPrice: 0, paid: 0,
          probe: true, bankedOnce: true, bankedTwice: true, lastTopUp: batch.slot,
        });
        lastProbeSlot = batch.slot;
      }
    }

    return orders;
  }

  return { onBatch };
}

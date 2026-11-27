/**
 * Hyperliquid sync: read-only, from a public wallet address. No API key.
 *
 * Hyperliquid reports fills (each partial execution). A trade in this journal
 * is a round trip: from flat, through any scale-ins and partial closes, back
 * to flat. A fill that flips the position (long → short) closes one round
 * trip and opens the next, so it is split between them.
 *
 * Everything here is pure except fetchFills / fetchLeverage, so the round-trip
 * logic is tested in Node (tests/hyperliquid.test.mjs).
 */
const INFO_URL = 'https://api.hyperliquid.xyz/info';
const PAGE = 2000; // the most fills one userFillsByTime call returns
const EPS = 1e-9;

export const isWalletAddress = (s) => /^0x[0-9a-fA-F]{40}$/.test(String(s || '').trim());

async function info(body) {
  const res = await fetch(INFO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (res.status === 429) throw new Error('Hyperliquid is rate-limiting requests — try again in a minute');
  if (!res.ok) throw new Error(`Hyperliquid returned ${res.status}`);
  return res.json();
}

/** Every fill since startTime (ms), oldest first. Hyperliquid keeps the latest 10,000. */
export async function fetchFills(wallet, startTime) {
  // Pages overlap by a millisecond, because a full page can end partway
  // through fills that share one timestamp; the overlap is de-duplicated by
  // fill id.
  const byTid = new Map();
  let from = startTime;
  for (let i = 0; i < 20; i += 1) {
    const page = await info({ type: 'userFillsByTime', user: wallet, startTime: from, aggregateByTime: false });
    if (!Array.isArray(page) || page.length === 0) break;
    const before = byTid.size;
    page.forEach((f) => byTid.set(f.tid, f));
    if (page.length < PAGE || byTid.size === before) break;
    from = Math.max(...page.map((f) => f.time));
  }
  return [...byTid.values()];
}

/** The leverage currently set on each coin, for the % move shown on a trade. */
export async function fetchLeverage(wallet, coins) {
  const out = {};
  await Promise.all(coins.map(async (coin) => {
    try {
      const data = await info({ type: 'activeAssetData', user: wallet, coin });
      const value = Number(data?.leverage?.value);
      if (value > 0) out[coin] = value;
    } catch {
      // Leverage only feeds the % column; the P&L is exact without it.
    }
  }));
  return out;
}

// Perps only: spot fills are "@123" or "PURR/USDC"; settlements aren't trades.
const isPerpFill = (f) => f && typeof f.coin === 'string' && !f.coin.startsWith('@') && !f.coin.includes('/')
  && f.dir !== 'Settlement' && !/spot/i.test(f.dir || '');

const round = (n) => Math.round(n * 1e8) / 1e8;

function newTrip(coin, direction, fill) {
  return {
    id: `hl-${coin}-${fill.tid}`,
    coin,
    direction,
    openTime: fill.time,
    closeTime: null,
    openQty: 0,
    openNotional: 0,
    closeQty: 0,
    closeNotional: 0,
    peakSize: 0,
    fees: 0,
    closedPnl: 0,
    fills: 0
  };
}

/**
 * Fills → { closed, open } round trips. A coin whose first fill in the window
 * isn't from flat was opened before the window, so its first trip is partial
 * and dropped rather than shown with a wrong entry and size.
 */
export function buildRoundTrips(fills) {
  // Hyperliquid lists fills in execution order. Sort by time only (a stable
  // sort) and keep that order within a millisecond: fill ids are not in
  // execution order, and ordering by them can put a small final close ahead
  // of the larger close before it, ending the trade early and dropping the rest.
  const sorted = fills.filter(isPerpFill).slice().sort((a, b) => a.time - b.time);
  const state = new Map(); // coin → { trip, synced }
  const closed = [];

  for (const f of sorted) {
    const sz = Number(f.sz);
    const px = Number(f.px);
    const start = Number(f.startPosition);
    if (!(sz > 0) || !(px > 0) || !Number.isFinite(start)) continue;
    const fee = (Number(f.fee) || 0) + (Number(f.builderFee) || 0);
    const pnl = Number(f.closedPnl) || 0;
    const delta = f.side === 'B' ? sz : -sz;
    const end = round(start + delta);

    let s = state.get(f.coin);
    if (!s) {
      s = { trip: null, synced: Math.abs(start) < EPS };
      state.set(f.coin, s);
    }

    if (!s.synced) {
      // Mid-position when the window opened: wait for flat (or a flip through it).
      if (Math.abs(end) < EPS) { s.synced = true; continue; }
      if (Math.sign(end) !== Math.sign(start)) {
        s.synced = true;
        const openPart = Math.abs(end);
        s.trip = newTrip(f.coin, end > 0 ? 'long' : 'short', f);
        s.trip.openQty = openPart;
        s.trip.openNotional = openPart * px;
        s.trip.peakSize = openPart;
        s.trip.fees = fee * (openPart / sz);
        s.trip.fills = 1;
      }
      continue;
    }

    const closingQty = start !== 0 && Math.sign(delta) !== Math.sign(start) ? Math.min(sz, Math.abs(start)) : 0;
    const openingQty = round(sz - closingQty);

    if (closingQty > 0 && s.trip) {
      const t = s.trip;
      t.closeQty += closingQty;
      t.closeNotional += closingQty * px;
      t.fees += fee * (closingQty / sz);
      t.closedPnl += pnl;
      t.fills += 1;
      if (Math.abs(start) - closingQty < EPS) {
        t.closeTime = f.time;
        closed.push(t);
        s.trip = null;
      }
    }

    if (openingQty > EPS) {
      if (!s.trip) s.trip = newTrip(f.coin, end > 0 ? 'long' : 'short', f);
      const t = s.trip;
      t.openQty += openingQty;
      t.openNotional += openingQty * px;
      t.fees += fee * (openingQty / sz);
      t.fills += closingQty > 0 ? 0 : 1;
      t.peakSize = Math.max(t.peakSize, Math.abs(end));
    }
  }

  const open = [...state.values()].map((s) => s.trip).filter(Boolean);
  return { closed: closed.map(finishTrip), open: open.map(finishTrip) };
}

function finishTrip(t) {
  const entryPrice = t.openQty > 0 ? t.openNotional / t.openQty : null;
  const exitPrice = t.closeQty > 0 ? t.closeNotional / t.closeQty : null;
  return {
    id: t.id,
    coin: t.coin,
    direction: t.direction,
    openTime: t.openTime,
    closeTime: t.closeTime,
    entryPrice: entryPrice && round(entryPrice),
    exitPrice: exitPrice && round(exitPrice),
    size: round(t.peakSize),
    fees: round(t.fees),
    grossPnl: round(t.closedPnl),
    netPnl: round(t.closedPnl - t.fees),
    fills: t.fills
  };
}

const ms = (v) => {
  if (!v) return NaN;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v.toDate === 'function') return v.toDate().getTime();
  return new Date(v).getTime();
};
const DAY = 24 * 60 * 60 * 1000;

/**
 * Decide what to do with each closed round trip, given the trades already in
 * the account:
 *   - skip:   already synced (same hlTripId)
 *   - close:  an open position logged by hand for this coin and direction
 *   - link:   a closed trade logged by hand that is clearly this one
 *   - create: anything else
 */
export function planSync(trips, existing) {
  // A linked trade that is open again was reopened by a stale edit after sync
  // closed it: close it again rather than treating the trip as done.
  const reopened = new Map(existing.filter((t) => t.hlTripId && t.status === 'open').map((t) => [t.hlTripId, t]));
  const synced = new Set(existing.filter((t) => t.status !== 'open').map((t) => t.hlTripId).filter(Boolean));
  const unlinked = existing.filter((t) => !t.hlTripId);
  const claimed = new Set();
  const actions = [];

  for (const trip of [...trips].sort((a, b) => a.closeTime - b.closeTime)) {
    if (reopened.has(trip.id)) {
      actions.push({ type: 'close', trip, trade: reopened.get(trip.id) });
      continue;
    }
    if (synced.has(trip.id)) continue;
    const sameMarket = (t) => !claimed.has(t.id)
      && (t.ticker || 'BTC').toUpperCase() === trip.coin.toUpperCase()
      && t.direction === trip.direction;

    const openMatch = unlinked
      .filter((t) => t.status === 'open' && sameMarket(t) && ms(t.entryDate || t.tradeDate) <= trip.closeTime)
      .sort((a, b) => ms(a.tradeDate) - ms(b.tradeDate))[0];
    if (openMatch) {
      claimed.add(openMatch.id);
      actions.push({ type: 'close', trip, trade: openMatch });
      continue;
    }

    const closedMatch = unlinked.find((t) => {
      if (t.status === 'open' || !sameMarket(t)) return false;
      const when = ms(t.tradeDate);
      const near = Math.abs(when - trip.closeTime) < 1.5 * DAY || Math.abs(when - trip.openTime) < 1.5 * DAY;
      const entry = Number(t.entryPrice);
      const sameEntry = entry > 0 && Math.abs(entry - trip.entryPrice) / trip.entryPrice < 0.003;
      const pnl = Number(t.gainLoss);
      const samePnl = Number.isFinite(pnl) && Math.abs(pnl - trip.netPnl) <= Math.max(1, Math.abs(trip.netPnl) * 0.1);
      return near && sameEntry && samePnl;
    });
    if (closedMatch) {
      claimed.add(closedMatch.id);
      actions.push({ type: 'link', trip, trade: closedMatch });
      continue;
    }

    actions.push({ type: 'create', trip });
  }
  return actions;
}

/** The fields a round trip fills in on a trade. */
export function tripFields(trip, leverage) {
  const move = trip.direction === 'long'
    ? (trip.exitPrice - trip.entryPrice) / trip.entryPrice
    : (trip.entryPrice - trip.exitPrice) / trip.entryPrice;
  return {
    exitPrice: trip.exitPrice,
    gainLoss: trip.netPnl,
    fee: trip.fees,
    result: trip.netPnl < 0 ? 'loss' : 'win',
    pnlPercent: Number.isFinite(move) ? move * 100 * (leverage || 1) : null,
    hlTripId: trip.id
  };
}

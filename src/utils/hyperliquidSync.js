import {
  Timestamp, collection, doc, getDocFromServer, getDocsFromServer, query, serverTimestamp, setDoc, where, writeBatch
} from 'firebase/firestore';
import { db } from '../config/firebase';
import { resolveTradeAccount } from './accounts';
import { buildRoundTrips, fetchFills, fetchLeverage, isWalletAddress, planSync, tripFields } from './hyperliquid';

const STATE_DOC = () => doc(db, 'settings', 'hyperliquidSync');
// Fetch a week before the watermark so a trade opened before it but closed
// after it still has its opening fills.
const LOOKBACK = 7 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

/**
 * The account's trades as the server has them now. Not the app's own copy:
 * that loads from the device cache first, so a phone or laptop waking up can
 * sync before it has seen trades logged or synced elsewhere, and would import
 * a trade that is already in the journal. Offline, this throws and the sync
 * is skipped.
 */
async function serverTrades(account, accounts, since) {
  const trades = collection(db, 'trades');
  const [open, recent] = await Promise.all([
    getDocsFromServer(query(trades, where('status', '==', 'open'))),
    // Anything a trip in this run could be matched to: trips close after
    // `since` and open at most LOOKBACK before it; links look 1.5 days around.
    getDocsFromServer(query(trades, where('tradeDate', '>=', Timestamp.fromMillis(since - LOOKBACK - 2 * DAY))))
  ]);
  const byId = new Map();
  [...open.docs, ...recent.docs].forEach((d) => byId.set(d.id, { id: d.id, ...d.data() }));
  return [...byId.values()].filter((t) => resolveTradeAccount(t, accounts) === account.id);
}

let inFlight = null;

const rrFor = (trade, exitPrice) => {
  const entry = Number(trade.entryPrice);
  const stop = Number(trade.stopLoss);
  if (!(entry > 0) || !(stop > 0) || entry === stop) return trade.rr ?? null;
  const move = trade.direction === 'long' ? exitPrice - entry : entry - exitPrice;
  return Math.round((move / Math.abs(entry - stop)) * 100) / 100;
};

async function syncAccount(account, accounts, state) {
  const since = Math.max(Number(account.syncFrom) || 0, Number(state.syncedThrough) || 0);
  const fills = await fetchFills(account.wallet.trim(), Math.max(0, since - LOOKBACK));
  const { closed, open } = buildRoundTrips(fills);
  // Only trips that closed after the watermark: anything earlier was either
  // synced already or deliberately deleted, and must not come back.
  const existing = await serverTrades(account, accounts, since);
  const reopened = new Set(existing.filter((t) => t.hlTripId && t.status === 'open').map((t) => t.hlTripId));
  const trips = closed.filter((t) => t.closeTime > since || reopened.has(t.id));
  const actions = planSync(trips, existing);
  const leverage = actions.length ? await fetchLeverage(account.wallet.trim(), [...new Set(actions.map((a) => a.trip.coin))]) : {};

  const batch = writeBatch(db);
  const summary = { created: 0, closed: 0, linked: 0, stillOpen: open.length };
  for (const { type, trip, trade } of actions) {
    const at = (t) => Timestamp.fromMillis(t);
    if (type === 'link') {
      batch.update(doc(db, 'trades', trade.id), { hlTripId: trip.id });
      summary.linked += 1;
    } else if (type === 'close') {
      const lev = Number(trade.leverage) || leverage[trip.coin] || 1;
      batch.update(doc(db, 'trades', trade.id), {
        ...tripFields(trip, lev),
        status: 'closed',
        size: Number(trade.size) || trip.size,
        rr: rrFor(trade, trip.exitPrice),
        tradeDate: at(trip.closeTime),
        entryDate: trade.entryDate || trade.tradeDate || at(trip.openTime),
        closedAt: at(trip.closeTime),
        updatedAt: serverTimestamp()
      });
      summary.closed += 1;
    } else {
      const lev = leverage[trip.coin] || null;
      // The trip id is the doc id, so two devices syncing at once write the
      // same document rather than two copies.
      batch.set(doc(db, 'trades', trip.id), {
        ...tripFields(trip, lev),
        ticker: trip.coin,
        direction: trip.direction,
        status: 'closed',
        entryPrice: trip.entryPrice,
        stopLoss: null,
        targetPrice: null,
        plannedRR: null,
        leverage: lev,
        timeframe: null,
        accountId: account.id,
        exchange: 'hyperliquid',
        size: trip.size,
        entryReason: null,
        rr: null,
        comment: '',
        chartPattern: null,
        emotion: null,
        tags: [],
        strategyId: null,
        strategyName: null,
        executionScore: null,
        followedPlan: null,
        planDeviationNote: null,
        planLockedAt: null,
        tradeDate: at(trip.closeTime),
        entryDate: at(trip.openTime),
        closedAt: at(trip.closeTime),
        source: 'hyperliquid',
        createdAt: serverTimestamp()
      });
      summary.created += 1;
    }
  }

  const syncedThrough = Math.max(since, ...trips.map((t) => t.closeTime));
  batch.set(STATE_DOC(), { [account.id]: { syncedThrough, lastSyncAt: Date.now(), error: null } }, { merge: true });
  await batch.commit();
  return summary;
}

/**
 * Sync every account that has a Hyperliquid wallet. One run at a time: a
 * second call while one is going gets the same result.
 */
export function syncHyperliquid(accounts) {
  const targets = accounts.filter((a) => a.exchange === 'hyperliquid' && isWalletAddress(a.wallet));
  if (targets.length === 0) return Promise.resolve(null);
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const snap = await getDocFromServer(STATE_DOC());
    const state = snap.exists() ? snap.data() : {};
    const total = { created: 0, closed: 0, linked: 0, stillOpen: 0, errors: [] };
    for (const account of targets) {
      try {
        const s = await syncAccount(account, accounts, state[account.id] || {});
        total.created += s.created;
        total.closed += s.closed;
        total.linked += s.linked;
        total.stillOpen += s.stillOpen;
      } catch (err) {
        console.error(`Hyperliquid sync failed for ${account.name}:`, err);
        total.errors.push(`${account.name}: ${err.message}`);
        await setDoc(STATE_DOC(), { [account.id]: { lastSyncAt: Date.now(), error: err.message } }, { merge: true }).catch(() => {});
      }
    }
    return total;
  })().finally(() => { inFlight = null; });
  return inFlight;
}

export const describeSync = (s) => {
  if (!s) return '';
  const parts = [];
  if (s.created) parts.push(`${s.created} trade${s.created === 1 ? '' : 's'} imported`);
  if (s.closed) parts.push(`${s.closed} open position${s.closed === 1 ? '' : 's'} closed`);
  if (s.linked) parts.push(`${s.linked} matched to trades you logged`);
  return parts.join(', ');
};

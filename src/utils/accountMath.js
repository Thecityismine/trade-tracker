// Account-level figures that depend on deposits and trades sharing one
// timeline. Kept in one place so the Dashboard, Analytics and the risk flags
// cannot drift apart — they used to compute drawdown three different ways.

export const getTradeDate = (trade) => trade.tradeDate?.toDate?.() || new Date(trade.tradeDate);
export const getDepositDate = (deposit) => deposit.date?.toDate?.() || new Date(deposit.date);

const toNumber = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const fundingDelta = (deposit) =>
  deposit.type === 'deposit' ? toNumber(deposit.amount) : -toNumber(deposit.amount);

/**
 * Deposits and trades merged into one chronological list. Funding sorts ahead
 * of a trade at the same instant, so a top-up is in the balance before the
 * trade it paid for.
 */
export function buildTimeline(trades, deposits) {
  const events = [];
  deposits.forEach((d) => {
    const date = getDepositDate(d);
    if (!Number.isNaN(date.getTime())) events.push({ date, delta: fundingDelta(d), funding: true, deposit: d });
  });
  trades.forEach((t) => {
    if (!t.tradeDate) return;
    const date = getTradeDate(t);
    if (!Number.isNaN(date.getTime())) events.push({ date, delta: toNumber(t.gainLoss), funding: false, trade: t });
  });
  return events.sort((a, b) => (a.date - b.date) || (Number(b.funding) - Number(a.funding)));
}

/**
 * A time-weighted return index over deposits and trades on one timeline.
 *
 * Deposits move the balance without being performance, which is what breaks
 * every simpler approach: divide by the opening balance and a year that
 * received deposits reads as a catastrophic loss; let funding raise the
 * high-water mark and topping up a losing account manufactures drawdown.
 *
 * Compounding each trade's return on the balance that was actually at risk
 * when it was taken, and letting funding move the balance without touching
 * the index, is the one model where Year (which spans deposits) stays
 * comparable to Day (which does not).
 */
export function buildReturnIndex(trades, deposits) {
  let balance = 0;
  let index = 1;
  return buildTimeline(trades, deposits).map((e) => {
    // A trade the logged balance cannot account for — taken with nothing
    // logged in the account, or losing more than it held — means funding is
    // missing from the log, so its return on the real balance is unknown.
    // Leave the index alone for it. Clamping it to 0 instead pinned the index
    // at 0 forever, so every later Day/Week/Month read 0% and Year -100%.
    if (!e.funding && balance > 0 && e.delta > -balance) index *= 1 + e.delta / balance;
    balance += e.delta;
    return { date: e.date, index };
  });
}

// All-time drawdown of the return index, so funding never registers as either
// a loss or a recovery.
export function maxDrawdownPercent(returnIndex) {
  let peak = 0;
  let maxDD = 0;
  for (const p of returnIndex) {
    if (p.index > peak) peak = p.index;
    if (peak > 0 && p.index < peak) maxDD = Math.max(maxDD, ((peak - p.index) / peak) * 100);
  }
  return maxDD;
}

// Account balance just before `date`: all funding and trades strictly earlier.
export function balanceBefore(trades, deposits, date) {
  let balance = 0;
  for (const e of buildTimeline(trades, deposits)) {
    if (e.date >= date) break;
    balance += e.delta;
  }
  return balance;
}

/**
 * Net trading P&L since `start` as a percent of the capital put to work over
 * that span: the balance at `start` plus funding since, net of withdrawals.
 *
 * Used for Year instead of the return index. Compounding needs an accurate
 * balance at every trade, and months of unlogged deposits make a long-span
 * index read as a near-total wipeout. Dollars in versus dollars made does
 * not depend on the balance at any one moment.
 */
export function capitalReturnPercent(trades, deposits, start) {
  let capital = 0;
  let pnl = 0;
  for (const e of buildTimeline(trades, deposits)) {
    if (e.date < start || e.funding) capital += e.delta;
    else pnl += e.delta;
  }
  return capital > 0 ? (pnl / capital) * 100 : 0;
}

// Records with no accountId (tests, older callers) share one balance.
const accountKey = (event) => (event.funding ? event.deposit : event.trade).accountId ?? '';

// trade id → balance of that trade's own account immediately before it was
// taken. Accounts are separate pots of money, so a swing-account loss is never
// measured against the scalping account's balance, or the two combined.
export function balancesBeforeTrades(trades, deposits) {
  const map = new Map();
  const balances = new Map();
  for (const e of buildTimeline(trades, deposits)) {
    const key = accountKey(e);
    const balance = balances.get(key) || 0;
    if (!e.funding && e.trade.id) map.set(e.trade.id, balance);
    balances.set(key, balance + e.delta);
  }
  return map;
}

/**
 * How much of the account a trade lost, as a percent of the balance before it.
 *
 * This is what a "max risk per trade" limit means. pnlPercent is the leveraged
 * return on margin — at 40x a 0.5% move is -20% — and comparing it to an
 * account-risk limit flagged most losses as over-risk when they were not.
 * Null when the balance is unknown (no deposits logged yet).
 */
export function accountLossPercent(trade, balanceMap) {
  if (trade.result !== 'loss') return null;
  const balance = balanceMap.get(trade.id);
  if (!(balance > 0)) return null;
  return (Math.abs(toNumber(trade.gainLoss)) / balance) * 100;
}

export function isOverRisk(trade, maxRiskPercent, balanceMap) {
  if (!(maxRiskPercent > 0)) return false;
  const lossPercent = accountLossPercent(trade, balanceMap);
  return lossPercent !== null && lossPercent > maxRiskPercent;
}

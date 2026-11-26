/**
 * Trading accounts: separate pots of money, each with its own balance.
 *
 * Stored as `accounts` on the settings/user doc. Each trade and deposit
 * carries an `accountId`. Records written before accounts existed have none,
 * and are resolved here at read time rather than migrated:
 *
 *   - a trade tagged with an exchange goes to the account on that exchange
 *   - anything else goes to the legacy account (Hyperliquid), which is where
 *     every trade and deposit lived before
 *
 * Every balance-based figure (risk %, scratch band, R) is measured against the
 * trade's own account, never against the combined total.
 */
export const LEGACY_ACCOUNT_ID = 'hyperliquid';
export const ALL_ACCOUNTS = 'all';

export const DEFAULT_ACCOUNTS = [
  { id: 'hyperliquid', name: 'Hyperliquid', exchange: 'hyperliquid' },
  { id: 'bitunix', name: 'Bitunix', exchange: 'bitunix' },
];

export function normalizeAccounts(raw) {
  if (!Array.isArray(raw)) return DEFAULT_ACCOUNTS;
  const seen = new Set();
  const accounts = raw
    .filter((a) => a && typeof a.id === 'string' && a.id && !seen.has(a.id) && seen.add(a.id))
    .map((a) => ({
      id: a.id,
      name: String(a.name || a.id),
      exchange: a.exchange || null,
      // Hyperliquid sync: the public wallet address, and the time (ms) to
      // import trades from. Only present once set.
      ...(a.wallet ? { wallet: String(a.wallet) } : {}),
      ...(a.syncFrom ? { syncFrom: Number(a.syncFrom) } : {})
    }));
  return accounts.length > 0 ? accounts : DEFAULT_ACCOUNTS;
}

export function legacyAccountId(accounts) {
  return accounts.some((a) => a.id === LEGACY_ACCOUNT_ID) ? LEGACY_ACCOUNT_ID : accounts[0]?.id;
}

export function resolveTradeAccount(trade, accounts) {
  if (trade.accountId && accounts.some((a) => a.id === trade.accountId)) return trade.accountId;
  const byExchange = trade.exchange && accounts.find((a) => a.exchange === trade.exchange);
  return byExchange ? byExchange.id : legacyAccountId(accounts);
}

export function resolveDepositAccount(deposit, accounts) {
  if (deposit.accountId && accounts.some((a) => a.id === deposit.accountId)) return deposit.accountId;
  return legacyAccountId(accounts);
}

export const accountName = (accounts, id) => accounts.find((a) => a.id === id)?.name || id || '';

/** A url-safe id from a name, unique among existing accounts. */
export function newAccountId(name, accounts) {
  const base = String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'account';
  let id = base;
  for (let n = 2; accounts.some((a) => a.id === id) || id === ALL_ACCOUNTS; n += 1) id = `${base}-${n}`;
  return id;
}


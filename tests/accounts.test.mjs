import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ACCOUNTS,
  normalizeAccounts,
  resolveDepositAccount,
  resolveTradeAccount,
  newAccountId
} from '../src/utils/accounts.js';
import { balancesBeforeTrades } from '../src/utils/accountMath.js';
import { withOutcomes } from '../src/utils/outcome.js';

const accounts = DEFAULT_ACCOUNTS;

test('records from before accounts existed resolve without being rewritten', () => {
  assert.equal(resolveTradeAccount({}, accounts), 'hyperliquid');
  assert.equal(resolveTradeAccount({ exchange: 'hyperliquid' }, accounts), 'hyperliquid');
  assert.equal(resolveTradeAccount({ exchange: 'bitunix' }, accounts), 'bitunix');
  // An exchange with no account of its own stays in the original account.
  assert.equal(resolveTradeAccount({ exchange: 'bingx' }, accounts), 'hyperliquid');
  assert.equal(resolveDepositAccount({}, accounts), 'hyperliquid');
});

test('an explicit account wins, unless that account was removed', () => {
  assert.equal(resolveTradeAccount({ accountId: 'bitunix', exchange: 'hyperliquid' }, accounts), 'bitunix');
  assert.equal(resolveTradeAccount({ accountId: 'gone' }, accounts), 'hyperliquid');
  assert.equal(resolveDepositAccount({ accountId: 'bitunix' }, accounts), 'bitunix');
  assert.equal(resolveDepositAccount({ accountId: 'gone' }, accounts), 'hyperliquid');
});

test('settings without accounts fall back to the defaults', () => {
  assert.deepEqual(normalizeAccounts(undefined), DEFAULT_ACCOUNTS);
  assert.deepEqual(normalizeAccounts([]), DEFAULT_ACCOUNTS);
  assert.deepEqual(normalizeAccounts([{ id: 'a', name: 'A' }, { id: 'a', name: 'dup' }]), [{ id: 'a', name: 'A', exchange: null }]);
});

test('new account ids are unique and never "all"', () => {
  assert.equal(newAccountId('Bitunix', accounts), 'bitunix-2');
  assert.equal(newAccountId('All', accounts), 'all-2');
  assert.equal(newAccountId('Swing Pot', accounts), 'swing-pot');
});

const day = (n) => new Date(Date.UTC(2026, 10, n, 12));
const deposits = [
  { id: 'd1', type: 'deposit', amount: 1000, date: day(1), accountId: 'hyperliquid' },
  { id: 'd2', type: 'deposit', amount: 200, date: day(2), accountId: 'bitunix' }
];
const trades = [
  { id: 'h1', gainLoss: 50, result: 'win', tradeDate: day(3), accountId: 'hyperliquid' },
  { id: 'b1', gainLoss: -20, result: 'loss', tradeDate: day(4), accountId: 'bitunix' },
  { id: 'b2', gainLoss: 0.8, result: 'win', tradeDate: day(5), accountId: 'bitunix' }
];

test('each trade is measured against its own account balance', () => {
  const map = balancesBeforeTrades(trades, deposits);
  assert.equal(map.get('h1'), 1000);
  // Not 1250: the Hyperliquid money and P&L are a different pot.
  assert.equal(map.get('b1'), 200);
  assert.equal(map.get('b2'), 180);
});

test('scratches use the trade’s own account balance', () => {
  // $0.80 is 0.44% of the $180 Bitunix balance — inside a 0.5% band — but
  // would be far smaller against the combined $1,230.
  const out = withOutcomes(trades, deposits, 0.5);
  assert.equal(out.find((t) => t.id === 'b2').outcome, 'scratch');
  assert.equal(out.find((t) => t.id === 'b1').outcome, 'loss');
  assert.equal(out.find((t) => t.id === 'h1').outcome, 'win');
});

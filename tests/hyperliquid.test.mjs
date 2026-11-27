import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRoundTrips, planSync, tripFields, isWalletAddress } from '../src/utils/hyperliquid.js';

let tid = 1;
const fill = (time, side, sz, px, startPosition, extra = {}) => ({
  coin: 'BTC', time, side, sz: String(sz), px: String(px), startPosition: String(startPosition),
  fee: '0.5', closedPnl: '0', dir: 'Open Long', tid: tid++, ...extra
});

test('scale-in and partial closes make one round trip', () => {
  const { closed, open } = buildRoundTrips([
    fill(1, 'B', 0.01, 100000, 0),
    fill(2, 'B', 0.01, 98000, 0.01),
    fill(3, 'A', 0.01, 101000, 0.02, { closedPnl: '20' }),
    fill(4, 'A', 0.01, 102000, 0.01, { closedPnl: '30' })
  ]);
  assert.equal(open.length, 0);
  assert.equal(closed.length, 1);
  const t = closed[0];
  assert.equal(t.direction, 'long');
  assert.equal(t.entryPrice, 99000);
  assert.equal(t.exitPrice, 101500);
  assert.equal(t.size, 0.02);
  assert.equal(t.grossPnl, 50);
  assert.equal(t.fees, 2);
  assert.equal(t.netPnl, 48);
  assert.equal(t.openTime, 1);
  assert.equal(t.closeTime, 4);
});

test('a flip closes the long and opens a short with the remainder', () => {
  const { closed, open } = buildRoundTrips([
    fill(1, 'B', 0.01, 100000, 0, { fee: '1' }),
    fill(2, 'A', 0.03, 99000, 0.01, { closedPnl: '-10', fee: '3', dir: 'Long > Short' })
  ]);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].netPnl, -12); // -10 minus 1 open fee and a third of the flip fee
  assert.equal(open.length, 1);
  assert.equal(open[0].direction, 'short');
  assert.equal(open[0].size, 0.02);
  assert.equal(open[0].entryPrice, 99000);
  assert.equal(open[0].fees, 2);
});

test('a position already open when the window starts is skipped, not half-imported', () => {
  const { closed } = buildRoundTrips([
    fill(1, 'A', 0.01, 100000, 0.01, { closedPnl: '5' }),
    fill(2, 'A', 0.01, 99000, 0),
    fill(3, 'B', 0.01, 98000, -0.01, { closedPnl: '10' })
  ]);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].direction, 'short');
  assert.equal(closed[0].grossPnl, 10);
});

test('fills in one millisecond keep execution order, not fill-id order', () => {
  // Real case: the large close has the higher id but executed first.
  const { closed, open } = buildRoundTrips([
    fill(1, 'B', 0.09924, 58237, 0, { tid: 500 }),
    fill(2, 'A', 0.08755, 57755, 0.09924, { closedPnl: '-42.155325', tid: 900 }),
    fill(2, 'A', 0.01169, 57755, 0.01169, { closedPnl: '-5.628735', tid: 100 })
  ]);
  assert.equal(open.length, 0);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].grossPnl, -47.78406);
  assert.equal(closed[0].size, 0.09924);
});

test('spot fills and settlements are ignored', () => {
  const { closed, open } = buildRoundTrips([
    fill(1, 'B', 5, 1, 0, { coin: '@107' }),
    fill(2, 'B', 5, 1, 0, { coin: 'PURR/USDC' }),
    fill(3, 'A', 5, 1, 5, { dir: 'Settlement' })
  ]);
  assert.equal(closed.length + open.length, 0);
});

const trip = { id: 'hl-BTC-9', coin: 'BTC', direction: 'long', openTime: Date.UTC(2026, 10, 20, 10), closeTime: Date.UTC(2026, 10, 20, 14), entryPrice: 90000, exitPrice: 91000, size: 0.01, fees: 0.8, grossPnl: 10, netPnl: 9.2 };

test('sync closes a hand-logged open position instead of duplicating it', () => {
  const open = { id: 'o1', status: 'open', ticker: 'BTC', direction: 'long', tradeDate: new Date(Date.UTC(2026, 10, 20, 9)) };
  const [action] = planSync([trip], [open]);
  assert.equal(action.type, 'close');
  assert.equal(action.trade.id, 'o1');
});

test('sync links a trade already logged by hand', () => {
  const manual = { id: 'm1', ticker: 'BTC', direction: 'long', entryPrice: 90050, gainLoss: 9, tradeDate: new Date(Date.UTC(2026, 10, 20, 15)) };
  assert.equal(planSync([trip], [manual])[0].type, 'link');
  // A different trade the same day is not a match.
  assert.equal(planSync([trip], [{ ...manual, entryPrice: 88000 }])[0].type, 'create');
  assert.equal(planSync([trip], [{ ...manual, direction: 'short' }])[0].type, 'create');
});

test('a trip already synced is skipped', () => {
  assert.deepEqual(planSync([trip], [{ id: 'x', hlTripId: 'hl-BTC-9' }]), []);
});

test('a synced trade reopened by a stale edit is closed again', () => {
  const [action] = planSync([trip], [{ id: 'x', hlTripId: 'hl-BTC-9', status: 'open', ticker: 'BTC', direction: 'long' }]);
  assert.equal(action.type, 'close');
  assert.equal(action.trade.id, 'x');
});

test('trip fields carry net P&L and the leveraged move', () => {
  const f = tripFields(trip, 20);
  assert.equal(f.gainLoss, 9.2);
  assert.equal(f.result, 'win');
  assert.ok(Math.abs(f.pnlPercent - 22.222) < 0.01);
});

test('wallet addresses are validated', () => {
  assert.ok(isWalletAddress('0x' + 'a'.repeat(40)));
  assert.ok(!isWalletAddress('0x123'));
  assert.ok(!isWalletAddress(''));
});

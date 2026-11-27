import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeWaveTrend } from '../src/utils/waveTrend.js';

// A seeded random walk: deterministic, and choppy enough for every signal.
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
let p = 60000;
const candles = Array.from({ length: 500 }, (_, i) => {
  const open = p;
  p += (rnd() - 0.5) * 120;
  return [1_700_000_000 + i * 600, open, Math.max(open, p) + rnd() * 40, Math.min(open, p) - rnd() * 40, p];
});

test('series line up with the candles and warm up like Pine', () => {
  const w = computeWaveTrend(candles);
  for (const k of ['wt1', 'wt2', 'vwap', 'mf']) assert.equal(w[k].length, candles.length);
  assert.equal(w.wt1[79][1], null); // warm-up hidden
  assert.notEqual(w.wt1[80][1], null);
  const raw = computeWaveTrend(candles, { warmup: 0 });
  assert.equal(raw.mf[58][1], null); // money flow needs 60 bars
  assert.notEqual(raw.mf[59][1], null);
  assert.ok(w.crosses.every((x) => x.t >= candles[80][0]));
  const [t, v] = w.vwap[200];
  assert.equal(t, candles[200][0]);
  assert.ok(Math.abs(v - (w.wt1[200][1] - w.wt2[200][1])) < 1e-9);
});

test('crosses alternate and trigger arrows fire on both sides', () => {
  const w = computeWaveTrend(candles);
  assert.ok(w.crosses.length > 4);
  w.crosses.slice(1).forEach((c, i) => assert.notEqual(c.dir, w.crosses[i].dir));
  assert.ok(w.triggers.some((x) => x.dir === 'bull'));
  assert.ok(w.triggers.some((x) => x.dir === 'bear'));
  // One arrow per wave: never two of the same side on consecutive bars.
  const idx = new Map(candles.map(([t], i) => [t, i]));
  w.triggers.slice(1).forEach((x, i) => {
    const p = w.triggers[i];
    assert.ok(!(p.dir === x.dir && idx.get(x.t) - idx.get(p.t) === 1));
  });
});

test('no arrow on a candle that is still forming', () => {
  const all = computeWaveTrend(candles).triggers.map((x) => x.t);
  const last = candles.at(-1)[0];
  // Find a cut where the last bar carries an arrow, then mark it unclosed.
  const cutAt = candles.findIndex(([t]) => all.includes(t));
  const cut = candles.slice(0, cutAt + 1);
  assert.ok(computeWaveTrend(cut).triggers.some((x) => x.t === cut.at(-1)[0]));
  assert.ok(!computeWaveTrend(cut, { lastClosed: false }).triggers.some((x) => x.t === cut.at(-1)[0]));
  assert.ok(last);
});

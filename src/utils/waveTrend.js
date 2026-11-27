/**
 * WaveTrend (Skylab) — a line-for-line port of George's TradingView script
 * "WaveTrend (Skylab)" (VuManChu Cipher B-style formulas, as Skylab's
 * mc_compute.py draws them). Computed here from the review chart's candles so
 * the panel matches TradingView exactly.
 *
 * Pine semantics kept: ta.ema seeds from the first value and goes na with its
 * input; ta.sma is na until it has `len` values; a trigger arrow only marks a
 * closed bar, on the first bar of each trigger.
 */
export const WT_DEFAULTS = {
  chlen: 9,
  avglen: 12,
  malen: 3,
  trigLb: 40,
  flatEps: 0.05,
  mfLen: 60,
  mfMult: 150,
  mfPosY: 2.5,
  // Bars hidden at the start while the averages settle. TradingView starts
  // years back so its warm-up is never on screen. The review chart fetches
  // 80 extra bars for this, and by bar 80 WT2 matches Skylab's to 0.002.
  warmup: 80,
  // George's BTC 10m levels (0 = hidden).
  levels: { s1: 67.3, s2: 80.2, l1: -62.0, l2: -75.4 },
};

const isNa = (v) => v === null || v === undefined || Number.isNaN(v);

function ema(src, len) {
  const a = 2 / (len + 1);
  const out = new Array(src.length).fill(null);
  for (let i = 0; i < src.length; i++) {
    const prev = i > 0 ? out[i - 1] : null;
    if (isNa(src[i])) out[i] = null;
    else out[i] = isNa(prev) ? src[i] : a * src[i] + (1 - a) * prev;
  }
  return out;
}

function sma(src, len) {
  const out = new Array(src.length).fill(null);
  for (let i = len - 1; i < src.length; i++) {
    let sum = 0;
    let ok = true;
    for (let k = i - len + 1; k <= i; k++) {
      if (isNa(src[k])) { ok = false; break; }
      sum += src[k];
    }
    if (ok) out[i] = sum / len;
  }
  return out;
}

/** Trigger pattern on bar i: 1 bull, -1 bear, 0 none. Bear wins a tie. */
function pattern(wt2, i, trigLb, flatEps) {
  const at = (k) => (k >= 0 && k < wt2.length ? wt2[k] : null);
  const cur = at(i);
  const prev = at(i - 1);
  const d = isNa(cur) || isNa(prev) ? null : cur - prev;
  const up = d !== null && d > flatEps;
  const dn = d !== null && d < -flatEps;
  let lo1 = null, lo2 = null, hi1 = null, hi2 = null;
  for (let j = 1; j <= trigLb; j++) {
    const a = at(i - j - 1);
    const w = at(i - j);
    const b = at(i - j + 1);
    if (isNa(a) || isNa(w) || isNa(b)) continue;
    if (w < 0 && w <= a && w < b) {
      if (lo1 === null) lo1 = w;
      else if (lo2 === null) lo2 = w;
    }
    if (w > 0 && w >= a && w > b) {
      if (hi1 === null) hi1 = w;
      else if (hi2 === null) hi2 = w;
    }
  }
  const bull = lo2 !== null && lo1 > lo2 && up;
  const bear = hi2 !== null && hi1 < hi2 && dn;
  return bear ? -1 : bull ? 1 : 0;
}

/**
 * candles: [[time, open, high, low, close], ...] oldest first.
 * lastClosed: false when the last candle is still forming (no arrow on it).
 */
export function computeWaveTrend(candles, { lastClosed = true, ...opts } = {}) {
  const o = { ...WT_DEFAULTS, ...opts };
  const n = candles.length;
  const src = candles.map(([, , h, l, c]) => (h + l + c) / 3);
  const esa = ema(src, o.chlen);
  const de = ema(src.map((v, i) => (isNa(esa[i]) ? null : Math.abs(v - esa[i]))), o.chlen);
  const ci = src.map((v, i) => (isNa(de[i]) || de[i] === 0 ? null : (v - esa[i]) / (0.015 * de[i])));
  const wt1 = ema(ci, o.avglen);
  const wt2 = sma(wt1, o.malen);
  const vwap = wt1.map((v, i) => (isNa(v) || isNa(wt2[i]) ? null : v - wt2[i]));

  const rawMf = candles.map(([, op, h, l, c]) => (h !== l ? ((c - op) / (h - l)) * o.mfMult : 0));
  const mf = sma(rawMf, o.mfLen).map((v) => (isNa(v) ? null : v - o.mfPosY));

  const crosses = [];
  const triggers = [];
  let patPrev = 0;
  for (let i = 0; i < n; i++) {
    const t = candles[i][0];
    if (i < o.warmup) { patPrev = pattern(wt2, i, o.trigLb, o.flatEps); continue; }
    if (i > 0 && ![wt1[i - 1], wt2[i - 1], wt1[i], wt2[i]].some(isNa)) {
      if (wt1[i - 1] <= wt2[i - 1] && wt1[i] > wt2[i]) crosses.push({ t, dir: 'up', value: wt2[i] });
      else if (wt1[i - 1] >= wt2[i - 1] && wt1[i] < wt2[i]) crosses.push({ t, dir: 'down', value: wt2[i] });
    }
    const pat = pattern(wt2, i, o.trigLb, o.flatEps);
    const confirmed = i < n - 1 || lastClosed;
    if (confirmed && pat !== 0 && pat !== patPrev) triggers.push({ t, dir: pat === 1 ? 'bull' : 'bear', value: wt2[i] });
    patPrev = pat;
  }

  const series = (arr) => candles.map(([t], i) => [t, i < o.warmup || isNa(arr[i]) ? null : arr[i]]);
  return { wt1: series(wt1), wt2: series(wt2), vwap: series(vwap), mf: series(mf), crosses, triggers, levels: o.levels };
}

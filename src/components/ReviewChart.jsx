import { useEffect, useRef, useState } from 'react';
import { createChart, CrosshairMode, LineStyle } from 'lightweight-charts';
import { fetchChartData, TF_SECONDS, tradeTimes, windowEnd } from '../utils/chartData';
import { computeWaveTrend } from '../utils/waveTrend';

// Chart Lab's colours for the layers George already reads, so the two charts
// look the same; surfaces and text follow this app's theme.
const C = {
  bg: '#131316', text: '#8A8A93', border: 'rgba(255,255,255,0.07)',
  up: '#E4E4E7', down: '#3B82F6',
  ema200: '#E05252', ema400: '#3FB37F', ema5: '#A78BFA', ema13: '#F472B6', ema89: '#FB923C',
  bull: '#34D399', bear: '#F87171', liq: '#FBBF24', session: '#FF5D00', takeout: '#F23645',
  // WaveTrend (Skylab), as the TradingView script draws it.
  wt1: '#A8D4FF', wt1Fill: '#60AAFF', wt2: '#1E4E9C', wt2Fill: '#143078',
  mfUp: '#4CAF50', mfDown: '#E53935', dotUp: '#26D07C', dotDown: '#F23645', trigger: '#FFD60A',
  entry: '#60A5FA', stop: '#F87171', target: '#34D399', win: '#34D399', loss: '#F472B6',
};

export const LAYERS = [
  { id: 'wt', label: 'WaveTrend', color: C.wt1 },
  { id: 'skyline', label: 'Skyline', color: C.bull },
  { id: 'nyliq', label: 'NY Liq Suite', color: C.liq },
  { id: 'sessions', label: 'Sessions', color: C.session },
  { id: 'ema', label: 'EMA 200/400', color: C.ema200 },
  { id: 'ribbon', label: 'EMA 5/13/89', color: C.ema5 },
];

const fmtTime = (t) => new Date(t * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function baseOptions(height) {
  return {
    height,
    autoSize: true,
    layout: { background: { color: C.bg }, textColor: C.text, fontFamily: "'JetBrains Mono', ui-monospace, monospace", fontSize: 11 },
    grid: { vertLines: { visible: false }, horzLines: { visible: false } },
    crosshair: { mode: CrosshairMode.Normal },
    rightPriceScale: { borderColor: C.border },
    timeScale: { borderColor: C.border, timeVisible: true, secondsVisible: false, rightOffset: 6 },
    localization: { timeFormatter: fmtTime },
  };
}

/** '#RRGGBB' → rgba() at the given opacity. */
const alpha = (hex, a) => {
  const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
};

/** [[t, v]] pairs → line data on the candle times; gaps become whitespace. */
const toLine = (pairs) => (pairs || []).map(([time, value]) => (value === null || value === undefined ? { time } : { time, value }));

/**
 * Asks for every layer, and if Chart Lab refuses one it doesn't have yet
 * ("unknown layer sessions (layers: …)"), asks again without it, so a layer
 * added here first never blanks the whole chart.
 */
async function fetchSeries(params, layerIds) {
  let ids = [...layerIds];
  for (let attempt = 0; attempt < layerIds.length; attempt++) {
    try {
      return await fetchChartData('series', { ...params, layers: ids.join(',') });
    } catch (error) {
      const unknown = /unknown layer[s]?\s+([a-z0-9_]+)/i.exec(error.message || '')?.[1];
      if (!unknown || !ids.includes(unknown)) throw error;
      ids = ids.filter((id) => id !== unknown);
    }
  }
  throw new Error('Chart Lab refused every layer.');
}

/** Index of the last candle that opened at or before `t`. */
function candleAt(candles, t) {
  let lo = 0, hi = candles.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid][0] <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found;
}

/**
 * Where to put a marker whose time is only a guess: the nearest candle at or
 * before `before` whose range holds the price, ±0.1% (BingX candles against
 * fills on other exchanges). The trade feed's snapping rule.
 */
function snapByPrice(candles, price, before) {
  if (!price) return -1;
  const tol = price * 0.001;
  for (let i = candleAt(candles, before); i >= 0; i--) {
    const [, , h, l] = candles[i];
    if (l - tol <= price && price <= h + tol) return i;
  }
  return -1;
}

/**
 * The selected trade on Chart Lab's candles and indicators. Calls `onState`
 * with { status: 'loading' | 'ready' | 'error', error, data } so the page can
 * fall back to the screenshots when the data isn't there.
 */
function ReviewChart({ asset, tf, trade, layers, onState }) {
  const mainRef = useRef(null);
  const wtRef = useRef(null);
  const charts = useRef(null);
  const [data, setData] = useState(null);

  // Fetch the window for this trade.
  useEffect(() => {
    let cancelled = false;
    setData(null);
    onState?.({ status: 'loading' });
    const to = trade ? windowEnd(trade, tf) : undefined;
    fetchSeries({ asset, tf, to, bars: 320 }, LAYERS.map((l) => l.id))
      .catch(async (error) => {
        // The local dev server has no /api functions; draw sample data so the
        // page can be worked on. Never used in a deployed build.
        if (import.meta.env.DEV) {
          const { mockSeries } = await import('../utils/chartMock');
          return mockSeries({ asset, tf, trade, to });
        }
        throw error;
      })
      .then((d) => {
        if (cancelled) return;
        setData(d);
        onState?.({ status: 'ready', data: d });
      })
      .catch((error) => { if (!cancelled) onState?.({ status: 'error', error: error.message }); });
    return () => { cancelled = true; };
  }, [asset, tf, trade?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Build both charts once per data set.
  useEffect(() => {
    if (!data || !mainRef.current || !wtRef.current) return undefined;
    const candles = data.candles || [];
    const L = data.layers || {};

    const main = createChart(mainRef.current, baseOptions(420));
    // The WaveTrend panel follows the main chart: it can't be scrolled or
    // zoomed on its own, so its resizing (e.g. from hidden to shown) never
    // pushes a range back onto the main chart.
    const wt = createChart(wtRef.current, {
      ...baseOptions(170),
      timeScale: { ...baseOptions(170).timeScale, visible: false },
      handleScroll: false, handleScale: false,
    });

    const line = (chart, color, extra = {}) => chart.addLineSeries({ color, lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, ...extra });
    const groups = { ema: [], ribbon: [], skyline: [], nyliq: [], sessions: [] };

    // Draw order: context lines under the candles.
    if (L.ema) {
      groups.ema.push(line(main, C.ema200, { lineWidth: 2 }), line(main, C.ema400, { lineWidth: 2 }));
      groups.ema[0].setData(toLine(L.ema.ema200));
      groups.ema[1].setData(toLine(L.ema.ema400));
    }
    if (L.ribbon) {
      const [a, b, c] = [line(main, C.ema5), line(main, C.ema13), line(main, C.ema89, { lineWidth: 2 })];
      a.setData(toLine(L.ribbon.ema5)); b.setData(toLine(L.ribbon.ema13)); c.setData(toLine(L.ribbon.ema89));
      groups.ribbon.push(a, b, c);
    }
    if (L.skyline) {
      const regime = new Map((L.skyline.regime || []).map(([t, r]) => [t, r]));
      const s = line(main, C.bull, { lineWidth: 2 });
      s.setData((L.skyline.line || []).map(([time, value]) => (value === null
        ? { time }
        : { time, value, color: regime.get(time) === 'BEAR' ? C.bear : C.bull })));
      groups.skyline.push(s);
    }
    // NY Liq Suite and Sessions arrive as drawing primitives (CHART_DATA.md).
    // A box is a baseline series filled between its high and low over its
    // span; lines run to their end, or the right edge.
    const times = candles.map((c) => c[0]);
    const span = (start, end, value) => times.map((time) => (time >= start && (end === null || time <= end) ? { time, value } : { time }));
    const drawPrimitives = (group, prim, fallback, maxBoxes) => {
      for (const box of (prim.boxes || []).slice(-maxBoxes)) {
        const color = box.color || fallback;
        const fill = main.addBaselineSeries({
          baseValue: { type: 'price', price: box.low },
          topLineColor: color, topFillColor1: alpha(color, 0.13), topFillColor2: alpha(color, 0.13),
          bottomLineColor: 'transparent', bottomFillColor1: 'transparent', bottomFillColor2: 'transparent',
          lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, baseLineVisible: false,
          title: box.done === false ? `${box.label || ''} (live)` : '',
        });
        fill.setData(span(box.start, box.end, box.high));
        const low = line(main, alpha(color, 0.6));
        low.setData(span(box.start, box.end, box.low));
        groups[group].push(fill, low);
      }
      for (const ln of (prim.lines || []).slice(-10)) {
        const s = line(main, ln.color || fallback, { lineStyle: ln.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed, title: ln.label || '' });
        s.setData(span(ln.start, ln.end, ln.price));
        groups[group].push(s);
      }
    };
    if (L.nyliq) drawPrimitives('nyliq', L.nyliq, C.liq, 8);
    if (L.sessions) drawPrimitives('sessions', L.sessions, C.session, 45);

    const candleSeries = main.addCandlestickSeries({
      upColor: C.up, downColor: C.down, wickUpColor: C.up, wickDownColor: C.down, borderVisible: false,
    });
    candleSeries.setData(candles.map(([time, open, high, low, close]) => ({ time, open, high, low, close })));

    // Trade markers and levels. Markers are kept per layer so a toggle can
    // take a layer's markers off with its lines.
    const markers = { trade: [], skyline: [], nyliq: [], sessions: [] };
    let focus = null;
    if (trade) {
      const short = trade.direction === 'short';
      const { entry, entrySource, exit, exitSource, logged } = tradeTimes(trade);
      const guess = (src) => !src || ['unknown', 'logged', 'screenshot-unverified'].includes(src);
      const ei = entry && !guess(entrySource) ? candleAt(candles, entry) : snapByPrice(candles, trade.entryPrice, entry || logged || exit || Infinity);
      const xi = exit && !guess(exitSource) ? candleAt(candles, exit) : snapByPrice(candles, trade.exitPrice, logged || exit || Infinity);
      const loss = (Number(trade.gainLoss) || 0) < 0;
      if (ei >= 0) {
        markers.trade.push({ time: candles[ei][0], position: short ? 'aboveBar' : 'belowBar', shape: short ? 'arrowDown' : 'arrowUp', color: short ? C.loss : C.win, text: short ? 'my S' : 'my L' });
      }
      if (xi >= 0) {
        markers.trade.push({ time: candles[xi][0], position: short ? 'belowBar' : 'aboveBar', shape: 'square', color: loss ? C.loss : C.win, text: 'exit' });
      }
      const add = (price, title, color, lineStyle) => {
        if (Number(price) > 0) candleSeries.createPriceLine({ price: Number(price), title, color, lineWidth: 1, lineStyle, axisLabelVisible: true });
      };
      add(trade.entryPrice, 'entry', C.entry, LineStyle.Solid);
      add(trade.stopLoss, 'stop', C.stop, LineStyle.Dotted);
      add(trade.targetPrice, 'target', C.target, LineStyle.Dashed);
      add(trade.exitPrice, 'exit', loss ? C.loss : C.win, LineStyle.LargeDashed);
      if (ei >= 0 || xi >= 0) focus = [Math.max(0, (ei >= 0 ? ei : xi) - 70), Math.min(candles.length - 1, (xi >= 0 ? xi : ei) + 30)];
    }
    if (L.skyline?.flips) {
      for (const f of L.skyline.flips) markers.skyline.push({ time: f.t, position: f.to === 'BULL' ? 'belowBar' : 'aboveBar', shape: 'circle', color: f.to === 'BULL' ? C.bull : C.bear, size: 0.6 });
    }
    if (L.sessions?.markers) {
      for (const m of L.sessions.markers) markers.sessions.push({ time: m.t, position: m.position === 'below' ? 'belowBar' : 'aboveBar', shape: 'circle', color: m.color || C.takeout, text: m.text || '×', size: 0.4 });
    }
    if (L.nyliq?.markers) {
      for (const m of L.nyliq.markers) markers.nyliq.push({ time: m.t, position: m.position === 'below' ? 'belowBar' : 'aboveBar', shape: 'circle', color: m.color || C.liq, text: m.text || '', size: 0.5 });
    }

    // WaveTrend panel: whitespace on every candle so both charts share bar
    // indexes. Computed here from the candles (utils/waveTrend) so it is the
    // same indicator as George's TradingView script.
    const wtAxis = wt.addLineSeries({ visible: false });
    wtAxis.setData(candles.map(([time]) => ({ time })));
    if (candles.length) {
      const tfSec = TF_SECONDS[tf] || 600;
      const lastClosed = (candles[candles.length - 1][0] + tfSec) * 1000 <= Date.now();
      const W = computeWaveTrend(candles, { lastClosed });
      // A wave: the line, filled to zero. Pine's transparency t is opacity 1 - t/100.
      const wave = (color, lineColor, opacity, extra = {}) => wt.addBaselineSeries({
        baseValue: { type: 'price', price: 0 },
        topLineColor: lineColor, bottomLineColor: lineColor,
        topFillColor1: alpha(color, opacity), topFillColor2: alpha(color, opacity),
        bottomFillColor1: alpha(color, opacity), bottomFillColor2: alpha(color, opacity),
        lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, baseLineVisible: false,
        ...extra,
      });
      wave(C.wt1Fill, C.wt1, 0.7).setData(toLine(W.wt1));
      const wt2 = wave(C.wt2Fill, C.wt2, 0.75);
      wt2.setData(toLine(W.wt2));
      wave('#FFFFFF', '#FFFFFF', 0.85).setData(toLine(W.vwap));
      // Money flow: green above zero, red below.
      wt.addBaselineSeries({
        baseValue: { type: 'price', price: 0 },
        topLineColor: alpha(C.mfUp, 0.9), bottomLineColor: alpha(C.mfDown, 0.9),
        topFillColor1: alpha(C.mfUp, 0.55), topFillColor2: alpha(C.mfUp, 0.55),
        bottomFillColor1: alpha(C.mfDown, 0.55), bottomFillColor2: alpha(C.mfDown, 0.55),
        lineWidth: 1, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false, baseLineVisible: false,
      }).setData(toLine(W.mf));

      wt2.createPriceLine({ price: 0, color: 'rgba(128,128,128,0.5)', lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: false });
      for (const price of Object.values(W.levels)) {
        if (price) wt2.createPriceLine({ price, color: 'rgba(160,160,160,0.7)', lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true });
      }
      // Lightweight Charts can't place a marker at a value, so the dots sit
      // on WT2 and the trigger arrows just above or below its wave.
      wt2.setMarkers([
        ...W.crosses.map((x) => ({ time: x.t, position: 'inBar', shape: 'circle', color: x.dir === 'up' ? C.dotUp : C.dotDown, size: 0.7 })),
        ...W.triggers.map((x) => ({ time: x.t, position: x.dir === 'bull' ? 'belowBar' : 'aboveBar', shape: x.dir === 'bull' ? 'arrowUp' : 'arrowDown', color: C.trigger, size: 1 })),
      ].sort((a, b) => a.time - b.time));
    }

    // Keep the WaveTrend panel on the main chart's bars.
    main.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      if (range) wt.timeScale().setVisibleLogicalRange(range);
    });
    if (focus) main.timeScale().setVisibleLogicalRange({ from: focus[0], to: focus[1] });
    else main.timeScale().fitContent();

    charts.current = { main, wt, groups, candleSeries, markers };
    return () => { main.remove(); wt.remove(); charts.current = null; };
  }, [data, trade?.id, tf]); // eslint-disable-line react-hooks/exhaustive-deps

  // Layer toggles only change visibility; nothing is refetched.
  useEffect(() => {
    const ch = charts.current;
    if (!ch) return;
    for (const [id, series] of Object.entries(ch.groups)) series.forEach((s) => s.applyOptions({ visible: Boolean(layers[id]) }));
    const shown = [...ch.markers.trade, ...['skyline', 'nyliq', 'sessions'].flatMap((id) => (layers[id] ? ch.markers[id] : []))];
    ch.candleSeries.setMarkers(shown.sort((a, b) => a.time - b.time));
    // Shown after starting hidden, the panel only has its width a frame
    // later: line it up with the main chart then.
    if (layers.wt) {
      requestAnimationFrame(() => {
        const range = ch.main.timeScale().getVisibleLogicalRange();
        if (range && charts.current === ch) ch.wt.timeScale().setVisibleLogicalRange(range);
      });
    }
  }, [layers, data]);

  const t = TF_SECONDS[tf] ? tf : '10m';
  return (
    <div className="min-w-0">
      <div ref={mainRef} className="h-[420px] w-full" aria-label={`${asset} ${t} chart`} role="img" />
      <div className={`border-t border-line ${layers.wt ? '' : 'hidden'}`}>
        <p className="px-3 pt-1.5 text-[11px] text-content-muted">WaveTrend (Skylab)</p>
        <div ref={wtRef} className="h-[170px] w-full" />
      </div>
    </div>
  );
}

export default ReviewChart;

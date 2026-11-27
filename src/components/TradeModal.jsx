import { useState, useEffect } from 'react';
import { X, Upload } from 'lucide-react';
import { collection, addDoc, serverTimestamp, getDocs, query, orderBy, limit, updateDoc, doc, getDoc, onSnapshot } from 'firebase/firestore';
import { db, storage } from '../config/firebase';
import { DEFAULT_MAX_INLINE_IMAGE_BYTES, MAX_IMAGE_SIZE_BYTES, uploadImageWithFallback } from '../utils/imageUpload';
import Modal from './ui/Modal';
import Button from './ui/Button';
import Select from './ui/Select';
import DateField from './ui/DateField';
import { EmotionPicker, TagInput } from './TradeTagFields';
import { TIMEFRAMES } from '../utils/tradeVenue';
import { useTrades } from '../context/TradesContext';
import { ALL_ACCOUNTS, resolveTradeAccount } from '../utils/accounts';

// The submit button lives in the Modal footer, outside the <form>, so it binds
// back to it by id.
const FORM_ID = 'trade-form';

// Two screenshots per trade: the chart when the entry was decided and the
// chart when it was closed. The entry chart keeps the original chartImageUrl
// field so trades logged before the split still show their screenshot.
const CHART_FIELDS = {
  entry: { url: 'chartImageUrl', source: 'chartImageSource' },
  exit: { url: 'exitChartImageUrl', source: 'exitChartImageSource' }
};
const emptyChart = { file: null, preview: null, remove: false };
// When Storage is unreachable a chart is stored inline in the trade document,
// which Firestore caps at 1 MiB. Both inline charts share this many
// characters, and a data URL is about 1.35 characters per byte of image.
const INLINE_CHART_BUDGET = 950 * 1024;
const INLINE_RESERVE = 400 * 1024;
const inlineChars = (url) => (typeof url === 'string' && url.startsWith('data:') ? url.length : 0);
const inlineCap = (otherChars) => Math.max(
  1,
  Math.min(DEFAULT_MAX_INLINE_IMAGE_BYTES, Math.floor((INLINE_CHART_BUDGET - otherChars) * 0.74))
);

function ChartSlot({ label, hint, buttonText, chart, onPick, onClear }) {
  return (
    <div>
      <label className="block text-content-secondary text-sm mb-2">
        {label} {hint && <span className="text-content-muted">{hint}</span>}
      </label>
      <div className="space-y-2">
        <label className="flex items-center justify-center w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-3 cursor-pointer hover:border-brand/50 transition-colors">
          <Upload size={18} className="mr-2 flex-shrink-0 text-content-secondary" />
          <span className="truncate text-content-secondary">
            {chart.file ? chart.file.name : buttonText}
          </span>
          <input
            type="file"
            accept="image/*"
            onChange={onPick}
            className="hidden"
          />
        </label>
        {chart.preview && (
          <div className="relative">
            <img
              src={chart.preview}
              alt={`${label} preview`}
              className="w-full rounded-lg"
            />
            <button
              type="button"
              onClick={onClear}
              className="absolute top-2 right-2 rounded-full bg-loss/90 p-1 text-canvas transition-colors hover:bg-loss"
            >
              <X size={16} />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const formatDateForInput = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const parseLocalDate = (dateString) => {
  const [year, month, day] = dateString.split('-').map(Number);
  return new Date(year, month - 1, day);
};

const mergeDateWithExistingTime = (dateString, existingDate) => {
  const merged = parseLocalDate(dateString);

  if (existingDate && !Number.isNaN(existingDate.getTime())) {
    merged.setHours(
      existingDate.getHours(),
      existingDate.getMinutes(),
      existingDate.getSeconds(),
      existingDate.getMilliseconds()
    );
  }

  return merged;
};

// Hyperliquid's "Closed PnL" on the close fill already has the closing fee
// taken out but not the opening one, so typing it in as net overstates the
// trade. Given the position size, net comes straight from the fills instead:
// price move × size, minus every fee paid on the way in and out.
const netFromFills = ({ direction, entryPrice, exitPrice, size, fee }) => {
  const entry = parseFloat(entryPrice);
  const exit = parseFloat(exitPrice);
  const qty = parseFloat(size);
  if (![entry, exit, qty].every((n) => Number.isFinite(n) && n > 0)) return null;
  const gross = (direction === 'short' ? entry - exit : exit - entry) * qty;
  const fees = parseFloat(fee) || 0;
  return { gross, fees, net: gross - fees };
};

const NET_INPUTS = new Set(['direction', 'entryPrice', 'exitPrice', 'size', 'fee']);

// Applies a form change and, when the fills are complete, refills Net P&L and
// the result from them. Typing into Net P&L directly still overrides it until
// one of the fill inputs changes again.
const withNetFromFills = (prev, patch) => {
  const next = { ...prev, ...patch };
  const calc = netFromFills(next);
  if (!calc) return next;
  const net = Math.round(calc.net * 100) / 100;
  return { ...next, gainLoss: net.toString(), result: net < 0 ? 'loss' : 'win' };
};

function TradeModal({ isOpen, onClose, editTrade = null, onSaved = null }) {
  const { accounts, defaultAccountId, selectedAccountId } = useTrades();
  const [formData, setFormData] = useState({
    ticker: 'BTC',
    direction: 'long',
    entryPrice: '',
    exitPrice: '',
    stopLoss: '',
    targetPrice: '',
    leverage: '25',
    timeframe: '',
    exchange: '',
    accountId: defaultAccountId,
    size: '',
    gainLoss: '',
    fee: '',
    result: 'win',
    comment: '',
    entryReason: '',
    chartPattern: '',
    strategyId: '',
    executionScore: 5,
    followedPlan: '',
    planDeviationNote: '',
    emotion: '',
    tags: [],
    tradeDate: formatDateForInput(new Date())
  });

  // 'open' hides every field that only exists once a trade resolves. New trades
  // default to closed so the existing log-it-after-the-fact flow is unchanged.
  const [tradeStatus, setTradeStatus] = useState('closed');
  const isOpenPosition = tradeStatus === 'open';
  // A position opened before it was closed carries a plan fixed ahead of the
  // outcome. Closing it records the result against that plan rather than
  // reopening the plan for revision — otherwise the stop, target and thesis
  // could be rewritten once the result is known, which is what makes an
  // outcome log masquerade as a process log.
  const hasLockedPlan = Boolean(editTrade?.planLockedAt) || editTrade?.status === 'open';
  const isClosingPlannedTrade = hasLockedPlan && !isOpenPosition;
  const lockedFieldClass = isClosingPlannedTrade
    ? 'bg-surface border-line text-content-secondary cursor-not-allowed'
    : 'bg-surface-raised border-line-strong text-content-primary focus:outline-none focus:border-brand';
  const [plannedRR, setPlannedRR] = useState(null);
  const [charts, setCharts] = useState({ entry: emptyChart, exit: emptyChart });
  const [lastTicker, setLastTicker] = useState('BTC');
  const [loading, setLoading] = useState(false);
  // Closing a position records when it was exited. The entry date stays on
  // the trade as entryDate; tradeDate becomes the exit, so the P&L lands on
  // the day it was realized.
  const isClosingOpenPosition = editTrade?.status === 'open' && !isOpenPosition;
  const [exitDate, setExitDate] = useState(formatDateForInput(new Date()));
  const [formError, setFormError] = useState('');
  // Result and P&L are entered separately, so nothing stops a losing trade
  // being saved as a win. A mismatch skews win rate, averages and streaks.
  const enteredGainLoss = parseFloat(formData.gainLoss);
  const resultSignMismatch = Number.isFinite(enteredGainLoss) && (
    (formData.result === 'win' && enteredGainLoss < 0) ||
    (formData.result === 'loss' && enteredGainLoss > 0)
  );
  const [priceMovePercent, setPriceMovePercent] = useState(0);
  const [riskReward, setRiskReward] = useState(null);
  const [strategies, setStrategies] = useState([]);
  // Emotion is part of the entry plan. Once a position was opened with one it
  // stays fixed at close; a planned trade logged before emotions existed can
  // still have one filled in.
  const emotionLocked = isClosingPlannedTrade && Boolean(editTrade?.emotion);

  useEffect(() => {
    loadLastTicker();
  }, []);

  // A new trade goes to the account in view. Re-applied on every open, since
  // the switcher may have moved while the form sat closed.
  useEffect(() => {
    if (isOpen && !editTrade) setFormData((prev) => ({ ...prev, accountId: defaultAccountId }));
  }, [isOpen, editTrade, defaultAccountId]);

  useEffect(() => {
    const q = query(collection(db, 'strategies'), orderBy('name', 'asc'));
    const unsubscribe = onSnapshot(
      q,
      (snapshot) => {
        setStrategies(snapshot.docs.map((d) => ({ id: d.id, ...d.data() })));
      },
      (error) => {
        console.error('Error loading strategies for trade modal:', error);
      }
    );
    return () => unsubscribe();
  }, []);

  useEffect(() => {
    if (!editTrade) {
      return;
    }

    const tradeDate = editTrade.tradeDate?.toDate?.() || new Date(editTrade.tradeDate);
    const formattedDate = Number.isNaN(tradeDate.getTime())
      ? formatDateForInput(new Date())
      : formatDateForInput(tradeDate);

    const normalizedResult = editTrade.result === 'loss' ? 'loss' : 'win';

    setFormData({
      ticker: editTrade.ticker || 'BTC',
      direction: editTrade.direction || 'long',
      entryPrice: editTrade.entryPrice?.toString() || '',
      exitPrice: editTrade.exitPrice?.toString() || '',
      stopLoss: editTrade.stopLoss?.toString() || '',
      targetPrice: editTrade.targetPrice?.toString() || '',
      leverage: editTrade.leverage?.toString() || '25',
      timeframe: editTrade.timeframe || '',
      exchange: editTrade.exchange || '',
      accountId: resolveTradeAccount(editTrade, accounts),
      size: editTrade.size?.toString() || '',
      gainLoss: editTrade.gainLoss?.toString() || '',
      fee: editTrade.fee?.toString() || '',
      result: normalizedResult,
      comment: editTrade.comment || '',
      entryReason: editTrade.entryReason || '',
      chartPattern: editTrade.chartPattern || '',
      strategyId: editTrade.strategyId || '',
      executionScore: editTrade.executionScore || 5,
      followedPlan: editTrade.followedPlan || '',
      planDeviationNote: editTrade.planDeviationNote || '',
      emotion: editTrade.emotion || '',
      tags: Array.isArray(editTrade.tags) ? editTrade.tags : [],
      tradeDate: formattedDate
    });
    setTradeStatus(editTrade.status === 'open' ? 'open' : 'closed');
    setCharts({
      entry: { ...emptyChart, preview: editTrade.chartImageUrl || null },
      exit: { ...emptyChart, preview: editTrade.exitChartImageUrl || null }
    });
  }, [editTrade]);

  useEffect(() => {
    const entry = parseFloat(formData.entryPrice);
    const exit = parseFloat(formData.exitPrice);
    const leverage = parseFloat(formData.leverage) || 1;

    if (!Number.isFinite(entry) || !Number.isFinite(exit) || entry <= 0) {
      setPriceMovePercent(0);
      return;
    }

    const rawPercent = formData.direction === 'long'
      ? ((exit - entry) / entry) * 100
      : ((entry - exit) / entry) * 100;

    setPriceMovePercent(rawPercent * leverage);
  }, [formData.entryPrice, formData.exitPrice, formData.direction, formData.leverage]);

  useEffect(() => {
    const entry = parseFloat(formData.entryPrice);
    const stop = parseFloat(formData.stopLoss);
    const exit = parseFloat(formData.exitPrice);
    const leverage = parseFloat(formData.leverage) || 1;

    if (!Number.isFinite(entry) || !Number.isFinite(stop) || entry <= 0 || stop <= 0 || stop === entry) {
      setRiskReward(null);
      return;
    }

    const riskPercent = (Math.abs(entry - stop) / entry) * 100 * leverage;
    if (riskPercent <= 0) { setRiskReward(null); return; }

    if (Number.isFinite(exit) && exit > 0) {
      const gainPercent = formData.direction === 'long'
        ? ((exit - entry) / entry) * 100 * leverage
        : ((entry - exit) / entry) * 100 * leverage;
      setRiskReward(gainPercent / riskPercent);
    } else {
      setRiskReward(null);
    }
  }, [formData.entryPrice, formData.stopLoss, formData.exitPrice, formData.direction, formData.leverage]);

  // Planned R:R is knowable at entry from stop and target alone. Leverage
  // scales risk and reward equally, so it cancels out of the ratio.
  useEffect(() => {
    const entry = parseFloat(formData.entryPrice);
    const stop = parseFloat(formData.stopLoss);
    const target = parseFloat(formData.targetPrice);

    if (
      ![entry, stop, target].every((n) => Number.isFinite(n) && n > 0) ||
      stop === entry
    ) {
      setPlannedRR(null);
      return;
    }

    setPlannedRR(Math.abs(target - entry) / Math.abs(entry - stop));
  }, [formData.entryPrice, formData.stopLoss, formData.targetPrice]);

  const loadLastTicker = async () => {
    try {
      const q = query(collection(db, 'trades'), orderBy('createdAt', 'desc'), limit(1));
      const snapshot = await getDocs(q);
      if (!snapshot.empty) {
        const lastTrade = snapshot.docs[0].data();
        setLastTicker(lastTrade.ticker || 'BTC');
        if (!editTrade) {
          // Leverage, timeframe and exchange rarely change trade to trade.
          setFormData(prev => ({
            ...prev,
            ...(lastTrade.leverage ? { leverage: lastTrade.leverage.toString() } : {}),
            timeframe: prev.timeframe || lastTrade.timeframe || '',
            exchange: prev.exchange || lastTrade.exchange || '',
            // Viewing all accounts: carry on in the account of the last trade.
            ...(selectedAccountId === ALL_ACCOUNTS ? { accountId: resolveTradeAccount(lastTrade, accounts) } : {}),
          }));
        }
      }
    } catch (error) {
      console.error('Error loading last ticker:', error);
    }
  };

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setFormData((prev) => (
      NET_INPUTS.has(name) ? withNetFromFills(prev, { [name]: value }) : { ...prev, [name]: value }
    ));
  };

  const handleImageUpload = (slot) => (e) => {
    const file = e.target.files[0];
    // Cleared so picking the same file again after removing it still fires.
    e.target.value = '';
    if (file) {
      if (file.size > MAX_IMAGE_SIZE_BYTES) {
        setFormError('Image is too large. Please use an image under 10MB.');
        return;
      }

      setFormError('');
      const reader = new FileReader();
      reader.onloadend = () => {
        setCharts((prev) => ({ ...prev, [slot]: { file, preview: reader.result, remove: false } }));
      };
      reader.readAsDataURL(file);
    }
  };

  const clearChart = (slot) => () => {
    setCharts((prev) => ({
      ...prev,
      [slot]: { ...emptyChart, remove: Boolean(editTrade?.[CHART_FIELDS[slot].url]) }
    }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setFormError('');
    setLoading(true);

    try {
      const chartData = {};
      for (const slot of ['entry', 'exit']) {
        const { url, source } = CHART_FIELDS[slot];
        const chart = charts[slot];
        chartData[url] = chart.remove ? null : (editTrade?.[url] || null);
        chartData[source] = chart.remove ? null : (editTrade?.[source] || null);
      }
      for (const slot of ['entry', 'exit']) {
        const chart = charts[slot];
        if (!chart.file) continue;
        const other = CHART_FIELDS[slot === 'entry' ? 'exit' : 'entry'];
        const otherChars = slot === 'entry' && charts.exit.file
          ? INLINE_RESERVE
          : inlineChars(chartData[other.url]);
        const uploaded = await uploadImageWithFallback({
          file: chart.file,
          storage,
          pathPrefix: 'charts',
          storageTimeoutMs: 10000,
          maxInlineBytes: inlineCap(otherChars)
        });
        chartData[CHART_FIELDS[slot].url] = uploaded.imageUrl;
        chartData[CHART_FIELDS[slot].source] = uploaded.imageSource;
      }

      const tradeData = {
        ticker: formData.ticker,
        direction: formData.direction,
        status: tradeStatus,
        entryPrice: parseFloat(formData.entryPrice),
        stopLoss: parseFloat(formData.stopLoss) || null,
        targetPrice: parseFloat(formData.targetPrice) || null,
        plannedRR,
        leverage: parseFloat(formData.leverage),
        timeframe: formData.timeframe || null,
        // The account decides the exchange, which Chart Lab uses to pick the chart.
        accountId: formData.accountId || defaultAccountId,
        exchange: accounts.find((a) => a.id === formData.accountId)?.exchange || formData.exchange || null,
        size: parseFloat(formData.size) || null,
        entryReason: formData.entryReason || null,
        // An open position has no result yet. Null these rather than writing
        // zeros — a 0 would read as a real break-even trade downstream.
        exitPrice: isOpenPosition ? null : (parseFloat(formData.exitPrice) || null),
        rr: isOpenPosition ? null : riskReward,
        gainLoss: isOpenPosition ? null : parseFloat(formData.gainLoss),
        fee: isOpenPosition ? null : (parseFloat(formData.fee) || 0),
        pnlPercent: isOpenPosition ? null : priceMovePercent,
        result: isOpenPosition ? null : formData.result,
        closedAt: isOpenPosition ? null : (editTrade?.closedAt || serverTimestamp()),
        comment: formData.comment,
        chartPattern: formData.chartPattern || null,
        emotion: formData.emotion || null,
        tags: formData.tags,
        strategyId: formData.strategyId || null,
        strategyName: formData.strategyId
          ? (strategies.find((s) => s.id === formData.strategyId)?.name || null)
          : null,
        executionScore: isOpenPosition ? null : Number(formData.executionScore),
        // Asked at close against a plan that was fixed at entry, so it is a
        // factual check rather than a score formed while looking at the result.
        followedPlan: isOpenPosition ? null : (formData.followedPlan || null),
        planDeviationNote: isOpenPosition ? null : (formData.planDeviationNote.trim() || null),
        // Stamped the first time a position is opened. Its presence is what
        // marks a trade as having had a plan before the outcome was known.
        planLockedAt: isOpenPosition
          ? (editTrade?.planLockedAt || serverTimestamp())
          : (editTrade?.planLockedAt || null),
        ...chartData,
        tradeDate: isClosingOpenPosition
          ? mergeDateWithExistingTime(exitDate, new Date())
          : mergeDateWithExistingTime(
            formData.tradeDate,
            editTrade ? (editTrade.tradeDate?.toDate?.() || new Date(editTrade.tradeDate)) : new Date()
          ),
        // Written once, at close, from the open position's own date. Left
        // untouched on any later edit.
        ...(isClosingOpenPosition
          ? { entryDate: editTrade.entryDate || editTrade.tradeDate || null }
          : {})
      };

      if (editTrade?.id) {
        // Hyperliquid sync can close a position while this form is open on
        // it. Saving the stale "still open" form would reopen the trade and
        // wipe the real exit, so keep sync's result and save only the rest.
        let update = tradeData;
        if (isOpenPosition) {
          const live = (await getDoc(doc(db, 'trades', editTrade.id))).data();
          if (live && live.status !== 'open') {
            const { status, exitPrice, rr, gainLoss, fee, pnlPercent, result, closedAt, tradeDate, size, executionScore, followedPlan, planDeviationNote, planLockedAt, ...rest } = tradeData;
            update = rest;
          }
        }
        await updateDoc(doc(db, 'trades', editTrade.id), {
          ...update,
          updatedAt: serverTimestamp()
        });
      } else {
        await addDoc(collection(db, 'trades'), {
          ...tradeData,
          createdAt: serverTimestamp()
        });
      }

      if (!editTrade) {
        setFormData({
          ticker: formData.ticker,
          direction: formData.direction,
          entryPrice: '',
          exitPrice: '',
          stopLoss: '',
          targetPrice: '',
          leverage: formData.leverage,
          timeframe: formData.timeframe,
          exchange: formData.exchange,
          accountId: formData.accountId,
          size: '',
          gainLoss: '',
          fee: '',
          result: 'win',
          comment: '',
          entryReason: '',
          chartPattern: '',
          strategyId: formData.strategyId,
          executionScore: 5,
          followedPlan: '',
          planDeviationNote: '',
          emotion: '',
          tags: [],
          tradeDate: formatDateForInput(new Date())
        });
      }
      setCharts({ entry: emptyChart, exit: emptyChart });
      setExitDate(formatDateForInput(new Date()));
      setRiskReward(null);
      setPlannedRR(null);
      setTradeStatus('closed');

      onSaved?.();
      onClose();
    } catch (error) {
      console.error('Error saving trade:', error);
      const message = error?.message || 'Error saving trade. Please try again.';
      setFormError(message);
      alert(message);
    } finally {
      setLoading(false);
    }
  };

  if (!isOpen) return null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={editTrade ? (isOpenPosition ? 'Edit Position' : 'Edit Trade') : (isOpenPosition ? 'New Position' : 'New Trade')}
      description={
        isOpenPosition
          ? 'Log a position you just opened'
          : editTrade?.status === 'open'
            ? 'Close out this position'
            : editTrade
              ? 'Update the details of this trade'
              : 'Log a closed trade'
      }
      footer={
        <>
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" form={FORM_ID} disabled={loading}>
            {loading
              ? 'Saving…'
              : editTrade?.status === 'open' && !isOpenPosition
                ? 'Close Trade'
                : editTrade
                  ? 'Save Changes'
                  : isOpenPosition
                    ? 'Open Position'
                    : 'Save Trade'}
          </Button>
        </>
      }
    >
          <form id={FORM_ID} onSubmit={handleSubmit} className="space-y-4">
            <div>
              <label className="block text-content-secondary text-sm mb-2">Trade Status</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => setTradeStatus('open')}
                  className={`py-2 rounded-lg text-sm font-medium transition-colors ${
                    isOpenPosition
                      ? 'bg-brand text-content-primary'
                      : 'bg-surface-raised text-content-secondary border border-line-strong hover:border-brand/50'
                  }`}
                >
                  Still open
                </button>
                <button
                  type="button"
                  onClick={() => setTradeStatus('closed')}
                  className={`py-2 rounded-lg text-sm font-medium transition-colors ${
                    !isOpenPosition
                      ? 'bg-brand text-content-primary'
                      : 'bg-surface-raised text-content-secondary border border-line-strong hover:border-brand/50'
                  }`}
                >
                  Closed
                </button>
              </div>
              <p className="text-xs text-content-muted mt-1">
                {isOpenPosition
                  ? 'Logged as a live position — kept out of your stats until you close it.'
                  : 'Counts toward your P&L, win rate and coach review.'}
              </p>
            </div>

            {isClosingPlannedTrade && (
              <div className="rounded-lg border border-brand/30 bg-brand/8 p-4">
                <p className="text-xs uppercase tracking-wider text-brand-hover font-semibold mb-2">
                  Your plan, set at entry
                </p>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
                  <div>
                    <p className="text-[10px] uppercase text-content-muted">Entry</p>
                    <p className="text-content-primary font-medium tabular-nums">
                      {formData.entryPrice || '--'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] uppercase text-content-muted">Stop</p>
                    <p className="text-content-primary font-medium tabular-nums">
                      {formData.stopLoss || '--'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] uppercase text-content-muted">Target</p>
                    <p className="text-content-primary font-medium tabular-nums">
                      {formData.targetPrice || '--'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] uppercase text-content-muted">Planned R:R</p>
                    <p className="text-content-primary font-medium tabular-nums">
                      {plannedRR !== null ? `${plannedRR.toFixed(2)}R` : '--'}
                    </p>
                  </div>
                </div>
                {formData.entryReason && (
                  <p className="text-sm text-content-secondary mt-3 whitespace-pre-wrap leading-6">
                    {formData.entryReason}
                  </p>
                )}
                <p className="text-xs text-content-muted mt-3">
                  Locked when you opened this position. Record what happened below.
                </p>
              </div>
            )}

            <div>
              <label className="block text-content-secondary text-sm mb-2">Ticker</label>
              <div className={`grid gap-2 items-center ${isOpenPosition ? 'grid-cols-1' : 'grid-cols-[minmax(0,1fr)_84px_84px]'}`}>
                <input
                  type="text"
                  name="ticker"
                  value={formData.ticker}
                  onChange={handleInputChange}
                  className="bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                  required
                />
                {!isOpenPosition && (
                  <>
                    <button
                      type="button"
                      onClick={() => setFormData((prev) => ({ ...prev, result: 'win' }))}
                      className={`rounded-lg py-2 text-sm font-medium transition-colors ${
                        formData.result === 'win'
                          ? 'bg-profit text-canvas'
                          : 'bg-surface-raised text-content-secondary border border-line-strong hover:border-brand/50'
                      }`}
                    >
                      Win
                    </button>
                    <button
                      type="button"
                      onClick={() => setFormData((prev) => ({ ...prev, result: 'loss' }))}
                      className={`rounded-lg py-2 text-sm font-medium transition-colors ${
                        formData.result === 'loss'
                          ? 'bg-loss text-canvas'
                          : 'bg-surface-raised text-content-secondary border border-line-strong hover:border-brand/50'
                      }`}
                    >
                      Loss
                    </button>
                  </>
                )}
              </div>
              <p className="text-xs text-content-muted mt-1">Last: {lastTicker}</p>
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">Direction</label>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={isClosingPlannedTrade}
                  onClick={() => setFormData((prev) => withNetFromFills(prev, { direction: 'long' }))}
                  className={`py-2 rounded-lg text-sm font-medium transition-colors ${
                    formData.direction === 'long'
                      ? 'bg-profit text-canvas'
                      : `bg-surface-raised text-content-secondary border border-line-strong ${isClosingPlannedTrade ? 'opacity-50 cursor-not-allowed' : 'hover:border-brand/50'}`
                  }`}
                >
                  LONG
                </button>
                <button
                  type="button"
                  disabled={isClosingPlannedTrade}
                  onClick={() => setFormData((prev) => withNetFromFills(prev, { direction: 'short' }))}
                  className={`py-2 rounded-lg text-sm font-medium transition-colors ${
                    formData.direction === 'short'
                      ? 'bg-loss text-canvas'
                      : `bg-surface-raised text-content-secondary border border-line-strong ${isClosingPlannedTrade ? 'opacity-50 cursor-not-allowed' : 'hover:border-brand/50'}`
                  }`}
                >
                  SHORT
                </button>
              </div>
            </div>

            {/* Where the trade was taken: lets Chart Lab open it on the same
                chart, and keeps each account's balance and risk separate. */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-content-secondary text-sm mb-2">Timeframe <span className="text-content-muted">(optional)</span></label>
                <Select
                  name="timeframe"
                  value={formData.timeframe}
                  onChange={(v) => handleInputChange({ target: { name: 'timeframe', value: v } })}
                  placeholder="—"
                  options={[{ value: '', label: '—' }, ...TIMEFRAMES.map((tf) => ({ value: tf, label: tf }))]}
                />
              </div>
              <div>
                <label className="block text-content-secondary text-sm mb-2">Account</label>
                <Select
                  name="accountId"
                  value={formData.accountId}
                  onChange={(v) => handleInputChange({ target: { name: 'accountId', value: v } })}
                  options={accounts.map((a) => ({ value: a.id, label: a.name }))}
                />
              </div>
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">
                {isOpenPosition ? 'Entry Date' : (isClosingOpenPosition || editTrade?.entryDate) ? 'Exit Date' : 'Trade Date'}
              </label>
              {isClosingOpenPosition ? (
                <DateField
                  name="exitDate"
                  value={exitDate}
                  onChange={setExitDate}
                />
              ) : (
                <DateField
                  name="tradeDate"
                  value={formData.tradeDate}
                  onChange={(v) => handleInputChange({ target: { name: 'tradeDate', value: v } })}
                />
              )}
              {isClosingOpenPosition && (
                <p className="text-xs text-content-muted mt-1">
                  Opened {parseLocalDate(formData.tradeDate).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}. P&amp;L counts on the exit date.
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-content-secondary text-sm mb-2">Entry Price</label>
                <input
                  type="number"
                  name="entryPrice"
                  value={formData.entryPrice}
                  onChange={handleInputChange}
                  step="0.01"
                  placeholder="0.00"
                  readOnly={isClosingPlannedTrade}
                  className={`w-full border rounded-lg px-4 py-2 ${lockedFieldClass}`}
                  required
                />
              </div>

              {!isOpenPosition && (
                <div>
                  <label className="block text-content-secondary text-sm mb-2">Exit Price</label>
                  <input
                    type="number"
                    name="exitPrice"
                    value={formData.exitPrice}
                    onChange={handleInputChange}
                    step="0.01"
                    placeholder="0.00"
                    className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                    // A closed trade without an exit saves 0% gain and no R:R,
                    // and that 0% then feeds daily-goal and risk figures.
                    required
                  />
                </div>
              )}

              <div>
                <label className="block text-content-secondary text-sm mb-2">Stop Loss</label>
                <input
                  type="number"
                  name="stopLoss"
                  value={formData.stopLoss}
                  onChange={handleInputChange}
                  step="0.01"
                  placeholder="0.00"
                  readOnly={isClosingPlannedTrade}
                  className={`w-full border rounded-lg px-4 py-2 ${lockedFieldClass}`}
                  required={isOpenPosition}
                />
              </div>

              <div>
                <label className="block text-content-secondary text-sm mb-2">
                  Target Price {!isOpenPosition && <span className="text-content-muted">(optional)</span>}
                </label>
                <input
                  type="number"
                  name="targetPrice"
                  value={formData.targetPrice}
                  onChange={handleInputChange}
                  step="0.01"
                  placeholder="0.00"
                  readOnly={isClosingPlannedTrade}
                  className={`w-full border rounded-lg px-4 py-2 ${lockedFieldClass}`}
                  required={isOpenPosition}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {!isOpenPosition && (
                <div>
                  <label className="block text-content-secondary text-sm mb-2">% Gain <span className="text-content-muted">(before fees)</span></label>
                  <div
                    className={`w-full border border-line-strong rounded-control px-4 py-2 h-[42px] flex items-center font-medium ${
                      priceMovePercent >= 0 ? 'text-profit' : 'text-loss'
                    }`}
                  >
                    {Number.isFinite(priceMovePercent) ? `${priceMovePercent >= 0 ? '+' : ''}${priceMovePercent.toFixed(2)}%` : '--'}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-content-secondary text-sm mb-2">
                  {isOpenPosition ? 'Planned R:R' : 'R:R Ratio'}
                </label>
                <div
                  className={`w-full border border-line-strong rounded-control px-4 py-2 h-[42px] flex items-center font-medium ${
                    (isOpenPosition ? plannedRR : riskReward) === null
                      ? 'text-content-muted'
                      : (isOpenPosition ? plannedRR : riskReward) >= 1
                        ? 'text-profit'
                        : 'text-loss'
                  }`}
                >
                  {isOpenPosition
                    ? (plannedRR !== null ? `${plannedRR.toFixed(2)}R` : '--')
                    : (riskReward !== null ? `${riskReward.toFixed(2)}R` : '--')}
                </div>
              </div>

              {isOpenPosition && (
                <div>
                  <label className="block text-content-secondary text-sm mb-2">Risk if stopped</label>
                  <div className="w-full border border-line-strong rounded-control px-4 py-2 h-[42px] flex items-center font-medium text-loss">
                    {(() => {
                      const entry = parseFloat(formData.entryPrice);
                      const stop = parseFloat(formData.stopLoss);
                      const lev = parseFloat(formData.leverage) || 1;
                      if (!Number.isFinite(entry) || !Number.isFinite(stop) || entry <= 0) return '--';
                      return `-${((Math.abs(entry - stop) / entry) * 100 * lev).toFixed(2)}%`;
                    })()}
                  </div>
                </div>
              )}

              <div></div>
            </div>

            {/* Two rows of two: what was traded (size, leverage), then what it
                cost and made (fees, net). Labels stay on one line so the
                inputs line up; hints sit under the inputs. */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-content-secondary text-sm mb-2">
                  Size <span className="text-content-muted">({formData.ticker || 'coins'})</span>
                </label>
                <input
                  type="number"
                  name="size"
                  value={formData.size}
                  onChange={handleInputChange}
                  step="any"
                  min="0"
                  placeholder="0.00000"
                  className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                />
              </div>

              <div>
                <label className="block text-content-secondary text-sm mb-2">Leverage</label>
                <input
                  type="number"
                  name="leverage"
                  value={formData.leverage}
                  onChange={handleInputChange}
                  step="1"
                  placeholder="25"
                  className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                  required
                />
              </div>

              {!isOpenPosition && (
                <div>
                  <label className="block text-content-secondary text-sm mb-2">Fees (USD)</label>
                  <input
                    type="number"
                    name="fee"
                    value={formData.fee}
                    onChange={handleInputChange}
                    step="0.01"
                    placeholder="0.00"
                    className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                  />
                  <p className="text-xs text-content-muted mt-1">Open fee + close fee</p>
                </div>
              )}

              {!isOpenPosition && (
                <div>
                  <label className="block text-content-secondary text-sm mb-2">Net P&amp;L</label>
                  <input
                    type="number"
                    name="gainLoss"
                    value={formData.gainLoss}
                    onChange={handleInputChange}
                    step="0.01"
                    placeholder="0.00"
                    className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
                    required
                  />
                  {resultSignMismatch && (
                    <p className="text-xs text-caution mt-1">
                      {formData.result === 'win'
                        ? 'Marked Win but P&L is negative — double-check.'
                        : 'Marked Loss but P&L is positive — double-check.'}
                    </p>
                  )}
                  {!resultSignMismatch && (() => {
                    const calc = netFromFills(formData);
                    return (
                      <p className="text-xs text-content-muted mt-1">
                        {calc
                          ? `Move $${calc.gross.toFixed(2)} − fees $${calc.fees.toFixed(2)}`
                          : 'Fills in from size and fees'}
                      </p>
                    );
                  })()}
                </div>
              )}
            </div>

            {/* An open position has no exit yet, so only the entry chart is asked for. */}
            <div className={isOpenPosition ? '' : 'grid grid-cols-1 gap-4 sm:grid-cols-2'}>
              <ChartSlot
                label="Entry chart"
                hint="(when you decided)"
                buttonText="Upload entry chart"
                chart={charts.entry}
                onPick={handleImageUpload('entry')}
                onClear={clearChart('entry')}
              />
              {!isOpenPosition && (
                <ChartSlot
                  label="Exit chart"
                  hint="(when you closed)"
                  buttonText="Upload exit chart"
                  chart={charts.exit}
                  onPick={handleImageUpload('exit')}
                  onClear={clearChart('exit')}
                />
              )}
            </div>

            {isClosingPlannedTrade && (
              <div>
                <label className="block text-content-secondary text-sm mb-2">
                  Did you follow the plan?
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { value: 'yes', label: 'Followed it', active: 'bg-profit text-canvas' },
                    { value: 'partial', label: 'Partly', active: 'bg-warn text-canvas' },
                    { value: 'no', label: 'Broke it', active: 'bg-loss text-canvas' },
                  ].map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setFormData((prev) => ({ ...prev, followedPlan: option.value }))}
                      className={`py-2 rounded-lg text-sm font-medium transition-colors ${
                        formData.followedPlan === option.value
                          ? option.active
                          : 'bg-surface-raised text-content-secondary border border-line-strong hover:border-brand/50'
                      }`}
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p className="text-xs text-content-muted mt-1">
                  Measured against the stop, target and thesis above — not against how it turned out.
                </p>
                {(formData.followedPlan === 'partial' || formData.followedPlan === 'no') && (
                  <textarea
                    name="planDeviationNote"
                    value={formData.planDeviationNote}
                    onChange={handleInputChange}
                    rows="2"
                    placeholder="What did you do differently, and why?"
                    className="mt-2 w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand resize-none"
                  />
                )}
              </div>
            )}

            {!isOpenPosition && (
              <div>
                <label className="block text-content-secondary text-sm mb-2">Execution Score: {formData.executionScore}/10</label>
                <input
                  type="range"
                  name="executionScore"
                  min="1"
                  max="10"
                  value={formData.executionScore}
                  onChange={handleInputChange}
                  className="w-full"
                />
                <div className="flex justify-between text-xs text-content-muted mt-1">
                  <span>Poor</span><span>Average</span><span>Perfect</span>
                </div>
              </div>
            )}

            <div>
              <label className="block text-content-secondary text-sm mb-2">Pattern Used <span className="text-content-muted">(optional)</span></label>
              <input
                type="text"
                name="chartPattern"
                value={formData.chartPattern}
                onChange={handleInputChange}
                placeholder="e.g. Bull Flag, Head & Shoulders"
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand"
              />
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">Strategy <span className="text-content-muted">(optional)</span></label>
              <Select
                name="strategyId"
                value={formData.strategyId}
                onChange={(v) => handleInputChange({ target: { name: 'strategyId', value: v } })}
                placeholder="— No strategy —"
                options={[
                  { value: '', label: '— No strategy —' },
                  ...strategies.map((s) => ({ value: s.id, label: s.name })),
                ]}
              />
              {strategies.length === 0 && (
                <p className="text-xs text-content-muted mt-1">Create a strategy in the Strategies tab to link trades to it.</p>
              )}
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">
                Going in, I felt <span className="text-content-muted">(optional)</span>
              </label>
              <EmotionPicker
                value={formData.emotion}
                locked={emotionLocked}
                onChange={(emotion) => setFormData((prev) => ({ ...prev, emotion }))}
              />
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">Tags <span className="text-content-muted">(optional)</span></label>
              <TagInput
                value={formData.tags}
                onChange={(tags) => setFormData((prev) => ({ ...prev, tags }))}
              />
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">
                Why I entered {isOpenPosition && <span className="text-content-muted">(write this now, before you know)</span>}
              </label>
              <textarea
                name="entryReason"
                value={formData.entryReason}
                onChange={handleInputChange}
                rows="3"
                placeholder="The setup, the trigger, what invalidates it..."
                readOnly={isClosingPlannedTrade}
                required={isOpenPosition}
                className={`w-full border rounded-lg px-4 py-2 resize-none ${lockedFieldClass}`}
              />
            </div>

            <div>
              <label className="block text-content-secondary text-sm mb-2">
                {isOpenPosition ? 'Notes' : 'Comment'}
              </label>
              <textarea
                name="comment"
                value={formData.comment}
                onChange={handleInputChange}
                rows="3"
                placeholder="Notes about the trade..."
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-4 py-2 text-content-primary focus:outline-none focus:border-brand resize-none"
              />
            </div>

            {formError && (
              <p className="text-sm text-loss pt-2">{formError}</p>
            )}
          </form>
    </Modal>
  );
}

export default TradeModal;

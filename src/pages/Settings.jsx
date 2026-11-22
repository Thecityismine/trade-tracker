import { useState, useEffect } from 'react';
import { collection, addDoc, deleteDoc, doc, onSnapshot, Timestamp, setDoc } from 'firebase/firestore';
import { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } from 'recharts';
import { db } from '../config/firebase';
import { useTrades } from '../context/TradesContext';
import { Trash2, Target, AlertTriangle } from 'lucide-react';
import Page from '../components/ui/Page';
import { Card } from '../components/ui/Surface';
import DateField from '../components/ui/DateField';
import { CHART, gridProps, xAxisProps, yAxisProps, tooltipProps, lineProps, usdTick } from '../components/ui/chartTheme';
import { balancesBeforeTrades, isOverRisk } from '../utils/accountMath';
import { DEFAULT_BREAK_EVEN_PERCENT } from '../utils/outcome';
import Select from '../components/ui/Select';
import { ALL_ACCOUNTS, accountName } from '../utils/accounts';
import AccountsSection from '../components/AccountsSection';

const SECTIONS = [
  { id: 'account', label: 'Balance' },
  { id: 'accounts', label: 'Accounts' },
  { id: 'funding', label: 'Funding' },
  { id: 'goals', label: 'Goals' },
  { id: 'risk', label: 'Risk Rules' },
];

// Both the Goals and Risk Rules panes write the same settings doc, so they
// share one save control.
function SaveSettingsButton({ onClick, saving, saved }) {
  return (
    <button
      onClick={onClick}
      disabled={saving}
      className={`w-full rounded-control py-2.5 font-medium text-content-primary transition-colors disabled:opacity-40 ${
        saved ? 'bg-profit/80' : 'bg-brand hover:bg-brand-hover'
      }`}
    >
      {saving ? 'Saving…' : saved ? '✓ Saved' : 'Save Settings'}
    </button>
  );
}

function Settings() {
  const { trades, deposits, accounts, selectedAccountId, defaultAccountId } = useTrades();
  const viewingAll = selectedAccountId === ALL_ACCOUNTS;
  const [form, setForm] = useState({
    accountId: '',
    amount: '',
    type: 'deposit',
    // Local calendar date. toISOString() is UTC, which defaulted to tomorrow
    // in the evening for anyone west of Greenwich.
    date: new Date().toLocaleDateString('en-CA'),
    note: ''
  });
  const [saving, setSaving] = useState(false);
  const [goalAmount, setGoalAmount] = useState('');
  const [goalDate, setGoalDate] = useState('');
  const [maxRisk, setMaxRisk] = useState('');
  const [maxTradesPerDay, setMaxTradesPerDay] = useState('');
  const [maxDailyLoss, setMaxDailyLoss] = useState('');
  const [dailyPnlGoal, setDailyPnlGoal] = useState('');
  const [breakEven, setBreakEven] = useState(String(DEFAULT_BREAK_EVEN_PERCENT));
  const [savingSettings, setSavingSettings] = useState(false);
  const [settingsSaved, setSettingsSaved] = useState(false);
  const [section, setSection] = useState('account');

  useEffect(() => {
    return onSnapshot(doc(db, 'settings', 'user'), (snap) => {
      if (snap.exists()) {
        const data = snap.data();
        setGoalAmount(data.goalAmount?.toString() || '');
        setGoalDate(data.goalDate || '');
        setMaxRisk(data.maxRiskPercent?.toString() || '');
        setMaxTradesPerDay(data.maxTradesPerDay?.toString() || '');
        setMaxDailyLoss(data.maxDailyLossPercent?.toString() || '');
        setDailyPnlGoal(data.dailyPnlGoalPercent?.toString() || '');
        setBreakEven(String(data.breakEvenPercent ?? DEFAULT_BREAK_EVEN_PERCENT));
      }
    });
  }, []);

  const totalFunded = deposits.reduce(
    (sum, d) => sum + (d.type === 'deposit' ? d.amount : -d.amount), 0
  );
  const totalPnl = trades.reduce((sum, t) => sum + (t.gainLoss || 0), 0);
  const currentBalance = totalFunded + totalPnl;

  const handleAdd = async () => {
    const amount = parseFloat(form.amount);
    if (!amount || amount <= 0) return;
    setSaving(true);
    await addDoc(collection(db, 'deposits'), {
      accountId: form.accountId || defaultAccountId,
      amount,
      type: form.type,
      date: Timestamp.fromDate(new Date(form.date + 'T12:00:00')),
      note: form.note.trim()
    });
    setForm(f => ({ ...f, amount: '', note: '' }));
    setSaving(false);
  };

  const handleDelete = async (id) => {
    await deleteDoc(doc(db, 'deposits', id));
  };

  const handleSaveSettings = async () => {
    setSavingSettings(true);
    await setDoc(doc(db, 'settings', 'user'), {
      goalAmount: parseFloat(goalAmount) || null,
      goalDate: goalDate || null,
      maxRiskPercent: parseFloat(maxRisk) || null,
      maxTradesPerDay: parseInt(maxTradesPerDay) || null,
      maxDailyLossPercent: parseFloat(maxDailyLoss) || null,
      dailyPnlGoalPercent: parseFloat(dailyPnlGoal) || null,
      // 0, not null: an empty field means scratches are switched off, and a
      // missing value would fall back to the default.
      breakEvenPercent: Math.max(0, parseFloat(breakEven) || 0)
    }, { merge: true });
    setSavingSettings(false);
    setSettingsSaved(true);
    setTimeout(() => setSettingsSaved(false), 2000);
  };

  const equityChartData = (() => {
    const events = [];
    deposits.forEach(d => {
      const date = d.date?.toDate?.() || new Date(d.date);
      if (!Number.isNaN(date.getTime())) events.push({ date, delta: d.type === 'deposit' ? d.amount : -d.amount });
    });
    trades.forEach(t => {
      const date = t.tradeDate?.toDate?.() || new Date(t.tradeDate);
      if (!Number.isNaN(date.getTime()) && t.gainLoss != null) events.push({ date, delta: Number(t.gainLoss) || 0 });
    });
    events.sort((a, b) => a.date - b.date);
    let balance = 0;
    const points = [];
    events.forEach(e => {
      balance += e.delta;
      const label = e.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      if (points.length > 0 && points[points.length - 1].label === label) {
        points[points.length - 1].balance = +balance.toFixed(2);
      } else {
        points.push({ label, balance: +balance.toFixed(2) });
      }
    });
    return points;
  })();

  const goalAmt = parseFloat(goalAmount) || 0;
  const goalProgress = goalAmt > 0 ? Math.min(100, (currentBalance / goalAmt) * 100) : 0;
  const goalRemaining = Math.max(0, goalAmt - currentBalance);

  const goalPace = (() => {
    if (!goalAmt || !goalDate || currentBalance >= goalAmt) return null;
    const today = new Date();
    const target = new Date(goalDate + 'T00:00');
    const daysLeft = Math.ceil((target - today) / (1000 * 60 * 60 * 24));
    if (daysLeft <= 0) return null;
    const requiredPerDay = goalRemaining / daysLeft;
    const firstDep = deposits
      .filter(d => d.type === 'deposit')
      .map(d => d.date?.toDate?.() || new Date(d.date))
      .reduce((earliest, d) => d < earliest ? d : earliest, new Date());
    const daysSinceStart = Math.max(1, Math.ceil((today - firstDep) / (1000 * 60 * 60 * 24)));
    const actualPerDay = totalPnl / daysSinceStart;
    return { daysLeft, requiredPerDay, actualPerDay, behind: actualPerDay < requiredPerDay };
  })();

  const riskEducation = (() => {
    const r = parseFloat(maxRisk);
    if (!r || r <= 0) return null;
    return { r, lossesToBlow: Math.floor(100 / r), isHigh: r > 3 };
  })();

  const riskStatus = (() => {
    const r = parseFloat(maxRisk);
    if (!r || r <= 0) return null;
    // Against the account balance before each loss, not the leveraged return
    // on margin, which counted most losses as violations.
    const balanceMap = balancesBeforeTrades(trades, deposits);
    const violations = trades.filter(t => isOverRisk(t, r, balanceMap)).length;
    if (violations === 0) return { level: 'green', label: '🟢 Within Rules', violations, bg: 'bg-profit/10 border-profit/15', text: 'text-profit' };
    if (violations <= 3) return { level: 'yellow', label: '🟡 Warning', violations, bg: 'bg-warn/10 border-warn/15', text: 'text-warn' };
    return { level: 'red', label: '🔴 System Violation', violations, bg: 'bg-loss/10 border-loss/15', text: 'text-loss' };
  })();

  return (
    <Page>
      <div className="grid gap-8 lg:grid-cols-[180px_minmax(0,1fr)] lg:items-start">
        {/* Sub-navigation */}
        <nav className="flex gap-1 overflow-x-auto lg:sticky lg:top-24 lg:flex-col lg:overflow-visible">
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              onClick={() => setSection(s.id)}
              className={`whitespace-nowrap rounded-control px-3 py-2 text-left text-sm transition-colors ${
                section === s.id
                  ? 'bg-brand-muted font-medium text-content-primary'
                  : 'text-content-secondary hover:bg-surface-hover hover:text-content-primary'
              }`}
            >
              {s.label}
            </button>
          ))}
        </nav>

        <div className="space-y-6">
      {section === 'account' && (
      <>
      {/* Current Balance */}
      <Card>
        <div className="mb-1 text-sm text-content-secondary">
          {viewingAll ? 'Current Balance · All accounts' : `Current Balance · ${accountName(accounts, selectedAccountId)}`}
        </div>
        <div className={`tabular text-3xl font-semibold ${currentBalance >= 0 ? 'text-profit' : 'text-loss'}`}>
          ${currentBalance.toFixed(2)}
        </div>
        <div className="mt-3 flex space-x-6 text-sm">
          <div>
            <span className="text-content-muted">Total Deposited</span>
            <div className="tabular font-medium text-content-primary">${totalFunded.toFixed(2)}</div>
          </div>
          <div>
            <span className="text-content-muted">All-time P&L</span>
            <div className={`tabular font-medium ${totalPnl >= 0 ? 'text-profit' : 'text-loss'}`}>
              {totalPnl >= 0 ? '+' : ''}${totalPnl.toFixed(2)}
            </div>
          </div>
        </div>
      </Card>

      {goalAmt > 0 && (
        <div className="bg-surface rounded-card p-6 shadow-elev-1">
          <h3 className="text-content-primary font-semibold mb-1 flex items-center gap-2">
            <Target size={16} className="text-brand" />
            Goal Progress
          </h3>
          <div className="flex items-baseline gap-2 mb-3">
            <span className="text-2xl font-bold text-content-primary">${currentBalance.toFixed(2)}</span>
            <span className="text-content-secondary text-sm">/ ${goalAmt.toFixed(2)}</span>
            {goalDate && (
              <span className="text-content-muted text-xs ml-auto">
                Target: {new Date(goalDate + 'T00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}
              </span>
            )}
          </div>
          <div className="w-full bg-surface-raised rounded-full h-3 overflow-hidden">
            <div
              className={`h-3 rounded-full transition-all duration-700 ${goalProgress >= 100 ? 'bg-profit' : 'bg-brand'}`}
              style={{
                width: `${goalProgress}%`,
                boxShadow: goalProgress >= 100 ? '0 0 8px rgba(34,197,94,0.6)' : '0 0 8px rgba(59,130,246,0.6)'
              }}
            />
          </div>
          <div className="flex justify-between text-xs text-content-muted mt-1">
            <span>{goalProgress.toFixed(1)}% complete</span>
            {goalProgress >= 100
              ? <span className="text-profit font-medium">Goal reached!</span>
              : <span>${goalRemaining.toFixed(2)} remaining</span>
            }
          </div>
          {goalPace && (
            <div className="mt-4 pt-3 border-t border-line grid grid-cols-3 gap-3 text-center">
              <div>
                <p className="text-content-muted text-xs">Required pace</p>
                <p className="text-content-primary font-bold text-sm">${goalPace.requiredPerDay.toFixed(2)}/day</p>
              </div>
              <div>
                <p className="text-content-muted text-xs">Your pace</p>
                <p className={`font-bold text-sm ${goalPace.actualPerDay >= goalPace.requiredPerDay ? 'text-profit' : 'text-loss'}`}>
                  ${goalPace.actualPerDay.toFixed(2)}/day
                </p>
              </div>
              <div>
                <p className="text-content-muted text-xs">Status</p>
                <p className={`font-bold text-xs ${goalPace.behind ? 'text-loss' : 'text-profit'}`}>
                  {goalPace.behind ? 'Behind schedule' : 'On track'}
                </p>
              </div>
            </div>
          )}
        </div>
      )}
      </>
      )}

      {section === 'account' && equityChartData.length >= 2 && (
        <Card>
          <h3 className="mb-4 font-semibold text-content-primary">Account Growth</h3>
          <div className="h-44 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={equityChartData}>
                <defs>
                  <linearGradient id="balanceGradient" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor={CHART.brand} stopOpacity={0.18} />
                    <stop offset="95%" stopColor={CHART.brand} stopOpacity={0} />
                  </linearGradient>
                </defs>
                <CartesianGrid {...gridProps} />
                <XAxis dataKey="label" {...xAxisProps} interval="preserveStartEnd" />
                <YAxis {...yAxisProps} tickFormatter={usdTick} width={55} />
                <Tooltip {...tooltipProps} formatter={v => [`$${Number(v).toFixed(2)}`, 'Balance']} />
                <Area type="monotone" dataKey="balance" stroke={CHART.brand} fill="url(#balanceGradient)" {...lineProps} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </Card>
      )}

      {section === 'risk' && riskStatus && (
        <div className={`${riskStatus.bg} border rounded-xl p-4`}>
          <div className="flex items-center justify-between mb-1">
            <p className={`font-bold text-sm ${riskStatus.text}`}>{riskStatus.label}</p>
            <span className="text-content-muted text-xs">{riskStatus.violations} violation{riskStatus.violations !== 1 ? 's' : ''}</span>
          </div>
          {riskStatus.level === 'green' && (
            <p className="text-profit/70 text-xs">All trades are within your {parseFloat(maxRisk)}% risk rule. Keep it up.</p>
          )}
          {riskStatus.level === 'yellow' && (
            <p className="text-warn/70 text-xs">{riskStatus.violations} trades breached your limit. Reduce position size before this becomes a pattern.</p>
          )}
          {riskStatus.level === 'red' && (
            <div className="space-y-1">
              <p className="text-loss text-xs font-semibold">You are violating your own system.</p>
              <p className="text-loss/70 text-xs">Reduce position size immediately. {riskStatus.violations} losses exceeded {parseFloat(maxRisk)}% risk.</p>
              <p className="text-loss/70 text-xs">Trading should be limited until behavior improves.</p>
            </div>
          )}
        </div>
      )}

      {/* Add Deposit / Withdrawal */}
      {section === 'funding' && (
      <div className="bg-surface rounded-card p-6 shadow-elev-1">
        <h3 className="text-content-primary font-semibold mb-4">Log Deposit / Withdrawal</h3>
        <div className="grid grid-cols-2 sm:flex sm:flex-wrap gap-3 items-end">

          {/* Type toggle */}
          <div>
            <label className="text-content-secondary text-xs block mb-1">Type</label>
            <div className="flex rounded-lg overflow-hidden">
              <button
                onClick={() => setForm(f => ({ ...f, type: 'deposit' }))}
                className={`px-4 py-2 text-sm font-medium transition-colors ${
                  form.type === 'deposit' ? 'bg-profit text-canvas' : 'bg-surface-raised text-content-secondary hover:text-content-primary'
                }`}
              >
                Deposit
              </button>
              <button
                onClick={() => setForm(f => ({ ...f, type: 'withdrawal' }))}
                className={`px-4 py-2 text-sm font-medium transition-colors ${
                  form.type === 'withdrawal' ? 'bg-loss text-canvas' : 'bg-surface-raised text-content-secondary hover:text-content-primary'
                }`}
              >
                Withdrawal
              </button>
            </div>
          </div>

          {/* Account */}
          <div className="w-40">
            <label className="text-content-secondary text-xs block mb-1">Account</label>
            <Select
              name="depositAccount"
              value={form.accountId || defaultAccountId}
              onChange={(v) => setForm(f => ({ ...f, accountId: v }))}
              options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            />
          </div>

          {/* Amount */}
          <div>
            <label className="text-content-secondary text-xs block mb-1">Amount</label>
            <div className="flex items-center bg-surface-raised border border-line-strong rounded-lg px-3 py-2 focus-within:border-brand">
              <span className="text-content-secondary mr-1">$</span>
              <input
                type="number"
                min="0"
                step="0.01"
                value={form.amount}
                onChange={e => setForm(f => ({ ...f, amount: e.target.value }))}
                className="bg-transparent text-content-primary w-28 focus:outline-none"
                placeholder="0.00"
              />
            </div>
          </div>

          {/* Date */}
          <div>
            <label className="text-content-secondary text-xs block mb-1">Date</label>
            <DateField
              className="w-44"
              value={form.date}
              onChange={(v) => setForm(f => ({ ...f, date: v }))}
            />
          </div>

          {/* Note */}
          <div className="col-span-2 sm:flex-1 sm:min-w-36">
            <label className="text-content-secondary text-xs block mb-1">Note (optional)</label>
            <input
              type="text"
              value={form.note}
              onChange={e => setForm(f => ({ ...f, note: e.target.value }))}
              className="bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary w-full focus:outline-none focus:border-brand"
              placeholder="e.g. Initial deposit"
            />
          </div>

          <button
            onClick={handleAdd}
            disabled={!form.amount || parseFloat(form.amount) <= 0 || saving}
            className="col-span-2 sm:col-span-1 bg-brand hover:bg-brand-hover disabled:opacity-40 disabled:cursor-not-allowed text-content-primary px-5 py-2 rounded-lg font-medium transition-colors"
          >
            {saving ? 'Adding...' : 'Add'}
          </button>
        </div>
      </div>

      )}

      {section === 'accounts' && <AccountsSection />}

      {/* Funding History */}
      {section === 'funding' && deposits.length > 0 && (
        <div className="bg-surface rounded-card p-6 shadow-elev-1">
          <h3 className="text-content-primary font-semibold mb-4">Funding History</h3>
          <div className="space-y-1">
            {deposits.map(d => (
              <div
                key={d.id}
                className="flex items-center justify-between py-3 border-b border-line last:border-0 gap-3"
              >
                {/* Left: date + type + note stacked */}
                <div className="flex flex-col gap-0.5 min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="text-content-secondary text-xs">
                      {d.date?.toDate?.().toLocaleDateString('en-US', {
                        month: 'short', day: 'numeric', year: 'numeric'
                      })}
                    </span>
                    <span className={`text-xs font-semibold capitalize ${
                      d.type === 'deposit' ? 'text-profit' : 'text-loss'
                    }`}>
                      {d.type}
                    </span>
                    {viewingAll && accounts.length > 1 && (
                      <span className="rounded-chip bg-surface-raised px-1.5 py-0.5 text-[11px] text-content-secondary">
                        {accountName(accounts, d.accountId)}
                      </span>
                    )}
                  </div>
                  {d.note && (
                    <span className="text-content-muted text-xs truncate">{d.note}</span>
                  )}
                </div>

                {/* Right: amount + delete */}
                <div className="flex items-center gap-3 shrink-0">
                  <span className={`font-semibold text-sm ${d.type === 'deposit' ? 'text-profit' : 'text-loss'}`}>
                    {d.type === 'deposit' ? '+' : '-'}${d.amount.toFixed(2)}
                  </span>
                  <button
                    onClick={() => handleDelete(d.id)}
                    className="text-content-muted hover:text-loss transition-colors"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Goals */}
      {section === 'goals' && (
      <Card>
        <h3 className="mb-4 font-semibold text-content-primary">Goals</h3>
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-content-secondary text-xs block mb-1">Account Goal ($)</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={goalAmount}
                onChange={e => setGoalAmount(e.target.value)}
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand"
                placeholder="e.g. 10000"
              />
            </div>
            <div>
              <label className="text-content-secondary text-xs block mb-1">Goal Target Date</label>
              <DateField value={goalDate} onChange={setGoalDate} />
            </div>
          </div>

          <div>
            <label className="text-content-secondary text-xs block mb-1">Daily P&amp;L Goal (%)</label>
            <input
              type="number"
              min="0"
              step="0.1"
              value={dailyPnlGoal}
              onChange={e => setDailyPnlGoal(e.target.value)}
              className="w-full sm:w-40 bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand"
              placeholder="e.g. 25"
            />
            <p className="text-content-muted text-xs mt-1">Target combined trade return % per trading day — the same P&amp;L% shown on each trade, summed. Dashboard tracks your progress toward this each day.</p>
          </div>

          <SaveSettingsButton
            onClick={handleSaveSettings}
            saving={savingSettings}
            saved={settingsSaved}
          />
        </div>
      </Card>
      )}

      {/* Risk Rules */}
      {section === 'risk' && (
      <Card>
        <h3 className="mb-4 font-semibold text-content-primary">Risk Rules</h3>
        <div className="space-y-4">
          <div>
            <label className="text-content-secondary text-xs block mb-1">Max Risk Per Trade (%)</label>
            <input
              type="number"
              min="0"
              max="100"
              step="0.1"
              value={maxRisk}
              onChange={e => setMaxRisk(e.target.value)}
              className={`w-full sm:w-40 bg-surface-raised border rounded-control px-3 py-2 text-content-primary focus:outline-none focus:border-brand ${riskEducation?.isHigh ? 'border-loss' : 'border-line'}`}
              placeholder="e.g. 2"
            />
            <p className="text-content-muted text-xs mt-1">Recommended: 1–3% per trade for sustainable trading.</p>
            {riskEducation && (
              <div className={`mt-2 rounded-lg px-3 py-2 text-xs space-y-0.5 ${riskEducation.isHigh ? 'bg-loss/10 border border-loss/15' : 'bg-profit/10 border border-profit/15'}`}>
                {riskEducation.isHigh ? (
                  <>
                    <p className="text-loss font-semibold">⚠ {riskEducation.r}% is not risk management — it's gambling.</p>
                    <p className="text-loss/70">At {riskEducation.r}%, you need only {riskEducation.lossesToBlow} consecutive losses to blow up.</p>
                    <p className="text-profit/80">At 2%, you can survive 50+ losses in a row.</p>
                  </>
                ) : (
                  <>
                    <p className="text-profit font-semibold">✓ {riskEducation.r}% is within professional range.</p>
                    <p className="text-profit/70">You can survive {riskEducation.lossesToBlow}+ consecutive losses before blowing up.</p>
                  </>
                )}
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-content-secondary text-xs block mb-1">Max Trades Per Day</label>
              <input
                type="number"
                min="1"
                step="1"
                value={maxTradesPerDay}
                onChange={e => setMaxTradesPerDay(e.target.value)}
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand"
                placeholder="e.g. 3"
              />
              <p className="text-content-muted text-xs mt-1">Soft limit — dashboard will flag when exceeded.</p>
            </div>
            <div>
              <label className="text-content-secondary text-xs block mb-1">Max Daily Loss (%)</label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={maxDailyLoss}
                onChange={e => setMaxDailyLoss(e.target.value)}
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand"
                placeholder="e.g. 5"
              />
              <p className="text-content-muted text-xs mt-1">Stop trading when daily loss hits this %.</p>
            </div>
            <div>
              <label className="text-content-secondary text-xs block mb-1">Scratch Band (± % of account)</label>
              <input
                type="number"
                min="0"
                step="0.1"
                value={breakEven}
                onChange={e => setBreakEven(e.target.value)}
                className="w-full bg-surface-raised border border-line-strong rounded-lg px-3 py-2 text-content-primary focus:outline-none focus:border-brand"
                placeholder="e.g. 0.5"
              />
              <p className="text-content-muted text-xs mt-1">A trade whose net P&amp;L is within this % of the balance before it counts as a scratch, not a win or loss. 0 turns it off.</p>
            </div>
          </div>

          <SaveSettingsButton
            onClick={handleSaveSettings}
            saving={savingSettings}
            saved={settingsSaved}
          />
        </div>
      </Card>
      )}

      {section === 'funding' && deposits.length === 0 && (
        <div className="rounded-control border border-warn/30 bg-warn-soft px-4 py-3 text-sm text-warn">
          Add your initial deposit above to enable accurate % gain tracking on the dashboard.
        </div>
      )}
        </div>
      </div>
    </Page>
  );
}

export default Settings;

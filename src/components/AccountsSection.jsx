import { useEffect, useMemo, useState } from 'react';
import { doc, onSnapshot, setDoc } from 'firebase/firestore';
import { Plus, RefreshCw, Trash2 } from 'lucide-react';
import { db } from '../config/firebase';
import { useTrades } from '../context/TradesContext';
import { Card } from './ui/Surface';
import Select from './ui/Select';
import DateField from './ui/DateField';
import { useToast } from './ui/Toast';
import { EXCHANGES } from '../utils/tradeVenue';
import { legacyAccountId, newAccountId } from '../utils/accounts';
import { isWalletAddress } from '../utils/hyperliquid';
import { describeSync, syncHyperliquid } from '../utils/hyperliquidSync';

const pad = (n) => String(n).padStart(2, '0');
const toISODay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const fromISODay = (iso) => {
  const [y, m, d] = String(iso).split('-').map(Number);
  return y ? new Date(y, m - 1, d).getTime() : null;
};
const tradeMs = (t) => {
  const v = t.tradeDate;
  return v?.toMillis ? v.toMillis() : new Date(v).getTime() || 0;
};

const fundingDelta = (d) => (d.type === 'deposit' ? Number(d.amount) || 0 : -(Number(d.amount) || 0));

/**
 * Settings → Accounts: name each pot of money and say which exchange it is on.
 *
 * An account can only be removed while nothing is logged to it, so no trade
 * or deposit is ever orphaned. The original account can't be removed at all:
 * records from before accounts existed resolve to it.
 */
function AccountsSection() {
  const { accounts, allTrades, allDeposits } = useTrades();
  const [draft, setDraft] = useState(accounts);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncState, setSyncState] = useState({});
  const toast = useToast();

  useEffect(() => setDraft(accounts), [accounts]);
  useEffect(
    () => onSnapshot(doc(db, 'settings', 'hyperliquidSync'), (snap) => setSyncState(snap.exists() ? snap.data() : {})),
    []
  );

  // Where a first sync starts: the day of the last trade already logged in the
  // account, so the overlap is matched rather than imported twice.
  const defaultSyncFrom = (id) => {
    const last = Math.max(0, ...allTrades.filter((t) => t.accountId === id && t.status !== 'open').map(tradeMs));
    const d = last ? new Date(last) : new Date();
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  const syncNow = async () => {
    setSyncing(true);
    try {
      const result = await syncHyperliquid(accounts, allTrades);
      if (result?.errors.length) toast.error(`Hyperliquid sync failed — ${result.errors.join('; ')}`);
      else toast.success(describeSync(result) || 'Hyperliquid is up to date');
    } catch (err) {
      toast.error(`Hyperliquid sync failed — ${err.message}`);
    } finally {
      setSyncing(false);
    }
  };

  const usage = useMemo(() => {
    const map = new Map();
    const entry = (id) => {
      if (!map.has(id)) map.set(id, { trades: 0, deposits: 0, balance: 0 });
      return map.get(id);
    };
    allTrades.forEach((t) => {
      const u = entry(t.accountId);
      u.trades += 1;
      if (t.status !== 'open') u.balance += Number(t.gainLoss) || 0;
    });
    allDeposits.forEach((d) => {
      const u = entry(d.accountId);
      u.deposits += 1;
      u.balance += fundingDelta(d);
    });
    return map;
  }, [allTrades, allDeposits]);

  const legacyId = legacyAccountId(accounts);
  const dirty = JSON.stringify(draft) !== JSON.stringify(accounts);
  const valid = draft.every((a) => a.name.trim() && (!a.wallet || isWalletAddress(a.wallet)));
  const syncable = accounts.some((a) => a.exchange === 'hyperliquid' && isWalletAddress(a.wallet));

  const update = (id, patch) => setDraft((list) => list.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  const remove = (id) => setDraft((list) => list.filter((a) => a.id !== id));
  const add = () =>
    setDraft((list) => [...list, { id: newAccountId('New account', list), name: 'New account', exchange: null }]);

  const save = async () => {
    setSaving(true);
    const clean = draft.map((a) => {
      const wallet = a.exchange === 'hyperliquid' ? (a.wallet || '').trim() : '';
      return {
        id: a.id,
        name: a.name.trim(),
        exchange: a.exchange || null,
        ...(wallet ? { wallet, syncFrom: a.syncFrom || defaultSyncFrom(a.id) } : {})
      };
    });
    await setDoc(doc(db, 'settings', 'user'), { accounts: clean }, { merge: true });
    setSaving(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  return (
    <Card>
      <h3 className="mb-1 font-semibold text-content-primary">Accounts</h3>
      <p className="mb-4 text-xs text-content-muted">
        Each account has its own balance. Risk %, scratches and drawdown are measured per account.
        Switch between them from the top bar. Add a Hyperliquid wallet address and new trades import
        automatically each time the app opens.
      </p>

      <div className="space-y-3">
        {draft.map((a) => {
          const u = usage.get(a.id) || { trades: 0, deposits: 0, balance: 0 };
          const inUse = u.trades > 0 || u.deposits > 0;
          const canDelete = !inUse && a.id !== legacyId;
          return (
            <div key={a.id} className="grid grid-cols-[1fr_auto] gap-3 rounded-control border border-line p-3 sm:grid-cols-[1fr_10rem_auto] sm:items-end">
              <div>
                <label className="mb-1 block text-xs text-content-secondary">Name</label>
                <input
                  type="text"
                  value={a.name}
                  onChange={(e) => update(a.id, { name: e.target.value })}
                  className="w-full rounded-lg border border-line-strong bg-surface-raised px-3 py-2 text-content-primary focus:border-brand focus:outline-none"
                />
              </div>
              <div className="col-span-2 row-start-2 sm:col-span-1 sm:row-start-auto">
                <label className="mb-1 block text-xs text-content-secondary">Exchange</label>
                <Select
                  name={`exchange-${a.id}`}
                  value={a.exchange || ''}
                  onChange={(v) => update(a.id, { exchange: v || null })}
                  options={[{ value: '', label: '—' }, ...EXCHANGES]}
                />
              </div>
              <button
                type="button"
                onClick={() => remove(a.id)}
                disabled={!canDelete}
                title={canDelete ? 'Remove account' : a.id === legacyId ? 'The original account can’t be removed' : 'Has trades or deposits logged to it'}
                aria-label={`Remove ${a.name}`}
                className="self-end rounded-control p-2 text-content-muted transition-colors hover:text-loss disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:text-content-muted"
              >
                <Trash2 size={15} />
              </button>
              {a.exchange === 'hyperliquid' && (
                <div className="col-span-2 grid gap-3 sm:col-span-3 sm:grid-cols-[1fr_12rem]">
                  <div>
                    <label className="mb-1 block text-xs text-content-secondary">
                      Wallet address <span className="text-content-muted">(public, read-only — for auto-sync)</span>
                    </label>
                    <input
                      type="text"
                      value={a.wallet || ''}
                      onChange={(e) => update(a.id, { wallet: e.target.value.trim() })}
                      placeholder="0x…"
                      spellCheck={false}
                      autoComplete="off"
                      className={`w-full rounded-lg border bg-surface-raised px-3 py-2 font-mono text-sm text-content-primary focus:outline-none ${
                        a.wallet && !isWalletAddress(a.wallet) ? 'border-loss' : 'border-line-strong focus:border-brand'
                      }`}
                    />
                  </div>
                  {a.wallet && (
                    <div>
                      <label className="mb-1 block text-xs text-content-secondary">Import trades closed from</label>
                      <DateField
                        name={`syncFrom-${a.id}`}
                        value={toISODay(a.syncFrom || defaultSyncFrom(a.id))}
                        onChange={(v) => update(a.id, { syncFrom: fromISODay(v) })}
                      />
                    </div>
                  )}
                  {syncState[a.id] && (
                    <p className={`text-xs sm:col-span-2 ${syncState[a.id].error ? 'text-loss' : 'text-content-muted'}`}>
                      {syncState[a.id].error
                        ? `Last sync failed: ${syncState[a.id].error}`
                        : `Last synced ${new Date(syncState[a.id].lastSyncAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`}
                    </p>
                  )}
                </div>
              )}
              <p className="col-span-2 text-xs text-content-muted sm:col-span-3">
                <span className={`tabular font-medium ${u.balance >= 0 ? 'text-content-secondary' : 'text-loss'}`}>
                  ${u.balance.toFixed(2)}
                </span>
                {' · '}{u.trades} trade{u.trades === 1 ? '' : 's'} · {u.deposits} funding event{u.deposits === 1 ? '' : 's'}
              </p>
            </div>
          );
        })}
      </div>

      <div className="mt-4 flex flex-wrap gap-3">
        <button
          type="button"
          onClick={add}
          className="flex items-center gap-1.5 rounded-control border border-line bg-surface-raised px-3 py-2 text-sm text-content-primary hover:bg-surface-hover"
        >
          <Plus size={15} /> Add account
        </button>
        {syncable && (
          <button
            type="button"
            onClick={syncNow}
            disabled={syncing || dirty}
            title={dirty ? 'Save your changes first' : 'Import new trades from Hyperliquid'}
            className="flex items-center gap-1.5 rounded-control border border-line bg-surface-raised px-3 py-2 text-sm text-content-primary hover:bg-surface-hover disabled:opacity-40"
          >
            <RefreshCw size={15} className={syncing ? 'animate-spin' : ''} /> {syncing ? 'Syncing…' : 'Sync Hyperliquid'}
          </button>
        )}
        <button
          type="button"
          onClick={save}
          disabled={!dirty || !valid || saving}
          className={`ml-auto rounded-control px-5 py-2 text-sm font-medium text-content-primary transition-colors disabled:opacity-40 ${
            saved ? 'bg-profit/80' : 'bg-brand hover:bg-brand-hover'
          }`}
        >
          {saving ? 'Saving…' : saved ? '✓ Saved' : 'Save Accounts'}
        </button>
      </div>
    </Card>
  );
}

export default AccountsSection;

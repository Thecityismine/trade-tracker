import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { collection, doc, onSnapshot, orderBy, query } from 'firebase/firestore';
import { db } from '../config/firebase';
import { DEFAULT_BREAK_EVEN_PERCENT, withOutcomes } from '../utils/outcome';
import {
  ALL_ACCOUNTS,
  DEFAULT_ACCOUNTS,
  legacyAccountId,
  normalizeAccounts,
  resolveDepositAccount,
  resolveTradeAccount
} from '../utils/accounts';

const SELECTED_ACCOUNT_KEY = 'tt.selectedAccount';

const readSelectedAccount = () => {
  try {
    return localStorage.getItem(SELECTED_ACCOUNT_KEY) || ALL_ACCOUNTS;
  } catch {
    return ALL_ACCOUNTS;
  }
};

const TradesContext = createContext({
  trades: [],
  openTrades: [],
  deposits: [],
  accounts: DEFAULT_ACCOUNTS,
  selectedAccountId: ALL_ACCOUNTS,
  setSelectedAccountId: () => {},
  breakEvenPercent: DEFAULT_BREAK_EVEN_PERCENT,
  loading: true,
  error: null
});

export function TradesProvider({ children }) {
  const [rawTrades, setRawTrades] = useState([]);
  const [rawDeposits, setRawDeposits] = useState([]);
  const [tradesLoaded, setTradesLoaded] = useState(false);
  const [depositsLoaded, setDepositsLoaded] = useState(false);
  const [error, setError] = useState(null);
  const [breakEvenPercent, setBreakEvenPercent] = useState(DEFAULT_BREAK_EVEN_PERCENT);
  const [accounts, setAccounts] = useState(DEFAULT_ACCOUNTS);
  const [selectedAccount, setSelectedAccount] = useState(readSelectedAccount);

  useEffect(() => {
    return onSnapshot(doc(db, 'settings', 'user'), (snap) => {
      const data = snap.exists() ? snap.data() : {};
      setBreakEvenPercent(data.breakEvenPercent ?? DEFAULT_BREAK_EVEN_PERCENT);
      setAccounts(normalizeAccounts(data.accounts));
    });
  }, []);

  useEffect(() => {
    const q = query(collection(db, 'trades'), orderBy('tradeDate', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        setRawTrades(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        setTradesLoaded(true);
        setError(null);
      },
      // A listener with no error handler fails silently: the array stays empty
      // and every page renders a healthy-looking account worth $0, which is
      // indistinguishable from having no trades at all.
      (err) => {
        console.error('Firestore trades listener failed:', err);
        setError(err);
        setTradesLoaded(true);
      }
    );
  }, []);

  useEffect(() => {
    const q = query(collection(db, 'deposits'), orderBy('date', 'desc'));
    return onSnapshot(
      q,
      (snap) => {
        setRawDeposits(snap.docs.map(d => ({ id: d.id, ...d.data() })));
        setDepositsLoaded(true);
      },
      (err) => {
        console.error('Firestore deposits listener failed:', err);
        setError(err);
        setDepositsLoaded(true);
      }
    );
  }, []);

  // Every record gets its resolved account, so older records with no
  // accountId still land in the right one (see utils/accounts).
  const allTrades = useMemo(
    () => rawTrades.map((t) => ({ ...t, accountId: resolveTradeAccount(t, accounts) })),
    [rawTrades, accounts]
  );
  const allDeposits = useMemo(
    () => rawDeposits.map((d) => ({ ...d, accountId: resolveDepositAccount(d, accounts) })),
    [rawDeposits, accounts]
  );

  // A saved selection for an account that has since been removed falls back
  // to everything rather than showing an empty app.
  const selectedAccountId = selectedAccount === ALL_ACCOUNTS || accounts.some((a) => a.id === selectedAccount)
    ? selectedAccount
    : ALL_ACCOUNTS;

  const setSelectedAccountId = useCallback((id) => {
    setSelectedAccount(id);
    try {
      localStorage.setItem(SELECTED_ACCOUNT_KEY, id);
    } catch {
      // Private mode: the choice just doesn't survive a reload.
    }
  }, []);

  // Every downstream page treats `trades` as realized results, so an open
  // position must never reach them — it has no exit price and no P&L, and
  // would land in the stats as a $0 trade. Trades logged before open-position
  // tracking existed have no `status` at all, so anything that isn't
  // explicitly open counts as closed.
  //
  // Each closed trade also carries `outcome` — win, loss or scratch — so every
  // page classifies small results the same way. Outcomes are worked out over
  // every account before filtering, against each trade's own account balance.
  const closedWithOutcomes = useMemo(
    () => withOutcomes(allTrades.filter((t) => t.status !== 'open'), allDeposits, breakEvenPercent),
    [allTrades, allDeposits, breakEvenPercent]
  );

  const inSelected = useCallback(
    (item) => selectedAccountId === ALL_ACCOUNTS || item.accountId === selectedAccountId,
    [selectedAccountId]
  );

  const trades = useMemo(() => closedWithOutcomes.filter(inSelected), [closedWithOutcomes, inSelected]);
  const deposits = useMemo(() => allDeposits.filter(inSelected), [allDeposits, inSelected]);
  const openTrades = useMemo(
    () => allTrades.filter((t) => t.status === 'open' && inSelected(t)),
    [allTrades, inSelected]
  );

  // Where a new trade or deposit goes when nothing else says: the account in
  // view, or the original one when viewing all of them.
  const defaultAccountId = selectedAccountId === ALL_ACCOUNTS ? legacyAccountId(accounts) : selectedAccountId;

  return (
    <TradesContext.Provider
      value={{
        trades,
        openTrades,
        deposits,
        accounts,
        selectedAccountId,
        setSelectedAccountId,
        defaultAccountId,
        // Every account regardless of the switcher, for the few places that
        // manage accounts themselves (Settings → Accounts).
        allTrades,
        allDeposits,
        breakEvenPercent,
        loading: !tradesLoaded || !depositsLoaded,
        error
      }}
    >
      {children}
    </TradesContext.Provider>
  );
}

export function useTrades() {
  return useContext(TradesContext);
}

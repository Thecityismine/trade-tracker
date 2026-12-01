import { useEffect, useRef } from 'react';
import { useTrades } from '../context/TradesContext';
import { useToast } from './ui/Toast';
import { describeSync, syncHyperliquid } from '../utils/hyperliquidSync';
import { isWalletAddress } from '../utils/hyperliquid';

// Often enough to catch a trade closed on the phone between visits; rarely
// enough that flicking between tabs doesn't hammer the API.
const MIN_GAP = 2 * 60 * 1000;

/**
 * Pulls new Hyperliquid trades when the app opens and whenever it comes back
 * into view. Renders nothing; reports only when something changed or failed.
 */
function HyperliquidAutoSync() {
  const { accounts, loading } = useTrades();
  const toast = useToast();
  const lastRun = useRef(0);
  // The latest accounts for the visibility handler, without re-binding it.
  // Trades are read from the server by the sync itself.
  const latest = useRef({ accounts });
  latest.current = { accounts };

  const hasWallet = accounts.some((a) => a.exchange === 'hyperliquid' && isWalletAddress(a.wallet));

  useEffect(() => {
    if (loading || !hasWallet) return undefined;

    const run = async () => {
      if (Date.now() - lastRun.current < MIN_GAP) return;
      lastRun.current = Date.now();
      try {
        const result = await syncHyperliquid(latest.current.accounts);
        if (!result) return;
        if (result.errors.length) toast.error(`Hyperliquid sync failed — ${result.errors.join('; ')}`);
        else if (describeSync(result)) toast.success(`Hyperliquid: ${describeSync(result)}`);
      } catch (err) {
        toast.error(`Hyperliquid sync failed — ${err.message}`);
      }
    };

    run();
    const onVisible = () => { if (document.visibilityState === 'visible') run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [loading, hasWallet]); // eslint-disable-line react-hooks/exhaustive-deps

  return null;
}

export default HyperliquidAutoSync;

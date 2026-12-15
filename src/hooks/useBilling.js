import { useCallback, useEffect, useMemo, useState } from 'react';
import { fetchBillingOverview, getTopUpUrl } from '../services/billingService';
import { currentAccountId } from '../lib/accountScope';
import { loadCached, loadShared, peekCache } from '../lib/resourceCache';
import useRefreshOnFocus from './useRefreshOnFocus';
import { friendlyError } from '../lib/friendlyError';

const REFRESH_MS = 60_000;

// Billing state for the signed-in business: ONE balance (KES), month spend, spend by category, 30-day trend,
// recent wallet activity. Rates are never exposed; only an approximate message count.
//
// topUp(): opens the top-up link (VITE_TOPUP_URL). Returns false when no link is configured yet,
// so the UI can say "coming soon" instead of doing nothing.
export function useBilling(businessId = null) {
  // Remembered between visits and shared between the cards that show the balance (one request, not one per card).
  const cacheKey = `billing:${businessId || localStorage.getItem('business_id')}:${currentAccountId() || ''}`;
  const [overview, setOverview] = useState(() => peekCache(cacheKey)?.value ?? null);
  const [loading, setLoading] = useState(() => !peekCache(cacheKey));
  const [error, setError] = useState(null);

  const load = useCallback(async ({ silent = false, maxAge = 0 } = {}) => {
    if (!silent && !peekCache(cacheKey)) setLoading(true);
    try {
      const fetcher = () => fetchBillingOverview(businessId);
      setOverview(await (maxAge ? loadCached(cacheKey, fetcher, maxAge) : loadShared(cacheKey, fetcher)));
      setError(null);
    } catch (e) {
      console.error('[useBilling] load failed:', e);
      setError(friendlyError(e, 'Could not load billing'));
    } finally {
      setLoading(false);
    }
  }, [businessId, cacheKey]);

  useEffect(() => {
    load({ maxAge: 30_000 });   // a balance read in the last 30 s is reused as is
  }, [load]);
  useRefreshOnFocus(() => load({ silent: true }), REFRESH_MS);

  const topUpUrl = useMemo(() => getTopUpUrl(businessId), [businessId]);
  const topUp = useCallback(() => {
    if (!topUpUrl) return false;
    window.open(topUpUrl, '_blank', 'noopener,noreferrer');
    return true;
  }, [topUpUrl]);

  return { overview, loading, error, refetch: load, topUp, canTopUp: !!topUpUrl };
}

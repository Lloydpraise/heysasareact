import { useCallback } from 'react';
import { loadCached, useCachedResource } from '../lib/resourceCache';
import { getDashboardMetrics } from '../services/analyticsService';
import { friendlyError } from '../lib/friendlyError';
import { useReloadOnReconnect } from './useRefreshOnFocus';

const USE_MOCK_DATA = import.meta.env.VITE_USE_MOCK_ANALYTICS === 'true';

export const analyticsKey = (businessId) => (USE_MOCK_DATA ? 'analytics:mock' : businessId ? `analytics:${businessId}` : null);

async function loadAnalytics(businessId) {
  if (USE_MOCK_DATA) {
    console.warn('[useAnalytics] Mock analytics enabled by VITE_USE_MOCK_ANALYTICS.');
    const { MOCK_ANALYTICS } = await import('../services/mockAnalytics');
    return { data: MOCK_ANALYTICS, at: new Date() };
  }
  const liveData = await getDashboardMetrics(businessId);
  if (!liveData || typeof liveData !== 'object') throw new Error("Couldn't load analytics.");
  return { data: liveData, at: new Date() };
}

// Fetch the Analytics numbers in the background (after Home has loaded), so the first open is instant too.
export function preloadAnalytics(businessId) {
  const key = analyticsKey(businessId);
  if (key) loadCached(key, () => loadAnalytics(businessId), 60_000).catch(() => {});
}

// Single fetch for the whole analytics payload — every tab reads its own
// slice out of the same object via AnalyticsContext instead of each tab
// re-fetching.
export function useAnalytics() {
  const businessId = typeof window !== 'undefined' ? (window.currentBusinessId || localStorage.getItem('business_id')) : null;
  const key = analyticsKey(businessId);

  // Remembered between visits (and in this browser): coming back to Analytics shows the last numbers at once and
  // refreshes them quietly when they are older than a minute.
  const loader = useCallback(() => loadAnalytics(businessId), [businessId]);
  const { data: cached, error: loadError, reload } = useCachedResource(key, loader, { maxAge: 60_000 });

  const fetchAnalytics = useCallback(() => reload(), [reload]);
  useReloadOnReconnect(fetchAnalytics);

  const error = !key ? 'No business selected yet.' : loadError ? friendlyError(loadError, "Couldn't load analytics.") : null;
  return { data: cached?.data ?? null, loading: !cached && !error, error, lastFetchedAt: cached?.at ?? null, refetch: fetchAnalytics };
}

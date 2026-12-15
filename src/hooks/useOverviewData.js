import { useCallback, useMemo, useState } from 'react';
import { loadCached, useCachedResource } from '../lib/resourceCache';
import { fetchOverviewData, saveFunnelConfig } from '../services/overviewService';
import { computeOverview } from '../utils/overviewMetrics';
import { useMessageMetrics } from './useMessageMetrics';
import { fetchMessageMetrics } from '../services/overviewRollups';
import { resolvePeriod } from '../utils/analyticsPeriods';
import { friendlyError } from '../lib/friendlyError';
import { useReloadOnReconnect } from './useRefreshOnFocus';

const PERIOD_KEY = 'heysasa.analytics.period';

function readPeriod() {
  try { return localStorage.getItem(PERIOD_KEY) || 'this_week'; } catch { return 'this_week'; }
}

export const overviewKey = (businessId) => `overview-data:${businessId}`;

// Start loading the Overview numbers before the Overview tab is on screen (called by the Analytics page).
export function preloadOverviewData(businessId) {
  if (!businessId) return;
  loadCached(overviewKey(businessId), () => fetchOverviewData(businessId), 60_000).catch(() => {});
  // The period numbers too (they are remembered for a minute by fetchMessageMetrics).
  const period = resolvePeriod(readPeriod());
  fetchMessageMetrics(businessId, period.start, period.end, 130).catch(() => {});
  fetchMessageMetrics(businessId, period.prevStart, period.prevEnd, 130).catch(() => {});
}

export function useOverviewData() {
  const [periodId, setPeriodIdState] = useState(readPeriod);
  const [savingFunnel, setSavingFunnel] = useState(false);

  const businessId = typeof window !== 'undefined' ? (window.currentBusinessId || localStorage.getItem('business_id')) : null;

  // Remembered between visits (and started early by the Analytics page itself), so the Overview tab paints at once.
  const { data: cachedRaw, error: loadError, reload: load, setData: setRaw } = useCachedResource(
    businessId ? overviewKey(businessId) : null,
    useCallback(() => fetchOverviewData(businessId), [businessId]),
    { maxAge: 60_000 },
  );
  const raw = cachedRaw ?? null;
  const error = !businessId ? 'No business selected yet.' : loadError ? friendlyError(loadError, "Couldn't load analytics.") : null;
  const loading = !raw && !error;

  const setPeriodId = useCallback((id) => {
    setPeriodIdState(id);
    try { localStorage.setItem(PERIOD_KEY, id); } catch { /* ignore */ }
  }, []);

  const period = useMemo(() => resolvePeriod(periodId), [periodId]);

  const { metrics, error: metricsError } = useMessageMetrics(businessId, raw, period);
  const overview = useMemo(() => {
    if (!raw || metrics === null) return null;    // null: the database is still counting this period
    return computeOverview({
      leads: raw.leads, messages: raw.messages, wins: raw.wins, products: raw.products,
      config: raw.funnelConfig, period, messageMetrics: metrics,
    });
  }, [raw, period, metrics]);

  const saveFunnel = useCallback(async (stages) => {
    setSavingFunnel(true);
    try {
      const result = await saveFunnelConfig(businessId, stages);
      setRaw((r) => (r ? { ...r, funnelConfig: result.stages, funnelSavedIn: result.saved } : r));
      return result;
    } finally {
      setSavingFunnel(false);
    }
  }, [businessId]);

  useReloadOnReconnect(load);

  return { raw, overview, period, periodId, setPeriodId, loading: loading || (Boolean(raw?.rollup) && !overview && !metricsError), error: error || metricsError, reload: load, saveFunnel, savingFunnel };
}

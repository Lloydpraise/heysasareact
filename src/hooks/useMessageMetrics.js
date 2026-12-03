import { useEffect, useState } from 'react';
import { fetchMessageMetrics } from '../services/overviewRollups';
import { friendlyError } from '../lib/friendlyError';

// When Home / Analytics got their numbers from the database (raw.rollup), the "active / contacted / replied" figures
// for the chosen period come from the database too: two small calls (this period and the one before it).
// Returns { metrics, error }. metrics is null while they load, and `undefined` when the data was loaded the old way.
export function useMessageMetrics(businessId, raw, period) {
  const rollup = Boolean(raw?.rollup);
  const key = rollup ? `${businessId}|${period.start.getTime()}|${period.end.getTime()}|${period.prevStart.getTime()}|${period.prevEnd.getTime()}` : '';
  const [state, setState] = useState({ key: '', metrics: null, error: null });

  useEffect(() => {
    if (!rollup || !businessId) return undefined;
    let cancelled = false;
    Promise.all([
      fetchMessageMetrics(businessId, period.start, period.end, raw.days),
      fetchMessageMetrics(businessId, period.prevStart, period.prevEnd, raw.days),
    ]).then(([cur, prev]) => {
      if (!cancelled) setState({ key, metrics: cur && prev ? { cur, prev } : null, error: null });
    }).catch((error) => {
      if (!cancelled) setState({ key, metrics: null, error: friendlyError(error, 'Could not load your results.') });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, businessId, rollup]);

  if (!rollup) return { metrics: undefined, error: null };
  return state.key === key ? { metrics: state.metrics, error: state.error } : { metrics: null, error: null };
}

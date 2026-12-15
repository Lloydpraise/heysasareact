import { useEffect, useState } from 'react';
import { fetchMessageMetrics, peekMessageMetrics } from '../services/overviewRollups';
import { friendlyError } from '../lib/friendlyError';

// When Home / Analytics got their numbers from the database (raw.rollup), the "active / contacted / replied" figures
// for the chosen period come from the database too: two small calls (this period and the one before it).
// They are asked for straight away, at the same time as the main numbers (not after them), because the database
// functions are installed; if it turns out they are not (raw arrives without rollup), the answer is simply ignored.
// Returns { metrics, error }. metrics is null while they load, and `undefined` when the data was loaded the old way.
const DEFAULT_DAYS = 130;

export function useMessageMetrics(businessId, raw, period, days = DEFAULT_DAYS) {
  const oldWay = Boolean(raw) && !raw.rollup;
  const windowDays = raw?.days || days;
  const key = businessId && !oldWay ? `${businessId}|${period.start.getTime()}|${period.end.getTime()}|${period.prevStart.getTime()}|${period.prevEnd.getTime()}|${windowDays}` : '';
  const [state, setState] = useState({ key: '', metrics: null, error: null });

  useEffect(() => {
    if (!key) return undefined;
    let cancelled = false;
    Promise.all([
      fetchMessageMetrics(businessId, period.start, period.end, windowDays),
      fetchMessageMetrics(businessId, period.prevStart, period.prevEnd, windowDays),
    ]).then(([cur, prev]) => {
      if (!cancelled) setState({ key, metrics: cur && prev ? { cur, prev } : null, error: null });
    }).catch((error) => {
      if (!cancelled) setState({ key, metrics: null, error: friendlyError(error, 'Could not load your results.') });
    });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (oldWay) return { metrics: undefined, error: null };
  if (state.key === key) return { metrics: state.metrics, error: state.error };
  // Not answered for this period yet: show the remembered numbers (if any) while the fresh ones load, so nothing flashes.
  const cur = key ? peekMessageMetrics(businessId, period.start, period.end, windowDays) : undefined;
  const prev = key ? peekMessageMetrics(businessId, period.prevStart, period.prevEnd, windowDays) : undefined;
  return { metrics: cur && prev ? { cur, prev } : null, error: null };
}

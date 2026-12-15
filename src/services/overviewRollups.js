import { supabase } from '../lib/supabase';
import { cacheEntries, dropCache, loadCached, peekCache } from '../lib/resourceCache';

// Home and the Analytics Overview ask the database for numbers instead of downloading every lead and message
// (see supabase/migrations/20261130000000_overview_and_analytics_rollups.sql). When those functions are not installed
// yet, each helper returns null and the caller uses the previous loading path.
let missing = false;
const isMissing = (error) => /PGRST202|42883|could not find the function/i.test(`${error?.code || ''} ${error?.message || ''}`);

async function call(name, args) {
  if (!supabase || missing) return null;
  const { data, error } = await supabase.rpc(name, args);
  if (error) {
    if (isMissing(error)) { missing = true; return null; }
    throw error;
  }
  return data ?? null;
}

// Leads (compact), wins, products and currency, shaped like the old loaders returned them.
// Home and Analytics ask for exactly the same thing, so they share one request and its answer for a minute.
export async function fetchOverviewInputs(businessId, days) {
  const data = await loadCached(`overview-inputs:${businessId}:${days}`, () => call('overview_inputs', { p_business_id: String(businessId), p_days: days }), 60_000);
  if (!data) return null;
  return {
    leads: (data.leads || []).map((lead) => ({
      id: lead.id,
      lead_quality: lead.lead_quality,
      lead_state: lead.lead_state,
      intent_score: lead.intent_score,
      product_interests: Array.isArray(lead.product_interests) ? lead.product_interests : [],
      cameInAt: lead.came_in_at ? new Date(lead.came_in_at) : null,
    })),
    wins: (data.wins || []).map((win) => ({ contact_id: win.contact_id, at: win.at ? new Date(win.at) : null, value: Number(win.value) || 0 }))
      .filter((win) => win.at && !Number.isNaN(win.at.getTime())),
    products: data.products || [],
    currency: data.currency || 'KES',
  };
}

// Active / contacted / replied for one stretch of time, remembered for a minute so switching back and forth is free
// (and saved in this browser with the rest of Analytics, so the Overview opens at once after a reload too).
const METRIC_TTL_MS = 60_000;
const metricKey = (businessId, from, to, days) => `msg-metrics:${businessId}|${from.getTime()}|${to.getTime()}|${days}`;

// The remembered answer for one stretch of time, even an old one: the screen shows it while a fresh one is fetched.
// For "this week" the comparison period ends at "the same moment last week", which moves with the clock, so an
// exact match is rare: then the newest answer for the same start is used for the moment the fresh one takes.
export function peekMessageMetrics(businessId, from, to, days = 130) {
  const exact = peekCache(metricKey(businessId, from, to, days));
  if (exact) return exact.value;
  let best = null;
  for (const [key, entry] of cacheEntries(`msg-metrics:${businessId}|${from.getTime()}|`)) {
    if (key.endsWith(`|${days}`) && (!best || entry.at > best.at)) best = entry;
  }
  return best?.value;
}

export async function fetchMessageMetrics(businessId, from, to, days = 130) {
  // Home and Analytics can ask for the same period at the same moment: they share the request that is already running.
  return loadCached(metricKey(businessId, from, to, days), async () => {
    const data = await call('overview_message_metrics', { p_business_id: String(businessId), p_from: from.toISOString(), p_to: to.toISOString(), p_days: days });
    if (!data) throw Object.assign(new Error('metrics unavailable'), { missingRollup: true });
    // "This week" compares with "last week up to this moment", a new key every time: keep only the newest per start.
    const key = metricKey(businessId, from, to, days);
    for (const [other] of cacheEntries(`msg-metrics:${businessId}|${from.getTime()}|`)) if (other !== key) dropCache(other);
    return { active: Number(data.active) || 0, contacted: Number(data.contacted) || 0, replied: Number(data.replied) || 0 };
  }, METRIC_TTL_MS).catch((error) => {
    if (error?.missingRollup) return null;
    throw error;
  });
}

// The whole Analytics page, counted by the database. `timezone` is the viewer's, for the hour-and-weekday grid.
export async function fetchAnalyticsDashboard(businessId, timezone) {
  return call('analytics_dashboard', { p_business_id: String(businessId), p_tz: timezone || 'UTC' });
}

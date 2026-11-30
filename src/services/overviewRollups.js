import { supabase } from '../lib/supabase';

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
export async function fetchOverviewInputs(businessId, days) {
  const data = await call('overview_inputs', { p_business_id: String(businessId), p_days: days });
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

// Active / contacted / replied for one stretch of time, remembered for a minute so switching back and forth is free.
const metricCache = new Map();
const METRIC_TTL_MS = 60_000;

export async function fetchMessageMetrics(businessId, from, to, days = 130) {
  const key = `${businessId}|${from.getTime()}|${to.getTime()}|${days}`;
  const hit = metricCache.get(key);
  if (hit && Date.now() - hit.at < METRIC_TTL_MS) return hit.value;
  const data = await call('overview_message_metrics', { p_business_id: String(businessId), p_from: from.toISOString(), p_to: to.toISOString(), p_days: days });
  if (!data) return null;
  const value = { active: Number(data.active) || 0, contacted: Number(data.contacted) || 0, replied: Number(data.replied) || 0 };
  metricCache.set(key, { value, at: Date.now() });
  return value;
}

// The whole Analytics page, counted by the database. `timezone` is the viewer's, for the hour-and-weekday grid.
export async function fetchAnalyticsDashboard(businessId, timezone) {
  return call('analytics_dashboard', { p_business_id: String(businessId), p_tz: timezone || 'UTC' });
}

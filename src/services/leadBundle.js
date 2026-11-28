import { supabase } from '../lib/supabase';

// Opening a lead needs a lot of small facts (long AI notes, lists, follow-ups, calls, tasks, meetings, activity...).
// The database hands them over in one call (lead_open_bundle) instead of about 20 requests.
//
// Returns the bundle, or null when the database function is not installed yet (the caller then reads each table
// itself, as before). Two parts of the screen ask at the same moment, so a call in flight is shared; it is dropped
// right after, so the next open (or a reload after an action) always reads fresh data.
let missing = false;
const inFlight = new Map();

export function isMissingBundleFunction(error) {
  return /PGRST202|42883|could not find the function/i.test(`${error?.code || ''} ${error?.message || ''}`);
}

export async function fetchLeadOpenBundle(businessId, leadId) {
  if (!supabase || missing || !businessId || !leadId) return null;
  const key = `${businessId}|${leadId}`;
  const existing = inFlight.get(key);
  if (existing) return existing;
  const request = supabase.rpc('lead_open_bundle', { p_business_id: String(businessId), p_lead_id: leadId })
    .then(({ data, error }) => {
      if (error) {
        if (isMissingBundleFunction(error)) { missing = true; return null; }
        throw error;
      }
      return data || null;
    })
    .finally(() => { setTimeout(() => inFlight.delete(key), 1500); });
  inFlight.set(key, request);
  return request;
}

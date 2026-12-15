import { loadCached } from '../../lib/resourceCache';
import { fetchAutomationRules, fetchLists } from '../../services/listsCampaignsService';

// Lists and rules already loaded (this visit, or an earlier one in this browser): coming back to the screen shows them
// at once and refreshes quietly.
export const listsKey = (businessId) => `lists:${businessId}`;
export const rulesKey = (businessId) => `rules:${businessId}`;
export const FRESH_MS = 60_000;

export async function loadRules(businessId) {
  const out = {};
  (await fetchAutomationRules(businessId)).forEach((r) => {
    out[r.rule_id] = { enabled: r.enabled, disabled_at: r.disabled_at, factors: r.factors };
  });
  return out;
}

// Load the lists in the background (after Home has loaded), so the Lists screen opens with them already there.
export function preloadLists(businessId) {
  if (!businessId) return;
  loadCached(listsKey(businessId), () => fetchLists(businessId), FRESH_MS).catch(() => {});
  loadCached(rulesKey(businessId), () => loadRules(businessId), FRESH_MS).catch(() => {});
}

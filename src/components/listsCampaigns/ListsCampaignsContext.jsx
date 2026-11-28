// listsCampaigns/ListsCampaignsContext.jsx
import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { fetchAutomationRules, fetchLists, subscribeToLists } from '../../services/listsCampaignsService';
import { MOCK_LISTS } from './constants';
import { throttledRefresh } from '../../lib/throttledRefresh';

// Lists and rules already loaded earlier in this visit: coming back to the screen shows them at once and refreshes quietly.
const listsCache = new Map(); // businessId -> { lists, rules, at }

const DEFAULT_LISTS_CAMPAIGNS_CONTEXT = {
  businessId: null,
  ruleStatuses: {},
  lists: [],
  selectedListId: null,
  setSelectedListId: () => {},
  refetchRules: async () => {},
  setRuleStatus: () => {},
  refetchLists: async () => {},
  loading: false,
  error: null,
};

const ListsCampaignsContext = createContext(DEFAULT_LISTS_CAMPAIGNS_CONTEXT);

export function ListsCampaignsProvider({ children }) {
  const businessId = typeof window !== 'undefined' ? window.localStorage.getItem('business_id') : null;

  const cachedAtMount = businessId ? listsCache.get(businessId) : null;
  const [ruleStatuses, setRuleStatuses] = useState(cachedAtMount?.rules ?? null);
  const [lists, setLists] = useState(() => (businessId ? cachedAtMount?.lists ?? null : MOCK_LISTS));
  const [selectedListId, setSelectedListId] = useState(null);
  const [loading, setLoading] = useState(Boolean(businessId) && !cachedAtMount);
  const [error, setError] = useState(null);

  const setRuleStatus = useCallback((ruleId, update) => {
    setRuleStatuses((current) => ({
      ...(current ?? {}),
      [ruleId]: typeof update === 'function' ? update(current?.[ruleId] ?? {}) : update,
    }));
  }, []);

  const refetchRules = useCallback(async () => {
    if (!businessId) return;
    const rows = await fetchAutomationRules(businessId);
    const byId = {};
    rows.forEach((r) => {
      byId[r.rule_id] = { enabled: r.enabled, disabled_at: r.disabled_at, factors: r.factors };
    });
    setRuleStatuses(byId);
    listsCache.set(businessId, { ...(listsCache.get(businessId) || {}), rules: byId, at: Date.now() });
  }, [businessId]);

  const refetchLists = useCallback(async () => {
    if (!businessId) return;
    const rows = await fetchLists(businessId);
    setLists(rows);
    listsCache.set(businessId, { ...(listsCache.get(businessId) || {}), lists: rows, at: Date.now() });
  }, [businessId]);

  useEffect(() => {
    if (!businessId) {
      return;
    }
    const cached = listsCache.get(businessId);
    if (cached?.lists && cached?.rules && Date.now() - cached.at < 60_000) return;   // fresh: nothing to fetch
    Promise.all([refetchRules(), refetchLists()])
      .catch((fetchError) => {
        setError(fetchError);
        setLists((current) => current ?? MOCK_LISTS);
        setRuleStatuses((current) => current ?? {});
      })
      .finally(() => setLoading(false));
  }, [businessId, refetchRules, refetchLists]);

  useEffect(() => {
    if (!businessId) return undefined;

    // Any contact, chat or list change lands here, which on a busy business is constant. Re-read the lists at most
    // every 30 s, and not while the browser tab is hidden.
    const refresh = throttledRefresh(() => { refetchRules().catch(() => {}); refetchLists().catch(() => {}); }, 30_000);
    const unsubscribe = subscribeToLists(businessId, refresh);

    return () => { refresh.cancel(); unsubscribe(); };
  }, [businessId, refetchRules, refetchLists]);

  return (
    <ListsCampaignsContext.Provider
      value={{
        businessId,
        ruleStatuses,
        lists,
        selectedListId,
        setSelectedListId,
        refetchRules,
        setRuleStatus,
        refetchLists,
        loading,
        error,
      }}
    >
      {children}
    </ListsCampaignsContext.Provider>
  );
}

export function useListsCampaigns() {
  const ctx = useContext(ListsCampaignsContext);
  return ctx ?? DEFAULT_LISTS_CAMPAIGNS_CONTEXT;
}
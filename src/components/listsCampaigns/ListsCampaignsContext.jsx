// listsCampaigns/ListsCampaignsContext.jsx
import { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { fetchLists, subscribeToLists } from '../../services/listsCampaignsService';
import { MOCK_LISTS } from './constants';
import { throttledRefresh } from '../../lib/throttledRefresh';
import { loadShared, peekCache, staleCache } from '../../lib/resourceCache';
import { FRESH_MS, listsKey, loadRules, rulesKey } from './listsCache';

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

  const cachedLists = businessId ? peekCache(listsKey(businessId)) : null;
  const cachedRules = businessId ? peekCache(rulesKey(businessId)) : null;
  const [ruleStatuses, setRuleStatuses] = useState(cachedRules?.value ?? null);
  const [lists, setLists] = useState(() => (businessId ? cachedLists?.value ?? null : MOCK_LISTS));
  const [selectedListId, setSelectedListId] = useState(null);
  const [loading, setLoading] = useState(Boolean(businessId) && !cachedLists);
  const [error, setError] = useState(null);

  const setRuleStatus = useCallback((ruleId, update) => {
    setRuleStatuses((current) => ({
      ...(current ?? {}),
      [ruleId]: typeof update === 'function' ? update(current?.[ruleId] ?? {}) : update,
    }));
    // The saved copy goes stale, so the next visit re-reads the rules instead of showing the old switch.
    if (businessId) staleCache(rulesKey(businessId));
  }, [businessId]);

  const refetchRules = useCallback(async () => {
    if (!businessId) return;
    const byId = await loadShared(rulesKey(businessId), () => loadRules(businessId));
    setRuleStatuses(byId);
  }, [businessId]);

  const refetchLists = useCallback(async () => {
    if (!businessId) return;
    const rows = await loadShared(listsKey(businessId), () => fetchLists(businessId));
    setLists(rows);
  }, [businessId]);

  useEffect(() => {
    if (!businessId) {
      return;
    }
    const fresh = (entry) => entry && Date.now() - entry.at < FRESH_MS;
    if (fresh(peekCache(listsKey(businessId))) && fresh(peekCache(rulesKey(businessId)))) return;   // fresh: nothing to fetch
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
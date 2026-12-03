import { useCallback, useEffect, useRef, useState } from 'react';
import { MOCK_LEADS } from '../services/mockLeads';
import leadsService from '../services/leadsService';
import { friendlyError } from '../lib/friendlyError';
import { useReloadOnReconnect } from './useRefreshOnFocus';

const USE_MOCK_DATA = import.meta.env.VITE_USE_MOCK_LEADS === 'true';

function hasLiveLeadData() {
  return leadsService.hasLiveData();
}

// Leads load one page (50) at a time. The database searches, filters, sorts and counts, so a business with 10,000 leads
// costs the same to open as one with 50. Pages are kept here, per business and per search/filter, for as long as the app
// is open: switching away from Leads and back (or to another browser tab and back) shows them at once and does not
// download anything again unless they are old. When the database functions are not installed yet (see
// supabase/migrations/20261128000000_lazy_loading_functions.sql) the older "load everything" path below takes over.
const leadsCache = new Map();       // full-list mode: businessId -> { leads, at }
const pageCache = new Map();        // paged mode: `${businessId}|${queryKey}` -> { leads, total, at }
const metaCache = new Map();        // paged mode: businessId -> { counts, sessionCounts, adOptions, at }
const STALE_MS = 5 * 60_000;        // an older list is shown immediately and refreshed quietly behind it
const LIVE_REFRESH_GAP_MS = 45_000; // realtime changes refresh what is on screen at most this often, not once per message
const MAX_REFRESH_PAGES = 5;        // a quiet refresh re-reads at most this many pages (250 leads)
const EMPTY_QUERY = Object.freeze({});

function currentBusinessId() {
  return typeof window !== 'undefined' ? window.currentBusinessId || localStorage.getItem('business_id') : null;
}

const queryKeyOf = (q) => JSON.stringify([q.view || 'all', q.type || 'all', q.adKey || 'all', q.sessionId || 'all', q.search || '']);
const EMPTY_META = { counts: { total: 0, all: 0, hot: 0, unread: 0, replied: 0, engaged: 0, new: 0, warm: 0, stalled: 0, ghosted: 0, won: 0, business: 0, ad: 0, personal: 0, pending: 0 }, sessionCounts: {}, adOptions: [] };

// `query` is what the person picked on the screen: { view, type, adKey, sessionId, search }.
export function useLeads(query = EMPTY_QUERY) {
  const businessKey = currentBusinessId();
  const queryKey = queryKeyOf(query);
  const queryRef = useRef(query);

  const [mode, setMode] = useState(() => (USE_MOCK_DATA || leadsService.isPagingAvailable() === false ? 'full' : 'paged'));
  const paged = mode === 'paged';
  const [cachedAtMount] = useState(() => leadsCache.get(businessKey) || null);
  const [leads, setLeads] = useState(() => {
    if (leadsService.isPagingAvailable() === false) return cachedAtMount?.leads ?? [];
    return pageCache.get(`${businessKey}|${queryKey}`)?.leads ?? [];
  });
  const [total, setTotal] = useState(() => pageCache.get(`${businessKey}|${queryKey}`)?.total ?? 0);
  const [meta, setMeta] = useState(() => metaCache.get(businessKey) || EMPTY_META);
  const [loading, setLoading] = useState(() => (leadsService.isPagingAvailable() === false ? !cachedAtMount : !pageCache.has(`${businessKey}|${queryKey}`)));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [opened, setOpened] = useState({});                // leads opened from outside the loaded page (links, approvals)
  const [detailLoadingId, setDetailLoadingId] = useState(null);
  const lastFetchAt = useRef(0);
  const dirtyRef = useRef(false);
  const seqRef = useRef(0);
  const leadsRef = useRef(leads);
  const totalRef = useRef(total);
  const detailRequests = useRef(new Map());
  // The latest values for callbacks that run later (timers, realtime events, scroll).
  useEffect(() => {
    queryRef.current = query;
    leadsRef.current = leads;
    totalRef.current = total;
  });

  // ── Full-list mode (database functions not installed): everything is loaded once and filtered in the browser ──
  // silent: keep showing the current list while it refreshes (no spinner, no empty flash on failure).
  const fetchLeads = useCallback(async ({ silent = false } = {}) => {
    lastFetchAt.current = Date.now();
    dirtyRef.current = false;
    if (!silent) setLoading(true);
    setError(null);
    try {
      if (USE_MOCK_DATA) {
        console.warn('[useLeads] Mock leads enabled by VITE_USE_MOCK_LEADS.');
        setLeads(MOCK_LEADS);
        return;
      }

      const businessId = leadsService.getBusinessId();
      if (!hasLiveLeadData()) {
        console.error('[useLeads] Live leads unavailable: configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');
        setError('Live leads are not configured.');
        setLeads([]);
        return;
      }
      if (!businessId) {
        console.error('[useLeads] Live leads skipped: the signed-in user has no business_id.');
        setError('No business selected yet.');
        setLeads([]);
        return;
      }

      const data = await leadsService.fetchLiveLeads(businessId);

      if (!data) {
        console.error('[useLeads] Live lead query returned no data.');
        setError('Could not load your leads right now. Please try again in a few minutes. If it keeps happening, contact support.');
        if (!silent) setLeads([]);
        return;
      }

      if (data.length === 0) console.warn('[useLeads] No live leads found for the configured business.');
      leadsCache.set(businessId, { leads: data, at: Date.now() });
      setLeads(data);
    } catch (err) {
      console.error('[useLeads] fetch failed:', err);
      if (!silent) setLeads([]);
      setError(friendlyError(err, 'Could not load leads.'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  // ── Paged mode ───────────────────────────────────────────────────────────────────────────────────────────────
  // The numbers for the chips, ad picker and number tabs. Independent of the search/filter, so they are only asked for
  // when the screen opens, after a live change, or after an edit that moves a lead between groups.
  const loadMeta = useCallback(async () => {
    const businessId = leadsService.getBusinessId();
    if (!businessId) return;
    const result = await leadsService.fetchLeadCounts(businessId);
    if (!result) return;
    const next = { ...result, at: Date.now() };
    metaCache.set(businessId, next);
    setMeta(next);
  }, []);

  // Re-reads what is on screen (the loaded pages, up to MAX_REFRESH_PAGES) in place. Used by live changes, Refresh,
  // coming back after an outage, and after edits that change which group a lead belongs to.
  const reloadPages = useCallback(async ({ silent = true, withMeta = true } = {}) => {
    const businessId = leadsService.getBusinessId();
    if (!businessId || !hasLiveLeadData()) return;
    const q = queryRef.current;
    const seq = ++seqRef.current;
    lastFetchAt.current = Date.now();
    dirtyRef.current = false;
    if (!silent) setLoading(true);
    setError(null);
    try {
      const wanted = Math.min(Math.max(leadsRef.current.length, leadsService.LEAD_PAGE_SIZE), leadsService.LEAD_PAGE_SIZE * MAX_REFRESH_PAGES);
      const rows = [];
      let totalRows = 0;
      for (let offset = 0; offset < wanted; offset += leadsService.LEAD_PAGE_SIZE) {
        const page = await leadsService.fetchLeadPage(businessId, q, { offset });
        if (!page) { setMode('full'); fetchLeads({ silent }); return; }
        totalRows = page.total;
        rows.push(...page.leads);
        if (rows.length >= page.total) break;
      }
      if (seq !== seqRef.current) return;                   // the person changed the search meanwhile
      pageCache.set(`${businessId}|${queryKeyOf(q)}`, { leads: rows, total: totalRows, at: Date.now() });
      setLeads(rows);
      setTotal(totalRows);
      if (withMeta) loadMeta().catch(() => {});
    } catch (err) {
      console.error('[useLeads] refresh failed:', err);
      if (!silent) { setLeads([]); setError(friendlyError(err, 'Could not load leads.')); }
    } finally {
      if (!silent && seq === seqRef.current) setLoading(false);
    }
  }, [fetchLeads, loadMeta]);

  // The search/filter changed (or the screen opened): show the saved pages for it at once, and only ask the database
  // when there is nothing saved or what is saved is old.
  useEffect(() => {
    if (!paged) return undefined;
    const businessId = leadsService.getBusinessId();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!businessId || !hasLiveLeadData()) { fetchLeads(); return undefined; }
    const cached = pageCache.get(`${businessId}|${queryKey}`);
    const metaCached = metaCache.get(businessId);
    if (cached) {
      leadsRef.current = cached.leads;
      setLeads(cached.leads); setTotal(cached.total); setLoading(false); setError(null);
      if (Date.now() - cached.at > STALE_MS) reloadPages({ silent: true, withMeta: false });
    } else {
      leadsRef.current = [];   // the next load starts from the first page, not from the size of the previous filter's list
      setLeads([]); setTotal(0);
      reloadPages({ silent: false, withMeta: false });
    }
    if (!metaCached || Date.now() - metaCached.at > STALE_MS) loadMeta().catch(() => {});
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paged, queryKey]);

  // Scrolled to the end of what is loaded: fetch the next page.
  const loadMore = useCallback(async () => {
    if (!paged || loadingMore) return;
    const businessId = leadsService.getBusinessId();
    const have = leadsRef.current.length;
    if (!businessId || have >= totalRef.current) return;
    const q = queryRef.current;
    const seq = seqRef.current;
    setLoadingMore(true);
    try {
      const page = await leadsService.fetchLeadPage(businessId, q, { offset: have });
      if (!page || seq !== seqRef.current) return;
      const seen = new Set(leadsRef.current.map((lead) => lead.id));
      const merged = [...leadsRef.current, ...page.leads.filter((lead) => !seen.has(lead.id))];
      pageCache.set(`${businessId}|${queryKeyOf(q)}`, { leads: merged, total: page.total, at: Date.now() });
      setLeads(merged);
      setTotal(page.total);
    } catch (err) {
      console.error('[useLeads] could not load more:', err);
      setError(friendlyError(err, 'Could not load more leads.'));
    } finally {
      setLoadingMore(false);
    }
  }, [paged, loadingMore]);

  // Full-list mode only: nothing cached -> load; cached and fresh -> do nothing; cached but old -> refresh quietly.
  useEffect(() => {
    if (paged) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!cachedAtMount) fetchLeads();
    else if (Date.now() - cachedAtMount.at > STALE_MS) fetchLeads({ silent: true });
  }, [paged, fetchLeads, cachedAtMount]);

  // Local edits (patchLead, add, delete) are written back so the cache never shows an older version than the screen.
  useEffect(() => {
    const businessId = currentBusinessId();
    if (!businessId) return;
    if (!paged) {
      const cached = leadsCache.get(businessId);
      if (cached && cached.leads !== leads) leadsCache.set(businessId, { ...cached, leads });
      return;
    }
    const key = `${businessId}|${queryKey}`;
    const cached = pageCache.get(key);
    if (cached && cached.leads !== leads) pageCache.set(key, { ...cached, leads, total });
  }, [leads, total, paged, queryKey]);

  // Realtime changes: refresh quietly, at most once per LIVE_REFRESH_GAP_MS, and only while the tab is visible
  // (a hidden tab just remembers that it is out of date and refreshes when it comes back). In paged mode a refresh is
  // the pages already on screen plus one small counts request, never the whole list.
  useEffect(() => {
    if (USE_MOCK_DATA) return undefined;

    const businessId = currentBusinessId();
    if (!businessId) return undefined;

    let timer = null;
    const refresh = () => (paged ? reloadPages({ silent: true }) : fetchLeads({ silent: true }));
    const refreshIfDue = () => {
      if (document.visibilityState === 'hidden') { dirtyRef.current = true; return; }
      const wait = LIVE_REFRESH_GAP_MS - (Date.now() - lastFetchAt.current);
      if (wait <= 0) { refresh(); return; }
      if (!timer) timer = setTimeout(() => { timer = null; refreshIfDue(); }, wait);
    };
    const onVisible = () => { if (document.visibilityState === 'visible' && dirtyRef.current) refreshIfDue(); };
    document.addEventListener('visibilitychange', onVisible);
    const unsubscribe = leadsService.subscribeToLeadData(businessId, refreshIfDue);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      clearTimeout(timer);
      unsubscribe();
    };
  }, [paged, fetchLeads, reloadPages]);

  // An edit that can move a lead to another group (type, state, deleted): re-read the screen shortly after, once.
  const regroupTimer = useRef(null);
  const scheduleRegroup = useCallback(() => {
    if (!paged) return;
    clearTimeout(regroupTimer.current);
    regroupTimer.current = setTimeout(() => reloadPages({ silent: true }), 600);
  }, [paged, reloadPages]);
  useEffect(() => () => clearTimeout(regroupTimer.current), []);

  // Patches one lead in local state without a full refetch — used for
  // optimistic updates after an action succeeds.
  const patchLead = useCallback((leadId, patch) => {
    setLeads((prev) => prev.map((l) => (l.id === leadId ? { ...l, ...patch } : l)));
    setOpened((prev) => (prev[leadId] ? { ...prev, [leadId]: { ...prev[leadId], ...patch } } : prev));
  }, []);

  // A lead by id: from the loaded page, or from the ones opened from outside it (a link, the approvals drawer).
  const findLead = useCallback((leadId) => {
    if (leadId == null) return null;
    return leads.find((lead) => lead.id === leadId) || opened[leadId] || null;
  }, [leads, opened]);

  // Opening a lead: fetch it first if it is not on the loaded page, then its long AI notes (what they want, why they
  // score what they do, the next step). Nothing here runs for the rows you merely scroll past.
  const openLead = useCallback(async (leadId) => {
    if (leadId == null) return null;
    let lead = leadsRef.current.find((item) => item.id === leadId) || null;
    if (!paged) return lead;
    try {
      if (!lead) {
        lead = await leadsService.fetchLeadById(leadId);
        if (!lead) return null;
        setOpened((prev) => ({ ...prev, [leadId]: lead }));
      }
      if (lead.detailsLoaded) return lead;
      if (!detailRequests.current.has(leadId)) {
        setDetailLoadingId(leadId);
        detailRequests.current.set(leadId, leadsService.fetchLeadDetails(leadId).finally(() => {
          detailRequests.current.delete(leadId);
          setDetailLoadingId((current) => (current === leadId ? null : current));
        }));
      }
      const details = await detailRequests.current.get(leadId);
      if (details) patchLead(leadId, details);
      return { ...lead, ...(details || {}) };
    } catch (err) {
      console.error('[useLeads] could not load lead details:', err);
      return lead;
    }
  }, [paged, patchLead]);

  // Leads with a follow-up waiting for approval, for the "to approve" drawer.
  const loadApprovals = useCallback(async () => {
    if (!paged) return;
    const rows = await leadsService.fetchLeadsAwaitingApproval(leadsService.getBusinessId());
    setOpened((prev) => ({ ...prev, ...Object.fromEntries(rows.map((row) => [row.id, { ...(prev[row.id] || {}), ...row }])) }));
    return rows;
  }, [paged]);

  // "Select all" over everything the current search/filter matches, not just the pages loaded so far.
  const matchingIds = useCallback(async (override = null) => {
    if (!paged) return null;
    return leadsService.fetchLeadIds(leadsService.getBusinessId(), { ...queryRef.current, ...(override || {}) });
  }, [paged]);

  const addLead = useCallback(async (lead) => {
    const created = await leadsService.createLead(lead);

    if (created?.ok && created.lead) {
      setLeads((prev) => [created.lead, ...prev.filter((item) => item.id !== created.lead.id)]);
      if (paged) { setTotal((t) => t + 1); scheduleRegroup(); }
      return created.lead;
    }

    if (hasLiveLeadData() && !USE_MOCK_DATA) throw new Error(created?.error || 'Could not save lead to Supabase.');

    const fallbackLead = {
      ...lead,
      id: lead.id || `lead-${Date.now()}`,
      name: (lead.name || '').trim() || 'New Lead',
      phone: (lead.phone || '').trim() || '+254',
      lead_state: lead.lead_state || 'new',
      lead_type: lead.lead_type || 'business',
      lead_quality: lead.lead_quality || 'warm',
      is_ad_lead: false,
      unread_count: 0,
      last_seen: new Date().toISOString(),
      followup: {
        status: 'not_enrolled',
        current_step: 0,
        sent_steps: [],
        pending_approval: false,
        draft: null,
        next_due: null,
      },
    };

    setLeads((prev) => [fallbackLead, ...prev]);
    return fallbackLead;
  }, [paged, scheduleRegroup]);

  const addBulkLeads = useCallback(async (bulkLeads) => {
    const created = await leadsService.createBulkLeads(bulkLeads);

    if (created?.ok && Array.isArray(created.leads)) {
      const deduped = created.leads.filter((lead) => lead?.id);
      setLeads((prev) => [...deduped, ...prev.filter((item) => !deduped.some((lead) => lead.id === item.id))]);
      if (paged) { setTotal((t) => t + deduped.length); scheduleRegroup(); }
      return deduped;
    }

    if (hasLiveLeadData() && !USE_MOCK_DATA) throw new Error(created?.error || 'Could not import leads to Supabase.');

    const fallbackLeads = (bulkLeads || []).map((lead, index) => ({
      ...lead,
      id: lead.id || `lead-${Date.now()}-${index}`,
      name: (lead.name || '').trim() || 'New Lead',
      phone: (lead.phone || '').trim() || '+254',
      lead_state: lead.lead_state || 'new',
      lead_type: lead.lead_type || 'business',
      lead_quality: lead.lead_quality || 'warm',
      is_ad_lead: false,
      unread_count: 0,
      last_seen: new Date().toISOString(),
      followup: {
        status: 'not_enrolled',
        current_step: 0,
        sent_steps: [],
        pending_approval: false,
        draft: null,
        next_due: null,
      },
    }));

    setLeads((prev) => [...fallbackLeads, ...prev]);
    return fallbackLeads;
  }, [paged, scheduleRegroup]);

  const getChats = useCallback(async () => {
    // Sync skips numbers the business already has. With pages that is not just what is loaded, so ask for every phone number.
    const known = paged ? await leadsService.fetchLeadPhones(leadsService.getBusinessId()) : leads;
    const { leads: importedLeads, newConversations } = await leadsService.syncAllEvolutionChats(known);
    if (importedLeads.length) {
      setLeads((prev) => [...importedLeads, ...prev.filter((item) => !importedLeads.some((lead) => lead.phone === item.phone))]);
      if (paged) { setTotal((t) => t + importedLeads.length); scheduleRegroup(); }
    }
    return { leads: importedLeads, newConversations };
  }, [leads, paged, scheduleRegroup]);

  const approveDraft = useCallback(
    async (leadId) => {
      const lead = findLead(leadId);
      if (!lead?.followup?.draft) return;
      if (leadsService.approveFollowUpDraft) {
        // Only show the draft as approved when it really was. Before, a failed approval still looked approved.
        const result = await leadsService.approveFollowUpDraft(leadId, lead.followup.draft);
        if (result && result.ok === false) return;
      }
      patchLead(leadId, {
        followup: {
          ...lead.followup,
          pending_approval: false,
          sent_steps: [...lead.followup.sent_steps, lead.followup.current_step],
        },
      });
      if (paged) loadMeta().catch(() => {});
    },
    [findLead, patchLead, paged, loadMeta]
  );

  // NOTE: leadsService.js doesn't expose a skip/decline endpoint yet —
  // this only updates local state. Wire it to a real Supabase call
  // (e.g. follow_up_queue status: 'skipped') once one exists.
  const skipDraft = useCallback(
    (leadId) => {
      const lead = findLead(leadId);
      if (!lead?.followup) return;
      patchLead(leadId, { followup: { ...lead.followup, pending_approval: false, draft: null } });
      if (paged) loadMeta().catch(() => {});
    },
    [findLead, patchLead, paged, loadMeta]
  );

  const sendConsentMessage = useCallback(
    async (leadId, message) => {
      const result = await leadsService.sendConsentMessage(leadId, message);
      if (result?.ok === false) throw new Error(result.error || 'Could not send consent message.');

      const lead = findLead(leadId);
      if (!lead?.followup) return;

      patchLead(leadId, {
        consent_message_sent_at: new Date().toISOString(),
        followup: {
          ...lead.followup,
          status: 'consent_sent',
          current_step: 0,
          pending_approval: false,
          draft: null,
          next_due: null,
        },
      });
    },
    [findLead, patchLead]
  );

  const updateLeadState = useCallback(
    async (leadId, newState) => {
      if (leadsService.updateLeadState) {
        await leadsService.updateLeadState(leadId, newState);
      }
      patchLead(leadId, { lead_state: newState });
      scheduleRegroup();
    },
    [patchLead, scheduleRegroup]
  );

  const updateLead = useCallback(async (leadId, changes) => {
    const result = await leadsService.updateLead(leadId, changes);
    if (result?.ok === false) throw new Error(result.error || 'Could not update lead.');
    patchLead(leadId, changes);
    // A change of type, state or consent can move the lead to another group: re-read the screen once, shortly after.
    if (['lead_type', 'lead_state', 'do_not_contact', 'is_business_chat'].some((key) => key in (changes || {}))) scheduleRegroup();
  }, [patchLead, scheduleRegroup]);

  const deleteLead = useCallback(async (leadId) => {
    const result = await leadsService.deleteLead(leadId);
    if (result?.ok === false) throw new Error(result.error || 'Could not delete lead.');
    setLeads((prev) => prev.filter((lead) => lead.id !== leadId));
    setOpened((prev) => { if (!prev[leadId]) return prev; const rest = { ...prev }; delete rest[leadId]; return rest; });
    if (paged) { setTotal((t) => Math.max(0, t - 1)); scheduleRegroup(); }
  }, [paged, scheduleRegroup]);

  const analyzeLead = useCallback(async (leadId) => {
    const result = await leadsService.analyzeLead(leadId);
    if (result?.ok === false) throw new Error(result.error || 'Could not analyse lead.');
    return result;
  }, []);

  const markAsBought = useCallback(
    async (leadId, boughtData) => {
      if (leadsService.markAsBought) {
        await leadsService.markAsBought(leadId, boughtData);
      }

      const productTitle = (boughtData.products || [])
        .map((p) => p.title)
        .join(', ') || 'Products';

      patchLead(leadId, {
        lead_state: 'won',
        product_sold: productTitle,
        deal_value: boughtData.dealValue || 0,
        purchase_date: new Date().toISOString(),
      });
      scheduleRegroup();
    },
    [patchLead, scheduleRegroup]
  );

  // "Refresh", the Try again buttons, and coming back after an outage.
  const refetch = useCallback(async (options = {}) => {
    if (paged) return reloadPages({ silent: Boolean(options?.silent) });
    return fetchLeads(options);
  }, [paged, reloadPages, fetchLeads]);

  useReloadOnReconnect(refetch);

  const hasMore = paged && leads.length < total;

  return {
    // paged-mode extras: `total` matches the current search/filter, `counts` etc. cover the whole business
    paged, total: paged ? total : leads.length, hasMore, loadMore, loadingMore,
    counts: meta.counts, sessionCounts: meta.sessionCounts, adOptions: meta.adOptions,
    findLead, openLead, detailLoadingId, loadApprovals, matchingIds,
    leads, loading, error, refetch, patchLead, addLead, addBulkLeads, getChats, approveDraft, skipDraft, sendConsentMessage, updateLeadState, updateLead, deleteLead, analyzeLead, markAsBought,
  };
}
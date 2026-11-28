import { useEffect, useMemo, useState } from 'react';
import {
  getLeadDisplayName,
  getTemperature,
  hasUnrepliedCustomerMessage,
  isNonCustomer,
  isReallyHot,
  STATE_PRIORITY,
  unansweredCount,
} from '../utils/leadHelpers';

export function isPersonalChat(lead) {
  return isNonCustomer(lead);
}

// The key that groups leads by the ad they came from. Falls back through the ids the app has stored.
export function getAdKey(lead) {
  return lead.ad_id || lead.original_ad_id || lead.ad_headline || null;
}

// Every "view" a user can pick, with what it means for the business in one plain sentence.
// `campaign` (when set) is the follow-up campaign that works this group of leads: the card above the list
// offers a button that opens it straight in Lists & Campaigns.
export const VIEW_RULES = {
  all: { label: 'All', rule: null },
  hot: { label: 'Hot', rule: 'Leads most likely to buy if you follow up.', campaign: { ruleId: 'hot_inquiries', label: 'Hot' } },
  unread: { label: 'Unreplied', rule: 'Customers waiting on your reply. The longer they wait, the less likely they buy.', campaign: { ruleId: 'unanswered', label: 'Unreplied' } },
  replied: { label: 'Campaign replies', rule: 'Leads who replied to or reacted to one of your campaign messages in the last 7 days. They are warm right now, so answer them first.' },
  engaged: { label: 'Engaged', rule: 'Customers you are talking to right now.' },
  new: { label: 'New', rule: 'Saved contacts who have not messaged you yet.' },
  warm: { label: 'Warm', rule: 'Interested but not ready to buy. Keep the conversation going.' },
  stalled: { label: 'Going cold', rule: 'Interest is fading. A nudge now can win them back.', campaign: { ruleId: 'cold_dormant', label: 'Going Cold' } },
  ghosted: { label: 'Ghosted', rule: 'Stopped replying after you wrote. Worth one last try.', campaign: { ruleId: 'cold_dormant', label: 'Going Cold' } },
  won: { label: 'Won', rule: 'Already bought. Bring them back for more.', campaign: { ruleId: 'post_purchase', label: 'Post-Purchase' } },
};

export const TYPE_RULES = {
  all: null,
  business: { label: 'Business', rule: 'Real customer and prospect chats.' },
  ad: { label: 'Ads', rule: 'People who messaged you after seeing one of your ads.' },
  personal: { label: 'Not customers', rule: 'Personal chats, suppliers, staff and spam. Kept out of follow-ups.' },
};

function matchesView(lead, view) {
  switch (view) {
    case 'all': return true;
    case 'unread': return hasUnrepliedCustomerMessage(lead);
    case 'replied': return Boolean(lead.campaign_response);
    case 'hot': return isReallyHot(lead);
    case 'warm': return getTemperature(lead).key === 'warm';
    default: return lead.lead_state === view;
  }
}

// The five things a person can pick on the Leads screen. Kept apart from the list so the screen can turn them into
// a request to the database (one page of matching leads) before it has any leads in hand.
export function useLeadFilterState() {
  const [searchQuery, setSearchQuery] = useState('');
  const [stateFilter, setStateFilter] = useState('all');
  const [typeFilter, setTypeFilter] = useState('all');
  const [instanceFilter, setInstanceFilter] = useState('all');
  const [adFilter, setAdFilter] = useState('all');

  // Typing searches the database, so wait for a pause in typing instead of asking on every key.
  const [debouncedSearch, setDebouncedSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), searchQuery ? 300 : 0);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const serverQuery = useMemo(() => ({
    view: stateFilter, type: typeFilter, adKey: adFilter, sessionId: instanceFilter, search: debouncedSearch.trim(),
  }), [stateFilter, typeFilter, adFilter, instanceFilter, debouncedSearch]);

  const resetAll = () => {
    setSearchQuery('');
    setStateFilter('all');
    setTypeFilter('all');
    setInstanceFilter('all');
    setAdFilter('all');
  };

  return {
    searchQuery, setSearchQuery, stateFilter, setStateFilter, typeFilter, setTypeFilter,
    instanceFilter, setInstanceFilter, adFilter, setAdFilter, serverQuery, resetAll,
  };
}

// The in-browser search / filter / sort, for when the whole list is loaded (before the database functions are installed).
// Also the reference the database version is checked against.
export function filterAndSortLeads(leads, { searchQuery = '', stateFilter = 'all', typeFilter = 'all', instanceFilter = 'all', adFilter = 'all' } = {}) {
  const q = searchQuery.trim().toLowerCase();
  return leads
    .filter((lead) => {
      const matchesSearch = !q
        || getLeadDisplayName(lead.name, lead.phone, lead).toLowerCase().includes(q)
        || String(lead.phone || '').includes(q)
        || String(lead.customer_intent || '').toLowerCase().includes(q)
        || String(lead.ad_headline || '').toLowerCase().includes(q)
        || (lead.product_interests || []).some((product) => String(product || '').toLowerCase().includes(q));

      const nonCustomer = isNonCustomer(lead);
      let matchesType;
      if (typeFilter === 'personal') matchesType = nonCustomer;
      else if (typeFilter === 'all') matchesType = !nonCustomer;
      else if (typeFilter === 'ad') matchesType = !nonCustomer && lead.is_ad_lead && (adFilter === 'all' || getAdKey(lead) === adFilter);
      else matchesType = lead.lead_type === typeFilter;

      const matchesInstance = instanceFilter === 'all' || (lead.whatsappSessionIds || []).includes(instanceFilter);
      return matchesSearch && matchesView(lead, stateFilter) && matchesType && matchesInstance;
    })
    .sort((a, b) => {
      // People who just answered a campaign come first (newest answer on top): re-engaging them is the point of
      // a campaign, and they are only warm for a few days.
      const aReplied = a.campaign_response ? 1 : 0;
      const bReplied = b.campaign_response ? 1 : 0;
      if (aReplied !== bReplied) return bReplied - aReplied;
      if (aReplied && bReplied) {
        const byRecency = new Date(b.campaign_response.at) - new Date(a.campaign_response.at);
        if (byRecency !== 0) return byRecency;
      }
      // Hot first, then the people waiting on you, then by how likely they are to buy, then most recent talk.
      const aHot = isReallyHot(a) ? 1 : 0;
      const bHot = isReallyHot(b) ? 1 : 0;
      if (aHot !== bHot) return bHot - aHot;
      const aWaiting = hasUnrepliedCustomerMessage(a) ? 1 : 0;
      const bWaiting = hasUnrepliedCustomerMessage(b) ? 1 : 0;
      if (aWaiting !== bWaiting) return bWaiting - aWaiting;
      const aScore = a.nlp_enriched_at ? (a.intent_score ?? -1) : -1;
      const bScore = b.nlp_enriched_at ? (b.intent_score ?? -1) : -1;
      if (bScore !== aScore) return bScore - aScore;
      if (unansweredCount(b) !== unansweredCount(a)) return unansweredCount(b) - unansweredCount(a);
      const ap = STATE_PRIORITY[a.lead_state] ?? 9;
      const bp = STATE_PRIORITY[b.lead_state] ?? 9;
      if (ap !== bp) return ap - bp;
      return new Date(b.last_inbound_at || b.last_seen || 0) - new Date(a.last_inbound_at || a.last_seen || 0);
    });
}

// Counts for every chip, always computed over customer chats so a chip never says 12 and shows 0.
export function computeLeadCounts(leads) {
  const customers = leads.filter((lead) => !isNonCustomer(lead));
  const count = (view) => customers.filter((lead) => matchesView(lead, view)).length;
  return {
    total: leads.length,
    all: customers.length,
    hot: count('hot'),
    unread: count('unread'),
    replied: count('replied'),
    engaged: count('engaged'),
    new: count('new'),
    warm: count('warm'),
    stalled: count('stalled'),
    ghosted: count('ghosted'),
    won: count('won'),
    business: customers.filter((lead) => lead.lead_type === 'business').length,
    ad: customers.filter((lead) => lead.is_ad_lead).length,
    personal: leads.filter(isNonCustomer).length,
    pending: leads.filter((lead) => lead.followup?.pending_approval).length,
  };
}

// Every ad that has brought in leads, with how many.
export function computeAdOptions(leads) {
  const byKey = new Map();
  leads.filter((lead) => lead.is_ad_lead && !isNonCustomer(lead)).forEach((lead) => {
    const key = getAdKey(lead);
    if (!key) return;
    const existing = byKey.get(key) || { key, label: lead.ad_headline || `Ad ${String(key).slice(-6)}`, platform: lead.ad_platform || '', thumbnail: lead.ad_thumbnail_url || '', count: 0 };
    existing.count += 1;
    if (!existing.platform && lead.ad_platform) existing.platform = lead.ad_platform;
    if (!existing.thumbnail && lead.ad_thumbnail_url) existing.thumbnail = lead.ad_thumbnail_url;
    byKey.set(key, existing);
  });
  return [...byKey.values()].sort((a, b) => b.count - a.count);
}

// `options.state`  the filter state from useLeadFilterState (created here when the caller has none)
// `options.server` { counts, adOptions } when the database already searched, filtered and sorted the leads: then
//                  `leads` is the matching page as it came, and the numbers come from the database, not from the page.
export function useLeadFilters(leads, options = {}) {
  const ownState = useLeadFilterState();
  const filterState = options.state || ownState;
  const { searchQuery, setSearchQuery, stateFilter, setStateFilter, typeFilter, setTypeFilter,
    instanceFilter, setInstanceFilter, adFilter, setAdFilter, resetAll } = filterState;
  const server = options.server || null;

  const filteredLeads = useMemo(
    () => (server ? leads : filterAndSortLeads(leads, { searchQuery, stateFilter, typeFilter, instanceFilter, adFilter })),
    [server, leads, searchQuery, stateFilter, typeFilter, instanceFilter, adFilter],
  );
  const counts = useMemo(() => (server ? server.counts : computeLeadCounts(leads)), [server, leads]);
  const adOptions = useMemo(() => (server ? server.adOptions : computeAdOptions(leads)), [server, leads]);

  const stats = useMemo(() => ({
    total: counts.total ?? leads.length,
    business: counts.business,
    adLeads: counts.ad,
    unread: counts.unread,
    urgent: counts.stalled,
    ready: counts.hot,
    hot: counts.hot,
    pending: counts.pending ?? 0,
  }), [leads, counts]);

  const activeRule = useMemo(() => {
    if (typeFilter === 'ad') {
      const selected = adOptions.find((option) => option.key === adFilter);
      return {
        label: selected ? selected.label : 'Ads',
        rule: selected ? 'Everyone who messaged you from this ad.' : TYPE_RULES.ad.rule,
        campaign: selected ? { adKey: selected.key, label: 'this ad' } : null,
      };
    }
    if (typeFilter !== 'all' && TYPE_RULES[typeFilter]) return TYPE_RULES[typeFilter];
    return VIEW_RULES[stateFilter] || VIEW_RULES.all;
  }, [stateFilter, typeFilter, adFilter, adOptions]);

  return {
    searchQuery,
    setSearchQuery,
    stateFilter,
    setStateFilter,
    typeFilter,
    setTypeFilter,
    instanceFilter,
    setInstanceFilter,
    adFilter,
    setAdFilter,
    adOptions,
    counts,
    activeRule,
    resetAll,
    filteredLeads,
    stats,
  };
}

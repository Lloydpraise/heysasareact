// listsCampaigns/listsCampaignsService.js
import { supabase } from '../lib/supabase';
import { accountUpsert, currentAccountId, withAccountArg } from '../lib/accountScope';
import { parseDateTimeLocalInTimeZone } from '../utils/businessTime';
import { fetchWhatsAppSessions } from './businessService';
import { findOrCreateContacts } from './contactImport';
import { loadShared, peekCache } from '../lib/resourceCache';

// ── Big lists ────────────────────────────────────────────────────────────────
// Supabase returns at most 1,000 rows per request (silently), and an .in('id', [...]) filter with more than a few
// hundred ids makes the request URL too long for the API gateway. Both broke campaigns at about 1,000 people
// (heysasa-backend/loadtest/dashboard-load.js): a 1,500-person list showed and enrolled 1,000, and from ~900 people the
// launch failed outright with "Request-URI Too Large". Reads are paged, id filters and writes are chunked.
const PAGE_ROWS = 1000;
const IN_CHUNK = 200;
const WRITE_CHUNK = 500;

const chunk = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

// makeQuery() must return a fresh, ordered query on every call.
async function fetchAllRows(makeQuery) {
  const rows = [];
  for (let from = 0; ; from += PAGE_ROWS) {
    const { data, error } = await makeQuery().range(from, from + PAGE_ROWS - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_ROWS) return rows;
  }
}

// Runs makeQuery(idsChunk) for each chunk of ids and returns all rows.
async function fetchByIds(ids, makeQuery) {
  const rows = [];
  for (const part of chunk(ids, IN_CHUNK)) {
    const { data, error } = await makeQuery(part);
    if (error) throw error;
    rows.push(...(data || []));
  }
  return rows;
}

async function insertInChunks(table, rows) {
  for (const part of chunk(rows, WRITE_CHUNK)) {
    const { error } = await supabase.from(table).insert(part);
    if (error) throw error;
  }
}

const listMemberLeadIds = async (listIds) => [...new Set((await fetchAllRows(() => supabase
  .from('list_members')
  .select('lead_id')
  .in('list_id', listIds)
  .order('lead_id', { ascending: true }))).map((member) => member.lead_id).filter(Boolean))];

// ============================================================
// Module A — Automation Rules
// ============================================================
export async function fetchAutomationRules(businessId) {
  const { data, error } = await supabase
    .from('segmentation_rules')
    .select('rule_id, enabled, disabled_at, factors')
    .eq('business_id', businessId);
  if (error) throw error;
  return data; // [{ rule_id, enabled, disabled_at, factors }]
}

export async function toggleAutomationRule(businessId, ruleId, enabled) {
  if (!supabase || !businessId) return;
  const rule = accountUpsert({
    business_id: businessId,
    rule_id: ruleId,
    enabled,
    disabled_at: enabled ? null : new Date().toISOString(),
  }, 'account_id,rule_id', 'business_id,rule_id');
  const { error } = await supabase.from('segmentation_rules').upsert(rule.row, { onConflict: rule.onConflict });
  if (error) throw error;

  // Auto-lists mirror rule state: create/restore the list row on ON, archive it on OFF.
  const list = accountUpsert({
    business_id: businessId,
    rule_id: ruleId,
    type: 'auto',
    archived: !enabled,
    disabled_at: enabled ? null : new Date().toISOString(),
  }, 'account_id,rule_id', 'business_id,rule_id');
  const { error: listError } = await supabase.from('lists').upsert(list.row, { onConflict: list.onConflict });
  if (listError) throw listError;
}

export async function updateRuleFactors(businessId, ruleId, factors) {
  if (!supabase || !businessId) return;
  const { error } = await supabase
    .from('segmentation_rules')
    .update({ factors })
    .eq('business_id', businessId)
    .eq('rule_id', ruleId);
  if (error) throw error;
}

export function daysUntilDeletion(disabledAt) {
  if (!disabledAt) return null;
  const elapsed = (Date.now() - new Date(disabledAt).getTime()) / 86400000;
  return Math.max(0, Math.ceil(30 - elapsed));
}

// ============================================================
// Module B — List Manager
// ============================================================
export async function fetchLists(businessId) {
  const { data, error } = await supabase
    .from('v_list_summary')
    .select('*')
    .eq('business_id', businessId);
  if (error) throw error;

  return data.map((row) => {
    const memberCount = row.total_contacts ?? 0;
    const sendableCount = row.ready_count ?? memberCount;

    return {
      id: row.list_id,
      name: row.name,
      type: row.type,
      ruleId: row.rule_id,
      archived: row.archived,
      disabledAt: row.disabled_at,
      adId: row.ad_id ?? null,
      adHeadline: row.ad_headline ?? null,
      adThumbnailUrl: row.ad_thumbnail_url ?? null,
      adPlatform: row.ad_platform ?? null,
      totalContacts: memberCount,
      memberCount,
      sendableCount,
      estPipelineValue: Number(row.est_pipeline_value) || 0,   // null for an empty list used to crash the Lists page
      breakdown: {
        ready: row.ready_count,
        in_campaign: row.in_campaign_count,
        opted_out: row.opted_out_count,
      },
    };
  });
}

// Makes sure every ad that has brought in leads has its own list, and that each list holds the right people.
// Safe to call as often as you like. If the database has not been updated yet it quietly does nothing.
export async function syncAdLists(businessId) {
  if (!supabase || !businessId) return null;
  const { data, error } = await supabase.rpc('sync_ad_lists', { p_business_id: businessId });
  if (error) {
    console.warn('[lists] Could not refresh ad lists:', error.message);
    return null;
  }
  return data;
}

export async function fetchListContacts(businessId, listId) {
  if (!supabase || !businessId || !listId) return [];

  const { data: list, error: listError } = await supabase
    .from('lists')
    .select('id, business_id')
    .eq('id', listId)
    .eq('business_id', businessId)
    .maybeSingle();
  if (listError) throw listError;
  if (!list) return [];

  const contactIds = await listMemberLeadIds([listId]);
  if (!contactIds.length) return [];

  const contacts = await fetchByIds(contactIds, (ids) => supabase
    .from('contacts')
    .select('id, name, phone, follow_up_opted_in, do_not_contact, presence_status')
    .eq('business_id', businessId)
    .in('id', ids));

  const contactById = new Map((contacts || []).map((contact) => [contact.id, contact]));
  return contactIds.map((contactId) => contactById.get(contactId)).filter(Boolean);
}

// The people in a list, one page at a time (with search): a list can hold thousands, and the screen shows 50.
// Returns { contacts, total }. Falls back to loading the list and slicing it when the database function is missing.
export async function fetchListContactsPage(businessId, listId, { search = '', limit = 50, offset = 0 } = {}) {
  if (!supabase || !businessId || !listId) return { contacts: [], total: 0 };
  const { data, error } = await supabase.rpc('list_contacts_page', {
    p_business_id: businessId, p_list_id: String(listId), p_search: search.trim() || null, p_limit: limit, p_offset: offset,
  });
  if (error) {
    if (!/PGRST202|42883|could not find the function/i.test(`${error.code || ''} ${error.message || ''}`)) throw error;
    const all = await fetchListContacts(businessId, listId);
    const q = search.trim().toLowerCase();
    const matching = q ? all.filter((c) => String(c.name || '').toLowerCase().includes(q) || String(c.phone || '').includes(q)) : all;
    return { contacts: matching.slice(offset, offset + limit), total: matching.length };
  }
  return { contacts: data?.rows || [], total: Number(data?.total) || 0 };
}

export async function fetchManualListLeadIds(businessId) {
  const { data: lists, error: listsError } = await supabase
    .from('lists')
    .select('id')
    .eq('business_id', businessId)
    .eq('type', 'manual');
  if (listsError) throw listsError;

  const listIds = (lists || []).map((list) => list.id).filter(Boolean);
  if (!listIds.length) return new Set();

  const memberIds = await listMemberLeadIds(listIds);
  if (!memberIds.length) return new Set();

  const conversations = await fetchByIds(memberIds, (ids) => supabase
    .from('conversations')
    .select('contact_id')
    .eq('business_id', businessId)
    .in('contact_id', ids));

  const chatLeadIds = new Set((conversations || []).map((conversation) => conversation.contact_id).filter(Boolean));
  return new Set(memberIds.filter((leadId) => !chatLeadIds.has(leadId)));
}

export async function addExistingLeadsToManualList(businessId, name, leadIds) {
  const trimmedName = name?.trim();
  const uniqueLeadIds = [...new Set((leadIds || []).filter(Boolean))];
  if (!supabase || !businessId) throw new Error('No business selected.');
  if (!trimmedName) throw new Error('Add a list name.');
  if (!uniqueLeadIds.length) throw new Error('Select at least one lead.');

  const { data: list, error: listError } = await supabase
    .from('lists')
    .insert({ business_id: businessId, name: trimmedName, type: 'manual' })
    .select()
    .single();
  if (listError) throw listError;

  await insertInChunks('list_members', uniqueLeadIds.map((leadId) => ({ list_id: list.id, lead_id: leadId })));

  return list;
}

export async function createManualList(businessId, name) {
  const { data, error } = await supabase
    .from('lists')
    .insert({ business_id: businessId, name, type: 'manual' })
    .select()
    .single();
  if (error) throw error;
  return data;
}

export async function createManualListWithContacts(businessId, name, contacts) {
  if (!supabase || !businessId) throw new Error('No business selected.');
  const { data: list, error: listError } = await supabase
    .from('lists')
    .insert({ business_id: businessId, name, type: 'manual' })
    .select()
    .single();
  if (listError) throw listError;

  const contactPayload = contacts.map((contact) => ({
    business_id: businessId,
    name: contact.name.trim(),
    phone: contact.phone.trim(),
    lead_state: 'new',
    lead_quality: 'warm',
    lead_type: 'business',
    is_ad_lead: false,
  }));
  // People already in HeySasa (from WhatsApp or an earlier list) are reused, so their replies reach this list's campaign.
  const createdContacts = await findOrCreateContacts(businessId, contactPayload, { select: 'id' });

  const memberships = (createdContacts || []).map((contact) => ({
    list_id: list.id,
    lead_id: contact.id,
  }));

  if (memberships.length) await insertInChunks('list_members', memberships);
  return list;
}
// ============================================================
// Module C — Campaign Runner
// ============================================================
export async function fetchListsForCampaignPicker(businessId) {
  const rows = await fetchLists(businessId);
  return rows.map((list) => ({
    ...list,
    isAuto: list.type === 'auto',
    isAd: list.type === 'ad',
    memberCount: list.memberCount ?? list.totalContacts ?? 0,
    sendableCount: list.sendableCount ?? list.memberCount ?? list.totalContacts ?? 0,
  }));
}

export async function fetchCampaignListLocks(businessId, editingCampaignId = null) {
  if (!businessId) return {};

  const { data, error } = await supabase
    .from('v_campaign_summary')
    .select('campaign_id, list_id, name, status')
    .eq('business_id', businessId)
    .eq('status', 'active');
  if (error) throw error;

  return (data || []).reduce((locks, campaign) => {
    if (campaign.campaign_id !== editingCampaignId && campaign.list_id) {
      locks[campaign.list_id] = campaign.name;
    }
    return locks;
  }, {});
}

export async function previewCampaignAudience(businessId, listIds) {
  if (!businessId || !listIds?.length) {
    return { totalMembers: 0, sendableCount: 0, excludedCount: 0 };
  }

  const rows = await fetchListsForCampaignPicker(businessId);
  const selected = rows.filter((list) => listIds.includes(list.id));
  const totalMembers = selected.reduce((sum, list) => sum + (list.memberCount ?? 0), 0);
  const sendableCount = selected.reduce((sum, list) => sum + (list.sendableCount ?? 0), 0);
  const excludedCount = Math.max(0, totalMembers - sendableCount);

  return {
    totalMembers,
    sendableCount,
    excludedCount,
  };
}

function addDelivery(deliveryCounts, campaignId, status, n) {
  if (!deliveryCounts.has(campaignId)) deliveryCounts.set(campaignId, { sent: 0, skipped: 0, failed: 0, queued: 0, cancelled: 0 });
  const counts = deliveryCounts.get(campaignId);
  if (status === 'sent') counts.sent += n;
  else if (status === 'skipped') counts.skipped += n;
  else if (status === 'failed') counts.failed += n;
  else if (status === 'cancelled') counts.cancelled += n;
  else if (['pending', 'ready_to_send', 'awaiting_approval'].includes(status)) counts.queued += n;
}

// Sent / skipped / failed / queued per campaign, counted by the database: a handful of rows however many messages
// were queued. Returns null when the function is not installed yet (supabase/migrations/20261128000000_lazy_loading_functions.sql).
async function fetchDeliveryCountsFromDatabase(businessId) {
  const { data, error } = await supabase.rpc('campaign_delivery_counts', { p_business_id: businessId });
  if (error) {
    if (/PGRST202|42883|could not find the function/i.test(`${error.code || ''} ${error.message || ''}`)) return null;
    throw error;
  }
  const counts = new Map();
  for (const row of data || []) addDelivery(counts, row.campaign_id, row.status, Number(row.n) || 0);
  return counts;
}

// What the campaigns screen has already loaded, kept per business so coming back to it (another tab, another
// screen and back) shows it at once. The screen refreshes it quietly when it is old.
// Also saved in this browser, so the screen opens at once after a reload too.
export const getCachedCampaigns = (businessId) => {
  const hit = businessId ? peekCache(`campaigns:${businessId}`) : null;
  return hit ? { rows: hit.value, at: hit.at } : null;
};

export function fetchCampaigns(businessId) {
  return loadShared(`campaigns:${businessId}`, () => loadCampaigns(businessId));
}

async function loadCampaigns(businessId) {
  // The campaign list and the delivery counts do not depend on each other, so both are asked for at once.
  const [{ data: campaigns, error }, countsFromDatabase] = await Promise.all([
    supabase.from('v_campaign_summary').select('*').eq('business_id', businessId),
    fetchDeliveryCountsFromDatabase(businessId),
  ]);
  if (error) throw error;

  if (!campaigns?.length) return [];

  let deliveryCounts = countsFromDatabase;
  if (!deliveryCounts) {
    // The database function is not installed yet: count every queued message here, 1000 at a time.
    deliveryCounts = new Map();
    const pageSize = 1000;
    for (let offset = 0; ; offset += pageSize) {
      const { data: queueRows, error: queueError } = await supabase
        .from('follow_up_queue')
        .select('campaign_id, status')
        .eq('business_id', businessId)
        .not('campaign_id', 'is', null)
        .order('campaign_id', { ascending: true })
        .order('status', { ascending: true })
        .range(offset, offset + pageSize - 1);
      if (queueError) throw queueError;
      for (const row of queueRows || []) addDelivery(deliveryCounts, row.campaign_id, row.status, 1);
      if (!queueRows || queueRows.length < pageSize) break;
    }
  }

  // Steps and kinds both only need the campaign ids: asked for together.
  // v_campaign_summary doesn't expose kind/rule_id; auto-campaigns are shown under the Auto tab.
  const ids = campaigns.map((c) => c.campaign_id);
  const [{ data: allSteps, error: stepsError }, { data: kindRows }] = await Promise.all([
    supabase.from('v_campaign_step_summary').select('*').in('campaign_id', ids),
    supabase.from('campaigns').select('id, kind, rule_id').in('id', ids),
  ]);
  if (stepsError) throw stepsError;
  const kindById = new Map((kindRows || []).map((r) => [r.id, r]));

  return campaigns.map((row) => {
    const campaignSteps = allSteps.filter((s) => s.campaign_id === row.campaign_id);
    const positiveCount = campaignSteps.reduce((sum, s) => sum + Number(s.positive_count ?? 0), 0);
    const reactedCount = campaignSteps.reduce((sum, s) => sum + Number(s.reacted_count ?? 0), 0);
    const actionCount = campaignSteps.reduce((sum, s) => sum + Number(s.action_count ?? 0), 0);

    return {
      ...(deliveryCounts.get(row.campaign_id) || { sent: 0, skipped: 0, failed: 0, queued: 0, cancelled: 0 }),
      id: row.campaign_id,
      name: row.name,
      status: row.status,
      whatsappInstanceName: row.whatsapp_instance_name || null,
      listId: row.list_id,
      listName: row.list_name,
      sequenceMode: row.sequence_mode,
      gateway: row.gateway_type,
      dailyCap: row.daily_cap,
      sentToday: Number(row.sent_today ?? 0),
      enrolled: Number(row.enrolled_count ?? 0),
      sent: deliveryCounts.get(row.campaign_id)?.sent ?? Number(row.sent_count ?? 0),
      // The feedback funnel is counted from tracked sends only, so delivered/read/responded are always
      // measured against the same "sent" number (sentTracked), never against the queue count above.
      sentTracked: Number(row.sent_count ?? 0),
      deliveredCount: Number(row.delivered_count ?? 0),
      readCount: Number(row.read_count ?? 0),
      respondedCount: Number(row.responded_count ?? 0),
      respondedLeads: Number(row.responded_leads ?? 0),
      reached: Number(row.reached_count ?? 0),
      responseRate: Number(row.response_rate ?? 0),
      repliesCount: Number(row.replies_count ?? 0),
      positiveCount,
      reactedCount,
      actionCount,
      revenue: Number(row.realized_revenue ?? 0),
      kind: kindById.get(row.campaign_id)?.kind || 'manual',
      ruleId: kindById.get(row.campaign_id)?.rule_id || null,
      smartTiming: row.smart_timing ?? true,
      aiRewriteEnabled: row.ai_rewrite_enabled,
      autoApprove: row.auto_approve,
      steps: campaignSteps
        .sort((a, b) => a.step_number - b.step_number)
        .map((s) => ({
          id: s.step_id,
          content: s.content,
          media: s.media,
          delayHours: s.delay_hours,
          condition: s.condition,
          sentCount: s.sent_count,
          deliveredCount: s.delivered_count ?? 0,
          readCount: s.read_count ?? 0,
          respondedCount: s.responded_count ?? 0,
          repliedCount: s.replied_count,
          reactedCount: s.reacted_count ?? 0,
          actionCount: s.action_count ?? 0,
          positiveCount: s.positive_count ?? 0,
          negativeCount: s.negative_count ?? 0,
          optOuts: s.opt_outs,
        })),
    };
  });
}

// Per-lead, per-step feedback for a campaign — sent -> delivery/read
// status -> replied_at -> reacted_at/emoji -> reply_intent, straight from
// v_campaign_message_feedback. Used by the campaign runner's per-step
// drill-down (who responded, and how) so it can list leads and open their
// chat directly, without another round-trip for name/phone.
export async function fetchCampaignResponses(campaignId) {
  if (!campaignId) return [];

  const pageSize = 1000;
  const data = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data: page, error } = await supabase
      .from('v_campaign_message_feedback')
      .select('*')
      .eq('campaign_id', campaignId)
      .order('step_number', { ascending: true })
      .order('sent_at', { ascending: true })
      .order('step_event_id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    data.push(...(page || []));
    if (!page || page.length < pageSize) break;
  }

  return data.map((row) => ({
    stepEventId: row.step_event_id,
    stepId: row.step_id,
    stepNumber: row.step_number,
    contactId: row.contact_id,
    contactName: row.contact_name,
    contactPhone: row.contact_phone,
    deliveryStatus: row.delivery_status,
    isRead: row.is_read,
    sentAt: row.sent_at,
    repliedAt: row.replied_at,
    reactedAt: row.reacted_at,
    reactionEmoji: row.reaction_emoji,
    replyIntent: row.reply_intent,
    optedOutAt: row.opted_out_at,
  }));
}

function mapResponder(row) {
  return {
    campaignId: row.campaign_id,
    campaignName: row.campaign_name,
    // The contact that holds the real WhatsApp chat (an uploaded contact and the person's chat can be two rows).
    contactId: row.chat_contact_id,
    enrolledContactId: row.enrolled_contact_id,
    contactName: row.contact_name,
    contactPhone: row.contact_phone,
    firstRespondedAt: row.first_responded_at,
    lastRespondedAt: row.last_responded_at,
    responses: Number(row.responses ?? 1),
    replied: Boolean(row.replied),
    reacted: Boolean(row.reacted),
    lastStepNumber: row.last_step_number,
    reactionEmoji: row.last_reaction_emoji,
    replyIntent: row.last_reply_intent,
  };
}

// Everyone who replied to or reacted to this campaign, newest first - the "who responded" list.
export async function fetchCampaignResponders(campaignId) {
  if (!campaignId) return [];
  const pageSize = 1000;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('v_campaign_responders')
      .select('*')
      .eq('campaign_id', campaignId)
      .order('last_responded_at', { ascending: false })
      .order('enrolled_contact_id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows.map(mapResponder);
}

// How long a campaign response keeps a lead on the Leads priority list.
export const RESPONDER_PRIORITY_DAYS = 7;

// Recent campaign responders for a whole business, keyed by contact id (both the chat contact and the
// uploaded contact it was matched from), so the Leads page can rank and tag them. The newest response wins.
export async function fetchRecentCampaignResponderMap(businessId, days = RESPONDER_PRIORITY_DAYS) {
  if (!supabase || !businessId) return new Map();
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const rows = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('v_campaign_responders')
      .select('*')
      .eq('business_id', businessId)
      .gte('last_responded_at', since)
      .order('last_responded_at', { ascending: false })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  const byContact = new Map();
  for (const row of rows.map(mapResponder)) {
    const entry = {
      at: row.lastRespondedAt,
      campaignId: row.campaignId,
      campaignName: row.campaignName,
      replied: row.replied,
      reacted: row.reacted,
      emoji: row.reactionEmoji,
      intent: row.replyIntent,
    };
    for (const id of [row.contactId, row.enrolledContactId]) {
      if (id == null) continue;
      const current = byContact.get(id);
      if (!current || new Date(entry.at) > new Date(current.at)) byContact.set(id, entry);
    }
  }
  return byContact;
}

async function assertCampaignEditable(campaignId) {
  const { data, error } = await supabase
    .from('campaigns')
    .select('status')
    .eq('id', campaignId)
    .single();
  if (error) throw error;
  if (['completed', 'failed'].includes(data.status)) {
    throw new Error('Completed campaigns are archived and cannot be edited. Create a new campaign instead.');
  }
}

export async function toggleCampaignAiRewrite(campaignId, enabled) {
  const { error } = await supabase.from('campaigns').update({ ai_rewrite_enabled: enabled }).eq('id', campaignId);
  if (error) throw error;
}

export async function toggleCampaignAutoApprove(campaignId, enabled) {
  const { error } = await supabase.from('campaigns').update({ auto_approve: enabled }).eq('id', campaignId);
  if (error) throw error;
}

export async function launchCampaign(
  businessId,
  {
    listId,
    listIds,
    name,
    sequenceMode,
    sequenceType,
    steps,
    smartTiming,
    gatewayType,
    dailyCap,
    firstMessageSendAt,
    timezone,
    aiRewriteEnabled,
    autoApprove,
    whatsappInstanceId,
    whatsappInstanceName,
  }
) {
  const primaryListId = listIds?.[0] ?? listId;
  const safeSequenceMode = sequenceMode ?? (sequenceType === 'educational' ? 'conditional' : 'linear');
  if (!Array.isArray(steps) || steps.length === 0 || steps.some((step) => !step?.content?.trim())) {
    throw new Error('Add at least one message before launching the campaign.');
  }
  const selectedInstanceName = await resolveCampaignInstanceName(businessId, whatsappInstanceId, whatsappInstanceName);

  // firstMessageSendAt was accepted here but never used — every enrollment
  // got next_send_at: null below, which campaignScheduler.js's
  // .lte('next_send_at', now) can never match (NULL is never <= anything
  // in Postgres). Campaigns silently never sent regardless of what the
  // "Send timing" picker in MessageSequenceBuilder showed. Parse it now
  // and actually use it for the first enrollment's next_send_at.
  const firstSendAt = firstMessageSendAt
    ? parseDateTimeLocalInTimeZone(firstMessageSendAt, timezone || 'Africa/Nairobi')
    : new Date();
  const firstSendAtIso = Number.isNaN(firstSendAt.getTime()) ? new Date().toISOString() : firstSendAt.toISOString();

  const { data: campaign, error } = await supabase
    .from('campaigns')
    .insert({
      business_id: businessId,
      list_id: primaryListId,
      name,
      // The selected account owns the campaign (the database also fills account_id from the x-account-id header).
      ...(currentAccountId() ? { account_id: currentAccountId() } : {}),
      whatsapp_instance_name: selectedInstanceName,
      whatsapp_instances: [selectedInstanceName],
      sequence_mode: safeSequenceMode,
      smart_timing: smartTiming ?? true,
      status: 'active',
      gateway_type: gatewayType ?? 'Baileys',
      daily_cap: Number(dailyCap ?? 40),
      // AI toggle: off (default) sends each step's written content as-is.
      // On, the sender treats it as a suggestion and has AI expand/
      // personalize it before sending.
      ai_rewrite_enabled: Boolean(aiRewriteEnabled),
      // Auto-approve: on (default) sends automatically when due. Off
      // requires manual approval in the dashboard before each step sends.
      auto_approve: Boolean(autoApprove),
    })
    .select()
    .single();
  if (error) throw error;

  const stepRows = (steps || []).map((s, i) => ({
    campaign_id: campaign.id,
    step_number: i + 1,
    content: s.content,
    media: s.media ?? null,
    delay_hours: Number(s.delayHours ?? s.gapHours ?? 0),
    condition: i === 0 ? null : s.condition ?? null,
  }));
  const { error: stepsError } = await supabase.from('campaign_steps').insert(stepRows);
  if (stepsError) {
    await supabase.from('campaigns').delete().eq('id', campaign.id);
    throw stepsError;
  }

  const targetListIds = Array.from(new Set([primaryListId, ...(listIds || [])].filter(Boolean)));

  if (targetListIds.length) {
    const leadIds = await listMemberLeadIds(targetListIds);

    await syncCampaignEnrollments(campaign.id, businessId, leadIds, firstSendAtIso);
  }

  return campaign;
}

export async function updateCampaign(
  campaignId,
  {
    businessId,
    listId,
    listIds,
    name,
    sequenceMode,
    sequenceType,
    steps,
    smartTiming,
    firstMessageSendAt,
    timezone,
    dailyCap,
    aiRewriteEnabled,
    autoApprove,
    whatsappInstanceId,
    whatsappInstanceName,
  }
) {
  await assertCampaignEditable(campaignId);
  const primaryListId = listIds?.[0] ?? listId;
  const safeSequenceMode = sequenceMode ?? (sequenceType === 'educational' ? 'conditional' : 'linear');
  if (!Array.isArray(steps) || steps.length === 0 || steps.some((step) => !step?.content?.trim())) {
    throw new Error('Add at least one message before saving the campaign.');
  }
  const selectedInstanceName = await resolveCampaignInstanceName(businessId, whatsappInstanceId, whatsappInstanceName);
  const { error } = await supabase
    .from('campaigns')
    .update({
      list_id: primaryListId,
      name,
      whatsapp_instance_name: selectedInstanceName,
      whatsapp_instances: [selectedInstanceName],
      status: 'active',
      failure_reason: null,
      failed_at: null,
      sequence_mode: safeSequenceMode,
      smart_timing: smartTiming ?? true,
      daily_cap: Number(dailyCap ?? 40),
      ai_rewrite_enabled: Boolean(aiRewriteEnabled),
      auto_approve: Boolean(autoApprove),
    })
    .eq('id', campaignId);
  if (error) throw error;

  const { data: existingSteps, error: existingStepsError } = await supabase
    .from('campaign_steps')
    .select('id')
    .eq('campaign_id', campaignId);
  if (existingStepsError) throw existingStepsError;

  const incomingSteps = steps || [];
  const incomingIds = incomingSteps.map((step) => step.id).filter(Boolean);
  const stepsToDelete = (existingSteps || []).map((step) => step.id).filter((id) => !incomingIds.includes(id));
  if (stepsToDelete.length) {
    const { error: deleteStepsError } = await supabase
      .from('campaign_steps')
      .delete()
      .in('id', stepsToDelete);
    if (deleteStepsError) throw deleteStepsError;
  }

  for (const [index, step] of incomingSteps.entries()) {
    const stepPayload = {
      step_number: index + 1,
      content: step.content,
      media: step.media ?? null,
      delay_hours: Number(step.delayHours ?? step.gapHours ?? 0),
      condition: index === 0 ? null : step.condition ?? null,
    };
    const query = step.id
      ? supabase.from('campaign_steps').update(stepPayload).eq('id', step.id).eq('campaign_id', campaignId)
      : supabase.from('campaign_steps').insert({ campaign_id: campaignId, ...stepPayload });
    const { error: stepError } = await query;
    if (stepError) throw stepError;

    const { error: queuedMessageError } = await supabase
      .from('follow_up_queue')
      .update({ final_message: stepPayload.content, media: stepPayload.media })
      .eq('campaign_id', campaignId)
      .eq('campaign_step', stepPayload.step_number)
      .in('status', ['pending', 'ready_to_send']);
    if (queuedMessageError) throw queuedMessageError;
  }

  const targetListIds = Array.from(new Set([primaryListId, ...(listIds || [])].filter(Boolean)));
  if (!targetListIds.length) {
    await syncCampaignEnrollments(campaignId, businessId, [], new Date().toISOString());
    return { id: campaignId };
  }

  const leadIds = await listMemberLeadIds(targetListIds);
  const firstSendAt = firstMessageSendAt
    ? parseDateTimeLocalInTimeZone(firstMessageSendAt, timezone || 'Africa/Nairobi')
    : new Date();
  const firstSendAtIso = Number.isNaN(firstSendAt.getTime()) ? new Date().toISOString() : firstSendAt.toISOString();
  await syncCampaignEnrollments(campaignId, businessId, leadIds, firstSendAtIso);

  return { id: campaignId };
}

// The number a campaign sends from. A campaign belongs to the selected WhatsApp account, so it uses that account's
// instance (accounts.instance_name). With no account selected (a business without accounts yet, or editing from
// Business wide) the campaign's own or the only connected number is used; with several accounts the owner must pick one.
async function resolveCampaignInstanceName(businessId, instanceId, instanceName) {
  const accountId = currentAccountId();
  if (accountId) {
    const { data: account, error } = await supabase.from('accounts').select('instance_name, status').eq('id', accountId).maybeSingle();
    if (error) throw error;
    if (account?.instance_name) return account.instance_name;
    throw new Error('This WhatsApp account is not connected. Connect it in Preferences, WhatsApp, before saving the campaign.');
  }
  if (instanceName) return instanceName;
  const { data: accounts } = await supabase.from('accounts').select('id').eq('business_id', businessId).neq('status', 'closed');
  if ((accounts || []).length > 1) throw new Error('Pick a WhatsApp account at the top of the page first. A campaign sends from one number.');
  const sessions = await fetchWhatsAppSessions(businessId);
  if (instanceId) {
    const selectedSession = sessions.find((session) => session.id === instanceId);
    if (selectedSession?.status === 'connected' && selectedSession.instance_name) return selectedSession.instance_name;
  }
  const usable = sessions.filter((session) => session.status === 'connected' && session.instance_name);
  if (usable.length) return usable[0].instance_name;
  throw new Error('Connect WhatsApp before saving the campaign.');
}

async function syncCampaignEnrollments(campaignId, businessId, leadIds, firstSendAtIso) {
  const candidateLeadIds = [...new Set(
    (leadIds || [])
      .map((leadId) => String(leadId).trim())
      .filter(Boolean)
  )];
  let validLeadIds = candidateLeadIds;

  if (candidateLeadIds.length) {
    const contacts = await fetchByIds(candidateLeadIds, (ids) => supabase
      .from('contacts')
      .select('id')
      .eq('business_id', businessId)
      .in('id', ids));
    validLeadIds = contacts.map((contact) => String(contact.id));
  }

  const { data: activeCampaigns, error: campaignsError } = await supabase
    .from('campaigns')
    .select('id')
    .eq('business_id', businessId)
    .eq('status', 'active')
    .neq('id', campaignId);
  if (campaignsError) throw campaignsError;

  const otherCampaignIds = (activeCampaigns || []).map((campaign) => campaign.id);
  let occupiedLeadIds = new Set();
  if (otherCampaignIds.length) {
    // Only the leads of this list are looked up (another campaign can hold far more than 1,000 people).
    const occupied = await fetchByIds(validLeadIds, (ids) => supabase
      .from('campaign_enrollments')
      .select('lead_id')
      .in('campaign_id', otherCampaignIds)
      .in('lead_id', ids)
      .in('status', ['pending', 'active']));
    occupiedLeadIds = new Set(occupied.map((row) => String(row.lead_id)));
  }

  const eligibleLeadIds = validLeadIds.filter((leadId) => !occupiedLeadIds.has(leadId));
  const existing = await fetchAllRows(() => supabase
    .from('campaign_enrollments')
    .select('lead_id, status')
    .eq('campaign_id', campaignId)
    .order('lead_id', { ascending: true }));

  const activeOrPendingExisting = (existing || []).filter((row) => ['pending', 'active'].includes(row.status));
  const eligibleSet = new Set(eligibleLeadIds);
  const toRemove = activeOrPendingExisting
    .map((row) => row.lead_id)
    .filter((leadId) => !eligibleSet.has(leadId));
  for (const part of chunk(toRemove, IN_CHUNK)) {
    const { error: removeError } = await supabase
      .from('campaign_enrollments')
      .delete()
      .eq('campaign_id', campaignId)
      .in('lead_id', part)
      .in('status', ['pending', 'active']);
    if (removeError) throw removeError;
  }

  const existingLeadIds = new Set((existing || []).map((row) => String(row.lead_id)));
  const newEnrollmentRows = eligibleLeadIds
    .filter((leadId) => !existingLeadIds.has(leadId))
    .map((leadId) => ({
      campaign_id: campaignId,
      lead_id: leadId,
      status: 'active',
      current_step: 0,
      next_send_at: firstSendAtIso,
    }));
  if (newEnrollmentRows.length) await insertInChunks('campaign_enrollments', newEnrollmentRows);
}

export async function pauseCampaign(campaignId, currentlyActive) {
  if (!supabase) return;
  const { error } = await supabase
    .from('campaigns')
    .update({ status: currentlyActive ? 'paused' : 'active' })
    .eq('id', campaignId);
  if (error) throw error;
}

export async function deleteCampaign(campaignId) {
  if (!supabase || !campaignId) return;

  // campaign_steps, campaign_enrollments, and campaign_step_events all
  // cascade automatically at the DB level when the campaigns row is
  // deleted. follow_up_queue.campaign_id is ON DELETE SET NULL (not
  // cascade) so already-sent messages stay in history — but pending/
  // ready_to_send/skipped/failed rows are campaign machinery, not real
  // history, so those get removed explicitly here.
  const { error: queueError } = await supabase
    .from('follow_up_queue')
    .delete()
    .eq('campaign_id', campaignId)
    .neq('status', 'sent');
  if (queueError) throw queueError;

  const { error } = await supabase.from('campaigns').delete().eq('id', campaignId);
  if (error) throw error;
}

// ============================================================
// Module D — Activity Log (send visibility across all campaigns)
// ============================================================
//
// Two different tables feed this log, and they're not interchangeable:
//
// - follow_up_queue rows are the lifecycle of a queued message itself
//   (pending -> ready_to_send -> sent/failed/skipped). Every campaign
//   send has exactly one row here.
// - follow_up_send_events rows are dispatch-attempt events written by
//   sender-baileys/worker.js. Some of them (no_open_session,
//   circuit_breaker_tripped) never update follow_up_queue at all — the
//   item is left sitting in ready_to_send and the sender just retries
//   next poll — so without this second source those failure types are
//   invisible here even though they're the ones most likely to explain
//   "why did sending stall."
//
// We fetch both and merge by follow_up_queue_id, since an event row
// always references the queue item it was trying to send.
export const EVENT_TYPE_LABELS = {
  no_open_session: 'WhatsApp not connected',
  session_lookup_failed: 'Could not check WhatsApp connection',
  circuit_breaker_tripped: 'Paused — too many recent failures',
  business_not_found: 'Business record not found',
  contact_or_phone_not_found: 'Contact has no phone number',
  failed: 'Send failed',
};

// Full dispatch-attempt history for one queue item, oldest first — every
// attempt the sender made (each failure, each retry) writes its own row
// to follow_up_send_events, so this is a real timeline, not just the
// latest error. Used by the activity log's expandable detail view.
export async function fetchSendEventHistory(businessId, queueId) {
  if (!supabase || !businessId || !queueId) return [];
  const { data, error } = await supabase
    .from('follow_up_send_events')
    .select('id, event_type, reason, instance_name, created_at')
    .eq('business_id', businessId)
    .eq('follow_up_queue_id', queueId)
    .order('created_at', { ascending: true });
  if (error) throw error;
  return data || [];
}

async function fetchSendEvents(businessId, { limit } = {}) {
  let query = supabase
    .from('follow_up_send_events')
    .select('id, follow_up_queue_id, contact_id, instance_name, event_type, reason, created_at')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })
    .limit(limit);

  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}

export async function fetchCampaignActivity(businessId, { campaignId, limit = 100 } = {}) {
  if (!businessId) return [];

  let query = supabase
    .from('follow_up_queue')
    .select(`
      id, status, approval_status, skip_reason, last_dispatch_error, dispatch_attempts,
      campaign_step, sequence_step, final_message, draft_message,
      scheduled_at, processed_at, created_at, campaign_id, contact_id,
      campaigns:campaign_id ( name ),
      contacts:contact_id ( name, phone )
    `)
    .eq('business_id', businessId)
    .not('campaign_id', 'is', null)
    .order('created_at', { ascending: false })
    .limit(limit);

  if (campaignId) query = query.eq('campaign_id', campaignId);

  const { data, error } = await query;
  if (error) throw error;

  const queueRows = data || [];

  // Pull recent send events for this business and attach the most
  // recent one to each matching queue row. Fetch a wider window than
  // `limit` since events include no_open_session/circuit_breaker rows
  // whose queue item may be older than the queue page we're viewing.
  let eventsByQueueId = new Map();
  try {
    const events = await fetchSendEvents(businessId, { campaignId, limit: limit * 3 });
    for (const event of events) {
      if (!event.follow_up_queue_id) continue;
      // events are already newest-first; keep only the first (latest) per queue id
      if (!eventsByQueueId.has(event.follow_up_queue_id)) {
        eventsByQueueId.set(event.follow_up_queue_id, event);
      }
    }
  } catch (err) {
    // Don't let a send-events read failure break the whole activity log —
    // fall back to queue-only data, same as before this table existed.
    console.error('Failed to load follow_up_send_events:', err.message);
  }

  return queueRows.map((row) => {
    const latestEvent = eventsByQueueId.get(row.id);
    const isStalled = row.status === 'ready_to_send' && latestEvent;

    return {
      id: row.id,
      campaignId: row.campaign_id,
      campaignName: row.campaigns?.name ?? '(deleted campaign)',
      contactName: row.contacts?.name || row.contacts?.phone || 'Unknown lead',
      step: row.campaign_step ?? row.sequence_step,
      // A ready_to_send row that's actually stuck on a dispatch problem
      // (no_open_session, circuit breaker) shows as "stalled" instead of
      // the misleading "Ready to send" badge.
      status: isStalled ? 'stalled' : row.status,
      approvalStatus: row.approval_status,
      errorReason: ['failed', 'skipped', 'cancelled'].includes(row.status)
        ? (row.last_dispatch_error || row.skip_reason)
        : isStalled
          ? (EVENT_TYPE_LABELS[latestEvent.event_type] || latestEvent.event_type) + (latestEvent.reason ? ` — ${latestEvent.reason}` : '')
          : null,
      dispatchAttempts: row.dispatch_attempts ?? 0,
      message: row.final_message || row.draft_message,
      scheduledAt: row.scheduled_at,
      processedAt: row.processed_at,
      createdAt: row.created_at,
      instanceName: latestEvent?.instance_name ?? null,
    };
  });
}

export function subscribeToCampaignActivity(businessId, onChange) {
  if (!supabase || !businessId) return () => {};

  const channel = supabase
    .channel(`campaign-activity-${businessId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'follow_up_queue', filter: `business_id=eq.${businessId}` },
      (payload) => {
        // Only campaign-sourced rows matter for this view
        if (payload.new?.campaign_id || payload.old?.campaign_id) onChange?.(payload);
      }
    )
    // follow_up_send_events rows carry the failure detail follow_up_queue
    // itself never gets (no_open_session, circuit_breaker_tripped) — a
    // new event needs to trigger the same live refresh a queue change does.
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'follow_up_send_events', filter: `business_id=eq.${businessId}` },
      (payload) => onChange?.(payload)
    )
    .subscribe();

  return () => supabase.removeChannel(channel);
}

// Realtime capacity tracking — no polling interval needed.
export function subscribeToLists(businessId, onChange) {
  if (!supabase || !businessId) return () => {};

  const channel = supabase
    .channel(`lists-${businessId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'lists', filter: `business_id=eq.${businessId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'list_members' }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'contacts', filter: `business_id=eq.${businessId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'conversations', filter: `business_id=eq.${businessId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'campaign_enrollments' }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'segmentation_rules', filter: `business_id=eq.${businessId}` }, onChange)
    .subscribe();

  return () => supabase.removeChannel(channel);
}

export function subscribeToCampaigns(businessId, onChange) {
  if (!supabase || !businessId) return () => {};

  const channel = supabase
    .channel(`campaigns-${businessId}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'campaigns', filter: `business_id=eq.${businessId}` }, onChange)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'follow_up_queue', filter: `business_id=eq.${businessId}` }, (payload) => {
      const campaignId = payload.new?.campaign_id ?? payload.old?.campaign_id;
      if (campaignId) onChange?.(payload);
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'campaign_steps' }, (payload) => {
      const campaignId = payload.new?.campaign_id ?? payload.old?.campaign_id;
      if (campaignId) onChange?.(payload);
    })
    .subscribe();

  return () => supabase.removeChannel(channel);
}

let capacityChannelId = 0;

export function subscribeToCapacity(businessId, onChange) {
  const channel = supabase
    .channel(`capacity-${businessId}-${++capacityChannelId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'daily_send_counters', filter: currentAccountId() ? `account_id=eq.${currentAccountId()}` : `business_id=eq.${businessId}` },
      (payload) => onChange(payload.new)
    )
    .subscribe();

  return () => supabase.removeChannel(channel);
}

export async function fetchLeadCampaignEnrollment(businessId, leadId) {
  if (!supabase || !businessId || !leadId) return null;

  const { data: enrollment, error: enrollmentError } = await supabase
    .from('campaign_enrollments')
    .select('campaign_id, status, current_step, next_send_at')
    .eq('lead_id', leadId)
    .in('status', ['pending', 'active'])
    .limit(1)
    .maybeSingle();
  if (enrollmentError) throw enrollmentError;
  if (!enrollment) return null;

  const { data: campaign, error: campaignError } = await supabase
    .from('campaigns')
    .select('id, name, status')
    .eq('id', enrollment.campaign_id)
    .eq('business_id', businessId)
    .maybeSingle();
  if (campaignError) throw campaignError;
  if (!campaign) return null;

  const { data: lastMessage, error: messageError } = await supabase
    .from('follow_up_queue')
    .select('final_message, processed_at')
    .eq('business_id', businessId)
    .eq('campaign_id', enrollment.campaign_id)
    .eq('contact_id', leadId)
    .eq('status', 'sent')
    .order('processed_at', { ascending: false, nullsLast: true })
    .limit(1)
    .maybeSingle();
  if (messageError) throw messageError;

  return {
    campaignId: campaign.id,
    campaignName: campaign.name,
    status: enrollment.status,
    currentStep: enrollment.current_step ?? 0,
    lastMessage: lastMessage?.final_message || null,
    lastSentAt: lastMessage?.processed_at || null,
  };
}

export async function enrollLeadInCampaign(businessId, campaignId, leadId, firstSendAtIso = new Date().toISOString()) {
  if (!supabase) return { campaignId, leadId, status: 'active', lastMessage: null, lastSentAt: null };
  if (!businessId || !campaignId || !leadId) throw new Error('A campaign and lead are required.');

  const { data: contact, error: contactError } = await supabase
    .from('contacts')
    .select('id')
    .eq('id', leadId)
    .eq('business_id', businessId)
    .maybeSingle();
  if (contactError) throw contactError;
  if (!contact) throw new Error('This lead does not belong to the selected business.');

  const { data: campaign, error: campaignError } = await supabase
    .from('campaigns')
    .select('id, name, status')
    .eq('id', campaignId)
    .eq('business_id', businessId)
    .eq('status', 'active')
    .maybeSingle();
  if (campaignError) throw campaignError;
  if (!campaign) throw new Error('That campaign is not active.');

  const { data: occupied, error: occupiedError } = await supabase
    .from('campaign_enrollments')
    .select('campaign_id')
    .eq('lead_id', leadId)
    .in('status', ['pending', 'active'])
    .neq('campaign_id', campaignId)
    .limit(1);
  if (occupiedError) throw occupiedError;
  if (occupied?.length) throw new Error('This lead is already enrolled in another active campaign.');

  const { error: enrollmentError } = await supabase
    .from('campaign_enrollments')
    .upsert({
      campaign_id: campaignId,
      lead_id: leadId,
      status: 'active',
      current_step: 0,
      next_send_at: firstSendAtIso,
    }, { onConflict: 'campaign_id,lead_id' });
  if (enrollmentError) throw enrollmentError;

  return { campaignId: campaign.id, campaignName: campaign.name, status: 'active', currentStep: 0, lastMessage: null, lastSentAt: null };
}

export async function removeLeadFromCampaign(businessId, campaignId, leadId) {
  if (!supabase) return;
  const { error } = await supabase
    .from('campaign_enrollments')
    .delete()
    .eq('campaign_id', campaignId)
    .eq('lead_id', leadId);
  if (error) throw error;
}

// ── Auto-campaigns ────────────────────────────────────────────────
// One per enabled auto-list. Defaults live in auto_campaign_defaults (platform-owned,
// not writable by businesses); a business's edits are stored as overrides in
// auto_campaign_configs. v_auto_campaigns returns the effective (resolved) values.

export async function fetchAutoCampaigns(businessId) {
  if (!supabase || !businessId) return [];
  const { data, error } = await supabase
    .from('v_auto_campaigns')
    .select('*')
    .eq('business_id', businessId)
    .order('list_name', { ascending: true });
  if (error) throw error;
  return (data || []).map((row) => ({
    businessId: row.business_id,
    ruleId: row.rule_id,
    listId: row.list_id,
    listName: row.list_name,
    name: row.campaign_name,
    objective: row.objective || '',
    playbook: row.playbook || '',
    sequenceMode: row.sequence_mode || 'linear',
    steps: (Array.isArray(row.steps) ? row.steps : []).map((step, index) => ({
      content: step.content || '',
      gapHours: index === 0 ? 0 : Number(step.delay_hours ?? 24),
    })),
    aiRewriteEnabled: row.ai_rewrite_enabled ?? true,
    autoApprove: row.auto_approve ?? false,
    whatsappInstanceName: row.whatsapp_instance_name || '',
    dailyCap: row.daily_cap ?? 40,
    customised: Boolean(row.customised),
    campaignId: row.campaign_id || null,
    campaignStatus: row.campaign_status || null,
    readyCount: Number(row.ready_count ?? 0),
  }));
}

function serializeAutoSteps(steps) {
  return steps.map((step, index) => ({
    step_number: index + 1,
    content: step.content.trim(),
    delay_hours: index === 0 ? 0 : Number(step.gapHours) || 0,
  }));
}

// patch: { objective, playbook, steps, aiRewriteEnabled, autoApprove, whatsappInstanceName, dailyCap }
// Only content fields that were actually edited are overridden; the rest keep inheriting the default.
export async function saveAutoCampaignConfig(businessId, ruleId, patch) {
  const row = { business_id: businessId, rule_id: ruleId, updated_at: new Date().toISOString() };
  if (patch.objective !== undefined) row.objective = patch.objective;
  if (patch.playbook !== undefined) row.playbook = patch.playbook;
  if (patch.steps !== undefined) row.steps = serializeAutoSteps(patch.steps);
  if (patch.aiRewriteEnabled !== undefined) row.ai_rewrite_enabled = patch.aiRewriteEnabled;
  if (patch.autoApprove !== undefined) row.auto_approve = patch.autoApprove;
  if (patch.whatsappInstanceName !== undefined) row.whatsapp_instance_name = patch.whatsappInstanceName || null;
  if (patch.dailyCap !== undefined) row.daily_cap = patch.dailyCap || null;

  const config = accountUpsert(row, 'account_id,rule_id', 'business_id,rule_id');
  const { error } = await supabase.from('auto_campaign_configs').upsert(config.row, { onConflict: config.onConflict });
  if (error) throw error;
  // If a live campaign exists, push the new settings/steps to it.
  const { error: applyError } = await supabase.rpc('apply_auto_campaign_config', withAccountArg({ p_business_id: businessId, p_rule_id: ruleId }));
  if (applyError) throw applyError;
}

export async function resetAutoCampaignToDefault(businessId, ruleId) {
  const { error } = await supabase
    .from('auto_campaign_configs')
    .update({ objective: null, playbook: null, steps: null, sequence_mode: null, updated_at: new Date().toISOString() })
    .eq('business_id', businessId)
    .eq('rule_id', ruleId);
  if (error) throw error;
  const { error: applyError } = await supabase.rpc('apply_auto_campaign_config', withAccountArg({ p_business_id: businessId, p_rule_id: ruleId }));
  if (applyError) throw applyError;
}

const AUTO_CAMPAIGN_ERRORS = {
  instance_required: 'Choose a connected WhatsApp number first.',
  instance_not_connected: 'That WhatsApp number is not connected right now.',
  auto_list_not_enabled: 'This auto-list is not enabled.',
  no_steps_configured: 'Add at least one message.',
  empty_step_content: 'Every message needs some text.',
  invalid_steps: 'Every message needs some text.',
};

export async function activateAutoCampaign(businessId, ruleId) {
  const { data, error } = await supabase.rpc('activate_auto_campaign', withAccountArg({ p_business_id: businessId, p_rule_id: ruleId }));
  if (error) {
    const key = Object.keys(AUTO_CAMPAIGN_ERRORS).find((code) => (error.message || '').includes(code));
    throw new Error(key ? AUTO_CAMPAIGN_ERRORS[key] : error.message);
  }
  return data;
}

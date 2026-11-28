import { supabase } from '../lib/supabase';
import { scopeHeaders } from '../lib/accountScope';
import { fetchWhatsAppSessions } from './businessService';
import { fetchManualListLeadIds, fetchLeadCampaignEnrollment, fetchRecentCampaignResponderMap } from './listsCampaignsService';
import { hasUnrepliedCustomerMessage } from '../utils/leadHelpers';
import { whatsappFetch } from './whatsappApi';
import { fetchLeadOpenBundle } from './leadBundle';
import { findOrCreateContacts } from './contactImport';

const BACKEND_API_URL = (import.meta.env.VITE_BACKEND_API_URL || 'http://localhost:3000').replace(/\/$/, '');

const PRIORITY_TABS = {
  hot: {
    label: '🔥 Hot',
    description: 'High intent — need action now',
    filter: (lead) => lead.intent_score >= 70 && lead.lead_state !== 'won' && lead.lead_state !== 'lost',
    sort: (a, b) => (b.intent_score || 0) - (a.intent_score || 0),
  },
  unread: {
    label: '📬 Unreplied',
    description: 'Waiting for your reply',
    filter: hasUnrepliedCustomerMessage,
    sort: (a, b) => new Date(b.last_seen) - new Date(a.last_seen),
  },
  stalled: {
    label: '⏰ Stalled',
    description: 'Gone quiet — rescue now',
    filter: (lead) => lead.lead_state === 'stalled' || lead.lead_state === 'ghosted',
    sort: (a, b) => (a.intent_score || 0) - (b.intent_score || 0),
  },
  approval: {
    label: '✍️ Approval',
    description: 'Follow-up messages ready to send',
    filter: (lead) => lead.followup?.pending_approval === true,
    sort: (a, b) => new Date(a.followup?.next_due || 0) - new Date(b.followup?.next_due || 0),
  },
  ad_leads: {
    label: '📣 Ad leads',
    description: 'Leads from paid campaigns',
    filter: (lead) => lead.is_ad_lead === true,
    sort: (a, b) => (b.intent_score || 0) - (a.intent_score || 0),
  },
};

function hasLiveData() {
  return !!supabase;
}

function getBusinessId(businessId) {
  if (businessId) return businessId;
  if (typeof window !== 'undefined') {
    return window.currentBusinessId || localStorage.getItem('business_id') || null;
  }
  return null;
}

function normalizeReceiptStatus(status) {
  const normalized = String(status || '').toLowerCase();
  if (['read', 'played'].includes(normalized)) return 'read';
  if (['delivered', 'delivery_ack', 'delivery-ack'].includes(normalized)) return 'delivered';
  if (['replied'].includes(normalized)) return 'replied';
  return 'sent';
}

const KNOWN_LEAD_TYPES = ['business', 'personal', 'vendor', 'staff', 'junk', 'unknown'];

function normalizeLead(lead) {
  const leadType = KNOWN_LEAD_TYPES.includes(lead.lead_type)
    ? lead.lead_type
    : lead.is_business_chat === false ? 'personal' : 'business';

  return {
    id: lead.id,
    name: lead.name || '',
    phone: lead.phone || '',
    social_username: lead.social_username || null,
    wa_business_profile: lead.wa_business_profile || null,
    created_at: lead.created_at || null,
    added_date: lead.added_date || null,
    whatsappSessionIds: Array.isArray(lead.whatsapp_session_ids) ? lead.whatsapp_session_ids : [],
    lead_state: lead.lead_state || 'new',
    lead_type: leadType,
    // Never invent a quality: a lead nobody has analysed has none.
    lead_quality: lead.lead_quality || null,
    is_ad_lead: !!lead.is_ad_lead,
    ad_id: lead.ad_id || null,
    ad_platform: lead.ad_platform || null,
    ad_headline: lead.ad_headline || null,
    ad_body: lead.ad_body || null,
    ad_thumbnail_url: lead.ad_thumbnail_url || null,
    original_ad_id: lead.original_ad_id || null,
    unread_count: lead.unread_count || 0,
    awaiting_business_reply: lead.awaiting_business_reply === true,
    unanswered_count: lead.unanswered_count || 0,
    last_seen: lead.last_seen || null,
    last_inbound_at: lead.last_inbound_at || null,
    last_outbound_at: lead.last_outbound_at || null,
    context_summary: lead.context_summary || '',
    lead_summary: lead.lead_summary || '',
    customer_intent: lead.customer_intent || '',
    intent_evidence: lead.intent_evidence || '',
    psychology: lead.psychology || '',
    conv_stage: lead.conv_stage || null,
    follow_up_count: lead.follow_up_count || 0,
    product_interests: Array.isArray(lead.product_interests) ? lead.product_interests : [],
    cart_state: Array.isArray(lead.cart_state) ? lead.cart_state : [],
    trust_markers: Array.isArray(lead.trust_markers) ? lead.trust_markers : [],
    vibe_check: lead.vibe_check || null,
    next_action_plan: lead.next_action_plan || null,
    product_sold: lead.product_sold || null,
    deal_value: lead.deal_value || null,
    purchase_date: lead.purchase_date || null,
    do_not_contact: lead.do_not_contact === true,
    is_business_chat: lead.is_business_chat !== false,
    read_receipt: normalizeReceiptStatus(lead.read_receipt),
    last_seen_online: lead.presence_updated_at || lead.last_seen_online || null,
    presence_status: lead.presence_status || null,
    presence_updated_at: lead.presence_updated_at || null,
    sent_voice_note: !!lead.sent_voice_note,
    sent_media: !!lead.sent_media,
    sent_reaction: !!lead.sent_reaction,
    intent_score: lead.intent_score ?? null,
    nlp_enriched_at: lead.nlp_enriched_at || null,
    structural_enriched_at: lead.structural_enriched_at || null,
    competitor_mentions: Array.isArray(lead.competitor_mentions) ? lead.competitor_mentions : [],
    objection_tags: Array.isArray(lead.objection_tags) ? lead.objection_tags : [],
    pre_purchase_questions: Array.isArray(lead.pre_purchase_questions) ? lead.pre_purchase_questions : [],
    followup: lead.followup_status
      ? {
          status: lead.followup_status,
          current_step: lead.followup_current_step || 0,
          sent_steps: Array.isArray(lead.followup_sent_steps) ? lead.followup_sent_steps : [],
          pending_approval: !!lead.followup_pending_approval,
          draft: lead.followup_draft || null,
          next_due: lead.followup_next_due || null,
        }
      : {
          status: 'not_enrolled',
          current_step: 0,
          sent_steps: [],
          pending_approval: false,
          draft: null,
          next_due: null,
        },
    transcript: [],
  };
}

const LEAD_SUMMARY_COLUMNS = `
        id,
        name,
        phone,
        business_id,
        lead_state,
        lead_type,
        lead_quality,
        is_ad_lead,
        ad_id,
        ad_platform,
        ad_headline,
        ad_body,
        ad_thumbnail_url,
        original_ad_id,
        unread_count,
        last_seen,
        context_summary,
        customer_intent,
        psychology,
        conv_stage,
        follow_up_count,
        product_interests,
        cart_state,
        trust_markers,
        vibe_check,
        next_action_plan,
        product_sold,
        deal_value,
        purchase_date,
        do_not_contact,
        follow_up_opted_in,
        follow_up_opted_in_at,
        follow_up_opted_out_at,
        consent_message_sent_at,
        is_business_chat,
        social_id,
        read_receipt,
        last_seen_online,
        sent_voice_note,
        sent_media,
        sent_reaction,
        intent_score,
        competitor_mentions,
        objection_tags,
        pre_purchase_questions,
        nlp_enriched_at,
        structural_enriched_at,
        followup_status,
        followup_current_step,
        followup_sent_steps,
        followup_pending_approval,
        followup_draft,
        followup_next_due
      `;

// Reads every row of a query, 1000 at a time. A plain select stops at the project row limit and the list
// would silently lose leads.
async function fetchAllPages(buildQuery, pageSize = 1000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await buildQuery().range(offset, offset + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

// One database call each instead of one request per lead / a scan of every message. Both return null when the
// function is not installed yet (see supabase/migrations/20261028000000_lead_list_functions.sql), and the caller then
// falls back to the older, slower queries below.
async function fetchLeadMessageStats(businessId) {
  try {
    return await fetchAllPages(() => supabase.rpc('lead_message_stats', { p_business_id: businessId }).order('contact_id', { ascending: true }));
  } catch (error) {
    console.warn('[leadsService] lead_message_stats unavailable, using the slow path:', error.message);
    return null;
  }
}

async function fetchLeadEnrollmentSummaries(businessId) {
  try {
    return await fetchAllPages(() => supabase.rpc('lead_campaign_enrollments', { p_business_id: businessId }).order('lead_id', { ascending: true }));
  } catch (error) {
    console.warn('[leadsService] lead_campaign_enrollments unavailable, using the slow path:', error.message);
    return null;
  }
}

async function fetchLiveLeads(businessId) {
  const id = getBusinessId(businessId);
  if (!supabase) {
    console.error('[leadsService] Supabase client not initialized.');
    return null;
  }
  if (!id) {
    console.error('[leadsService] fetchLiveLeads missing businessId.');
    return null;
  }

  try {
    const data = await fetchAllPages(() => supabase
      .from('v_lead_summary')
      .select(LEAD_SUMMARY_COLUMNS)
      .eq('business_id', id)
      .order('id', { ascending: true }));

    const manualListLeadIds = await fetchManualListLeadIds(id);
    let enrolledLeadIds;
    let enrollmentByLeadId;
    const enrollmentSummaries = await fetchLeadEnrollmentSummaries(id);
    if (enrollmentSummaries) {
      enrolledLeadIds = new Set(enrollmentSummaries.map((row) => row.lead_id));
      enrollmentByLeadId = new Map(enrollmentSummaries.map((row) => [row.lead_id, {
        campaignId: row.campaign_id,
        campaignName: row.campaign_name,
        status: row.status,
        currentStep: row.current_step ?? 0,
        lastMessage: row.last_message || null,
        lastSentAt: row.last_sent_at || null,
      }]));
    } else {
      const { data: enrolledRows, error: enrolledError } = await supabase
        .from('campaign_enrollments')
        .select('lead_id')
        .in('status', ['pending', 'active']);
      if (enrolledError) throw enrolledError;
      enrolledLeadIds = new Set((enrolledRows || []).map((row) => row.lead_id));
    }
    const leads = (data || []).filter((lead) => !manualListLeadIds.has(lead.id) || enrolledLeadIds.has(lead.id)).map(normalizeLead);
    if (!enrollmentByLeadId) {
      const enrolledLeads = await Promise.all(leads.filter((lead) => enrolledLeadIds.has(lead.id)).map(async (lead) => ({
        id: lead.id,
        campaignEnrollment: await fetchLeadCampaignEnrollment(id, lead.id),
      })));
      enrollmentByLeadId = new Map(enrolledLeads.map((item) => [item.id, item.campaignEnrollment]).filter((item) => item[1]));
    }
    const leadsWithCampaigns = leads.map((lead) => ({ ...lead, campaignEnrollment: enrollmentByLeadId.get(lead.id) || null }));
    if (!leadsWithCampaigns.length) return leadsWithCampaigns;

    // Newest message per customer: its direction says who spoke last, and the newest inbound one is
    // when they last wrote to us. Read by business, so there is no long list of ids in the request.
    const latestMessageDirectionByContact = new Map();
    const lastInboundByContact = new Map();
    const lastOutboundByContact = new Map();
    // Customer messages still waiting for a reply on WhatsApp: everything they sent since our last message,
    // whether that reply went out from HeySasa or from the phone's own WhatsApp.
    const unansweredByContact = new Map();
    const answeredContacts = new Set();
    const messageStats = await fetchLeadMessageStats(id);
    if (messageStats) {
      messageStats.forEach((row) => {
        latestMessageDirectionByContact.set(row.contact_id, row.latest_direction);
        if (row.last_inbound_at) lastInboundByContact.set(row.contact_id, row.last_inbound_at);
        if (row.last_outbound_at) lastOutboundByContact.set(row.contact_id, row.last_outbound_at);
        if (row.unanswered_count) unansweredByContact.set(row.contact_id, row.unanswered_count);
      });
    } else {
      const messages = await fetchAllPages(() => supabase
        .from('messages')
        .select('contact_id, direction, created_at')
        .eq('business_id', id)
        .order('created_at', { ascending: false }));
      messages.forEach((message) => {
        if (!latestMessageDirectionByContact.has(message.contact_id)) {
          latestMessageDirectionByContact.set(message.contact_id, message.direction);
        }
        if (message.direction === 'in' && !lastInboundByContact.has(message.contact_id)) {
          lastInboundByContact.set(message.contact_id, message.created_at);
        }
        if (message.direction === 'out' && !lastOutboundByContact.has(message.contact_id)) {
          lastOutboundByContact.set(message.contact_id, message.created_at);
        }
        if (message.direction === 'out') answeredContacts.add(message.contact_id);
        else if (message.direction === 'in' && !answeredContacts.has(message.contact_id)) {
          unansweredByContact.set(message.contact_id, (unansweredByContact.get(message.contact_id) || 0) + 1);
        }
      });
    }

    // Columns the summary view does not carry: when the lead came in, aliases, and why the score is what it is.
    const contacts = await fetchAllPages(() => supabase
      .from('contacts')
      .select('id, created_at, added_date, social_username, wa_business_profile, intent_evidence, lead_summary, last_inbound_at, last_outbound_at, presence_status, presence_updated_at')
      .eq('business_id', id)
      .order('id', { ascending: true }));
    const extraById = new Map(contacts.map((contact) => [contact.id, contact]));

    const instanceLinkRows = [];
    const contactIds = leadsWithCampaigns.map((lead) => lead.id).filter(Boolean);
    for (let i = 0; i < contactIds.length; i += 300) {
      const { data: instanceLinks, error: instanceLinksError } = await supabase
        .from('contact_whatsapp_sessions')
        .select('contact_id, whatsapp_session_id')
        .in('contact_id', contactIds.slice(i, i + 300));
      if (instanceLinksError) {
        console.warn('[leadsService] Contact session links unavailable:', instanceLinksError.message);
        break;
      }
      instanceLinkRows.push(...(instanceLinks || []));
    }
    const sessionIdsByContact = new Map();
    instanceLinkRows.forEach((link) => {
      const current = sessionIdsByContact.get(link.contact_id) || [];
      current.push(link.whatsapp_session_id);
      sessionIdsByContact.set(link.contact_id, current);
    });

    // People who answered or reacted to a campaign message recently. Never allowed to break the Leads page:
    // if this can't be read, leads simply load without the campaign-reply tag.
    let campaignResponders = new Map();
    try {
      campaignResponders = await fetchRecentCampaignResponderMap(id);
    } catch (responderError) {
      console.warn('[leadsService] Campaign responders unavailable:', responderError.message);
    }

    return leadsWithCampaigns.map((lead) => {
      const extra = extraById.get(lead.id) || {};
      return {
        ...lead,
        campaign_response: campaignResponders.get(lead.id) || null,
        created_at: extra.created_at || lead.created_at,
        added_date: extra.added_date || lead.added_date,
        social_username: extra.social_username || lead.social_username,
        wa_business_profile: extra.wa_business_profile || lead.wa_business_profile,
        intent_evidence: extra.intent_evidence || lead.intent_evidence,
        lead_summary: extra.lead_summary || lead.lead_summary,
        last_inbound_at: lastInboundByContact.get(lead.id) || extra.last_inbound_at || null,
        last_outbound_at: lastOutboundByContact.get(lead.id) || extra.last_outbound_at || null,
        awaiting_business_reply: latestMessageDirectionByContact.get(lead.id) === 'in',
        unanswered_count: unansweredByContact.get(lead.id) || 0,
        whatsappSessionIds: sessionIdsByContact.get(lead.id) || [],
        presence_status: extra.presence_status || lead.presence_status || null,
        presence_updated_at: extra.presence_updated_at || lead.presence_updated_at || null,
        last_seen_online: extra.presence_updated_at || lead.last_seen_online || null,
      };
    });
  } catch (error) {
    console.error('[leadsService] fetchLiveLeads failed:', error.message);
    return null;
  }
}

async function fetchLeadExportRows(businessId) {
  if (!supabase) throw new Error('Supabase is not configured.');
  if (!businessId) throw new Error('Business context is missing.');

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError) throw authError;
  if (!user) throw new Error('Sign in to export leads.');

  const pageSize = 1000;
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from('v_lead_summary')
      .select('*')
      .eq('business_id', businessId)
      .order('id', { ascending: true })
      .range(offset, offset + pageSize - 1);
    if (error) throw error;

    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

async function fetchChatTranscript(leadId) {
  if (!supabase) return [];

  try {
    const { data, error } = await supabase
      .from('messages')
      .select('id, direction, role, type, content, raw_payload, created_at, status, is_read')
      .eq('contact_id', leadId)
      .order('created_at', { ascending: false })
      .limit(100);

    if (error) throw error;

    return (data || []).reverse().map(normalizeStoredMessage);
  } catch (error) {
    console.error('[leadsService] fetchChatTranscript failed:', error.message);
    return [];
  }
}

export function subscribeToLeadData(businessId, onChange) {
  if (!supabase || !businessId) return () => {};

  const channel = supabase
    .channel(`lead-data-${businessId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'contacts', filter: `business_id=eq.${businessId}` },
      onChange
    )
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'conversations', filter: `business_id=eq.${businessId}` },
      onChange
    )
    .on('postgres_changes', { event: '*', schema: 'public', table: 'messages', filter: `business_id=eq.${businessId}` }, onChange)
    .subscribe();

  return () => supabase.removeChannel(channel);
}

export function subscribeToChatMessages(leadId, onChange, onStatusChange) {
  if (!leadId) return () => {};
  if (!supabase) {
    onStatusChange?.('CHANNEL_ERROR', new Error('Supabase realtime is not configured.'));
    return () => {};
  }

  const channel = supabase
    .channel(`chat-messages-${leadId}`)
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'messages', filter: `contact_id=eq.${leadId}` },
      onChange
    )
    .subscribe(onStatusChange);

  return () => supabase.removeChannel(channel);
}

function getMediaDetails(payload = {}, fallbackType = '') {
  const image = payload.imageMessage || payload.image || {};
  const video = payload.videoMessage || payload.video || {};
  const document = payload.documentMessage || payload.document || {};
  const media = image.url || video.url || document.url || payload.mediaUrl || payload.media_url;
  const thumbnail = image.jpegThumbnail || image.thumbnail || payload.thumbnail;

  return {
    mediaType: image.mimetype ? 'image' : video.mimetype ? 'video' : document.mimetype ? 'document' : fallbackType,
    mediaUrl: media || null,
    mediaThumbnail: thumbnail ? `data:image/jpeg;base64,${thumbnail}` : null,
  };
}

function normalizeStoredMessage(message) {
  const payload = message.content || {};
  return {
    id: message.id,
    sender: message.direction === 'out' ? 'business' : 'lead',
    text: typeof message.content === 'string'
      ? message.content
      : payload.text || payload.body || payload.caption || payload.imageMessage?.caption || message.type || '[Unsupported message]',
    timestamp: message.created_at,
    status: normalizeReceiptStatus(message.status),
    isRead: message.is_read || ['read', 'played'].includes(String(message.status || '').toLowerCase()),
    rawMessage: message.raw_payload,
    ...getMediaDetails(payload, message.type),
  };
}

async function markChatMessagesRead(leadId) {
  if (!supabase || !leadId) return;

  const { error } = await supabase
    .from('messages')
    .update({ is_read: true, read_at: new Date().toISOString() })
    .eq('contact_id', leadId)
    .eq('direction', 'in');

  if (error) throw error;
}

async function sendChatMessage({ phone, text }) {
  const businessId = getBusinessId();
  if (!businessId) throw new Error('No business selected.');
  if (!phone) throw new Error('This lead has no phone number.');

  const sessions = await fetchWhatsAppSessions(businessId);
  const session = sessions.find((item) => item.status === 'connected' && item.instance_name);
  if (!session) throw new Error('No connected WhatsApp instance is available.');

  const response = await whatsappFetch(`/message/sendText/${encodeURIComponent(session.instance_name)}`, {
    method: 'POST',
    businessId,
    body: {
      number: phone.replace(/\D/g, ''),
      text,
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.message || result?.error || 'Could not send WhatsApp message.');

  return result;
}

function normalizeEvolutionMessage(message) {
  const key = message?.key || {};
  const payload = message?.message || message?.content || {};
  const timestamp = message?.messageTimestamp || message?.timestamp || message?.created_at;
  const numericTimestamp = Number(timestamp);
  const parsedTimestamp = timestamp
    ? new Date(numericTimestamp && numericTimestamp < 100000000000 ? numericTimestamp * 1000 : timestamp)
    : new Date();
  const isoTimestamp = Number.isNaN(parsedTimestamp.getTime()) ? new Date().toISOString() : parsedTimestamp.toISOString();

  return {
    id: key.id || message?.id || `evolution-${isoTimestamp}-${Math.random()}`,
    sender: key.fromMe || message?.fromMe ? 'business' : 'lead',
    text: payload.conversation
      || payload.extendedTextMessage?.text
      || payload.imageMessage?.caption
      || payload.videoMessage?.caption
      || payload.documentMessage?.caption
      || message?.body
      || message?.text
      || message?.type
      || '[Unsupported message]',
    timestamp: isoTimestamp,
    status: normalizeReceiptStatus(message?.status),
    isRead: ['read', 'played'].includes(String(message?.status || '').toLowerCase()),
    rawMessage: message,
    ...getMediaDetails(payload, message?.messageType || message?.type),
  };
}

async function loadChatMessageMedia(message) {
  if (message.mediaUrl || message.mediaThumbnail || !message.rawMessage) return message;

  const businessId = getBusinessId();
  const sessions = await fetchWhatsAppSessions(businessId);
  const session = sessions.find((item) => item.status === 'connected' && item.instance_name);
  if (!session) return message;

  const response = await whatsappFetch(`/chat/getBase64FromMediaMessage/${encodeURIComponent(session.instance_name)}`, {
    method: 'POST',
    businessId,
    body: { message: message.rawMessage },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return message;

  const base64 = result.base64 || result.data?.base64;
  const mimetype = result.mimetype || result.data?.mimetype || 'image/jpeg';
  return base64 ? { ...message, mediaUrl: `data:${mimetype};base64,${base64}` } : message;
}

function getEvolutionMessageList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];

  for (const key of ['messages', 'data', 'records', 'items']) {
    const messages = getEvolutionMessageList(payload[key]);
    if (messages.length) return messages;
  }
  return [];
}

function getEvolutionChatList(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];

  for (const key of ['chats', 'data', 'records', 'items']) {
    const chats = getEvolutionChatList(payload[key]);
    if (chats.length) return chats;
  }
  return [];
}

function getChatPhone(chat) {
  const remoteJid = chat?.remoteJid || chat?.id || chat?.jid || chat?.key?.remoteJid || '';
  const phone = String(remoteJid).split('@')[0].replace(/\D/g, '');
  return phone || null;
}

const GENERIC_CHAT_NAMES = new Set(['voce', 'you', 'unknown', 'unknown contact', 'whatsapp user/no name']);

function normalizeContactName(name) {
  return String(name || '').trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').toLowerCase();
}

function isUsableContactName(name, businessName = '') {
  const normalizedName = normalizeContactName(name);
  return !!normalizedName
    && !GENERIC_CHAT_NAMES.has(normalizedName)
    && normalizedName !== normalizeContactName(businessName);
}

function getEvolutionChatName(chat, fallback, businessName = '') {
  const name = [chat?.name, chat?.pushName, chat?.profileName, chat?.profile_name, chat?.username, chat?.notify]
    .map((value) => String(value || '').trim())
    .find((value) => isUsableContactName(value, businessName) && normalizeContactName(value) !== normalizeContactName(fallback));
  return name || fallback || 'WhatsApp user/no name';
}

function normalizeEvolutionChat(chat, businessName = '') {
  const phone = getChatPhone(chat);
  const lastMessage = chat?.lastMessage || chat?.messages?.[0] || {};
  const normalizedLastMessage = normalizeEvolutionMessage(lastMessage);
  const lastSeen = chat?.conversationTimestamp || chat?.updatedAt || normalizedLastMessage.timestamp;
  const numericLastSeen = Number(lastSeen);
  const parsedLastSeen = new Date(numericLastSeen && numericLastSeen < 100000000000 ? numericLastSeen * 1000 : lastSeen);

  return normalizeLead({
    id: phone ? `evolution-${phone}` : null,
    name: getEvolutionChatName(chat, phone, businessName),
    phone,
    unread_count: Number(chat?.unreadCount || chat?.unreadMessages || 0),
    awaiting_business_reply: (lastMessage?.key?.fromMe ?? lastMessage?.fromMe) === false,
    last_seen: Number.isNaN(parsedLastSeen.getTime()) ? new Date().toISOString() : parsedLastSeen.toISOString(),
    context_summary: normalizedLastMessage.text,
    is_business_chat: true,
    read_receipt: normalizeReceiptStatus(chat?.lastMessage?.status),
  });
}

async function loadEvolutionChats(instanceName = null, businessName = '') {
  const businessId = getBusinessId();
  if (!businessId) throw new Error('No business selected.');

  let targetInstanceName = instanceName;
  if (!targetInstanceName) {
    const sessions = await fetchWhatsAppSessions(businessId);
    const session = sessions.find((item) => item.status === 'connected' && item.instance_name);
    targetInstanceName = session?.instance_name;
  }
  if (!targetInstanceName) throw new Error('No connected WhatsApp instance is available.');

  const response = await whatsappFetch(`/chat/findChats/${encodeURIComponent(targetInstanceName)}`, {
    method: 'POST',
    businessId,
    body: {},
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.message || result?.error || 'Could not load WhatsApp chats.');

  return getEvolutionChatList(result)
    .filter((chat) => {
      const remoteJid = String(chat?.remoteJid || chat?.id || chat?.jid || chat?.key?.remoteJid || '');
      return remoteJid.endsWith('@s.whatsapp.net') && !remoteJid.includes('-');
    })
    .map((chat) => normalizeEvolutionChat(chat, businessName))
    .filter((chat) => chat.phone);
}

async function syncEvolutionChats(existingLeads = [], instanceName = null, chatsOverride = null) {
  const businessId = getBusinessId();
  if (!businessId) throw new Error('No business selected.');

  let businessName = '';
  if (supabase) {
    const { data: business, error: businessError } = await supabase
      .from('businesses')
      .select('name')
      .eq('business_id', businessId)
      .maybeSingle();
    if (businessError) throw businessError;
    businessName = business?.name || '';
  }

  const chats = chatsOverride || await loadEvolutionChats(instanceName, businessName);
  const sessions = await fetchWhatsAppSessions(businessId);
  const targetSession = sessions.find((session) => session.instance_name === instanceName)
    || sessions.find((session) => session.status === 'connected' && session.instance_name);
  if (!targetSession?.id) throw new Error('The WhatsApp instance could not be matched to a saved session.');
  const uniqueChats = [...new Map(chats.map((chat) => [chat.phone, {
    ...chat,
    name: getEvolutionChatName(chat, chat.phone, businessName),
  }])).values()];
  if (!supabase) return { leads: uniqueChats, newConversations: uniqueChats.length };

  const { data: storedContacts, error: contactsError } = await supabase
    .from('contacts')
    .select('id, phone, name')
    .eq('business_id', businessId);
  if (contactsError) throw contactsError;

  const contactByPhone = new Map((storedContacts || [])
    .map((contact) => [String(contact.phone || '').replace(/\D/g, ''), contact])
    .filter(([phone]) => phone));
  const localPhones = new Set(existingLeads.map((lead) => String(lead.phone || '').replace(/\D/g, '')).filter(Boolean));
  const newContactInputs = uniqueChats
    .filter((chat) => !contactByPhone.has(chat.phone))
    .map((chat) => ({ ...chat, name: getEvolutionChatName(chat, chat.phone, businessName) }));

  let createdLeads = [];
  if (newContactInputs.length) {
    const created = await createBulkLeads(newContactInputs);
    if (!created.ok) throw new Error(created.error || 'Could not save chats as leads.');
    createdLeads = created.leads;
    createdLeads.forEach((lead) => contactByPhone.set(String(lead.phone || '').replace(/\D/g, ''), lead));
  }

  await Promise.all(uniqueChats.map(async (chat) => {
    const contact = contactByPhone.get(chat.phone);
    const profileName = getEvolutionChatName(chat, chat.phone, businessName);
    if (!contact || isUsableContactName(contact.name, businessName) || contact.name === profileName) return;

    const { error } = await supabase
      .from('contacts')
      .update({ name: profileName })
      .eq('id', contact.id)
      .eq('business_id', businessId);
    if (error) throw error;
    contact.name = profileName;
  }));

  const contactsForChats = uniqueChats
    .map((chat) => contactByPhone.get(chat.phone))
    .filter(Boolean);
  const contactIds = [...new Set(contactsForChats.map((contact) => contact.id))];
  if (contactIds.length) {
    const { error: linksError } = await supabase
      .from('contact_whatsapp_sessions')
      .upsert(
        contactIds.map((contactId) => ({ contact_id: contactId, whatsapp_session_id: targetSession.id })),
        { onConflict: 'contact_id,whatsapp_session_id', ignoreDuplicates: true }
      );
    if (linksError) throw linksError;
  }
  let newConversations = 0;

  if (contactIds.length) {
    const { data: storedConversations, error: conversationsError } = await supabase
      .from('conversations')
      .select('id, contact_id')
      .eq('business_id', businessId)
      .in('contact_id', contactIds);
    if (conversationsError) throw conversationsError;

    const conversationContactIds = new Set((storedConversations || []).map((conversation) => conversation.contact_id));
    const conversationInputs = contactsForChats
      .filter((contact) => !conversationContactIds.has(contact.id))
      .map((contact) => ({ business_id: businessId, contact_id: contact.id, stage: 'new' }));

    if (conversationInputs.length) {
      const { error } = await supabase.from('conversations').insert(conversationInputs);
      if (error) throw error;
      newConversations = conversationInputs.length;
    }
  }

  return {
    leads: createdLeads
      .filter((lead) => !localPhones.has(String(lead.phone || '').replace(/\D/g, '')))
      .map((lead) => ({ ...lead, whatsappSessionIds: [targetSession.id] })),
    newConversations,
  };
}

async function syncAllEvolutionChats(existingLeads = []) {
  const businessId = getBusinessId();
  if (!businessId) throw new Error('No business selected.');

  const sessions = await fetchWhatsAppSessions(businessId);
  const connectedSessions = sessions.filter((session) => session.status === 'connected' && session.instance_name);
  if (!connectedSessions.length) throw new Error('No connected WhatsApp instance is available.');

  const importedLeads = [];
  let newConversations = 0;
  for (const session of connectedSessions) {
    const result = await syncEvolutionChats([...existingLeads, ...importedLeads], session.instance_name);
    importedLeads.push(...result.leads);
    newConversations += result.newConversations;
  }

  return { leads: importedLeads, newConversations };
}

async function loadPastChatMessages({ phone, instanceName = null }) {
  const businessId = getBusinessId();
  if (!businessId) throw new Error('No business selected.');
  if (!phone) throw new Error('This lead has no phone number.');

  let targetInstanceName = instanceName;
  if (!targetInstanceName) {
    const sessions = await fetchWhatsAppSessions(businessId);
    const session = sessions.find((item) => item.status === 'connected' && item.instance_name);
    targetInstanceName = session?.instance_name;
  }
  if (!targetInstanceName) throw new Error('No connected WhatsApp instance is available.');

  const remoteJid = `${phone.replace(/\D/g, '')}@s.whatsapp.net`;
  const pageSize = 100;
  const maxPages = 100;
  const messagesById = new Map();

  for (let page = 1; page <= maxPages; page += 1) {
    const response = await whatsappFetch(`/chat/findMessages/${encodeURIComponent(targetInstanceName)}`, {
      method: 'POST',
      businessId,
      body: {
        where: { key: { remoteJid } },
        page,
        offset: pageSize,
      },
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.message || result?.error || 'Could not load past WhatsApp messages.');

    const pageMessages = getEvolutionMessageList(result);
    const previousSize = messagesById.size;
    pageMessages.forEach((message) => {
      const normalized = normalizeEvolutionMessage(message);
      messagesById.set(normalized.id, normalized);
    });

    if (pageMessages.length < pageSize || messagesById.size === previousSize) break;
  }

  return [...messagesById.values()].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
}

async function loadEvolutionHistory({ instanceName }) {
  if (!instanceName) throw new Error('This WhatsApp connection has no Evolution instance.');

  const chats = await loadEvolutionChats(instanceName);
  await syncEvolutionChats([], instanceName, chats);

  const history = await Promise.all(chats.map(async (chat) => ({
    phone: chat.phone,
    messages: await loadPastChatMessages({ phone: chat.phone, instanceName }),
  })));

  return {
    chatCount: history.length,
    messageCount: history.reduce((total, item) => total + item.messages.length, 0),
  };
}

async function approveFollowUpDraft(leadId, draft) {
  if (!supabase) return { ok: false };

  try {
    // The newest message waiting for this lead's owner. Approving it is the same change the follow-up engine makes:
    // ready to send, with the final text and the business's WhatsApp channel.
    const { data: waiting, error: findError } = await supabase
      .from('follow_up_queue')
      .select('id, business_id')
      .eq('contact_id', leadId)
      .eq('approval_status', 'awaiting_approval')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (findError) throw findError;
    if (!waiting) return { ok: false, error: 'nothing_waiting' };

    const { data: business } = await supabase.from('businesses').select('whatsapp_channel').eq('business_id', waiting.business_id).maybeSingle();
    const { error } = await supabase
      .from('follow_up_queue')
      .update({
        status: 'ready_to_send',
        approval_status: 'approved',
        channel: business?.whatsapp_channel ?? null,
        final_message: draft,
        draft_message: draft,
      })
      .eq('id', waiting.id)
      .eq('approval_status', 'awaiting_approval');

    if (error) throw error;
    return { ok: true };
  } catch (error) {
    console.error('[leadsService] approveFollowUpDraft failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function sendConsentMessage(leadId, message) {
  if (!supabase) return { ok: true };

  try {
    const { error } = await supabase
      .from('contacts')
      .update({
        consent_message_sent_at: new Date().toISOString(),
      })
      .eq('id', leadId);

    if (error) throw error;
    return { ok: true, message };
  } catch (error) {
    console.error('[leadsService] sendConsentMessage failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function createLead(leadInput = {}) {
  if (!supabase) return { ok: false, error: 'Supabase client is not initialized.' };

  const businessId = getBusinessId();
  if (!businessId) return { ok: false, error: 'No business id found for this account.' };

  const payload = {
    business_id: businessId,
    name: (leadInput.name || '').trim() || 'New Lead',
    phone: (leadInput.phone || '').trim() || '+254',
    lead_state: leadInput.lead_state || 'new',
    lead_quality: leadInput.lead_quality || 'warm',
    lead_type: leadInput.lead_type || 'business',
    is_ad_lead: false,
  };

  try {
    // A number the business already has is reused, not added twice.
    const [data] = await findOrCreateContacts(businessId, [payload]);
    if (!data) throw new Error('Could not save this lead.');

    return { ok: true, lead: normalizeLead(data) };
  } catch (error) {
    console.error('[leadsService] createLead failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function createBulkLeads(leadInputs = []) {
  if (!supabase) return { ok: false, error: 'Supabase client is not initialized.' };

  const businessId = getBusinessId();
  if (!businessId) return { ok: false, error: 'No business id found for this account.' };

  const payload = (leadInputs || [])
    .filter(Boolean)
    .map((leadInput) => ({
      business_id: businessId,
      name: (leadInput.name || '').trim() || 'New Lead',
      phone: (leadInput.phone || '').trim() || '+254',
      lead_state: leadInput.lead_state || 'new',
      lead_quality: leadInput.lead_quality || 'warm',
      lead_type: leadInput.lead_type || 'business',
      is_ad_lead: false,
    }));

  if (!payload.length) return { ok: false, error: 'No valid leads to import.' };

  try {
    // Numbers the business already has are reused, and a number repeated in the file is added once.
    const data = await findOrCreateContacts(businessId, payload);

    return { ok: true, leads: (data || []).map(normalizeLead) };
  } catch (error) {
    console.error('[leadsService] createBulkLeads failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function updateLeadState(leadId, newState) {
  if (!supabase) return { ok: false };

  const validStates = ['new', 'engaged', 'warm', 'stalled', 'ghosted', 'won', 'lost', 'do_not_contact'];
  if (!validStates.includes(newState)) return { ok: false, error: 'invalid state' };

  try {
    const { error } = await supabase
      .from('contacts')
      .update({ lead_state: newState })
      .eq('id', leadId);

    if (error) throw error;
    return { ok: true };
  } catch (error) {
    console.error('[leadsService] updateLeadState failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function updateLead(leadId, { name, phone, lead_state: leadState, lead_type: leadType }) {
  if (!supabase) return { ok: true };
  const validStates = ['new', 'engaged', 'warm', 'stalled', 'ghosted', 'won', 'lost', 'do_not_contact'];
  if (leadState && !validStates.includes(leadState)) return { ok: false, error: 'invalid state' };

  try {
    const changes = {
      ...(name !== undefined ? { name: name.trim() } : {}),
      ...(phone !== undefined ? { phone: phone.trim() } : {}),
      ...(leadState !== undefined ? { lead_state: leadState } : {}),
      // A type the owner picks is final: stamping it as manual stops the analyser from re-labelling this chat later.
      ...(leadType !== undefined ? {
        lead_type: leadType,
        lead_type_source: 'manual',
        lead_type_reason: 'Set by the business owner',
        lead_type_confidence: 1,
        lead_type_classified_at: new Date().toISOString(),
      } : {}),
    };
    const { error } = await supabase
      .from('contacts')
      .update(changes)
      .eq('id', leadId);
    if (error) throw error;
    return { ok: true };
  } catch (error) {
    console.error('[leadsService] updateLead failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function deleteLead(leadId) {
  if (!supabase) return { ok: true };

  try {
    for (const table of ['messages', 'conversations', 'follow_up_queue']) {
      const { error } = await supabase.from(table).delete().eq('contact_id', leadId);
      if (error) throw error;
    }
    const { error } = await supabase.from('contacts').delete().eq('id', leadId);
    if (error) throw error;
    return { ok: true };
  } catch (error) {
    console.error('[leadsService] deleteLead failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function analyzeLead(leadId, businessId) {
  return analyzeContacts([leadId], businessId);
}

async function analyzeContacts(contactIds = [], businessId) {
  if (!supabase) return { ok: true, running: false };

  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error('You must be signed in to analyse contacts.');
    const selectedBusinessId = getBusinessId(businessId);
    if (!selectedBusinessId) throw new Error('No business selected for contact analysis.');

    const normalizedContactIds = [...new Set((contactIds || []).filter((contactId) => Number.isInteger(Number(contactId))).map(Number))];
    const response = await fetch(`${BACKEND_API_URL}/analysis/start`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
        ...scopeHeaders(selectedBusinessId),
      },
      body: JSON.stringify({ businessId: selectedBusinessId, contactIds: normalizedContactIds }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.message || result.error || 'Could not analyse contacts.');
    return { ok: true, ...result };
  } catch (error) {
    console.error('[leadsService] analyzeContacts failed:', error.message);
    return { ok: false, error: error.message };
  }
}

async function markAsBought(leadId, { products = [], dealValue = 0, closedBy = 'human' }) {
  if (!supabase) {
    // Mock: just return success in dev
    return { ok: true };
  }

  try {
    const productTitle = products.map((p) => p.title).join(', ') || 'Products';

    const { error } = await supabase
      .from('contacts')
      .update({
        lead_state: 'won',
        product_sold: productTitle,
        deal_value: dealValue,
        purchase_date: new Date().toISOString(),
        purchase_closed_by: closedBy, // 'ai' or 'human'
      })
      .eq('id', leadId);

    if (error) throw error;
    return { ok: true };
  } catch (error) {
    console.error('[leadsService] markAsBought failed:', error.message);
    return { ok: false, error: error.message };
  }
}

function getPriorityTabCounts(leads) {
  const counts = {};
  for (const [tabId, tab] of Object.entries(PRIORITY_TABS)) {
    counts[tabId] = leads.filter(tab.filter).length;
  }
  return counts;
}

function getPriorityTabLeads(leads, tabId) {
  const tab = PRIORITY_TABS[tabId];
  if (!tab) return leads;
  return [...leads].filter(tab.filter).sort(tab.sort);
}


// ── Leads one page at a time ─────────────────────────────────────────────────────────────────────────────────────────
// The screen asks the database for 50 leads at a time (already searched, filtered and sorted) plus a small set of counts,
// instead of downloading every lead and sorting them in the browser. The functions live in
// supabase/migrations/20261128000000_lazy_loading_functions.sql. Until that file has been run the calls below return
// null and the Leads screen keeps using the older load-everything path, so nothing breaks in between.
export const LEAD_PAGE_SIZE = 50;
let pagingAvailable = null; // null = not tried yet, true / false afterwards

function isMissingFunction(error) {
  const text = `${error?.code || ''} ${error?.message || ''}`;
  return /PGRST202|42883|could not find the function/i.test(text);
}

async function callLeadFunction(name, args) {
  if (!supabase) return null;
  if (pagingAvailable === false) return null;
  const { data, error } = await supabase.rpc(name, args);
  if (error) {
    if (isMissingFunction(error)) {
      pagingAvailable = false;
      console.info(`[leadsService] ${name} is not installed yet, using the full-list path.`);
      return null;
    }
    throw error;
  }
  pagingAvailable = true;
  return data;
}

function leadQueryArgs(businessId, query = {}) {
  return {
    p_business_id: businessId,
    p_view: query.view || 'all',
    p_type: query.type || 'all',
    p_ad_key: query.adKey && query.adKey !== 'all' ? query.adKey : null,
    p_session_id: query.sessionId && query.sessionId !== 'all' ? query.sessionId : null,
    p_search: query.search?.trim() ? query.search.trim() : null,
  };
}

function normalizePagedLead(row) {
  const lead = normalizeLead({ ...row, whatsapp_session_ids: row.whatsapp_session_ids });
  return {
    ...lead,
    campaign_response: row.campaign_response || null,
    campaignEnrollment: row.enrollment ? { lastMessage: null, lastSentAt: null, ...row.enrollment } : null,
    // The summary rows leave out the long AI notes; they are fetched when the lead is opened (fetchLeadDetails).
    detailsLoaded: false,
  };
}

// One page of leads for the current search / filter. Returns { leads, total } or null when the database functions
// are not installed yet.
async function fetchLeadPage(businessId, query, { limit = LEAD_PAGE_SIZE, offset = 0 } = {}) {
  const id = getBusinessId(businessId);
  if (!id) return null;
  const data = await callLeadFunction('lead_list_page', { ...leadQueryArgs(id, query), p_limit: limit, p_offset: offset });
  if (!data) return null;
  return { leads: (data.rows || []).map(normalizePagedLead), total: Number(data.total) || 0 };
}

// The ids of everything the filter matches (for "select all"), at most 5000.
async function fetchLeadIds(businessId, query) {
  const id = getBusinessId(businessId);
  if (!id) return null;
  const data = await callLeadFunction('lead_list_page', { ...leadQueryArgs(id, query), p_ids_only: true });
  return data ? (data.ids || []) : null;
}

// Numbers for the filter chips, the ad picker and the WhatsApp-number tabs: one small request.
async function fetchLeadCounts(businessId) {
  const id = getBusinessId(businessId);
  if (!id) return null;
  const data = await callLeadFunction('lead_list_counts', { p_business_id: id });
  if (!data) return null;
  const { sessions = {}, ads = [], ...counts } = data;
  return { counts, sessionCounts: sessions, adOptions: ads };
}

// The long AI notes for one lead (why they score what they do, what they care about, next step). Loaded only when
// somebody opens that lead.
const LEAD_DETAIL_KEYS = ['context_summary', 'lead_summary', 'intent_evidence', 'psychology', 'vibe_check', 'next_action_plan', 'cart_state',
  'trust_markers', 'competitor_mentions', 'objection_tags', 'pre_purchase_questions', 'ad_body', 'added_date'];

async function fetchLeadDetails(leadId, businessId) {
  if (!supabase || !leadId) return null;
  const id = getBusinessId(businessId);
  // One database call for the notes and everything else the opened lead shows (the activity panel shares it).
  const bundle = id ? await fetchLeadOpenBundle(id, leadId).catch(() => null) : null;
  let summary; let contact; let enrollment;
  if (bundle) {
    summary = { data: bundle.summary || {} };
    contact = { data: bundle.contact || {} };
    const active = (bundle.enrollments || []).find((row) => ['pending', 'active'].includes(row.status));
    const campaign = active && (bundle.campaigns || []).find((row) => row.campaign_id === active.campaign_id);
    enrollment = campaign ? {
      campaignId: campaign.campaign_id,
      campaignName: campaign.name,
      status: active.status,
      currentStep: active.current_step ?? 0,
      lastMessage: bundle.last_sent?.final_message || null,
      lastSentAt: bundle.last_sent?.processed_at || null,
    } : null;
  } else {
    [summary, contact, enrollment] = await Promise.all([
      supabase.from('v_lead_summary')
        .select('id, context_summary, ad_body, psychology, vibe_check, next_action_plan, cart_state, trust_markers, competitor_mentions, objection_tags, pre_purchase_questions')
        .eq('id', leadId).maybeSingle(),
      supabase.from('contacts').select('id, added_date, intent_evidence, lead_summary').eq('id', leadId).maybeSingle(),
      id ? fetchLeadCampaignEnrollment(id, leadId).catch(() => null) : Promise.resolve(null),
    ]);
    if (summary.error) throw summary.error;
    if (contact.error) throw contact.error;
  }
  const merged = normalizeLead({ ...(summary.data || {}), ...(contact.data || {}) });
  const patch = { detailsLoaded: true };
  for (const key of LEAD_DETAIL_KEYS) patch[key] = merged[key];
  if (enrollment) patch.campaignEnrollment = enrollment;
  return patch;
}

// One whole lead (summary columns), for opening a lead that is not on the loaded page: a link from Home, a lead found
// through the chat, or one that a filter change just scrolled out of view.
async function fetchLeadById(leadId) {
  if (!supabase || !leadId) return null;
  const { data, error } = await supabase.from('v_lead_summary').select(LEAD_SUMMARY_COLUMNS).eq('id', leadId).maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const { data: extra } = await supabase.from('contacts')
    .select('id, created_at, added_date, social_username, wa_business_profile, intent_evidence, lead_summary, last_inbound_at, last_outbound_at, presence_status, presence_updated_at, awaiting_reply')
    .eq('id', leadId).maybeSingle();
  const { data: sessions } = await supabase.from('contact_whatsapp_sessions').select('whatsapp_session_id').eq('contact_id', leadId);
  const lead = normalizeLead({ ...data, ...(extra || {}), awaiting_business_reply: extra?.awaiting_reply === true, whatsapp_session_ids: (sessions || []).map((row) => row.whatsapp_session_id) });
  return { ...lead, campaign_response: null, campaignEnrollment: null, detailsLoaded: true };
}

// Leads with a follow-up waiting for approval (the "to approve" drawer): a handful, so they are asked for by name.
async function fetchLeadsAwaitingApproval(businessId) {
  const id = getBusinessId(businessId);
  if (!supabase || !id) return [];
  const { data, error } = await supabase.from('v_lead_summary').select(LEAD_SUMMARY_COLUMNS)
    .eq('business_id', id).eq('followup_pending_approval', true).limit(200);
  if (error) throw error;
  return (data || []).map((row) => ({ ...normalizeLead(row), campaign_response: null, campaignEnrollment: null, detailsLoaded: false }));
}

// Every phone number the business already has, so "Sync chats" does not add anyone twice. Only the phone column,
// and only when somebody presses Sync.
async function fetchLeadPhones(businessId) {
  const id = getBusinessId(businessId);
  if (!supabase || !id) return [];
  const rows = await fetchAllPages(() => supabase.from('contacts').select('id, phone').eq('business_id', id).order('id', { ascending: true }));
  return rows.map((row) => ({ id: row.id, phone: row.phone }));
}

export const leadsService = {
  PRIORITY_TABS,
  hasLiveData,
  getBusinessId,
  createLead,
  createBulkLeads,
  fetchLiveLeads,
  fetchLeadPage,
  fetchLeadIds,
  fetchLeadCounts,
  fetchLeadDetails,
  fetchLeadById,
  fetchLeadsAwaitingApproval,
  fetchLeadPhones,
  LEAD_PAGE_SIZE,
  isPagingAvailable: () => pagingAvailable,
  fetchLeadExportRows,
  fetchChatTranscript,
  subscribeToLeadData,
  subscribeToChatMessages,
  markChatMessagesRead,
  sendChatMessage,
  syncEvolutionChats,
  syncAllEvolutionChats,
  loadEvolutionHistory,
  loadPastChatMessages,
  loadChatMessageMedia,
  approveFollowUpDraft,
  sendConsentMessage,
  updateLeadState,
  updateLead,
  deleteLead,
  analyzeLead,
  analyzeContacts,
  markAsBought,
  getPriorityTabCounts,
  getPriorityTabLeads,
  _mapLead: normalizeLead,
};

if (typeof window !== 'undefined') {
  window.leadsService = leadsService;
}

export default leadsService;

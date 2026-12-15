import { supabase } from '../lib/supabase';
import { fetchAnalyticsDashboard } from './overviewRollups';

// ─────────────────────────────────────────────────────────────────────────
// Real, live analyticsService.js — replaces the mockDashboardData stub.
// Every field below is computed from actual Supabase tables/views,
// confirmed against the real schema (v_lead_summary, v_ad_leaderboard,
// messages, follow_up_queue, conversions, sentiment_snapshots).
//
// Two fields have flagged TODOs where the real data contract wasn't
// confirmed — see inline comments. They fail safe (empty/zero), not fake.
// ─────────────────────────────────────────────────────────────────────────

const OBJECTION_COLORS = {
  price: '#ef4444',
  not_ready: '#f59e0b',
  found_elsewhere: '#3b82f6',
  needs_more_info: '#94a3b8',
  trust_concerns: '#8b5cf6',
  size_availability: '#ec4899',
};

function labelize(s) {
  return (s || '').replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function reportMetricError(metric, error) {
  console.error(`[analyticsService] ${metric} did not load live data:`, error);
}

// ── Funnel + state breakdown + demand + market intelligence, all sourced
// from one v_lead_summary fetch (cheapest way to get everything that lives
// per-lead without re-querying the same view five times) ──────────────────
async function getLeadBasedMetrics(businessId) {
  const { data: leads, error } = await supabase
    .from('v_lead_summary')
    .select(
      'id, lead_state, lead_type, unread_count, product_interests, sent_voice_note, sent_media, sent_reaction, intent_score, objection_tags, competitor_mentions, pre_purchase_questions, read_receipt, follow_up_opted_in, consent_message_sent_at'
    )
    .eq('business_id', businessId);

  if (error || !leads) {
    reportMetricError('lead metrics', error || new Error('No rows returned'));
    return null;
  }

  const business = leads.filter((l) => l.lead_type === 'business');
  const total = leads.length;

  // ── Funnel: Total / Business / Showed interest / Converted.
  // "Replied" gets filled in later once we know which contacts actually
  // sent an inbound message (see getRepliedContactIds below) — funnel[2]
  // is patched in from the caller.
  const showedInterest = business.filter((l) => (l.product_interests || []).length > 0).length;

  // ── State breakdown ──
  const stateCounts = {};
  for (const l of business) {
    stateCounts[l.lead_state] = (stateCounts[l.lead_state] || 0) + 1;
  }
  const stateBreakdown = Object.entries(stateCounts).map(([label, count]) => ({ label: labelize(label), count }));

  // ── Product demand + combos ──
  const demandCounts = {};
  const comboCounts = {};
  for (const l of business) {
    const interests = [...new Set(l.product_interests || [])];
    for (const p of interests) demandCounts[p] = (demandCounts[p] || 0) + 1;
    for (let i = 0; i < interests.length; i++) {
      for (let j = i + 1; j < interests.length; j++) {
        const key = [interests[i], interests[j]].sort().join('|||');
        comboCounts[key] = (comboCounts[key] || 0) + 1;
      }
    }
  }
  const productDemand = Object.entries(demandCounts)
    .map(([label, count]) => ({ label: labelize(label), count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 8);
  const productCombos = Object.entries(comboCounts)
    .map(([key, count]) => { const [a, b] = key.split('|||'); return { a: labelize(a), b: labelize(b), count }; })
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);

  // ── Market intelligence: objections, competitors, questions ──
  const objectionCounts = {};
  const competitorCounts = {};
  const questionCounts = {};
  for (const l of business) {
    for (const tag of l.objection_tags || []) objectionCounts[tag] = (objectionCounts[tag] || 0) + 1;
    for (const name of l.competitor_mentions || []) competitorCounts[name] = (competitorCounts[name] || 0) + 1;
    for (const q of l.pre_purchase_questions || []) {
      const key = q.trim().toLowerCase();
      if (!key) continue;
      questionCounts[key] = questionCounts[key] || { question: q.trim(), count: 0 };
      questionCounts[key].count++;
    }
  }
  const totalObjections = Object.values(objectionCounts).reduce((a, b) => a + b, 0);
  const objections = Object.entries(objectionCounts)
    .map(([label, count]) => ({
      label: labelize(label),
      count,
      pct: totalObjections ? Math.round((count / totalObjections) * 100) : 0,
      color: OBJECTION_COLORS[label] || '#94a3b8',
    }))
    .sort((a, b) => b.count - a.count);
  const competitorMentions = Object.entries(competitorCounts)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  const questionList = Object.values(questionCounts).sort((a, b) => b.count - a.count).slice(0, 8);
  const maxQ = questionList[0]?.count || 1;
  const topQuestions = questionList.map((q) => ({ ...q, pct: Math.round((q.count / maxQ) * 100) }));

  // ── Health signals sourced straight from v_lead_summary ──
  const readReceiptCounts = { sent: 0, delivered: 0, read: 0, replied: 0 };
  for (const l of business) {
    if (readReceiptCounts[l.read_receipt] !== undefined) readReceiptCounts[l.read_receipt]++;
  }
  const voiceNoteLeads = business.filter((l) => l.sent_voice_note).length;
  const mediaLeads = business.filter((l) => l.sent_media).length;
  const reactionCount = business.filter((l) => l.sent_reaction).length;
  const askedConsent = business.filter((l) => l.consent_message_sent_at).length;
  const optedIn = business.filter((l) => l.consent_message_sent_at && l.follow_up_opted_in).length;
  const consentAcceptRate = askedConsent ? Math.round((optedIn / askedConsent) * 100) : 0;
  const openUnread = business.filter((l) => l.unread_count > 0).length;
  const goneCold = business.filter((l) => ['stalled', 'ghosted'].includes(l.lead_state)).length;
  const pctGoneCold = business.length ? Math.round((goneCold / business.length) * 100) : 0;

  return {
    total, business, showedInterest, stateBreakdown, productDemand, productCombos,
    topQuestions, objections, competitorMentions, readReceiptCounts,
    voiceNoteLeads, mediaLeads, reactionCount, consentAcceptRate, openUnread, pctGoneCold,
  };
}

// ── Which business-lead contacts have ever sent an inbound message —
// this is the ground truth for "Replied" (funnel) and "never replied"
// (Health), computed once and reused for both instead of two separate
// heavy queries. ──────────────────────────────────────────────────────────
async function getRepliedContactIds(businessId, businessContactIds) {
  if (!businessContactIds.length) return new Set();
  const { data, error } = await supabase
    .from('messages')
    .select('contact_id')
    .eq('business_id', businessId)
    .eq('direction', 'in')
    .in('contact_id', businessContactIds);

  if (error || !data) {
    reportMetricError('replied contacts', error || new Error('No rows returned'));
    return new Set();
  }
  return new Set(data.map((m) => m.contact_id));
}

// ── Weekly new-lead trend, from each contact's earliest message.
// TODO: if `contacts.created_at` is confirmed to exist, switch to a direct
// aggregate on that column instead — this in-memory bucketing works fine
// at pilot scale but won't scale past a few thousand messages cleanly. ────
async function getWeeklyTrend(businessId, weeks = 8) {
  const since = new Date();
  since.setDate(since.getDate() - weeks * 7);

  const { data, error } = await supabase
    .from('messages')
    .select('contact_id, created_at')
    .eq('business_id', businessId)
    .gte('created_at', since.toISOString())
    .order('created_at', { ascending: true });

  if (error || !data) {
    reportMetricError('weekly trend', error || new Error('No rows returned'));
    return [];
  }

  const firstTouch = {};
  for (const m of data) {
    if (!firstTouch[m.contact_id]) firstTouch[m.contact_id] = m.created_at;
  }

  const buckets = Array.from({ length: weeks }, () => 0);
  for (const ts of Object.values(firstTouch)) {
    const idx = Math.floor((new Date(ts) - since) / (7 * 24 * 3600 * 1000));
    if (idx >= 0 && idx < weeks) buckets[idx]++;
  }
  return buckets.map((count, i) => ({ week: `W${i + 1}`, new: count }));
}

// ── Sentiment trend from the sentiment_snapshots log table ────────────────
async function getSentimentTrend(businessId, weeks = 8) {
  const since = new Date();
  since.setDate(since.getDate() - weeks * 7);

  const { data, error } = await supabase
    .from('sentiment_snapshots')
    .select('sentiment_score, created_at')
    .eq('business_id', businessId)
    .gte('created_at', since.toISOString())
    .order('created_at', { ascending: true });

  if (error || !data?.length) {
    if (error) reportMetricError('sentiment trend', error);
    return [];
  }

  const buckets = {};
  for (const s of data) {
    const idx = Math.floor((new Date(s.created_at) - since) / (7 * 24 * 3600 * 1000));
    buckets[idx] = buckets[idx] || [];
    buckets[idx].push(s.sentiment_score);
  }
  return Object.keys(buckets)
    .sort((a, b) => Number(a) - Number(b))
    .map((idx, i) => {
      const scores = buckets[idx];
      const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
      return { week: `W${i + 1}`, score: (avg + 1) / 2 }; // normalize -1..1 -> 0..1
    });
}

// ── Message activity by weekday/hour + intent peak hour/day ────────────────
async function getTimingMetrics(businessId, intentByContact) {
  const { data, error } = await supabase
    .from('messages')
    .select('contact_id, created_at')
    .eq('business_id', businessId)
    .eq('direction', 'in');

  if (error || !data) {
    reportMetricError('timing metrics', error || new Error('No rows returned'));
    return { activityByDay: Array.from({ length: 7 }, () => Array(24).fill(0)), intentPeakHour: null, intentPeakDay: null };
  }

  const grid = Array.from({ length: 7 }, () => Array(24).fill(0));
  const hourWeights = Array(24).fill(0);
  const dayWeights = Array(7).fill(0);
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  for (const m of data) {
    const d = new Date(m.created_at);
    const jsDay = d.getDay(); // 0=Sun..6=Sat
    const row = jsDay === 0 ? 6 : jsDay - 1; // convert to Mon..Sun row index
    const hour = d.getHours();
    grid[row][hour]++;

    const score = intentByContact[m.contact_id];
    if (score >= 70) {
      hourWeights[hour]++;
      dayWeights[jsDay]++;
    }
  }

  const peakHour = hourWeights.some((v) => v > 0) ? hourWeights.indexOf(Math.max(...hourWeights)) : null;
  const peakDayIdx = dayWeights.some((v) => v > 0) ? dayWeights.indexOf(Math.max(...dayWeights)) : null;

  return { activityByDay: grid, intentPeakHour: peakHour, intentPeakDay: peakDayIdx !== null ? DOW[peakDayIdx] : null };
}

// ── Lead response time distribution: time from business's first outbound
// message to that contact's first reply after it. ─────────────────────────
async function getResponseDistribution(businessId) {
  const { data, error } = await supabase.rpc('get_message_response_distribution', {
    p_business_id: businessId,
  });

  if (error || !data) {
    reportMetricError('response distribution', error || new Error('No rows returned'));
    return [];
  }

  return {
    dist: data.map(({ bucket, count }) => ({ bucket, count: Number(count) })),
    avgReplyTimeMin: data[0]?.avg_reply_time_min == null ? null : Number(data[0].avg_reply_time_min),
  };
}

// ── Ad leaderboard, straight off v_ad_leaderboard ──────────────────────────
async function getAdLeaderboard(businessId) {
  const { data, error } = await supabase
    .from('v_ad_leaderboard')
    .select('*')
    .eq('business_id', businessId)
    .order('quality_score', { ascending: false });

  if (error || !data) {
    reportMetricError('ad leaderboard', error || new Error('No rows returned'));
    return [];
  }

  return data.map((a) => ({
    ad_id: a.ad_id,
    platform: a.ad_platform,
    headline: a.ad_headline,
    body: a.ad_body_preview,
    thumbnail: a.ad_thumbnail_url,
    lead_count: a.lead_count,
    reply_count: a.reply_count,
    product_interest_count: a.product_interest_count,
    conversion_count: a.conversion_count,
    quality_score: a.quality_score,
    cycle_days_avg: a.cycle_days_avg,
  }));
}

// ── Delivery failures + AI vs human closes ─────────────────────────────────
async function getDeliveryFailures(businessId) {
  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('business_id', businessId)
    .eq('direction', 'out')
    .eq('status', 'ERROR');
  if (error) {
    reportMetricError('delivery failures', error);
    return 0;
  }
  return count || 0;
}

async function getHumanVsAiClose(businessId) {
  const { data, error } = await supabase.from('conversions').select('closed_by').eq('business_id', businessId);
  if (error || !data) {
    reportMetricError('AI versus human closes', error || new Error('No rows returned'));
    return { ai: 0, human: 0 };
  }
  return {
    ai: data.filter((c) => c.closed_by === 'ai').length,
    human: data.filter((c) => c.closed_by === 'human').length,
  };
}

async function getConvertedContactCount(businessId) {
  const { data, error } = await supabase.from('conversions').select('contact_id').eq('business_id', businessId);
  if (error || !data) {
    reportMetricError('converted contacts', error || new Error('No rows returned'));
    return 0;
  }
  return new Set(data.map((c) => c.contact_id)).size;
}

// ── Follow-up step performance.
// TODO: follow_up_queue's real `status` value vocabulary was never
// confirmed (asked for `SELECT status, count(*) FROM follow_up_queue
// GROUP BY status` earlier, no result seen yet). Until confirmed, this
// only reports real, safe data — how many follow-ups were queued per
// step — and leaves replies/conversions at 0 rather than guessing string
// literals that might not match and would silently misreport. ────────────
async function getFollowupStepPerformance(businessId) {
  const { data, error } = await supabase
    .from('follow_up_queue')
    .select('follow_up_number, touchpoint_type, status')
    .eq('business_id', businessId);

  if (error || !data) {
    reportMetricError('follow-up performance', error || new Error('No rows returned'));
    return [];
  }

  const counts = {};
  for (const row of data) {
    const step = Number(row.follow_up_number);
    if (!Number.isFinite(step) || step < 1) continue;   // rows with no step number would show as "Step null"
    counts[step] = counts[step] || { step, name: labelize(row.touchpoint_type) || `Step ${step}`, replies: 0, conversions: 0, queued: 0 };
    counts[step].queued++;
  }
  return Object.values(counts).sort((a, b) => a.step - b.step);
}

// ── The same figures, counted by the database (analytics_dashboard) instead of downloading every lead and message.
// Only the small, already-compact sources (response times, ad leaderboard) are still read separately.
function shapeFromDatabase(n, responseData, adLeaderboard) {
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const business = Number(n.business) || 0;
  const totalObjections = (n.objections || []).reduce((sum, o) => sum + Number(o.count), 0);
  const maxQ = Number(n.questions?.[0]?.count) || 1;
  const activityByDay = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const cell of n.grid || []) activityByDay[cell.row][cell.hour] = Number(cell.count);
  const askedConsent = Number(n.askedConsent) || 0;
  return {
    funnel: [
      { stage: 'Total contacts', count: Number(n.total) },
      { stage: 'Business leads', count: business },
      { stage: 'Replied', count: Number(n.replied) },
      { stage: 'Showed interest', count: Number(n.showedInterest) },
      { stage: 'Converted', count: Number(n.converted) },
    ],
    weeklyTrend: n.weeklyTrend || [],
    stateBreakdown: (n.states || []).map((row) => ({ label: labelize(String(row.state)), count: Number(row.count) })),
    topQuestions: (n.questions || []).map((q) => ({ question: q.question, count: Number(q.count), pct: Math.round((Number(q.count) / maxQ) * 100) })),
    competitorMentions: (n.competitors || []).map((c) => ({ name: c.name, count: Number(c.count) })),
    objections: (n.objections || []).map((o) => ({
      label: labelize(o.label), count: Number(o.count),
      pct: totalObjections ? Math.round((Number(o.count) / totalObjections) * 100) : 0,
      color: OBJECTION_COLORS[o.label] || '#94a3b8',
    })),
    sentimentTrend: (n.sentiment || []).map((row, i) => ({ week: `W${i + 1}`, score: Number(row.score) })),
    adLeaderboard,
    productDemand: (n.demand || []).map((d) => ({ label: labelize(d.label), count: Number(d.count) })),
    productCombos: (n.combos || []).map((c) => ({ a: labelize(c.a), b: labelize(c.b), count: Number(c.count) })),
    activityByDay,
    intentPeakHour: n.peakHour ?? null,
    intentPeakDay: n.peakDay == null ? null : DOW[n.peakDay],
    leadResponseDist: responseData?.dist || [],
    convHealth: {
      avg_reply_time_min: responseData?.avgReplyTimeMin ?? null,
      open_unread: Number(n.openUnread) || 0,
      pct_ai_managed: null, // TODO: needs conversations.ai_enabled joined per business lead — not wired yet
      pct_gone_cold: business ? Math.round((Number(n.goneCold) / business) * 100) : 0,
      pct_never_replied: business ? Math.round(((business - Number(n.replied)) / business) * 100) : 0,
      opt_out_count: Number(n.optOut) || 0,
    },
    readReceipts: n.readReceipts,
    deliveryFailures: Number(n.deliveryFailures) || 0,
    humanVsAiClose: { ai: Number(n.closes?.ai) || 0, human: Number(n.closes?.human) || 0 },
    followupStepConversion: (n.steps || []).map((row) => ({ step: Number(row.step), name: labelize(row.touchpoint_type) || `Step ${row.step}`, replies: 0, conversions: 0, queued: Number(row.queued) })),
    voiceNoteLeads: Number(n.voiceNoteLeads) || 0,
    mediaLeads: Number(n.mediaLeads) || 0,
    reactionCount: Number(n.reactionCount) || 0,
    consentAcceptRate: askedConsent ? Math.round((Number(n.optedIn) / askedConsent) * 100) : 0,
  };
}

async function getDashboardFromDatabase(businessId) {
  const timezone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { return 'UTC'; } })();
  // All three at once: the two small extras used to wait for the main count to finish first.
  const [counted, responseData, adLeaderboard] = await Promise.all([
    fetchAnalyticsDashboard(businessId, timezone),
    getResponseDistribution(businessId).catch(() => undefined),
    getAdLeaderboard(businessId).catch(() => []),
  ]);
  if (!counted) return null;
  return shapeFromDatabase(counted, responseData, adLeaderboard);
}

// ─────────────────────────────────────────────────────────────────────────
export const getDashboardMetrics = async (businessId) => {
  if (!supabase) {
    console.error('[analyticsService] Live analytics unavailable: configure VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.');
    return null;
  }

  try {
    const fromDatabase = await getDashboardFromDatabase(businessId).catch((error) => { reportMetricError('database summary', error); return null; });
    if (fromDatabase) return fromDatabase;

    const leadMetrics = await getLeadBasedMetrics(businessId);
    if (!leadMetrics) return null;

    const businessContactIds = leadMetrics.business.map((l) => l.id);
    const repliedIds = await getRepliedContactIds(businessId, businessContactIds);
    const convertedCount = await getConvertedContactCount(businessId);

    const intentByContact = {};
    for (const l of leadMetrics.business) intentByContact[l.id] = l.intent_score;

    const metricNames = ['weeklyTrend', 'sentimentTrend', 'timing', 'responseData', 'adLeaderboard', 'deliveryFailures', 'humanVsAiClose', 'followupStepConversion'];
    const metricPromises = [
      getWeeklyTrend(businessId),
      getSentimentTrend(businessId),
      getTimingMetrics(businessId, intentByContact),
      getResponseDistribution(businessId),
      getAdLeaderboard(businessId),
      getDeliveryFailures(businessId),
      getHumanVsAiClose(businessId),
      getFollowupStepPerformance(businessId),
    ];
    const metricResults = await Promise.all(metricPromises.map((promise, index) => promise.catch((error) => {
      console.error(`[analyticsService] ${metricNames[index]} failed; this section may be incomplete:`, error);
      return undefined;
    })));
    const [weeklyTrend, sentimentTrend, timing, responseData, adLeaderboard, deliveryFailures, humanVsAiClose, followupStepConversion] = metricResults;

    for (const [index, result] of metricResults.entries()) {
      if (result === undefined) console.warn(`[analyticsService] No live data returned for ${metricNames[index]}.`);
    }

    const funnel = [
      { stage: 'Total contacts', count: leadMetrics.total },
      { stage: 'Business leads', count: leadMetrics.business.length },
      { stage: 'Replied', count: repliedIds.size },
      { stage: 'Showed interest', count: leadMetrics.showedInterest },
      { stage: 'Converted', count: convertedCount },
    ];

    const neverReplied = leadMetrics.business.length
      ? Math.round(((leadMetrics.business.length - repliedIds.size) / leadMetrics.business.length) * 100)
      : 0;

    const optOutCount = leadMetrics.business.filter((l) => l.follow_up_opted_in === false && l.consent_message_sent_at).length;

    return {
      funnel,
      weeklyTrend,
      stateBreakdown: leadMetrics.stateBreakdown,
      topQuestions: leadMetrics.topQuestions,
      competitorMentions: leadMetrics.competitorMentions,
      objections: leadMetrics.objections,
      sentimentTrend,
      adLeaderboard,
      productDemand: leadMetrics.productDemand,
      productCombos: leadMetrics.productCombos,
      activityByDay: timing?.activityByDay || [],
      intentPeakHour: timing?.intentPeakHour ?? null,
      intentPeakDay: timing?.intentPeakDay ?? null,
      leadResponseDist: responseData?.dist || [],
      convHealth: {
        avg_reply_time_min: responseData?.avgReplyTimeMin ?? null,
        open_unread: leadMetrics.openUnread,
        pct_ai_managed: null, // TODO: needs conversations.ai_enabled joined per business lead — not wired yet
        pct_gone_cold: leadMetrics.pctGoneCold,
        pct_never_replied: neverReplied,
        opt_out_count: optOutCount,
      },
      readReceipts: leadMetrics.readReceiptCounts,
      deliveryFailures,
      humanVsAiClose: humanVsAiClose || { ai: 0, human: 0 },
      followupStepConversion: followupStepConversion || [],
      voiceNoteLeads: leadMetrics.voiceNoteLeads,
      mediaLeads: leadMetrics.mediaLeads,
      reactionCount: leadMetrics.reactionCount,
      consentAcceptRate: leadMetrics.consentAcceptRate,
    };
  } catch (error) {
    console.error('[analyticsService] getDashboardMetrics failed:', error);
    return null;
  }
};
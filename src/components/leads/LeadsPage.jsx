import { LeadListSkeleton } from '../shared/Skeleton';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { LoaderCircle, MessageCircleMore, Plus, Search, User } from 'lucide-react';
import { useLeads } from '../../hooks/useLeads';
import { useLeadFilters, useLeadFilterState } from '../../hooks/useLeadFilters';
import { useLeadListPagination } from '../../hooks/useLeadListPagination';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useToast } from '../../hooks/useToast';
import { Toast } from '../preferences/shared/Toast';
import NotificationStrip from '../shared/NotificationStrip';
import { WhatsAppConnectionFlow } from '../preferences/sections/WhatsAppConnectionFlow';
import { useBusinessConnection } from '../../hooks/useBusinessConnection';
import { useWhatsAppHistory } from '../../hooks/useWhatsAppHistory';
import leadsService from '../../services/leadsService';
import { fetchWhatsAppSessionsCached as fetchWhatsAppSessions } from '../../services/businessService';
import { useAuth } from '../../context/useAuth';
import { enrollLeadInCampaign, removeLeadFromCampaign } from '../../services/listsCampaignsService';
import {
  addLeadsToList, addNote, draftNextMessage, markMeeting, recordTimeline, setTaskStatus,
} from '../../services/leadWorkspaceService';
import { getLeadDisplayName, getWhatsAppSessionDisplayName } from '../../utils/leadHelpers';
import AddLeadModal from './modals/AddLeadModal';
import BoughtModal from './modals/BoughtModal';
import CallModal from './modals/CallModal';
import MeetingModal from './modals/MeetingModal';
import AddLeadsToListModal from './modals/AddLeadsToListModal';
import EditLeadModal from './modals/EditLeadModal';
import FilterTabs, { ViewRuleBanner } from './list/FilterTabs';
import LeadRow from './list/LeadRow';
import ListToolsMenu from './list/ListToolsMenu';
import BulkBar from './list/BulkBar';
import StartHere from './list/StartHere';
import LeadsEmptyDetail from './detail/LeadsEmptyDetail';
import DetailPanel from './detail/DetailPanel';
import ChatDrawer from './drawers/ChatDrawer';
import ApprovalDrawer from './drawers/ApprovalDrawer';
import AddToCampaignModal from './modals/AddToCampaignModal';
import MobileLeadsList from './mobile/MobileLeadsList';
import MobileLeadDetail from './mobile/MobileLeadDetail';
import { friendlyError } from '../../lib/friendlyError';

// Which drawer (if any) is open. Only one at a time — matches the old
// closeAllDrawers-before-open behavior from leads.js.
const DRAWER = { NONE: null, CHAT: 'chat', APPROVALS: 'approvals' };

function csvCell(value) {
  let text = value === null || value === undefined
    ? ''
    : typeof value === 'object' ? JSON.stringify(value) : String(value);

  if (typeof value === 'string' && /^\s*[=+\-@]/.test(text)) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

function downloadLeadsCsv(rows) {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const csv = [
    columns.map(csvCell).join(','),
    ...rows.map((row) => columns.map((column) => csvCell(row[column])).join(',')),
  ].join('\r\n');
  const url = URL.createObjectURL(new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}

export default function LeadsPage({ leadRequest = null, onLeadRequestHandled }) {
  // What the person picked (search, view, type, ad, number) is sent to the database, which returns one page of
  // matching leads and the numbers for the chips. Until the database functions are installed, useLeads loads
  // everything instead (paged = false) and the filters run in the browser as before.
  const filterState = useLeadFilterState();
  const {
    leads, loading, error, refetch, patchLead, addLead, addBulkLeads, getChats, approveDraft, skipDraft, updateLead, deleteLead, markAsBought,
    paged, total: matchTotalFromServer, hasMore: remoteHasMore, loadMore, loadingMore,
    counts: serverCounts, sessionCounts, adOptions: serverAdOptions, findLead, openLead, loadApprovals, matchingIds,
  } = useLeads(filterState.serverQuery);
  const serverMeta = useMemo(() => (paged ? { counts: serverCounts, adOptions: serverAdOptions } : null), [paged, serverCounts, serverAdOptions]);
  const { business, loading: businessLoading, refetch: refetchBusiness } = useBusinessConnection();
  const { user, activeBusinessId } = useAuth();
  const { loading: historyLoading, error: historyError, loadHistory } = useWhatsAppHistory(refetch);
  const { toast, showToast } = useToast();
  const isMobile = useIsMobile();
  const {
    searchQuery, setSearchQuery,
    stateFilter, setStateFilter,
    typeFilter, setTypeFilter,
    instanceFilter, setInstanceFilter,
    adFilter, setAdFilter, adOptions,
    counts, activeRule, resetAll,
    filteredLeads, stats,
  } = useLeadFilters(leads, { state: filterState, server: serverMeta });
  const matchTotal = paged ? matchTotalFromServer : filteredLeads.length;
  const paginationResetKey = `${searchQuery}\u0000${stateFilter}\u0000${typeFilter}\u0000${instanceFilter}\u0000${adFilter}`;
  const {
    visibleItems: visibleLeads,
    hasMore: hasMoreLeads,
    scrollRootRef: leadsScrollRootRef,
    sentinelRef: leadsSentinelRef,
  } = useLeadListPagination(filteredLeads, paginationResetKey, paged ? { hasMore: remoteHasMore, loading: loadingMore, loadMore } : null);
  const [connectedInstances, setConnectedInstances] = useState([]);

  useEffect(() => {
    let mounted = true;
    if (!activeBusinessId) {
      return undefined;
    }

    fetchWhatsAppSessions(activeBusinessId)
      .then((sessions) => {
        if (mounted) setConnectedInstances(sessions.filter((session) => session.status === 'connected' && session.instance_name));
      })
      .catch(() => { if (mounted) setConnectedInstances([]); });

    return () => { mounted = false; };
  }, [activeBusinessId]);

  const [activeLeadId, setActiveLeadId] = useState(null);
  const [openDrawer, setOpenDrawer] = useState(DRAWER.NONE);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [showAddLeadModal, setShowAddLeadModal] = useState(false);
  const [showBoughtModal, setShowBoughtModal] = useState(false);
  const [listTargetIds, setListTargetIds] = useState(null);
  const [showAddToCampaignModal, setShowAddToCampaignModal] = useState(false);
  const [showCallModal, setShowCallModal] = useState(false);
  const [showMeetingModal, setShowMeetingModal] = useState(false);
  const [workspaceKey, setWorkspaceKey] = useState(0);
  const [pendingSteps, setPendingSteps] = useState([]);
  const [chatDraft, setChatDraft] = useState('');
  const [heySasaState, setHeySasaState] = useState('idle');
  const [isConnectionOpen, setIsConnectionOpen] = useState(false);
  const [gettingChats, setGettingChats] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [editingLead, setEditingLead] = useState(null);
  const [analysisStates, setAnalysisStates] = useState({});
  const [analysingAll, setAnalysingAll] = useState(false);
  const [isExportingLeads, setIsExportingLeads] = useState(false);

  const activeLead = findLead(activeLeadId);
  const isDisconnected = !businessLoading && business?.whatsapp_connected === false;
  const noLeadsAtAll = paged ? (leads.length === 0 && serverCounts.total === 0 && !filterState.searchQuery.trim()
    && filterState.stateFilter === 'all' && filterState.typeFilter === 'all' && filterState.adFilter === 'all' && filterState.instanceFilter === 'all') : leads.length === 0;
  const showHistoryPrompt = !businessLoading && business?.whatsapp_connected === true && !loading && noLeadsAtAll && !error;

  // Opening a lead fetches its long AI notes (and the lead itself when it is not on the loaded page).
  useEffect(() => {
    if (activeLeadId != null) openLead(activeLeadId);
  }, [activeLeadId, openLead]);

  // The "to approve" drawer lists leads with a follow-up waiting for approval; with pages those are asked for by name.
  const [approvalIds, setApprovalIds] = useState([]);
  const approvalLeads = paged ? approvalIds.map((id) => findLead(id)).filter(Boolean) : leads;
  useEffect(() => {
    if (!paged || openDrawer !== DRAWER.APPROVALS) return;
    loadApprovals().then((rows) => setApprovalIds((rows || []).map((row) => row.id))).catch(() => {});
  }, [paged, openDrawer, loadApprovals]);
  const closeDrawer = () => setOpenDrawer(DRAWER.NONE);

  const handleStateFilter = (value) => {
    setStateFilter(value);
    setTypeFilter('all');
    setAdFilter('all');
  };

  const handleTypeFilter = (value) => {
    setTypeFilter(value);
    setStateFilter('all');
    setAdFilter('all');
  };

  const isFiltered = stateFilter !== 'all' || typeFilter !== 'all' || adFilter !== 'all' || instanceFilter !== 'all' || Boolean(searchQuery.trim());
  const bumpWorkspace = () => setWorkspaceKey((key) => key + 1);
  const businessIdForActions = leadsService.getBusinessId();

  const selectLead = (leadId) => {
    setActiveLeadId(leadId);
    setMobileDetailOpen(true);
  };

  const closeLeadDetail = () => {
    // On phones the lead stays selected until the slide-out animation finishes.
    if (!isMobile) setActiveLeadId(null);
    setMobileDetailOpen(false);
  };

  // Another screen (Home) asked for a filtered view ("ready to buy" opens Hot) or the "to approve" drawer.
  // This needs no leads, so it is applied at once, before the list has loaded.
  useEffect(() => {
    if (!leadRequest || leadRequest.leadId != null) return;
    if (leadRequest.view) { setSearchQuery(''); setStateFilter(leadRequest.view); setTypeFilter('all'); setAdFilter('all'); setInstanceFilter('all'); }
    else if (leadRequest.type) { setSearchQuery(''); setTypeFilter(leadRequest.type); setStateFilter('all'); setAdFilter('all'); setInstanceFilter('all'); }
    if (leadRequest.drawer === 'approvals') setOpenDrawer(DRAWER.APPROVALS);
    onLeadRequestHandled?.();
  }, [leadRequest, onLeadRequestHandled, setSearchQuery, setStateFilter, setTypeFilter, setAdFilter, setInstanceFilter]);

  // Another screen (Home) asked to open one lead. Wait for the list to load, open it if it is there, then clear the request.
  useEffect(() => {
    if (!leadRequest || leadRequest.leadId == null || loading) return undefined;
    let live = true;
    (async () => {
      let target = leads.find((lead) => String(lead.id) === String(leadRequest.leadId));
      if (!target && paged) target = await openLead(leadRequest.leadId);   // not on the loaded page: fetch just that lead
      if (!live) return;
      if (target) { setActiveLeadId(target.id); setMobileDetailOpen(true); }
      onLeadRequestHandled?.();
    })();
    return () => { live = false; };
  }, [leadRequest, loading, leads, paged, openLead, onLeadRequestHandled]);

  const handleChatSend = useCallback(async (text) => {
    if (!activeLead) return Promise.reject(new Error('No lead selected.'));
    await leadsService.sendChatMessage({ leadId: activeLead.id, phone: activeLead.phone, text });
    patchLead(activeLead.id, { awaiting_business_reply: false, unanswered_count: 0, unread_count: 0 });
  }, [activeLead, patchLead]);

  const handleMessagesRead = useCallback((leadId) => {
    patchLead(leadId, { unread_count: 0 });
  }, [patchLead]);

  const handleGetChats = async () => {
    if (gettingChats) return;
    setGettingChats(true);
    try {
      const { leads: importedLeads, newConversations } = await getChats();
      if (!importedLeads.length && !newConversations) {
        showToast('Chats Synced Already');
      } else {
        const syncedCount = importedLeads.length + newConversations;
        showToast(`${syncedCount} new chat${syncedCount === 1 ? '' : 's'} synced.`);
      }
    } catch (chatError) {
      showToast(friendlyError(chatError, 'Could not load WhatsApp chats.'), 'error');
    } finally {
      setGettingChats(false);
    }
  };

  // Used by ApprovalDrawer's "jump to lead" — selects the lead and swaps
  // straight into that lead's detail view.
  const jumpToLead = (leadId) => {
    setActiveLeadId(leadId);
    setMobileDetailOpen(true);
    closeDrawer();
  };

  const handleCreateLead = async (leadPayload) => {
    try {
      const createdLead = await addLead(leadPayload);
      setActiveLeadId(createdLead.id);
      setMobileDetailOpen(false);
      showToast('Lead saved successfully.');
      return true;
    } catch (error) {
      showToast(friendlyError(error, 'Could not save this lead.'), 'error');
      return false;
    }
  };

  const handleCreateBulkLeads = async (bulkLeads) => {
    try {
      const createdLeads = await addBulkLeads(bulkLeads);
      if (createdLeads.length) {
        setActiveLeadId(createdLeads[0].id);
      }
      setMobileDetailOpen(false);
      showToast(`${createdLeads.length} lead${createdLeads.length === 1 ? '' : 's'} saved successfully.`);
      return true;
    } catch (error) {
      showToast(friendlyError(error, 'Could not import these leads.'), 'error');
      return false;
    }
  };

  const handleMarkBought = async (boughtData) => {
    if (!activeLead) return;
    await markAsBought(activeLead.id, boughtData);
    showToast('Sale Recorded Successfully! Congratulations!');
    setShowBoughtModal(false);
    bumpWorkspace();
    continueSteps();
  };

  const handleDeleteLead = async (leadId) => {
    if (!window.confirm('Delete this lead, its conversations, and messages?')) return;
    try {
      await deleteLead(leadId);
      setSelectedIds((current) => { const next = new Set(current); next.delete(leadId); return next; });
      if (activeLeadId === leadId) closeLeadDetail();
      showToast('Lead deleted.');
    } catch (deleteError) {
      showToast(friendlyError(deleteError, 'Could not delete lead.'), 'error');
    }
  };

  const handleSaveLead = async (changes) => {
    try {
      await updateLead(editingLead.id, changes);
      setEditingLead(null);
      showToast('Lead updated successfully.');
    } catch (saveError) {
      showToast(friendlyError(saveError, 'Could not update lead.'), 'error');
    }
  };

  const handleMarkPersonal = async (lead) => {
    if (lead.lead_type === 'personal') return;
    try {
      await updateLead(lead.id, { lead_type: 'personal' });
      if (activeLeadId === lead.id) closeLeadDetail();
      showToast(`${getLeadDisplayName(lead.name, lead.phone, lead)} marked as personal.`);
    } catch (updateError) {
      showToast(friendlyError(updateError, 'Could not mark lead as personal.'), 'error');
    }
  };

  const runAnalysis = async (contactIds, successMessage) => {
    const ids = [...new Set(contactIds)].filter(Boolean);
    if (!ids.length) return;

    setAnalysisStates((current) => ids.reduce((next, id) => ({ ...next, [id]: 'analysing' }), current));
    try {
      const result = await leadsService.analyzeContacts(ids, activeBusinessId);
      if (result?.ok === false) throw new Error(result.error || 'Could not analyse contacts.');
      setAnalysisStates((current) => ids.reduce((next, id) => ({ ...next, [id]: 'completed' }), current));
      showToast(successMessage);
    } catch (analysisError) {
      setAnalysisStates((current) => {
        const next = { ...current };
        ids.forEach((id) => delete next[id]);
        return next;
      });
      showToast(friendlyError(analysisError, 'Could not analyse lead.'), 'error');
    }
  };

  const handleAnalyzeLead = (leadId) => runAnalysis([leadId], 'Lead analysis started.');

  const toggleSelected = (leadId) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(leadId)) next.delete(leadId); else next.add(leadId);
      return next;
    });
  };

  const allVisibleSelected = filteredLeads.length > 0 && filteredLeads.every((lead) => selectedIds.has(lead.id))
    && (!paged || selectedIds.size >= Math.min(matchTotal, 5000));
  // "Select all" ticks everything the current search/filter matches. With pages that is more than what is loaded, so the
  // visible rows tick at once and the rest (up to 5000) are filled in from one small request for their ids.
  const selectEverything = async () => {
    if (allVisibleSelected) { setSelectedIds(new Set()); return; }
    setSelectedIds(new Set(filteredLeads.map((lead) => lead.id)));
    if (!paged || matchTotal <= filteredLeads.length) return;
    try {
      const ids = await matchingIds();
      if (ids) setSelectedIds(new Set(ids));
      if (ids && matchTotal > ids.length) showToast(`Selected the first ${ids.length} leads. Do these first, then select the rest.`);
    } catch (selectError) {
      showToast(friendlyError(selectError, 'Could not select every lead.'), 'error');
    }
  };
  const toggleSelectAll = () => {
    if (!selectMode) {
      setSelectMode(true);
      return;
    }
    selectEverything();
  };

  // Desktop selection: a "Select" button starts it, the checkbox row above the list ticks everything, "Done" (or Esc) leaves.
  const selectAllVisible = selectEverything;
  const exitSelectMode = () => { setSelectMode(false); setSelectedIds(new Set()); };

  useEffect(() => {
    if (!selectMode) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape') { setSelectMode(false); setSelectedIds(new Set()); } };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selectMode]);

  const handleBulkDelete = async () => {
    if (!selectedIds.size || !window.confirm(`Delete ${selectedIds.size} selected lead${selectedIds.size === 1 ? '' : 's'} and their conversations?`)) return;
    try {
      await Promise.all([...selectedIds].map((leadId) => deleteLead(leadId)));
      if (activeLeadId && selectedIds.has(activeLeadId)) closeLeadDetail();
      setSelectedIds(new Set());
      showToast('Selected leads deleted.');
    } catch (deleteError) {
      showToast(friendlyError(deleteError, 'Could not delete selected leads.'), 'error');
    }
  };

  const handleBulkAnalyze = async () => {
    if (!selectedIds.size) return;
    await runAnalysis([...selectedIds], `Analysis started for ${selectedIds.size} lead${selectedIds.size === 1 ? '' : 's'}.`);
  };

  const handleAnalyzeAll = async () => {
    let businessContactIds;
    if (paged) {
      try { businessContactIds = await matchingIds({ view: 'all', type: 'business', adKey: 'all', sessionId: 'all', search: '' }); } catch (idsError) { showToast(friendlyError(idsError, 'Could not start the analysis.'), 'error'); return; }
    } else {
      businessContactIds = leads.filter((lead) => lead.lead_type === 'business').map((lead) => lead.id);
    }
    if (!businessContactIds?.length || analysingAll) return;
    setAnalysingAll(true);
    await runAnalysis(businessContactIds, 'Analysis started for all business contacts.');
    setAnalysingAll(false);
  };

  const handleExportLeads = async () => {
    if (!user || !activeBusinessId) {
      showToast('Sign in and select a business to export leads.', 'error');
      return;
    }

    setIsExportingLeads(true);
    try {
      const rows = await leadsService.fetchLeadExportRows(activeBusinessId);
      if (!rows.length) {
        showToast('No leads are available to export.', 'error');
        return;
      }
      downloadLeadsCsv(rows);
      showToast(`${rows.length} lead${rows.length === 1 ? '' : 's'} exported.`);
    } catch (exportError) {
      showToast(friendlyError(exportError, 'Could not export leads.'), 'error');
    } finally {
      setIsExportingLeads(false);
    }
  };

  const handleBulkMarkPersonal = async () => {
    if (!selectedIds.size) return;
    const count = selectedIds.size;
    try {
      await Promise.all([...selectedIds].map((leadId) => updateLead(leadId, { lead_type: 'personal' })));
      if (activeLeadId && selectedIds.has(activeLeadId)) closeLeadDetail();
      setSelectedIds(new Set());
      showToast(`${count} lead${count === 1 ? '' : 's'} marked as personal.`);
    } catch (error) {
      showToast(friendlyError(error, 'Could not mark the selected leads as personal.'), 'error');
    }
  };

  // The card above the list sends you straight to the campaign that works this group of leads.
  const handleOpenCampaign = (campaign) => {
    window.dispatchEvent(new CustomEvent('heysasa:open-campaign', { detail: campaign.adKey ? { adKey: campaign.adKey } : { ruleId: campaign.ruleId } }));
  };

  const handleBulkMarkBusiness = async () => {
    if (!selectedIds.size) return;
    try {
      await Promise.all([...selectedIds].map((leadId) => {
        const lead = findLead(leadId);
        return updateLead(leadId, {
          lead_type: 'business',
          name: lead?.name,
          phone: lead?.phone,
          lead_state: lead?.lead_state,
        });
      }));
      setSelectedIds(new Set());
      showToast(`Marked ${selectedIds.size} chat${selectedIds.size === 1 ? '' : 's'} as business.`);
    } catch (error) {
      showToast(friendlyError(error, 'Could not mark selected chats as business.'), 'error');
    }
  };

  // ── Lists, campaigns and the steps that can follow a call ─────────────────────────────────────
  const openAddToList = (ids) => setListTargetIds(ids);

  const handleAddToList = async ({ listId, newListName }) => {
    const ids = listTargetIds || [];
    const result = await addLeadsToList({ businessId: businessIdForActions, leadIds: ids, listId, newListName });
    setListTargetIds(null);
    if (selectMode) { setSelectMode(false); setSelectedIds(new Set()); }
    bumpWorkspace();
    showToast(ids.length === 1 ? `Added to ${result.name || 'the list'}.` : `${ids.length} leads added to ${result.name || 'the list'}.`);
  };

  // Steps picked after a call that need their own screen run one after another.
  const continueSteps = (queue = pendingSteps) => {
    const [next, ...rest] = queue;
    setPendingSteps(rest);
    if (!next) return;
    if (next === 'put_on_sequence' || next === 'add_to_campaign') setShowAddToCampaignModal(true);
    else if (next === 'bought') setShowBoughtModal(true);
    else if (next === 'schedule_meeting') setShowMeetingModal(true);
  };

  const handleCallSaved = (steps) => {
    setShowCallModal(false);
    bumpWorkspace();
    showToast('Call logged.');
    continueSteps(steps);
  };

  const handleMeetingSaved = ({ reminders }) => {
    setShowMeetingModal(false);
    bumpWorkspace();
    showToast(reminders ? `Meeting booked with ${reminders} reminder${reminders === 1 ? '' : 's'}.` : 'Meeting booked.');
    continueSteps();
  };

  const handleAddToCampaign = async (campaign) => {
    if (!activeLead) return;
    const enrollment = await enrollLeadInCampaign(businessIdForActions, campaign.id, activeLead.id);
    patchLead(activeLead.id, { campaignEnrollment: { ...enrollment, campaignName: enrollment.campaignName || campaign.name } });
    try { await recordTimeline(businessIdForActions, activeLead.id, 'campaign_enrolled', `Put on campaign: ${campaign.name}`); } catch { /* the enrolment itself already shows on the timeline */ }
    setShowAddToCampaignModal(false);
    bumpWorkspace();
    showToast(`${getLeadDisplayName(activeLead.name, activeLead.phone, activeLead)} added to ${campaign.name}.`);
    continueSteps();
  };

  const handleRemoveFromCampaign = async (followup) => {
    if (!activeLead || !followup?.campaignId) return;
    if (!window.confirm(`Take ${getLeadDisplayName(activeLead.name, activeLead.phone, activeLead)} out of ${followup.name}?`)) return;
    try {
      await removeLeadFromCampaign(businessIdForActions, followup.campaignId, activeLead.id);
      patchLead(activeLead.id, { campaignEnrollment: null });
      bumpWorkspace();
      showToast('Lead removed from the follow-up.');
    } catch (error) {
      showToast(friendlyError(error, 'Could not remove lead from the follow-up.'), 'error');
    }
  };

  // "Let HeySasa do it": the backend writes the message for this lead's next action and it lands in the chat box.
  const handleLetHeySasa = async () => {
    if (!activeLead || heySasaState === 'writing') return;
    setHeySasaState('writing');
    try {
      const { text } = await draftNextMessage({ businessId: businessIdForActions, leadId: activeLead.id, goal: activeLead.next_action_plan });
      setChatDraft(text);
      setOpenDrawer(DRAWER.CHAT);
    } catch (draftError) {
      showToast(friendlyError(draftError, 'HeySasa could not write this message right now.'), 'error');
    } finally {
      setHeySasaState('idle');
    }
  };

  const handleCompleteTask = async (task) => {
    try {
      await setTaskStatus(task.id, 'done');
      bumpWorkspace();
    } catch (taskError) {
      showToast(friendlyError(taskError, 'Could not update the task.'), 'error');
    }
  };

  const handleMarkMeeting = async (meeting, status) => {
    try {
      await markMeeting(meeting.id, status);
      bumpWorkspace();
      showToast(status === 'no_show' ? 'Marked as a no-show. The follow-up message is on its way.' : status === 'attended' ? 'Marked as attended.' : 'Meeting cancelled.');
    } catch (meetingError) {
      showToast(friendlyError(meetingError, 'Could not update the meeting.'), 'error');
    }
  };

  const handleAddNote = async (text) => {
    if (!activeLead) return;
    await addNote(businessIdForActions, activeLead.id, text);
    bumpWorkspace();
  };

  const connectionStrip = (isDisconnected || showHistoryPrompt) ? (
    <>
      <NotificationStrip action={isDisconnected ? <><MessageCircleMore className="mr-1.5 inline h-3.5 w-3.5" />Connect now</> : <><LoaderCircle className={`mr-1.5 inline h-3.5 w-3.5 ${historyLoading ? 'animate-spin' : ''}`} />{historyLoading ? 'Loading...' : 'Load History'}</>} onAction={isDisconnected ? () => setIsConnectionOpen(true) : loadHistory}><span>{isDisconnected ? 'No WhatsApp connected here yet.' : 'Load your chat history for the last 90 days to start seeing data here!'}</span></NotificationStrip>{historyError && <p className="mt-1 text-xs text-red-500">{historyError}</p>}
    </>
  ) : null;

  const overlays = (
    <>
      {/* ── Drawers (only one open at a time) ─────────── */}
      <ChatDrawer
        lead={activeLead}
        open={openDrawer === DRAWER.CHAT}
        onClose={closeDrawer}
        onSend={handleChatSend}
        onMessagesRead={handleMessagesRead}
        initialDraft={chatDraft}
        draftNote="Written by HeySasa. Read it, change anything you like, then press send."
        onDraftUsed={() => setChatDraft('')}
      />

      <ApprovalDrawer
        leads={approvalLeads}
        open={openDrawer === DRAWER.APPROVALS}
        onClose={closeDrawer}
        onApprove={approveDraft}
        onSkip={skipDraft}
        onSelectLead={jumpToLead}
      />

      <AddLeadModal
        open={showAddLeadModal}
        onClose={() => setShowAddLeadModal(false)}
        onCreateLead={handleCreateLead}
        onCreateBulkLeads={handleCreateBulkLeads}
      />

      <AddLeadsToListModal
        open={Boolean(listTargetIds)}
        leads={(listTargetIds || []).map((id) => findLead(id) || { id })}
        businessId={businessIdForActions}
        onClose={() => setListTargetIds(null)}
        onConfirm={handleAddToList}
      />

      {activeLead && (
        <AddToCampaignModal
          lead={activeLead}
          open={showAddToCampaignModal}
          businessId={leadsService.getBusinessId()}
          onClose={() => { setShowAddToCampaignModal(false); continueSteps(); }}
          onConfirm={handleAddToCampaign}
        />
      )}

      {activeLead && (
        <BoughtModal
          lead={activeLead}
          open={showBoughtModal}
          onClose={() => { setShowBoughtModal(false); continueSteps(); }}
          onConfirm={handleMarkBought}
        />
      )}

      {editingLead && (
        <EditLeadModal
          key={editingLead.id}
          lead={editingLead}
          open
          onClose={() => setEditingLead(null)}
          onSave={handleSaveLead}
          onAnalyze={() => handleAnalyzeLead(editingLead.id)}
          analysisState={analysisStates[editingLead.id]}
        />
      )}

      {activeLead && (
        <CallModal
          open={showCallModal}
          lead={activeLead}
          businessId={businessIdForActions}
          onClose={() => setShowCallModal(false)}
          onSaved={handleCallSaved}
          onEditLead={() => setEditingLead(activeLead)}
        />
      )}

      {activeLead && (
        <MeetingModal
          open={showMeetingModal}
          lead={activeLead}
          businessId={businessIdForActions}
          onClose={() => { setShowMeetingModal(false); continueSteps(); }}
          onSaved={handleMeetingSaved}
        />
      )}

      <WhatsAppConnectionFlow
        open={isConnectionOpen}
        onClose={() => setIsConnectionOpen(false)}
        onConnected={() => refetchBusiness()}
      />

      <Toast toast={toast} />
    </>
  );

  const detailPanelProps = activeLead ? {
    lead: activeLead,
    businessId: businessIdForActions,
    refreshKey: workspaceKey,
    onEdit: () => setEditingLead(activeLead),
    onOpenChat: () => setOpenDrawer(DRAWER.CHAT),
    onAnalyze: () => handleAnalyzeLead(activeLead.id),
    analysisState: analysisStates[activeLead.id],
    onMarkBought: () => setShowBoughtModal(true),
    onCall: () => setShowCallModal(true),
    onMeeting: () => setShowMeetingModal(true),
    onLetHeySasa: handleLetHeySasa,
    heySasaState,
    onAddToList: () => openAddToList([activeLead.id]),
    onAddToCampaign: () => setShowAddToCampaignModal(true),
    onRemoveFromCampaign: handleRemoveFromCampaign,
    onCompleteTask: handleCompleteTask,
    onMarkMeeting: handleMarkMeeting,
    onAddNote: handleAddNote,
    onMarkPersonal: () => handleMarkPersonal(activeLead),
  } : null;

  if (isMobile) {
    return (
      <div className="relative flex h-full min-h-0 w-full flex-1 flex-col overflow-hidden bg-[#F7FBF9]">
        <MobileLeadsList
          leads={leads}
          totalLeads={paged ? serverCounts.total : leads.length}
          matchTotal={matchTotal}
          sessionCounts={paged ? sessionCounts : null}
          remote={paged ? { hasMore: remoteHasMore, loading: loadingMore, loadMore } : null}
          filteredLeads={filteredLeads}
          paginationResetKey={paginationResetKey}
          stats={stats}
          loading={loading}
          error={error}
          banner={connectionStrip}
          searchQuery={searchQuery}
          onSearch={setSearchQuery}
          stateFilter={stateFilter}
          typeFilter={typeFilter}
          instanceFilter={instanceFilter}
          onStateFilter={handleStateFilter}
          onTypeFilter={handleTypeFilter}
          onInstanceFilter={setInstanceFilter}
          counts={counts}
          adFilter={adFilter}
          onAdFilter={setAdFilter}
          adOptions={adOptions}
          activeRule={activeRule}
          isFiltered={isFiltered}
          onClearFilters={resetAll}
          connectedInstances={connectedInstances}
          onSelectLead={selectLead}
          selectMode={selectMode}
          selectedIds={selectedIds}
          allVisibleSelected={allVisibleSelected}
          onToggleSelect={toggleSelected}
          onToggleSelectAll={toggleSelectAll}
          onStartSelect={() => setSelectMode(true)}
          onExitSelect={() => { setSelectMode(false); setSelectedIds(new Set()); }}
          onAddLead={() => setShowAddLeadModal(true)}
          onSync={handleGetChats}
          syncing={gettingChats}
          onAnalyzeAll={handleAnalyzeAll}
          analysingAll={analysingAll}
          canAnalyzeAll={!analysingAll && (paged ? serverCounts.business > 0 : leads.some((lead) => lead.lead_type === 'business'))}
          onExport={handleExportLeads}
          exporting={isExportingLeads}
          onRefresh={refetch}
          onOpenApprovals={() => setOpenDrawer(DRAWER.APPROVALS)}
          onBulkMarkBusiness={handleBulkMarkBusiness}
          onBulkMarkPersonal={handleBulkMarkPersonal}
          onOpenCampaign={handleOpenCampaign}
          onBulkAddToList={() => openAddToList([...selectedIds])}
          onBulkAnalyze={handleBulkAnalyze}
          onBulkDelete={handleBulkDelete}
          onEditLead={setEditingLead}
          onMarkPersonal={handleMarkPersonal}
          onDeleteLead={handleDeleteLead}
        />

        <MobileLeadDetail
          open={mobileDetailOpen}
          lead={activeLead}
          onClose={closeLeadDetail}
          onEdit={() => activeLead && setEditingLead(activeLead)}
          onOpenChat={() => setOpenDrawer(DRAWER.CHAT)}
          onAnalyze={() => activeLead && handleAnalyzeLead(activeLead.id)}
          analysisState={activeLead ? analysisStates[activeLead.id] : undefined}
          onMarkBought={() => setShowBoughtModal(true)}
          onCall={() => setShowCallModal(true)}
          onMeeting={() => setShowMeetingModal(true)}
          onMarkPersonal={activeLead ? () => handleMarkPersonal(activeLead) : undefined}
        >
          {detailPanelProps && <DetailPanel {...detailPanelProps} hideHeaderActions />}
        </MobileLeadDetail>

        {overlays}
      </div>
    );
  }

  return (
    <div className="relative flex h-full min-w-0 w-full flex-col overflow-hidden bg-[#F7FBF9] md:flex-row">
      {connectionStrip && <div className="absolute left-0 right-0 top-0 z-20 px-3 pt-3 md:px-4">{connectionStrip}</div>}
      {/* ── List panel ─────────────────────────────── */}
      <div className={`flex min-h-0 w-full shrink-0 flex-col overflow-hidden border-b border-slate-200 bg-white/70 backdrop-blur-xl ${isDisconnected || showHistoryPrompt ? 'pt-16' : ''} md:w-[340px] md:min-w-[280px] md:max-w-[340px] md:border-b-0 md:border-r ${mobileDetailOpen ? 'hidden md:flex' : 'flex'}`}>
        <div ref={leadsScrollRootRef} className="min-h-0 flex-1 overflow-y-auto px-0 pt-3 md:px-3.5 md:pt-4">
          <div className="mb-3 flex items-center justify-between px-3 md:px-0">
            <div className="min-w-0">
              <h2 className="text-lg font-bold tracking-tight text-slate-900">Leads</h2>
              <p className="text-[11.5px] text-slate-400">People who messaged you</p>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowAddLeadModal(true)}
                className="flex h-7 w-7 items-center justify-center rounded-lg bg-[#28A745] text-white shadow-sm transition hover:bg-[#21963d]"
                aria-label="Add new lead"
                title="Add lead"
              >
                <Plus size={16} strokeWidth={2.5} />
              </button>
              <ListToolsMenu
                onSync={handleGetChats}
                syncing={gettingChats}
                onAnalyzeAll={handleAnalyzeAll}
                analysingAll={analysingAll}
                canAnalyzeAll={paged ? serverCounts.business > 0 : leads.some((lead) => lead.lead_type === 'business')}
                onExport={handleExportLeads}
                exporting={isExportingLeads}
                canExport={Boolean(user && activeBusinessId) && !loading}
                onRefresh={refetch}
                refreshing={loading}
              />
            </div>
          </div>

          {connectedInstances.length > 1 && (
            <div className="mb-2 flex gap-1.5 overflow-x-auto px-3 [scrollbar-width:none] md:px-0 [&::-webkit-scrollbar]:hidden">
              <InstanceChip
                active={instanceFilter === 'all'}
                label="All"
                count={paged ? serverCounts.total : leads.length}
                onClick={() => setInstanceFilter('all')}
              />
              {connectedInstances.map((session) => (
                <InstanceChip
                  key={session.id}
                  active={instanceFilter === session.id}
                  label={getWhatsAppSessionDisplayName(session)}
                  title={[session.label, session.phone_number, session.instance_name].filter(Boolean).join(' \u00b7 ')}
                  count={paged ? (sessionCounts[session.id] || 0) : leads.filter((lead) => (lead.whatsappSessionIds || []).includes(session.id)).length}
                  onClick={() => setInstanceFilter(session.id)}
                />
              ))}
            </div>
          )}

          {stats.pending > 0 && (
            <button
              type="button"
              onClick={() => setOpenDrawer(DRAWER.APPROVALS)}
              className="mb-2 mx-3 flex items-center gap-1.5 rounded-lg bg-[#FFF7ED] px-2.5 py-1.5 text-[11.5px] font-semibold text-[#c26a00] hover:bg-[#FFEDD5] md:mx-0"
            >
              <span className="flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#FF8C00] px-1 text-[10px] font-bold text-white">{stats.pending}</span>
              to approve
            </button>
          )}

          {!isFiltered && !selectMode && <StartHere stats={stats} onSetStateFilter={handleStateFilter} />}

          <FilterTabs
            stateFilter={stateFilter}
            onSetStateFilter={handleStateFilter}
            typeFilter={typeFilter}
            onSetTypeFilter={handleTypeFilter}
            counts={counts}
            adFilter={adFilter}
            onSetAdFilter={setAdFilter}
            adOptions={adOptions}
          />

          <ViewRuleBanner
            rule={activeRule?.rule}
            label={activeRule?.label}
            campaign={activeRule?.campaign}
            onOpenCampaign={handleOpenCampaign}
            isFiltered={isFiltered}
            onClear={resetAll}
          />

          <div className="mb-2 flex items-center gap-2 px-3 md:px-0">
            {selectMode ? (
              <>
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 py-1 text-[12.5px] font-semibold text-slate-700">
                  <input
                    type="checkbox"
                    ref={(element) => { if (element) element.indeterminate = selectedIds.size > 0 && !allVisibleSelected; }}
                    checked={allVisibleSelected}
                    onChange={selectAllVisible}
                    className="h-4 w-4 accent-[#28A745]"
                    aria-label="Select all leads in this view"
                  />
                  {selectedIds.size > 0 ? `${selectedIds.size} selected` : 'Select all'}
                </label>
                <button type="button" onClick={exitSelectMode} className="rounded-lg px-2.5 py-1.5 text-[12px] font-semibold text-[#218c3a] hover:bg-[#28A745]/10">
                  Done
                </button>
              </>
            ) : (
              <>
                <div className="relative min-w-0 flex-1">
                  <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search leads..."
                    className="w-full rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-[12.5px] text-slate-700 placeholder:text-slate-400 focus:border-[#28A745] focus:bg-white focus:outline-none"
                  />
                </div>
                <button type="button" onClick={() => setSelectMode(true)} className="shrink-0 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[12px] font-semibold text-slate-600 hover:bg-slate-50">
                  Select
                </button>
              </>
            )}
          </div>

        <div className="px-0 pb-3 md:px-2 md:pb-4">
          {error && (
            <div className="mx-1.5 mt-2 flex items-start gap-2 rounded-lg bg-red-50 px-3 py-2 text-[11.5px] font-medium text-red-600">
              <span className="min-w-0 flex-1">{error}</span>
              <button type="button" onClick={() => refetch()} className="shrink-0 rounded-md bg-white px-2 py-1 font-semibold text-red-700 shadow-sm hover:bg-red-100">Try again</button>
            </div>
          )}
          {loading && leads.length === 0 && !error && <LeadListSkeleton />}
          {!loading && filteredLeads.length === 0 && !error && (
            <div className="flex flex-col items-center gap-1 px-4 py-10 text-center text-slate-400">
              <User size={28} />
              <p className="text-[12px] font-medium">No leads match these filters</p>
            </div>
          )}
          <div className="flex flex-col gap-1">
            {visibleLeads.map((lead) => (
              <LeadRow
                key={lead.id}
                lead={lead}
                isActive={lead.id === activeLeadId}
                onClick={() => selectLead(lead.id)}
                selectMode={selectMode}
                selected={selectedIds.has(lead.id)}
                onToggleSelect={toggleSelected}
                onEdit={() => setEditingLead(lead)}
                onMarkPersonal={() => handleMarkPersonal(lead)}
                onDelete={() => handleDeleteLead(lead.id)}
              />
            ))}
          </div>
          {matchTotal > 15 && (
            <div
              ref={leadsSentinelRef}
              className="py-3 text-center text-[11px] font-medium text-slate-400"
              role="status"
            >
              {hasMoreLeads
                ? `Showing ${visibleLeads.length} of ${matchTotal} leads`
                : `All ${matchTotal} leads loaded`}
            </div>
          )}
        </div>
        </div>

        {selectMode && (
          <BulkBar
            disabled={selectedIds.size === 0}
            personalView={typeFilter === 'personal'}
            onAddToList={() => openAddToList([...selectedIds])}
            onAnalyze={handleBulkAnalyze}
            onMarkBusiness={handleBulkMarkBusiness}
            onMarkPersonal={handleBulkMarkPersonal}
            onDelete={handleBulkDelete}
          />
        )}
      </div>

      {/* ── Detail panel ───────────────────────────── */}
      <div className={`min-h-0 min-w-0 flex-1 overflow-hidden ${isDisconnected || showHistoryPrompt ? 'pt-16' : ''}`}>
        <div className="h-full min-h-0">
          {activeLead ? (
            <DetailPanel {...detailPanelProps} />
          ) : (
            <LeadsEmptyDetail />
          )}
        </div>

      </div>

      {overlays}

    </div>
  );
}

function InstanceChip({ active, label, detail, title, count, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title || label}
      className={`flex min-w-[92px] shrink-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition ${active
        ? 'border-[#28A745] bg-[#28A745] text-white shadow-sm'
        : 'border-slate-200 bg-white text-slate-600 hover:border-[#28A745]/40 hover:bg-[#28A745]/5'}`}
    >
      <span className="flex min-w-0 flex-col">
        <span className="max-w-[140px] truncate text-[11px] font-semibold">{label}</span>
        {detail && <span className={`max-w-[140px] truncate text-[9px] ${active ? 'text-white/80' : 'text-slate-400'}`}>{detail}</span>}
      </span>
      <span className={`rounded-full px-1.5 py-0.5 text-[10px] font-bold ${active ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>{count}</span>
    </button>
  );
}
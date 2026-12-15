import { CampaignsSkeleton } from '../../../shared/Skeleton';
import { useState, useEffect, useCallback } from 'react';
import { Activity, Plus, Upload } from 'lucide-react';
import { useListsCampaigns } from '../../ListsCampaignsContext';
import { MOCK_CAMPAIGNS } from '../../constants';
import { fetchCampaigns, getCachedCampaigns, subscribeToCampaigns } from '../../../../services/listsCampaignsService';
import { throttledRefresh } from '../../../../lib/throttledRefresh';
import leadsService from '../../../../services/leadsService';
import CampaignCard from './CampaignCard';
import CampaignRow from './CampaignRow';
import MessageUsage from './MessageUsage';
import SequenceStepList from './SequenceStepList';
import CreateCampaignModal from './createCampaignModal/CreateCampaignModal';
import CampaignActivityLog from './CampaignActivityLog';
import CampaignRespondersPanel from './CampaignRespondersPanel';
import AutoCampaignsPanel from './AutoCampaignsPanel';
import AdPlaybooksPanel from '../../../followupAi/AdPlaybooksPanel';
import { fetchPlaybooks } from '../../../../services/followupAiService';
import { loadShared } from '../../../../lib/resourceCache';
import { buildCampaignPreset } from '../../adCampaignPreset';
import AnCard from '../../../analytics/shared/AnCard';
import ViewSwitcher from '../ViewSwitcher';
import ChatDrawer from '../../../leads/drawers/ChatDrawer';
import { useIsMobile } from '../../../../hooks/useIsMobile';

export default function CampaignRunnerTab({ onNeedLists, presetListId = null, onPresetHandled, autoRuleToOpen = null, onAutoRuleHandled, onRuleMissing, sectionRequest = null, playbookToOpen = null, onPlaybookHandled }) {
  const { businessId, lists } = useListsCampaigns();
  // Campaigns already loaded earlier in this visit show at once (no skeleton) and are refreshed quietly behind them.
  const [campaigns, setCampaigns] = useState(() => (businessId ? getCachedCampaigns(businessId)?.rows ?? null : MOCK_CAMPAIGNS));
  const [expandedId, setExpandedId] = useState(null);
  const [viewChoice, setView] = useState('list');
  const isMobile = useIsMobile();
  // Phones always use cards; the table only makes sense on wide screens.
  const view = isMobile ? 'grid' : viewChoice;
  const [campaignSection, setCampaignSection] = useState('active');
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showActivityLog, setShowActivityLog] = useState(false);
  const [editingCampaign, setEditingCampaign] = useState(null);
  const [startWithImport, setStartWithImport] = useState(false);
  const [createPreset, setCreatePreset] = useState(null);
  const [activeChatLead, setActiveChatLead] = useState(null);
  const [respondersCampaign, setRespondersCampaign] = useState(null);
  const hasLists = (lists || []).length > 0;
  // ad playbooks written by the Follow-up AI that are waiting for the owner
  const [reviewCount, setReviewCount] = useState(0);
  const refreshReviewCount = useCallback(() => {
    if (!businessId) return;
    // Shares one request (and the answer) with the Ad playbooks list.
    loadShared(`playbooks:${businessId}`, () => fetchPlaybooks(businessId))
      .then((rows) => setReviewCount(rows.filter((p) => p.status === 'review').length))
      .catch(() => {});
  }, [businessId]);
  useEffect(() => { refreshReviewCount(); }, [refreshReviewCount]);

  const openChatForResponse = useCallback((response) => {
    if (!response?.contactId) return;
    setActiveChatLead({
      id: response.contactId,
      phone: response.contactPhone,
      name: response.contactName || response.contactPhone || 'Lead',
    });
  }, []);

  // Opening a chat from the responders list closes the list, so the chat is not stacked on top of it.
  const openChatFromResponders = useCallback((responder) => {
    setRespondersCampaign(null);
    openChatForResponse(responder);
  }, [openChatForResponse]);

  const handleChatSend = useCallback((text) => {
    if (!activeChatLead) return Promise.reject(new Error('No lead selected.'));
    return leadsService.sendChatMessage({ phone: activeChatLead.phone, text });
  }, [activeChatLead]);

  const refetch = useCallback(async () => {
    try {
      const rows = await fetchCampaigns(businessId);
      setCampaigns(rows);
    } catch (fetchError) {
      console.error('Unable to load campaigns', fetchError);
      setCampaigns(MOCK_CAMPAIGNS);
    }
  }, [businessId]);

  useEffect(() => {
    if (!businessId) {
      return;
    }
    const cached = getCachedCampaigns(businessId);
    if (!cached || Date.now() - cached.at > 60_000) refetch();
  }, [businessId, refetch]);

  const openImportCampaign = () => {
    setCreatePreset(null);
    setEditingCampaign(null);
    setStartWithImport(true);
    setShowCreateModal(true);
  };

  const openCreateCampaign = () => {
    setCreatePreset(null);
    setStartWithImport(false);
    setEditingCampaign(null);
    setShowCreateModal(true);
  };

  const openEditCampaign = (campaign) => {
    setEditingCampaign(campaign);
    setShowCreateModal(true);
  };

  // "Launch campaign" on a list (or "Follow up this ad" on the Leads page): open the builder with that list chosen,
  // and for an ad list a ready-made follow-up built around the ad.
  useEffect(() => {
    if (!presetListId || !lists) return;
    const list = lists.find((item) => item.id === presetListId);
    if (list) {
      setCreatePreset(buildCampaignPreset(list));
      setEditingCampaign(null);
      setStartWithImport(false);
      setCampaignSection('active');
      setShowCreateModal(true);
    }
    onPresetHandled?.();
  }, [presetListId, lists, onPresetHandled]);

  // An auto-campaign was requested from another screen: show the Auto section (the panel opens the campaign).
  useEffect(() => {
    if (autoRuleToOpen) setCampaignSection('auto');
  }, [autoRuleToOpen]);

  // Home asked for one section (for example Ad playbooks, to review a Follow-up AI plan).
  useEffect(() => {
    if (sectionRequest?.section) setCampaignSection(sectionRequest.section);
  }, [sectionRequest]);

  useEffect(() => {
    if (!businessId) return undefined;

    // Every message a campaign sends is a change. Re-read the campaigns at most every 20 s, and not while the tab is hidden.
    const refresh = throttledRefresh(() => refetch(), 20_000);
    const unsubscribe = subscribeToCampaigns(businessId, refresh);

    return () => { refresh.cancel(); unsubscribe(); };
  }, [businessId, refetch]);

  if (!campaigns) return <CampaignsSkeleton />;

  const currentCampaigns = campaigns
    .filter((campaign) => ['active', 'paused'].includes(campaign.status) && campaign.kind !== 'auto')
    .sort((a, b) => (b.actionCount ?? 0) - (a.actionCount ?? 0));
  const archivedCampaigns = campaigns.filter((campaign) => ['completed', 'failed'].includes(campaign.status));
  const autoLiveCount = campaigns.filter((campaign) => campaign.kind === 'auto' && ['active', 'paused'].includes(campaign.status)).length;
  const visibleCampaigns = campaignSection === 'active' ? currentCampaigns : campaignSection === 'archived' ? archivedCampaigns : [];

  const renderCampaignList = (items) => (
    <AnCard className="overflow-hidden p-0">
      <div className="grid grid-cols-[minmax(0,1.5fr)_0.8fr_0.8fr_0.8fr_auto] gap-3 border-b border-slate-100 bg-slate-50/70 px-3 py-2 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
        <span>Campaign</span><span>Leads</span><span>Sent</span><span>Response rate</span><span />
      </div>
      {items.map((campaign) => (
        <div key={campaign.id}>
          <CampaignRow
            campaign={campaign}
            onChanged={refetch}
            onEdit={openEditCampaign}
            expanded={expandedId === campaign.id}
            onToggleExpand={() => setExpandedId(expandedId === campaign.id ? null : campaign.id)}
            onViewResponders={setRespondersCampaign}
          />
          {expandedId === campaign.id && (
            <div className="border-b border-slate-100 bg-slate-50/40 px-3 py-3">
              <SequenceStepList campaignId={campaign.id} steps={campaign.steps} onOpenChat={openChatForResponse} />
            </div>
          )}
        </div>
      ))}
    </AnCard>
  );

  const renderCampaignGrid = (items) => (
    <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
      {items.map((campaign) => (
        <div key={campaign.id} className="min-w-0 space-y-3">
          <div onClick={() => setExpandedId(expandedId === campaign.id ? null : campaign.id)} className="cursor-pointer">
            <CampaignCard campaign={campaign} onChanged={refetch} onEdit={openEditCampaign} onViewResponders={setRespondersCampaign} />
          </div>
          <MessageUsage businessId={businessId} dailyCap={campaign.dailyCap} initialSentToday={campaign.sentToday} />
          {expandedId === campaign.id && (
            <SequenceStepList campaignId={campaign.id} steps={campaign.steps} onOpenChat={openChatForResponse} />
          )}
        </div>
      ))}
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200/80 pb-2 max-md:border-0 max-md:pb-0">
        <div className="flex flex-wrap items-center gap-3 max-md:w-full">
          <h2 className="text-[15px] font-semibold text-slate-900 max-md:text-[22px] max-md:font-extrabold max-md:tracking-tight">Campaigns</h2>
          <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1 max-md:w-full max-md:rounded-2xl" role="tablist" aria-label="Campaign status">
            <button
              type="button"
              role="tab"
              aria-selected={campaignSection === 'active'}
              onClick={() => setCampaignSection('active')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition max-md:h-11 max-md:flex-1 max-md:rounded-xl max-md:text-[14px] ${campaignSection === 'active' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
              Active <span className="ml-1 text-[10px] text-slate-400">{currentCampaigns.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={campaignSection === 'auto'}
              onClick={() => setCampaignSection('auto')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition max-md:h-11 max-md:flex-1 max-md:rounded-xl max-md:text-[14px] ${campaignSection === 'auto' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
              Auto <span className="ml-1 text-[10px] text-slate-400">{autoLiveCount}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={campaignSection === 'adai'}
              onClick={() => setCampaignSection('adai')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition max-md:h-11 max-md:flex-1 max-md:rounded-xl max-md:text-[14px] ${campaignSection === 'adai' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
              Ad playbooks {reviewCount > 0 && <span className="ml-1 rounded-full bg-[#FF8C00] px-1.5 text-[10px] text-white">{reviewCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={campaignSection === 'archived'}
              onClick={() => setCampaignSection('archived')}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition max-md:h-11 max-md:flex-1 max-md:rounded-xl max-md:text-[14px] ${campaignSection === 'archived' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
            >
              Archived <span className="ml-1 text-[10px] text-slate-400">{archivedCampaigns.length}</span>
            </button>
          </div>
          <div className="max-md:hidden"><ViewSwitcher view={view} onChange={setView} /></div>
        </div>
        <div className="flex items-center justify-end gap-2 max-md:w-full max-md:justify-start max-md:overflow-x-auto max-md:pb-1 max-md:[scrollbar-width:none]">
          <button
            type="button"
            onClick={() => (hasLists ? openCreateCampaign() : onNeedLists?.())}
            className={`flex h-7 flex-shrink-0 items-center gap-1 rounded-lg px-2.5 text-[11px] font-semibold shadow-sm max-md:h-11 max-md:rounded-full max-md:px-5 max-md:text-[14px] ${
              hasLists ? 'bg-[#28A745] text-white hover:bg-[#218838]' : 'bg-[#E8F8EC] text-[#1F7A3E] hover:bg-[#dff5e5]'
            }`}
            aria-label={hasLists ? 'Create campaign' : 'Create lists first'}
            title={hasLists ? 'Create campaign' : 'Create lists first'}
          >
            <Plus size={14} />
            {hasLists ? 'Create' : 'Create Lists first'}
          </button>
          {hasLists && (
            <button
              type="button"
              onClick={openImportCampaign}
              className="flex h-7 flex-shrink-0 items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 max-md:h-11 max-md:rounded-full max-md:px-4 max-md:text-[14px]"
              aria-label="Import campaign from a file"
              title="Import a campaign from an Excel or JSON file"
            >
              <Upload size={13} />
              Import
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowActivityLog((current) => !current)}
            className={`flex h-7 flex-shrink-0 items-center gap-1 rounded-lg border px-2.5 text-[11px] font-semibold max-md:h-11 max-md:rounded-full max-md:px-4 max-md:text-[14px] ${
              showActivityLog
                ? 'border-[#28A745] bg-[#28A745]/10 text-[#1F7A3E]'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
            aria-expanded={showActivityLog}
            aria-controls="campaign-activity-log"
          >
            <Activity size={14} />
            {showActivityLog ? 'Hide activity' : 'Activity log'}
          </button>
        </div>
      </div>

      {showActivityLog && <CampaignActivityLog businessId={businessId} onClose={() => setShowActivityLog(false)} />}

      {campaignSection === 'auto' && (
        <AutoCampaignsPanel
          businessId={businessId}
          onChanged={refetch}
          openRuleId={autoRuleToOpen}
          onOpenRuleHandled={onAutoRuleHandled}
          onRuleMissing={onRuleMissing}
          campaigns={campaigns}
          onViewResponders={setRespondersCampaign}
        />
      )}

      {campaignSection === 'adai' && (
        <AdPlaybooksPanel
          businessId={businessId}
          onChanged={() => { refreshReviewCount(); refetch(); }}
          openPlaybookId={playbookToOpen}
          onOpenPlaybookHandled={onPlaybookHandled}
        />
      )}

      {campaignSection === 'active' && currentCampaigns.length === 0 && (
        <div className="flex min-h-[280px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-6 text-center">
          <h3 className="text-base font-semibold text-slate-800">No active campaigns</h3>
          <p className="mt-1 max-w-sm text-sm text-slate-500">Create a new campaign to start reaching the leads in your lists.</p>
          <button
            type="button"
            onClick={() => (hasLists ? openCreateCampaign() : onNeedLists?.())}
            className="mt-5 inline-flex items-center gap-2 rounded-xl bg-[#28A745] px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-[#28A745]/20 transition hover:bg-[#218838]"
          >
            <Plus size={16} /> {hasLists ? 'Create new campaign' : 'Create lists first'}
          </button>
        </div>
      )}

      {campaignSection === 'archived' && visibleCampaigns.length === 0 && (
        <div className="flex min-h-[220px] items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-slate-50/60 px-6 text-center text-sm text-slate-500">
          No archived campaigns yet.
        </div>
      )}

      {!['auto', 'adai'].includes(campaignSection) && visibleCampaigns.length > 0 && view === 'list' && renderCampaignList(visibleCampaigns)}
      {!['auto', 'adai'].includes(campaignSection) && visibleCampaigns.length > 0 && view === 'grid' && renderCampaignGrid(visibleCampaigns)}

      <CreateCampaignModal
        key={`${editingCampaign?.id || 'new-campaign'}-${startWithImport ? 'import' : 'create'}-${createPreset?.listIds?.[0] || 'blank'}`}
        open={showCreateModal}
        campaign={editingCampaign}
        preset={createPreset}
        startWithImport={startWithImport}
        onClose={() => {
          setShowCreateModal(false);
          setEditingCampaign(null);
          setCreatePreset(null);
        }}
        businessId={businessId}
        onLaunched={refetch}
      />

      <CampaignRespondersPanel
        key={respondersCampaign?.id || 'none'}
        campaign={respondersCampaign}
        onClose={() => setRespondersCampaign(null)}
        onOpenChat={openChatFromResponders}
      />

      <ChatDrawer
        lead={activeChatLead}
        open={Boolean(activeChatLead)}
        onClose={() => setActiveChatLead(null)}
        onSend={handleChatSend}
      />
    </div>
  );
}
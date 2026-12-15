import { useCallback, useState } from 'react';
import { useCachedResource } from '../../lib/resourceCache';
import { CheckCircle2 } from 'lucide-react';
import AnCard, { SectionLabel } from '../analytics/shared/AnCard';
import { applySwitches, approveMessageGroup, approvePlaybookPlan, getHomeApprovals, getSetupDefaults } from '../../services/setupService';
import { openLeadsView, openPlaybook } from './homeCopy';
import HelpGuide from './guides/HelpGuide';
import useRefreshOnFocus from '../../hooks/useRefreshOnFocus';
import { friendlyError } from '../../lib/friendlyError';

const primary = 'rounded-full bg-[#28A745] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1f8d3d] disabled:opacity-50';
const quiet = 'rounded-full px-3 py-2 text-sm font-medium text-slate-500 hover:text-slate-700';

// "Approve your follow-ups": one card per plan and one button per card, not one per lead.
export default function ApprovalsCard({ businessId, onChanged }) {
  const [busyKey, setBusyKey] = useState('');
  const [note, setNote] = useState('');
  const [actionError, setActionError] = useState('');

  // Remembered between visits, so the card shows at once and refreshes quietly.
  const { data: loaded, error: loadError, reload: load } = useCachedResource(
    `home-approvals:${businessId}`,
    useCallback(async () => {
      const [approvals, defaults] = await Promise.all([getHomeApprovals(businessId), getSetupDefaults(businessId)]);
      return { approvals, followupsOn: defaults.followups.on };
    }, [businessId]),
    { maxAge: 5_000 },
  );
  useRefreshOnFocus(load);
  const data = loaded?.approvals ?? (loadError ? { groups: [] } : null);
  const followupsOn = loaded ? loaded.followupsOn : null;
  const error = actionError || (loadError ? friendlyError(loadError) : '');
  const setError = setActionError;

  const approve = async (group) => {
    setBusyKey(group.key); setError(''); setNote('');
    try {
      if (group.kind === 'playbook') {
        await approvePlaybookPlan(group.playbook_id);
        setNote('Plan approved. Its messages will show up here for your OK.');
      } else {
        const result = await approveMessageGroup(businessId, group.campaign_id || 'other');
        setNote(`${result.approved} message${result.approved === 1 ? '' : 's'} approved.${result.skipped ? ` ${result.skipped} need a quick look first.` : ''}`);
      }
      await load();
      onChanged?.();
    } catch (e) { setError(friendlyError(e)); }
    finally { setBusyKey(''); }
  };

  const toggleFollowups = async () => {
    setError('');
    try { await applySwitches(businessId, { followups: !followupsOn }); await load(); }
    catch (e) { setError(friendlyError(e)); }
  };

  const groups = data?.groups || [];

  return (
    <AnCard>
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2"><SectionLabel>Approve your follow-ups</SectionLabel><HelpGuide id="approve-plan" /></div>
        {/* The pause button is always in view. One bad message to a real customer can cost trust, so stopping must be one tap away. */}
        {followupsOn === true && (
          <button type="button" onClick={toggleFollowups} className="-mt-1 rounded-full border border-slate-200 px-3 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50">Pause all follow-ups</button>
        )}
      </div>
      {followupsOn === false && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          <span>Follow-ups are paused. Nothing new will be written or sent.</span>
          <button type="button" onClick={toggleFollowups} className="rounded-full bg-amber-600 px-3 py-1 text-xs font-semibold text-white hover:bg-amber-700">Turn follow-ups back on</button>
        </div>
      )}
      {!data &&<div className="py-6 text-center text-sm text-slate-400">Loading...</div>}
      {data && !groups.length && (
        <div className="flex items-center gap-2 py-2 text-sm text-slate-500">
          <CheckCircle2 className="h-4 w-4 text-[#28A745]" aria-hidden="true" />
          Nothing is waiting for you. New follow-ups will show up here for a one-tap OK.
        </div>
      )}
      <div className="space-y-3">
        {groups.map((group) => (
          <div key={group.key} className="rounded-xl border border-slate-200 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="truncate text-base font-semibold text-slate-900">{group.title}</h3>
                <p className="text-sm text-slate-500">
                  {group.kind === 'playbook' ? 'A new follow-up plan is ready for your review.' : `${group.count} message${group.count === 1 ? '' : 's'} ready for your OK.`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {/* "Read first" opens the thing itself: a plan opens its playbook (in a drawer, in Campaigns > Ad playbooks);
                    messages open the "to approve" list on Leads, where each message can be read and edited. */}
                <button type="button" className={quiet} onClick={() => (group.kind === 'playbook'
                  ? openPlaybook(group.playbook_id)
                  : openLeadsView({ drawer: 'approvals' }))}>Read first</button>
                <button type="button" className={primary} disabled={busyKey === group.key} onClick={() => approve(group)}>
                  {group.kind === 'playbook' ? 'Approve plan' : `Approve ${Math.max(0, group.count - group.blocked)}`}
                </button>
              </div>
            </div>
            {group.samples?.length > 0 && (
              <ul className="mt-3 space-y-1.5">
                {group.samples.map((sample) => <li key={sample} className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">“{sample}”</li>)}
              </ul>
            )}
            {group.blocked > 0 && <p className="mt-2 text-xs text-amber-700">{group.blocked} need a quick look first. They are not included.</p>}
          </div>
        ))}
      </div>
      {note && <p className="mt-3 text-sm text-[#27500A]">{note}</p>}
      {error && <p className="mt-3 text-sm text-red-600">{error}</p>}
    </AnCard>
  );
}

import { Image as ImageIcon, Pencil } from 'lucide-react';
import Drawer from '../leads/drawers/Drawer';
import { DATA_ISSUE_TEXT, PLAYBOOK_STATUS, effectiveAd } from '../../services/followupAiService';
import PlaybookReview from './PlaybookReview';

// One Follow-up AI playbook, opened from its card (or straight from Home's "Read first"): the ad it was written for,
// then the chat flow and every follow-up step to read, edit and approve. A side drawer on computers, a full page on phones.
export default function PlaybookDrawer({ playbook, businessId, approvalDefault, onClose, onEditAd, onChanged }) {
  const open = Boolean(playbook);
  const ad = playbook ? effectiveAd({}, playbook) : null;
  const status = playbook ? (PLAYBOOK_STATUS[playbook.status] || PLAYBOOK_STATUS.pending) : null;
  const reviewable = playbook && ['review', 'active'].includes(playbook.status);

  return (
    <Drawer open={open} onClose={onClose} title={ad?.headline || 'Follow-up plan'} width="w-full md:w-[600px]">
      {playbook && (
        <div className="space-y-4 p-4 md:p-5">
          <div className="flex items-start gap-3 rounded-xl border border-slate-200 bg-slate-50/60 p-3">
            {ad.thumbnail ? (
              <img src={ad.thumbnail} alt="" className="h-16 w-16 flex-shrink-0 rounded-lg object-cover" />
            ) : (
              <div className="flex h-16 w-16 flex-shrink-0 items-center justify-center rounded-lg bg-slate-100 text-slate-300"><ImageIcon size={22} /></div>
            )}
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-400">The ad</div>
              <div className="text-[14px] font-bold text-slate-900">{ad.headline || 'Untitled ad'}</div>
              <p className="mt-0.5 whitespace-pre-wrap text-[12.5px] leading-snug text-slate-600">{ad.body || 'No ad text yet'}</p>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <span className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${status.className}`}>{status.label}</span>
                {playbook.regenerate_requested_at && <span className="rounded-full bg-blue-50 px-2 py-0.5 text-[10.5px] font-semibold text-blue-600">Rewriting from your edit</span>}
                <button type="button" onClick={() => onEditAd?.(playbook)} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50 max-md:min-h-[36px]">
                  <Pencil size={12} /> Edit ad
                </button>
              </div>
            </div>
          </div>

          {['needs_data', 'failed'].includes(playbook.status) && (
            <ul className="space-y-0.5 rounded-xl bg-amber-50 p-3 text-xs text-amber-800">
              {(playbook.data_issues || []).map((i) => <li key={i}>{DATA_ISSUE_TEXT[i] || i}</li>)}
              {playbook.status === 'failed' && <li>The AI could not write this one ({playbook.last_error || 'unknown reason'}). Use "Write again".</li>}
            </ul>
          )}

          {reviewable ? (
            <PlaybookReview playbook={playbook} businessId={businessId} approvalDefault={approvalDefault} onChanged={onChanged} />
          ) : (
            !['needs_data', 'failed'].includes(playbook.status) && (
              <p className="rounded-xl bg-slate-50 px-3 py-6 text-center text-sm text-slate-500">The Follow-up AI is still writing this plan. It shows here for your OK in a minute.</p>
            )
          )}
        </div>
      )}
    </Drawer>
  );
}

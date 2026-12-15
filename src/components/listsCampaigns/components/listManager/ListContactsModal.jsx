import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckCircle2, LoaderCircle, Search, X } from 'lucide-react';
import { fetchListContactsPage } from '../../../../services/listsCampaignsService';
import { getLeadDisplayName, isLikelyWhatsAppIdentifier, isValidPhoneNumber } from '../../../../utils/leadHelpers';
import { friendlyError } from '../../../../lib/friendlyError';
import { loadShared, peekCache } from '../../../../lib/resourceCache';

const PAGE = 50;

// The people in a list, 50 at a time with a search box: a list can hold thousands, and nobody scrolls through all of them.
export default function ListContactsModal({ open, list, businessId, onClose }) {
  const [contacts, setContacts] = useState(() => peekCache(`list-contacts:${businessId}:${list?.id}`)?.value?.contacts ?? []);
  const [total, setTotal] = useState(() => peekCache(`list-contacts:${businessId}:${list?.id}`)?.value?.total ?? 0);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [loading, setLoading] = useState(() => !peekCache(`list-contacts:${businessId}:${list?.id}`));
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(search), search ? 300 : 0);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!open || !list?.id) return undefined;

    // The first 50 people of a list are remembered (in this browser too), so opening it again shows them at once
    // while a fresh copy loads quietly. Searches are remembered only until the page reloads.
    const key = debounced.trim()
      ? `list-search:${businessId}:${list.id}:${debounced.trim().toLowerCase()}`
      : `list-contacts:${businessId}:${list.id}`;
    const cached = peekCache(key)?.value;
    let cancelled = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setError(null);
    if (cached) {
      setContacts(cached.contacts);
      setTotal(cached.total);
      setLoading(false);
    } else {
      setLoading(true);
    }
    loadShared(key, () => fetchListContactsPage(businessId, list.id, { search: debounced, limit: PAGE, offset: 0 }))
      .then(({ contacts: page, total: all }) => {
        if (cancelled) return;
        // Keep any extra pages already shown ("Show more") when the fresh first page matches what was there.
        setContacts((current) => {
          if (!cached || current.length <= page.length) return page;
          const fresh = new Set(page.map((contact) => contact.id));
          return [...page, ...current.slice(page.length).filter((contact) => !fresh.has(contact.id))];
        });
        setTotal(all);
      })
      .catch((fetchError) => {
        if (!cancelled && !cached) setError(friendlyError(fetchError, 'Could not load this list.'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [businessId, list?.id, open, debounced, reloadKey]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const loadMore = async () => {
    if (loadingMore) return;
    setLoadingMore(true);
    try {
      const { contacts: page, total: all } = await fetchListContactsPage(businessId, list.id, { search: debounced, limit: PAGE, offset: contacts.length });
      setContacts((current) => {
        const seen = new Set(current.map((contact) => contact.id));
        return [...current, ...page.filter((contact) => !seen.has(contact.id))];
      });
      setTotal(all);
    } catch (fetchError) {
      setError(friendlyError(fetchError, 'Could not load more people.'));
    } finally {
      setLoadingMore(false);
    }
  };

  if (!open || !list) return null;

  return createPortal(
    <div className="sheet-overlay fixed inset-0 z-[1000] flex items-center justify-center overflow-y-auto bg-slate-950/45 p-4 backdrop-blur-sm" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="sheet-panel flex max-h-[min(680px,calc(100dvh-2rem))] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-white/80 bg-white shadow-2xl" role="dialog" aria-modal="true" aria-labelledby="list-contacts-title">
        <div className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
          <div className="min-w-0 pr-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#218c3a]">{list.type === 'manual' ? 'Manual list' : list.type === 'ad' ? 'Ad list' : 'Auto list'}</p>
            <h2 id="list-contacts-title" className="truncate text-lg font-bold text-slate-900">{list.name}</h2>
            <p className="mt-0.5 text-xs text-slate-500">{debounced ? `${total} of ${list.totalContacts ?? total}` : (loading ? list.totalContacts ?? 0 : total)} contacts</p>
          </div>
          <button type="button" onClick={onClose} className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition hover:bg-slate-100 hover:text-slate-700" aria-label="Close list contacts">
            <X size={18} />
          </button>
        </div>

        {(Math.max(list.totalContacts ?? 0, total) > PAGE || search) && (
          <div className="border-b border-slate-100 px-4 py-2.5">
            <label className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-500 focus-within:ring-2 focus-within:ring-[#28A745]/30">
              <Search size={14} aria-hidden="true" />
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search this list by name or number"
                aria-label="Search this list"
                className="min-w-0 flex-1 bg-transparent text-sm text-slate-800 outline-none placeholder:text-slate-400"
              />
            </label>
          </div>
        )}

        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {loading && <div className="flex items-center justify-center gap-2 px-4 py-12 text-sm text-slate-400"><LoaderCircle size={16} className="animate-spin" />Loading contacts...</div>}
          {!loading && error && (
            <div className="px-4 py-12 text-center">
              <p className="text-sm text-red-500">{error}</p>
              <button type="button" onClick={() => setReloadKey((key) => key + 1)} className="mt-3 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-50">Try again</button>
            </div>
          )}
          {!loading && !error && !contacts.length && <p className="px-4 py-12 text-center text-sm text-slate-400">{debounced ? 'Nobody in this list matches that search.' : 'This list has no contacts yet.'}</p>}
          {!loading && !error && contacts.map((contact) => {
            const optedIn = contact.follow_up_opted_in === true && contact.do_not_contact !== true;
            const phoneIsValid = isValidPhoneNumber(contact.phone);
            const isWhatsAppIdentifier = isLikelyWhatsAppIdentifier(contact.phone);
            const displayName = getLeadDisplayName(contact.name, contact.phone);
            return (
              <div key={contact.id} className="flex items-center gap-3 rounded-xl px-3 py-3 transition hover:bg-slate-50">
                <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${optedIn ? 'bg-[#28A745]' : 'bg-slate-300'}`} title={optedIn ? 'Reachable and opted in' : 'Not opted in'} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-slate-800">{displayName}</p>
                  <p className={`truncate text-xs ${phoneIsValid || isWhatsAppIdentifier ? 'text-slate-500' : 'font-semibold text-red-600'}`}>{isWhatsAppIdentifier ? 'WhatsApp username' : (contact.phone || 'No phone number')}{!phoneIsValid && !isWhatsAppIdentifier && ' · Invalid phone number'}</p>
                </div>
                {optedIn && <CheckCircle2 size={15} className="shrink-0 text-[#28A745]" aria-label="Reachable and opted in" />}
              </div>
            );
          })}
          {!loading && !error && contacts.length < total && (
            <div className="px-3 py-3 text-center">
              <button type="button" onClick={loadMore} disabled={loadingMore} className="inline-flex items-center gap-2 rounded-lg border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-60">
                {loadingMore && <LoaderCircle size={13} className="animate-spin" />}
                {loadingMore ? 'Loading...' : `Show more (${total - contacts.length} left)`}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
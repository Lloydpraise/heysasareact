import { useEffect, useState } from 'react';
import { CloudOff, RefreshCw, WifiOff, X } from 'lucide-react';
import { checkConnection, getConnectionStatus, subscribeConnection } from '../../lib/connectionMonitor';

// One place that tells the customer when HeySasa cannot be reached, and when it is back.
//   offline     -> full screen "You are offline" page (they can still choose to look at what is already loaded)
//   unreachable -> a slim banner: the internet works, our servers are not answering
//   back online -> a short green "You are back online" note, and every screen reloads its data
export default function ConnectionStatus() {
  const [status, setStatus] = useState(getConnectionStatus);
  const [checking, setChecking] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [backOnline, setBackOnline] = useState(false);
  const [bannerHidden, setBannerHidden] = useState(false);   // the customer closed the banner (it comes back on the next drop)

  useEffect(() => subscribeConnection((next) => {
    setStatus((prev) => {
      if (next === 'online' && prev !== 'online') {
        setBackOnline(true);
        setTimeout(() => setBackOnline(false), 3500);
      }
      return next;
    });
    if (next !== 'offline') setDismissed(false);
    if (next === 'online') setBannerHidden(false);
  }), []);

  const retry = async () => {
    setChecking(true);
    const next = await checkConnection();
    setChecking(false);
    if (next === 'online') window.dispatchEvent(new CustomEvent('heysasa:reconnected', { detail: { from: 'manual' } }));
  };

  if (status === 'offline' && !dismissed) {
    return (
      <div role="alertdialog" aria-modal="true" aria-labelledby="offline-title" className="fixed inset-0 z-[1000] flex items-center justify-center bg-[var(--app-bg)]/95 px-6 backdrop-blur-sm">
        <div className="w-full max-w-sm text-center">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-slate-100">
            <WifiOff className="h-8 w-8 text-slate-500" aria-hidden="true" />
          </div>
          <h1 id="offline-title" className="mt-5 text-xl font-bold text-slate-900">You are offline</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            Check your Wi-Fi or mobile data. HeySasa keeps working in the background, and this page will reconnect on its own as soon as your internet is back.
          </p>
          <p className="mt-2 text-xs text-slate-400">Nothing you saved is lost. Changes you make while offline will not be saved.</p>
          <div className="mt-6 flex flex-col gap-2">
            <button type="button" onClick={retry} disabled={checking} className="flex h-11 items-center justify-center gap-2 rounded-xl bg-[#28A745] text-sm font-semibold text-white transition hover:bg-[#1f8d3d] disabled:opacity-60">
              <RefreshCw className={`h-4 w-4 ${checking ? 'animate-spin' : ''}`} aria-hidden="true" />
              {checking ? 'Checking...' : 'Try again'}
            </button>
            <button type="button" onClick={() => setDismissed(true)} className="h-10 rounded-xl text-sm font-semibold text-slate-500 hover:bg-slate-100">
              Keep looking at this page
            </button>
          </div>
        </div>
      </div>
    );
  }

  if ((status === 'offline' || status === 'unreachable') && !bannerHidden) {
    const offline = status === 'offline';
    return (
      <div role="status" className="fixed inset-x-0 top-0 z-[1000] flex justify-center px-3 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="flex w-full max-w-xl items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900 shadow-lg">
          {offline ? <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" /> : <CloudOff className="h-4 w-4 shrink-0" aria-hidden="true" />}
          <p className="min-w-0 flex-1">
            {offline
              ? 'You are offline. We will reconnect when your internet is back.'
              : 'We are having trouble reaching HeySasa. Your data is safe. We keep retrying, or try again in a few minutes.'}
          </p>
          <button type="button" onClick={retry} disabled={checking} className="shrink-0 rounded-lg bg-amber-900/10 px-2.5 py-1 text-xs font-semibold hover:bg-amber-900/20 disabled:opacity-60">
            {checking ? 'Checking...' : 'Retry'}
          </button>
          <button type="button" aria-label="Hide this message" onClick={() => setBannerHidden(true)} className="shrink-0 rounded-lg p-1 hover:bg-amber-900/10">
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>
    );
  }

  if (backOnline) {
    return (
      <div role="status" className="pointer-events-none fixed inset-x-0 top-0 z-[1000] flex justify-center px-3 pt-[max(0.5rem,env(safe-area-inset-top))]">
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[13px] font-medium text-emerald-800 shadow-lg">
          You are back online. Updating your data...
        </div>
      </div>
    );
  }

  return null;
}

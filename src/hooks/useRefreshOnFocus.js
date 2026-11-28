import { useEffect, useRef } from 'react';

// Runs `refresh` when the user comes back to the tab (or the window regains focus), at most once per `minGapMs`,
// and straight away when the internet comes back after a drop.
// Replaces setInterval polling on the home screen: nothing there changes while nobody is looking, so every timer tick
// was a billed Supabase request for a screen that was often in a background tab.
export default function useRefreshOnFocus(refresh, minGapMs = 15_000) {
  const refreshRef = useRef(refresh);
  const lastRunRef = useRef(0);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);

  useEffect(() => {
    lastRunRef.current = Date.now();
    const onWake = () => {
      if (document.visibilityState === 'hidden') return;
      if (Date.now() - lastRunRef.current < minGapMs) return;
      lastRunRef.current = Date.now();
      refreshRef.current?.();
    };
    // Back online after a drop: reload at once, whatever the gap, so nothing on screen stays stale or stuck on an error.
    const onReconnect = () => { lastRunRef.current = Date.now(); refreshRef.current?.(); };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);
    window.addEventListener('heysasa:reconnected', onReconnect);
    return () => {
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
      window.removeEventListener('heysasa:reconnected', onReconnect);
    };
  }, [minGapMs]);
}

// Calls `refresh` when the internet (or HeySasa) comes back after a drop, so a screen that failed to load while
// offline fills itself in without the customer reloading the page.
export function useReloadOnReconnect(refresh) {
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);
  useEffect(() => {
    const onReconnect = () => refreshRef.current?.();
    window.addEventListener('heysasa:reconnected', onReconnect);
    return () => window.removeEventListener('heysasa:reconnected', onReconnect);
  }, []);
}

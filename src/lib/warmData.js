// After the first screen has loaded, quietly fetch the data of the heavier screens (Analytics, Lists, Campaigns),
// so opening them for the first time is as quick as opening them again. Runs once per page load, when the browser
// is idle, and not on connections that ask to save data.
import { fetchCampaigns, getCachedCampaigns } from '../services/listsCampaignsService';

let warmed = false;

export function warmScreens(businessId) {
  if (warmed || !businessId || typeof window === 'undefined') return;
  if (navigator.connection?.saveData) return;
  warmed = true;
  const idle = window.requestIdleCallback ? (fn) => window.requestIdleCallback(fn, { timeout: 6000 }) : (fn) => setTimeout(fn, 2500);
  // Give the screen that is open now a clear head start, then warm one screen at a time. Firing all of them at once
  // (8+ database calls) on top of the screen's own requests made the small database time out (Jan 2027).
  const GAP_MS = 3000;
  setTimeout(() => idle(async () => {
    try {
      const [{ preloadAnalytics }, { preloadOverviewData }, { preloadLists }] = await Promise.all([
        import('../hooks/useAnalytics'),
        import('../hooks/useOverviewData'),
        import('../components/listsCampaigns/listsCache'),
      ]);
      const steps = [
        () => preloadOverviewData(businessId),
        () => preloadAnalytics(businessId),
        () => preloadLists(businessId),
        () => {
          const campaigns = getCachedCampaigns(businessId);
          if (!campaigns || Date.now() - campaigns.at > 60_000) fetchCampaigns(businessId).catch(() => {});
        },
      ];
      steps.forEach((step, i) => setTimeout(() => {
        if (document.visibilityState === 'hidden') return;   // nobody is looking: the screens load their own data later
        try { step(); } catch { /* only a head start */ }
      }, i * GAP_MS));
    } catch { /* only a head start; the screens load their own data anyway */ }
  }), 8000);
}

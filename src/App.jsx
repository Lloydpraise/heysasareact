import { Component, Suspense, useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import AppShell from './components/layout/AppShell';
import MobileShell from './components/mobile/MobileShell';
import { AssistantProvider } from './context/AssistantContext';
import { useIsMobile } from './hooks/useIsMobile';
import HomePage from './components/home/HomePage';
import LoginPage from './components/auth/LoginPage';
import SignupPage from './components/auth/SignupPage';
import ResetPasswordPage from './components/auth/ResetPasswordPage';
import InvitePage, { PENDING_INVITE_KEY } from './components/auth/InvitePage';
import { lazyPage, preloadPages } from './lib/lazyPage';
import { warmScreens } from './lib/warmData';
import { PageSkeleton } from './components/shared/Skeleton';
import { AccountProvider } from './context/AccountContext';
import { useAuth } from './context/useAuth';
import { useSetupStatus } from './hooks/useSetupStatus';
import { isOnboarding } from './components/home/setupGate';
import ConnectionStatus from './components/shared/ConnectionStatus';

// Each page is its own download, so the app opens after fetching only Home. Right after the app is up, the other pages
// are fetched quietly in the background (preloadPages), so moving between tabs never waits for a download either.
const LeadsPage = lazyPage(() => import('./components/leads/LeadsPage'));
const ListsCampaignsPage = lazyPage(() => import('./components/listsCampaigns/ListsCampaignsPage'));
const PreferencesPage = lazyPage(() => import('./components/preferences/PreferencesPage'));
const AnalyticsPage = lazyPage(() => import('./components/analytics/AnalyticsPage'));
const PlaygroundPage = lazyPage(() => import('./components/playground/PlaygroundPage'));
const ProductsPage = lazyPage(() => import('./components/products/ProductsPage'));
const TeamPage = lazyPage(() => import('./components/team/TeamPage'));
const LandingPage = lazyPage(() => import('./components/landing/LandingPage'));
const PricingPage = lazyPage(() => import('./components/landing/PricingPage'));
const PolicyPage = lazyPage(() => import('./components/policies/PolicyPage'));
const APP_PAGES = [LeadsPage, ListsCampaignsPage, AnalyticsPage, PreferencesPage, PlaygroundPage, ProductsPage, TeamPage];

function tabFromPath(path) {
  if (path.includes('/leads')) return 'leads';
  if (path.includes('/lists-campaigns')) return 'lists-campaigns';
  if (path.includes('/preferences')) return 'preferences';
  if (path.includes('/playground')) return 'playground';
  if (path.includes('/products')) return 'products';
  if (path.includes('/analytics')) return 'analytics';
  if (path.includes('/team')) return 'team';
  return 'home';   // Home is the first page, also for "/"
}

export class WorkspaceErrorBoundary extends Component {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error, info) {
    console.error('[Workspace] Rendering failed:', error, info.componentStack);
  }

  retry = () => this.setState({ hasError: false });

  render() {
    if (this.state.hasError) {
      return (
        <main role="alert" className="flex min-h-screen flex-col items-center justify-center gap-3 bg-[var(--app-bg)] px-6 text-center text-[var(--app-fg)]">
          <h1 className="text-lg font-semibold">This page did not load properly.</h1>
          <p className="max-w-md text-sm text-slate-500">Your data is safe. Try again, or reload the page. If it keeps happening, contact support and tell us what you were doing.</p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button type="button" onClick={this.retry} className="rounded-full bg-[#28A745] px-4 py-2 text-sm font-semibold text-white hover:bg-[#1f8d3d]">
              Try again
            </button>
            <button type="button" onClick={() => window.location.reload()} className="rounded-full border border-slate-200 px-4 py-2 text-sm font-semibold text-slate-600 hover:bg-slate-50">
              Reload page
            </button>
            <a href="/contact" className="rounded-full px-4 py-2 text-sm font-semibold text-[#28A745] hover:underline">Contact support</a>
          </div>
        </main>
      );
    }

    return this.props.children;
  }
}

// The existing logged-in app, lifted out of App() so it can be mounted as one
// route. Phones get MobileShell (top bar + bottom tabs); everything else keeps
// the original AppShell.
function AuthenticatedApp() {
  const { activeBusinessId } = useAuth();
  const isMobile = useIsMobile();
  // One setup check for the whole app: Home shows it, and until it is finished the sidebar stays locked.
  const setup = useSetupStatus(activeBusinessId);
  const locked = isOnboarding(setup.status);
  const [celebrate, setCelebrate] = useState(false);   // set when the owner finishes setup, so the sidebar can pop open
  // A WhatsApp account that was just created opens straight on the WhatsApp section, ready to connect its number.
  const [openWhatsApp] = useState(() => {
    try {
      const flag = sessionStorage.getItem('heysasa:open-whatsapp') === '1';
      sessionStorage.removeItem('heysasa:open-whatsapp');
      return flag;
    } catch { return false; }
  });
  const [preferencesSection, setPreferencesSection] = useState(openWhatsApp ? 'whatsapp' : 'followup');
  // On phones Preferences opens as a section list; this flag skips the list when
  // another screen deep-links straight into one section (e.g. Business settings).
  const [preferencesDirect, setPreferencesDirect] = useState(openWhatsApp);
  const [activeTab, setActiveTab] = useState(() => tabFromPath(window.location.pathname));
  // A campaign another screen asked to open ({ ruleId } for an auto campaign, { adKey } for an ad). The Lists & Campaigns
  // page clears it once it has acted on it.
  const [campaignRequest, setCampaignRequest] = useState(null);
  const clearCampaignRequest = useCallback(() => setCampaignRequest(null), []);
  // A lead another screen asked to open ({ leadId }), for example "Open chat" on Home. The Leads page clears it once it has acted on it.
  const [leadRequest, setLeadRequest] = useState(null);
  const clearLeadRequest = useCallback(() => setLeadRequest(null), []);

  // Update URL when active tab changes
  const handleTabChange = (tab) => {
    setActiveTab(tab);
    setPreferencesDirect(false);
    if (window.location.pathname !== `/${tab}`) window.history.pushState(null, '', `/${tab}`);
  };

  // Browser/phone Back button: keep the visible tab in step with the URL.
  useEffect(() => {
    const syncTab = () => setActiveTab(tabFromPath(window.location.pathname));
    window.addEventListener('popstate', syncTab);
    return () => window.removeEventListener('popstate', syncTab);
  }, []);

  // While locked, only Home (and Preferences, which Home itself links to for billing and WhatsApp) can be shown,
  // even if the owner typed another address.
  const shownTab = locked && activeTab !== 'home' && activeTab !== 'preferences' ? 'home' : activeTab;

  const renderMainContent = () => {
    switch (shownTab) {
      case 'home':
        return <HomePage setup={setup} onFinish={() => setCelebrate(true)} />;
      case 'leads':
        return <LeadsPage leadRequest={leadRequest} onLeadRequestHandled={clearLeadRequest} />;
      case 'lists-campaigns':
        return <ListsCampaignsPage campaignRequest={campaignRequest} onCampaignRequestHandled={clearCampaignRequest} />;
      case 'analytics':
        return <AnalyticsPage />;
      case 'preferences':
        return <PreferencesPage key={`${preferencesSection}-${preferencesDirect}`} initialSection={preferencesSection} startInSection={preferencesDirect} />;
      case 'playground':
        return <PlaygroundPage businessId={activeBusinessId} />;
      case 'products':
        return <ProductsPage />;
      case 'team':
        return <TeamPage />;
      default:
        return <HomePage setup={setup} onFinish={() => setCelebrate(true)} />;
    }
  };

  const openBusinessSettings = () => {
    setPreferencesSection('business');
    setPreferencesDirect(true);
    setActiveTab('preferences');
    window.history.pushState(null, '', '/preferences');
  };

  useEffect(() => {
    const handleOpenPreferences = (event) => {
      const section = event.detail?.section || 'followup';
      setPreferencesSection(section);
      setPreferencesDirect(true);
      setActiveTab('preferences');
      window.history.pushState(null, '', '/preferences');
    };

    window.addEventListener('heysasa:open-preferences', handleOpenPreferences);
    return () => window.removeEventListener('heysasa:open-preferences', handleOpenPreferences);
  }, []);

  // The assistant's "Take me there" button asks the app to switch page (it never reaches into pages itself).
  useEffect(() => {
    const handleNavigate = (event) => {
      const { tab, section } = event.detail || {};
      if (!tab) return;
      if (tab === 'preferences' && section) {
        setPreferencesSection(section);
        setPreferencesDirect(true);
        setActiveTab('preferences');
        window.history.pushState(null, '', '/preferences');
        return;
      }
      setActiveTab(tab);
      setPreferencesDirect(false);
      if (window.location.pathname !== `/${tab}`) window.history.pushState(null, '', `/${tab}`);
    };
    window.addEventListener('heysasa:navigate', handleNavigate);
    return () => window.removeEventListener('heysasa:navigate', handleNavigate);
  }, []);

  // "Open Hot campaign" and similar buttons on the Leads page: switch to Lists & Campaigns and hand over which campaign.
  useEffect(() => {
    const handleOpenCampaign = (event) => {
      const { ruleId, adKey, playbookId, section, listsGroup } = event.detail || {};
      if (!ruleId && !adKey && !playbookId && !section && !listsGroup) return;
      setCampaignRequest({ ruleId: ruleId || null, adKey: adKey || null, playbookId: playbookId || null, section: section || null, listsGroup: listsGroup || null, at: Date.now() });
      setActiveTab('lists-campaigns');
      setPreferencesDirect(false);
      if (window.location.pathname !== '/lists-campaigns') window.history.pushState(null, '', '/lists-campaigns');
    };
    window.addEventListener('heysasa:open-campaign', handleOpenCampaign);
    return () => window.removeEventListener('heysasa:open-campaign', handleOpenCampaign);
  }, []);

  // "Open chat" on Home: switch to Leads and hand over which lead to open.
  useEffect(() => {
    const handleOpenLead = (event) => {
      // { leadId } opens one lead; { view, type } opens Leads already filtered; { drawer: 'approvals' } opens that drawer.
      const { leadId = null, view = null, type = null, drawer = null } = event.detail || {};
      if (leadId === null && !view && !type && !drawer) return;
      setLeadRequest({ leadId, view, type, drawer, at: Date.now() });
      setActiveTab('leads');
      setPreferencesDirect(false);
      if (window.location.pathname !== '/leads') window.history.pushState(null, '', '/leads');
    };
    window.addEventListener('heysasa:open-lead', handleOpenLead);
    return () => window.removeEventListener('heysasa:open-lead', handleOpenLead);
  }, []);

  useEffect(() => preloadPages(APP_PAGES), []);
  // And their data: Analytics, Lists and Campaigns are fetched quietly once the first screen is up.
  useEffect(() => { if (!locked) warmScreens(activeBusinessId); }, [activeBusinessId, locked]);

  const Shell = isMobile ? MobileShell : AppShell;
  return (
    <AssistantProvider businessId={activeBusinessId} page={shownTab}>
      <Shell activeTab={shownTab} setActiveTab={handleTabChange} onBusinessClick={openBusinessSettings} locked={locked} celebrate={celebrate}>
        <Suspense fallback={<PageSkeleton />}>{renderMainContent()}</Suspense>
      </Shell>
    </AssistantProvider>
  );
}

// CHANGED: heysasa.co.ke's root used to always render either LoginPage
// or the app directly — there was no landing page and no dedicated
// routes for login/signup. Now:
//   "/"       -> the public landing page when logged out, the app when
//                logged in (AuthenticatedApp still owns its own internal
//                tab paths like /leads, /analytics, etc. — untouched)
//   "/login"  -> its own page, always
//   "/signup" -> its own page (placeholder — real signup isn't built
//                yet), always
// A logged-in visitor who lands on /login or /signup is bounced to "/"
// rather than shown a page that makes no sense to someone already in.
function readPendingInvite() {
  try { return localStorage.getItem(PENDING_INVITE_KEY); } catch { return null; }
}

// Someone opened an invite link while signed out, then signed in: take them back to the invite to finish joining.
function PendingInviteGate({ children }) {
  const pending = readPendingInvite();
  if (pending) return <Navigate to={`/invite/${encodeURIComponent(pending)}`} replace />;
  return children;
}

export default function App() {
  const { user, loading } = useAuth();

  if (loading) {
    return (
      <>
        <ConnectionStatus />
        <div className="flex min-h-screen items-center justify-center bg-[var(--app-bg)] text-sm text-slate-500">Loading workspace...</div>
      </>
    );
  }

  return (
    <BrowserRouter>
      <ConnectionStatus />
      <Suspense fallback={<div className="min-h-screen bg-[var(--app-bg)]" />}>
      <Routes>
        <Route path="/login" element={user ? <Navigate to="/" replace /> : <LoginPage />} />
        <Route path="/signup" element={user ? <Navigate to="/" replace /> : <SignupPage />} />
        <Route path="/reset-password" element={<ResetPasswordPage />} />
        <Route path="/pricing" element={<PricingPage />} />
        <Route path="/terms" element={<PolicyPage page="terms" />} />
        <Route path="/privacy" element={<PolicyPage page="privacy" />} />
        <Route path="/contact" element={<PolicyPage page="contact" />} />
        <Route path="/contact-us" element={<PolicyPage page="contact" />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="*" element={user ? <PendingInviteGate><AccountProvider><WorkspaceErrorBoundary><AuthenticatedApp /></WorkspaceErrorBoundary></AccountProvider></PendingInviteGate> : <LandingPage />} />
      </Routes>
      </Suspense>
    </BrowserRouter>
  );
}

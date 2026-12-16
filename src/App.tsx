import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, Loader2, RefreshCw } from 'lucide-react';
import type {
  AppConfigView,
  AppIdea,
  AppSummary,
  GoogleConnectorStatus,
  PersonalHarnessSnapshot,
} from '../shared/contracts.js';
import { apiGetConfig, apiGetPersonalHarness } from './lib/api.js';
import {
  getAuthState,
  initAuth,
  signOut,
  subscribeAuth,
  type AuthState,
} from './lib/supabaseAuth.js';
import { apiListApps } from './features/apps/appsApi.js';
import {
  apiGetGitHubConnectorStatus,
  apiGetGoogleConnectorStatus,
  apiGetMcpCatalog,
} from './features/connectors/connectorsApi.js';
import { apiGetResearchFindings } from './features/research/researchApi.js';
import { AuthGate } from './components/AuthGate.js';
import {
  MobileTopBar,
  Sidebar,
  type MemorySection,
  type NavRoute,
} from './components/Sidebar.js';
import { SettingsModal } from './components/SettingsModal.js';
import { ChatPage } from './features/chat/ChatPage.js';
import { OnboardingPage } from './features/onboarding/OnboardingPage.js';
import { ConnectorsPage } from './features/connectors/ConnectorsPage.js';
import { ResearchPage } from './features/research/ResearchPage.js';
import { GraphPage } from './features/graph/GraphPage.js';
import { AppsPage } from './features/apps/AppsPage.js';
import { AdvancedDrawer } from './features/advanced/AdvancedDrawer.js';
import { PublicAgentPage } from './features/public/PublicAgentPage.js';
import { SharedAppPage } from './features/public/SharedAppPage.js';

type StandaloneRoute =
  | { kind: 'public-agent'; handle: string }
  | { kind: 'shared-app'; slug: string }
  | null;

function resolveStandaloneRoute(pathname: string): StandaloneRoute {
  const publicMatch = /^\/u\/([^/]+)\/?$/.exec(pathname);
  if (publicMatch?.[1]) {
    try {
      return { kind: 'public-agent', handle: decodeURIComponent(publicMatch[1]) };
    } catch {
      return { kind: 'public-agent', handle: publicMatch[1] };
    }
  }

  const sharedMatch = /^\/s\/([^/]+)\/?$/.exec(pathname);
  if (sharedMatch?.[1]) {
    try {
      return { kind: 'shared-app', slug: decodeURIComponent(sharedMatch[1]) };
    } catch {
      return { kind: 'shared-app', slug: sharedMatch[1] };
    }
  }

  return null;
}

export function App() {
  const [pathname, setPathname] = useState(() =>
    typeof window !== 'undefined' ? window.location.pathname : '/',
  );

  useEffect(() => {
    const onPopState = () => setPathname(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const standalone = useMemo(() => resolveStandaloneRoute(pathname), [pathname]);

  const [authState, setAuthState] = useState<AuthState>(() => getAuthState());
  const [route, setRoute] = useState<NavRoute>({ kind: 'chat' });
  const [config, setConfig] = useState<AppConfigView | null>(null);
  const [snapshot, setSnapshot] = useState<PersonalHarnessSnapshot | null>(null);
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [googleStatus, setGoogleStatus] = useState<GoogleConnectorStatus | null>(null);
  const [connectedConnectorsCount, setConnectedConnectorsCount] = useState(0);
  const [researchPending, setResearchPending] = useState(0);
  const [oauthBanner, setOauthBanner] = useState<{
    status: 'connected' | 'error';
    message?: string;
  } | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  const [loadError, setLoadError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [pendingIdea, setPendingIdea] = useState<AppIdea | null>(null);
  const [pendingCustomPrompt, setPendingCustomPrompt] = useState<string | null>(null);
  const [openCreateSignal, setOpenCreateSignal] = useState(0);
  const [refreshSignal, setRefreshSignal] = useState(0);

  useEffect(() => {
    const unsubscribe = subscribeAuth(setAuthState);
    void initAuth();
    return unsubscribe;
  }, []);

  const authReady =
    authState.initialized && (!authState.cloudMode || Boolean(authState.user));

  const loadBootstrap = useCallback(
    async (isInitial = false) => {
      if (!authReady) return;
      setLoadError(null);
      try {
        const [cfg, harness, appsRes, gStatus, ghStatus, mcpRes, researchRes] =
          await Promise.all([
            apiGetConfig(),
            apiGetPersonalHarness(),
            apiListApps(),
            apiGetGoogleConnectorStatus().catch(() => null),
            apiGetGitHubConnectorStatus().catch(() => null),
            apiGetMcpCatalog().catch(() => null),
            apiGetResearchFindings().catch(() => null),
          ]);
        setConfig(cfg);
        setSnapshot(harness);
        setApps(appsRes.apps);
        if (gStatus) setGoogleStatus(gStatus);
        const totalConnected =
          (gStatus?.connected ? 1 : 0) +
          (ghStatus?.connected ? 1 : 0) +
          (mcpRes ? mcpRes.items.filter((item) => item.connected).length : 0);
        setConnectedConnectorsCount(totalConnected);
        if (researchRes) {
          setResearchPending(
            researchRes.findings.filter((f) => f.status === 'pending').length,
          );
        }
        if (isInitial && !cfg.activeKeyConfigured) {
          setSettingsOpen(true);
        }
      } catch (err) {
        setLoadError(
          err instanceof Error ? err.message : 'Erro ao conectar com o servidor local.',
        );
      }
    },
    [authReady],
  );

  useEffect(() => {
    if (standalone) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get('connector') === 'google') {
      const status = params.get('status');
      const message = params.get('message') ?? undefined;
      if (status === 'connected' || status === 'error') {
        setOauthBanner({ status, message });
      }
      setRoute({ kind: 'memory', section: 'connectors' });
      window.history.replaceState({}, '', window.location.pathname);
    }
    const appParam = params.get('app');
    if (appParam) {
      setRoute({ kind: 'apps', appId: appParam });
      window.history.replaceState({}, '', window.location.pathname);
    }
  }, [standalone]);

  useEffect(() => {
    if (standalone || !authReady) return;
    void loadBootstrap(true);
  }, [standalone, authReady, authState.user?.id, loadBootstrap]);

  const handleChangeMemorySection = useCallback((section: MemorySection) => {
    setRoute({ kind: 'memory', section });
  }, []);

  const handleSelectAppId = useCallback((appId: string | null) => {
    setRoute({ kind: 'apps', appId });
  }, []);

  const handleCreateAppFromIdea = useCallback((idea: AppIdea) => {
    setPendingCustomPrompt(null);
    setPendingIdea(idea);
    setRoute({ kind: 'apps', appId: null });
  }, []);

  const handleCreateCustomApp = useCallback((prompt: string) => {
    setPendingIdea(null);
    setPendingCustomPrompt(prompt);
    setRoute({ kind: 'apps', appId: null });
  }, []);

  const handleNewAppFromSidebar = useCallback(() => {
    setPendingIdea(null);
    setPendingCustomPrompt(null);
    setRoute({ kind: 'apps', appId: null });
    setOpenCreateSignal((n) => n + 1);
  }, []);

  const handleClearPendingCreate = useCallback(() => {
    setPendingIdea(null);
    setPendingCustomPrompt(null);
  }, []);

  const handleHarnessMutated = useCallback(() => {
    setRefreshSignal((n) => n + 1);
    void loadBootstrap(false);
  }, [loadBootstrap]);

  const handleSignOut = useCallback(() => {
    void signOut().then(() => {
      setConfig(null);
      setSnapshot(null);
      setApps([]);
      setGoogleStatus(null);
      setConnectedConnectorsCount(0);
      setResearchPending(0);
    });
  }, []);

  if (standalone?.kind === 'public-agent') {
    return <PublicAgentPage handle={standalone.handle} />;
  }

  if (standalone?.kind === 'shared-app') {
    return (
      <SharedAppPage
        slug={standalone.slug}
        onForked={(appId) => {
          window.history.pushState({}, '', '/');
          setPathname('/');
          setRoute({ kind: 'apps', appId });
          setRefreshSignal((n) => n + 1);
          void loadBootstrap(false);
        }}
      />
    );
  }

  if (!authState.initialized || (authState.cloudMode && authState.loading)) {
    return (
      <div className="flex min-h-[100dvh] items-center justify-center bg-[#FAFAFA] text-zinc-600">
        <div className="flex items-center gap-2.5 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-blue-700" />
          <span>Carregando FANYA...</span>
        </div>
      </div>
    );
  }

  if (authState.cloudMode && !authState.user) {
    return (
      <AuthGate
        initialError={authState.error}
        onSuccess={() => {
          void loadBootstrap(true);
        }}
      />
    );
  }

  const counts = {
    privateCount: snapshot?.privateConcepts.length ?? 0,
    skillsCount: snapshot?.skills.length ?? 0,
    publicPending:
      snapshot?.publicCandidates.filter((c) => c.status === 'pending').length ?? 0,
    publicPublished: snapshot?.publicConcepts.length ?? 0,
    ideasCount: snapshot?.appIdeas.length ?? 0,
  };

  const activeKeyConfigured = config?.activeKeyConfigured ?? false;
  const activeTab: 'memory' | 'apps' = route.kind === 'apps' ? 'apps' : 'memory';
  const activeAppId = route.kind === 'apps' ? route.appId : null;

  return (
    <div className="flex min-h-[100dvh] bg-[#FAFAFA] text-zinc-900">
      <Sidebar
        route={route}
        onNavigate={setRoute}
        counts={counts}
        isProcessing={isProcessing}
        googleConnected={Boolean(googleStatus?.connected)}
        connectedConnectorsCount={connectedConnectorsCount}
        researchPending={researchPending}
        apps={apps}
        onNewApp={handleNewAppFromSidebar}
        config={config}
        onOpenSettings={() => setSettingsOpen(true)}
        advancedOpen={advancedOpen}
        onToggleAdvanced={() => setAdvancedOpen((v) => !v)}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        cloudUserEmail={authState.cloudMode ? authState.user?.email ?? null : null}
        onSignOut={authState.cloudMode ? handleSignOut : undefined}
      />

      <div className="flex min-h-[100dvh] min-w-0 flex-1 flex-col bg-white">
        <MobileTopBar
          route={route}
          apps={apps}
          onOpenMenu={() => setMobileNavOpen(true)}
          onToggleAdvanced={() => setAdvancedOpen((v) => !v)}
          advancedOpen={advancedOpen}
          isProcessing={isProcessing}
        />

        {loadError && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2.5 text-sm text-rose-700 sm:px-6">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>{loadError}</span>
            </div>
            <button
              type="button"
              onClick={() => void loadBootstrap(false)}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-rose-200 bg-white px-2.5 py-1 text-xs font-medium text-rose-700 hover:bg-rose-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Tentar novamente
            </button>
          </div>
        )}

        <main className="flex min-h-0 flex-1 flex-col">
          {route.kind === 'chat' ? (
            <ChatPage
              activeKeyConfigured={activeKeyConfigured}
              onOpenSettings={() => setSettingsOpen(true)}
              onNavigate={setRoute}
              onMemoryUpdated={handleHarnessMutated}
              onAppsUpdated={handleHarnessMutated}
            />
          ) : route.kind === 'memory' ? (
            route.section === 'connectors' ? (
              <ConnectorsPage
                activeKeyConfigured={activeKeyConfigured}
                onOpenSettings={() => setSettingsOpen(true)}
                onStatusChanged={setGoogleStatus}
                onConnectedCountChanged={setConnectedConnectorsCount}
                onMemoryUpdated={handleHarnessMutated}
                onProcessingChanged={setIsProcessing}
                oauthBanner={oauthBanner}
                onClearOauthBanner={() => setOauthBanner(null)}
              />
            ) : route.section === 'research' ? (
              <ResearchPage
                activeKeyConfigured={activeKeyConfigured}
                onOpenSettings={() => setSettingsOpen(true)}
                onMemoryUpdated={handleHarnessMutated}
                onPendingCountChanged={setResearchPending}
                onProcessingChanged={setIsProcessing}
              />
            ) : route.section === 'graph' ? (
              <GraphPage
                activeKeyConfigured={activeKeyConfigured}
                onOpenSettings={() => setSettingsOpen(true)}
                refreshSignal={refreshSignal}
              />
            ) : (
              <OnboardingPage
                section={route.section}
                onChangeSection={handleChangeMemorySection}
                activeKeyConfigured={activeKeyConfigured}
                onOpenSettings={() => setSettingsOpen(true)}
                onCreateAppFromIdea={handleCreateAppFromIdea}
                onCreateCustomApp={handleCreateCustomApp}
                onSnapshotChanged={setSnapshot}
                onProcessingChanged={setIsProcessing}
                refreshSignal={refreshSignal}
              />
            )
          ) : (
            <AppsPage
              activeKeyConfigured={activeKeyConfigured}
              onOpenSettings={() => setSettingsOpen(true)}
              pendingIdea={pendingIdea}
              pendingCustomPrompt={pendingCustomPrompt}
              onClearPendingCreate={handleClearPendingCreate}
              selectedAppId={route.appId}
              onSelectAppId={handleSelectAppId}
              openCreateSignal={openCreateSignal}
              onAppsChanged={setApps}
              refreshSignal={refreshSignal}
            />
          )}
        </main>
      </div>

      <SettingsModal
        open={settingsOpen}
        config={config}
        onClose={() => setSettingsOpen(false)}
        onSaved={(next) => setConfig(next)}
      />

      <AdvancedDrawer
        open={advancedOpen}
        onClose={() => setAdvancedOpen(false)}
        activeTab={activeTab}
        activeAppId={activeAppId}
        onHarnessMutated={handleHarnessMutated}
      />
    </div>
  );
}

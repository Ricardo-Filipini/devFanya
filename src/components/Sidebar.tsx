import { useEffect, useRef } from 'react';
import {
  AppWindow,
  FolderOpen,
  Globe,
  LayoutGrid,
  Lightbulb,
  Loader2,
  Lock,
  LogOut,
  Menu,
  MessageSquare,
  Network,
  Plug,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
  Upload,
  X,
} from 'lucide-react';
import type { AppConfigView, AppSummary, ProviderId } from '../../shared/contracts.js';

export type MemorySection =
  | 'import'
  | 'connectors'
  | 'research'
  | 'private'
  | 'graph'
  | 'skills'
  | 'public'
  | 'ideas';

export type NavRoute =
  | { kind: 'chat' }
  | { kind: 'memory'; section: MemorySection }
  | { kind: 'apps'; appId: string | null };

export interface SidebarProps {
  route: NavRoute;
  onNavigate: (next: NavRoute) => void;
  counts: {
    privateCount: number;
    skillsCount: number;
    publicPending: number;
    publicPublished: number;
    ideasCount: number;
  };
  isProcessing: boolean;
  googleConnected?: boolean;
  connectedConnectorsCount?: number;
  researchPending?: number;
  apps: AppSummary[];
  onNewApp: () => void;
  config: AppConfigView | null;
  onOpenSettings: () => void;
  advancedOpen: boolean;
  onToggleAdvanced: () => void;
  mobileOpen?: boolean;
  onCloseMobile?: () => void;
  cloudUserEmail?: string | null;
  onSignOut?: () => void;
}

export interface MobileTopBarProps {
  route: NavRoute;
  apps: AppSummary[];
  onOpenMenu: () => void;
  onToggleAdvanced: () => void;
  advancedOpen: boolean;
  isProcessing?: boolean;
}

const PROVIDER_SHORT_LABELS: Record<ProviderId, string> = {
  openrouter: 'OpenRouter',
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Anthropic',
};

const MEMORY_SECTION_TITLES: Record<MemorySection, string> = {
  import: 'Importar',
  connectors: 'Conectores',
  research: 'Pesquisa Web',
  private: 'Privado',
  graph: 'Mapa',
  skills: 'Regras',
  public: 'Público',
  ideas: 'Sugestões',
};

export function getRouteTitle(route: NavRoute, apps: AppSummary[]): string {
  if (route.kind === 'chat') {
    return 'Chat';
  }
  if (route.kind === 'memory') {
    return MEMORY_SECTION_TITLES[route.section];
  }
  if (!route.appId) {
    return 'Todos os apps';
  }
  const found = apps.find((app) => app.id === route.appId);
  return found?.name || 'App';
}

function formatShortModelLabel(rawModel: string, provider: ProviderId): string {
  const trimmed = rawModel.trim();
  if (!trimmed) return '';

  let shortModel = trimmed.replace(
    /^(?:openrouter|google|anthropic|nvidia|z-ai|openai|meta-llama|deepseek|qwen|mistralai)\//i,
    '',
  );
  if (shortModel === trimmed && shortModel.includes('/')) {
    shortModel = shortModel.slice(shortModel.indexOf('/') + 1);
  }
  if (provider === 'gemini') {
    shortModel = shortModel.replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i, '');
  }
  return shortModel;
}

function formatConfigStatus(config: AppConfigView | null): string {
  if (!config || !config.activeKeyConfigured) {
    return 'Configurar chave';
  }
  const providerLabel = PROVIDER_SHORT_LABELS[config.provider];
  const rawModel = (config.fastModel || config.builderModel || '').trim();
  if (!rawModel) return providerLabel;

  const shortModel = formatShortModelLabel(rawModel, config.provider);
  return shortModel ? `${providerLabel} · ${shortModel}` : providerLabel;
}

export function MobileTopBar({
  route,
  apps,
  onOpenMenu,
  onToggleAdvanced,
  advancedOpen,
  isProcessing = false,
}: MobileTopBarProps) {
  const currentTitle = getRouteTitle(route, apps);

  return (
    <header className="sticky top-0 z-30 flex h-13 shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-white/95 px-2 backdrop-blur-xs md:hidden">
      <div className="flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          onClick={onOpenMenu}
          aria-label="Abrir navegação"
          className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-950 active:translate-y-[0.5px]"
        >
          <Menu className="h-5 w-5" />
        </button>

        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 text-xs font-semibold tracking-tight text-zinc-400">
            FANYA
          </span>
          <span aria-hidden="true" className="text-zinc-300">
            /
          </span>
          <span className="truncate text-sm font-semibold tracking-tight text-zinc-900">
            {currentTitle}
          </span>
          {isProcessing && (
            <Loader2
              className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-700"
              aria-label="Processando"
            />
          )}
        </div>
      </div>

      <button
        type="button"
        onClick={onToggleAdvanced}
        aria-pressed={advancedOpen}
        className={`inline-flex min-h-[44px] shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition-colors active:translate-y-[0.5px] ${
          advancedOpen
            ? 'bg-blue-50 text-blue-700 ring-1 ring-blue-200'
            : 'text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
        }`}
      >
        <FolderOpen className="h-4 w-4 shrink-0" />
        <span>Arquivos</span>
      </button>
    </header>
  );
}

interface SidebarContentProps extends SidebarProps {
  isMobileDrawer: boolean;
  onActionDone?: () => void;
}

function SidebarContent({
  route,
  onNavigate,
  counts,
  isProcessing,
  googleConnected = false,
  connectedConnectorsCount,
  researchPending = 0,
  apps,
  onNewApp,
  config,
  onOpenSettings,
  advancedOpen,
  onToggleAdvanced,
  isMobileDrawer,
  onActionDone,
  cloudUserEmail,
  onSignOut,
}: SidebarContentProps) {
  const isChatActive = route.kind === 'chat';
  const isMemoryActive = (section: MemorySection) =>
    route.kind === 'memory' && route.section === section;

  const isAllAppsActive = route.kind === 'apps' && route.appId === null;
  const isAppActive = (appId: string) => route.kind === 'apps' && route.appId === appId;

  const keyConfigured = Boolean(config?.activeKeyConfigured);
  const configStatusText = formatConfigStatus(config);

  const totalConnectedConnectors =
    connectedConnectorsCount !== undefined ? connectedConnectorsCount : googleConnected ? 1 : 0;

  const navigateAndClose = (next: NavRoute) => {
    onNavigate(next);
    onActionDone?.();
  };

  const navItemClass = (active: boolean) =>
    `relative flex w-full items-center justify-between gap-2 rounded-md px-2.5 text-left text-sm transition-colors ${
      isMobileDrawer ? 'min-h-[44px] py-2' : 'py-1.5'
    } ${
      active
        ? 'bg-white font-medium text-zinc-950 shadow-2xs ring-1 ring-zinc-200/80'
        : 'text-zinc-600 hover:bg-zinc-200/60 hover:text-zinc-900'
    }`;

  const iconClass = (active: boolean) =>
    `h-4 w-4 shrink-0 transition-colors ${active ? 'text-blue-700' : 'text-zinc-500'}`;

  const activeIndicator = (active: boolean) =>
    active ? (
      <span
        aria-hidden="true"
        className="absolute inset-y-1.5 left-0 w-0.5 rounded-r bg-blue-700"
      />
    ) : null;

  const counterClass = (active: boolean) =>
    `font-mono text-[11px] tabular-nums ${active ? 'text-zinc-600' : 'text-zinc-400'}`;

  return (
    <div className="flex h-full w-full flex-col">
      {/* Top wordmark */}
      <div className="flex h-13 shrink-0 items-center justify-between border-b border-zinc-200 px-4">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold tracking-tight text-zinc-900">FANYA</span>
          <span className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[10px] font-medium tabular-nums text-zinc-500">
            {cloudUserEmail ? 'cloud' : 'local'}
          </span>
        </div>

        {isMobileDrawer && onActionDone && (
          <button
            type="button"
            onClick={onActionDone}
            aria-label="Fechar navegação"
            className="-mr-2 inline-flex h-11 w-11 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-200/60 hover:text-zinc-900"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      {/* Main navigation */}
      <nav aria-label="Navegação principal" className="flex-1 space-y-5 overflow-y-auto px-2.5 py-3.5">
        {/* Primary Home: Chat */}
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => navigateAndClose({ kind: 'chat' })}
            aria-current={isChatActive ? 'page' : undefined}
            className={navItemClass(isChatActive)}
          >
            {activeIndicator(isChatActive)}
            <span className="flex min-w-0 items-center gap-2">
              <MessageSquare
                size={15}
                className={`shrink-0 transition-colors ${isChatActive ? 'text-blue-700' : 'text-zinc-500'}`}
              />
              <span className="truncate">Chat</span>
            </span>
          </button>
        </div>

        {/* Memória group */}
        <div>
          <p className="mb-1.5 px-2.5 text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Memória
          </p>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'import' })}
              aria-current={isMemoryActive('import') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('import'))}
            >
              {activeIndicator(isMemoryActive('import'))}
              <span className="flex min-w-0 items-center gap-2">
                <Upload className={iconClass(isMemoryActive('import'))} />
                <span className="truncate">Importar</span>
              </span>
              {isProcessing && (
                <Loader2
                  className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-700"
                  aria-label="Processando"
                />
              )}
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'connectors' })}
              aria-current={isMemoryActive('connectors') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('connectors'))}
            >
              {activeIndicator(isMemoryActive('connectors'))}
              <span className="flex min-w-0 items-center gap-2">
                <Plug className={iconClass(isMemoryActive('connectors'))} />
                <span className="truncate">Conectores</span>
              </span>
              {totalConnectedConnectors > 0 && (
                <span
                  title={
                    totalConnectedConnectors === 1
                      ? '1 conector ativo'
                      : `${totalConnectedConnectors} conectores ativos`
                  }
                  aria-label={
                    totalConnectedConnectors === 1
                      ? '1 conector ativo'
                      : `${totalConnectedConnectors} conectores ativos`
                  }
                  className="inline-flex shrink-0 items-center gap-1.5"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                  {totalConnectedConnectors > 1 && (
                    <span className="font-mono text-[11px] tabular-nums text-zinc-500">
                      {totalConnectedConnectors}
                    </span>
                  )}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'research' })}
              aria-current={isMemoryActive('research') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('research'))}
            >
              {activeIndicator(isMemoryActive('research'))}
              <span className="flex min-w-0 items-center gap-2">
                <Search className={iconClass(isMemoryActive('research'))} />
                <span className="truncate">Pesquisa Web</span>
              </span>
              {researchPending > 0 && (
                <span
                  title={`${researchPending} aguardando confirmação`}
                  className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-amber-800"
                >
                  {researchPending}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'private' })}
              aria-current={isMemoryActive('private') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('private'))}
            >
              {activeIndicator(isMemoryActive('private'))}
              <span className="flex min-w-0 items-center gap-2">
                <Lock className={iconClass(isMemoryActive('private'))} />
                <span className="truncate">Privado</span>
              </span>
              <span className={counterClass(isMemoryActive('private'))}>{counts.privateCount}</span>
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'graph' })}
              aria-current={isMemoryActive('graph') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('graph'))}
            >
              {activeIndicator(isMemoryActive('graph'))}
              <span className="flex min-w-0 items-center gap-2">
                <Network
                  size={15}
                  className={`shrink-0 transition-colors ${
                    isMemoryActive('graph') ? 'text-blue-700' : 'text-zinc-500'
                  }`}
                />
                <span className="truncate">Mapa</span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'skills' })}
              aria-current={isMemoryActive('skills') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('skills'))}
            >
              {activeIndicator(isMemoryActive('skills'))}
              <span className="flex min-w-0 items-center gap-2">
                <SlidersHorizontal className={iconClass(isMemoryActive('skills'))} />
                <span className="truncate">Regras</span>
              </span>
              <span className={counterClass(isMemoryActive('skills'))}>{counts.skillsCount}</span>
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'public' })}
              aria-current={isMemoryActive('public') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('public'))}
            >
              {activeIndicator(isMemoryActive('public'))}
              <span className="flex min-w-0 items-center gap-2">
                <Globe className={iconClass(isMemoryActive('public'))} />
                <span className="truncate">Público</span>
              </span>
              {counts.publicPending > 0 ? (
                <span
                  title={`${counts.publicPending} aguardando revisão`}
                  className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-amber-800"
                >
                  {counts.publicPending}
                </span>
              ) : (
                <span className={counterClass(isMemoryActive('public'))}>
                  {counts.publicPublished}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'memory', section: 'ideas' })}
              aria-current={isMemoryActive('ideas') ? 'page' : undefined}
              className={navItemClass(isMemoryActive('ideas'))}
            >
              {activeIndicator(isMemoryActive('ideas'))}
              <span className="flex min-w-0 items-center gap-2">
                <Lightbulb className={iconClass(isMemoryActive('ideas'))} />
                <span className="truncate">Sugestões</span>
              </span>
              <span className={counterClass(isMemoryActive('ideas'))}>{counts.ideasCount}</span>
            </button>
          </div>
        </div>

        {/* Apps group */}
        <div>
          <div className="mb-1.5 flex items-center justify-between px-2.5">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">Apps</p>
            <button
              type="button"
              onClick={() => {
                onNewApp();
                onActionDone?.();
              }}
              title="Novo app"
              aria-label="Novo app"
              className={`inline-flex items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-200/70 hover:text-blue-700 ${
                isMobileDrawer ? 'h-9 w-9' : 'h-6 w-6'
              }`}
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>

          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => navigateAndClose({ kind: 'apps', appId: null })}
              aria-current={isAllAppsActive ? 'page' : undefined}
              className={navItemClass(isAllAppsActive)}
            >
              {activeIndicator(isAllAppsActive)}
              <span className="flex min-w-0 items-center gap-2">
                <LayoutGrid className={iconClass(isAllAppsActive)} />
                <span className="truncate">Todos os apps</span>
              </span>
              {apps.length > 0 && (
                <span className={counterClass(isAllAppsActive)}>{apps.length}</span>
              )}
            </button>

            {apps.map((app) => {
              const active = isAppActive(app.id);
              return (
                <button
                  key={app.id}
                  type="button"
                  onClick={() => navigateAndClose({ kind: 'apps', appId: app.id })}
                  aria-current={active ? 'page' : undefined}
                  title={app.name}
                  className={navItemClass(active)}
                >
                  {activeIndicator(active)}
                  <span className="flex min-w-0 items-center gap-2">
                    <AppWindow className={iconClass(active)} />
                    <span className="truncate">{app.name}</span>
                  </span>
                  {app.hasPendingProposal && (
                    <span
                      title="Correção pendente"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-600"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </nav>

      {/* Fixed footer */}
      <div className="shrink-0 space-y-1 border-t border-zinc-200 p-2.5">
        <button
          type="button"
          onClick={() => {
            onOpenSettings();
            onActionDone?.();
          }}
          className={`flex w-full flex-col rounded-md px-2.5 text-left transition-colors hover:bg-zinc-200/60 ${
            isMobileDrawer ? 'min-h-[44px] justify-center py-2' : 'py-1.5'
          }`}
        >
          <span className="flex w-full items-center justify-between gap-2 text-sm font-medium text-zinc-700">
            <span className="flex items-center gap-2">
              <Settings className="h-4 w-4 shrink-0 text-zinc-500" />
              <span>Configurações</span>
            </span>
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                keyConfigured ? 'bg-emerald-600' : 'bg-amber-600'
              }`}
              title={keyConfigured ? 'Conectado' : 'Chave não configurada'}
            />
          </span>
          <span className="mt-0.5 truncate pl-6 font-mono text-[11px] text-zinc-500">
            {configStatusText}
          </span>
        </button>

        <button
          type="button"
          onClick={() => {
            onToggleAdvanced();
            onActionDone?.();
          }}
          aria-pressed={advancedOpen}
          className={navItemClass(advancedOpen)}
        >
          {activeIndicator(advancedOpen)}
          <span className="flex min-w-0 items-center gap-2">
            <FolderOpen className={iconClass(advancedOpen)} />
            <span className="truncate">Arquivos</span>
          </span>
        </button>

        {cloudUserEmail && (
          <div className="mt-1 flex items-center justify-between gap-2 border-t border-zinc-200/80 px-2.5 pt-2 pb-0.5">
            <span
              title={cloudUserEmail}
              className="min-w-0 truncate text-xs text-zinc-500"
            >
              {cloudUserEmail}
            </span>
            {onSignOut && (
              <button
                type="button"
                onClick={() => {
                  onSignOut();
                  onActionDone?.();
                }}
                title="Sair da conta"
                className={`inline-flex shrink-0 items-center gap-1 rounded-md px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-200/70 hover:text-zinc-950 ${
                  isMobileDrawer ? 'min-h-[36px]' : 'min-h-[26px]'
                }`}
              >
                <LogOut className="h-3.5 w-3.5" />
                <span>Sair</span>
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function Sidebar(props: SidebarProps) {
  const { mobileOpen = false, onCloseMobile } = props;
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    if (mobileOpen && !dialog.open) {
      dialog.showModal();
    } else if (!mobileOpen && dialog.open) {
      dialog.close();
    }
  }, [mobileOpen]);

  const handleClose = () => {
    onCloseMobile?.();
  };

  return (
    <>
      {/* Desktop Rail (>= 768px) */}
      <aside className="sticky top-0 hidden h-[100dvh] w-60 shrink-0 select-none flex-col border-r border-zinc-200 bg-[#F4F4F5] md:flex">
        <SidebarContent {...props} isMobileDrawer={false} />
      </aside>

      {/* Mobile Native <dialog> Navigation Drawer (< 768px) */}
      <dialog
        ref={dialogRef}
        aria-label="Navegação FANYA"
        className="fanya-mobile-drawer md:hidden"
        onCancel={(e) => {
          e.preventDefault();
          handleClose();
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            handleClose();
          }
        }}
      >
        <SidebarContent {...props} isMobileDrawer={true} onActionDone={handleClose} />
      </dialog>
    </>
  );
}

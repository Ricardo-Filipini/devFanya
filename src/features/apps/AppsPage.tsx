import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  FlaskConical,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import type { AppIdea, AppSummary, PendingProposal } from '../../../shared/contracts.js';
import { AppEditMode } from './AppEditMode.js';
import type { SandboxRuntimeError } from './AppSandboxFrame.js';
import { AppUseMode } from './AppUseMode.js';
import {
  apiCreateCanaryApp,
  apiDeleteApp,
  apiGetAppDetail,
  apiListApps,
  apiRenderApp,
  SCOPE_LABELS,
  type AppDetailResponse,
  type GenerateAppResponse,
} from './appsApi.js';
import { CreateAppModal } from './CreateAppModal.js';

export interface AppsPageProps {
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  pendingIdea: AppIdea | null;
  pendingCustomPrompt: string | null;
  onClearPendingCreate: () => void;
  selectedAppId: string | null;
  onSelectAppId: (id: string | null) => void;
  openCreateSignal?: number;
  onAppsChanged?: (apps: AppSummary[]) => void;
  refreshSignal?: number;
}

type AppViewMode = 'use' | 'edit';

function formatRelativeDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function AppsPage({
  activeKeyConfigured,
  onOpenSettings,
  pendingIdea,
  pendingCustomPrompt,
  onClearPendingCreate,
  selectedAppId,
  onSelectAppId,
  openCreateSignal = 0,
  onAppsChanged,
  refreshSignal = 0,
}: AppsPageProps) {
  const [apps, setApps] = useState<AppSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [creatingCanary, setCreatingCanary] = useState(false);
  const [createModalOpen, setCreateModalOpen] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Active App state
  const [viewMode, setViewMode] = useState<AppViewMode>('use');
  const [activeDetail, setActiveDetail] = useState<AppDetailResponse | null>(null);
  const [activeSrcdoc, setActiveSrcdoc] = useState('');
  const [activeSessionToken, setActiveSessionToken] = useState('');
  const [loadingApp, setLoadingApp] = useState(false);
  const [appError, setAppError] = useState<string | null>(null);
  const [handoffError, setHandoffError] = useState<SandboxRuntimeError | null>(null);

  const onAppsChangedRef = useRef(onAppsChanged);
  onAppsChangedRef.current = onAppsChanged;

  const lastOpenCreateSignalRef = useRef(openCreateSignal);

  const fetchApps = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const res = await apiListApps();
      setApps(res.apps);
      onAppsChangedRef.current?.(res.apps);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Erro ao carregar seus apps.');
    } finally {
      setLoadingList(false);
    }
  }, []);

  const loadSelectedApp = useCallback(
    async (appId: string, modeForSource: AppViewMode) => {
      setLoadingApp(true);
      setAppError(null);
      try {
        const detail = await apiGetAppDetail(appId);
        const renderSource: 'draft' | 'proposal' =
          modeForSource === 'edit' && detail.pendingProposal ? 'proposal' : 'draft';
        const rendered = await apiRenderApp(appId, renderSource);
        setActiveDetail(detail);
        setActiveSrcdoc(rendered.srcdoc);
        setActiveSessionToken(rendered.sessionToken);
      } catch (err) {
        setAppError(err instanceof Error ? err.message : 'Erro ao abrir este aplicativo.');
      } finally {
        setLoadingApp(false);
      }
    },
    [],
  );

  // Load gallery on mount and whenever refreshSignal ticks
  useEffect(() => {
    void fetchApps();
  }, [fetchApps, refreshSignal]);

  // Open CreateAppModal automatically when an idea or custom prompt arrives from Onboarding
  useEffect(() => {
    if (pendingIdea || pendingCustomPrompt) {
      setCreateModalOpen(true);
    }
  }, [pendingIdea, pendingCustomPrompt]);

  // Open CreateAppModal when triggered externally (e.g. Sidebar "+" button)
  useEffect(() => {
    if (openCreateSignal > 0 && openCreateSignal !== lastOpenCreateSignalRef.current) {
      lastOpenCreateSignalRef.current = openCreateSignal;
      setCreateModalOpen(true);
    }
  }, [openCreateSignal]);

  // Load selected app whenever selectedAppId or refreshSignal changes
  useEffect(() => {
    if (!selectedAppId) {
      setActiveDetail(null);
      setActiveSrcdoc('');
      setActiveSessionToken('');
      setAppError(null);
      setHandoffError(null);
      return;
    }
    void loadSelectedApp(selectedAppId, viewMode);
  }, [selectedAppId, viewMode, refreshSignal, loadSelectedApp]);

  const handleCloseCreateModal = () => {
    setCreateModalOpen(false);
    if (pendingIdea || pendingCustomPrompt) {
      onClearPendingCreate();
    }
  };

  const handleAppCreated = async (result: GenerateAppResponse) => {
    setCreateModalOpen(false);
    if (pendingIdea || pendingCustomPrompt) {
      onClearPendingCreate();
    }
    await fetchApps();
    setViewMode('use');
    setHandoffError(null);
    onSelectAppId(result.app.id);
  };

  const handleCreateCanary = async () => {
    setCreatingCanary(true);
    setListError(null);
    try {
      const res = await apiCreateCanaryApp();
      await fetchApps();
      setViewMode('use');
      setHandoffError(null);
      onSelectAppId(res.app.id);
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Erro ao criar o app de teste.');
    } finally {
      setCreatingCanary(false);
    }
  };

  const handleDeleteApp = async (appId: string) => {
    setDeletingId(appId);
    setListError(null);
    try {
      await apiDeleteApp(appId);
      setConfirmDeleteId(null);
      if (selectedAppId === appId) {
        onSelectAppId(null);
      }
      await fetchApps();
    } catch (err) {
      setListError(err instanceof Error ? err.message : 'Erro ao remover o app.');
    } finally {
      setDeletingId(null);
    }
  };

  const handleOpenApp = (appId: string, mode: AppViewMode) => {
    setHandoffError(null);
    setViewMode(mode);
    onSelectAppId(appId);
  };

  const handleBackToGallery = () => {
    setHandoffError(null);
    onSelectAppId(null);
    void fetchApps();
  };

  const handleEditStateChanged = async (next?: {
    srcdoc?: string;
    sessionToken?: string;
    pendingProposal?: PendingProposal | null;
    source?: 'draft' | 'proposal';
  }) => {
    if (!selectedAppId) return;
    if (next?.srcdoc) setActiveSrcdoc(next.srcdoc);
    if (next?.sessionToken) setActiveSessionToken(next.sessionToken);
    try {
      const detail = await apiGetAppDetail(selectedAppId);
      setActiveDetail(detail);
      if (!next?.srcdoc || !next?.sessionToken) {
        const source = next?.source ?? (detail.pendingProposal ? 'proposal' : 'draft');
        const rendered = await apiRenderApp(selectedAppId, source);
        setActiveSrcdoc(rendered.srcdoc);
        setActiveSessionToken(rendered.sessionToken);
      }
      void fetchApps();
    } catch {
      // Keep current rendered view if detail refresh transiently fails
    }
  };

  // Active App View (Use Mode or Edit Mode)
  if (selectedAppId) {
    if (loadingApp && !activeDetail) {
      return (
        <div className="flex min-h-[calc(100dvh-3.25rem)] flex-1 flex-col items-center justify-center bg-zinc-50/40 md:min-h-[100dvh]">
          <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
          <p className="mt-2.5 text-sm text-zinc-600">Carregando app...</p>
        </div>
      );
    }

    if (appError || !activeDetail) {
      return (
        <div className="flex min-h-[calc(100dvh-3.25rem)] flex-1 flex-col items-center justify-center bg-zinc-50/40 px-4 text-center sm:px-6 md:min-h-[100dvh]">
          <AlertCircle className="h-6 w-6 text-rose-600" />
          <h2 className="mt-3 text-sm font-semibold tracking-tight text-zinc-900">
            Não foi possível abrir este app
          </h2>
          <p className="mt-1 max-w-sm text-xs leading-relaxed text-zinc-500">
            {appError || 'Aplicativo não encontrado.'}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={handleBackToGallery}
              className="min-h-[40px] rounded-md border border-zinc-200 bg-white px-3.5 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[34px]"
            >
              Voltar
            </button>
            <button
              type="button"
              onClick={() => void loadSelectedApp(selectedAppId, viewMode)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white transition-colors hover:bg-zinc-800 sm:min-h-[34px]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Tentar novamente
            </button>
          </div>
        </div>
      );
    }

    return (
      <>
        {viewMode === 'use' ? (
          <AppUseMode
            appId={selectedAppId}
            manifest={activeDetail.manifest}
            srcdoc={activeSrcdoc}
            sessionToken={activeSessionToken}
            pendingProposal={activeDetail.pendingProposal}
            onBack={handleBackToGallery}
            onOpenEdit={(err) => {
              setHandoffError(err ?? null);
              setViewMode('edit');
            }}
            onReloadRender={() => void loadSelectedApp(selectedAppId, 'use')}
          />
        ) : (
          <AppEditMode
            appId={selectedAppId}
            manifest={activeDetail.manifest}
            revisions={activeDetail.revisions}
            activeRevisionId={activeDetail.summary.activeRevisionId}
            pendingProposal={activeDetail.pendingProposal}
            srcdoc={activeSrcdoc}
            sessionToken={activeSessionToken}
            initialRuntimeError={handoffError}
            activeKeyConfigured={activeKeyConfigured}
            onOpenSettings={onOpenSettings}
            onBack={handleBackToGallery}
            onSwitchToUse={() => {
              setHandoffError(null);
              setViewMode('use');
            }}
            onAppStateChanged={handleEditStateChanged}
          />
        )}

        <CreateAppModal
          open={createModalOpen}
          initialIdea={pendingIdea}
          initialPrompt={pendingCustomPrompt}
          activeKeyConfigured={activeKeyConfigured}
          onOpenSettings={onOpenSettings}
          onClose={handleCloseCreateModal}
          onCreated={handleAppCreated}
        />
      </>
    );
  }

  // Gallery View ("Apps")
  return (
    <div className="flex min-h-[calc(100dvh-3.25rem)] flex-1 flex-col bg-zinc-50/40 md:min-h-[100dvh]">
      {/* Top Bar */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-2 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-base font-semibold tracking-tight text-zinc-900">Apps</h1>
          {!loadingList && apps.length > 0 && (
            <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-xs tabular-nums text-zinc-500">
              {apps.length}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={creatingCanary}
            onClick={() => void handleCreateCanary()}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-sm font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:opacity-50 sm:min-h-[34px]"
          >
            {creatingCanary ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
            ) : (
              <FlaskConical className="h-3.5 w-3.5 text-zinc-500" />
            )}
            <span>App de teste</span>
          </button>

          <button
            type="button"
            onClick={() => setCreateModalOpen(true)}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md bg-blue-700 px-3.5 text-sm font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none sm:min-h-[34px]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Novo app</span>
          </button>
        </div>
      </header>

      {/* Content */}
      <div className="flex-1 px-4 py-5 sm:px-6 sm:py-7">
        <div className="max-w-5xl">
          {listError && (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-4 w-4 shrink-0" />
                <span>{listError}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchApps()}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-rose-200 bg-white px-2.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-50"
              >
                <RefreshCw className="h-3 w-3" />
                Tentar novamente
              </button>
            </div>
          )}

          {loadingList ? (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {[1, 2, 3].map((n) => (
                <div
                  key={n}
                  className="h-40 animate-pulse rounded-lg border border-zinc-200/90 bg-white p-5 shadow-2xs"
                >
                  <div className="h-4 w-1/2 rounded bg-zinc-200/70" />
                  <div className="mt-3 h-3 w-4/5 rounded bg-zinc-200/60" />
                  <div className="mt-1.5 h-3 w-2/3 rounded bg-zinc-200/60" />
                </div>
              ))}
            </div>
          ) : apps.length === 0 ? (
            <div className="mx-auto mt-12 max-w-md rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center shadow-2xs">
              <h2 className="text-sm font-semibold tracking-tight text-zinc-900">
                Nenhum app criado ainda
              </h2>
              <p className="mt-1.5 text-sm leading-relaxed text-zinc-600">
                Crie um app sob medida conectado à sua Memória ou experimente o ambiente com o app
                de teste.
              </p>
              <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setCreateModalOpen(true)}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-blue-700 px-4 text-sm font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] sm:min-h-[36px]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Novo app
                </button>
                <button
                  type="button"
                  disabled={creatingCanary}
                  onClick={() => void handleCreateCanary()}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 disabled:opacity-50 sm:min-h-[36px]"
                >
                  {creatingCanary ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                  ) : (
                    <FlaskConical className="h-3.5 w-3.5 text-zinc-500" />
                  )}
                  App de teste
                </button>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {apps.map((app) => {
                const scopeNames = app.requestedPersonalScopes
                  .map((scope) => SCOPE_LABELS[scope].label)
                  .join(', ');

                return (
                  <article
                    key={app.id}
                    className="flex flex-col justify-between rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs transition-all duration-150 hover:-translate-y-[1px] hover:border-zinc-300 hover:shadow-sm sm:p-5"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenApp(app.id, 'use')}
                          className="min-w-0 text-left focus:outline-none"
                        >
                          <h2 className="truncate text-sm font-semibold tracking-tight text-zinc-900 transition-colors hover:text-blue-700">
                            {app.name}
                          </h2>
                        </button>

                        {app.hasPendingProposal && (
                          <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800">
                            Correção pendente
                          </span>
                        )}
                      </div>

                      <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-zinc-600">
                        {app.description || 'Aplicativo local conectado à sua Memória.'}
                      </p>

                      <div className="mt-3 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] tabular-nums text-zinc-400">
                        <span>{formatRelativeDate(app.updatedAt)}</span>
                        <span>·</span>
                        <span>
                          {app.revisionsCount} {app.revisionsCount === 1 ? 'versão' : 'versões'}
                        </span>
                        {scopeNames && (
                          <>
                            <span>·</span>
                            <span className="truncate text-zinc-500">{scopeNames}</span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="mt-4 flex items-center justify-between gap-2 border-t border-zinc-100 pt-3.5">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => handleOpenApp(app.id, 'use')}
                          className="inline-flex min-h-[36px] items-center justify-center rounded-md bg-zinc-900 px-3 text-xs font-medium text-white transition-all duration-150 hover:bg-zinc-800 active:translate-y-[0.5px] sm:min-h-[30px]"
                        >
                          Abrir
                        </button>
                        <button
                          type="button"
                          onClick={() => handleOpenApp(app.id, 'edit')}
                          className="inline-flex min-h-[36px] items-center justify-center rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[30px]"
                        >
                          Editar
                        </button>
                      </div>

                      {confirmDeleteId === app.id ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={deletingId === app.id}
                            onClick={() => void handleDeleteApp(app.id)}
                            className="inline-flex min-h-[34px] items-center rounded-md bg-rose-600 px-2.5 text-xs font-medium text-white hover:bg-rose-700 disabled:opacity-50 sm:min-h-[28px]"
                          >
                            {deletingId === app.id ? 'Removendo...' : 'Excluir'}
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="inline-flex min-h-[34px] items-center rounded-md px-2 text-xs font-medium text-zinc-500 hover:bg-zinc-100 hover:text-zinc-800 sm:min-h-[28px]"
                          >
                            Cancelar
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(app.id)}
                          title="Excluir app"
                          className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 sm:min-h-[30px] sm:min-w-[30px]"
                          aria-label={`Excluir ${app.name}`}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <CreateAppModal
        open={createModalOpen}
        initialIdea={pendingIdea}
        initialPrompt={pendingCustomPrompt}
        activeKeyConfigured={activeKeyConfigured}
        onOpenSettings={onOpenSettings}
        onClose={handleCloseCreateModal}
        onCreated={handleAppCreated}
      />
    </div>
  );
}

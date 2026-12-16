import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Loader2,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  OKF_FOLDERS,
  type OkfFolder,
  type ResearchCategory,
  type ResearchConfidence,
  type ResearchFinding,
  type ResearchJobEvent,
} from '../../../shared/contracts.js';
import {
  apiAcceptResearchFinding,
  apiDeleteResearchFinding,
  apiDismissResearchFinding,
  apiGetResearchFindings,
  apiRunWebResearch,
  createResearchEventSource,
  parseResearchJobEvent,
} from './researchApi.js';

export interface ResearchPageProps {
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onMemoryUpdated?: () => void;
  onPendingCountChanged?: (pending: number) => void;
  onProcessingChanged?: (processing: boolean) => void;
}

interface FindingEditDraft {
  title: string;
  summary: string;
  details: string;
  targetFolder: OkfFolder;
}

const CATEGORY_LABELS: Record<ResearchCategory, string> = {
  usuario: 'Usuário',
  projeto: 'Projeto',
  pessoa: 'Pessoa',
  mercado: 'Mercado',
};

const FOLDER_LABELS: Record<OkfFolder, string> = {
  perfil: 'Perfil',
  rotinas: 'Rotinas',
  pessoas: 'Pessoas',
  projetos: 'Projetos',
};

const CONFIDENCE_LABELS: Record<ResearchConfidence, string> = {
  alta: 'Alta',
  media: 'Média',
  duvida: 'Confirmar identidade',
};

const STAGE_DEFAULT_MESSAGES: Record<ResearchJobEvent['stage'], string> = {
  planning: 'Planejando buscas...',
  searching: 'Pesquisando fontes públicas...',
  synthesizing: 'Deduplicando achados...',
  done: 'Pesquisa concluída.',
  error: 'Erro durante a pesquisa web.',
};

const PROGRESS_STAGES: Array<{
  id: 'planning' | 'searching' | 'synthesizing';
  label: string;
}> = [
  { id: 'planning', label: 'Planejar' },
  { id: 'searching', label: 'Pesquisar' },
  { id: 'synthesizing', label: 'Deduplicar' },
];

function isSafeHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatSourceLabel(title: string, url: string): string {
  const trimmedTitle = title.trim();
  if (trimmedTitle) return trimmedTitle;
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function stageOrder(stage: ResearchJobEvent['stage']): number {
  switch (stage) {
    case 'planning':
      return 0;
    case 'searching':
      return 1;
    case 'synthesizing':
      return 2;
    case 'done':
      return 3;
    case 'error':
      return -1;
  }
}

export function ResearchPage({
  activeKeyConfigured,
  onOpenSettings,
  onMemoryUpdated,
  onPendingCountChanged,
  onProcessingChanged,
}: ResearchPageProps) {
  const [findings, setFindings] = useState<ResearchFinding[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Trigger form state
  const [focusQuery, setFocusQuery] = useState('');
  const [includeUser, setIncludeUser] = useState(true);
  const [includeProjects, setIncludeProjects] = useState(true);
  const [includePeople, setIncludePeople] = useState(true);

  // SSE research job state
  const [startingRun, setStartingRun] = useState(false);
  const [jobRunning, setJobRunning] = useState(false);
  const [jobVisible, setJobVisible] = useState(false);
  const [jobStage, setJobStage] = useState<ResearchJobEvent['stage']>('planning');
  const [jobMessage, setJobMessage] = useState('');
  const [jobError, setJobError] = useState<string | null>(null);
  const [jobSummaryMeta, setJobSummaryMeta] = useState<string | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  // Per-card UI state
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<FindingEditDraft | null>(null);
  const [busyFindingIds, setBusyFindingIds] = useState<Record<string, 'accept' | 'dismiss' | 'delete'>>({});
  const [showDismissed, setShowDismissed] = useState(false);

  const onMemoryUpdatedRef = useRef(onMemoryUpdated);
  onMemoryUpdatedRef.current = onMemoryUpdated;

  const onPendingCountChangedRef = useRef(onPendingCountChanged);
  onPendingCountChangedRef.current = onPendingCountChanged;

  const onProcessingChangedRef = useRef(onProcessingChanged);
  onProcessingChangedRef.current = onProcessingChanged;

  const pendingFindings = useMemo(
    () => findings.filter((item) => item.status === 'pending'),
    [findings],
  );
  const acceptedFindings = useMemo(
    () => findings.filter((item) => item.status === 'accepted'),
    [findings],
  );
  const dismissedFindings = useMemo(
    () => findings.filter((item) => item.status === 'dismissed'),
    [findings],
  );

  const isRunning = startingRun || jobRunning;

  useEffect(() => {
    onProcessingChangedRef.current?.(isRunning);
  }, [isRunning]);

  useEffect(() => {
    onPendingCountChangedRef.current?.(pendingFindings.length);
  }, [pendingFindings.length]);

  const closeEventSource = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      closeEventSource();
    };
  }, [closeEventSource]);

  const fetchFindings = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setLoadError(null);
    try {
      const res = await apiGetResearchFindings();
      setFindings(res.findings);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Erro ao carregar achados da pesquisa web.',
      );
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchFindings(false);
  }, [fetchFindings]);

  const connectJobSse = useCallback(
    (jobId: string) => {
      closeEventSource();
      setJobVisible(true);
      setJobRunning(true);
      setJobStage('planning');
      setJobMessage(STAGE_DEFAULT_MESSAGES.planning);
      setJobError(null);
      setJobSummaryMeta(null);

      const es = createResearchEventSource(jobId);
      eventSourceRef.current = es;

      let finished = false;

      const handleEvent = (evt: ResearchJobEvent) => {
        setJobStage(evt.stage);
        setJobMessage(evt.message || STAGE_DEFAULT_MESSAGES[evt.stage]);

        if (typeof evt.queriesCount === 'number' && evt.stage === 'searching') {
          setJobSummaryMeta(`${evt.queriesCount} busca${evt.queriesCount === 1 ? '' : 's'}`);
        }

        if (evt.stage === 'done') {
          finished = true;
          setJobRunning(false);
          if (typeof evt.findingsAdded === 'number') {
            setJobSummaryMeta(
              evt.findingsAdded === 0
                ? 'Nenhum achado novo'
                : `${evt.findingsAdded} novo${evt.findingsAdded === 1 ? '' : 's'}`,
            );
          }
          closeEventSource();
          void fetchFindings(true);
          onMemoryUpdatedRef.current?.();
        } else if (evt.stage === 'error') {
          finished = true;
          setJobRunning(false);
          setJobError(evt.error || evt.message || STAGE_DEFAULT_MESSAGES.error);
          closeEventSource();
        }
      };

      const handleRaw = (raw: string) => {
        const parsed = parseResearchJobEvent(raw);
        if (parsed) handleEvent(parsed);
      };

      es.onmessage = (msg) => {
        if (typeof msg.data === 'string') {
          handleRaw(msg.data);
        }
      };

      for (const evtName of ['planning', 'searching', 'synthesizing', 'done', 'error', 'update']) {
        es.addEventListener(evtName, (event) => {
          const messageEvent = event as MessageEvent<string>;
          if (typeof messageEvent.data === 'string') {
            handleRaw(messageEvent.data);
          }
        });
      }

      es.onerror = () => {
        if (finished) return;
        setJobRunning(false);
        closeEventSource();
        void fetchFindings(true);
      };
    },
    [closeEventSource, fetchFindings],
  );

  const handleRunResearch = async () => {
    if (!activeKeyConfigured || isRunning) return;
    if (!includeUser && !includeProjects && !includePeople) {
      setActionError('Selecione pelo menos um escopo de pesquisa.');
      return;
    }

    setStartingRun(true);
    setActionError(null);
    setJobError(null);
    try {
      const trimmedFocus = focusQuery.trim();
      const res = await apiRunWebResearch({
        ...(trimmedFocus ? { focusQuery: trimmedFocus } : {}),
        includeUser,
        includeProjects,
        includePeople,
      });
      connectJobSse(res.jobId);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível iniciar a pesquisa web.',
      );
    } finally {
      setStartingRun(false);
    }
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const startEditing = (finding: ResearchFinding) => {
    setEditingId(finding.id);
    setEditDraft({
      title: finding.title,
      summary: finding.summary,
      details: finding.details,
      targetFolder: finding.targetFolder,
    });
  };

  const cancelEditing = () => {
    setEditingId(null);
    setEditDraft(null);
  };

  const handleAccept = async (finding: ResearchFinding) => {
    setActionError(null);
    setBusyFindingIds((prev) => ({ ...prev, [finding.id]: 'accept' }));
    try {
      const payload =
        editingId === finding.id && editDraft
          ? {
              title: editDraft.title.trim() || finding.title,
              summary: editDraft.summary.trim(),
              details: editDraft.details.trim(),
              targetFolder: editDraft.targetFolder,
            }
          : undefined;

      const res = await apiAcceptResearchFinding(finding.id, payload);
      setFindings((prev) =>
        prev.map((item) => (item.id === finding.id ? res.finding : item)),
      );
      if (editingId === finding.id) {
        cancelEditing();
      }
      onMemoryUpdatedRef.current?.();
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível salvar o achado na Memória.',
      );
    } finally {
      setBusyFindingIds((prev) => {
        const next = { ...prev };
        delete next[finding.id];
        return next;
      });
    }
  };

  const handleDismiss = async (finding: ResearchFinding) => {
    setActionError(null);
    setBusyFindingIds((prev) => ({ ...prev, [finding.id]: 'dismiss' }));
    try {
      const res = await apiDismissResearchFinding(finding.id);
      setFindings((prev) =>
        prev.map((item) => (item.id === finding.id ? res.finding : item)),
      );
      if (editingId === finding.id) {
        cancelEditing();
      }
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível ignorar este achado.',
      );
    } finally {
      setBusyFindingIds((prev) => {
        const next = { ...prev };
        delete next[finding.id];
        return next;
      });
    }
  };

  const handleDelete = async (finding: ResearchFinding) => {
    setActionError(null);
    setBusyFindingIds((prev) => ({ ...prev, [finding.id]: 'delete' }));
    try {
      await apiDeleteResearchFinding(finding.id);
      setFindings((prev) => prev.filter((item) => item.id !== finding.id));
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível remover o achado.',
      );
    } finally {
      setBusyFindingIds((prev) => {
        const next = { ...prev };
        delete next[finding.id];
        return next;
      });
    }
  };

  const currentStageIndex = stageOrder(jobStage);
  const canStartResearch =
    activeKeyConfigured && !isRunning && (includeUser || includeProjects || includePeople);
  const progressPercent =
    jobStage === 'done'
      ? 100
      : jobStage === 'error'
        ? 100
        : currentStageIndex === 0
          ? 25
          : currentStageIndex === 1
            ? 60
            : 88;

  return (
    <div className="flex min-h-full flex-1 flex-col bg-zinc-50/40">
      {/* Clean Page Header */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-2 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-base font-semibold tracking-tight text-zinc-900">
            Pesquisa Web
          </h1>
          {pendingFindings.length > 0 && (
            <span className="rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-amber-800">
              {pendingFindings.length}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => void fetchFindings(false)}
          disabled={loading}
          title="Atualizar"
          aria-label="Atualizar"
          className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:opacity-50 sm:min-h-[34px] sm:min-w-[34px]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-blue-700' : ''}`} />
          <span className="ml-1.5 hidden sm:inline">Atualizar</span>
        </button>
      </header>

      {/* Subtle API key notice when not configured */}
      {!activeKeyConfigured && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-amber-200/80 bg-amber-50/60 px-4 py-2.5 text-xs text-zinc-700 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            <span className="leading-relaxed">
              Configure uma chave de IA (recomendado: Gemini) para executar pesquisas públicas na
              web.
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 transition-colors hover:text-blue-800 hover:decoration-blue-600"
          >
            Configurar chave
          </button>
        </div>
      )}

      {/* Thin SSE Status Strip */}
      {jobVisible && (
        <div
          aria-live="polite"
          className="shrink-0 border-b border-zinc-200 bg-white text-xs shadow-2xs"
        >
          <div className="h-0.5 w-full overflow-hidden bg-zinc-100">
            <div
              className={`h-full transition-all duration-300 ease-out ${
                jobStage === 'error'
                  ? 'bg-rose-600'
                  : jobRunning
                    ? 'bg-blue-700'
                    : 'bg-emerald-600'
              }`}
              style={{ width: `${progressPercent}%` }}
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
            <div className="flex min-w-0 items-center gap-2 text-zinc-700">
              {jobRunning ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-700" />
              ) : jobStage === 'error' ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
              ) : (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              )}
              <span className="truncate font-medium text-zinc-900">
                {jobError || jobMessage || STAGE_DEFAULT_MESSAGES[jobStage]}
              </span>
              {jobSummaryMeta && jobStage !== 'error' && (
                <span className="shrink-0 tabular-nums text-zinc-500">· {jobSummaryMeta}</span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {PROGRESS_STAGES.map((step, idx) => {
                const isDone = currentStageIndex > idx || jobStage === 'done';
                const isActive = jobRunning && currentStageIndex === idx;
                return (
                  <span
                    key={step.id}
                    className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 ${
                      isActive ? 'bg-blue-50 font-medium text-blue-800' : 'text-zinc-500'
                    }`}
                  >
                    {isActive ? (
                      <Loader2 className="h-3 w-3 animate-spin text-blue-700" />
                    ) : isDone ? (
                      <Check className="h-3 w-3 text-emerald-600" />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                    )}
                    <span>{step.label}</span>
                  </span>
                );
              })}

              {!jobRunning && (
                <button
                  type="button"
                  onClick={() => setJobVisible(false)}
                  aria-label="Ocultar status"
                  className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Main Content */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl space-y-6 px-4 py-5 sm:px-6 sm:py-7">
          {/* Trigger Research Card */}
          <section className="rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs sm:p-5">
            <div className="space-y-4">
              <div>
                <label
                  htmlFor="research-focus-input"
                  className="mb-1.5 block text-xs font-medium text-zinc-700"
                >
                  Foco da pesquisa
                </label>
                <input
                  id="research-focus-input"
                  type="text"
                  value={focusQuery}
                  onChange={(e) => setFocusQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canStartResearch) {
                      e.preventDefault();
                      void handleRunResearch();
                    }
                  }}
                  disabled={isRunning}
                  placeholder="Opcional: nome, empresa, projeto ou tema (em branco usa sua Memória)"
                  className="min-h-[42px] w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:bg-zinc-50 disabled:text-zinc-500 sm:min-h-[38px]"
                />
              </div>

              <div className="flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-5 sm:gap-y-2">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-700">
                  <input
                    type="checkbox"
                    checked={includeUser}
                    onChange={(e) => setIncludeUser(e.target.checked)}
                    disabled={isRunning}
                    className="h-4 w-4 rounded border-zinc-300 accent-blue-700"
                  />
                  <span>Sobre mim (presença pública)</span>
                </label>

                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-700">
                  <input
                    type="checkbox"
                    checked={includeProjects}
                    onChange={(e) => setIncludeProjects(e.target.checked)}
                    disabled={isRunning}
                    className="h-4 w-4 rounded border-zinc-300 accent-blue-700"
                  />
                  <span>Projetos e mercado</span>
                </label>

                <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-zinc-700">
                  <input
                    type="checkbox"
                    checked={includePeople}
                    onChange={(e) => setIncludePeople(e.target.checked)}
                    disabled={isRunning}
                    className="h-4 w-4 rounded border-zinc-300 accent-blue-700"
                  />
                  <span>Pessoas relevantes</span>
                </label>
              </div>

              <div className="flex flex-col gap-3 border-t border-zinc-100 pt-3.5 sm:flex-row sm:items-center sm:justify-between">
                <button
                  type="button"
                  onClick={() => void handleRunResearch()}
                  disabled={!canStartResearch}
                  className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-blue-700 px-4 text-sm font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:opacity-50 sm:min-h-[36px]"
                >
                  {isRunning ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Search className="h-3.5 w-3.5" />
                  )}
                  <span>{isRunning ? 'Pesquisando...' : 'Pesquisar na web'}</span>
                </button>

                <p className="text-xs leading-relaxed text-zinc-500">
                  Usa apenas termos públicos seguros — nada entra na Memória sem sua confirmação.
                </p>
              </div>
            </div>
          </section>

          {/* Errors */}
          {(loadError || actionError) && (
            <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>{actionError || loadError}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setActionError(null);
                  if (loadError) void fetchFindings(false);
                }}
                className="shrink-0 font-medium underline underline-offset-2 hover:text-rose-900"
              >
                {loadError ? 'Recarregar' : 'Fechar'}
              </button>
            </div>
          )}

          {/* Pending Confirmation Section */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
                  Aguardando confirmação
                </h2>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums ${
                    pendingFindings.length > 0
                      ? 'border border-amber-200 bg-amber-50 text-amber-800'
                      : 'bg-zinc-100 text-zinc-600'
                  }`}
                >
                  {pendingFindings.length}
                </span>
              </div>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 rounded-lg border border-zinc-200/90 bg-white px-4 py-6 text-xs text-zinc-500 shadow-2xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                <span>Carregando achados...</span>
              </div>
            ) : pendingFindings.length === 0 ? (
              <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-5 py-8 text-center text-xs leading-relaxed text-zinc-500 shadow-2xs">
                Nenhum achado pendente de confirmação. Clique em{' '}
                <strong className="font-medium text-zinc-700">Pesquisar na web</strong> para buscar
                informações públicas relacionadas à sua Memória e revisá-las aqui antes de salvar.
              </div>
            ) : (
              <div className="space-y-3.5">
                {pendingFindings.map((finding) => {
                  const isEditing = editingId === finding.id && editDraft !== null;
                  const isExpanded = Boolean(expandedIds[finding.id]);
                  const busyAction = busyFindingIds[finding.id];
                  const isBusy = Boolean(busyAction);
                  const safeSources = finding.sources.filter((s) => isSafeHttpUrl(s.url));
                  const needsIdentityCheck = finding.confidence === 'duvida';

                  return (
                    <article
                      key={finding.id}
                      className={`space-y-3 rounded-lg border bg-white p-4 shadow-2xs transition-colors ${
                        needsIdentityCheck
                          ? 'border-amber-300/90 ring-1 ring-amber-100'
                          : 'border-zinc-200/90'
                      }`}
                    >
                      {/* Card Header */}
                      <div className="flex flex-col justify-between gap-2 sm:flex-row sm:items-start">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                              {finding.title}
                            </h3>
                            <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                              {CATEGORY_LABELS[finding.category]}
                            </span>
                            <span
                              className={
                                needsIdentityCheck
                                  ? 'rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800'
                                  : 'rounded border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600'
                              }
                            >
                              {CONFIDENCE_LABELS[finding.confidence]}
                            </span>
                          </div>
                          <p className="text-[11px] tabular-nums text-zinc-400">
                            Destino: Privado · {FOLDER_LABELS[finding.targetFolder]}
                            {finding.createdAt ? ` · ${formatShortDate(finding.createdAt)}` : ''}
                          </p>
                        </div>

                        <button
                          type="button"
                          onClick={() => (isEditing ? cancelEditing() : startEditing(finding))}
                          disabled={isBusy}
                          className="inline-flex min-h-[34px] shrink-0 items-center justify-center gap-1 self-start rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[28px] sm:text-[11px]"
                        >
                          <Pencil className="h-3 w-3" />
                          <span>{isEditing ? 'Cancelar edição' : 'Editar'}</span>
                        </button>
                      </div>

                      {/* Disambiguation Question */}
                      {finding.disambiguationQuestion && (
                        <div className="rounded-md border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs leading-relaxed text-amber-900">
                          <strong className="font-semibold">Confirmar identidade:</strong>{' '}
                          {finding.disambiguationQuestion}
                        </div>
                      )}

                      {/* Body: Edit Form OR Read View */}
                      {isEditing && editDraft ? (
                        <div className="space-y-3 rounded-md border border-zinc-200 bg-zinc-50/70 p-3.5">
                          <div className="grid gap-2.5 sm:grid-cols-3">
                            <div className="sm:col-span-2">
                              <label
                                htmlFor={`edit-title-${finding.id}`}
                                className="mb-1 block text-xs font-medium text-zinc-700"
                              >
                                Título
                              </label>
                              <input
                                id={`edit-title-${finding.id}`}
                                type="text"
                                value={editDraft.title}
                                onChange={(e) =>
                                  setEditDraft({ ...editDraft, title: e.target.value })
                                }
                                className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                              />
                            </div>
                            <div>
                              <label
                                htmlFor={`edit-folder-${finding.id}`}
                                className="mb-1 block text-xs font-medium text-zinc-700"
                              >
                                Pasta em Privado
                              </label>
                              <select
                                id={`edit-folder-${finding.id}`}
                                value={editDraft.targetFolder}
                                onChange={(e) =>
                                  setEditDraft({
                                    ...editDraft,
                                    targetFolder: e.target.value as OkfFolder,
                                  })
                                }
                                className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                              >
                                {OKF_FOLDERS.map((folder) => (
                                  <option key={folder} value={folder}>
                                    {FOLDER_LABELS[folder]}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>

                          <div>
                            <label
                              htmlFor={`edit-summary-${finding.id}`}
                              className="mb-1 block text-xs font-medium text-zinc-700"
                            >
                              Resumo
                            </label>
                            <textarea
                              id={`edit-summary-${finding.id}`}
                              rows={2}
                              value={editDraft.summary}
                              onChange={(e) =>
                                setEditDraft({ ...editDraft, summary: e.target.value })
                              }
                              className="w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                            />
                          </div>

                          <div>
                            <label
                              htmlFor={`edit-details-${finding.id}`}
                              className="mb-1 block text-xs font-medium text-zinc-700"
                            >
                              Detalhes
                            </label>
                            <textarea
                              id={`edit-details-${finding.id}`}
                              rows={4}
                              value={editDraft.details}
                              onChange={(e) =>
                                setEditDraft({ ...editDraft, details: e.target.value })
                              }
                              className="w-full rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs leading-relaxed text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-2">
                          <p className="text-sm leading-relaxed text-zinc-600">{finding.summary}</p>

                          {(finding.details.trim() || finding.queryUsed.trim()) && (
                            <div>
                              <button
                                type="button"
                                onClick={() => toggleExpand(finding.id)}
                                aria-expanded={isExpanded}
                                className="inline-flex min-h-[32px] items-center gap-1 text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-900 sm:min-h-0"
                              >
                                {isExpanded ? (
                                  <ChevronDown className="h-3.5 w-3.5" />
                                ) : (
                                  <ChevronRight className="h-3.5 w-3.5" />
                                )}
                                <span>{isExpanded ? 'Ocultar detalhes' : 'Ver detalhes'}</span>
                              </button>

                              {isExpanded && (
                                <div className="mt-2 space-y-2 rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs text-zinc-600">
                                  {finding.details.trim() && (
                                    <p className="whitespace-pre-wrap leading-relaxed">
                                      {finding.details}
                                    </p>
                                  )}
                                  {finding.queryUsed.trim() && (
                                    <p className="border-t border-zinc-200 pt-2 text-[11px] text-zinc-400">
                                      Consulta pública:{' '}
                                      <span className="break-all font-mono text-zinc-600">
                                        {finding.queryUsed}
                                      </span>
                                    </p>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Real Web Sources */}
                      {safeSources.length > 0 && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-zinc-500">
                          <span className="text-[11px] font-medium text-zinc-400">Fontes:</span>
                          {safeSources.map((src, idx) => (
                            <a
                              key={`${src.url}-${idx}`}
                              href={src.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex max-w-full items-center gap-1 break-all text-blue-700 underline decoration-blue-200 underline-offset-2 transition-colors hover:text-blue-800 hover:decoration-blue-500 sm:max-w-xs"
                              title={src.url}
                            >
                              <span className="truncate">
                                {formatSourceLabel(src.title, src.url)}
                              </span>
                              <ExternalLink className="h-3 w-3 shrink-0" />
                            </a>
                          ))}
                        </div>
                      )}

                      {/* Action Buttons */}
                      <div className="flex flex-col gap-2 border-t border-zinc-100 pt-3 sm:flex-row sm:flex-wrap sm:items-center">
                        <button
                          type="button"
                          onClick={() => void handleAccept(finding)}
                          disabled={isBusy}
                          className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white shadow-2xs transition-all duration-150 hover:bg-zinc-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:opacity-50 sm:min-h-[34px]"
                        >
                          {busyAction === 'accept' ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Check className="h-3.5 w-3.5" />
                          )}
                          <span>Confirmar e salvar na Memória</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => void handleDismiss(finding)}
                          disabled={isBusy}
                          className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-50 sm:min-h-[34px]"
                        >
                          {busyAction === 'dismiss' && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          <span>Não sou eu / Ignorar</span>
                        </button>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Saved to Memory Section (Compact) */}
          {acceptedFindings.length > 0 && (
            <section className="space-y-2.5">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
                  Salvos na Memória
                </h2>
                <span className="rounded bg-emerald-50 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-emerald-700">
                  {acceptedFindings.length}
                </span>
              </div>

              <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
                {acceptedFindings.map((finding) => {
                  const busyDelete = busyFindingIds[finding.id] === 'delete';
                  const safeSources = finding.sources.filter((s) => isSafeHttpUrl(s.url));
                  return (
                    <div
                      key={finding.id}
                      className="flex items-start justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-zinc-50/40"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                          <span className="text-sm font-medium text-zinc-900">
                            {finding.title}
                          </span>
                          <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                            {CATEGORY_LABELS[finding.category]}
                          </span>
                          <span className="text-[11px] text-zinc-400">
                            Privado · {FOLDER_LABELS[finding.targetFolder]}
                          </span>
                        </div>
                        <p className="line-clamp-2 text-xs leading-relaxed text-zinc-600">
                          {finding.summary}
                        </p>
                        {safeSources.length > 0 && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-zinc-500">
                            {safeSources.slice(0, 3).map((src, idx) => (
                              <a
                                key={`${src.url}-${idx}`}
                                href={src.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex max-w-full items-center gap-1 break-all text-blue-700 hover:text-blue-800 hover:underline sm:max-w-[220px]"
                              >
                                <span className="truncate">
                                  {formatSourceLabel(src.title, src.url)}
                                </span>
                                <ExternalLink className="h-2.5 w-2.5 shrink-0" />
                              </a>
                            ))}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => void handleDelete(finding)}
                        disabled={busyDelete}
                        title="Remover do histórico de pesquisa (mantém na Memória)"
                        aria-label="Remover do histórico"
                        className="inline-flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 sm:min-h-[28px] sm:min-w-[28px]"
                      >
                        {busyDelete ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-500" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* Discreet Dismissed Toggle */}
          {dismissedFindings.length > 0 && (
            <section className="space-y-2 border-t border-zinc-200 pt-4">
              <button
                type="button"
                onClick={() => setShowDismissed((prev) => !prev)}
                aria-expanded={showDismissed}
                className="inline-flex min-h-[34px] items-center gap-1 text-xs font-medium text-zinc-500 transition-colors hover:text-zinc-900 sm:min-h-0"
              >
                {showDismissed ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                <span className="tabular-nums">
                  {showDismissed ? 'Ocultar ignorados' : 'Ver ignorados'} (
                  {dismissedFindings.length})
                </span>
              </button>

              {showDismissed && (
                <div className="space-y-2">
                  <p className="text-xs leading-relaxed text-zinc-500">
                    Achados ignorados permanecem registrados para evitar sugestões repetidas de
                    homônimos em futuras buscas.
                  </p>
                  <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200 bg-white">
                    {dismissedFindings.map((finding) => {
                      const busyDelete = busyFindingIds[finding.id] === 'delete';
                      return (
                        <div
                          key={finding.id}
                          className="flex items-start justify-between gap-3 px-4 py-3 text-xs"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium text-zinc-500 line-through">
                                {finding.title}
                              </span>
                              <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[10px] text-zinc-500">
                                {CATEGORY_LABELS[finding.category]}
                              </span>
                            </div>
                            <p className="mt-0.5 line-clamp-1 text-zinc-500">{finding.summary}</p>
                          </div>

                          <button
                            type="button"
                            onClick={() => void handleDelete(finding)}
                            disabled={busyDelete}
                            title="Excluir registro ignorado"
                            aria-label="Excluir registro ignorado"
                            className="inline-flex min-h-[34px] min-w-[34px] shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 disabled:opacity-50 sm:min-h-[28px] sm:min-w-[28px]"
                          >
                            {busyDelete ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-500" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

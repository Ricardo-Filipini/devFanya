import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  RefreshCw,
  RotateCcw,
  X,
} from 'lucide-react';
import type {
  AppIdea,
  OnboardingJobEvent,
  PersonalHarnessSnapshot,
} from '../../../shared/contracts.js';
import type { MemorySection } from '../../components/Sidebar.js';
import {
  AGENT_LABELS,
  apiGetPersonalHarness,
  apiImportOnboardingUrl,
  apiLoadSamplePack,
  apiRetryOnboardingAgent,
  apiSubmitInterviewAnswer,
  apiUploadOnboardingFiles,
  createOnboardingEventSource,
  parseOnboardingEvent,
  type OnboardingAgentId,
  type OnboardingUploadStats,
} from './onboardingApi.js';
import { DropzonePanel } from './DropzonePanel.js';
import { InterviewStepper } from './InterviewStepper.js';
import { PrivateOkfTab } from './PrivateOkfTab.js';
import { SkillsTab } from './SkillsTab.js';
import { PublicScopeTab } from './PublicScopeTab.js';
import { AppIdeasTab } from './AppIdeasTab.js';

export interface OnboardingPageProps {
  section: MemorySection;
  onChangeSection: (section: MemorySection) => void;
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onCreateAppFromIdea: (idea: AppIdea) => void;
  onCreateCustomApp: (prompt: string) => void;
  onSnapshotChanged?: (snapshot: PersonalHarnessSnapshot) => void;
  onProcessingChanged?: (processing: boolean) => void;
  refreshSignal?: number;
}

type AgentStageStatus = 'idle' | 'running' | 'completed' | 'error';

interface AgentStageState {
  status: AgentStageStatus;
  message: string;
  error?: string;
}

const ORDERED_AGENTS: OnboardingAgentId[] = ['perfil', 'rotinas', 'pessoas', 'curador'];

const SECTION_TITLES: Record<MemorySection, string> = {
  import: 'Importar',
  connectors: 'Conectores',
  research: 'Pesquisa Web',
  private: 'Privado',
  graph: 'Mapa',
  skills: 'Regras',
  public: 'Público',
  ideas: 'Sugestões',
};

function isKnownAgent(agent: string): agent is OnboardingAgentId {
  return (
    agent === 'perfil' ||
    agent === 'rotinas' ||
    agent === 'pessoas' ||
    agent === 'curador'
  );
}

function createInitialAgentStages(
  targetAgent?: OnboardingAgentId,
): Record<OnboardingAgentId, AgentStageState> {
  return {
    perfil: {
      status: !targetAgent || targetAgent === 'perfil' ? 'running' : 'idle',
      message: AGENT_LABELS.perfil.defaultMessage,
    },
    rotinas: {
      status: !targetAgent || targetAgent === 'rotinas' ? 'running' : 'idle',
      message: AGENT_LABELS.rotinas.defaultMessage,
    },
    pessoas: {
      status: !targetAgent || targetAgent === 'pessoas' ? 'running' : 'idle',
      message: AGENT_LABELS.pessoas.defaultMessage,
    },
    curador: {
      status: targetAgent === 'curador' ? 'running' : 'idle',
      message: AGENT_LABELS.curador.defaultMessage,
    },
  };
}

export function OnboardingPage({
  section,
  onChangeSection,
  activeKeyConfigured,
  onOpenSettings,
  onCreateAppFromIdea,
  onCreateCustomApp,
  onSnapshotChanged,
  onProcessingChanged,
  refreshSignal,
}: OnboardingPageProps) {
  const [snapshot, setSnapshot] = useState<PersonalHarnessSnapshot | null>(null);
  const [loadingSnapshot, setLoadingSnapshot] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [uploadStats, setUploadStats] = useState<OnboardingUploadStats | null>(null);
  const [uploading, setUploading] = useState(false);
  const [loadingSample, setLoadingSample] = useState(false);
  const [importingUrl, setImportingUrl] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [submittingInterview, setSubmittingInterview] = useState(false);

  // SSE Live Job State
  const [jobRunning, setJobRunning] = useState(false);
  const [jobVisible, setJobVisible] = useState(false);
  const [headlineMessage, setHeadlineMessage] = useState('');
  const [agentStages, setAgentStages] = useState<Record<OnboardingAgentId, AgentStageState>>(() =>
    createInitialAgentStages(),
  );
  const [retryingAgent, setRetryingAgent] = useState<OnboardingAgentId | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);

  const onSnapshotChangedRef = useRef(onSnapshotChanged);
  onSnapshotChangedRef.current = onSnapshotChanged;

  const onProcessingChangedRef = useRef(onProcessingChanged);
  onProcessingChangedRef.current = onProcessingChanged;

  const isProcessing = jobRunning || uploading || loadingSample || importingUrl;

  useEffect(() => {
    onProcessingChangedRef.current?.(isProcessing);
  }, [isProcessing]);

  const fetchHarness = useCallback(async () => {
    try {
      const next = await apiGetPersonalHarness();
      setSnapshot(next);
      onSnapshotChangedRef.current?.(next);
      setLoadError(null);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Erro ao carregar memória pessoal.',
      );
    } finally {
      setLoadingSnapshot(false);
    }
  }, []);

  useEffect(() => {
    void fetchHarness();
  }, [fetchHarness, refreshSignal]);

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

  const connectJobSse = useCallback(
    (jobId: string, singleAgent?: OnboardingAgentId) => {
      closeEventSource();
      setJobVisible(true);
      setJobRunning(true);
      setHeadlineMessage(
        singleAgent
          ? AGENT_LABELS[singleAgent].defaultMessage
          : 'Organizando memória...',
      );
      setAgentStages((prev) =>
        singleAgent
          ? {
              ...prev,
              [singleAgent]: {
                status: 'running',
                message: AGENT_LABELS[singleAgent].defaultMessage,
                error: undefined,
              },
            }
          : createInitialAgentStages(),
      );

      const es = createOnboardingEventSource(jobId);
      eventSourceRef.current = es;

      const processEvent = (event: OnboardingJobEvent) => {
        if (event.humanMessage) {
          setHeadlineMessage(event.humanMessage);
        }

        if (isKnownAgent(event.agent)) {
          const agentId = event.agent;
          setAgentStages((prev) => ({
            ...prev,
            [agentId]: {
              status:
                event.status === 'error'
                  ? 'error'
                  : event.status === 'completed' || event.status === 'done'
                    ? 'completed'
                    : 'running',
              message: event.humanMessage || prev[agentId].message,
              error: event.status === 'error' ? event.error || event.humanMessage : undefined,
            },
          }));
        }

        if (event.status === 'completed' || event.status === 'done') {
          void fetchHarness();
        }

        if (event.status === 'done') {
          setJobRunning(false);
          closeEventSource();
        }
      };

      const handleRawData = (raw: string) => {
        const parsed = parseOnboardingEvent(raw);
        if (parsed) processEvent(parsed);
      };

      es.onmessage = (msg) => {
        if (typeof msg.data === 'string') {
          handleRawData(msg.data);
        }
      };

      for (const evtName of ['started', 'progress', 'completed', 'error', 'done', 'update']) {
        es.addEventListener(evtName, (evt) => {
          const messageEvent = evt as MessageEvent<string>;
          if (typeof messageEvent.data === 'string') {
            handleRawData(messageEvent.data);
          }
        });
      }

      es.onerror = () => {
        setJobRunning(false);
        closeEventSource();
        void fetchHarness();
      };
    },
    [closeEventSource, fetchHarness],
  );

  const handleFilesSelected = async (files: File[]) => {
    setUploading(true);
    setUploadError(null);
    try {
      const res = await apiUploadOnboardingFiles(files);
      setUploadStats(res.stats);
      await fetchHarness();
      if (res.jobId) {
        connectJobSse(res.jobId);
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Não foi possível processar os arquivos.',
      );
    } finally {
      setUploading(false);
    }
  };

  const handleLoadSamplePack = async () => {
    setLoadingSample(true);
    setUploadError(null);
    try {
      const res = await apiLoadSamplePack();
      setUploadStats(res.stats);
      await fetchHarness();
      if (res.jobId) {
        connectJobSse(res.jobId);
      }
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Não foi possível carregar o exemplo.',
      );
    } finally {
      setLoadingSample(false);
    }
  };

  const handleImportUrl = async (url: string): Promise<boolean> => {
    setImportingUrl(true);
    setUploadError(null);
    try {
      const res = await apiImportOnboardingUrl(url);
      setUploadStats(res.stats);
      await fetchHarness();
      if (res.jobId) {
        connectJobSse(res.jobId);
      }
      return true;
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Não foi possível importar o conteúdo desta URL.',
      );
      return false;
    } finally {
      setImportingUrl(false);
    }
  };

  const handleSubmitInterview = async (payload: {
    questionId: string;
    question: string;
    answer: string;
    completed?: boolean;
  }): Promise<boolean> => {
    setSubmittingInterview(true);
    setUploadError(null);
    try {
      const res = await apiSubmitInterviewAnswer(payload);
      setSnapshot((prev) => {
        if (!prev) return prev;
        const next = { ...prev, interview: res.interview };
        onSnapshotChangedRef.current?.(next);
        return next;
      });
      if (res.jobId) {
        connectJobSse(res.jobId);
      } else {
        await fetchHarness();
      }
      return true;
    } catch (err) {
      setUploadError(
        err instanceof Error ? err.message : 'Erro ao salvar resposta.',
      );
      return false;
    } finally {
      setSubmittingInterview(false);
    }
  };

  const handleRetryAgent = async (agent: OnboardingAgentId) => {
    setRetryingAgent(agent);
    try {
      const res = await apiRetryOnboardingAgent(agent);
      if (res.jobId) {
        connectJobSse(res.jobId, agent);
      }
    } catch (err) {
      setAgentStages((prev) => ({
        ...prev,
        [agent]: {
          status: 'error',
          message: AGENT_LABELS[agent].title,
          error: err instanceof Error ? err.message : 'Erro ao tentar novamente.',
        },
      }));
    } finally {
      setRetryingAgent(null);
    }
  };

  const privateConcepts = snapshot?.privateConcepts ?? [];
  const publicConcepts = snapshot?.publicConcepts ?? [];
  const skills = snapshot?.skills ?? [];
  const publicCandidates = snapshot?.publicCandidates ?? [];
  const appIdeas = snapshot?.appIdeas ?? [];
  const uploads = snapshot?.uploads ?? [];

  const failedAgents = ORDERED_AGENTS.filter((id) => agentStages[id].status === 'error');
  const completedAgentsCount = ORDERED_AGENTS.filter(
    (id) => agentStages[id].status === 'completed',
  ).length;
  const progressPercent = jobRunning
    ? Math.max(12, Math.round((completedAgentsCount / ORDERED_AGENTS.length) * 100))
    : 100;

  return (
    <div className="flex min-h-full flex-1 flex-col bg-zinc-50/40">
      {/* Clean Commercial Page Header */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-2 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-base font-semibold tracking-tight text-zinc-900">
            {SECTION_TITLES[section]}
          </h1>
        </div>

        <button
          type="button"
          onClick={() => void fetchHarness()}
          disabled={loadingSnapshot}
          title="Atualizar memória"
          aria-label="Atualizar memória"
          className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:opacity-50 sm:min-h-[34px] sm:min-w-[34px]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingSnapshot ? 'animate-spin text-blue-700' : ''}`} />
          <span className="ml-1.5 hidden sm:inline">Atualizar</span>
        </button>
      </header>

      {/* Subtle API key notice when not configured */}
      {!activeKeyConfigured && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-amber-200/80 bg-amber-50/60 px-4 py-2.5 text-xs text-zinc-700 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            <span className="leading-relaxed">
              Leitura local ativa. Configure uma chave de IA para extração automática.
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

      {/* Refined Fluid SSE Progress Strip */}
      {jobVisible && (
        <div
          aria-live="polite"
          className="shrink-0 border-b border-zinc-200 bg-white text-xs shadow-2xs"
        >
          <div className="h-0.5 w-full overflow-hidden bg-zinc-100">
            <div
              className={`h-full transition-all duration-300 ease-out ${
                failedAgents.length > 0
                  ? 'bg-amber-500'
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
              ) : failedAgents.length > 0 ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              ) : (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              )}
              <span className="truncate font-medium text-zinc-900">
                {headlineMessage ||
                  (jobRunning
                    ? 'Processando memória...'
                    : failedAgents.length > 0
                      ? 'Concluído com pendências'
                      : 'Memória atualizada')}
              </span>
              <span className="hidden font-mono text-[11px] tabular-nums text-zinc-400 sm:inline">
                {completedAgentsCount}/{ORDERED_AGENTS.length}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              {ORDERED_AGENTS.map((agentId) => {
                const stage = agentStages[agentId];
                const isRetrying = retryingAgent === agentId;
                return (
                  <span
                    key={agentId}
                    className={`inline-flex items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors ${
                      stage.status === 'running'
                        ? 'bg-blue-50 text-blue-800'
                        : stage.status === 'error'
                          ? 'bg-rose-50 text-rose-700'
                          : 'text-zinc-500'
                    }`}
                  >
                    {stage.status === 'running' && (
                      <Loader2 className="h-3 w-3 animate-spin text-blue-700" />
                    )}
                    {stage.status === 'completed' && (
                      <Check className="h-3 w-3 text-emerald-600" />
                    )}
                    {stage.status === 'error' && (
                      <AlertCircle className="h-3 w-3 text-rose-600" />
                    )}
                    {stage.status === 'idle' && (
                      <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                    )}
                    <span className={stage.status === 'running' ? 'font-medium' : ''}>
                      {AGENT_LABELS[agentId].title}
                    </span>
                    {stage.status === 'error' && (
                      <button
                        type="button"
                        onClick={() => void handleRetryAgent(agentId)}
                        disabled={isRetrying || jobRunning}
                        title={stage.error}
                        className="ml-0.5 inline-flex items-center gap-0.5 font-medium text-rose-700 underline underline-offset-2 hover:text-rose-900 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Tentar</span>
                      </button>
                    )}
                  </span>
                );
              })}

              {!jobRunning && failedAgents.length === 0 && (
                <div className="flex items-center gap-2 pl-1">
                  {section === 'import' && privateConcepts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => onChangeSection('private')}
                      className="font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 transition-colors hover:text-blue-800"
                    >
                      Ver privado
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setJobVisible(false)}
                    aria-label="Ocultar aviso"
                    className="rounded p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Load error */}
      {loadError && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2.5 text-xs text-rose-700 sm:px-6">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void fetchHarness()}
            className="font-medium underline underline-offset-2 hover:text-rose-900"
          >
            Recarregar
          </button>
        </div>
      )}

      {/* Active section content */}
      <div className="flex-1 overflow-y-auto px-4 py-5 sm:px-6 sm:py-7">
        {section === 'import' && (
          <div className="max-w-3xl space-y-8">
            <DropzonePanel
              uploads={uploads}
              stats={uploadStats}
              uploading={uploading}
              loadingSample={loadingSample}
              importingUrl={importingUrl}
              error={uploadError}
              onFilesSelected={handleFilesSelected}
              onLoadSamplePack={handleLoadSamplePack}
              onImportUrl={handleImportUrl}
            />

            <hr className="border-zinc-200/80" />

            <InterviewStepper
              interview={snapshot?.interview ?? null}
              submitting={submittingInterview}
              onSubmitAnswer={handleSubmitInterview}
              onInterviewUpdated={(nextInterview) => {
                setSnapshot((prev) => {
                  if (!prev) return prev;
                  const next = { ...prev, interview: nextInterview };
                  onSnapshotChangedRef.current?.(next);
                  return next;
                });
              }}
            />
          </div>
        )}

        {section === 'private' && (
          <div className="max-w-4xl">
            <PrivateOkfTab concepts={privateConcepts} onChanged={() => fetchHarness()} />
          </div>
        )}

        {section === 'skills' && (
          <div className="max-w-4xl">
            <SkillsTab skills={skills} onChanged={() => fetchHarness()} />
          </div>
        )}

        {section === 'public' && (
          <div className="max-w-4xl">
            <PublicScopeTab
              candidates={publicCandidates}
              publicConcepts={publicConcepts}
              onChanged={() => fetchHarness()}
            />
          </div>
        )}

        {section === 'ideas' && (
          <div className="max-w-4xl">
            <AppIdeasTab
              ideas={appIdeas}
              onCreateAppFromIdea={onCreateAppFromIdea}
              onCreateCustomApp={onCreateCustomApp}
            />
          </div>
        )}
      </div>
    </div>
  );
}

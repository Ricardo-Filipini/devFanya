import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Copy,
  Database,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  GitBranch,
  Landmark,
  Layers,
  LayoutTemplate,
  Loader2,
  Mail,
  MessageSquare,
  PenTool,
  Plug,
  Plus,
  RefreshCw,
  Server,
  X,
} from 'lucide-react';
import type {
  GitHubConnectorStatus,
  GoogleConnectorStatus,
  GoogleServiceId,
  McpCatalogItem,
  OnboardingJobEvent,
  PluggyConnectorStatus,
} from '../../../shared/contracts.js';
import {
  AGENT_LABELS,
  createOnboardingEventSource,
  parseOnboardingEvent,
  type OnboardingAgentId,
} from '../onboarding/onboardingApi.js';
import {
  apiAttachPluggyItem,
  apiConnectMcpServer,
  apiCreateGoogleAuthUrl,
  apiCreatePluggyConnectToken,
  apiDisconnectGitHubConnector,
  apiDisconnectGoogleConnector,
  apiDisconnectMcpServer,
  apiDisconnectPluggy,
  apiGetGitHubConnectorStatus,
  apiGetGoogleConnectorStatus,
  apiGetMcpCatalog,
  apiGetPluggyStatus,
  apiSyncGitHubProfile,
  apiSyncGoogleWorkspace,
  apiSyncLinearWorkspace,
  apiSyncNotionWorkspace,
  apiSyncPluggyFinance,
  apiUpdateGoogleConnectorConfig,
  apiUpdatePluggyConfig,
} from './connectorsApi.js';

export interface ConnectorsPageProps {
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onStatusChanged?: (status: GoogleConnectorStatus) => void;
  onConnectedCountChanged?: (count: number) => void;
  onMemoryUpdated?: () => void;
  onProcessingChanged?: (processing: boolean) => void;
  oauthBanner?: { status: 'connected' | 'error'; message?: string } | null;
  onClearOauthBanner?: () => void;
}

type AgentStageStatus = 'idle' | 'running' | 'completed' | 'error';

interface AgentStageState {
  status: AgentStageStatus;
  message: string;
}

type McpModalState =
  | { kind: 'catalog'; item: McpCatalogItem }
  | { kind: 'custom' }
  | null;

const DEFAULT_REDIRECT_URI = 'http://localhost:3000/api/connectors/google/callback';
const ORDERED_AGENTS: OnboardingAgentId[] = ['perfil', 'rotinas', 'pessoas', 'curador'];

const SERVICE_OPTIONS: Array<{
  id: GoogleServiceId;
  label: string;
  detail: string;
}> = [
  {
    id: 'gmail',
    label: 'Gmail',
    detail: 'Remetentes frequentes, assuntos e trechos dos últimos 30 dias',
  },
  {
    id: 'calendar',
    label: 'Agenda',
    detail: 'Compromissos, rotinas recorrentes e participantes (-30 a +30 dias)',
  },
  {
    id: 'drive',
    label: 'Drive',
    detail: 'Nomes e metadados dos arquivos modificados recentemente',
  },
];

function isKnownAgent(agent: string): agent is OnboardingAgentId {
  return (
    agent === 'perfil' ||
    agent === 'rotinas' ||
    agent === 'pessoas' ||
    agent === 'curador'
  );
}

function createInitialAgentStages(): Record<OnboardingAgentId, AgentStageState> {
  return {
    perfil: { status: 'running', message: AGENT_LABELS.perfil.defaultMessage },
    rotinas: { status: 'running', message: AGENT_LABELS.rotinas.defaultMessage },
    pessoas: { status: 'running', message: AGENT_LABELS.pessoas.defaultMessage },
    curador: { status: 'idle', message: AGENT_LABELS.curador.defaultMessage },
  };
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('pt-BR', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function renderMcpIcon(iconKey: string, id: string, className: string) {
  const key = (iconKey || id).toLowerCase();
  if (key.includes('notion')) return <FileText className={className} />;
  if (key.includes('linear')) return <Layers className={className} />;
  if (key.includes('slack')) return <MessageSquare className={className} />;
  if (key.includes('figma')) return <PenTool className={className} />;
  if (key.includes('supabase') || key.includes('db') || key.includes('database')) {
    return <Database className={className} />;
  }
  if (key.includes('github') || key.includes('git')) return <GitBranch className={className} />;
  if (key.includes('stitch')) return <LayoutTemplate className={className} />;
  if (key.includes('workspace') || key.includes('folder') || key.includes('local')) {
    return <FolderOpen className={className} />;
  }
  return <Server className={className} />;
}

export function ConnectorsPage({
  activeKeyConfigured,
  onOpenSettings,
  onStatusChanged,
  onConnectedCountChanged,
  onMemoryUpdated,
  onProcessingChanged,
  oauthBanner,
  onClearOauthBanner,
}: ConnectorsPageProps) {
  // Global loading & error
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Google Workspace state
  const [googleStatus, setGoogleStatus] = useState<GoogleConnectorStatus | null>(null);
  const [oauthDetailsOpen, setOauthDetailsOpen] = useState(false);
  const [hasInitializedOauthDetails, setHasInitializedOauthDetails] = useState(false);
  const [clientIdInput, setClientIdInput] = useState('');
  const [clientSecretInput, setClientSecretInput] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<string | null>(null);
  const [copiedUri, setCopiedUri] = useState(false);
  const [selectedServices, setSelectedServices] = useState<GoogleServiceId[]>([
    'gmail',
    'calendar',
    'drive',
  ]);
  const [connectingGoogle, setConnectingGoogle] = useState(false);
  const [disconnectingGoogle, setDisconnectingGoogle] = useState(false);
  const [syncingGoogle, setSyncingGoogle] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [syncWarnings, setSyncWarnings] = useState<string[]>([]);
  const [lastGoogleSyncFeedback, setLastGoogleSyncFeedback] = useState<string | null>(null);

  // GitHub state
  const [githubStatus, setGithubStatus] = useState<GitHubConnectorStatus | null>(null);
  const [githubUsername, setGithubUsername] = useState('');
  const [githubToken, setGithubToken] = useState('');
  const [showGithubToken, setShowGithubToken] = useState(false);
  const [syncingGithub, setSyncingGithub] = useState(false);
  const [disconnectingGithub, setDisconnectingGithub] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [lastGithubFeedback, setLastGithubFeedback] = useState<string | null>(null);

  // Open Finance & B3 (Pluggy) state
  const [pluggyStatus, setPluggyStatus] = useState<PluggyConnectorStatus | null>(null);
  const [pluggyDetailsOpen, setPluggyDetailsOpen] = useState(false);
  const [hasInitializedPluggyDetails, setHasInitializedPluggyDetails] = useState(false);
  const [pluggyClientIdInput, setPluggyClientIdInput] = useState('');
  const [pluggyClientSecretInput, setPluggyClientSecretInput] = useState('');
  const [showPluggySecret, setShowPluggySecret] = useState(false);
  const [savingPluggyConfig, setSavingPluggyConfig] = useState(false);
  const [pluggyConfigFeedback, setPluggyConfigFeedback] = useState<string | null>(null);
  const [connectingPluggy, setConnectingPluggy] = useState(false);
  const [attachingPluggy, setAttachingPluggy] = useState(false);
  const [syncingPluggy, setSyncingPluggy] = useState(false);
  const [disconnectingPluggyId, setDisconnectingPluggyId] = useState<string | null>(null);
  const [pluggyError, setPluggyError] = useState<string | null>(null);
  const [lastPluggySyncFeedback, setLastPluggySyncFeedback] = useState<string | null>(null);
  const [pluggyFallbackOpen, setPluggyFallbackOpen] = useState(false);
  const [pluggyItemIdInput, setPluggyItemIdInput] = useState('');
  const pluggyPopupCleanupRef = useRef<(() => void) | null>(null);

  // MCP Catalog state
  const [mcpItems, setMcpItems] = useState<McpCatalogItem[]>([]);
  const [mcpBusyId, setMcpBusyId] = useState<string | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [mcpModal, setMcpModal] = useState<McpModalState>(null);
  const [mcpCredentialInput, setMcpCredentialInput] = useState('');
  const [showMcpCredential, setShowMcpCredential] = useState(false);
  const [customMcpName, setCustomMcpName] = useState('');
  const [customMcpEndpoint, setCustomMcpEndpoint] = useState('');
  const [customMcpToken, setCustomMcpToken] = useState('');
  const [mcpModalSubmitting, setMcpModalSubmitting] = useState(false);
  const [mcpModalError, setMcpModalError] = useState<string | null>(null);
  const [syncingNotion, setSyncingNotion] = useState(false);
  const [notionSyncFeedback, setNotionSyncFeedback] = useState<string | null>(null);
  const [syncingLinear, setSyncingLinear] = useState(false);
  const [linearSyncFeedback, setLinearSyncFeedback] = useState<string | null>(null);

  // SSE job state (shared by Google Workspace & GitHub syncs)
  const [jobRunning, setJobRunning] = useState(false);
  const [jobVisible, setJobVisible] = useState(false);
  const [headlineMessage, setHeadlineMessage] = useState('');
  const [agentStages, setAgentStages] = useState<Record<OnboardingAgentId, AgentStageState>>(() =>
    createInitialAgentStages(),
  );
  const eventSourceRef = useRef<EventSource | null>(null);

  const onStatusChangedRef = useRef(onStatusChanged);
  onStatusChangedRef.current = onStatusChanged;

  const onConnectedCountChangedRef = useRef(onConnectedCountChanged);
  onConnectedCountChangedRef.current = onConnectedCountChanged;

  const onMemoryUpdatedRef = useRef(onMemoryUpdated);
  onMemoryUpdatedRef.current = onMemoryUpdated;

  const onProcessingChangedRef = useRef(onProcessingChanged);
  onProcessingChangedRef.current = onProcessingChanged;

  const isProcessing =
    syncingGoogle ||
    syncingGithub ||
    syncingNotion ||
    syncingLinear ||
    syncingPluggy ||
    attachingPluggy ||
    jobRunning;

  useEffect(() => {
    onProcessingChangedRef.current?.(isProcessing);
  }, [isProcessing]);

  const pluggyConnected = Boolean(
    pluggyStatus && (pluggyStatus.connected || pluggyStatus.items.length > 0),
  );

  const totalConnectedCount =
    (googleStatus?.connected ? 1 : 0) +
    (githubStatus?.connected ? 1 : 0) +
    (pluggyConnected ? 1 : 0) +
    mcpItems.filter((item) => item.connected).length;

  useEffect(() => {
    onConnectedCountChangedRef.current?.(totalConnectedCount);
  }, [totalConnectedCount]);

  const closeEventSource = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      closeEventSource();
      pluggyPopupCleanupRef.current?.();
    };
  }, [closeEventSource]);

  useEffect(() => {
    if (!mcpModal) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !mcpModalSubmitting) {
        setMcpModal(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mcpModal, mcpModalSubmitting]);

  useEffect(() => {
    if (!copiedUri) return;
    const timer = window.setTimeout(() => setCopiedUri(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedUri]);

  const fetchAll = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [gRes, ghRes, mcpRes, pluggyRes] = await Promise.allSettled([
        apiGetGoogleConnectorStatus(),
        apiGetGitHubConnectorStatus(),
        apiGetMcpCatalog(),
        apiGetPluggyStatus(),
      ]);

      if (gRes.status === 'fulfilled') {
        const next = gRes.value;
        setGoogleStatus(next);
        onStatusChangedRef.current?.(next);
        if (next.enabledServices.length > 0) {
          setSelectedServices(next.enabledServices);
        }
        if (!hasInitializedOauthDetails) {
          setOauthDetailsOpen(!next.configured);
          setHasInitializedOauthDetails(true);
        } else if (next.configured) {
          setOauthDetailsOpen(false);
        }
      }

      if (ghRes.status === 'fulfilled') {
        setGithubStatus(ghRes.value);
        if (ghRes.value.username) {
          setGithubUsername((prev) => prev || ghRes.value.username || '');
        }
      }

      if (mcpRes.status === 'fulfilled') {
        setMcpItems(mcpRes.value.items);
      }

      if (pluggyRes.status === 'fulfilled') {
        const nextPluggy = pluggyRes.value;
        setPluggyStatus(nextPluggy);
        if (!hasInitializedPluggyDetails) {
          setPluggyDetailsOpen(!nextPluggy.configured);
          setHasInitializedPluggyDetails(true);
        } else if (nextPluggy.configured) {
          setPluggyDetailsOpen(false);
        }
      }

      if (
        gRes.status === 'rejected' &&
        ghRes.status === 'rejected' &&
        mcpRes.status === 'rejected' &&
        pluggyRes.status === 'rejected'
      ) {
        setLoadError('Não foi possível carregar os conectores do servidor local.');
      }
    } finally {
      setLoading(false);
    }
  }, [hasInitializedOauthDetails, hasInitializedPluggyDetails]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  const connectJobSse = useCallback(
    (jobId: string, initialHeadline: string) => {
      closeEventSource();
      setJobVisible(true);
      setJobRunning(true);
      setHeadlineMessage(initialHeadline);
      setAgentStages(createInitialAgentStages());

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
            },
          }));
        }

        if (event.status === 'completed' || event.status === 'done') {
          onMemoryUpdatedRef.current?.();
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
        onMemoryUpdatedRef.current?.();
      };
    },
    [closeEventSource],
  );

  // Google handlers
  const handleSaveCredentials = async () => {
    const trimmedClientId = clientIdInput.trim();
    if (!trimmedClientId) {
      setGoogleError('Informe o Client ID do Google Cloud para salvar.');
      return;
    }

    setSavingConfig(true);
    setGoogleError(null);
    setConfigFeedback(null);
    try {
      const updated = await apiUpdateGoogleConnectorConfig({
        clientId: trimmedClientId,
        ...(clientSecretInput.trim() ? { clientSecret: clientSecretInput.trim() } : {}),
        enabledServices: selectedServices,
      });
      setGoogleStatus(updated);
      onStatusChangedRef.current?.(updated);
      setClientIdInput('');
      setClientSecretInput('');
      setConfigFeedback('Credenciais salvas localmente.');
      if (updated.configured) {
        setOauthDetailsOpen(false);
      }
    } catch (err) {
      setGoogleError(
        err instanceof Error ? err.message : 'Erro ao salvar credenciais do Google.',
      );
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCopyRedirectUri = async () => {
    const uri = googleStatus?.redirectUri || DEFAULT_REDIRECT_URI;
    try {
      await navigator.clipboard.writeText(uri);
      setCopiedUri(true);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = uri;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
      setCopiedUri(true);
    }
  };

  const handleConnectGoogle = async () => {
    setConnectingGoogle(true);
    setGoogleError(null);
    try {
      const res = await apiCreateGoogleAuthUrl();
      window.location.href = res.url;
    } catch (err) {
      setGoogleError(
        err instanceof Error ? err.message : 'Não foi possível iniciar o login com Google.',
      );
      setConnectingGoogle(false);
    }
  };

  const handleToggleService = (serviceId: GoogleServiceId) => {
    setSelectedServices((prev) =>
      prev.includes(serviceId)
        ? prev.filter((item) => item !== serviceId)
        : [...prev, serviceId],
    );
  };

  const handleSyncGoogle = async () => {
    if (selectedServices.length === 0) {
      setGoogleError('Selecione pelo menos um serviço para sincronizar.');
      return;
    }

    setSyncingGoogle(true);
    setGoogleError(null);
    setSyncWarnings([]);
    setLastGoogleSyncFeedback(null);
    try {
      const res = await apiSyncGoogleWorkspace({
        services: selectedServices,
        daysBack: 30,
      });
      setGoogleStatus(res.status);
      onStatusChangedRef.current?.(res.status);
      setSyncWarnings(res.warnings ?? []);
      setLastGoogleSyncFeedback(res.summary || res.status.lastSyncSummary || null);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando dados do Google na memória...');
      }
    } catch (err) {
      setGoogleError(
        err instanceof Error ? err.message : 'Erro ao sincronizar com Google Workspace.',
      );
    } finally {
      setSyncingGoogle(false);
    }
  };

  const handleDisconnectGoogle = async () => {
    setDisconnectingGoogle(true);
    setGoogleError(null);
    setConfigFeedback(null);
    try {
      const updated = await apiDisconnectGoogleConnector();
      setGoogleStatus(updated);
      onStatusChangedRef.current?.(updated);
      setSyncWarnings([]);
      setLastGoogleSyncFeedback(null);
    } catch (err) {
      setGoogleError(
        err instanceof Error ? err.message : 'Não foi possível desconectar a conta Google.',
      );
    } finally {
      setDisconnectingGoogle(false);
    }
  };

  // GitHub handlers
  const handleSyncGithub = async () => {
    const trimmedUser = githubUsername.trim();
    if (!trimmedUser) {
      setGithubError('Informe seu usuário do GitHub para sincronizar.');
      return;
    }

    setSyncingGithub(true);
    setGithubError(null);
    setLastGithubFeedback(null);
    try {
      const res = await apiSyncGitHubProfile({
        username: trimmedUser,
        ...(githubToken.trim() ? { token: githubToken.trim() } : {}),
        includeReadmes: true,
      });
      setGithubStatus(res.status);
      if (res.status.username) {
        setGithubUsername(res.status.username);
      }
      setGithubToken('');
      setLastGithubFeedback(res.summary || res.status.lastSyncSummary || null);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando perfil e repositórios do GitHub na memória...');
      }
    } catch (err) {
      setGithubError(
        err instanceof Error ? err.message : 'Erro ao sincronizar perfil do GitHub.',
      );
    } finally {
      setSyncingGithub(false);
    }
  };

  const handleDisconnectGithub = async () => {
    setDisconnectingGithub(true);
    setGithubError(null);
    try {
      const updated = await apiDisconnectGitHubConnector();
      setGithubStatus(updated);
      setGithubUsername('');
      setGithubToken('');
      setLastGithubFeedback(null);
    } catch (err) {
      setGithubError(
        err instanceof Error ? err.message : 'Não foi possível desconectar o GitHub.',
      );
    } finally {
      setDisconnectingGithub(false);
    }
  };

  // Pluggy Open Finance handlers
  const handleSavePluggyCredentials = async () => {
    const trimmedClientId = pluggyClientIdInput.trim();
    if (!trimmedClientId) {
      setPluggyError('Informe o Client ID da Pluggy para salvar.');
      return;
    }

    setSavingPluggyConfig(true);
    setPluggyError(null);
    setPluggyConfigFeedback(null);
    try {
      const updated = await apiUpdatePluggyConfig({
        clientId: trimmedClientId,
        ...(pluggyClientSecretInput.trim()
          ? { clientSecret: pluggyClientSecretInput.trim() }
          : {}),
      });
      setPluggyStatus(updated);
      setPluggyClientIdInput('');
      setPluggyClientSecretInput('');
      setPluggyConfigFeedback('Credenciais salvas localmente.');
      if (updated.configured) {
        setPluggyDetailsOpen(false);
      }
    } catch (err) {
      setPluggyError(
        err instanceof Error ? err.message : 'Erro ao salvar credenciais da Pluggy.',
      );
    } finally {
      setSavingPluggyConfig(false);
    }
  };

  const attachPluggyItemById = async (itemId: string, institutionName?: string) => {
    setAttachingPluggy(true);
    setPluggyError(null);
    setLastPluggySyncFeedback(null);
    try {
      const res = await apiAttachPluggyItem({
        itemId,
        ...(institutionName ? { institutionName } : {}),
      });
      setPluggyStatus(res.status);
      setPluggyItemIdInput('');
      setPluggyFallbackOpen(false);
      setLastPluggySyncFeedback(res.summary || res.status.lastSyncSummary || null);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando contas, B3 e transações na memória...');
      }
    } catch (err) {
      setPluggyError(
        err instanceof Error
          ? err.message
          : 'Não foi possível vincular a instituição do Pluggy.',
      );
    } finally {
      setAttachingPluggy(false);
    }
  };

  const handleConnectPluggy = async () => {
    pluggyPopupCleanupRef.current?.();
    setConnectingPluggy(true);
    setPluggyError(null);
    try {
      const { widgetUrl } = await apiCreatePluggyConnectToken();
      const width = 460;
      const height = 700;
      const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
      const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
      const popup = window.open(
        widgetUrl,
        'pluggy-connect',
        `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      );

      if (!popup) {
        setConnectingPluggy(false);
        setPluggyFallbackOpen(true);
        setPluggyError(
          'O navegador bloqueou a janela popup. Libere popups para este site ou conecte usando o Item ID abaixo.',
        );
        return;
      }

      let cleaned = false;
      let closedTimer: number | null = null;

      const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener('message', handleMessage);
        if (closedTimer !== null) {
          window.clearInterval(closedTimer);
          closedTimer = null;
        }
        if (pluggyPopupCleanupRef.current === cleanup) {
          pluggyPopupCleanupRef.current = null;
        }
      };

      const handleMessage = (event: MessageEvent) => {
        try {
          const originHost = new URL(event.origin).hostname;
          if (!originHost.endsWith('pluggy.ai')) return;
        } catch {
          return;
        }

        let payload: Record<string, unknown> | null = null;
        if (typeof event.data === 'string') {
          try {
            const parsed = JSON.parse(event.data) as unknown;
            if (parsed && typeof parsed === 'object') {
              payload = parsed as Record<string, unknown>;
            }
          } catch {
            return;
          }
        } else if (event.data && typeof event.data === 'object') {
          payload = event.data as Record<string, unknown>;
        }
        if (!payload) return;

        const evtName = String(payload.event ?? payload.type ?? '').toUpperCase();
        const nestedData =
          payload.data && typeof payload.data === 'object'
            ? (payload.data as Record<string, unknown>)
            : null;
        const itemObj =
          nestedData?.item && typeof nestedData.item === 'object'
            ? (nestedData.item as Record<string, unknown>)
            : payload.item && typeof payload.item === 'object'
              ? (payload.item as Record<string, unknown>)
              : null;

        const itemId =
          typeof itemObj?.id === 'string'
            ? itemObj.id
            : typeof payload.itemId === 'string'
              ? payload.itemId
              : typeof nestedData?.itemId === 'string'
                ? nestedData.itemId
                : '';

        const connectorObj =
          itemObj?.connector && typeof itemObj.connector === 'object'
            ? (itemObj.connector as Record<string, unknown>)
            : null;
        const institutionName =
          typeof connectorObj?.name === 'string'
            ? connectorObj.name
            : typeof payload.institutionName === 'string'
              ? payload.institutionName
              : undefined;

        if ((evtName === 'SUCCESS' || evtName === 'ONSUCCESS') && itemId) {
          cleanup();
          setConnectingPluggy(false);
          try {
            popup.close();
          } catch {
            // Ignore cross-origin close errors
          }
          void attachPluggyItemById(itemId, institutionName);
          return;
        }

        if (evtName === 'ERROR' || evtName === 'ONERROR') {
          cleanup();
          setConnectingPluggy(false);
          const msg =
            typeof payload.message === 'string'
              ? payload.message
              : 'Não foi possível concluir a conexão no Pluggy Connect.';
          setPluggyError(msg);
          return;
        }

        if (evtName === 'CLOSE' || evtName === 'ONCLOSE') {
          cleanup();
          setConnectingPluggy(false);
        }
      };

      window.addEventListener('message', handleMessage);
      closedTimer = window.setInterval(() => {
        if (popup.closed) {
          cleanup();
          setConnectingPluggy(false);
        }
      }, 500);
      pluggyPopupCleanupRef.current = cleanup;
    } catch (err) {
      setPluggyError(
        err instanceof Error
          ? err.message
          : 'Não foi possível iniciar o widget Open Finance da Pluggy.',
      );
      setConnectingPluggy(false);
    }
  };

  const handleManualAttachPluggy = async () => {
    const trimmed = pluggyItemIdInput.trim();
    if (!trimmed) {
      setPluggyError('Informe o Item ID retornado pela Pluggy para conectar.');
      return;
    }
    await attachPluggyItemById(trimmed);
  };

  const handleSyncPluggy = async () => {
    setSyncingPluggy(true);
    setPluggyError(null);
    setLastPluggySyncFeedback(null);
    try {
      const res = await apiSyncPluggyFinance();
      setPluggyStatus(res.status);
      setLastPluggySyncFeedback(res.summary || res.status.lastSyncSummary || null);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando contas, B3 e transações na memória...');
      }
    } catch (err) {
      setPluggyError(
        err instanceof Error ? err.message : 'Erro ao sincronizar finanças via Pluggy.',
      );
    } finally {
      setSyncingPluggy(false);
    }
  };

  const handleDisconnectPluggy = async (itemId?: string) => {
    setDisconnectingPluggyId(itemId ?? '__all__');
    setPluggyError(null);
    try {
      const updated = await apiDisconnectPluggy(itemId);
      setPluggyStatus(updated);
      if (!itemId || updated.items.length === 0) {
        setLastPluggySyncFeedback(null);
      }
    } catch (err) {
      setPluggyError(
        err instanceof Error
          ? err.message
          : 'Não foi possível desconectar a conta Open Finance.',
      );
    } finally {
      setDisconnectingPluggyId(null);
    }
  };

  // MCP handlers
  const handleClickConnectMcp = async (item: McpCatalogItem) => {
    setMcpError(null);
    if (item.authType === 'none') {
      setMcpBusyId(item.id);
      try {
        const res = await apiConnectMcpServer({ serverId: item.id });
        setMcpItems(res.items);
      } catch (err) {
        setMcpError(
          err instanceof Error ? err.message : `Não foi possível conectar ${item.name}.`,
        );
      } finally {
        setMcpBusyId(null);
      }
      return;
    }

    setMcpCredentialInput(item.authType === 'url' ? item.defaultEndpoint || '' : '');
    setShowMcpCredential(false);
    setMcpModalError(null);
    setMcpModal({ kind: 'catalog', item });
  };

  const handleOpenCustomMcpModal = () => {
    setCustomMcpName('');
    setCustomMcpEndpoint('');
    setCustomMcpToken('');
    setShowMcpCredential(false);
    setMcpModalError(null);
    setMcpModal({ kind: 'custom' });
  };

  const handleSubmitMcpModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpModal) return;

    setMcpModalSubmitting(true);
    setMcpModalError(null);

    try {
      if (mcpModal.kind === 'catalog') {
        const value = mcpCredentialInput.trim();
        if (!value) {
          setMcpModalError(
            mcpModal.item.authType === 'url'
              ? 'Informe a URL do servidor MCP.'
              : `Informe o campo ${mcpModal.item.authLabel || 'Token'} para conectar.`,
          );
          setMcpModalSubmitting(false);
          return;
        }

        const res = await apiConnectMcpServer({
          serverId: mcpModal.item.id,
          ...(mcpModal.item.authType === 'url'
            ? { endpoint: value }
            : { token: value, endpoint: mcpModal.item.defaultEndpoint }),
        });
        setMcpItems(res.items);
        setMcpModal(null);
      } else {
        const trimmedName = customMcpName.trim();
        const trimmedEndpoint = customMcpEndpoint.trim();
        if (!trimmedName) {
          setMcpModalError('Informe um nome para o servidor MCP.');
          setMcpModalSubmitting(false);
          return;
        }
        if (!trimmedEndpoint) {
          setMcpModalError('Informe o endpoint HTTP/SSE do servidor MCP.');
          setMcpModalSubmitting(false);
          return;
        }

        const res = await apiConnectMcpServer({
          serverId: 'custom',
          name: trimmedName,
          endpoint: trimmedEndpoint,
          ...(customMcpToken.trim() ? { token: customMcpToken.trim() } : {}),
        });
        setMcpItems(res.items);
        setMcpModal(null);
      }
    } catch (err) {
      setMcpModalError(
        err instanceof Error ? err.message : 'Não foi possível conectar o servidor MCP.',
      );
    } finally {
      setMcpModalSubmitting(false);
    }
  };

  const handleDisconnectMcp = async (item: McpCatalogItem) => {
    setMcpError(null);
    setMcpBusyId(item.id);
    try {
      const res = await apiDisconnectMcpServer(item.id);
      setMcpItems(res.items);
      if (item.id === 'notion') {
        setNotionSyncFeedback(null);
      }
      if (item.id === 'linear') {
        setLinearSyncFeedback(null);
      }
    } catch (err) {
      setMcpError(
        err instanceof Error ? err.message : `Não foi possível desconectar ${item.name}.`,
      );
    } finally {
      setMcpBusyId(null);
    }
  };

  const handleSyncNotion = async () => {
    setSyncingNotion(true);
    setMcpError(null);
    setNotionSyncFeedback(null);
    try {
      const res = await apiSyncNotionWorkspace();
      setNotionSyncFeedback(res.summary);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando páginas do Notion na memória...');
      }
    } catch (err) {
      setMcpError(
        err instanceof Error ? err.message : 'Erro ao sincronizar páginas do Notion.',
      );
    } finally {
      setSyncingNotion(false);
    }
  };

  const handleSyncLinear = async () => {
    setSyncingLinear(true);
    setMcpError(null);
    setLinearSyncFeedback(null);
    try {
      const res = await apiSyncLinearWorkspace();
      setLinearSyncFeedback(res.summary);
      onMemoryUpdatedRef.current?.();
      if (res.jobId) {
        connectJobSse(res.jobId, 'Organizando issues e projetos do Linear na memória...');
      }
    } catch (err) {
      setMcpError(
        err instanceof Error ? err.message : 'Erro ao sincronizar issues do Linear.',
      );
    } finally {
      setSyncingLinear(false);
    }
  };

  const redirectUri = googleStatus?.redirectUri || DEFAULT_REDIRECT_URI;
  const failedAgents = ORDERED_AGENTS.filter((id) => agentStages[id].status === 'error');
  const connectedMcpCount = mcpItems.filter((item) => item.connected).length;

  return (
    <div className="flex min-h-full flex-col bg-[#FAFAFA]">
      {/* Clean Page Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-white px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-sm font-semibold tracking-tight text-zinc-900">
            Conectores
          </h1>
          {totalConnectedCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums text-emerald-800">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
              {totalConnectedCount} {totalConnectedCount === 1 ? 'ativo' : 'ativos'}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => void fetchAll()}
          disabled={loading}
          title="Atualizar conectores"
          aria-label="Atualizar conectores"
          className="inline-flex h-10 w-10 items-center justify-center rounded-md text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 sm:h-8 sm:w-8"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </header>

      {/* Subtle API key notice when not configured */}
      {!activeKeyConfigured && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-2.5 text-xs text-zinc-600 sm:px-6">
          <div className="flex items-center gap-2">
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-600" />
            <span>
              Configure uma chave de IA para extrair automaticamente os dados sincronizados para a
              Memória.
            </span>
          </div>
          <button
            type="button"
            onClick={onOpenSettings}
            className="shrink-0 font-medium text-blue-700 underline underline-offset-2 hover:text-blue-800"
          >
            Configurar
          </button>
        </div>
      )}

      {/* Discreet SSE Progress Strip */}
      {jobVisible && (
        <div
          aria-live="polite"
          className="shrink-0 border-b border-zinc-200 bg-white px-4 py-2.5 text-xs sm:px-6"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-zinc-700">
              {jobRunning ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-blue-700" />
              ) : failedAgents.length > 0 ? (
                <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-600" />
              ) : (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
              )}
              <span className="font-medium text-zinc-900">
                {headlineMessage ||
                  (jobRunning
                    ? 'Sincronizando memória...'
                    : failedAgents.length > 0
                      ? 'Concluído com pendências'
                      : 'Memória atualizada')}
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              {ORDERED_AGENTS.map((agentId) => {
                const stage = agentStages[agentId];
                return (
                  <span key={agentId} className="inline-flex items-center gap-1.5 text-zinc-500">
                    {stage.status === 'running' && (
                      <Loader2 className="h-3 w-3 animate-spin text-blue-700" />
                    )}
                    {stage.status === 'completed' && (
                      <Check className="h-3 w-3 text-emerald-700" />
                    )}
                    {stage.status === 'error' && (
                      <AlertCircle className="h-3 w-3 text-rose-700" />
                    )}
                    {stage.status === 'idle' && (
                      <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                    )}
                    <span className={stage.status === 'error' ? 'text-rose-700' : ''}>
                      {AGENT_LABELS[agentId].title}
                    </span>
                  </span>
                );
              })}

              {!jobRunning && (
                <button
                  type="button"
                  onClick={() => setJobVisible(false)}
                  aria-label="Ocultar aviso"
                  className="rounded p-1 text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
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
        <div className="mx-auto max-w-5xl space-y-8 px-4 py-6 sm:px-6">
          {/* OAuth Callback Banner */}
          {oauthBanner && (
            <div
              className={`flex items-start justify-between gap-3 rounded-lg border px-4 py-3 text-xs ${
                oauthBanner.status === 'connected'
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-700'
              }`}
            >
              <div className="flex items-start gap-2">
                {oauthBanner.status === 'connected' ? (
                  <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                ) : (
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                )}
                <span>
                  {oauthBanner.message ||
                    (oauthBanner.status === 'connected'
                      ? 'Conta Google conectada com sucesso.'
                      : 'Não foi possível concluir a conexão com o Google.')}
                </span>
              </div>
              {onClearOauthBanner && (
                <button
                  type="button"
                  onClick={onClearOauthBanner}
                  aria-label="Fechar aviso"
                  className="rounded p-1 opacity-70 transition-opacity hover:opacity-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}

          {/* Load Error */}
          {loadError && (
            <div className="flex items-center justify-between gap-3 rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700">
              <div className="flex items-center gap-2">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{loadError}</span>
              </div>
              <button
                type="button"
                onClick={() => void fetchAll()}
                className="font-medium underline underline-offset-2 hover:text-rose-900"
              >
                Recarregar
              </button>
            </div>
          )}

          {/* ============================================================== */}
          {/* Seção 1 — Contas conectadas (Google Workspace & GitHub)        */}
          {/* ============================================================== */}
          <section aria-labelledby="section-accounts-heading" className="space-y-4">
            <div>
              <h2
                id="section-accounts-heading"
                className="text-base font-semibold tracking-tight text-zinc-900"
              >
                Contas conectadas
              </h2>
              <p className="mt-0.5 text-sm text-zinc-500">
                Sincronize suas contas para alimentar sua Memória local automaticamente.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* Card 1: Google Workspace */}
              <article className="flex flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-[0_1px_2px_rgba(24,24,27,0.04)]">
                {/* Header */}
                <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
                        googleStatus?.connected
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                      }`}
                    >
                      <Mail className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                        Google Workspace
                      </h3>
                      <p className="mt-0.5 text-xs text-zinc-500">
                        Gmail · Agenda · Drive
                      </p>
                    </div>
                  </div>

                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${
                      googleStatus?.connected
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : googleStatus?.configured
                          ? 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                          : 'border-amber-200 bg-amber-50 text-amber-800'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        googleStatus?.connected
                          ? 'bg-emerald-600'
                          : googleStatus?.configured
                            ? 'bg-zinc-400'
                            : 'bg-amber-600'
                      }`}
                    />
                    {loading && !googleStatus
                      ? 'Verificando'
                      : googleStatus?.connected
                        ? 'Conectado'
                        : googleStatus?.configured
                          ? 'Pronto'
                          : 'Configurar'}
                  </span>
                </div>

                {/* Body */}
                <div className="flex flex-1 flex-col justify-between">
                  <div className="space-y-4 px-5 py-4">
                    {googleStatus?.connected ? (
                      <>
                        {googleStatus.email && (
                          <div className="flex items-center justify-between gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2 text-xs">
                            <span className="truncate font-mono text-zinc-800">
                              {googleStatus.email}
                            </span>
                            <span className="shrink-0 text-[11px] text-zinc-500">
                              Somente leitura
                            </span>
                          </div>
                        )}

                        <div className="space-y-2">
                          <p className="text-xs font-medium text-zinc-700">Fontes incluídas</p>
                          <div className="space-y-1.5">
                            {SERVICE_OPTIONS.map((service) => {
                              const checked = selectedServices.includes(service.id);
                              return (
                                <label
                                  key={service.id}
                                  className="flex cursor-pointer items-start gap-2.5 rounded-md border border-zinc-200 bg-white px-3 py-2 transition-colors hover:border-zinc-300 hover:bg-[#FAFAFA]"
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => handleToggleService(service.id)}
                                    disabled={syncingGoogle || jobRunning}
                                    className="mt-0.5 h-4 w-4 rounded border-zinc-300 accent-blue-700"
                                  />
                                  <span className="min-w-0">
                                    <span className="block text-xs font-medium text-zinc-900">
                                      {service.label}
                                    </span>
                                    <span className="block text-[11px] text-zinc-500">
                                      {service.detail}
                                    </span>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => void handleSyncGoogle()}
                            disabled={
                              syncingGoogle || jobRunning || selectedServices.length === 0
                            }
                            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                          >
                            {(syncingGoogle || jobRunning) && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            )}
                            <span>
                              {syncingGoogle
                                ? 'Coletando...'
                                : jobRunning
                                  ? 'Processando...'
                                  : 'Sincronizar agora'}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDisconnectGoogle()}
                            disabled={disconnectingGoogle || syncingGoogle || jobRunning}
                            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                          >
                            {disconnectingGoogle && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            )}
                            <span>Desconectar</span>
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="space-y-4">
                        <p className="text-sm leading-relaxed text-zinc-600">
                          E-mails, agenda e arquivos do Drive em modo leitura para manter sua
                          Memória sempre atualizada.
                        </p>

                        <div className="flex flex-wrap items-center gap-3">
                          <button
                            type="button"
                            onClick={() => void handleConnectGoogle()}
                            disabled={!googleStatus?.configured || connectingGoogle || savingConfig}
                            className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[38px]"
                          >
                            {connectingGoogle ? (
                              <Loader2 className="h-4 w-4 animate-spin" />
                            ) : (
                              <Plug className="h-4 w-4" />
                            )}
                            <span>Conectar com Google</span>
                          </button>

                          {!googleStatus?.configured && !loading && (
                            <span className="text-xs text-zinc-500">
                              Configure as credenciais abaixo para ativar o botão.
                            </span>
                          )}
                        </div>
                      </div>
                    )}

                    {/* Action Error */}
                    {googleError && (
                      <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{googleError}</span>
                      </div>
                    )}

                    {/* Sync Warnings */}
                    {syncWarnings.length > 0 && (
                      <div className="space-y-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-800">
                        <p className="font-medium">Avisos da sincronização</p>
                        <ul className="space-y-1">
                          {syncWarnings.map((warning, idx) => (
                            <li key={`${warning}-${idx}`} className="leading-relaxed">
                              • {warning}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Last Sync Metadata */}
                    {(googleStatus?.lastSyncAt ||
                      googleStatus?.lastSyncSummary ||
                      lastGoogleSyncFeedback) && (
                      <div className="space-y-1 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2.5 text-xs text-zinc-600">
                        {googleStatus?.lastSyncAt && (
                          <p className="text-[11px] text-zinc-500">
                            Última sincronização:{' '}
                            <span className="font-mono font-medium tabular-nums text-zinc-700">
                              {formatDateTime(googleStatus.lastSyncAt)}
                            </span>
                          </p>
                        )}
                        {(lastGoogleSyncFeedback || googleStatus?.lastSyncSummary) && (
                          <p className="text-zinc-700">
                            {lastGoogleSyncFeedback || googleStatus?.lastSyncSummary}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Discreet Technical Disclosure Footer */}
                  <details
                    open={oauthDetailsOpen}
                    onToggle={(e) => setOauthDetailsOpen(e.currentTarget.open)}
                    className="group border-t border-zinc-200 bg-[#FAFAFA]/60 px-5 py-3"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs text-zinc-500 transition-colors hover:text-zinc-900 [&::-webkit-details-marker]:hidden">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <ChevronRight className="h-3.5 w-3.5 text-zinc-400 transition-transform group-open:rotate-90" />
                        <span>Configuração técnica do aplicativo</span>
                      </span>
                      {googleStatus?.clientIdPreview && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">
                          {googleStatus.clientIdPreview}
                        </span>
                      )}
                    </summary>

                    <div className="mt-3.5 space-y-3.5">
                      <div className="space-y-3">
                        <div>
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <label
                              htmlFor="google-client-id"
                              className="text-xs font-medium text-zinc-700"
                            >
                              Client ID
                            </label>
                            {googleStatus?.clientIdPreview && (
                              <span className="font-mono text-[11px] text-zinc-400">
                                Atual: {googleStatus.clientIdPreview}
                              </span>
                            )}
                          </div>
                          <input
                            id="google-client-id"
                            type="text"
                            value={clientIdInput}
                            onChange={(e) => setClientIdInput(e.target.value)}
                            placeholder="1234567890-abc....apps.googleusercontent.com"
                            className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                          />
                        </div>

                        <div>
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <label
                              htmlFor="google-client-secret"
                              className="text-xs font-medium text-zinc-700"
                            >
                              Client Secret
                            </label>
                            {googleStatus?.hasClientSecret && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                                Configurado
                              </span>
                            )}
                          </div>
                          <div className="relative">
                            <input
                              id="google-client-secret"
                              type={showSecret ? 'text' : 'password'}
                              value={clientSecretInput}
                              onChange={(e) => setClientSecretInput(e.target.value)}
                              placeholder={
                                googleStatus?.hasClientSecret
                                  ? 'Manter secret atual ou colar novo'
                                  : 'GOCSPX-...'
                              }
                              className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 pr-10 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowSecret((prev) => !prev)}
                              aria-label={showSecret ? 'Ocultar secret' : 'Mostrar secret'}
                              className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-zinc-400 hover:text-zinc-700"
                            >
                              {showSecret ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => void handleSaveCredentials()}
                            disabled={savingConfig || !clientIdInput.trim()}
                            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[32px]"
                          >
                            {savingConfig && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>Salvar credenciais</span>
                          </button>

                          {configFeedback && (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-700">
                              <Check className="h-3.5 w-3.5" />
                              {configFeedback}
                            </span>
                          )}
                        </div>
                      </div>

                      {/* Redirect URI */}
                      <div className="space-y-1.5 border-t border-zinc-200 pt-3">
                        <p className="text-xs font-medium text-zinc-700">URI de redirecionamento</p>
                        <div className="flex items-center gap-2">
                          <code className="min-w-0 flex-1 truncate rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-[11px] text-zinc-700">
                            {redirectUri}
                          </code>
                          <button
                            type="button"
                            onClick={() => void handleCopyRedirectUri()}
                            className="inline-flex min-h-[34px] shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100"
                          >
                            {copiedUri ? (
                              <>
                                <Check className="h-3.5 w-3.5 text-emerald-700" />
                                <span>Copiado</span>
                              </>
                            ) : (
                              <>
                                <Copy className="h-3.5 w-3.5 text-zinc-500" />
                                <span>Copiar</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Direct Google Cloud Links */}
                      <div className="space-y-2 border-t border-zinc-200 pt-3 text-xs leading-relaxed text-zinc-600">
                        <p className="font-medium text-zinc-700">
                          Links rápidos do Google Cloud
                        </p>
                        <div className="flex flex-wrap gap-x-3 gap-y-1.5">
                          <a
                            href="https://console.cloud.google.com/projectcreate"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                          >
                            <span>Criar projeto</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <a
                            href="https://console.cloud.google.com/apis/library/gmail.googleapis.com"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                          >
                            <span>Gmail API</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <a
                            href="https://console.cloud.google.com/apis/library/calendar-json.googleapis.com"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                          >
                            <span>Calendar API</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <a
                            href="https://console.cloud.google.com/apis/library/drive.googleapis.com"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                          >
                            <span>Drive API</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                          <a
                            href="https://console.cloud.google.com/auth/clients/create"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                          >
                            <span>Criar Client OAuth</span>
                            <ExternalLink className="h-3 w-3 shrink-0" />
                          </a>
                        </div>
                      </div>
                    </div>
                  </details>
                </div>
              </article>

              {/* Card 2: GitHub */}
              <article className="flex flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-[0_1px_2px_rgba(24,24,27,0.04)]">
                {/* Header */}
                <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
                        githubStatus?.connected
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                      }`}
                    >
                      <GitBranch className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold tracking-tight text-zinc-900">GitHub</h3>
                      <p className="mt-0.5 text-xs text-zinc-500">
                        Perfil, repositórios e skills técnicas
                      </p>
                    </div>
                  </div>

                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${
                      githubStatus?.connected
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-zinc-200 bg-[#FAFAFA] text-zinc-600'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        githubStatus?.connected ? 'bg-emerald-600' : 'bg-zinc-300'
                      }`}
                    />
                    {githubStatus?.connected && githubStatus.username
                      ? `@${githubStatus.username}`
                      : 'Não conectado'}
                  </span>
                </div>

                {/* Body */}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleSyncGithub();
                  }}
                  className="flex flex-1 flex-col justify-between px-5 py-4"
                >
                  <div className="space-y-3.5">
                    <div>
                      <label
                        htmlFor="github-username"
                        className="mb-1.5 block text-xs font-medium text-zinc-700"
                      >
                        Usuário do GitHub
                      </label>
                      <input
                        id="github-username"
                        type="text"
                        value={githubUsername}
                        onChange={(e) => setGithubUsername(e.target.value)}
                        placeholder="seu-usuario"
                        disabled={syncingGithub || jobRunning}
                        className="min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none disabled:opacity-60 sm:min-h-[38px]"
                      />
                      <p className="mt-1 text-[11px] text-zinc-500">
                        Funciona sem token para repositórios públicos. Aceita handle ou URL.
                      </p>
                    </div>

                    <details className="group rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs text-zinc-600 transition-colors hover:text-zinc-900 [&::-webkit-details-marker]:hidden">
                        <span className="inline-flex items-center gap-1.5 font-medium">
                          <ChevronRight className="h-3.5 w-3.5 text-zinc-400 transition-transform group-open:rotate-90" />
                          <span>Token opcional (repositórios privados)</span>
                        </span>
                        {githubStatus?.hasToken && (
                          <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                            Salvo
                          </span>
                        )}
                      </summary>

                      <div className="mt-2.5">
                        <div className="relative">
                          <input
                            id="github-token"
                            type={showGithubToken ? 'text' : 'password'}
                            value={githubToken}
                            onChange={(e) => setGithubToken(e.target.value)}
                            placeholder={
                              githubStatus?.hasToken
                                ? 'Manter token salvo ou colar novo'
                                : 'ghp_... ou github_pat_...'
                            }
                            disabled={syncingGithub || jobRunning}
                            className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 pr-10 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                          />
                          <button
                            type="button"
                            onClick={() => setShowGithubToken((prev) => !prev)}
                            aria-label={showGithubToken ? 'Ocultar token' : 'Mostrar token'}
                            className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-zinc-400 hover:text-zinc-700"
                          >
                            {showGithubToken ? (
                              <EyeOff className="h-3.5 w-3.5" />
                            ) : (
                              <Eye className="h-3.5 w-3.5" />
                            )}
                          </button>
                        </div>
                      </div>
                    </details>

                    <div className="flex flex-wrap items-center gap-2 pt-0.5">
                      <button
                        type="submit"
                        disabled={syncingGithub || jobRunning || !githubUsername.trim()}
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                      >
                        {(syncingGithub || jobRunning) && (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        )}
                        <span>
                          {syncingGithub ? 'Sincronizando GitHub...' : 'Sincronizar GitHub'}
                        </span>
                      </button>

                      {githubStatus?.connected && (
                        <button
                          type="button"
                          onClick={() => void handleDisconnectGithub()}
                          disabled={disconnectingGithub || syncingGithub || jobRunning}
                          className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                        >
                          {disconnectingGithub && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          )}
                          <span>Desconectar</span>
                        </button>
                      )}
                    </div>

                    {githubError && (
                      <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{githubError}</span>
                      </div>
                    )}

                    {(githubStatus?.lastSyncAt ||
                      githubStatus?.lastSyncSummary ||
                      lastGithubFeedback) && (
                      <div className="space-y-1 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2.5 text-xs text-zinc-600">
                        {githubStatus?.lastSyncAt && (
                          <p className="text-[11px] text-zinc-500">
                            Última sincronização:{' '}
                            <span className="font-mono font-medium tabular-nums text-zinc-700">
                              {formatDateTime(githubStatus.lastSyncAt)}
                            </span>
                          </p>
                        )}
                        {(lastGithubFeedback || githubStatus?.lastSyncSummary) && (
                          <p className="text-zinc-700">
                            {lastGithubFeedback || githubStatus?.lastSyncSummary}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </form>
              </article>

              {/* Card 3: Open Finance & B3 (Pluggy) */}
              <article className="flex flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-[0_1px_2px_rgba(24,24,27,0.04)]">
                {/* Header */}
                <div className="flex items-start justify-between gap-3 border-b border-zinc-200 px-5 py-4">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border ${
                        (pluggyStatus?.items.length ?? 0) > 0
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                          : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                      }`}
                    >
                      <Landmark className="h-4 w-4" />
                    </span>
                    <div className="min-w-0">
                      <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                        Open Finance &amp; B3 (Pluggy)
                      </h3>
                      <p className="mt-0.5 text-xs text-zinc-500">
                        Bancos · Corretoras B3 · Renda Fixa
                      </p>
                    </div>
                  </div>

                  <span
                    className={`inline-flex shrink-0 items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${
                      (pluggyStatus?.items.length ?? 0) > 0
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : pluggyStatus?.configured
                          ? 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                          : 'border-amber-200 bg-amber-50 text-amber-800'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        (pluggyStatus?.items.length ?? 0) > 0
                          ? 'bg-emerald-600'
                          : pluggyStatus?.configured
                            ? 'bg-zinc-400'
                            : 'bg-amber-600'
                      }`}
                    />
                    {loading && !pluggyStatus
                      ? 'Verificando'
                      : (pluggyStatus?.items.length ?? 0) > 0
                        ? `${pluggyStatus?.items.length} ${pluggyStatus?.items.length === 1 ? 'conta' : 'contas'}`
                        : pluggyStatus?.configured
                          ? 'Pronto'
                          : 'Configurar'}
                  </span>
                </div>

                {/* Body */}
                <div className="flex flex-1 flex-col justify-between">
                  <div className="space-y-4 px-5 py-4">
                    <div className="space-y-2">
                      <span className="inline-flex items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-800">
                        <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                        100% privado
                      </span>
                      <p className="text-sm leading-relaxed text-zinc-600">
                        Contas, investimentos B3, Renda Fixa e transações via Open Finance Brasil —
                        nunca publicado no Público.
                      </p>
                    </div>

                    {pluggyStatus && pluggyStatus.items.length > 0 && (
                      <div className="space-y-2">
                        <p className="text-xs font-medium text-zinc-700">
                          Instituições conectadas
                        </p>
                        <ul className="divide-y divide-zinc-200 rounded-md border border-zinc-200 bg-[#FAFAFA]">
                          {pluggyStatus.items.map((item) => {
                            const removingThis = disconnectingPluggyId === item.itemId;
                            return (
                              <li
                                key={item.itemId}
                                className="flex items-center justify-between gap-2 px-3 py-2 text-xs"
                              >
                                <div className="min-w-0">
                                  <p className="truncate font-medium text-zinc-900">
                                    {item.institutionName}
                                  </p>
                                  <p className="truncate font-mono text-[11px] tabular-nums text-zinc-500">
                                    {item.lastSyncAt
                                      ? `Sync ${formatDateTime(item.lastSyncAt)}`
                                      : `Conectado ${formatDateTime(item.connectedAt)}`}
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => void handleDisconnectPluggy(item.itemId)}
                                  disabled={
                                    Boolean(disconnectingPluggyId) ||
                                    syncingPluggy ||
                                    attachingPluggy ||
                                    jobRunning
                                  }
                                  className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded px-2 text-xs font-medium text-zinc-500 transition-colors hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 sm:min-h-[28px] sm:text-[11px]"
                                >
                                  {removingThis && <Loader2 className="h-3 w-3 animate-spin" />}
                                  <span>Desconectar</span>
                                </button>
                              </li>
                            );
                          })}
                        </ul>

                        <div className="flex flex-wrap items-center gap-2 pt-0.5">
                          <button
                            type="button"
                            onClick={() => void handleSyncPluggy()}
                            disabled={
                              syncingPluggy ||
                              attachingPluggy ||
                              jobRunning ||
                              Boolean(disconnectingPluggyId)
                            }
                            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                          >
                            {(syncingPluggy || jobRunning) && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            )}
                            <span>
                              {syncingPluggy
                                ? 'Coletando...'
                                : jobRunning
                                  ? 'Processando...'
                                  : 'Sincronizar finanças'}
                            </span>
                          </button>

                          <button
                            type="button"
                            onClick={() => void handleDisconnectPluggy()}
                            disabled={
                              Boolean(disconnectingPluggyId) ||
                              syncingPluggy ||
                              attachingPluggy ||
                              jobRunning
                            }
                            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
                          >
                            {disconnectingPluggyId === '__all__' && (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            )}
                            <span>Desconectar tudo</span>
                          </button>
                        </div>
                      </div>
                    )}

                    {pluggyStatus?.configured ? (
                      <div className="space-y-2.5">
                        <button
                          type="button"
                          onClick={() => void handleConnectPluggy()}
                          disabled={
                            connectingPluggy || attachingPluggy || savingPluggyConfig || jobRunning
                          }
                          className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-md bg-blue-700 px-4 py-2 text-sm font-medium text-white shadow-2xs transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[38px]"
                        >
                          {connectingPluggy || attachingPluggy ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <Plug className="h-4 w-4" />
                          )}
                          <span>
                            {attachingPluggy
                              ? 'Vinculando instituição...'
                              : connectingPluggy
                                ? 'Aguardando Pluggy Connect...'
                                : 'Conectar banco ou corretora'}
                          </span>
                        </button>

                        <div>
                          <button
                            type="button"
                            onClick={() => setPluggyFallbackOpen((prev) => !prev)}
                            className="text-xs font-medium text-zinc-500 underline underline-offset-2 transition-colors hover:text-zinc-900"
                          >
                            Já tem um Item ID ou popup bloqueado?
                          </button>

                          {pluggyFallbackOpen && (
                            <div className="mt-2 flex flex-col gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] p-2.5 sm:flex-row sm:items-center">
                              <input
                                type="text"
                                value={pluggyItemIdInput}
                                onChange={(e) => setPluggyItemIdInput(e.target.value)}
                                placeholder="Cole o Item ID (UUID)"
                                disabled={attachingPluggy || jobRunning}
                                className="min-h-[40px] flex-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                              />
                              <button
                                type="button"
                                onClick={() => void handleManualAttachPluggy()}
                                disabled={
                                  attachingPluggy || jobRunning || !pluggyItemIdInput.trim()
                                }
                                className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[34px]"
                              >
                                {attachingPluggy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                                <span>Conectar Item ID</span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    ) : (
                      !loading && (
                        <p className="text-xs text-zinc-500">
                          Configure suas credenciais abaixo para ativar a conexão Open Finance.
                        </p>
                      )
                    )}

                    {pluggyError && (
                      <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                        <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{pluggyError}</span>
                      </div>
                    )}

                    {(pluggyStatus?.lastSyncAt ||
                      pluggyStatus?.lastSyncSummary ||
                      lastPluggySyncFeedback) && (
                      <div className="space-y-1 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2.5 text-xs text-zinc-600">
                        {pluggyStatus?.lastSyncAt && (
                          <p className="text-[11px] text-zinc-500">
                            Última sincronização:{' '}
                            <span className="font-mono font-medium tabular-nums text-zinc-700">
                              {formatDateTime(pluggyStatus.lastSyncAt)}
                            </span>
                          </p>
                        )}
                        {(lastPluggySyncFeedback || pluggyStatus?.lastSyncSummary) && (
                          <p className="text-zinc-700">
                            {lastPluggySyncFeedback || pluggyStatus?.lastSyncSummary}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Disclosure Footer: Configuração Pluggy (Sandbox grátis) */}
                  <details
                    open={pluggyDetailsOpen}
                    onToggle={(e) => setPluggyDetailsOpen(e.currentTarget.open)}
                    className="group border-t border-zinc-200 bg-[#FAFAFA]/60 px-5 py-3"
                  >
                    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs text-zinc-500 transition-colors hover:text-zinc-900 [&::-webkit-details-marker]:hidden">
                      <span className="inline-flex items-center gap-1.5 font-medium">
                        <ChevronRight className="h-3.5 w-3.5 text-zinc-400 transition-transform group-open:rotate-90" />
                        <span>Configuração Pluggy (Sandbox grátis)</span>
                      </span>
                      {pluggyStatus?.clientIdPreview && (
                        <span className="truncate font-mono text-[11px] text-zinc-400">
                          {pluggyStatus.clientIdPreview}
                        </span>
                      )}
                    </summary>

                    <div className="mt-3.5 space-y-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-zinc-600">
                        <span>Obtenha suas chaves gratuitas no painel da Pluggy:</span>
                        <a
                          href="https://dashboard.pluggy.ai"
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
                        >
                          <span>dashboard.pluggy.ai</span>
                          <ExternalLink className="h-3 w-3 shrink-0" />
                        </a>
                      </div>

                      <div className="space-y-3">
                        <div>
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <label
                              htmlFor="pluggy-client-id"
                              className="text-xs font-medium text-zinc-700"
                            >
                              Client ID
                            </label>
                            {pluggyStatus?.clientIdPreview && (
                              <span className="font-mono text-[11px] text-zinc-400">
                                Atual: {pluggyStatus.clientIdPreview}
                              </span>
                            )}
                          </div>
                          <input
                            id="pluggy-client-id"
                            type="text"
                            value={pluggyClientIdInput}
                            onChange={(e) => setPluggyClientIdInput(e.target.value)}
                            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                            className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                          />
                        </div>

                        <div>
                          <div className="mb-1 flex items-center justify-between gap-2">
                            <label
                              htmlFor="pluggy-client-secret"
                              className="text-xs font-medium text-zinc-700"
                            >
                              Client Secret
                            </label>
                            {pluggyStatus?.hasClientSecret && (
                              <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                                <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                                Configurado
                              </span>
                            )}
                          </div>
                          <div className="relative">
                            <input
                              id="pluggy-client-secret"
                              type={showPluggySecret ? 'text' : 'password'}
                              value={pluggyClientSecretInput}
                              onChange={(e) => setPluggyClientSecretInput(e.target.value)}
                              placeholder={
                                pluggyStatus?.hasClientSecret
                                  ? 'Manter secret atual ou colar novo'
                                  : 'Cole o Client Secret'
                              }
                              className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 pr-10 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowPluggySecret((prev) => !prev)}
                              aria-label={showPluggySecret ? 'Ocultar secret' : 'Mostrar secret'}
                              className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-zinc-400 hover:text-zinc-700"
                            >
                              {showPluggySecret ? (
                                <EyeOff className="h-3.5 w-3.5" />
                              ) : (
                                <Eye className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => void handleSavePluggyCredentials()}
                            disabled={savingPluggyConfig || !pluggyClientIdInput.trim()}
                            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[32px]"
                          >
                            {savingPluggyConfig && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>Salvar credenciais</span>
                          </button>

                          {pluggyConfigFeedback && (
                            <span className="inline-flex items-center gap-1 text-xs text-emerald-700">
                              <Check className="h-3.5 w-3.5" />
                              {pluggyConfigFeedback}
                            </span>
                          )}
                        </div>
                      </div>

                      <p className="border-t border-zinc-200 pt-3 text-xs leading-relaxed text-zinc-500">
                        Sem conta Pluggy? Você também pode subir planilhas{' '}
                        <code className="font-mono text-[11px] text-zinc-700">.xlsx</code> da B3 ou
                        extratos <code className="font-mono text-[11px] text-zinc-700">.ofx</code>{' '}
                        grátis na aba Importar.
                      </p>
                    </div>
                  </details>
                </div>
              </article>
            </div>
          </section>

          {/* ============================================================== */}
          {/* Seção 2 — Servidores MCP (1 clique)                            */}
          {/* ============================================================== */}
          <section aria-labelledby="section-mcp-heading" className="space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <div className="flex items-center gap-2">
                  <h2
                    id="section-mcp-heading"
                    className="text-base font-semibold tracking-tight text-zinc-900"
                  >
                    Servidores MCP
                  </h2>
                  {connectedMcpCount > 0 && (
                    <span className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-zinc-600">
                      {connectedMcpCount}/{mcpItems.length}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-sm text-zinc-500">
                  Conecte ferramentas externas com um clique — suas credenciais ficam protegidas
                  localmente.
                </p>
              </div>

              <button
                type="button"
                onClick={handleOpenCustomMcpModal}
                className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-zinc-800 shadow-[0_1px_2px_rgba(24,24,27,0.04)] transition-colors hover:border-zinc-300 hover:bg-zinc-50 active:translate-y-[0.5px] sm:min-h-[36px] sm:py-1.5"
              >
                <Plus className="h-4 w-4 text-zinc-500" />
                <span>MCP customizado</span>
              </button>
            </div>

            {mcpError && (
              <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
                <div className="flex items-start gap-2">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{mcpError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setMcpError(null)}
                  aria-label="Fechar erro"
                  className="rounded p-0.5 hover:bg-rose-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {loading && mcpItems.length === 0 ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {Array.from({ length: 4 }).map((_, idx) => (
                  <div
                    key={idx}
                    className="h-24 animate-pulse rounded-lg border border-zinc-200 bg-white p-4"
                  />
                ))}
              </div>
            ) : mcpItems.length === 0 ? (
              <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-5 py-8 text-center">
                <p className="text-sm font-medium text-zinc-900">
                  Nenhum servidor MCP disponível no catálogo.
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  Adicione um endpoint MCP customizado para conectar ferramentas externas.
                </p>
                <button
                  type="button"
                  onClick={handleOpenCustomMcpModal}
                  className="mt-3 inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 py-1.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>Adicionar MCP customizado</span>
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {mcpItems.map((item) => {
                  const busy = mcpBusyId === item.id;
                  return (
                    <div
                      key={item.id}
                      className="flex flex-col justify-between gap-3 rounded-lg border border-zinc-200 bg-white p-4 shadow-[0_1px_2px_rgba(24,24,27,0.04)] transition-colors hover:border-zinc-300"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-3">
                          <span
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-md border ${
                              item.connected
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700'
                            }`}
                          >
                            {renderMcpIcon(item.iconKey, item.id, 'h-4 w-4')}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <h3 className="truncate text-sm font-semibold tracking-tight text-zinc-900">
                                {item.name}
                              </h3>
                              <span className="rounded border border-zinc-200 bg-[#FAFAFA] px-1.5 py-0.5 text-[11px] text-zinc-500">
                                {item.category}
                              </span>
                            </div>
                            <p className="mt-1 line-clamp-1 text-xs text-zinc-500">
                              {item.tagline || item.description}
                            </p>
                          </div>
                        </div>

                        {item.connected ? (
                          <div className="flex shrink-0 flex-col items-end gap-1.5">
                            <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-700">
                              <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                              Conectado
                            </span>
                            <div className="flex flex-wrap items-center justify-end gap-1.5">
                              {item.id === 'notion' && (
                                <button
                                  type="button"
                                  onClick={() => void handleSyncNotion()}
                                  disabled={busy || syncingNotion || jobRunning}
                                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-800 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[30px]"
                                >
                                  {syncingNotion ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3 w-3" />
                                  )}
                                  <span>
                                    {syncingNotion ? 'Sincronizando...' : 'Sincronizar páginas'}
                                  </span>
                                </button>
                              )}
                              {item.id === 'linear' && (
                                <button
                                  type="button"
                                  onClick={() => void handleSyncLinear()}
                                  disabled={busy || syncingLinear || jobRunning}
                                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-800 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[30px]"
                                >
                                  {syncingLinear ? (
                                    <Loader2 className="h-3 w-3 animate-spin" />
                                  ) : (
                                    <RefreshCw className="h-3 w-3" />
                                  )}
                                  <span>
                                    {syncingLinear ? 'Sincronizando...' : 'Sincronizar issues'}
                                  </span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => void handleDisconnectMcp(item)}
                                disabled={
                                  busy ||
                                  (item.id === 'notion' && (syncingNotion || jobRunning)) ||
                                  (item.id === 'linear' && (syncingLinear || jobRunning))
                                }
                                className="inline-flex min-h-[38px] items-center gap-1 rounded px-2 text-xs font-medium text-zinc-500 transition-colors hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 sm:min-h-[30px] sm:text-[11px]"
                              >
                                {busy && <Loader2 className="h-3 w-3 animate-spin" />}
                                <span>Desconectar</span>
                              </button>
                            </div>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => void handleClickConnectMcp(item)}
                            disabled={busy}
                            className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-900 transition-colors hover:border-blue-300 hover:bg-blue-50 hover:text-blue-700 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[32px]"
                          >
                            {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                            <span>Conectar</span>
                          </button>
                        )}
                      </div>

                      {item.connected && (item.maskedCredential || item.endpoint) && (
                        <div className="flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 font-mono text-[11px] text-zinc-500">
                          <span className="truncate">
                            {item.maskedCredential || item.endpoint}
                          </span>
                          {item.connectedAt && (
                            <span className="shrink-0 tabular-nums text-zinc-400">
                              {formatDateTime(item.connectedAt)}
                            </span>
                          )}
                        </div>
                      )}
                      {item.id === 'notion' && item.connected && notionSyncFeedback && (
                        <div className="flex items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] text-emerald-800">
                          <Check className="h-3 w-3 shrink-0" />
                          <span>{notionSyncFeedback}</span>
                        </div>
                      )}
                      {item.id === 'linear' && item.connected && linearSyncFeedback && (
                        <div className="flex items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] text-emerald-800">
                          <Check className="h-3 w-3 shrink-0" />
                          <span>{linearSyncFeedback}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* ================================================================== */}
      {/* Modal Limpo de Conexão MCP (1 campo para catálogo ou customizado)   */}
      {/* ================================================================== */}
      {mcpModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/40 p-3 backdrop-blur-[1px] sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mcp-modal-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mcpModalSubmitting) {
              setMcpModal(null);
            }
          }}
        >
          <form
            onSubmit={(e) => void handleSubmitMcpModal(e)}
            className="w-full max-w-md overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-xl"
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between gap-3 border-b border-zinc-200 px-5 py-3.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-[#FAFAFA] text-zinc-700">
                  {mcpModal.kind === 'catalog' ? (
                    renderMcpIcon(mcpModal.item.iconKey, mcpModal.item.id, 'h-4 w-4')
                  ) : (
                    <Server className="h-4 w-4" />
                  )}
                </span>
                <div className="min-w-0">
                  <h3
                    id="mcp-modal-title"
                    className="truncate text-sm font-semibold tracking-tight text-zinc-900"
                  >
                    {mcpModal.kind === 'catalog'
                      ? `Conectar ${mcpModal.item.name}`
                      : 'Novo servidor MCP customizado'}
                  </h3>
                  <p className="truncate text-xs text-zinc-500">
                    {mcpModal.kind === 'catalog'
                      ? mcpModal.item.tagline || mcpModal.item.category
                      : 'Salvo localmente apenas nesta máquina'}
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setMcpModal(null)}
                disabled={mcpModalSubmitting}
                aria-label="Fechar"
                className="-mr-1.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 sm:h-8 sm:w-8"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="space-y-4 px-5 py-4">
              {mcpModal.kind === 'catalog' ? (
                <div>
                  <label
                    htmlFor="mcp-single-credential"
                    className="mb-1.5 block text-xs font-medium text-zinc-700"
                  >
                    {mcpModal.item.authLabel ||
                      (mcpModal.item.authType === 'url' ? 'URL do servidor' : 'Token de acesso')}
                  </label>
                  <div className="relative">
                    <input
                      id="mcp-single-credential"
                      autoFocus
                      type={
                        mcpModal.item.authType === 'url' || showMcpCredential
                          ? 'text'
                          : 'password'
                      }
                      value={mcpCredentialInput}
                      onChange={(e) => setMcpCredentialInput(e.target.value)}
                      placeholder={
                        mcpModal.item.authPlaceholder ||
                        (mcpModal.item.authType === 'url'
                          ? 'https://mcp.exemplo.com/sse'
                          : 'Cole sua chave de acesso')
                      }
                      className={`min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[38px] ${
                        mcpModal.item.authType === 'token' ? 'pr-11' : ''
                      }`}
                    />
                    {mcpModal.item.authType === 'token' && (
                      <button
                        type="button"
                        onClick={() => setShowMcpCredential((prev) => !prev)}
                        aria-label={showMcpCredential ? 'Ocultar credencial' : 'Mostrar credencial'}
                        className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-zinc-400 hover:text-zinc-700 sm:w-9"
                      >
                        {showMcpCredential ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    )}
                  </div>
                  <p className="mt-1.5 text-[11px] text-zinc-500">
                    A credencial é armazenada localmente em{' '}
                    <span className="font-mono">.fanya.connectors.local.json</span> e nunca é
                    exposta na interface.
                  </p>
                </div>
              ) : (
                <>
                  <div>
                    <label
                      htmlFor="custom-mcp-name"
                      className="mb-1.5 block text-xs font-medium text-zinc-700"
                    >
                      Nome do servidor
                    </label>
                    <input
                      id="custom-mcp-name"
                      autoFocus
                      type="text"
                      value={customMcpName}
                      onChange={(e) => setCustomMcpName(e.target.value)}
                      placeholder="Ex.: Jira interno, Banco analítico..."
                      className="min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[38px]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="custom-mcp-endpoint"
                      className="mb-1.5 block text-xs font-medium text-zinc-700"
                    >
                      Endpoint HTTP / SSE
                    </label>
                    <input
                      id="custom-mcp-endpoint"
                      type="url"
                      value={customMcpEndpoint}
                      onChange={(e) => setCustomMcpEndpoint(e.target.value)}
                      placeholder="https://mcp.seudominio.com/sse"
                      className="min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[38px]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor="custom-mcp-token"
                      className="mb-1.5 block text-xs font-medium text-zinc-700"
                    >
                      Token de autenticação <span className="font-normal text-zinc-400">(opcional)</span>
                    </label>
                    <div className="relative">
                      <input
                        id="custom-mcp-token"
                        type={showMcpCredential ? 'text' : 'password'}
                        value={customMcpToken}
                        onChange={(e) => setCustomMcpToken(e.target.value)}
                        placeholder="Bearer token ou API key"
                        className="min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 pr-11 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[38px]"
                      />
                      <button
                        type="button"
                        onClick={() => setShowMcpCredential((prev) => !prev)}
                        aria-label={showMcpCredential ? 'Ocultar token' : 'Mostrar token'}
                        className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-zinc-400 hover:text-zinc-700 sm:w-9"
                      >
                        {showMcpCredential ? (
                          <EyeOff className="h-4 w-4" />
                        ) : (
                          <Eye className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>
                </>
              )}

              {mcpModalError && (
                <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{mcpModalError}</span>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="flex items-center justify-end gap-2 border-t border-zinc-200 bg-[#FAFAFA] px-5 py-3">
              <button
                type="button"
                onClick={() => setMcpModal(null)}
                disabled={mcpModalSubmitting}
                className="min-h-[44px] rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={mcpModalSubmitting}
                className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
              >
                {mcpModalSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                <span>Conectar</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

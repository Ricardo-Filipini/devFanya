import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  AlertCircle,
  AppWindow,
  ArrowRight,
  ArrowUp,
  BookmarkPlus,
  Check,
  Database,
  Loader2,
  Mic,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ChatAction,
  ChatActionType,
  ChatMessage,
  ChatState,
} from '../../../shared/contracts.js';
import type { MemorySection, NavRoute } from '../../components/Sidebar.js';
import {
  apiClearChatHistory,
  apiDismissChatAction,
  apiExecuteChatAction,
  apiGetChatState,
  apiSendChatMessage,
} from './chatApi.js';

export interface ChatPageProps {
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onNavigate: (route: NavRoute) => void;
  onMemoryUpdated: () => void;
  onAppsUpdated: () => void;
}

const QUICK_PROMPTS: string[] = [
  'Você já tem acesso aos meus e-mails e agenda?',
  'Quem são as pessoas e projetos ativos na minha memória?',
  'O que você sugere automatizar primeiro?',
  'Resuma meu perfil e as regras já configuradas.',
];

const VALID_MEMORY_SECTIONS = new Set<MemorySection>([
  'import',
  'connectors',
  'research',
  'private',
  'graph',
  'skills',
  'public',
  'ideas',
]);

const ACTION_TYPE_META: Record<
  ChatActionType,
  { badge: string; Icon: typeof BookmarkPlus }
> = {
  save_memory: { badge: 'Memória', Icon: BookmarkPlus },
  create_app: { badge: 'Novo app', Icon: AppWindow },
  sync_google: { badge: 'Google', Icon: RefreshCw },
  run_research: { badge: 'Pesquisa Web', Icon: Search },
  open_section: { badge: 'Atalho', Icon: ArrowRight },
};

function collectAllActions(state: ChatState | null): ChatAction[] {
  if (!state) return [];
  const all: ChatAction[] = [...state.proactiveSuggestions];
  for (const msg of state.messages) {
    if (msg.actions?.length) {
      all.push(...msg.actions);
    }
  }
  return all;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
}

function formatNodeChip(nodePath: string): string {
  const cleaned = nodePath
    .replace(/^personal\/private\/okf\//i, '')
    .replace(/^personal\/private\//i, '')
    .replace(/\.md$/i, '');
  return cleaned || nodePath;
}

function resolveSectionToRoute(section: string | undefined, appId?: string | null): NavRoute | null {
  if (!section) return null;
  if (section === 'apps') {
    return { kind: 'apps', appId: appId ?? null };
  }
  if (VALID_MEMORY_SECTIONS.has(section as MemorySection)) {
    return { kind: 'memory', section: section as MemorySection };
  }
  if (section === 'chat') {
    return { kind: 'chat' };
  }
  return null;
}

function resolveOpenSectionRoute(payloadJson: string, navigateTo?: string): NavRoute | null {
  const fromNavigateTo = resolveSectionToRoute(navigateTo);
  if (fromNavigateTo) return fromNavigateTo;
  try {
    const parsed = JSON.parse(payloadJson) as {
      section?: unknown;
      appId?: unknown;
    };
    const section = typeof parsed.section === 'string' ? parsed.section : undefined;
    const appId = typeof parsed.appId === 'string' ? parsed.appId : null;
    return resolveSectionToRoute(section, appId);
  } catch {
    return null;
  }
}

interface ActionCardProps {
  action: ChatAction;
  busy: boolean;
  onAccept: (action: ChatAction) => void;
  onDismiss: (action: ChatAction) => void;
  compact?: boolean;
}

function ActionCard({
  action,
  busy,
  onAccept,
  onDismiss,
  compact = false,
}: ActionCardProps) {
  const meta = ACTION_TYPE_META[action.type];
  const Icon = meta.Icon;

  return (
    <div
      className={`rounded-lg border transition-colors ${
        action.status === 'running'
          ? 'border-blue-200 bg-blue-50/40'
          : action.status === 'done'
            ? 'border-emerald-200/80 bg-emerald-50/30'
            : action.status === 'error'
              ? 'border-rose-200 bg-rose-50/40'
              : action.status === 'dismissed'
                ? 'border-zinc-200/70 bg-zinc-50/50 opacity-75'
                : 'border-zinc-200 bg-white shadow-2xs'
      } ${compact ? 'p-3' : 'p-3.5'}`}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className={`mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border ${
              action.status === 'running'
                ? 'border-blue-200 bg-white text-blue-700'
                : action.status === 'done'
                  ? 'border-emerald-200 bg-white text-emerald-700'
                  : action.status === 'error'
                    ? 'border-rose-200 bg-white text-rose-700'
                    : 'border-zinc-200 bg-zinc-50 text-zinc-600'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
          </span>

          <div className="min-w-0 flex-1 space-y-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium tracking-tight text-zinc-900">
                {action.label}
              </span>
              <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[10px] font-medium text-zinc-500">
                {meta.badge}
              </span>
            </div>

            {action.description && (
              <p className="text-xs leading-relaxed text-zinc-600">{action.description}</p>
            )}

            {action.status === 'running' && (
              <p className="flex items-center gap-1.5 pt-1 text-xs font-medium text-blue-700">
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                <span>Executando em segundo plano...</span>
              </p>
            )}

            {action.status === 'done' && (
              <p className="flex items-center gap-1.5 pt-1 text-xs font-medium text-emerald-800">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600" />
                <span>{action.resultText || 'Ação concluída.'}</span>
              </p>
            )}

            {action.status === 'error' && (
              <p className="flex items-center gap-1.5 pt-1 text-xs font-medium text-rose-700">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>{action.resultText || 'Não foi possível concluir a ação.'}</span>
              </p>
            )}

            {action.status === 'dismissed' && (
              <p className="pt-1 text-xs text-zinc-400">Ignorado</p>
            )}
          </div>
        </div>

        {action.status === 'pending' && (
          <div className="flex shrink-0 items-center gap-2 sm:pl-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => onAccept(action)}
              className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1.5 rounded-md bg-blue-700 px-3 text-xs font-medium text-white transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[32px] sm:flex-none"
            >
              {busy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>Aceitar</span>
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={() => onDismiss(action)}
              className="inline-flex min-h-[38px] flex-1 items-center justify-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-900 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[32px] sm:flex-none"
            >
              <X className="h-3.5 w-3.5" />
              <span>Ignorar</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

interface SpeechRecognitionResultItem {
  readonly transcript: string;
}

interface SpeechRecognitionResult {
  readonly isFinal: boolean;
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResultItem;
}

interface SpeechRecognitionResultList {
  readonly length: number;
  readonly [index: number]: SpeechRecognitionResult;
}

interface SpeechRecognitionEventLike {
  readonly results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEventLike {
  readonly error: string;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export function ChatPage({
  activeKeyConfigured,
  onOpenSettings,
  onNavigate,
  onMemoryUpdated,
  onAppsUpdated,
}: ChatPageProps) {
  const [chatState, setChatState] = useState<ChatState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [pendingUserText, setPendingUserText] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [busyActionId, setBusyActionId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [isRecording, setIsRecording] = useState(false);

  const speechSupported = useMemo(() => getSpeechRecognitionCtor() !== null, []);
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);
  const baseDraftRef = useRef('');

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevActionStatusesRef = useRef<Map<string, ChatAction['status']>>(new Map());
  const prevMessageCountRef = useRef<number>(0);

  const onMemoryUpdatedRef = useRef(onMemoryUpdated);
  onMemoryUpdatedRef.current = onMemoryUpdated;
  const onAppsUpdatedRef = useRef(onAppsUpdated);
  onAppsUpdatedRef.current = onAppsUpdated;

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'smooth') => {
    const el = scrollContainerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const syncStateAndNotify = useCallback(
    (next: ChatState, allowSideEffects: boolean) => {
      const prevMap = prevActionStatusesRef.current;
      const nextMap = new Map<string, ChatAction['status']>();
      let memoryChanged = false;
      let appsChanged = false;

      for (const action of collectAllActions(next)) {
        nextMap.set(action.id, action.status);
        const prevStatus = prevMap.get(action.id);
        if (allowSideEffects && prevStatus !== 'done' && action.status === 'done') {
          if (
            action.type === 'save_memory' ||
            action.type === 'sync_google' ||
            action.type === 'run_research'
          ) {
            memoryChanged = true;
          }
          if (action.type === 'create_app') {
            appsChanged = true;
          }
        }
      }

      prevActionStatusesRef.current = nextMap;
      setChatState(next);

      if (memoryChanged) {
        onMemoryUpdatedRef.current();
      }
      if (appsChanged) {
        onAppsUpdatedRef.current();
      }
    },
    [],
  );

  const fetchChatState = useCallback(
    async (initial = false) => {
      try {
        const state = await apiGetChatState();
        syncStateAndNotify(state, !initial);
        setLoadError(null);
      } catch (err) {
        if (initial) {
          setLoadError(
            err instanceof Error ? err.message : 'Não foi possível carregar o chat.',
          );
        }
      } finally {
        if (initial) {
          setLoading(false);
        }
      }
    },
    [syncStateAndNotify],
  );

  useEffect(() => {
    void fetchChatState(true);
  }, [fetchChatState]);

  const allActions = useMemo(() => collectAllActions(chatState), [chatState]);
  const runningActionsCount = useMemo(
    () => allActions.filter((a) => a.status === 'running').length,
    [allActions],
  );

  // Lightweight 2s polling while any action is running in background
  useEffect(() => {
    if (runningActionsCount === 0) return;
    const interval = window.setInterval(() => {
      void fetchChatState(false);
    }, 2000);
    return () => window.clearInterval(interval);
  }, [runningActionsCount, fetchChatState]);

  // Auto-scroll when new messages arrive
  const messageCount = chatState?.messages.length ?? 0;
  useEffect(() => {
    if (messageCount > prevMessageCountRef.current || pendingUserText) {
      const behavior: ScrollBehavior = prevMessageCountRef.current === 0 ? 'auto' : 'smooth';
      scrollToBottom(behavior);
    }
    prevMessageCountRef.current = messageCount;
  }, [messageCount, pendingUserText, scrollToBottom]);

  // Auto-resize composer textarea
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [draft]);

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore cleanup stop errors
        }
        recognitionRef.current = null;
      }
    };
  }, []);

  const stopRecording = useCallback(() => {
    const rec = recognitionRef.current;
    if (rec) {
      recognitionRef.current = null;
      try {
        rec.stop();
      } catch {
        // ignore stop errors
      }
    }
    setIsRecording(false);
  }, []);

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      stopRecording();
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    setSendError(null);
    const trimmedTail = draft.length > 0 && !/\s$/.test(draft) ? `${draft} ` : draft;
    baseDraftRef.current = trimmedTail;

    try {
      const rec = new Ctor();
      rec.lang = 'pt-BR';
      rec.interimResults = true;
      rec.continuous = true;

      rec.onresult = (event) => {
        let finalText = '';
        let interimText = '';
        for (let i = 0; i < event.results.length; i += 1) {
          const item = event.results[i];
          const chunk = item?.[0]?.transcript ?? '';
          if (item?.isFinal) {
            finalText += chunk;
          } else {
            interimText += chunk;
          }
        }
        setDraft(`${baseDraftRef.current}${finalText}${interimText}`);
      };

      rec.onerror = (event) => {
        if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
          setSendError('Permissão de microfone negada no navegador.');
        } else if (event.error !== 'aborted' && event.error !== 'no-speech') {
          setSendError('Não foi possível transcrever o áudio agora.');
        }
        recognitionRef.current = null;
        setIsRecording(false);
      };

      rec.onend = () => {
        recognitionRef.current = null;
        setIsRecording(false);
      };

      recognitionRef.current = rec;
      rec.start();
      setIsRecording(true);
    } catch {
      recognitionRef.current = null;
      setIsRecording(false);
      setSendError('Não foi possível iniciar o reconhecimento de voz.');
    }
  }, [draft, isRecording, stopRecording]);

  const handleSend = useCallback(
    async (explicitText?: string) => {
      if (isRecording) {
        stopRecording();
      }
      const content = (explicitText ?? draft).trim();
      if (!content || sending) return;

      if (!explicitText) {
        setDraft('');
      }
      setSendError(null);
      setSending(true);
      setPendingUserText(content);

      try {
        const res = await apiSendChatMessage(content);
        syncStateAndNotify(res.state, true);
      } catch (err) {
        setSendError(
          err instanceof Error ? err.message : 'Erro ao enviar mensagem ao agente.',
        );
        if (!explicitText) {
          setDraft(content);
        }
      } finally {
        setPendingUserText(null);
        setSending(false);
      }
    },
    [draft, isRecording, sending, stopRecording, syncStateAndNotify],
  );

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const handleAcceptAction = async (action: ChatAction) => {
    setBusyActionId(action.id);
    setSendError(null);
    try {
      const res = await apiExecuteChatAction(action.id);
      syncStateAndNotify(res.state, true);

      if (action.type === 'open_section') {
        const target = resolveOpenSectionRoute(action.payloadJson, res.navigateTo);
        if (target) {
          onNavigate(target);
        }
      }
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : 'Erro ao executar a ação solicitada.',
      );
    } finally {
      setBusyActionId(null);
    }
  };

  const handleDismissAction = async (action: ChatAction) => {
    setBusyActionId(action.id);
    setSendError(null);
    try {
      const res = await apiDismissChatAction(action.id);
      syncStateAndNotify(res.state, false);
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : 'Erro ao ignorar sugestão.',
      );
    } finally {
      setBusyActionId(null);
    }
  };

  const handleClear = async () => {
    if (clearing || messageCount === 0) return;
    setClearing(true);
    setSendError(null);
    try {
      const res = await apiClearChatHistory();
      syncStateAndNotify(res.state, false);
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : 'Erro ao limpar histórico do chat.',
      );
    } finally {
      setClearing(false);
    }
  };

  const messages: ChatMessage[] = chatState?.messages ?? [];
  const visibleProactiveSuggestions = useMemo(
    () =>
      (chatState?.proactiveSuggestions ?? []).filter((a) => a.status !== 'dismissed'),
    [chatState],
  );
  const activeProactiveSuggestions = useMemo(
    () =>
      visibleProactiveSuggestions.filter(
        (a) => a.status === 'pending' || a.status === 'running',
      ),
    [visibleProactiveSuggestions],
  );

  const isEmpty = messages.length === 0 && !pendingUserText;

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] flex-col overflow-hidden bg-white md:h-[100dvh]">
      {/* Page Header */}
      <header className="flex h-13 shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-white px-4 sm:px-6">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="shrink-0 text-base font-semibold tracking-tight text-zinc-900">
            Chat
          </h1>
          <p className="hidden truncate text-xs text-zinc-500 sm:block">
            Seu agente pessoal com acesso à Memória e conectores
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {runningActionsCount > 0 && (
            <span className="inline-flex items-center gap-1.5 rounded border border-blue-200 bg-blue-50 px-2 py-1 font-mono text-[11px] font-medium tabular-nums text-blue-700">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span className="hidden sm:inline">
                {runningActionsCount === 1
                  ? '1 em segundo plano'
                  : `${runningActionsCount} em segundo plano`}
              </span>
              <span className="sm:hidden">{runningActionsCount}</span>
            </span>
          )}

          <button
            type="button"
            onClick={() => void handleClear()}
            disabled={clearing || messageCount === 0}
            title="Limpar conversa"
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[32px]"
          >
            {clearing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="h-3.5 w-3.5" />
            )}
            <span>Limpar</span>
          </button>
        </div>
      </header>

      {/* API Key notice */}
      {!activeKeyConfigured && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-amber-200/80 bg-amber-50/60 px-4 py-2 text-xs text-zinc-700 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />
            <span>Configure uma chave de IA para conversar com o agente pessoal.</span>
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

      {/* Load or send error */}
      {(loadError || sendError) && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 sm:px-6">
          <div className="flex min-w-0 items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span className="truncate">{sendError || loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => {
              setSendError(null);
              if (loadError) void fetchChatState(true);
            }}
            className="shrink-0 font-medium underline underline-offset-2 hover:text-rose-900"
          >
            {loadError ? 'Tentar novamente' : 'Fechar'}
          </button>
        </div>
      )}

      {/* Scrollable Messages Area */}
      <div
        ref={scrollContainerRef}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-6"
      >
        <div className="mx-auto w-full max-w-3xl">
          {loading ? (
            <div className="space-y-4 py-8">
              <div className="h-6 w-48 animate-pulse rounded bg-zinc-100" />
              <div className="h-4 w-80 max-w-full animate-pulse rounded bg-zinc-100" />
              <div className="grid grid-cols-1 gap-2.5 pt-4 sm:grid-cols-2">
                <div className="h-14 animate-pulse rounded-lg border border-zinc-100 bg-zinc-50" />
                <div className="h-14 animate-pulse rounded-lg border border-zinc-100 bg-zinc-50" />
              </div>
            </div>
          ) : isEmpty ? (
            /* Proactive Initial State */
            <div className="space-y-8 py-4 sm:py-8">
              <div className="space-y-2">
                <h2 className="text-lg font-semibold tracking-tight text-zinc-900">
                  Como posso ajudar agora?
                </h2>
                <p className="max-w-[60ch] text-sm leading-relaxed text-zinc-600">
                  Consulto sua Memória Privada, regras pessoais e conectores ativos para responder
                  com contexto real e executar ações em segundo plano sob sua aprovação.
                </p>
              </div>

              {/* Quick Prompts */}
              <section aria-label="Perguntas rápidas" className="space-y-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                  Comece com uma pergunta
                </p>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {QUICK_PROMPTS.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      disabled={sending}
                      onClick={() => void handleSend(prompt)}
                      className="group flex min-h-[48px] items-center justify-between gap-2 rounded-lg border border-zinc-200 bg-white px-3.5 py-2.5 text-left text-sm text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-950 disabled:opacity-50"
                    >
                      <span className="leading-snug">{prompt}</span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform group-hover:translate-x-0.5 group-hover:text-blue-700" />
                    </button>
                  ))}
                </div>
              </section>

              {/* Proactive Suggestions */}
              {visibleProactiveSuggestions.length > 0 && (
                <section aria-label="Sugestões proativas" className="space-y-2.5">
                  <div className="flex items-center justify-between">
                    <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                      Próximas ações sugeridas
                    </p>
                    <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                      {visibleProactiveSuggestions.length}
                    </span>
                  </div>
                  <div className="space-y-2.5">
                    {visibleProactiveSuggestions.map((suggestion) => (
                      <ActionCard
                        key={suggestion.id}
                        action={suggestion}
                        busy={busyActionId === suggestion.id}
                        onAccept={(a) => void handleAcceptAction(a)}
                        onDismiss={(a) => void handleDismissAction(a)}
                      />
                    ))}
                  </div>
                </section>
              )}
            </div>
          ) : (
            /* Conversation Stream */
            <div className="space-y-5 pb-4">
              {/* Keep pending/running proactive suggestions accessible in a clean disclosure */}
              {activeProactiveSuggestions.length > 0 && (
                <details className="rounded-lg border border-zinc-200 bg-[#FAFAFA] px-3.5 py-2.5">
                  <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-zinc-700">
                    <span>
                      Sugestões pendentes para sua conta ({activeProactiveSuggestions.length})
                    </span>
                    <span className="font-mono text-[11px] text-blue-700">Ver</span>
                  </summary>
                  <div className="mt-3 space-y-2">
                    {activeProactiveSuggestions.map((suggestion) => (
                      <ActionCard
                        key={suggestion.id}
                        action={suggestion}
                        busy={busyActionId === suggestion.id}
                        onAccept={(a) => void handleAcceptAction(a)}
                        onDismiss={(a) => void handleDismissAction(a)}
                        compact
                      />
                    ))}
                  </div>
                </details>
              )}

              {messages.map((msg) => {
                if (msg.role === 'user') {
                  return (
                    <div key={msg.id} className="flex justify-end">
                      <div className="max-w-[85%] space-y-1 sm:max-w-[75%]">
                        <div className="rounded-lg bg-zinc-900 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-white">
                          {msg.content}
                        </div>
                        <p className="text-right font-mono text-[10px] tabular-nums text-zinc-400">
                          {formatTime(msg.createdAt)}
                        </p>
                      </div>
                    </div>
                  );
                }

                if (msg.role === 'system') {
                  return (
                    <div key={msg.id} className="flex justify-start">
                      <div className="flex w-full max-w-2xl items-start gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2 text-xs text-zinc-700">
                        <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600" />
                        <div className="min-w-0 flex-1 leading-relaxed">
                          <span className="whitespace-pre-wrap">{msg.content}</span>
                        </div>
                        <span className="shrink-0 font-mono text-[10px] tabular-nums text-zinc-400">
                          {formatTime(msg.createdAt)}
                        </span>
                      </div>
                    </div>
                  );
                }

                // Assistant message
                return (
                  <div key={msg.id} className="flex justify-start">
                    <div className="w-full max-w-[65ch] space-y-2.5">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-semibold tracking-tight text-zinc-900">
                          FANYA
                        </span>
                        <span className="font-mono text-[10px] tabular-nums text-zinc-400">
                          {formatTime(msg.createdAt)}
                        </span>
                      </div>

                      <div className="text-sm leading-[1.6] whitespace-pre-wrap text-zinc-800">
                        {msg.content}
                      </div>

                      {msg.consultedNodes && msg.consultedNodes.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <span className="inline-flex items-center gap-1 text-[11px] text-zinc-400">
                            <Database className="h-3 w-3" />
                            <span>Fontes:</span>
                          </span>
                          {msg.consultedNodes.map((node, idx) => (
                            <span
                              key={`${node}-${idx}`}
                              title={node}
                              className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600"
                            >
                              {formatNodeChip(node)}
                            </span>
                          ))}
                        </div>
                      )}

                      {msg.actions && msg.actions.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {msg.actions.map((action) => (
                            <ActionCard
                              key={action.id}
                              action={action}
                              busy={busyActionId === action.id}
                              onAccept={(a) => void handleAcceptAction(a)}
                              onDismiss={(a) => void handleDismissAction(a)}
                              compact
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Optimistic user message while waiting for reply */}
              {pendingUserText && (
                <>
                  <div className="flex justify-end">
                    <div className="max-w-[85%] sm:max-w-[75%]">
                      <div className="rounded-lg bg-zinc-900 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-white">
                        {pendingUserText}
                      </div>
                    </div>
                  </div>
                  <div className="flex justify-start">
                    <div className="inline-flex items-center gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2 text-xs text-zinc-600">
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                      <span>Consultando sua memória e conectores...</span>
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Fixed Footer Composer (always unlocked even while background actions run) */}
      <footer className="shrink-0 border-t border-zinc-200 bg-white px-4 py-3 sm:px-6">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void handleSend();
          }}
          className="mx-auto w-full max-w-3xl"
        >
          <div className="flex items-end gap-2 rounded-lg border border-zinc-300 bg-white p-1.5 transition-colors focus-within:border-blue-700 focus-within:ring-2 focus-within:ring-blue-700/20">
            <textarea
              ref={textareaRef}
              rows={1}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder={
                isRecording
                  ? 'Ouvindo em português... fale sua mensagem'
                  : 'Escreva uma mensagem para seu agente pessoal...'
              }
              aria-label="Mensagem para o agente pessoal"
              className="max-h-40 min-h-[40px] flex-1 resize-none border-0 bg-transparent px-2.5 py-2 text-sm leading-relaxed text-zinc-900 placeholder:text-zinc-400 focus:shadow-none focus:outline-none"
            />
            {speechSupported && (
              <button
                type="button"
                onClick={toggleRecording}
                disabled={sending}
                aria-label={isRecording ? 'Parar gravação de voz' : 'Ditar mensagem por voz'}
                aria-pressed={isRecording}
                title={isRecording ? 'Parar gravação' : 'Ditar por voz (pt-BR)'}
                className={`inline-flex min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-md border transition-colors active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-40 ${
                  isRecording
                    ? 'border-rose-200 bg-rose-50 text-rose-700 hover:bg-rose-100'
                    : 'border-zinc-200 bg-white text-zinc-600 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
                }`}
              >
                {isRecording ? (
                  <Square className="h-3.5 w-3.5 fill-current" />
                ) : (
                  <Mic className="h-4 w-4" />
                )}
              </button>
            )}
            <button
              type="submit"
              disabled={!draft.trim() || sending}
              className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white transition-all hover:bg-zinc-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-40"
            >
              {sending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowUp className="h-4 w-4" />
              )}
              <span className="hidden sm:inline">Enviar</span>
            </button>
          </div>

          <div className="mt-1.5 flex items-center justify-between text-[11px] text-zinc-400">
            <span className="hidden sm:inline">
              Enter para enviar · Shift+Enter para quebrar linha
            </span>
            <span className="sm:hidden">Pronto para novas mensagens</span>
            {runningActionsCount > 0 && (
              <span className="font-mono text-[11px] text-blue-700">
                Você pode continuar conversando enquanto ações rodam em segundo plano
              </span>
            )}
          </div>
        </form>
      </footer>
    </div>
  );
}

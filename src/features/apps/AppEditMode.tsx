import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  History,
  Loader2,
  RotateCcw,
  Send,
  X,
} from 'lucide-react';
import type {
  AppChangeBreakdown,
  AppManifest,
  AppRevisionSummary,
  PendingProposal,
} from '../../../shared/contracts.js';
import { AppSandboxFrame, type SandboxRuntimeError } from './AppSandboxFrame.js';
import {
  apiApplyFix,
  apiDiscardFix,
  apiEditApp,
  apiProposeFix,
  apiRestoreRevision,
} from './appsApi.js';

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  timestamp: string;
  changes?: AppChangeBreakdown;
}

interface AppEditModeProps {
  appId: string;
  manifest: AppManifest;
  revisions: AppRevisionSummary[];
  activeRevisionId?: string;
  pendingProposal: PendingProposal | null;
  srcdoc: string;
  sessionToken: string;
  initialRuntimeError?: SandboxRuntimeError | null;
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onBack: () => void;
  onSwitchToUse: () => void;
  onAppStateChanged: (next?: {
    srcdoc?: string;
    sessionToken?: string;
    pendingProposal?: PendingProposal | null;
    source?: 'draft' | 'proposal';
  }) => Promise<void> | void;
}

const QUICK_SHORTCUTS = [
  {
    label: 'Ajustar visual',
    prompt: 'Ajustar o visual para ficar mais limpo, espaçoso e fácil de ler.',
  },
  {
    label: 'Adicionar campo',
    prompt: 'Adicionar um novo campo útil no formulário principal sem perder os registros existentes.',
  },
  {
    label: 'Simplificar',
    prompt: 'Simplificar a tela removendo excessos e deixando as ações principais em destaque.',
  },
];

function formatDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pt-BR', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

function hasAnyChanges(changes?: AppChangeBreakdown | null): boolean {
  if (!changes) return false;
  return changes.screen.length > 0 || changes.data.length > 0 || changes.rules.length > 0;
}

export function AppEditMode({
  appId,
  manifest,
  revisions,
  activeRevisionId,
  pendingProposal,
  srcdoc,
  sessionToken,
  initialRuntimeError = null,
  activeKeyConfigured,
  onOpenSettings,
  onBack,
  onSwitchToUse,
  onAppStateChanged,
}: AppEditModeProps) {
  const [instruction, setInstruction] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [editing, setEditing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const [runtimeError, setRuntimeError] = useState<SandboxRuntimeError | null>(initialRuntimeError);
  const [showTechDetails, setShowTechDetails] = useState(false);

  const [proposingFix, setProposingFix] = useState(false);
  const [applyingFix, setApplyingFix] = useState(false);
  const [discardingFix, setDiscardingFix] = useState(false);
  const [restoringRevId, setRestoringRevId] = useState<string | null>(null);

  const [versionsOpen, setVersionsOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [lastEditRevision, setLastEditRevision] = useState<AppRevisionSummary | null>(null);
  const [mobilePane, setMobilePane] = useState<'chat' | 'preview'>(
    initialRuntimeError || pendingProposal ? 'preview' : 'chat',
  );

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setRuntimeError(initialRuntimeError);
  }, [initialRuntimeError]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, editing]);

  const sortedRevisions = useMemo(() => {
    return [...revisions].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [revisions]);

  const latestRevision = lastEditRevision ?? sortedRevisions[0] ?? null;

  // In appEditor.ts, editApp/applyFix snapshots the previous draft into revisions/<rev.id>/
  // before writing the new draft. Therefore restoring latestRevision.id undoes that exact edit.
  const undoTargetRevision = useMemo(() => {
    if (!latestRevision) return null;
    if (lastEditRevision) return lastEditRevision;
    if (sortedRevisions.length >= 2) return sortedRevisions[0] ?? null;
    return null;
  }, [latestRevision, lastEditRevision, sortedRevisions]);

  const handleShortcutClick = (shortcutPrompt: string) => {
    setInstruction(shortcutPrompt);
    window.setTimeout(() => {
      inputRef.current?.focus();
    }, 0);
  };

  const handleSendEdit = async () => {
    const trimmed = instruction.trim();
    if (!trimmed || editing) return;

    if (!activeKeyConfigured) {
      setActionError('Configure sua chave de IA para editar este app.');
      onOpenSettings();
      return;
    }

    setActionError(null);
    setActionSuccess(null);

    const userMsg: ChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      text: trimmed,
      timestamp: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, userMsg]);
    setInstruction('');
    setEditing(true);

    try {
      const result = await apiEditApp(appId, trimmed);
      setLastEditRevision(result.revision);
      setRuntimeError(null);
      setShowTechDetails(false);
      setMessages((prev) => [
        ...prev,
        {
          id: `assistant-${Date.now()}`,
          role: 'assistant',
          text: result.revision.summary || 'Alteração aplicada.',
          timestamp: new Date().toISOString(),
          changes: result.revision.changes,
        },
      ]);
      setActionSuccess('Alteração aplicada.');
      await onAppStateChanged({
        srcdoc: result.srcdoc,
        sessionToken: result.sessionToken,
        pendingProposal: null,
        source: 'draft',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Não foi possível aplicar essa alteração.';
      setActionError(msg);
      setMessages((prev) => [
        ...prev,
        {
          id: `sys-${Date.now()}`,
          role: 'system',
          text: `Erro: ${msg}`,
          timestamp: new Date().toISOString(),
        },
      ]);
    } finally {
      setEditing(false);
    }
  };

  const handleRestoreRevision = async (revId: string) => {
    setRestoringRevId(revId);
    setActionError(null);
    setActionSuccess(null);

    try {
      const result = await apiRestoreRevision(appId, revId);
      setRuntimeError(null);
      setShowTechDetails(false);
      setVersionsOpen(false);
      setLastEditRevision(null);
      setActionSuccess(`Versão ${revId} restaurada.`);
      setMessages((prev) => [
        ...prev,
        {
          id: `restore-${Date.now()}`,
          role: 'system',
          text: `Versão ${revId} restaurada.`,
          timestamp: new Date().toISOString(),
        },
      ]);
      await onAppStateChanged({
        srcdoc: result.srcdoc,
        sessionToken: result.sessionToken,
        pendingProposal: null,
        source: 'draft',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Erro ao restaurar versão.');
    } finally {
      setRestoringRevId(null);
    }
  };

  const handleProposeFix = async () => {
    if (!runtimeError || proposingFix) return;
    if (!activeKeyConfigured) {
      setActionError('Configure sua chave de IA para propor uma correção.');
      onOpenSettings();
      return;
    }

    setProposingFix(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const result = await apiProposeFix(appId, {
        errorMessage: runtimeError.message,
        stack: runtimeError.stack,
      });
      setRuntimeError(null);
      setShowTechDetails(false);
      await onAppStateChanged({
        srcdoc: result.srcdoc,
        sessionToken: result.sessionToken,
        pendingProposal: result.proposal,
        source: 'proposal',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : 'Não foi possível gerar uma proposta de correção.',
      );
    } finally {
      setProposingFix(false);
    }
  };

  const handleApplyFix = async () => {
    if (applyingFix) return;
    setApplyingFix(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const result = await apiApplyFix(appId);
      setLastEditRevision(result.revision);
      setRuntimeError(null);
      setActionSuccess('Correção aplicada.');
      setMessages((prev) => [
        ...prev,
        {
          id: `fix-${Date.now()}`,
          role: 'assistant',
          text: result.revision.summary || 'Correção aplicada.',
          timestamp: new Date().toISOString(),
          changes: result.revision.changes,
        },
      ]);
      await onAppStateChanged({
        srcdoc: result.srcdoc,
        sessionToken: result.sessionToken,
        pendingProposal: null,
        source: 'draft',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Erro ao aplicar correção.');
    } finally {
      setApplyingFix(false);
    }
  };

  const handleDiscardFix = async () => {
    if (discardingFix) return;
    setDiscardingFix(true);
    setActionError(null);
    setActionSuccess(null);

    try {
      const result = await apiDiscardFix(appId);
      setRuntimeError(null);
      setActionSuccess('Prévia descartada.');
      await onAppStateChanged({
        srcdoc: result.srcdoc,
        sessionToken: result.sessionToken,
        pendingProposal: null,
        source: 'draft',
      });
      setReloadNonce((n) => n + 1);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Erro ao descartar correção.');
    } finally {
      setDiscardingFix(false);
    }
  };

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] min-h-0 flex-1 flex-col bg-zinc-50 md:h-[100dvh]">
      {/* Slim Responsive Top Bar */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-3 py-1.5 sm:px-5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-md px-2 text-sm font-medium text-zinc-600 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-[32px]"
            title="Voltar para Apps"
          >
            <ArrowLeft className="h-4 w-4" />
            <span className="hidden sm:inline">Apps</span>
          </button>

          <span className="h-4 w-px shrink-0 bg-zinc-200" aria-hidden="true" />

          <h1 className="truncate text-sm font-semibold tracking-tight text-zinc-900">
            {manifest.name}
          </h1>

          {activeRevisionId && (
            <span className="hidden font-mono text-[11px] tabular-nums text-zinc-400 sm:inline">
              {activeRevisionId}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => setVersionsOpen(true)}
            className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 sm:min-h-[30px]"
          >
            <History className="h-3.5 w-3.5 text-zinc-500" />
            <span className="hidden sm:inline">Versões</span>
            <span className="font-mono tabular-nums text-zinc-400">{sortedRevisions.length}</span>
          </button>

          {/* Segmented Control: [Usar | Editar] */}
          <div className="inline-flex rounded-md border border-zinc-200 bg-zinc-100 p-0.5">
            <button
              type="button"
              aria-pressed={false}
              onClick={onSwitchToUse}
              className="min-h-[32px] rounded px-3 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-900 sm:min-h-[26px]"
            >
              Usar
            </button>
            <button
              type="button"
              aria-pressed={true}
              className="min-h-[32px] rounded bg-white px-3 text-xs font-medium text-zinc-900 shadow-2xs sm:min-h-[26px]"
            >
              Editar
            </button>
          </div>
        </div>
      </header>

      {/* Mobile / Tablet Pane Switcher: [Conversa | Prévia] */}
      <div className="flex shrink-0 items-center border-b border-zinc-200 bg-white px-3 py-2 lg:hidden">
        <div
          role="tablist"
          aria-label="Alternar entre conversa e prévia"
          className="grid w-full grid-cols-2 rounded-md border border-zinc-200 bg-zinc-100 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chat'}
            onClick={() => setMobilePane('chat')}
            className={`min-h-[36px] rounded text-xs font-medium transition-colors ${
              mobilePane === 'chat'
                ? 'bg-white text-blue-700 shadow-2xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            Conversa
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'preview'}
            onClick={() => setMobilePane('preview')}
            className={`inline-flex min-h-[36px] items-center justify-center gap-1.5 rounded text-xs font-medium transition-colors ${
              mobilePane === 'preview'
                ? 'bg-white text-blue-700 shadow-2xs'
                : 'text-zinc-600 hover:text-zinc-900'
            }`}
          >
            <span>Prévia</span>
            {(pendingProposal || runtimeError) && (
              <span
                aria-hidden="true"
                className={`h-1.5 w-1.5 rounded-full ${
                  runtimeError ? 'bg-rose-600' : 'bg-amber-500'
                }`}
              />
            )}
          </button>
        </div>
      </div>

      {/* Responsive Split: Full-pane switcher on < lg, 384px + Live Preview on lg+ */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
        {/* Left Panel: History + Last Change + Prompt Input */}
        <aside
          className={`${
            mobilePane === 'chat' ? 'flex' : 'hidden'
          } min-h-0 flex-1 flex-col bg-zinc-50/60 lg:flex lg:w-96 lg:flex-none lg:shrink-0 lg:border-r lg:border-zinc-200`}
        >
          {/* Scrollable History & Last Change */}
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
            {actionError && (
              <div className="flex items-start justify-between gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                <span>{actionError}</span>
                <button
                  type="button"
                  onClick={() => setActionError(null)}
                  className="shrink-0 text-rose-500 hover:text-rose-800"
                  aria-label="Fechar erro"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {actionSuccess && (
              <div className="flex items-start justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                <span>{actionSuccess}</span>
                <button
                  type="button"
                  onClick={() => setActionSuccess(null)}
                  className="shrink-0 text-emerald-600 hover:text-emerald-900"
                  aria-label="Fechar aviso"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Simple "Última alteração" card */}
            {latestRevision && (
              <div className="rounded-lg border border-zinc-200/90 bg-white p-3.5 shadow-2xs">
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-xs font-semibold tracking-tight text-zinc-900">
                      Última alteração
                    </h2>
                    <p className="font-mono text-[11px] tabular-nums text-zinc-400">
                      {latestRevision.id} · {formatDateTime(latestRevision.createdAt)}
                    </p>
                  </div>

                  {undoTargetRevision && (
                    <button
                      type="button"
                      disabled={Boolean(restoringRevId) || Boolean(pendingProposal)}
                      onClick={() => void handleRestoreRevision(undoTargetRevision.id)}
                      className="inline-flex min-h-[32px] shrink-0 items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-45 sm:min-h-[28px]"
                    >
                      {restoringRevId === undoTargetRevision.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RotateCcw className="h-3 w-3" />
                      )}
                      Desfazer
                    </button>
                  )}
                </div>

                {latestRevision.summary && (
                  <p className="mt-2 text-xs leading-relaxed text-zinc-600">
                    {latestRevision.summary}
                  </p>
                )}

                {hasAnyChanges(latestRevision.changes) && (
                  <div className="mt-2.5 space-y-2 border-t border-zinc-100 pt-2.5 text-xs">
                    {latestRevision.changes.screen.length > 0 && (
                      <div>
                        <span className="font-medium text-zinc-700">Tela</span>
                        <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-zinc-500">
                          {latestRevision.changes.screen.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {latestRevision.changes.data.length > 0 && (
                      <div>
                        <span className="font-medium text-zinc-700">Dados</span>
                        <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-zinc-500">
                          {latestRevision.changes.data.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {latestRevision.changes.rules.length > 0 && (
                      <div>
                        <span className="font-medium text-zinc-700">Regras</span>
                        <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-zinc-500">
                          {latestRevision.changes.rules.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Edit History */}
            <div className="space-y-2">
              {messages.length === 0 ? (
                <p className="py-6 text-center text-xs text-zinc-500">
                  Descreva o que deseja alterar neste app.
                </p>
              ) : (
                messages.map((msg) => (
                  <div
                    key={msg.id}
                    className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[90%] rounded-lg px-3 py-2 text-xs leading-relaxed ${
                        msg.role === 'user'
                          ? 'bg-zinc-900 text-white'
                          : msg.role === 'system'
                            ? 'border border-zinc-200 bg-zinc-100 text-zinc-600'
                            : 'border border-zinc-200/90 bg-white text-zinc-800 shadow-2xs'
                      }`}
                    >
                      <p className="whitespace-pre-wrap">{msg.text}</p>
                    </div>
                  </div>
                ))
              )}

              {editing && (
                <div className="inline-flex items-center gap-2 rounded-lg border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-600 shadow-2xs">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                  <span>Aplicando alteração...</span>
                </div>
              )}
              <div ref={chatEndRef} />
            </div>
          </div>

          {/* Prompt Input Footer */}
          <div className="shrink-0 space-y-2.5 border-t border-zinc-200 bg-white p-3.5">
            {pendingProposal && (
              <p className="rounded-md border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800">
                Aplique ou descarte a prévia antes de enviar novas edições.
              </p>
            )}

            <div className="flex flex-wrap gap-1.5">
              {QUICK_SHORTCUTS.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  disabled={editing || Boolean(pendingProposal)}
                  onClick={() => handleShortcutClick(item.prompt)}
                  className="min-h-[32px] rounded-md border border-zinc-200 bg-zinc-50 px-2.5 text-[11px] font-medium text-zinc-600 transition-colors hover:border-blue-200 hover:bg-blue-50/50 hover:text-blue-700 disabled:opacity-45 sm:min-h-[26px]"
                >
                  {item.label}
                </button>
              ))}
            </div>

            <div className="flex items-end gap-2">
              <textarea
                ref={inputRef}
                rows={2}
                value={instruction}
                disabled={editing || Boolean(pendingProposal)}
                onChange={(e) => setInstruction(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    void handleSendEdit();
                  }
                }}
                placeholder="Peça uma alteração..."
                className="flex-1 resize-none rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:bg-zinc-50 disabled:opacity-60"
              />
              <button
                type="button"
                onClick={() => void handleSendEdit()}
                disabled={!instruction.trim() || editing || Boolean(pendingProposal)}
                aria-label="Enviar alteração"
                className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-blue-700 text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 sm:h-9 sm:w-9"
              >
                {editing ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-3.5 w-3.5" />
                )}
              </button>
            </div>

            <p className="text-[11px] text-zinc-400">
              Seus dados salvos não são apagados ao editar.
            </p>
          </div>
        </aside>

        {/* Right Panel: Proposal Banner + Runtime Error Bar + Sandbox */}
        <section
          className={`${
            mobilePane === 'preview' ? 'flex' : 'hidden'
          } min-h-0 min-w-0 flex-1 flex-col bg-white lg:flex`}
        >
          {pendingProposal && (
            <div className="shrink-0 border-b border-amber-200 bg-amber-50 px-3 py-2.5 sm:px-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <span className="text-xs font-semibold text-amber-950">
                    Prévia de correção (não salva)
                  </span>
                  {pendingProposal.summary && (
                    <span className="ml-2 text-xs text-amber-800">{pendingProposal.summary}</span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={discardingFix || applyingFix}
                    onClick={() => void handleDiscardFix()}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-md border border-amber-300 bg-white px-2.5 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100 disabled:opacity-50 sm:min-h-[28px]"
                  >
                    {discardingFix && <Loader2 className="h-3 w-3 animate-spin" />}
                    Descartar
                  </button>
                  <button
                    type="button"
                    disabled={applyingFix || discardingFix}
                    onClick={() => void handleApplyFix()}
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-md bg-zinc-900 px-3 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[28px]"
                  >
                    {applyingFix && <Loader2 className="h-3 w-3 animate-spin" />}
                    Aplicar
                  </button>
                </div>
              </div>
            </div>
          )}

          {runtimeError && (
            <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-2.5 sm:px-4">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex min-w-0 flex-1 items-center gap-2 text-xs text-rose-900">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-rose-600" />
                  <span className="truncate font-medium">{runtimeError.message}</span>
                  {runtimeError.stack && (
                    <button
                      type="button"
                      onClick={() => setShowTechDetails((v) => !v)}
                      className="shrink-0 font-medium text-rose-700 underline hover:text-rose-900"
                    >
                      {showTechDetails ? 'Ocultar' : 'Detalhes'}
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  disabled={proposingFix}
                  onClick={() => void handleProposeFix()}
                  className="inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-md bg-rose-600 px-3 text-xs font-medium text-white transition-colors hover:bg-rose-700 disabled:opacity-50 sm:min-h-[28px]"
                >
                  {proposingFix && <Loader2 className="h-3 w-3 animate-spin" />}
                  {proposingFix ? 'Propondo...' : 'Propor correção'}
                </button>
              </div>

              {showTechDetails && runtimeError.stack && (
                <pre className="mt-2 max-h-36 overflow-auto rounded-md border border-rose-200 bg-white p-2.5 font-mono text-[11px] text-rose-900">
                  {runtimeError.stack}
                </pre>
              )}
            </div>
          )}

          <div className="relative flex min-h-0 flex-1 flex-col bg-white">
            <AppSandboxFrame
              appId={appId}
              title={`${manifest.name} (Preview)`}
              srcdoc={srcdoc}
              sessionToken={sessionToken}
              reloadKey={reloadNonce}
              className="h-full w-full flex-1"
              onRuntimeError={(err) => setRuntimeError(err)}
            />
          </div>
        </section>
      </div>

      {/* Versions Modal */}
      {versionsOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/45 p-3 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="versions-modal-title"
        >
          <div className="flex max-h-[85dvh] w-full max-w-md flex-col overflow-hidden rounded-lg border border-zinc-200/90 bg-white shadow-xl">
            <div className="flex min-h-[52px] shrink-0 items-center justify-between border-b border-zinc-200 px-4">
              <h2
                id="versions-modal-title"
                className="text-sm font-semibold tracking-tight text-zinc-900"
              >
                Versões
              </h2>
              <button
                type="button"
                onClick={() => setVersionsOpen(false)}
                className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 sm:min-h-[30px] sm:min-w-[30px]"
                aria-label="Fechar"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 divide-y divide-zinc-100 overflow-y-auto">
              {sortedRevisions.length === 0 ? (
                <p className="py-10 text-center text-xs text-zinc-500">
                  Nenhuma versão registrada ainda.
                </p>
              ) : (
                sortedRevisions.map((rev) => {
                  const isCurrent = rev.id === activeRevisionId;
                  return (
                    <div
                      key={rev.id}
                      className="flex flex-col justify-between gap-2.5 px-4 py-3.5 transition-colors hover:bg-zinc-50/70 sm:flex-row sm:items-start sm:gap-3"
                    >
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-medium tabular-nums text-zinc-900">
                            {rev.id}
                          </span>
                          {isCurrent && (
                            <span className="rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[10px] font-medium text-blue-700">
                              Atual
                            </span>
                          )}
                          <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                            {formatDateTime(rev.createdAt)}
                          </span>
                        </div>
                        <p className="mt-1 text-xs leading-relaxed text-zinc-600">{rev.summary}</p>
                      </div>

                      <button
                        type="button"
                        disabled={Boolean(restoringRevId) || Boolean(pendingProposal)}
                        onClick={() => void handleRestoreRevision(rev.id)}
                        className="inline-flex min-h-[36px] shrink-0 items-center justify-center gap-1 self-start rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-45 sm:min-h-[30px]"
                      >
                        {restoringRevId === rev.id ? (
                          <Loader2 className="h-3 w-3 animate-spin" />
                        ) : (
                          <RotateCcw className="h-3 w-3" />
                        )}
                        Restaurar
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

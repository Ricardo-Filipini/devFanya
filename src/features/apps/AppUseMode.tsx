import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Share2,
  X,
} from 'lucide-react';
import type {
  AppManifest,
  AppShareState,
  PendingProposal,
} from '../../../shared/contracts.js';
import { AppSandboxFrame, type SandboxRuntimeError } from './AppSandboxFrame.js';
import { apiGetAppShareState, apiSetAppShareState } from './appsApi.js';

interface AppUseModeProps {
  appId: string;
  manifest: AppManifest;
  srcdoc: string;
  sessionToken: string;
  pendingProposal: PendingProposal | null;
  onBack: () => void;
  onOpenEdit: (initialError?: SandboxRuntimeError) => void;
  onReloadRender: () => void;
}

export function AppUseMode({
  appId,
  manifest,
  srcdoc,
  sessionToken,
  pendingProposal,
  onBack,
  onOpenEdit,
  onReloadRender,
}: AppUseModeProps) {
  const [runtimeError, setRuntimeError] = useState<SandboxRuntimeError | null>(null);
  const [showTechDetails, setShowTechDetails] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);

  // Share popover/modal state
  const [shareOpen, setShareOpen] = useState(false);
  const [shareLoading, setShareLoading] = useState(false);
  const [shareSaving, setShareSaving] = useState(false);
  const [shareState, setShareState] = useState<AppShareState | null>(null);
  const [shareError, setShareError] = useState<string | null>(null);
  const [copiedShareLink, setCopiedShareLink] = useState(false);

  useEffect(() => {
    setShareOpen(false);
    setShareState(null);
    setShareError(null);
    setCopiedShareLink(false);
  }, [appId]);

  const handleOpenShare = async () => {
    setShareOpen(true);
    setShareError(null);
    setShareLoading(true);
    try {
      const state = await apiGetAppShareState(appId);
      setShareState(state);
    } catch (err) {
      setShareError(
        err instanceof Error ? err.message : 'Não foi possível carregar o status de compartilhamento.',
      );
    } finally {
      setShareLoading(false);
    }
  };

  const handleToggleShare = async (nextShared: boolean) => {
    if (shareSaving) return;
    setShareSaving(true);
    setShareError(null);
    try {
      const updated = await apiSetAppShareState(appId, nextShared);
      setShareState(updated);
    } catch (err) {
      setShareError(
        err instanceof Error ? err.message : 'Não foi possível atualizar o compartilhamento.',
      );
    } finally {
      setShareSaving(false);
    }
  };

  const sharePath = shareState?.shareSlug ? `/s/${shareState.shareSlug}` : '';
  const shareUrl =
    typeof window !== 'undefined' && sharePath
      ? `${window.location.origin}${sharePath}`
      : sharePath;

  const handleCopyShareUrl = async () => {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedShareLink(true);
      window.setTimeout(() => setCopiedShareLink(false), 1800);
    } catch {
      setShareError('Não foi possível copiar o link automaticamente.');
    }
  };

  const handleReload = () => {
    setRuntimeError(null);
    setShowTechDetails(false);
    setReloadNonce((n) => n + 1);
    onReloadRender();
  };

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] min-h-0 flex-1 flex-col bg-white md:h-[100dvh]">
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

          {pendingProposal && (
            <button
              type="button"
              onClick={() => onOpenEdit()}
              className="hidden shrink-0 rounded border border-amber-200 bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 transition-colors hover:bg-amber-100 sm:inline-flex"
            >
              Correção pendente
            </button>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {/* Segmented Control: [Usar | Editar] */}
          <div className="inline-flex rounded-md border border-zinc-200 bg-zinc-100 p-0.5">
            <button
              type="button"
              aria-pressed={true}
              className="min-h-[32px] rounded bg-white px-3 text-xs font-medium text-zinc-900 shadow-2xs sm:min-h-[26px]"
            >
              Usar
            </button>
            <button
              type="button"
              aria-pressed={false}
              onClick={() => onOpenEdit(runtimeError ?? undefined)}
              className="min-h-[32px] rounded px-3 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-900 sm:min-h-[26px]"
            >
              Editar
            </button>
          </div>

          <button
            type="button"
            onClick={() => void handleOpenShare()}
            className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors sm:min-h-[32px] ${
              shareState?.isShared
                ? 'border-blue-200 bg-blue-50 text-blue-700 hover:bg-blue-100/70'
                : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900'
            }`}
          >
            <Share2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Compartilhar</span>
          </button>

          <button
            type="button"
            onClick={handleReload}
            title="Recarregar app"
            aria-label="Recarregar app"
            className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[32px] sm:min-w-[32px]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Mobile pending proposal notice */}
      {pendingProposal && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:hidden">
          <span className="font-medium">Há uma correção pendente para revisar.</span>
          <button
            type="button"
            onClick={() => onOpenEdit()}
            className="shrink-0 font-medium text-amber-950 underline underline-offset-2"
          >
            Revisar
          </button>
        </div>
      )}

      {/* Runtime Error Bar */}
      {runtimeError && (
        <div className="shrink-0 border-b border-rose-200 bg-rose-50 px-3 py-2.5 sm:px-5">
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
              onClick={() => onOpenEdit(runtimeError)}
              className="min-h-[34px] shrink-0 rounded-md bg-rose-600 px-3 text-xs font-medium text-white transition-colors hover:bg-rose-700 sm:min-h-[28px]"
            >
              Corrigir no editor
            </button>
          </div>

          {showTechDetails && runtimeError.stack && (
            <pre className="mt-2 max-h-36 overflow-auto rounded-md border border-rose-200 bg-white p-2.5 font-mono text-[11px] text-rose-900">
              {runtimeError.stack}
            </pre>
          )}
        </div>
      )}

      {/* Full-height Sandbox */}
      <div className="relative flex min-h-0 flex-1 flex-col bg-white">
        <AppSandboxFrame
          appId={appId}
          title={manifest.name}
          srcdoc={srcdoc}
          sessionToken={sessionToken}
          reloadKey={reloadNonce}
          className="h-full w-full flex-1"
          onReady={() => setRuntimeError(null)}
          onRuntimeError={(err) => setRuntimeError(err)}
        />
      </div>

      {/* Share App Modal */}
      {shareOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/35 p-4"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShareOpen(false);
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label={`Compartilhar ${manifest.name}`}
            className="w-full max-w-md rounded-lg border border-zinc-200 bg-white p-5 shadow-lg"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold tracking-tight text-zinc-900">
                  Compartilhar aplicativo
                </h2>
                <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                  Visitantes poderão testar o layout e copiar para a própria conta, sem acesso aos seus dados pessoais ou registros.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShareOpen(false)}
                aria-label="Fechar"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {shareError && (
              <div className="mt-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {shareError}
              </div>
            )}

            {shareLoading ? (
              <div className="mt-5 flex items-center gap-2 text-xs text-zinc-500">
                <Loader2 className="h-4 w-4 animate-spin text-blue-700" />
                <span>Carregando opções de compartilhamento...</span>
              </div>
            ) : (
              <div className="mt-4 space-y-4">
                <label className="flex cursor-pointer items-center justify-between gap-3 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3.5 py-3">
                  <div className="min-w-0">
                    <span className="block text-xs font-medium text-zinc-900">
                      Link público ativo
                    </span>
                    <span className="block text-[11px] text-zinc-500">
                      {shareState?.isShared
                        ? 'Qualquer pessoa com o link pode visualizar e fazer Fork.'
                        : 'Apenas você pode abrir este aplicativo.'}
                    </span>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(shareState?.isShared)}
                    disabled={shareSaving}
                    onChange={(e) => void handleToggleShare(e.target.checked)}
                    className="h-4 w-4 shrink-0 rounded border-zinc-300 accent-blue-700"
                  />
                </label>

                {shareState?.isShared && sharePath && (
                  <div className="space-y-2">
                    <label className="block text-xs font-medium text-zinc-700">
                      Link para compartilhar
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={shareUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        className="min-h-[36px] flex-1 rounded-md border border-zinc-300 bg-zinc-50 px-2.5 font-mono text-xs text-zinc-700"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopyShareUrl()}
                        className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-md bg-zinc-900 px-3 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
                      >
                        {copiedShareLink ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                            <span>Copiado</span>
                          </>
                        ) : (
                          <>
                            <Copy className="h-3.5 w-3.5" />
                            <span>Copiar</span>
                          </>
                        )}
                      </button>
                    </div>

                    <div className="flex justify-end pt-1">
                      <a
                        href={sharePath}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:text-blue-800"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        <span>Abrir página pública</span>
                      </a>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

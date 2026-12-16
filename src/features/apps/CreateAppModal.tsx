import { useEffect, useState } from 'react';
import { AlertCircle, Check, Loader2, X } from 'lucide-react';
import { OKF_FOLDERS, type AppIdea, type OkfFolder } from '../../../shared/contracts.js';
import {
  apiGenerateApp,
  SCOPE_LABELS,
  type GenerateAppResponse,
} from './appsApi.js';

interface CreateAppModalProps {
  open: boolean;
  initialIdea: AppIdea | null;
  initialPrompt: string | null;
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  onClose: () => void;
  onCreated: (result: GenerateAppResponse) => void;
}

const PROGRESS_STEPS = [
  'Consultando memória autorizada',
  'Estruturando dados e regras',
  'Construindo interface',
  'Validando e salvando versão inicial',
];

function deriveTitleFromPrompt(prompt: string): string {
  const cleaned = prompt.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const firstSentence = cleaned.split(/[.!?\n]/)[0]?.trim() || cleaned;
  if (firstSentence.length <= 44) return firstSentence;
  return `${firstSentence.slice(0, 41).trim()}...`;
}

export function CreateAppModal({
  open,
  initialIdea,
  initialPrompt,
  activeKeyConfigured,
  onOpenSettings,
  onClose,
  onCreated,
}: CreateAppModalProps) {
  const [title, setTitle] = useState('');
  const [prompt, setPrompt] = useState('');
  const [selectedScopes, setSelectedScopes] = useState<OkfFolder[]>(['perfil', 'rotinas']);
  const [phase, setPhase] = useState<'confirm' | 'generating'>('confirm');
  const [stepIndex, setStepIndex] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setPhase('confirm');
    setStepIndex(0);
    setError(null);

    if (initialIdea) {
      setTitle(initialIdea.title);
      const actionsLine =
        initialIdea.exampleActions.length > 0
          ? `\nAções principais: ${initialIdea.exampleActions.join('; ')}.`
          : '';
      setPrompt(`${initialIdea.tagline}. ${initialIdea.whyItHelps}${actionsLine}`);
      setSelectedScopes(
        initialIdea.suggestedScopes.length > 0
          ? [...initialIdea.suggestedScopes]
          : ['perfil', 'rotinas'],
      );
    } else if (initialPrompt) {
      setTitle(deriveTitleFromPrompt(initialPrompt));
      setPrompt(initialPrompt);
      setSelectedScopes(['perfil', 'rotinas', 'projetos']);
    } else {
      setTitle('');
      setPrompt('');
      setSelectedScopes(['perfil', 'rotinas']);
    }
  }, [open, initialIdea, initialPrompt]);

  useEffect(() => {
    if (phase !== 'generating') return;
    setStepIndex(0);
    const interval = window.setInterval(() => {
      setStepIndex((prev) => (prev < PROGRESS_STEPS.length - 1 ? prev + 1 : prev));
    }, 3200);
    return () => window.clearInterval(interval);
  }, [phase]);

  if (!open) return null;

  const toggleScope = (scope: OkfFolder) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((item) => item !== scope) : [...prev, scope],
    );
  };

  const canSubmit =
    activeKeyConfigured && (title.trim().length > 0 || prompt.trim().length > 0);

  const handleGenerate = async () => {
    if (!activeKeyConfigured) {
      onOpenSettings();
      return;
    }

    const finalPrompt = prompt.trim() || title.trim();
    const finalTitle = title.trim() || deriveTitleFromPrompt(finalPrompt) || 'Novo app';

    if (!finalPrompt) {
      setError('Descreva o que o app deve fazer.');
      return;
    }

    setError(null);
    setPhase('generating');

    try {
      const result = await apiGenerateApp({
        ideaId: initialIdea?.id,
        title: finalTitle,
        prompt: finalPrompt,
        selectedScopes,
      });
      onCreated(result);
    } catch (err) {
      setPhase('confirm');
      setError(
        err instanceof Error
          ? err.message
          : 'Não foi possível gerar o app agora. Tente novamente.',
      );
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/45 p-3 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-app-modal-title"
    >
      <div className="flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-zinc-200/90 bg-white shadow-xl">
        {/* Header */}
        <div className="flex min-h-[52px] shrink-0 items-center justify-between border-b border-zinc-200 px-4 sm:px-5">
          <h2
            id="create-app-modal-title"
            className="text-sm font-semibold tracking-tight text-zinc-900"
          >
            {phase === 'generating' ? 'Criando app' : 'Novo app'}
          </h2>

          {phase === 'confirm' && (
            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 sm:min-h-[30px] sm:min-w-[30px]"
              aria-label="Fechar"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>

        {phase === 'generating' ? (
          <div className="space-y-4 overflow-y-auto px-4 py-6 sm:px-5">
            <div className="flex items-center gap-2.5 text-sm font-semibold tracking-tight text-zinc-900">
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-700" />
              <span className="truncate">{title.trim() || 'Gerando aplicativo'}</span>
            </div>

            <ol className="space-y-2.5 border-t border-zinc-100 pt-4">
              {PROGRESS_STEPS.map((label, idx) => {
                const done = idx < stepIndex;
                const active = idx === stepIndex;
                return (
                  <li
                    key={label}
                    className={`flex items-center gap-2.5 text-sm ${
                      done
                        ? 'text-zinc-500'
                        : active
                          ? 'font-medium text-zinc-900'
                          : 'text-zinc-400'
                    }`}
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                      {done ? (
                        <Check className="h-3.5 w-3.5 text-emerald-600" />
                      ) : active ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                      ) : (
                        <span className="font-mono text-xs tabular-nums text-zinc-400">
                          {idx + 1}.
                        </span>
                      )}
                    </span>
                    <span>{label}</span>
                  </li>
                );
              })}
            </ol>

            <p className="pt-1 text-xs leading-relaxed text-zinc-500">
              Aguarde alguns segundos enquanto o app é montado e validado localmente.
            </p>
          </div>
        ) : (
          <>
            <div className="space-y-4 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">
              {!activeKeyConfigured && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                  <div className="flex items-center gap-2">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-amber-700" />
                    <span>Configure sua chave de IA para gerar apps.</span>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenSettings}
                    className="min-h-[32px] shrink-0 rounded-md border border-amber-300 bg-white px-2.5 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100"
                  >
                    Configurar
                  </button>
                </div>
              )}

              <div>
                <label
                  htmlFor="create-app-title"
                  className="mb-1.5 block text-xs font-medium text-zinc-700"
                >
                  Nome
                </label>
                <input
                  id="create-app-title"
                  type="text"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Ex.: Controle de tarefas da semana"
                  className="min-h-[42px] w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[38px]"
                />
              </div>

              <div>
                <label
                  htmlFor="create-app-prompt"
                  className="mb-1.5 block text-xs font-medium text-zinc-700"
                >
                  O que o app faz
                </label>
                <textarea
                  id="create-app-prompt"
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="Descreva o que você quer acompanhar, registrar ou organizar..."
                  className="w-full resize-none rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm leading-relaxed text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                />
              </div>

              <div>
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="text-xs font-medium text-zinc-700">
                    Pastas da memória autorizadas
                  </span>
                  <span className="font-mono text-xs tabular-nums text-zinc-400">
                    {selectedScopes.length}/{OKF_FOLDERS.length}
                  </span>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {OKF_FOLDERS.map((scope) => {
                    const checked = selectedScopes.includes(scope);
                    const meta = SCOPE_LABELS[scope];
                    return (
                      <label
                        key={scope}
                        className={`flex min-h-[42px] cursor-pointer items-center gap-2.5 rounded-md border px-3 py-2 text-sm transition-colors sm:min-h-[38px] ${
                          checked
                            ? 'border-blue-600 bg-blue-50/60 text-blue-900'
                            : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleScope(scope)}
                          className="h-4 w-4 rounded border-zinc-300 accent-blue-700"
                        />
                        <span className="font-medium">{meta.label}</span>
                      </label>
                    );
                  })}
                </div>
              </div>

              {error && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-zinc-200 bg-zinc-50 px-4 py-3 sm:px-5">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[40px] rounded-md border border-zinc-200 bg-white px-3.5 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[36px]"
              >
                Cancelar
              </button>

              <button
                type="button"
                onClick={() => void handleGenerate()}
                disabled={!canSubmit}
                className="min-h-[40px] rounded-md bg-blue-700 px-4 text-sm font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[36px]"
              >
                Criar app
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

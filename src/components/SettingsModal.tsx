import { useEffect, useState } from 'react';
import { AlertCircle, Check, Eye, EyeOff, Loader2, X } from 'lucide-react';
import type {
  AppConfigUpdate,
  AppConfigView,
  ConfigTestResult,
  ProviderId,
} from '../../shared/contracts.js';
import { apiTestConfig, apiUpdateConfig } from '../lib/api.js';

interface SettingsModalProps {
  open: boolean;
  config: AppConfigView | null;
  onClose: () => void;
  onSaved: (next: AppConfigView) => void;
}

const PROVIDER_META: Record<
  ProviderId,
  {
    label: string;
    keyPlaceholder: string;
    fastPresets: string[];
    builderPresets: string[];
    defaultFast: string;
    defaultBuilder: string;
  }
> = {
  gemini: {
    label: 'Gemini',
    keyPlaceholder: 'AIza...',
    fastPresets: ['gemini-4-hydrogen', 'gemini-4-neon'],
    builderPresets: ['gemini-4-hydrogen', 'gemini-4-neon'],
    defaultFast: 'gemini-4-hydrogen',
    defaultBuilder: 'gemini-4-hydrogen',
  },
  openai: {
    label: 'OpenAI',
    keyPlaceholder: 'sk-...',
    fastPresets: ['gpt-4.1-mini', 'gpt-4o-mini'],
    builderPresets: ['gpt-4.1', 'gpt-4o'],
    defaultFast: 'gpt-4.1-mini',
    defaultBuilder: 'gpt-4.1',
  },
  anthropic: {
    label: 'Anthropic',
    keyPlaceholder: 'sk-ant-...',
    fastPresets: ['claude-3-5-haiku-latest', 'claude-sonnet-4-20250514'],
    builderPresets: ['claude-sonnet-4-20250514', 'claude-3-7-sonnet-latest'],
    defaultFast: 'claude-3-5-haiku-latest',
    defaultBuilder: 'claude-sonnet-4-20250514',
  },
};

export function SettingsModal({ open, config, onClose, onSaved }: SettingsModalProps) {
  const [provider, setProvider] = useState<ProviderId>('gemini');
  const [fastModel, setFastModel] = useState('gemini-4-hydrogen');
  const [builderModel, setBuilderModel] = useState('gemini-4-hydrogen');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);

  useEffect(() => {
    if (!open) return;
    if (config) {
      setProvider(config.provider);
      setFastModel(config.fastModel || PROVIDER_META[config.provider].defaultFast);
      setBuilderModel(config.builderModel || PROVIDER_META[config.provider].defaultBuilder);
    } else {
      setProvider('gemini');
      setFastModel(PROVIDER_META.gemini.defaultFast);
      setBuilderModel(PROVIDER_META.gemini.defaultBuilder);
    }
    setApiKeyInput('');
    setShowKey(false);
    setSaveMessage(null);
    setErrorMessage(null);
    setTestResult(null);
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const meta = PROVIDER_META[provider];

  const maskedExistingKey =
    provider === 'gemini'
      ? config?.maskedGeminiKey
      : provider === 'openai'
        ? config?.maskedOpenaiKey
        : config?.maskedAnthropicKey;

  const hasExistingKey =
    provider === 'gemini'
      ? Boolean(config?.hasGeminiKey)
      : provider === 'openai'
        ? Boolean(config?.hasOpenaiKey)
        : Boolean(config?.hasAnthropicKey);

  const handleSelectProvider = (nextProvider: ProviderId) => {
    setProvider(nextProvider);
    setApiKeyInput('');
    setTestResult(null);
    setErrorMessage(null);
    setSaveMessage(null);
    if (config && nextProvider === config.provider) {
      setFastModel(config.fastModel || PROVIDER_META[nextProvider].defaultFast);
      setBuilderModel(config.builderModel || PROVIDER_META[nextProvider].defaultBuilder);
    } else {
      setFastModel(PROVIDER_META[nextProvider].defaultFast);
      setBuilderModel(PROVIDER_META[nextProvider].defaultBuilder);
    }
  };

  const buildUpdatePayload = (): AppConfigUpdate => {
    const payload: AppConfigUpdate = {
      provider,
      fastModel: fastModel.trim() || meta.defaultFast,
      builderModel: builderModel.trim() || meta.defaultBuilder,
    };
    const trimmedKey = apiKeyInput.trim();
    if (trimmedKey) {
      if (provider === 'gemini') payload.geminiApiKey = trimmedKey;
      if (provider === 'openai') payload.openaiApiKey = trimmedKey;
      if (provider === 'anthropic') payload.anthropicApiKey = trimmedKey;
    }
    return payload;
  };

  const handleSave = async (): Promise<AppConfigView | null> => {
    setSaving(true);
    setErrorMessage(null);
    setSaveMessage(null);
    try {
      const updated = await apiUpdateConfig(buildUpdatePayload());
      onSaved(updated);
      setApiKeyInput('');
      setSaveMessage('Configurações salvas localmente.');
      return updated;
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Erro ao salvar configurações.');
      return null;
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setErrorMessage(null);
    setTestResult(null);
    try {
      const saved = await handleSave();
      if (!saved) return;
      const result = await apiTestConfig();
      setTestResult(result);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Falha ao testar conexão.');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/40 p-3 backdrop-blur-[1px] sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-modal-title"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[92dvh] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-xl">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between border-b border-zinc-200 px-4 py-3.5 sm:px-5">
          <div className="min-w-0">
            <h2
              id="settings-modal-title"
              className="text-sm font-semibold tracking-tight text-zinc-900"
            >
              Configurações de IA
            </h2>
            <p className="mt-0.5 text-xs text-zinc-500">
              Salvo localmente em <span className="font-mono text-zinc-700">.fanya.local.json</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="-mr-1.5 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700 sm:h-8 sm:w-8"
            aria-label="Fechar"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5">
          {/* Segmented Provider Control */}
          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-700">Provedor</label>
            <div
              role="radiogroup"
              aria-label="Provedor de IA"
              className="grid grid-cols-3 rounded-md border border-zinc-200 bg-[#F4F4F5] p-0.5"
            >
              {(['gemini', 'openai', 'anthropic'] as ProviderId[]).map((id) => {
                const selected = provider === id;
                return (
                  <button
                    key={id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => handleSelectProvider(id)}
                    className={`min-h-[40px] rounded-[5px] px-3 py-1.5 text-xs font-medium transition-colors sm:min-h-[32px] ${
                      selected
                        ? 'bg-white text-zinc-950 shadow-2xs ring-1 ring-zinc-200/90'
                        : 'text-zinc-600 hover:text-zinc-900'
                    }`}
                  >
                    {PROVIDER_META[id].label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* API Key */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <label htmlFor="fanya-api-key" className="text-xs font-medium text-zinc-700">
                Chave de API ({meta.label})
              </label>
              {hasExistingKey && (
                <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
                  <span className="font-mono text-[11px] tabular-nums">{maskedExistingKey}</span>
                </span>
              )}
            </div>
            <div className="relative">
              <input
                id="fanya-api-key"
                type={showKey ? 'text' : 'password'}
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder={
                  hasExistingKey ? 'Manter chave atual ou colar nova' : meta.keyPlaceholder
                }
                className="min-h-[44px] w-full rounded-md border border-zinc-200 bg-white px-3 py-2 pr-11 font-mono text-xs text-zinc-900 placeholder:font-sans placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[38px]"
              />
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="absolute inset-y-0 right-0 flex w-11 items-center justify-center text-zinc-400 transition-colors hover:text-zinc-700 sm:w-9"
                aria-label={showKey ? 'Ocultar chave' : 'Mostrar chave'}
              >
                {showKey ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {/* Models */}
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="fanya-fast-model"
                className="mb-1.5 block text-xs font-medium text-zinc-700"
              >
                Modelo rápido
              </label>
              <input
                id="fanya-fast-model"
                type="text"
                value={fastModel}
                onChange={(e) => setFastModel(e.target.value)}
                placeholder={meta.defaultFast}
                className="min-h-[42px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[36px]"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {meta.fastPresets.map((preset) => {
                  const active = fastModel === preset;
                  const isDefault = provider === 'gemini' && preset === 'gemini-4-hydrogen';
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setFastModel(preset)}
                      className={`min-h-[34px] rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors sm:min-h-[28px] ${
                        active
                          ? 'border-blue-300 bg-blue-50 font-medium text-blue-800'
                          : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100'
                      }`}
                    >
                      {preset}
                      {isDefault ? ' (padrão)' : ''}
                    </button>
                  );
                })}
              </div>
            </div>

            <div>
              <label
                htmlFor="fanya-builder-model"
                className="mb-1.5 block text-xs font-medium text-zinc-700"
              >
                Modelo construtor
              </label>
              <input
                id="fanya-builder-model"
                type="text"
                value={builderModel}
                onChange={(e) => setBuilderModel(e.target.value)}
                placeholder={meta.defaultBuilder}
                className="min-h-[42px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[36px]"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {meta.builderPresets.map((preset) => {
                  const active = builderModel === preset;
                  const isDefault = provider === 'gemini' && preset === 'gemini-4-hydrogen';
                  return (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setBuilderModel(preset)}
                      className={`min-h-[34px] rounded-md border px-2.5 py-1 font-mono text-[11px] transition-colors sm:min-h-[28px] ${
                        active
                          ? 'border-blue-300 bg-blue-50 font-medium text-blue-800'
                          : 'border-zinc-200 bg-[#FAFAFA] text-zinc-700 hover:border-zinc-300 hover:bg-zinc-100'
                      }`}
                    >
                      {preset}
                      {isDefault ? ' (padrão)' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Feedback */}
          {errorMessage && (
            <div className="flex items-start gap-2 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {saveMessage && !testResult && !errorMessage && (
            <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
              <Check className="h-3.5 w-3.5 shrink-0" />
              <span>{saveMessage}</span>
            </div>
          )}

          {testResult && (
            <div
              className={`flex items-start gap-2 rounded-md border px-3 py-2 text-xs ${
                testResult.ok
                  ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                  : 'border-rose-200 bg-rose-50 text-rose-700'
              }`}
            >
              {testResult.ok ? (
                <Check className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              )}
              <div className="min-w-0">
                <p className="font-medium">
                  {testResult.ok ? (
                    <>
                      Conectado · <span className="font-mono">{testResult.model}</span>{' '}
                      <span className="font-mono tabular-nums">({testResult.latencyMs} ms)</span>
                    </>
                  ) : (
                    <>
                      Falha em <span className="font-mono">{testResult.model}</span>
                    </>
                  )}
                </p>
                {!testResult.ok && testResult.error && (
                  <p className="mt-0.5 break-words text-[11px] opacity-90">{testResult.error}</p>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex shrink-0 flex-col-reverse gap-2 border-t border-zinc-200 bg-[#FAFAFA] px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
          <button
            type="button"
            onClick={() => void handleTestConnection()}
            disabled={testing || saving}
            className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:py-1.5"
          >
            {testing && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Testar conexão
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] flex-1 rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-100 active:translate-y-[0.5px] sm:min-h-[36px] sm:flex-none sm:py-1.5"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={async () => {
                const ok = await handleSave();
                if (ok) onClose();
              }}
              disabled={saving || testing}
              className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[36px] sm:flex-none sm:py-1.5"
            >
              {saving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Salvar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

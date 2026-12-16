import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  Loader2,
  Search,
  X,
} from 'lucide-react';
import type {
  AppConfigUpdate,
  AppConfigView,
  ConfigTestResult,
  OpenRouterModelInfo,
  ProviderId,
} from '../../shared/contracts.js';
import {
  apiSearchOpenRouterModels,
  apiTestConfig,
  apiUpdateConfig,
} from '../lib/api.js';

interface SettingsModalProps {
  open: boolean;
  config: AppConfigView | null;
  onClose: () => void;
  onSaved: (next: AppConfigView) => void;
}

type ApplyTarget = 'both' | 'fast' | 'builder';
type SearchTier = 'all' | 'free' | 'paid';

const PROVIDER_ORDER: ProviderId[] = ['openrouter', 'gemini', 'openai', 'anthropic'];

const PROVIDER_META: Record<
  ProviderId,
  {
    label: string;
    keyLabel: string;
    keyPlaceholder: string;
    defaultFast: string;
    defaultBuilder: string;
  }
> = {
  openrouter: {
    label: 'OpenRouter',
    keyLabel: 'Chave OpenRouter (sk-or-...)',
    keyPlaceholder: 'sk-or-v1-...',
    defaultFast: 'openrouter/free',
    defaultBuilder: 'openrouter/free',
  },
  gemini: {
    label: 'Gemini',
    keyLabel: 'Chave de API (Gemini)',
    keyPlaceholder: 'AIza...',
    defaultFast: 'gemini-4-hydrogen',
    defaultBuilder: 'gemini-4-hydrogen',
  },
  openai: {
    label: 'OpenAI',
    keyLabel: 'Chave de API (OpenAI)',
    keyPlaceholder: 'sk-...',
    defaultFast: 'gpt-4.1-mini',
    defaultBuilder: 'gpt-4.1',
  },
  anthropic: {
    label: 'Anthropic',
    keyLabel: 'Chave de API (Anthropic)',
    keyPlaceholder: 'sk-ant-...',
    defaultFast: 'claude-3-5-haiku-latest',
    defaultBuilder: 'claude-sonnet-4-20250514',
  },
};

const FALLBACK_CURATED_FREE: OpenRouterModelInfo[] = [
  {
    id: 'openrouter/free',
    name: 'Auto Gratuito',
    tier: 'free',
    tagline: 'Escolhe o melhor modelo gratuito disponível',
    contextLength: 200000,
    pricingLabel: 'Grátis',
    supportsStructuredOutputs: true,
  },
  {
    id: 'nvidia/nemotron-3.5-super-vl:free',
    name: 'Nemotron 3.5 Super',
    tier: 'free',
    tagline: 'Ótimo para código, apps e contexto longo (1M)',
    contextLength: 1000000,
    pricingLabel: 'Grátis',
    supportsStructuredOutputs: true,
  },
  {
    id: 'z-ai/glm-5.3:free',
    name: 'GLM 5.3',
    tier: 'free',
    tagline: 'Rápido em português e extração de memória (1M)',
    contextLength: 1048576,
    pricingLabel: 'Grátis',
    supportsStructuredOutputs: true,
  },
];

const FALLBACK_CURATED_PAID: OpenRouterModelInfo[] = [
  {
    id: 'google/gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen',
    tier: 'paid',
    tagline: 'Rápido e econômico para o dia a dia',
    contextLength: 1048576,
    pricingLabel: '$1.50 / 1M',
    supportsStructuredOutputs: true,
  },
  {
    id: 'anthropic/claude-sonnet-5.5',
    name: 'Claude Sonnet 5.5',
    tier: 'paid',
    tagline: 'Referência em criação e edição de Apps',
    contextLength: 1000000,
    pricingLabel: '$2.00 / 1M',
    supportsStructuredOutputs: true,
  },
  {
    id: 'google/gemini-4-neon',
    name: 'Gemini 4 Neon',
    tier: 'paid',
    tagline: 'Raciocínio avançado e análises profundas',
    contextLength: 1048576,
    pricingLabel: '$3.00 / 1M',
    supportsStructuredOutputs: true,
  },
];

export function SettingsModal({ open, config, onClose, onSaved }: SettingsModalProps) {
  const [provider, setProvider] = useState<ProviderId>('openrouter');
  const [fastModel, setFastModel] = useState(PROVIDER_META.openrouter.defaultFast);
  const [builderModel, setBuilderModel] = useState(PROVIDER_META.openrouter.defaultBuilder);
  const [applyTarget, setApplyTarget] = useState<ApplyTarget>('both');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  const [curatedFree, setCuratedFree] = useState<OpenRouterModelInfo[]>(FALLBACK_CURATED_FREE);
  const [curatedPaid, setCuratedPaid] = useState<OpenRouterModelInfo[]>(FALLBACK_CURATED_PAID);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchTier, setSearchTier] = useState<SearchTier>('all');
  const [searchResults, setSearchResults] = useState<OpenRouterModelInfo[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [saveMessage, setSaveMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ConfigTestResult | null>(null);

  useEffect(() => {
    if (!open) return;
    if (config) {
      const nextProvider = config.provider;
      setProvider(nextProvider);
      setFastModel(config.fastModel || PROVIDER_META[nextProvider].defaultFast);
      setBuilderModel(config.builderModel || PROVIDER_META[nextProvider].defaultBuilder);
      setAdvancedOpen(nextProvider !== 'openrouter');
    } else {
      setProvider('openrouter');
      setFastModel(PROVIDER_META.openrouter.defaultFast);
      setBuilderModel(PROVIDER_META.openrouter.defaultBuilder);
      setAdvancedOpen(false);
    }
    setApplyTarget('both');
    setApiKeyInput('');
    setShowKey(false);
    setSearchOpen(false);
    setSearchQuery('');
    setSearchTier('all');
    setSearchError(null);
    setSaveMessage(null);
    setErrorMessage(null);
    setTestResult(null);
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    apiSearchOpenRouterModels('', 'all')
      .then((res) => {
        if (cancelled) return;
        if (res.curatedFree.length > 0) setCuratedFree(res.curatedFree);
        if (res.curatedPaid.length > 0) setCuratedPaid(res.curatedPaid);
      })
      .catch(() => {
        // Fallback curated list already initialized.
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open || !searchOpen) return;
    let cancelled = false;
    setSearching(true);
    setSearchError(null);

    const timer = window.setTimeout(() => {
      apiSearchOpenRouterModels(searchQuery, searchTier)
        .then((res) => {
          if (cancelled) return;
          if (res.curatedFree.length > 0) setCuratedFree(res.curatedFree);
          if (res.curatedPaid.length > 0) setCuratedPaid(res.curatedPaid);
          setSearchResults(res.results);
        })
        .catch((err) => {
          if (cancelled) return;
          setSearchError(
            err instanceof Error ? err.message : 'Não foi possível consultar o catálogo OpenRouter.',
          );
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, searchOpen, searchQuery, searchTier]);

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
  const isOpenRouter = provider === 'openrouter';
  const usingPlatformKey = isOpenRouter && Boolean(config?.usingPlatformKey);

  const maskedExistingKey =
    provider === 'openrouter'
      ? config?.maskedOpenrouterKey
      : provider === 'gemini'
        ? config?.maskedGeminiKey
        : provider === 'openai'
          ? config?.maskedOpenaiKey
          : config?.maskedAnthropicKey;

  const hasExistingKey =
    provider === 'openrouter'
      ? Boolean(config?.hasOpenrouterKey)
      : provider === 'gemini'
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

  const handleApplyModel = (modelId: string) => {
    if (provider !== 'openrouter') {
      setProvider('openrouter');
    }
    if (applyTarget === 'both') {
      setFastModel(modelId);
      setBuilderModel(modelId);
    } else if (applyTarget === 'fast') {
      setFastModel(modelId);
    } else {
      setBuilderModel(modelId);
    }
    setSaveMessage(null);
    setErrorMessage(null);
    setTestResult(null);
  };

  const isModelSelected = (modelId: string): boolean => {
    if (!isOpenRouter) return false;
    if (applyTarget === 'both') {
      return fastModel === modelId && builderModel === modelId;
    }
    if (applyTarget === 'fast') {
      return fastModel === modelId;
    }
    return builderModel === modelId;
  };

  const buildUpdatePayload = (): AppConfigUpdate => {
    const payload: AppConfigUpdate = {
      provider,
      fastModel: fastModel.trim() || meta.defaultFast,
      builderModel: builderModel.trim() || meta.defaultBuilder,
    };
    const trimmedKey = apiKeyInput.trim();
    if (trimmedKey) {
      if (provider === 'openrouter') payload.openrouterApiKey = trimmedKey;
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
      setSaveMessage('Configurações de IA salvas.');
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

  const renderKeyInputField = (inputId: string) => (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={inputId} className="text-xs font-medium text-zinc-700">
          {meta.keyLabel}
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
          id={inputId}
          type={showKey ? 'text' : 'password'}
          value={apiKeyInput}
          onChange={(e) => setApiKeyInput(e.target.value)}
          placeholder={
            hasExistingKey
              ? 'Manter chave atual ou colar nova'
              : usingPlatformKey
                ? 'Opcional: cole sua chave própria sk-or-...'
                : meta.keyPlaceholder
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
  );

  const renderModelCard = (model: OpenRouterModelInfo) => {
    const selected = isModelSelected(model.id);
    const activeInFast = isOpenRouter && fastModel === model.id;
    const activeInBuilder = isOpenRouter && builderModel === model.id;

    return (
      <button
        key={model.id}
        type="button"
        onClick={() => handleApplyModel(model.id)}
        className={`flex flex-col justify-between rounded-lg border p-3 text-left transition-colors active:translate-y-[0.5px] ${
          selected
            ? 'border-blue-700 bg-blue-50/70 ring-1 ring-blue-700/20'
            : 'border-zinc-200 bg-white hover:border-zinc-300 hover:bg-[#FAFAFA]'
        }`}
      >
        <div className="w-full space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <span className="text-xs font-semibold tracking-tight text-zinc-900">
              {model.name}
            </span>
            {model.tier === 'free' ? (
              <span className="shrink-0 rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                {model.pricingLabel || 'Grátis'}
              </span>
            ) : (
              <span className="shrink-0 rounded border border-zinc-200 bg-[#FAFAFA] px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-zinc-700">
                {model.pricingLabel}
              </span>
            )}
          </div>
          <p className="text-xs leading-snug text-zinc-500">{model.tagline}</p>
        </div>

        {(selected || (applyTarget === 'both' && (activeInFast || activeInBuilder))) && (
          <div className="mt-2.5 flex items-center justify-between gap-1.5 border-t border-zinc-200/70 pt-2">
            <span className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-700">
              <Check className="h-3 w-3 shrink-0" />
              <span>
                {selected
                  ? 'Selecionado'
                  : activeInFast
                    ? 'Ativo em Rápido'
                    : 'Ativo em Construtor'}
              </span>
            </span>
          </div>
        )}
      </button>
    );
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
      <div className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-xl">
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
              Escolha o modelo ideal para conversar e construir seus apps.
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
        <div className="flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-5">
          {/* Platform Key Status / OpenRouter Key */}
          {isOpenRouter ? (
            usingPlatformKey ? (
              <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
                <span>IA gerenciada pela plataforma — nenhuma chave necessária</span>
              </div>
            ) : (
              <div className="rounded-lg border border-zinc-200 bg-[#FAFAFA] p-3">
                {renderKeyInputField('fanya-openrouter-key-main')}
              </div>
            )
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2.5 text-xs">
              <div className="min-w-0">
                <span className="font-medium text-zinc-900">
                  Provedor direto ativo: {meta.label}
                </span>
                <span className="ml-2 font-mono text-[11px] text-zinc-500">
                  {fastModel}
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  handleSelectProvider('openrouter');
                  setAdvancedOpen(false);
                }}
                className="font-medium text-blue-700 hover:underline"
              >
                Usar IA da plataforma (OpenRouter)
              </button>
            </div>
          )}

          {/* OpenRouter Simple Experience */}
          {isOpenRouter && (
            <>
              {/* Apply Target Selector + Active Models Summary */}
              <div className="space-y-2 rounded-lg border border-zinc-200 bg-[#FAFAFA] p-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <span className="text-xs font-medium text-zinc-700">Aplicar modelo para</span>
                  <div
                    role="radiogroup"
                    aria-label="Aplicar modelo para"
                    className="grid grid-cols-3 rounded-md border border-zinc-200 bg-[#F4F4F5] p-0.5"
                  >
                    {(
                      [
                        { id: 'both', label: 'Ambos' },
                        { id: 'fast', label: 'Rápido' },
                        { id: 'builder', label: 'Construtor' },
                      ] as const
                    ).map((opt) => {
                      const active = applyTarget === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => setApplyTarget(opt.id)}
                          className={`min-h-[36px] rounded-[5px] px-3 py-1 text-xs font-medium transition-colors sm:min-h-[28px] ${
                            active
                              ? 'bg-white text-zinc-950 shadow-2xs ring-1 ring-zinc-200/90'
                              : 'text-zinc-600 hover:text-zinc-900'
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="flex flex-col gap-1 border-t border-zinc-200/80 pt-2 font-mono text-xs text-zinc-600 sm:flex-row sm:items-center sm:gap-4">
                  <span className="truncate">
                    <span className="text-zinc-400">Rápido:</span>{' '}
                    <span className="text-zinc-900">{fastModel}</span>
                  </span>
                  <span className="truncate">
                    <span className="text-zinc-400">Construtor:</span>{' '}
                    <span className="text-zinc-900">{builderModel}</span>
                  </span>
                </div>
              </div>

              {/* 3 Free Options */}
              <section aria-labelledby="openrouter-free-heading" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3
                    id="openrouter-free-heading"
                    className="text-xs font-semibold tracking-tight text-zinc-900"
                  >
                    Opções gratuitas (OpenRouter)
                  </h3>
                  <span className="text-[11px] text-zinc-500">Sem custo por uso</span>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {curatedFree.slice(0, 3).map(renderModelCard)}
                </div>
              </section>

              {/* 3 Paid / Frontier Options */}
              <section aria-labelledby="openrouter-paid-heading" className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <h3
                    id="openrouter-paid-heading"
                    className="text-xs font-semibold tracking-tight text-zinc-900"
                  >
                    Opções pagas / fronteira (OpenRouter)
                  </h3>
                  <span className="text-[11px] text-zinc-500">Maior capacidade</span>
                </div>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  {curatedPaid.slice(0, 3).map(renderModelCard)}
                </div>
              </section>

              {/* On-demand OpenRouter Model Search */}
              <div className="space-y-2.5">
                <button
                  type="button"
                  onClick={() => setSearchOpen((v) => !v)}
                  aria-expanded={searchOpen}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-[#FAFAFA] hover:text-zinc-950 sm:min-h-[34px]"
                >
                  <Search className="h-3.5 w-3.5 text-zinc-500" />
                  <span>Pesquisar outro modelo no OpenRouter</span>
                </button>

                {searchOpen && (
                  <div className="space-y-3 rounded-lg border border-zinc-200 bg-[#FAFAFA] p-3">
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <div className="relative flex-1">
                        <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                        <input
                          type="text"
                          value={searchQuery}
                          onChange={(e) => setSearchQuery(e.target.value)}
                          placeholder="Buscar por nome ou ID (ex.: claude, llama, qwen...)"
                          aria-label="Buscar modelo no OpenRouter"
                          className="min-h-[40px] w-full rounded-md border border-zinc-200 bg-white py-1.5 pr-3 pl-8 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[34px]"
                        />
                      </div>

                      <div
                        role="radiogroup"
                        aria-label="Filtrar por preço"
                        className="grid grid-cols-3 rounded-md border border-zinc-200 bg-[#F4F4F5] p-0.5"
                      >
                        {(
                          [
                            { id: 'all', label: 'Todos' },
                            { id: 'free', label: 'Gratuitos' },
                            { id: 'paid', label: 'Pagos' },
                          ] as const
                        ).map((tierOpt) => {
                          const active = searchTier === tierOpt.id;
                          return (
                            <button
                              key={tierOpt.id}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => setSearchTier(tierOpt.id)}
                              className={`min-h-[36px] rounded-[5px] px-2.5 py-1 text-xs font-medium transition-colors sm:min-h-[28px] ${
                                active
                                  ? 'bg-white text-zinc-950 shadow-2xs ring-1 ring-zinc-200/90'
                                  : 'text-zinc-600 hover:text-zinc-900'
                              }`}
                            >
                              {tierOpt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {searchError && (
                      <p className="text-xs text-rose-700">{searchError}</p>
                    )}

                    <div className="max-h-56 divide-y divide-zinc-200/80 overflow-y-auto rounded-md border border-zinc-200 bg-white">
                      {searching ? (
                        <div className="flex items-center justify-center gap-2 py-6 text-xs text-zinc-500">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                          <span>Buscando modelos...</span>
                        </div>
                      ) : searchResults.length === 0 ? (
                        <div className="py-6 text-center text-xs text-zinc-500">
                          Nenhum modelo encontrado para essa busca.
                        </div>
                      ) : (
                        searchResults.map((item) => {
                          const selected = isModelSelected(item.id);
                          return (
                            <button
                              key={item.id}
                              type="button"
                              onClick={() => handleApplyModel(item.id)}
                              className={`flex w-full items-center justify-between gap-3 px-3 py-2.5 text-left transition-colors ${
                                selected
                                  ? 'bg-blue-50/80 text-blue-900'
                                  : 'hover:bg-[#FAFAFA]'
                              }`}
                            >
                              <div className="min-w-0">
                                <p className="truncate text-xs font-medium text-zinc-900">
                                  {item.name}
                                </p>
                                <p className="truncate font-mono text-[11px] text-zinc-500">
                                  {item.id}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-2">
                                {item.tier === 'free' ? (
                                  <span className="rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800">
                                    Grátis
                                  </span>
                                ) : (
                                  <span className="font-mono text-[11px] tabular-nums text-zinc-600">
                                    {item.pricingLabel}
                                  </span>
                                )}
                                {selected && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-blue-700" />
                                )}
                              </div>
                            </button>
                          );
                        })
                      )}
                    </div>
                  </div>
                )}
              </div>
            </>
          )}

          {/* Collapsible Advanced Section */}
          <details
            open={advancedOpen}
            onToggle={(e) => setAdvancedOpen(e.currentTarget.open)}
            className="group rounded-lg border border-zinc-200 bg-[#FAFAFA] px-3.5 py-2.5"
          >
            <summary className="flex min-h-[36px] cursor-pointer list-none items-center justify-between gap-2 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-950 [&::-webkit-details-marker]:hidden">
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight className="h-3.5 w-3.5 text-zinc-400 transition-transform group-open:rotate-90" />
                <span>Avançado: chave própria ou provedor direto</span>
              </span>
              <span className="font-mono text-[11px] text-zinc-400">{meta.label}</span>
            </summary>

            <div className="mt-3.5 space-y-4 border-t border-zinc-200/80 pt-3.5">
              {/* Provider Switcher */}
              <div>
                <label className="mb-1.5 block text-xs font-medium text-zinc-700">
                  Provedor
                </label>
                <div
                  role="radiogroup"
                  aria-label="Provedor de IA"
                  className="grid grid-cols-2 gap-0.5 rounded-md border border-zinc-200 bg-[#F4F4F5] p-0.5 sm:grid-cols-4"
                >
                  {PROVIDER_ORDER.map((id) => {
                    const selected = provider === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => handleSelectProvider(id)}
                        className={`min-h-[40px] rounded-[5px] px-2.5 py-1.5 text-xs font-medium transition-colors sm:min-h-[30px] ${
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

              {/* BYOK Key Input (inside Advanced when using platform key or direct provider) */}
              {(usingPlatformKey || !isOpenRouter) && renderKeyInputField('fanya-api-key-advanced')}

              {/* Manual Model IDs */}
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label
                    htmlFor="fanya-fast-model"
                    className="mb-1.5 block text-xs font-medium text-zinc-700"
                  >
                    Modelo rápido (ID)
                  </label>
                  <input
                    id="fanya-fast-model"
                    type="text"
                    value={fastModel}
                    onChange={(e) => setFastModel(e.target.value)}
                    placeholder={meta.defaultFast}
                    className="min-h-[42px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[36px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="fanya-builder-model"
                    className="mb-1.5 block text-xs font-medium text-zinc-700"
                  >
                    Modelo construtor (ID)
                  </label>
                  <input
                    id="fanya-builder-model"
                    type="text"
                    value={builderModel}
                    onChange={(e) => setBuilderModel(e.target.value)}
                    placeholder={meta.defaultBuilder}
                    className="min-h-[42px] w-full rounded-md border border-zinc-200 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:outline-none sm:min-h-[36px]"
                  />
                </div>
              </div>
            </div>
          </details>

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

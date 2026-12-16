import type { OpenRouterModelInfo, OpenRouterModelsResponse } from '../../shared/contracts.js';

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const OPENROUTER_FETCH_TIMEOUT_MS = 6_000;
const CACHE_TTL_MS = 10 * 60 * 1_000;
const MAX_SEARCH_RESULTS = 30;

export const CURATED_FREE_MODELS: OpenRouterModelInfo[] = [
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

export const CURATED_PAID_MODELS: OpenRouterModelInfo[] = [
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

const CURATED_ALL: OpenRouterModelInfo[] = [...CURATED_FREE_MODELS, ...CURATED_PAID_MODELS];
const CURATED_ORDER = new Map<string, number>(CURATED_ALL.map((m, idx) => [m.id, idx]));
const CURATED_BY_ID = new Map<string, OpenRouterModelInfo>(CURATED_ALL.map((m) => [m.id, m]));

interface RawOpenRouterModel {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  context_length?: unknown;
  pricing?: {
    prompt?: unknown;
    completion?: unknown;
  } | null;
  supported_parameters?: unknown;
}

let cachedCatalog: { models: OpenRouterModelInfo[]; expiresAt: number } | null = null;

function formatTagline(rawDescription: unknown): string {
  if (typeof rawDescription !== 'string') return '';
  const cleaned = rawDescription.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (cleaned.length <= 110) return cleaned;
  return `${cleaned.slice(0, 107).trimEnd()}...`;
}

function mapRawOpenRouterModel(item: RawOpenRouterModel): OpenRouterModelInfo | null {
  const id = typeof item.id === 'string' ? item.id.trim() : '';
  if (!id) return null;

  const curated = CURATED_BY_ID.get(id);
  const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id;

  const promptPrice = Number(item.pricing?.prompt);
  const completionPrice = Number(item.pricing?.completion);
  const isFree =
    id === 'openrouter/free' ||
    id.endsWith(':free') ||
    (Number.isFinite(promptPrice) &&
      Number.isFinite(completionPrice) &&
      promptPrice === 0 &&
      completionPrice === 0);

  const tier: 'free' | 'paid' = isFree ? 'free' : 'paid';

  let pricingLabel: string;
  if (tier === 'free') {
    pricingLabel = 'Grátis';
  } else {
    const perMillion = promptPrice * 1_000_000;
    pricingLabel =
      Number.isFinite(perMillion) && perMillion >= 0 ? `$${perMillion.toFixed(2)} / 1M` : 'Pago';
  }

  const contextLength =
    typeof item.context_length === 'number' && Number.isFinite(item.context_length)
      ? item.context_length
      : curated?.contextLength ?? 0;

  const supportsStructuredOutputs = Array.isArray(item.supported_parameters)
    ? item.supported_parameters.includes('structured_outputs')
    : curated?.supportsStructuredOutputs ?? false;

  return {
    id,
    name: curated?.name ?? name,
    tier,
    tagline: curated?.tagline ?? formatTagline(item.description),
    contextLength,
    pricingLabel: curated?.pricingLabel ?? pricingLabel,
    supportsStructuredOutputs: Boolean(supportsStructuredOutputs),
  };
}

async function loadOpenRouterModels(): Promise<OpenRouterModelInfo[]> {
  const now = Date.now();
  if (cachedCatalog && cachedCatalog.expiresAt > now) {
    return cachedCatalog.models;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPENROUTER_FETCH_TIMEOUT_MS);

  try {
    const res = await fetch(OPENROUTER_MODELS_URL, {
      headers: {
        Accept: 'application/json',
      },
      signal: controller.signal,
    });

    if (!res.ok) {
      throw new Error(`OpenRouter models API HTTP ${res.status}`);
    }

    const payload = (await res.json()) as { data?: unknown };
    if (!Array.isArray(payload?.data)) {
      throw new Error('Formato inesperado da API de modelos OpenRouter.');
    }

    const byId = new Map<string, OpenRouterModelInfo>();
    for (const raw of payload.data) {
      if (!raw || typeof raw !== 'object') continue;
      const mapped = mapRawOpenRouterModel(raw as RawOpenRouterModel);
      if (mapped && !byId.has(mapped.id)) {
        byId.set(mapped.id, mapped);
      }
    }

    // Ensure curated entries remain available even if temporarily omitted upstream
    for (const curated of CURATED_ALL) {
      if (!byId.has(curated.id)) {
        byId.set(curated.id, curated);
      }
    }

    const models = [...byId.values()];
    if (models.length === 0) {
      return CURATED_ALL;
    }

    cachedCatalog = {
      models,
      expiresAt: now + CACHE_TTL_MS,
    };
    return models;
  } catch {
    if (cachedCatalog) {
      return cachedCatalog.models;
    }
    return CURATED_ALL;
  } finally {
    clearTimeout(timer);
  }
}

export async function searchOpenRouterModels(
  query = '',
  tier: 'all' | 'free' | 'paid' = 'all',
): Promise<OpenRouterModelsResponse> {
  const allModels = await loadOpenRouterModels();
  const normalizedQuery = query.trim().toLowerCase();

  const filtered = allModels.filter((model) => {
    if (tier !== 'all' && model.tier !== tier) {
      return false;
    }
    if (!normalizedQuery) {
      return true;
    }
    return (
      model.id.toLowerCase().includes(normalizedQuery) ||
      model.name.toLowerCase().includes(normalizedQuery)
    );
  });

  filtered.sort((a, b) => {
    const aCurated = CURATED_ORDER.get(a.id);
    const bCurated = CURATED_ORDER.get(b.id);
    if (aCurated !== undefined && bCurated !== undefined) {
      return aCurated - bCurated;
    }
    if (aCurated !== undefined) return -1;
    if (bCurated !== undefined) return 1;
    return a.name.localeCompare(b.name);
  });

  return {
    curatedFree: CURATED_FREE_MODELS,
    curatedPaid: CURATED_PAID_MODELS,
    results: filtered.slice(0, MAX_SEARCH_RESULTS),
  };
}

import { existsSync, readFileSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { AppConfigUpdate, AppConfigView, ProviderId } from '../../shared/contracts.js';
import { AppConfigUpdateSchema, ProviderIdSchema } from '../../shared/contracts.js';
import { atomicWriteFile, REPO_ROOT, withWriteLock } from './fsUtils.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';

export interface StoredLocalConfig {
  provider: ProviderId;
  fastModel: string;
  builderModel: string;
  openrouterApiKey: string;
  geminiApiKey: string;
  openaiApiKey: string;
  anthropicApiKey: string;
}

export const PROVIDER_DEFAULT_MODELS: Record<ProviderId, { fast: string; builder: string }> = {
  openrouter: {
    fast: 'openrouter/free',
    builder: 'openrouter/free',
  },
  gemini: {
    fast: 'gemini-4-hydrogen',
    builder: 'gemini-4-hydrogen',
  },
  openai: {
    fast: 'gpt-4.1-mini',
    builder: 'gpt-4.1',
  },
  anthropic: {
    fast: 'claude-3-5-haiku-latest',
    builder: 'claude-sonnet-4-20250514',
  },
};

const LOCAL_CONFIG_PATH = resolve(REPO_ROOT, '.fanya.local.json');
const envMtimes = new Map<string, number>();
const envManagedKeys = new Set<string>();

export function loadDotEnvFiles(): void {
  let changed = false;
  for (const filename of ['.env', '.env.local']) {
    const filePath = resolve(REPO_ROOT, filename);
    if (!existsSync(filePath)) {
      if (envMtimes.has(filename)) {
        envMtimes.delete(filename);
        changed = true;
      }
      continue;
    }
    try {
      const mtime = statSync(filePath).mtimeMs;
      if (envMtimes.get(filename) !== mtime) {
        envMtimes.set(filename, mtime);
        changed = true;
      }
    } catch {
      // ignore stat errors
    }
  }

  if (!changed) return;

  // Clear previously loaded values from .env files before re-applying in order
  for (const key of envManagedKeys) {
    delete process.env[key];
  }
  envManagedKeys.clear();

  for (const filename of ['.env', '.env.local']) {
    const filePath = resolve(REPO_ROOT, filename);
    if (!existsSync(filePath)) continue;
    try {
      const raw = readFileSync(filePath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = trimmed.slice(0, eqIdx).trim();
        let value = trimmed.slice(eqIdx + 1).trim();
        if (
          (value.startsWith('"') && value.endsWith('"')) ||
          (value.startsWith("'") && value.endsWith("'"))
        ) {
          value = value.slice(1, -1);
        }
        if (key && (process.env[key] === undefined || envManagedKeys.has(key))) {
          if (value.length > 0) {
            process.env[key] = value;
            envManagedKeys.add(key);
          }
        }
      }
    } catch {
      // ignore malformed env files
    }
  }
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '••••••••';
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

async function readLocalConfigFile(): Promise<Partial<StoredLocalConfig>> {
  try {
    const raw = await readFile(LOCAL_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const providerResult = ProviderIdSchema.safeParse(parsed.provider);
    return {
      provider: providerResult.success ? providerResult.data : undefined,
      fastModel: typeof parsed.fastModel === 'string' ? parsed.fastModel : undefined,
      builderModel: typeof parsed.builderModel === 'string' ? parsed.builderModel : undefined,
      openrouterApiKey:
        typeof parsed.openrouterApiKey === 'string' ? parsed.openrouterApiKey : undefined,
      geminiApiKey: typeof parsed.geminiApiKey === 'string' ? parsed.geminiApiKey : undefined,
      openaiApiKey: typeof parsed.openaiApiKey === 'string' ? parsed.openaiApiKey : undefined,
      anthropicApiKey:
        typeof parsed.anthropicApiKey === 'string' ? parsed.anthropicApiKey : undefined,
    };
  } catch {
    return {};
  }
}

interface UserSettingsRow {
  provider: string | null;
  fast_model: string | null;
  builder_model: string | null;
  openrouter_api_key: string | null;
  gemini_api_key: string | null;
  openai_api_key: string | null;
  anthropic_api_key: string | null;
}

function resolveDefaultProvider(): ProviderId {
  const envProvider = ProviderIdSchema.safeParse(process.env.FANYA_PROVIDER);
  if (envProvider.success) return envProvider.data;
  if (process.env.OPENROUTER_API_KEY?.trim()) return 'openrouter';
  return 'gemini';
}

interface ResolvedConfigState {
  config: StoredLocalConfig;
  userKeys: Record<ProviderId, boolean>;
}

async function resolveConfigState(): Promise<ResolvedConfigState> {
  loadDotEnvFiles();

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_settings')
      .select(
        'provider, fast_model, builder_model, openrouter_api_key, gemini_api_key, openai_api_key, anthropic_api_key',
      )
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao carregar configurações da nuvem: ${error.message}`);
    }

    const row = (data as UserSettingsRow | null) ?? null;
    const rowProvider = ProviderIdSchema.safeParse(row?.provider);
    const provider: ProviderId = rowProvider.success ? rowProvider.data : resolveDefaultProvider();
    const defaults = PROVIDER_DEFAULT_MODELS[provider];

    const userOpenrouterKey = row?.openrouter_api_key?.trim() || '';
    const userGeminiKey = row?.gemini_api_key?.trim() || '';
    const userOpenaiKey = row?.openai_api_key?.trim() || '';
    const userAnthropicKey = row?.anthropic_api_key?.trim() || '';

    const openrouterApiKey = userOpenrouterKey || process.env.OPENROUTER_API_KEY?.trim() || '';
    const geminiApiKey =
      userGeminiKey ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
      process.env.GEMINI_API_KEY?.trim() ||
      '';
    const openaiApiKey = userOpenaiKey || process.env.OPENAI_API_KEY?.trim() || '';
    const anthropicApiKey = userAnthropicKey || process.env.ANTHROPIC_API_KEY?.trim() || '';

    const fastModel =
      row?.fast_model?.trim() || process.env.FANYA_FAST_MODEL?.trim() || defaults.fast;
    const builderModel =
      row?.builder_model?.trim() || process.env.FANYA_BUILDER_MODEL?.trim() || defaults.builder;

    return {
      config: {
        provider,
        fastModel,
        builderModel,
        openrouterApiKey,
        geminiApiKey,
        openaiApiKey,
        anthropicApiKey,
      },
      userKeys: {
        openrouter: Boolean(userOpenrouterKey),
        gemini: Boolean(userGeminiKey),
        openai: Boolean(userOpenaiKey),
        anthropic: Boolean(userAnthropicKey),
      },
    };
  }

  const local = await readLocalConfigFile();
  const provider: ProviderId = local.provider ?? resolveDefaultProvider();
  const defaults = PROVIDER_DEFAULT_MODELS[provider];

  const userOpenrouterKey = local.openrouterApiKey?.trim() || '';
  const userGeminiKey = local.geminiApiKey?.trim() || '';
  const userOpenaiKey = local.openaiApiKey?.trim() || '';
  const userAnthropicKey = local.anthropicApiKey?.trim() || '';

  const openrouterApiKey = userOpenrouterKey || process.env.OPENROUTER_API_KEY?.trim() || '';
  const geminiApiKey =
    userGeminiKey ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
    process.env.GEMINI_API_KEY?.trim() ||
    '';
  const openaiApiKey = userOpenaiKey || process.env.OPENAI_API_KEY?.trim() || '';
  const anthropicApiKey = userAnthropicKey || process.env.ANTHROPIC_API_KEY?.trim() || '';

  const fastModel = local.fastModel?.trim() || process.env.FANYA_FAST_MODEL?.trim() || defaults.fast;
  const builderModel =
    local.builderModel?.trim() || process.env.FANYA_BUILDER_MODEL?.trim() || defaults.builder;

  return {
    config: {
      provider,
      fastModel,
      builderModel,
      openrouterApiKey,
      geminiApiKey,
      openaiApiKey,
      anthropicApiKey,
    },
    userKeys: {
      openrouter: Boolean(userOpenrouterKey),
      gemini: Boolean(userGeminiKey),
      openai: Boolean(userOpenaiKey),
      anthropic: Boolean(userAnthropicKey),
    },
  };
}

export async function getRuntimeConfig(): Promise<StoredLocalConfig> {
  const { config } = await resolveConfigState();
  return config;
}

export function getActiveApiKey(config: StoredLocalConfig): string {
  switch (config.provider) {
    case 'openrouter':
      return config.openrouterApiKey;
    case 'gemini':
      return config.geminiApiKey;
    case 'openai':
      return config.openaiApiKey;
    case 'anthropic':
      return config.anthropicApiKey;
  }
}

export function toPublicConfigView(
  config: StoredLocalConfig,
  usingPlatformKey = false,
): AppConfigView {
  return {
    provider: config.provider,
    fastModel: config.fastModel,
    builderModel: config.builderModel,
    hasOpenrouterKey: Boolean(config.openrouterApiKey),
    hasGeminiKey: Boolean(config.geminiApiKey),
    hasOpenaiKey: Boolean(config.openaiApiKey),
    hasAnthropicKey: Boolean(config.anthropicApiKey),
    maskedOpenrouterKey:
      usingPlatformKey && config.provider === 'openrouter'
        ? ''
        : maskApiKey(config.openrouterApiKey),
    maskedGeminiKey:
      usingPlatformKey && config.provider === 'gemini'
        ? ''
        : maskApiKey(config.geminiApiKey),
    maskedOpenaiKey:
      usingPlatformKey && config.provider === 'openai'
        ? ''
        : maskApiKey(config.openaiApiKey),
    maskedAnthropicKey:
      usingPlatformKey && config.provider === 'anthropic'
        ? ''
        : maskApiKey(config.anthropicApiKey),
    activeKeyConfigured: Boolean(getActiveApiKey(config)),
    usingPlatformKey,
  };
}

export async function getPublicConfig(): Promise<AppConfigView> {
  const { config, userKeys } = await resolveConfigState();
  const usingPlatformKey = Boolean(getActiveApiKey(config)) && !userKeys[config.provider];
  const view = toPublicConfigView(config, usingPlatformKey);
  return {
    ...view,
    maskedOpenrouterKey: userKeys.openrouter ? view.maskedOpenrouterKey : '',
    maskedGeminiKey: userKeys.gemini ? view.maskedGeminiKey : '',
    maskedOpenaiKey: userKeys.openai ? view.maskedOpenaiKey : '',
    maskedAnthropicKey: userKeys.anthropic ? view.maskedAnthropicKey : '',
  };
}

export async function updateConfig(rawUpdate: AppConfigUpdate): Promise<AppConfigView> {
  const patch = AppConfigUpdateSchema.parse(rawUpdate);

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    return withWriteLock(`sb:${ctx.userId}:config`, async () => {
      loadDotEnvFiles();
      const { data: existingData, error: readError } = await ctx.supabase
        .from('user_settings')
        .select(
          'provider, fast_model, builder_model, openrouter_api_key, gemini_api_key, openai_api_key, anthropic_api_key',
        )
        .eq('user_id', ctx.userId)
        .maybeSingle();

      if (readError) {
        throw new Error(`Erro ao ler configurações do usuário: ${readError.message}`);
      }

      const existingRow = (existingData as UserSettingsRow | null) ?? null;
      const existingProviderParsed = ProviderIdSchema.safeParse(existingRow?.provider);
      const currentProvider: ProviderId = existingProviderParsed.success
        ? existingProviderParsed.data
        : resolveDefaultProvider();

      const nextProvider = patch.provider ?? currentProvider;
      const providerChanged = nextProvider !== currentProvider;
      const nextDefaults = PROVIDER_DEFAULT_MODELS[nextProvider];

      const existingFast = existingRow?.fast_model?.trim() || '';
      const existingBuilder = existingRow?.builder_model?.trim() || '';

      const nextFastModel =
        patch.fastModel?.trim() ||
        (providerChanged ? nextDefaults.fast : existingFast || nextDefaults.fast);
      const nextBuilderModel =
        patch.builderModel?.trim() ||
        (providerChanged ? nextDefaults.builder : existingBuilder || nextDefaults.builder);

      // Keep user-supplied keys separate from server central fallback keys
      const nextOpenrouterKey =
        patch.openrouterApiKey && patch.openrouterApiKey.trim().length > 0
          ? patch.openrouterApiKey.trim()
          : existingRow?.openrouter_api_key?.trim() || null;
      const nextGeminiKey =
        patch.geminiApiKey && patch.geminiApiKey.trim().length > 0
          ? patch.geminiApiKey.trim()
          : existingRow?.gemini_api_key?.trim() || null;
      const nextOpenaiKey =
        patch.openaiApiKey && patch.openaiApiKey.trim().length > 0
          ? patch.openaiApiKey.trim()
          : existingRow?.openai_api_key?.trim() || null;
      const nextAnthropicKey =
        patch.anthropicApiKey && patch.anthropicApiKey.trim().length > 0
          ? patch.anthropicApiKey.trim()
          : existingRow?.anthropic_api_key?.trim() || null;

      const { error: upsertError } = await ctx.supabase.from('user_settings').upsert(
        {
          user_id: ctx.userId,
          provider: nextProvider,
          fast_model: nextFastModel,
          builder_model: nextBuilderModel,
          openrouter_api_key: nextOpenrouterKey,
          gemini_api_key: nextGeminiKey,
          openai_api_key: nextOpenaiKey,
          anthropic_api_key: nextAnthropicKey,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id' },
      );

      if (upsertError) {
        throw new Error(`Erro ao salvar configurações do usuário: ${upsertError.message}`);
      }

      return getPublicConfig();
    });
  }

  return withWriteLock('config', async () => {
    const [current, local] = await Promise.all([getRuntimeConfig(), readLocalConfigFile()]);
    const nextProvider = patch.provider ?? current.provider;
    const providerChanged = nextProvider !== current.provider;
    const nextDefaults = PROVIDER_DEFAULT_MODELS[nextProvider];

    const next: StoredLocalConfig = {
      provider: nextProvider,
      fastModel:
        patch.fastModel?.trim() || (providerChanged ? nextDefaults.fast : current.fastModel),
      builderModel:
        patch.builderModel?.trim() ||
        (providerChanged ? nextDefaults.builder : current.builderModel),
      openrouterApiKey:
        patch.openrouterApiKey && patch.openrouterApiKey.trim().length > 0
          ? patch.openrouterApiKey.trim()
          : local.openrouterApiKey?.trim() || '',
      geminiApiKey:
        patch.geminiApiKey && patch.geminiApiKey.trim().length > 0
          ? patch.geminiApiKey.trim()
          : local.geminiApiKey?.trim() || '',
      openaiApiKey:
        patch.openaiApiKey && patch.openaiApiKey.trim().length > 0
          ? patch.openaiApiKey.trim()
          : local.openaiApiKey?.trim() || '',
      anthropicApiKey:
        patch.anthropicApiKey && patch.anthropicApiKey.trim().length > 0
          ? patch.anthropicApiKey.trim()
          : local.anthropicApiKey?.trim() || '',
    };

    await atomicWriteFile(LOCAL_CONFIG_PATH, JSON.stringify(next, null, 2) + '\n');
    return getPublicConfig();
  });
}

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
  geminiApiKey: string;
  openaiApiKey: string;
  anthropicApiKey: string;
}

export const PROVIDER_DEFAULT_MODELS: Record<ProviderId, { fast: string; builder: string }> = {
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
  gemini_api_key: string | null;
  openai_api_key: string | null;
  anthropic_api_key: string | null;
}

export async function getRuntimeConfig(): Promise<StoredLocalConfig> {
  loadDotEnvFiles();

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_settings')
      .select('provider, fast_model, builder_model, gemini_api_key, openai_api_key, anthropic_api_key')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao carregar configurações da nuvem: ${error.message}`);
    }

    const row = (data as UserSettingsRow | null) ?? null;
    const rowProvider = ProviderIdSchema.safeParse(row?.provider);
    const envProvider = ProviderIdSchema.safeParse(process.env.FANYA_PROVIDER);
    const provider: ProviderId = rowProvider.success
      ? rowProvider.data
      : envProvider.success
        ? envProvider.data
        : 'gemini';
    const defaults = PROVIDER_DEFAULT_MODELS[provider];

    const geminiApiKey =
      row?.gemini_api_key?.trim() ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim() ||
      process.env.GEMINI_API_KEY?.trim() ||
      '';
    const openaiApiKey =
      row?.openai_api_key?.trim() || process.env.OPENAI_API_KEY?.trim() || '';
    const anthropicApiKey =
      row?.anthropic_api_key?.trim() || process.env.ANTHROPIC_API_KEY?.trim() || '';

    const fastModel =
      row?.fast_model?.trim() || process.env.FANYA_FAST_MODEL?.trim() || defaults.fast;
    const builderModel =
      row?.builder_model?.trim() || process.env.FANYA_BUILDER_MODEL?.trim() || defaults.builder;

    return {
      provider,
      fastModel,
      builderModel,
      geminiApiKey,
      openaiApiKey,
      anthropicApiKey,
    };
  }

  const local = await readLocalConfigFile();

  const envProvider = ProviderIdSchema.safeParse(process.env.FANYA_PROVIDER);
  const provider: ProviderId = local.provider ?? (envProvider.success ? envProvider.data : 'gemini');
  const defaults = PROVIDER_DEFAULT_MODELS[provider];

  const geminiApiKey =
    local.geminiApiKey ||
    process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    '';
  const openaiApiKey = local.openaiApiKey || process.env.OPENAI_API_KEY || '';
  const anthropicApiKey = local.anthropicApiKey || process.env.ANTHROPIC_API_KEY || '';

  const fastModel = local.fastModel?.trim() || process.env.FANYA_FAST_MODEL?.trim() || defaults.fast;
  const builderModel =
    local.builderModel?.trim() || process.env.FANYA_BUILDER_MODEL?.trim() || defaults.builder;

  return {
    provider,
    fastModel,
    builderModel,
    geminiApiKey: geminiApiKey.trim(),
    openaiApiKey: openaiApiKey.trim(),
    anthropicApiKey: anthropicApiKey.trim(),
  };
}

export function getActiveApiKey(config: StoredLocalConfig): string {
  switch (config.provider) {
    case 'gemini':
      return config.geminiApiKey;
    case 'openai':
      return config.openaiApiKey;
    case 'anthropic':
      return config.anthropicApiKey;
  }
}

export function toPublicConfigView(config: StoredLocalConfig): AppConfigView {
  return {
    provider: config.provider,
    fastModel: config.fastModel,
    builderModel: config.builderModel,
    hasGeminiKey: Boolean(config.geminiApiKey),
    hasOpenaiKey: Boolean(config.openaiApiKey),
    hasAnthropicKey: Boolean(config.anthropicApiKey),
    maskedGeminiKey: maskApiKey(config.geminiApiKey),
    maskedOpenaiKey: maskApiKey(config.openaiApiKey),
    maskedAnthropicKey: maskApiKey(config.anthropicApiKey),
    activeKeyConfigured: Boolean(getActiveApiKey(config)),
  };
}

export async function getPublicConfig(): Promise<AppConfigView> {
  const runtime = await getRuntimeConfig();
  return toPublicConfigView(runtime);
}

export async function updateConfig(rawUpdate: AppConfigUpdate): Promise<AppConfigView> {
  const patch = AppConfigUpdateSchema.parse(rawUpdate);

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    return withWriteLock(`sb:${ctx.userId}:config`, async () => {
      loadDotEnvFiles();
      const { data: existingData, error: readError } = await ctx.supabase
        .from('user_settings')
        .select('provider, fast_model, builder_model, gemini_api_key, openai_api_key, anthropic_api_key')
        .eq('user_id', ctx.userId)
        .maybeSingle();

      if (readError) {
        throw new Error(`Erro ao ler configurações do usuário: ${readError.message}`);
      }

      const existingRow = (existingData as UserSettingsRow | null) ?? null;
      const existingProviderParsed = ProviderIdSchema.safeParse(existingRow?.provider);
      const envProvider = ProviderIdSchema.safeParse(process.env.FANYA_PROVIDER);
      const currentProvider: ProviderId = existingProviderParsed.success
        ? existingProviderParsed.data
        : envProvider.success
          ? envProvider.data
          : 'gemini';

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
    const current = await getRuntimeConfig();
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
      geminiApiKey:
        patch.geminiApiKey && patch.geminiApiKey.trim().length > 0
          ? patch.geminiApiKey.trim()
          : current.geminiApiKey,
      openaiApiKey:
        patch.openaiApiKey && patch.openaiApiKey.trim().length > 0
          ? patch.openaiApiKey.trim()
          : current.openaiApiKey,
      anthropicApiKey:
        patch.anthropicApiKey && patch.anthropicApiKey.trim().length > 0
          ? patch.anthropicApiKey.trim()
          : current.anthropicApiKey,
    };

    await atomicWriteFile(LOCAL_CONFIG_PATH, JSON.stringify(next, null, 2) + '\n');
    return toPublicConfigView(next);
  });
}

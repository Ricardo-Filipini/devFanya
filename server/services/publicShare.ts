import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  type AppManifest,
  AppManifestSchema,
  type AppShareState,
  type OkfConcept,
  type OkfFolder,
  OkfFolderSchema,
  type PublicProfileSettings,
  PublicProfileSettingsSchema,
  type PublicProfileUpdate,
  PublicProfileUpdateSchema,
} from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import { normalizeTextForSearch, tokenizeQuery } from './decision.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toPosixPath,
  toSafeSlug,
  withWriteLock,
} from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { instanceStore } from './instanceStore.js';
import { modelFactory } from './modelFactory.js';
import { buildAppSrcdoc } from './sandboxRuntime.js';
import {
  getRequestAuthContext,
  getSupabaseAnonClient,
  isSupabaseCloudMode,
  shouldUseCloudStorage,
} from './supabaseContext.js';

export class PublicShareError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = 'PublicShareError';
  }
}

// ============================================================================
// Rate Limiter (20 req/min per IP for Public Agent Chat)
// ============================================================================

const PUBLIC_CHAT_RATE_MAX = 20;
const PUBLIC_CHAT_RATE_WINDOW_MS = 60_000;
const publicChatRateBuckets = new Map<string, number[]>();

function checkPublicChatRateLimit(clientIp: string): void {
  const key = clientIp.trim() || 'unknown';
  const now = Date.now();
  const cutoff = now - PUBLIC_CHAT_RATE_WINDOW_MS;

  if (publicChatRateBuckets.size > 2000) {
    for (const [ip, timestamps] of publicChatRateBuckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        publicChatRateBuckets.delete(ip);
      } else {
        publicChatRateBuckets.set(ip, active);
      }
    }
  }

  const recent = (publicChatRateBuckets.get(key) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= PUBLIC_CHAT_RATE_MAX) {
    publicChatRateBuckets.set(key, recent);
    throw new PublicShareError(
      'Muitas perguntas em sequência. Aguarde um minuto e tente novamente.',
      429,
    );
  }

  recent.push(now);
  publicChatRateBuckets.set(key, recent);
}

// ============================================================================
// 1. Public Agent (/u/:handle)
// ============================================================================

const RESERVED_HANDLES = new Set(['me', 'api', 'admin', 'root', 'system', 'null', 'undefined']);
const LOCAL_PUBLIC_PROFILE_REL = 'personal/.staging/public-profile.json';

function normalizeHandle(rawHandle: string): string {
  return rawHandle.trim().replace(/^@+/, '').toLowerCase();
}

const DEFAULT_PUBLIC_PROFILE: PublicProfileSettings = {
  handle: '',
  displayName: '',
  bio: '',
  publicAgentEnabled: false,
};

async function readLocalPublicProfile(): Promise<PublicProfileSettings> {
  await harnessStorage.ensureWorkspaceBootstrap();
  try {
    const raw = await readFile(resolveSafeWorkspacePath(LOCAL_PUBLIC_PROFILE_REL), 'utf8');
    const parsed = PublicProfileSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { ...DEFAULT_PUBLIC_PROFILE };
  } catch {
    return { ...DEFAULT_PUBLIC_PROFILE };
  }
}

export async function getMyPublicProfile(): Promise<PublicProfileSettings> {
  if (isSupabaseCloudMode()) {
    const ctx = getRequestAuthContext();
    if (!ctx) {
      throw new PublicShareError('Autenticação necessária para acessar seu perfil público.', 401);
    }

    const { data, error } = await ctx.supabase
      .from('profiles')
      .select('handle, display_name, bio, public_agent_enabled')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new PublicShareError(`Erro ao carregar perfil público: ${error.message}`, 500);
    }

    if (!data) {
      return { ...DEFAULT_PUBLIC_PROFILE };
    }

    return {
      handle: typeof data.handle === 'string' ? data.handle : '',
      displayName: typeof data.display_name === 'string' ? data.display_name : '',
      bio: typeof data.bio === 'string' ? data.bio : '',
      publicAgentEnabled: Boolean(data.public_agent_enabled),
    };
  }

  return readLocalPublicProfile();
}

export async function updateMyPublicProfile(
  rawPatch: PublicProfileUpdate | Record<string, unknown>,
): Promise<PublicProfileSettings> {
  const normalizedInput =
    rawPatch && typeof rawPatch === 'object'
      ? {
          ...rawPatch,
          handle:
            typeof rawPatch.handle === 'string'
              ? normalizeHandle(rawPatch.handle)
              : rawPatch.handle,
        }
      : rawPatch;

  const parsed = PublicProfileUpdateSchema.safeParse(normalizedInput);
  if (!parsed.success) {
    const msg =
      parsed.error.issues[0]?.message ||
      'Dados inválidos para atualizar o perfil do agente público.';
    throw new PublicShareError(msg, 400);
  }

  const handle = parsed.data.handle;
  if (RESERVED_HANDLES.has(handle)) {
    throw new PublicShareError(
      `O identificador "@${handle}" é reservado pelo sistema. Escolha outro @handle.`,
      400,
    );
  }

  const nextProfile: PublicProfileSettings = {
    handle,
    displayName: (parsed.data.displayName ?? '').trim(),
    bio: (parsed.data.bio ?? '').trim(),
    publicAgentEnabled: parsed.data.publicAgentEnabled,
  };

  if (isSupabaseCloudMode()) {
    const ctx = getRequestAuthContext();
    if (!ctx) {
      throw new PublicShareError('Autenticação necessária para salvar seu perfil público.', 401);
    }

    const { error } = await ctx.supabase.from('profiles').upsert(
      {
        user_id: ctx.userId,
        handle: nextProfile.handle,
        display_name: nextProfile.displayName,
        bio: nextProfile.bio,
        public_agent_enabled: nextProfile.publicAgentEnabled,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );

    if (error) {
      if (error.code === '23505' || /duplicate|unique/i.test(error.message)) {
        throw new PublicShareError(
          `O @handle "${nextProfile.handle}" já está em uso por outra conta. Escolha outro identificador.`,
          409,
        );
      }
      throw new PublicShareError(`Não foi possível salvar seu perfil público: ${error.message}`, 500);
    }

    return nextProfile;
  }

  await harnessStorage.ensureWorkspaceBootstrap();
  await withWriteLock('staging:public-profile', async () => {
    await atomicWriteFile(
      resolveSafeWorkspacePath(LOCAL_PUBLIC_PROFILE_REL),
      JSON.stringify(nextProfile, null, 2) + '\n',
    );
  });

  return nextProfile;
}

export async function getPublicAgentByHandle(rawHandle: string): Promise<{
  profile: PublicProfileSettings;
  concepts: OkfConcept[];
}> {
  const handle = normalizeHandle(rawHandle);
  if (!handle) {
    throw new PublicShareError('Informe um @handle válido.', 400);
  }

  if (isSupabaseCloudMode()) {
    const anon = getSupabaseAnonClient();
    const { data: profileRow, error: profileErr } = await anon
      .from('profiles')
      .select('user_id, handle, display_name, bio, public_agent_enabled')
      .eq('handle', handle)
      .eq('public_agent_enabled', true)
      .maybeSingle();

    if (profileErr) {
      throw new PublicShareError('Erro ao consultar perfil público.', 500);
    }

    if (!profileRow) {
      throw new PublicShareError('Agente público não encontrado ou desativado.', 404);
    }

    // NEVER read okf_private_nodes here — strictly okf_public_nodes only.
    const { data: nodeRows, error: nodesErr } = await anon
      .from('okf_public_nodes')
      .select('folder, node_id, title, tags, summary, body, source, updated_at')
      .eq('user_id', profileRow.user_id)
      .order('folder', { ascending: true })
      .order('node_id', { ascending: true });

    if (nodesErr) {
      throw new PublicShareError('Erro ao carregar memória pública.', 500);
    }

    const concepts: OkfConcept[] = (nodeRows ?? []).map((row) => {
      const folderParsed = OkfFolderSchema.safeParse(row.folder);
      const folder: OkfFolder = folderParsed.success ? folderParsed.data : 'perfil';
      const id = String(row.node_id || 'nota');
      return {
        id,
        title: typeof row.title === 'string' && row.title ? row.title : id,
        folder,
        tags: Array.isArray(row.tags) ? row.tags.map((t) => String(t)) : [],
        summary: typeof row.summary === 'string' ? row.summary : '',
        body: typeof row.body === 'string' ? row.body : '',
        source: typeof row.source === 'string' ? row.source : 'public-scope',
        editedByUser: true,
        updatedAt:
          typeof row.updated_at === 'string' ? row.updated_at : new Date().toISOString(),
        path: `personal/public/okf/${folder}/${id}.md`,
        scope: 'public',
      };
    });

    return {
      profile: {
        handle: String(profileRow.handle),
        displayName:
          typeof profileRow.display_name === 'string' ? profileRow.display_name : '',
        bio: typeof profileRow.bio === 'string' ? profileRow.bio : '',
        publicAgentEnabled: true,
      },
      concepts,
    };
  }

  const profile = await readLocalPublicProfile();
  if (!profile.publicAgentEnabled || normalizeHandle(profile.handle) !== handle) {
    throw new PublicShareError('Agente público não encontrado ou desativado.', 404);
  }

  // Strictly 'public' scope — never 'private'.
  const concepts = await harnessStorage.listConcepts('public');
  return { profile, concepts };
}

function selectRelevantPublicConcepts(
  concepts: OkfConcept[],
  question: string,
  maxChars = 6000,
): OkfConcept[] {
  if (concepts.length === 0) return [];

  const tokens = tokenizeQuery(question);
  const scored = concepts.map((concept) => {
    if (tokens.length === 0) {
      return { concept, score: 1 };
    }

    const folderNorm = normalizeTextForSearch(concept.folder);
    const titleNorm = normalizeTextForSearch(concept.title);
    const summaryNorm = normalizeTextForSearch(concept.summary);
    const bodyNorm = normalizeTextForSearch(concept.body);
    const tagsNorm = concept.tags.map((t) => normalizeTextForSearch(t));

    let score = 0;
    for (const token of tokens) {
      if (folderNorm.includes(token)) score += 3;
      if (tagsNorm.some((tag) => tag === token || tag.includes(token))) score += 5;
      if (titleNorm.includes(token)) score += 4;
      if (summaryNorm.includes(token)) score += 2;
      if (bodyNorm.includes(token)) score += 1;
    }
    return { concept, score };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return b.concept.updatedAt.localeCompare(a.concept.updatedAt);
  });

  const matched = scored.filter((item) => item.score > 0).map((item) => item.concept);
  const pool = matched.length > 0 ? matched : scored.slice(0, 6).map((item) => item.concept);

  const selected: OkfConcept[] = [];
  let usedChars = 0;
  for (const concept of pool) {
    const entryLen = concept.title.length + concept.summary.length + concept.body.length + 64;
    if (selected.length > 0 && usedChars + entryLen > maxChars) {
      break;
    }
    selected.push(concept);
    usedChars += entryLen;
  }

  return selected;
}

export async function askPublicAgent(
  rawHandle: string,
  question: string,
  clientIp: string,
): Promise<{ answer: string; consultedTitles: string[] }> {
  checkPublicChatRateLimit(clientIp);

  const cleanQuestion = question.trim();
  if (!cleanQuestion) {
    throw new PublicShareError('Escreva uma pergunta para o agente público.', 400);
  }
  if (cleanQuestion.length > 2000) {
    throw new PublicShareError('A pergunta deve ter no máximo 2000 caracteres.', 400);
  }

  const { profile, concepts } = await getPublicAgentByHandle(rawHandle);
  const selectedConcepts = selectRelevantPublicConcepts(concepts, cleanQuestion, 6000);

  const config = await getRuntimeConfig();
  if (!getActiveApiKey(config)) {
    throw new PublicShareError(
      'Agente público temporariamente indisponível: chave de IA não configurada no servidor.',
      503,
    );
  }

  const contextBlock =
    selectedConcepts.length > 0
      ? selectedConcepts
          .map((c) => {
            const tags = c.tags.length > 0 ? ` [${c.tags.join(', ')}]` : '';
            const summary = c.summary ? `\nResumo: ${c.summary}` : '';
            return `### ${c.title} (${c.folder})${tags}${summary}\n${c.body.slice(0, 1500)}`;
          })
          .join('\n\n')
      : '(Nenhuma nota pública publicada ainda.)';

  const displayName = profile.displayName || `@${profile.handle}`;
  const systemPrompt = [
    `Você é o Agente Público de ${displayName} (@${profile.handle}) na plataforma FANYA.`,
    profile.bio ? `Bio pública: ${profile.bio}` : '',
    'Regras obrigatórias:',
    '- Responda em português do Brasil de forma clara, educada, objetiva e profissional.',
    '- Baseie sua resposta EXCLUSIVAMENTE no perfil público e nas notas públicas fornecidas.',
    '- Nunca invente dados pessoais, telefones, e-mails, valores ou informações privadas que não estejam explicitamente nas notas públicas.',
    '- Se as notas públicas não trouxerem resposta para a pergunta, diga educadamente que essa informação não está publicada no perfil público.',
  ]
    .filter(Boolean)
    .join('\n');

  const prompt = [
    `=== CONHECIMENTO PÚBLICO DISPONÍVEL ===`,
    contextBlock,
    '',
    `=== PERGUNTA DO VISITANTE ===`,
    cleanQuestion,
  ].join('\n');

  const answer = await modelFactory.generatePlainText({
    role: 'fast',
    system: systemPrompt,
    prompt,
    temperature: 0.4,
  });

  return {
    answer: answer.trim(),
    consultedTitles: selectedConcepts.map((c) => c.title),
  };
}

// ============================================================================
// 2. App Sharing & Clean Fork (/s/:slug)
// ============================================================================

interface LocalShareRecord {
  appId: string;
  shareSlug: string;
  isShared: boolean;
  updatedAt: string;
}

const LOCAL_SHARED_APPS_INDEX_REL = 'personal/.staging/shared-apps.json';

function localAppShareRel(appId: string): string {
  const safeAppId = toSafeSlug(appId, 'app');
  return `apps/${safeAppId}/share.json`;
}

function generateShareSlug(appId: string): string {
  const base = toSafeSlug(appId, 'app').slice(0, 48);
  const hex = randomBytes(2).toString('hex');
  return `${base}-${hex}`;
}

async function readLocalShareFile(appId: string): Promise<LocalShareRecord | null> {
  try {
    const raw = await readFile(resolveSafeWorkspacePath(localAppShareRel(appId)), 'utf8');
    const parsed = JSON.parse(raw) as Partial<LocalShareRecord>;
    if (typeof parsed.shareSlug === 'string' && typeof parsed.isShared === 'boolean') {
      return {
        appId: toSafeSlug(parsed.appId || appId, 'app'),
        shareSlug: parsed.shareSlug,
        isShared: parsed.isShared,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function readLocalSharedIndex(): Promise<LocalShareRecord[]> {
  await harnessStorage.ensureWorkspaceBootstrap();
  try {
    const raw = await readFile(resolveSafeWorkspacePath(LOCAL_SHARED_APPS_INDEX_REL), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LocalShareRecord =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as LocalShareRecord).appId === 'string' &&
        typeof (item as LocalShareRecord).shareSlug === 'string' &&
        typeof (item as LocalShareRecord).isShared === 'boolean',
    );
  } catch {
    return [];
  }
}

export async function getAppShareState(appId: string): Promise<AppShareState> {
  const safeAppId = toSafeSlug(appId, 'app');

  if (isSupabaseCloudMode()) {
    const ctx = getRequestAuthContext();
    if (!ctx) {
      throw new PublicShareError('Autenticação necessária para consultar compartilhamento.', 401);
    }

    const { data, error } = await ctx.supabase
      .from('apps')
      .select('app_id, is_shared, share_slug')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .maybeSingle();

    if (error) {
      throw new PublicShareError(`Erro ao consultar compartilhamento: ${error.message}`, 500);
    }
    if (!data) {
      throw new PublicShareError(`App "${safeAppId}" não encontrado.`, 404);
    }

    return {
      appId: safeAppId,
      isShared: Boolean(data.is_shared),
      shareSlug: typeof data.share_slug === 'string' && data.share_slug ? data.share_slug : undefined,
    };
  }

  const manifest = await harnessStorage.readAppManifest(safeAppId, 'draft');
  if (!manifest) {
    throw new PublicShareError(`App "${safeAppId}" não encontrado.`, 404);
  }

  const record = await readLocalShareFile(safeAppId);
  return {
    appId: safeAppId,
    isShared: Boolean(record?.isShared),
    shareSlug: record?.shareSlug,
  };
}

export async function setAppShareState(appId: string, isShared: boolean): Promise<AppShareState> {
  const safeAppId = toSafeSlug(appId, 'app');

  if (isSupabaseCloudMode()) {
    const ctx = getRequestAuthContext();
    if (!ctx) {
      throw new PublicShareError('Autenticação necessária para alterar compartilhamento.', 401);
    }

    const { data: existing, error: fetchErr } = await ctx.supabase
      .from('apps')
      .select('app_id, share_slug, is_shared')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .maybeSingle();

    if (fetchErr) {
      throw new PublicShareError(`Erro ao carregar app: ${fetchErr.message}`, 500);
    }
    if (!existing) {
      throw new PublicShareError(`App "${safeAppId}" não encontrado.`, 404);
    }

    const existingSlug =
      typeof existing.share_slug === 'string' && existing.share_slug.trim()
        ? existing.share_slug.trim()
        : null;

    let finalSlug = existingSlug;
    for (let attempt = 0; attempt < 4; attempt++) {
      const candidateSlug = finalSlug ?? generateShareSlug(safeAppId);
      const { error: updateErr } = await ctx.supabase
        .from('apps')
        .update({
          is_shared: isShared,
          share_slug: candidateSlug,
          updated_at: new Date().toISOString(),
        })
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId);

      if (!updateErr) {
        return {
          appId: safeAppId,
          isShared,
          shareSlug: candidateSlug,
        };
      }

      if (
        (updateErr.code === '23505' || /duplicate|unique/i.test(updateErr.message)) &&
        !existingSlug
      ) {
        finalSlug = null;
        continue;
      }

      throw new PublicShareError(
        `Erro ao atualizar compartilhamento do app: ${updateErr.message}`,
        500,
      );
    }

    throw new PublicShareError('Não foi possível gerar um link único para o app.', 500);
  }

  const manifest = await harnessStorage.readAppManifest(safeAppId, 'draft');
  if (!manifest) {
    throw new PublicShareError(`App "${safeAppId}" não encontrado.`, 404);
  }

  return withWriteLock('staging:shared-apps', async () => {
    const current = await readLocalShareFile(safeAppId);
    const index = await readLocalSharedIndex();
    const usedSlugs = new Set(
      index.filter((entry) => entry.appId !== safeAppId).map((entry) => entry.shareSlug),
    );

    let shareSlug = current?.shareSlug || generateShareSlug(safeAppId);
    while (usedSlugs.has(shareSlug)) {
      shareSlug = generateShareSlug(safeAppId);
    }

    const nextRecord: LocalShareRecord = {
      appId: safeAppId,
      shareSlug,
      isShared,
      updatedAt: new Date().toISOString(),
    };

    await atomicWriteFile(
      resolveSafeWorkspacePath(localAppShareRel(safeAppId)),
      JSON.stringify(nextRecord, null, 2) + '\n',
    );

    const nextIndex = [
      nextRecord,
      ...index.filter((entry) => entry.appId !== safeAppId),
    ];
    await atomicWriteFile(
      resolveSafeWorkspacePath(LOCAL_SHARED_APPS_INDEX_REL),
      JSON.stringify(nextIndex, null, 2) + '\n',
    );

    return {
      appId: safeAppId,
      isShared,
      shareSlug,
    };
  });
}

export interface SharedAppPublicPayload {
  app: {
    id: string;
    name: string;
    description: string;
    collections: AppManifest['collections'];
    requestedPersonalScopes: AppManifest['requestedPersonalScopes'];
    shareSlug: string;
    createdAt: string;
    updatedAt: string;
  };
  agentMd: string;
  srcdoc: string;
  sessionToken: string;
}

export async function getSharedAppPublic(rawSlug: string): Promise<SharedAppPublicPayload> {
  const cleanSlug = toSafeSlug(rawSlug, '');
  if (!cleanSlug) {
    throw new PublicShareError('Link de aplicativo inválido.', 400);
  }

  let manifest: AppManifest | null = null;
  let stylesCss = '';
  let appJs = '';
  let agentMd = '';

  if (isSupabaseCloudMode()) {
    const anon = getSupabaseAnonClient();
    const { data: appRow, error: appErr } = await anon
      .from('apps')
      .select('user_id, app_id, manifest, share_slug, is_shared')
      .eq('share_slug', cleanSlug)
      .eq('is_shared', true)
      .maybeSingle();

    if (appErr) {
      throw new PublicShareError('Erro ao carregar aplicativo compartilhado.', 500);
    }
    if (!appRow) {
      throw new PublicShareError(
        'Aplicativo compartilhado não encontrado ou compartilhamento desativado.',
        404,
      );
    }

    // Strictly read ONLY draft package files — ZERO access to instance_documents!
    const { data: files, error: filesErr } = await anon
      .from('app_files')
      .select('rel_path, content')
      .eq('user_id', appRow.user_id)
      .eq('app_id', appRow.app_id)
      .eq('area', 'draft')
      .in('rel_path', ['manifest.json', 'ui/styles.css', 'ui/app.js', 'agent.md']);

    if (filesErr) {
      throw new PublicShareError('Erro ao carregar arquivos do aplicativo compartilhado.', 500);
    }

    const fileMap = new Map<string, string>();
    for (const f of files ?? []) {
      if (typeof f.rel_path === 'string' && typeof f.content === 'string') {
        fileMap.set(toPosixPath(f.rel_path), f.content);
      }
    }

    const rawManifestJson = fileMap.get('manifest.json');
    if (rawManifestJson) {
      try {
        const parsed = AppManifestSchema.safeParse(JSON.parse(rawManifestJson));
        if (parsed.success) manifest = parsed.data;
      } catch {
        // fallback to apps.manifest column below
      }
    }
    if (!manifest && appRow.manifest) {
      const parsed = AppManifestSchema.safeParse(appRow.manifest);
      if (parsed.success) manifest = parsed.data;
    }

    stylesCss = fileMap.get('ui/styles.css') ?? '';
    appJs = fileMap.get('ui/app.js') ?? '';
    agentMd = fileMap.get('agent.md') ?? '';
  } else {
    const index = await readLocalSharedIndex();
    const entry = index.find((item) => item.shareSlug === cleanSlug && item.isShared);
    if (!entry) {
      throw new PublicShareError(
        'Aplicativo compartilhado não encontrado ou compartilhamento desativado.',
        404,
      );
    }

    const perApp = await readLocalShareFile(entry.appId);
    if (perApp && (!perApp.isShared || perApp.shareSlug !== cleanSlug)) {
      throw new PublicShareError(
        'Aplicativo compartilhado não encontrado ou compartilhamento desativado.',
        404,
      );
    }

    // Strictly read ONLY draft package files — ZERO access to instances/<id>-default/collections.json!
    const [loadedManifest, loadedCss, loadedJs, loadedAgentMd] = await Promise.all([
      harnessStorage.readAppManifest(entry.appId, 'draft'),
      harnessStorage.readAppFile(entry.appId, 'ui/styles.css', 'draft'),
      harnessStorage.readAppFile(entry.appId, 'ui/app.js', 'draft'),
      harnessStorage.readAppFile(entry.appId, 'agent.md', 'draft'),
    ]);

    manifest = loadedManifest;
    stylesCss = loadedCss ?? '';
    appJs = loadedJs ?? '';
    agentMd = loadedAgentMd ?? '';
  }

  if (!manifest || !appJs.trim()) {
    throw new PublicShareError('Pacote do aplicativo compartilhado está incompleto.', 404);
  }

  // Ephemeral demo token (never registered in backend sessionTokens)
  const ephemeralToken = randomBytes(24).toString('hex');
  const srcdoc = buildAppSrcdoc({
    appId: manifest.id,
    sessionToken: ephemeralToken,
    stylesCss,
    appJs,
    title: manifest.name,
  });

  return {
    app: {
      id: manifest.id,
      name: manifest.name,
      description: manifest.description,
      collections: manifest.collections,
      requestedPersonalScopes: manifest.requestedPersonalScopes,
      shareSlug: cleanSlug,
      createdAt: manifest.createdAt,
      updatedAt: manifest.updatedAt,
    },
    agentMd,
    srcdoc,
    sessionToken: ephemeralToken,
  };
}

function isForkablePackagePath(relPath: string): boolean {
  const clean = toPosixPath(relPath);
  return (
    clean === 'agent.md' ||
    clean.startsWith('ui/') ||
    clean.startsWith('skills/') ||
    clean.startsWith('okf/')
  );
}

async function allocateUniqueForkAppId(baseId: string): Promise<string> {
  const baseSlug = toSafeSlug(baseId, 'app-fork');
  const existing = await harnessStorage.listApps();
  const existingIds = new Set(existing.map((a) => a.id));

  if (!existingIds.has(baseSlug)) {
    return baseSlug;
  }

  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${baseSlug}-${i}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }

  return `${baseSlug}-${Date.now().toString(36)}`;
}

export async function forkSharedApp(rawSlug: string): Promise<{ appId: string; name: string }> {
  const cleanSlug = toSafeSlug(rawSlug, '');
  if (!cleanSlug) {
    throw new PublicShareError('Link de aplicativo inválido.', 400);
  }

  if (isSupabaseCloudMode() && !getRequestAuthContext()) {
    throw new PublicShareError('Faça login para copiar este aplicativo para a sua conta.', 401);
  }

  let sourceManifest: AppManifest | null = null;
  const packageFiles: Array<[string, string]> = [];

  if (isSupabaseCloudMode()) {
    const anon = getSupabaseAnonClient();
    const { data: appRow, error: appErr } = await anon
      .from('apps')
      .select('user_id, app_id, manifest, share_slug, is_shared')
      .eq('share_slug', cleanSlug)
      .eq('is_shared', true)
      .maybeSingle();

    if (appErr) {
      throw new PublicShareError('Erro ao carregar aplicativo compartilhado.', 500);
    }
    if (!appRow) {
      throw new PublicShareError(
        'Aplicativo compartilhado não encontrado ou compartilhamento desativado.',
        404,
      );
    }

    const { data: files, error: filesErr } = await anon
      .from('app_files')
      .select('rel_path, content')
      .eq('user_id', appRow.user_id)
      .eq('app_id', appRow.app_id)
      .eq('area', 'draft');

    if (filesErr) {
      throw new PublicShareError('Erro ao copiar arquivos do aplicativo.', 500);
    }

    for (const f of files ?? []) {
      if (typeof f.rel_path !== 'string' || typeof f.content !== 'string') continue;
      const rel = toPosixPath(f.rel_path);
      if (rel === 'manifest.json') {
        try {
          const parsed = AppManifestSchema.safeParse(JSON.parse(f.content));
          if (parsed.success) sourceManifest = parsed.data;
        } catch {
          // ignore malformed JSON
        }
      } else if (isForkablePackagePath(rel)) {
        packageFiles.push([rel, f.content]);
      }
    }

    if (!sourceManifest && appRow.manifest) {
      const parsed = AppManifestSchema.safeParse(appRow.manifest);
      if (parsed.success) sourceManifest = parsed.data;
    }
  } else {
    const index = await readLocalSharedIndex();
    const entry = index.find((item) => item.shareSlug === cleanSlug && item.isShared);
    if (!entry) {
      throw new PublicShareError(
        'Aplicativo compartilhado não encontrado ou compartilhamento desativado.',
        404,
      );
    }

    sourceManifest = await harnessStorage.readAppManifest(entry.appId, 'draft');
    const prefix = `apps/${toSafeSlug(entry.appId, 'app')}/draft/`;
    const entries = await harnessStorage.listAppFiles(entry.appId, 'draft');
    for (const fileEntry of entries) {
      const rel = fileEntry.path.startsWith(prefix)
        ? fileEntry.path.slice(prefix.length)
        : fileEntry.path;
      if (!isForkablePackagePath(rel)) continue;
      const content = await harnessStorage.readAppFile(entry.appId, rel, 'draft');
      if (content !== null) {
        packageFiles.push([rel, content]);
      }
    }
  }

  if (!sourceManifest) {
    throw new PublicShareError('Manifesto do aplicativo compartilhado não encontrado.', 404);
  }

  const newAppId = await allocateUniqueForkAppId(sourceManifest.id);
  const now = new Date().toISOString();

  const newManifest: AppManifest = {
    ...sourceManifest,
    id: newAppId,
    createdAt: now,
    updatedAt: now,
  };

  // Persist draft/
  await harnessStorage.writeAppManifest(newAppId, newManifest, 'draft');
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(newAppId, relPath, content, 'draft');
  }

  // Persist revisions/rev-001/
  const revArea = { revisionId: 'rev-001' } as const;
  await harnessStorage.writeAppManifest(newAppId, newManifest, revArea);
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(newAppId, relPath, content, revArea);
  }

  await harnessStorage.writeRevisionSummary(newAppId, {
    id: 'rev-001',
    createdAt: now,
    summary: `Copiado (fork) de "${sourceManifest.name}".`,
    changes: {
      screen: ['Interface copiada a partir do aplicativo compartilhado.'],
      data: newManifest.collections.map(
        (col) => `Coleção "${col.label}" (${col.name}) inicializada vazia.`,
      ),
      rules: [
        newManifest.requestedPersonalScopes.length > 0
          ? `Escopos solicitados: ${newManifest.requestedPersonalScopes.join(', ')}.`
          : 'Sem leitura da memória pessoal (isolado).',
      ],
    },
  });

  await harnessStorage.writeActiveState(newAppId, {
    activeRevisionId: 'rev-001',
    updatedAt: now,
  });

  // 100% empty instance — zero author records copied
  await instanceStore.seedIfEmpty(newAppId, {});

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    await ctx.supabase
      .from('apps')
      .update({ forked_from_slug: cleanSlug })
      .eq('user_id', ctx.userId)
      .eq('app_id', newAppId);
  } else {
    await atomicWriteFile(
      resolveSafeWorkspacePath(`apps/${newAppId}/fork.json`),
      JSON.stringify({ forkedFromSlug: cleanSlug, forkedAt: now }, null, 2) + '\n',
    );
  }

  return {
    appId: newAppId,
    name: newManifest.name,
  };
}

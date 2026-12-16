import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type {
  AppSummary,
  ChatAction,
  ChatActionType,
  ChatMessage,
  ChatState,
  GitHubConnectorStatus,
  GoogleConnectorStatus,
  McpCatalogItem,
  OkfFolder,
  PersonalHarnessSnapshot,
  ResearchFinding,
} from '../../shared/contracts.js';
import {
  ChatActionSchema,
  ChatActionTypeSchema,
  ChatMessageSchema,
  OkfFolderSchema,
} from '../../shared/contracts.js';
import { generateApp } from './appGenerator.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import { selectContext } from './decision.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toSafeSlug,
  withWriteLock,
} from './fsUtils.js';
import { getGitHubConnectorStatus } from './githubConnector.js';
import { getGoogleConnectorStatus, syncGoogleWorkspace } from './googleConnector.js';
import { harnessStorage } from './harnessStorage.js';
import { refreshContextualInterviewQuestions } from './interviewQuestions.js';
import { listMcpCatalog } from './mcpCatalog.js';
import { modelFactory } from './modelFactory.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';
import { readPersonalStagingSlot, writePersonalStagingSlot } from './supabaseHarnessStorage.js';
import { listResearchFindings, startWebResearchRun } from './webResearch.js';

// ============================================================================
// Errors & Constants
// ============================================================================

export class PersonalChatError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 502 = 400,
  ) {
    super(message);
    this.name = 'PersonalChatError';
  }
}

const CHAT_REL_PATH = 'personal/.staging/chat.json';
const CHAT_LOCK_SCOPE = 'personal-chat';
const MAX_MESSAGES_STORED = 120;
const CHAT_HISTORY_CONTEXT_LIMIT = 8;
const LLM_TIMEOUT_MS = 55_000;

const VALID_SECTIONS = new Set([
  'import',
  'connectors',
  'research',
  'private',
  'graph',
  'skills',
  'public',
  'ideas',
]);

// ============================================================================
// Stored Schema & Flat Cross-Provider LLM Output Schema
// ============================================================================

const StoredChatFileSchema = z.object({
  messages: z.array(ChatMessageSchema).default([]),
  proactiveActions: z.array(ChatActionSchema).default([]),
  dismissedProactiveIds: z.array(z.string()).default([]),
  updatedAt: z.string().default(() => new Date().toISOString()),
});

type StoredChatFile = z.infer<typeof StoredChatFileSchema>;

// Shallow, cross-provider Zod schema (NO z.record, NO unions, NO optional fields)
const LlmSuggestedActionSchema = z.object({
  type: ChatActionTypeSchema,
  label: z.string(),
  description: z.string(),
  payloadJson: z.string(),
});

const PersonalChatLlmOutputSchema = z.object({
  reply: z.string(),
  suggestedActions: z.array(LlmSuggestedActionSchema),
});

// ============================================================================
// Storage Helpers
// ============================================================================

function getChatLockScope(): string {
  const ctx = getRequestAuthContext();
  return ctx ? `sb:${ctx.userId}:${CHAT_LOCK_SCOPE}` : CHAT_LOCK_SCOPE;
}

function getChatAbsPath(): string {
  return resolveSafeWorkspacePath(CHAT_REL_PATH);
}

function createEmptyStoredChat(): StoredChatFile {
  return {
    messages: [],
    proactiveActions: [],
    dismissedProactiveIds: [],
    updatedAt: new Date().toISOString(),
  };
}

async function readStoredChatUnlocked(): Promise<StoredChatFile> {
  if (shouldUseCloudStorage()) {
    const { payload } = await readPersonalStagingSlot<unknown>('chat');
    const parsed = StoredChatFileSchema.safeParse(payload);
    return parsed.success ? parsed.data : createEmptyStoredChat();
  }

  await harnessStorage.ensureWorkspaceBootstrap();
  try {
    const raw = await readFile(getChatAbsPath(), 'utf8');
    const parsed = StoredChatFileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) {
      return parsed.data;
    }
    return createEmptyStoredChat();
  } catch {
    return createEmptyStoredChat();
  }
}

async function writeStoredChatUnlocked(data: StoredChatFile): Promise<StoredChatFile> {
  const normalized: StoredChatFile = {
    messages: data.messages.slice(-MAX_MESSAGES_STORED),
    proactiveActions: data.proactiveActions.slice(0, 24),
    dismissedProactiveIds: [...new Set(data.dismissedProactiveIds)].slice(-40),
    updatedAt: new Date().toISOString(),
  };
  if (shouldUseCloudStorage()) {
    await writePersonalStagingSlot('chat', normalized);
    return normalized;
  }
  await atomicWriteFile(getChatAbsPath(), `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

// ============================================================================
// Payload & Timeout Helpers
// ============================================================================

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function normalizeActionPayloadJson(type: ChatActionType, rawPayloadJson: string): string {
  const obj = parseJsonObjectSafe(rawPayloadJson);

  switch (type) {
    case 'save_memory': {
      const folderParsed = OkfFolderSchema.safeParse(obj.folder);
      const folder: OkfFolder = folderParsed.success ? folderParsed.data : 'rotinas';
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      const summary = typeof obj.summary === 'string' ? obj.summary.trim() : '';
      const body = typeof obj.body === 'string' ? obj.body.trim() : summary;
      const tags = Array.isArray(obj.tags)
        ? obj.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        : [];
      return JSON.stringify({ folder, title, summary, body, tags });
    }
    case 'create_app': {
      const title = typeof obj.title === 'string' ? obj.title.trim() : '';
      const prompt = typeof obj.prompt === 'string' ? obj.prompt.trim() : '';
      const ideaId = typeof obj.ideaId === 'string' && obj.ideaId.trim() ? obj.ideaId.trim() : undefined;
      const rawScopes = Array.isArray(obj.selectedScopes) ? obj.selectedScopes : [];
      const validScopes = rawScopes
        .map((s) => OkfFolderSchema.safeParse(s))
        .filter((r): r is { success: true; data: OkfFolder } => r.success)
        .map((r) => r.data);
      const selectedScopes: OkfFolder[] = validScopes.length > 0 ? [...new Set(validScopes)] : ['rotinas'];
      return JSON.stringify({
        ...(ideaId ? { ideaId } : {}),
        title,
        prompt,
        selectedScopes,
      });
    }
    case 'run_research': {
      const focusQuery = typeof obj.focusQuery === 'string' ? obj.focusQuery.trim() : '';
      return JSON.stringify({ focusQuery });
    }
    case 'open_section': {
      const rawSection = typeof obj.section === 'string' ? obj.section.trim() : '';
      const section = VALID_SECTIONS.has(rawSection) ? rawSection : 'import';
      return JSON.stringify({ section });
    }
    case 'sync_google': {
      return JSON.stringify({});
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) ao consultar o assistente pessoal.`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ============================================================================
// Proactive Suggestions Computation
// ============================================================================

interface AccountLiveSnapshot {
  snapshot: PersonalHarnessSnapshot;
  google: GoogleConnectorStatus;
  github: GitHubConnectorStatus;
  mcpCatalog: McpCatalogItem[];
  apps: AppSummary[];
  researchFindings: ResearchFinding[];
}

async function loadAccountLiveSnapshot(origin?: string): Promise<AccountLiveSnapshot> {
  const [snapshot, google, github, mcpCatalog, apps, researchFindings] = await Promise.all([
    harnessStorage.getPersonalSnapshot(),
    getGoogleConnectorStatus(origin),
    getGitHubConnectorStatus(),
    listMcpCatalog().catch(() => [] as McpCatalogItem[]),
    harnessStorage.listApps(),
    listResearchFindings().catch(() => [] as ResearchFinding[]),
  ]);

  return { snapshot, google, github, mcpCatalog, apps, researchFindings };
}

function buildLiveProactiveSuggestions(
  live: AccountLiveSnapshot,
  stored: StoredChatFile,
): ChatAction[] {
  const dismissed = new Set(stored.dismissedProactiveIds);
  const trackedById = new Map<string, ChatAction>();
  for (const act of stored.proactiveActions) {
    trackedById.set(act.id, act);
  }

  const candidates: ChatAction[] = [];

  // 1. Google connected without lastSyncAt -> suggest sync_google
  if (live.google.connected && !live.google.lastSyncAt) {
    candidates.push({
      id: 'proactive-sync-google',
      type: 'sync_google',
      label: 'Sincronizar Gmail, Agenda e Drive',
      description: live.google.email
        ? `Sua conta ${live.google.email} já está conectada, mas ainda não foi sincronizada com a sua memória.`
        : 'Sua conta Google está conectada, mas ainda não foi sincronizada com a sua memória.',
      payloadJson: JSON.stringify({}),
      status: 'pending',
    });
  }

  // 2. Pending public candidates -> suggest open_section('public')
  const pendingPublicCount = live.snapshot.publicCandidates.filter(
    (c) => c.status === 'pending',
  ).length;
  if (pendingPublicCount > 0) {
    candidates.push({
      id: 'proactive-review-public',
      type: 'open_section',
      label: `Revisar ${pendingPublicCount} ${pendingPublicCount === 1 ? 'item' : 'itens'} para o Escopo Público`,
      description:
        'Há sugestões já sanitizadas aguardando sua aprovação para compor sua memória pública.',
      payloadJson: JSON.stringify({ section: 'public' }),
      status: 'pending',
    });
  }

  // 3. App ideas exist and few apps created -> suggest create_app for 1st unbuilt idea
  if (live.snapshot.appIdeas.length > 0 && live.apps.length < 3) {
    const existingAppNames = new Set(live.apps.map((a) => toSafeSlug(a.name)));
    const firstIdea =
      live.snapshot.appIdeas.find((idea) => !existingAppNames.has(toSafeSlug(idea.title))) ??
      live.snapshot.appIdeas[0];

    const scopes: OkfFolder[] =
      firstIdea.suggestedScopes.length > 0 ? [...new Set(firstIdea.suggestedScopes)] : ['rotinas'];

    candidates.push({
      id: `proactive-create-app-${toSafeSlug(firstIdea.id || firstIdea.title, 'idea')}`,
      type: 'create_app',
      label: `Criar app: ${firstIdea.title}`,
      description: firstIdea.tagline || firstIdea.whyItHelps,
      payloadJson: JSON.stringify({
        ideaId: firstIdea.id,
        title: firstIdea.title,
        prompt: [firstIdea.tagline, firstIdea.whyItHelps].filter(Boolean).join('. '),
        selectedScopes: scopes,
      }),
      status: 'pending',
    });
  }

  // 4. Private memory exists but no web research yet -> suggest run_research
  if (live.snapshot.privateConcepts.length > 0 && live.researchFindings.length === 0) {
    candidates.push({
      id: 'proactive-run-research',
      type: 'run_research',
      label: 'Fazer Pesquisa Web sobre seu contexto',
      description:
        'Enriqueça sua memória com informações públicas verificadas sobre seus projetos, pessoas e mercado.',
      payloadJson: JSON.stringify({ focusQuery: '' }),
      status: 'pending',
    });
  }

  // 5. Empty memory -> suggest open_section('import')
  const memoryEmpty =
    live.snapshot.privateConcepts.length === 0 &&
    live.snapshot.skills.length === 0 &&
    live.snapshot.uploads.length === 0;
  if (memoryEmpty) {
    candidates.push({
      id: 'proactive-import-memory',
      type: 'open_section',
      label: 'Importar conversa do WhatsApp ou conectar contas',
      description:
        'Envie exports do WhatsApp, ChatGPT/Claude, PDFs ou conecte o Google Workspace para montar sua memória pessoal.',
      payloadJson: JSON.stringify({ section: 'import' }),
      status: 'pending',
    });
  }

  const merged: ChatAction[] = [];
  const includedIds = new Set<string>();

  for (const candidate of candidates) {
    if (dismissed.has(candidate.id)) continue;
    const tracked = trackedById.get(candidate.id);
    if (tracked) {
      if (tracked.status === 'dismissed') continue;
      merged.push({
        ...candidate,
        status: tracked.status,
        resultText: tracked.resultText,
      });
    } else {
      merged.push(candidate);
    }
    includedIds.add(candidate.id);
  }

  // Always preserve any proactive action that is still running so UI polling sees completion
  for (const tracked of stored.proactiveActions) {
    if (tracked.status === 'running' && !includedIds.has(tracked.id)) {
      merged.push(tracked);
      includedIds.add(tracked.id);
    }
  }

  return merged.slice(0, 5);
}

// ============================================================================
// Context Formatting for the Personal Agent Prompt
// ============================================================================

function formatConnectorsStatusBlock(live: AccountLiveSnapshot): string {
  const google = live.google;
  const googleLine = google.connected
    ? `Google Workspace: CONECTADO (conta: ${google.email ?? 'não informada'}; serviços habilitados: ${google.enabledServices.join(', ') || 'nenhum'}; última sincronização: ${google.lastSyncAt ?? 'NUNCA SINCRONIZADO'}${google.lastSyncSummary ? `; resumo: ${google.lastSyncSummary}` : ''}).`
    : google.configured
      ? 'Google Workspace: CONFIGURADO (Client ID salvo), mas NÃO CONECTADO (OAuth pendente).'
      : 'Google Workspace: NÃO CONECTADO nem configurado.';

  const github = live.github;
  const githubLine = github.connected
    ? `GitHub: CONECTADO (usuário: @${github.username ?? 'desconhecido'}; última sincronização: ${github.lastSyncAt ?? 'nunca'}${github.lastSyncSummary ? `; resumo: ${github.lastSyncSummary}` : ''}).`
    : 'GitHub: NÃO CONECTADO.';

  const connectedMcps = live.mcpCatalog.filter((item) => item.connected);
  const mcpLine =
    connectedMcps.length > 0
      ? `MCPs conectados (${connectedMcps.length}): ${connectedMcps.map((m) => m.name).join(', ')}.`
      : 'MCPs conectados: nenhum.';

  const researchLine =
    live.researchFindings.length > 0
      ? `Pesquisa Web: ${live.researchFindings.length} achados registrados (${live.researchFindings.filter((f) => f.status === 'pending').length} pendentes de revisão).`
      : 'Pesquisa Web: ainda não executada.';

  return [googleLine, githubLine, mcpLine, researchLine].join('\n');
}

function formatPrivateSummaryBlock(snapshot: PersonalHarnessSnapshot): string {
  if (snapshot.privateConcepts.length === 0) {
    return '(nenhum conceito registrado na memória privada ainda)';
  }

  return snapshot.privateConcepts
    .slice(0, 35)
    .map((c) => `- [${c.folder}] ${c.title}: ${c.summary || c.body.slice(0, 140)}`)
    .join('\n');
}

function formatSkillsBlock(snapshot: PersonalHarnessSnapshot): string {
  if (snapshot.skills.length === 0) {
    return '(nenhuma regra/habilidade cadastrada ainda)';
  }
  return snapshot.skills
    .slice(0, 15)
    .map(
      (s) =>
        `- ${s.name} (gatilhos: ${s.triggers.join(', ') || 'gerais'}): ${s.description}`,
    )
    .join('\n');
}

function formatUploadsBlock(snapshot: PersonalHarnessSnapshot): string {
  if (snapshot.uploads.length === 0) {
    return '(nenhum arquivo importado ainda)';
  }
  return snapshot.uploads
    .slice(0, 8)
    .map(
      (u) =>
        `- ${u.filename} (tipo: ${u.detectedKind}, ${u.charCount.toLocaleString('pt-BR')} chars, em ${u.uploadedAt.slice(0, 10)})`,
    )
    .join('\n');
}

function formatAppsBlock(apps: AppSummary[], snapshot: PersonalHarnessSnapshot): string {
  const created =
    apps.length > 0
      ? apps
          .map(
            (a) =>
              `- App criado: "${a.name}" (${a.description}) [escopos: ${a.requestedPersonalScopes.join(', ')}]`,
          )
          .join('\n')
      : '(nenhum app criado ainda)';

  const ideas =
    snapshot.appIdeas.length > 0
      ? snapshot.appIdeas
          .slice(0, 4)
          .map(
            (idea) =>
              `- Ideia sugerida: "${idea.title}" — ${idea.tagline} (escopos: ${idea.suggestedScopes.join(', ')})`,
          )
          .join('\n')
      : '(nenhuma ideia de app registrada ainda)';

  return `Apps existentes:\n${created}\n\nIdeias de apps:\n${ideas}`;
}

function formatRecentHistory(messages: ChatMessage[]): string {
  const recent = messages.slice(-CHAT_HISTORY_CONTEXT_LIMIT);
  if (recent.length === 0) return '(início da conversa)';

  return recent
    .map((m) => {
      const label =
        m.role === 'user' ? 'Usuário' : m.role === 'assistant' ? 'Assistente' : 'Sistema';
      return `[${label}]: ${m.content.slice(0, 700)}`;
    })
    .join('\n');
}

function buildConsultedNodes(
  snippetPaths: string[],
  loadedNodes: string[],
  live: AccountLiveSnapshot,
): string[] {
  const nodes: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    nodes.push(value);
  };

  if (snippetPaths.length > 0) {
    for (const p of snippetPaths.slice(0, 6)) {
      add(p);
    }
  } else {
    for (const p of loadedNodes.slice(0, 3)) {
      add(p);
    }
  }

  add(
    `conector:google (${live.google.connected ? (live.google.lastSyncAt ? 'sincronizado' : 'conectado') : 'desconectado'})`,
  );
  add(`conector:github (${live.github.connected ? 'conectado' : 'desconectado'})`);

  const connectedMcps = live.mcpCatalog.filter((m) => m.connected).length;
  if (connectedMcps > 0) {
    add(`conector:mcp (${connectedMcps} ativo${connectedMcps > 1 ? 's' : ''})`);
  }

  return nodes.slice(0, 10);
}

// ============================================================================
// Public Service API
// ============================================================================

export async function getChatState(origin?: string): Promise<ChatState> {
  const [stored, live] = await Promise.all([
    readStoredChatUnlocked(),
    loadAccountLiveSnapshot(origin),
  ]);

  const proactiveSuggestions = buildLiveProactiveSuggestions(live, stored);

  return {
    messages: stored.messages,
    proactiveSuggestions,
    updatedAt: stored.updatedAt,
  };
}

export interface SendPersonalChatResult {
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  state: ChatState;
}

export async function sendPersonalChatMessage(
  content: string,
  origin?: string,
): Promise<SendPersonalChatResult> {
  const trimmed = content.trim();
  if (!trimmed) {
    throw new PersonalChatError('Escreva uma mensagem antes de enviar.', 400);
  }

  const config = await getRuntimeConfig();
  if (!getActiveApiKey(config)) {
    throw new PersonalChatError(
      `Nenhuma API key configurada para o provedor "${config.provider}". Abra "Configurar IA" para adicionar sua chave antes de conversar.`,
      400,
    );
  }

  const userMessage: ChatMessage = {
    id: `msg-${randomUUID().slice(0, 10)}`,
    role: 'user',
    content: trimmed,
    createdAt: new Date().toISOString(),
  };

  let priorHistory: ChatMessage[] = [];
  await withWriteLock(getChatLockScope(), async () => {
    const stored = await readStoredChatUnlocked();
    priorHistory = stored.messages.slice(-CHAT_HISTORY_CONTEXT_LIMIT);
    stored.messages.push(userMessage);
    await writeStoredChatUnlocked(stored);
  });

  const [contextSelection, live] = await Promise.all([
    selectContext({
      query: trimmed,
      policy: 'personal-full',
      maxChars: 7500,
    }),
    loadAccountLiveSnapshot(origin),
  ]);

  const snippetsBlock =
    contextSelection.snippets.length > 0
      ? contextSelection.snippets
          .map((s) => `### [${s.scope}/${s.folder}] ${s.title} (${s.path})\n${s.content}`)
          .join('\n\n')
      : '(nenhum nó OKF específico recuperado para esta pergunta)';

  const systemPrompt = [
    'Você é o Agente Pessoal do FANYA, rodando localmente com acesso real à memória pessoal (OKF privado e público), regras/habilidades do usuário, apps criados e status ao vivo dos conectores.',
    '',
    'Diretrizes obrigatórias:',
    '- Responda sempre em português do Brasil claro, direto, útil e humano, respeitando o tom configurado em `AGENT.MD` quando disponível.',
    '- HONESTIDADE RADICAL: baseie-se estritamente nos dados reais fornecidos no contexto. Diga com transparência o que você JÁ tem acesso e o que ainda NÃO está conectado ou sincronizado.',
    '- Se o usuário perguntar sobre e-mails, Gmail, agenda ou Drive: consulte o bloco "STATUS REAL DOS CONECTORES". Se o Google não estiver conectado, diga claramente que ainda não há acesso e sugira abrir Conectores (`open_section` com `{"section":"connectors"}`). Se estiver conectado mas nunca sincronizado, informe o e-mail conectado e sugira `sync_google`. Se estiver sincronizado, informe a data/resumo da última sincronização e use os fatos encontrados na memória.',
    '- Nunca invente pessoas, projetos, valores, datas ou mensagens que não estejam no contexto.',
    '- AÇÕES PROATIVAS (`suggestedActions`): retorne entre 0 e 2 ações concretas SOMENTE quando agregarem valor real imediato (se uma resposta simples bastar, retorne `[]`).',
    '  Tipos válidos e formato exato de `payloadJson` (string JSON válida):',
    '  1. `save_memory`: quando o usuário informar fato novo, preferência, contato, rotina ou projeto digno de salvar -> `{"folder":"perfil|rotinas|pessoas|projetos","title":"...","summary":"...","body":"...","tags":["..."]}`',
    '  2. `create_app`: quando fizer sentido criar um micro-app sob medida -> `{"title":"...","prompt":"...","selectedScopes":["rotinas"]}`',
    '  3. `sync_google`: somente se o Google estiver conectado e precisar sincronizar -> `{}`',
    '  4. `run_research`: quando enriquecer um assunto/projeto/pessoa com pesquisa web for útil -> `{"focusQuery":"..."}`',
    '  5. `open_section`: levar o usuário a uma tela do FANYA (`import`, `connectors`, `research`, `private`, `graph`, `skills`, `public`, `ideas`) -> `{"section":"connectors"}`',
  ].join('\n');

  const userPrompt = [
    '=== STATUS REAL DOS CONECTORES ===',
    formatConnectorsStatusBlock(live),
    '',
    '=== AGENT.MD (ESTILO E PREFERÊNCIAS DO USUÁRIO) ===',
    live.snapshot.agentMd.slice(0, 1800) || '(ainda não personalizado)',
    '',
    '=== TRECHOS SELECIONADOS DA MEMÓRIA OKF (MAIS RELEVANTES À PERGUNTA) ===',
    snippetsBlock,
    '',
    '=== VISÃO GERAL DA MEMÓRIA PRIVADA ===',
    formatPrivateSummaryBlock(live.snapshot),
    '',
    '=== HABILIDADES / REGRAS PESSOAIS ===',
    formatSkillsBlock(live.snapshot),
    '',
    '=== APPS E IDEIAS DE APPS ===',
    formatAppsBlock(live.apps, live.snapshot),
    '',
    '=== UPLOADS RECENTES ===',
    formatUploadsBlock(live.snapshot),
    '',
    '=== HISTÓRICO RECENTE DO CHAT ===',
    formatRecentHistory(priorHistory),
    '',
    '=== MENSAGEM ATUAL DO USUÁRIO ===',
    trimmed,
  ].join('\n');

  let llmOutput: z.infer<typeof PersonalChatLlmOutputSchema>;
  try {
    llmOutput = await withTimeout(
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: PersonalChatLlmOutputSchema,
        temperature: 0.35,
        system: systemPrompt,
        prompt: userPrompt,
      }),
      LLM_TIMEOUT_MS,
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'Falha ao gerar resposta da IA.';
    throw new PersonalChatError(detail, 502);
  }

  const actions: ChatAction[] = llmOutput.suggestedActions
    .filter((item) => item.label.trim().length > 0)
    .slice(0, 2)
    .map((item) => ({
      id: `act-${randomUUID().slice(0, 8)}`,
      type: item.type,
      label: item.label.trim().slice(0, 120),
      description: item.description.trim().slice(0, 280),
      payloadJson: normalizeActionPayloadJson(item.type, item.payloadJson),
      status: 'pending',
    }));

  const consultedNodes = buildConsultedNodes(
    contextSelection.snippets.map((s) => s.path),
    contextSelection.loadedNodes,
    live,
  );

  const assistantMessage: ChatMessage = {
    id: `msg-${randomUUID().slice(0, 10)}`,
    role: 'assistant',
    content: llmOutput.reply.trim() || 'Pronto! Como posso ajudar agora?',
    createdAt: new Date().toISOString(),
    consultedNodes,
    ...(actions.length > 0 ? { actions } : {}),
  };

  const savedStored = await withWriteLock(getChatLockScope(), async () => {
    const stored = await readStoredChatUnlocked();
    stored.messages.push(assistantMessage);
    return writeStoredChatUnlocked(stored);
  });

  const proactiveSuggestions = buildLiveProactiveSuggestions(live, savedStored);

  return {
    userMessage,
    assistantMessage,
    state: {
      messages: savedStored.messages,
      proactiveSuggestions,
      updatedAt: savedStored.updatedAt,
    },
  };
}

// ============================================================================
// Asynchronous Action Execution
// ============================================================================

async function updateActionResultAndAppendSystem(
  actionId: string,
  status: 'done' | 'error',
  resultText: string,
  systemMessageText?: string,
): Promise<void> {
  await withWriteLock(getChatLockScope(), async () => {
    const stored = await readStoredChatUnlocked();

    let updated = false;
    for (const msg of stored.messages) {
      if (!msg.actions) continue;
      for (const act of msg.actions) {
        if (act.id === actionId) {
          act.status = status;
          act.resultText = resultText;
          updated = true;
        }
      }
    }

    for (const act of stored.proactiveActions) {
      if (act.id === actionId) {
        act.status = status;
        act.resultText = resultText;
        updated = true;
      }
    }

    if (systemMessageText && systemMessageText.trim().length > 0) {
      stored.messages.push({
        id: `sys-${randomUUID().slice(0, 10)}`,
        role: 'system',
        content: systemMessageText.trim(),
        createdAt: new Date().toISOString(),
      });
    }

    if (updated || systemMessageText) {
      await writeStoredChatUnlocked(stored);
    }
  });
}

async function runActionInBackground(action: ChatAction, origin?: string): Promise<void> {
  const payload = parseJsonObjectSafe(action.payloadJson);

  try {
    switch (action.type) {
      case 'save_memory': {
        const folderParsed = OkfFolderSchema.safeParse(payload.folder);
        const folder: OkfFolder = folderParsed.success ? folderParsed.data : 'rotinas';
        const title =
          (typeof payload.title === 'string' && payload.title.trim()) ||
          action.label.replace(/^Salvar( na memória)?:\s*/i, '').trim() ||
          'Anotação do chat';
        const summary =
          (typeof payload.summary === 'string' && payload.summary.trim()) ||
          action.description.trim() ||
          title;
        const body =
          (typeof payload.body === 'string' && payload.body.trim()) || summary;
        const tags = Array.isArray(payload.tags)
          ? payload.tags.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
          : [];

        const slug = toSafeSlug(title, folder);
        await harnessStorage.upsertConcept('private', folder, slug, {
          title,
          summary,
          body,
          tags,
          source: 'chat-agent',
          editedByUser: true,
        });

        await refreshContextualInterviewQuestions({
          sourceHint: 'memória salva pelo chat pessoal',
        }).catch(() => undefined);

        await updateActionResultAndAppendSystem(
          action.id,
          'done',
          `Salvo em Memória Privada (${folder}): ${title}`,
          `Salvo na Memória Privada: ${title}`,
        );
        return;
      }

      case 'sync_google': {
        const res = await syncGoogleWorkspace({}, origin);
        await updateActionResultAndAppendSystem(
          action.id,
          'done',
          res.summary,
          `Sincronização do Google iniciada: ${res.summary}`,
        );
        return;
      }

      case 'run_research': {
        const focusQuery =
          typeof payload.focusQuery === 'string' && payload.focusQuery.trim()
            ? payload.focusQuery.trim()
            : undefined;
        await startWebResearchRun({ focusQuery });
        await updateActionResultAndAppendSystem(
          action.id,
          'done',
          'Pesquisa Web iniciada em segundo plano.',
          'Pesquisa Web iniciada em segundo plano. Acompanhe na aba Pesquisa Web.',
        );
        return;
      }

      case 'create_app': {
        const ideaId =
          typeof payload.ideaId === 'string' && payload.ideaId.trim()
            ? payload.ideaId.trim()
            : undefined;
        const title =
          (typeof payload.title === 'string' && payload.title.trim()) ||
          action.label.replace(/^Criar app:\s*/i, '').trim() ||
          'Meu App Pessoal';
        const prompt =
          (typeof payload.prompt === 'string' && payload.prompt.trim()) ||
          action.description.trim() ||
          title;
        const rawScopes = Array.isArray(payload.selectedScopes) ? payload.selectedScopes : [];
        const validScopes = rawScopes
          .map((s) => OkfFolderSchema.safeParse(s))
          .filter((r): r is { success: true; data: OkfFolder } => r.success)
          .map((r) => r.data);
        const selectedScopes: OkfFolder[] =
          validScopes.length > 0 ? [...new Set(validScopes)] : ['rotinas'];

        const generated = await generateApp({
          ideaId,
          title,
          prompt,
          selectedScopes,
        });

        await updateActionResultAndAppendSystem(
          action.id,
          'done',
          `App '${generated.app.name}' criado com sucesso.`,
          `App '${generated.app.name}' criado e pronto para uso em Meus Apps!`,
        );
        return;
      }

      case 'open_section': {
        const section =
          typeof payload.section === 'string' && VALID_SECTIONS.has(payload.section)
            ? payload.section
            : 'import';
        await updateActionResultAndAppendSystem(
          action.id,
          'done',
          `Seção "${section}" pronta para abertura.`,
        );
        return;
      }
    }
  } catch (err) {
    const errorMsg =
      err instanceof Error ? err.message : 'Erro inesperado ao executar a ação solicitada.';
    console.error(`[personalChat] Action ${action.id} (${action.type}) failed:`, err);
    await updateActionResultAndAppendSystem(
      action.id,
      'error',
      errorMsg,
      `Não foi possível concluir "${action.label}": ${errorMsg}`,
    ).catch((persistErr) => {
      console.error('[personalChat] Failed to persist action error state:', persistErr);
    });
  }
}

export interface ExecuteChatActionResult {
  ok: true;
  status: ChatAction['status'];
  action: ChatAction;
  navigateTo?: string;
  state: ChatState;
}

export async function executeChatAction(
  actionId: string,
  origin?: string,
): Promise<ExecuteChatActionResult> {
  const cleanId = actionId.trim();
  if (!cleanId) {
    throw new PersonalChatError('Informe o actionId da ação.', 400);
  }

  // Load live account snapshot first so we can resolve dynamic proactive actions too
  const live = await loadAccountLiveSnapshot(origin);

  let resolvedAction: ChatAction | null = null;
  let alreadyRunning = false;
  let navigateTo: string | undefined;

  const savedStored = await withWriteLock(getChatLockScope(), async () => {
    const stored = await readStoredChatUnlocked();

    // 1. Search inside message actions
    for (const msg of stored.messages) {
      if (!msg.actions) continue;
      const found = msg.actions.find((a) => a.id === cleanId);
      if (found) {
        if (found.status === 'running') {
          alreadyRunning = true;
          resolvedAction = { ...found };
          return stored;
        }
        if (found.type === 'open_section') {
          const payload = parseJsonObjectSafe(found.payloadJson);
          navigateTo =
            typeof payload.section === 'string' && VALID_SECTIONS.has(payload.section)
              ? payload.section
              : 'import';
          found.status = 'done';
          found.resultText = `Abrindo seção "${navigateTo}".`;
          resolvedAction = { ...found };
          return writeStoredChatUnlocked(stored);
        }
        found.status = 'running';
        found.resultText = undefined;
        resolvedAction = { ...found };
        return writeStoredChatUnlocked(stored);
      }
    }

    // 2. Search inside proactive suggestions (tracked or freshly computed)
    const liveProactive = buildLiveProactiveSuggestions(live, stored);
    const proactiveMatch =
      stored.proactiveActions.find((a) => a.id === cleanId) ??
      liveProactive.find((a) => a.id === cleanId);

    if (!proactiveMatch) {
      return stored;
    }

    if (proactiveMatch.status === 'running') {
      alreadyRunning = true;
      resolvedAction = { ...proactiveMatch };
      return stored;
    }

    const updatedAction: ChatAction = { ...proactiveMatch };
    if (updatedAction.type === 'open_section') {
      const payload = parseJsonObjectSafe(updatedAction.payloadJson);
      navigateTo =
        typeof payload.section === 'string' && VALID_SECTIONS.has(payload.section)
          ? payload.section
          : 'import';
      updatedAction.status = 'done';
      updatedAction.resultText = `Abrindo seção "${navigateTo}".`;
    } else {
      updatedAction.status = 'running';
      updatedAction.resultText = undefined;
    }

    const idx = stored.proactiveActions.findIndex((a) => a.id === cleanId);
    if (idx >= 0) {
      stored.proactiveActions[idx] = updatedAction;
    } else {
      stored.proactiveActions.push(updatedAction);
    }

    resolvedAction = { ...updatedAction };
    return writeStoredChatUnlocked(stored);
  });

  if (!resolvedAction) {
    throw new PersonalChatError(`Ação não encontrada: ${cleanId}`, 404);
  }

  const actionToRun: ChatAction = resolvedAction;

  // Dispatch async background execution without blocking HTTP response
  if (!alreadyRunning && actionToRun.status === 'running') {
    void runActionInBackground(actionToRun, origin);
  }

  const proactiveSuggestions = buildLiveProactiveSuggestions(live, savedStored);

  return {
    ok: true,
    status: actionToRun.status,
    action: actionToRun,
    ...(navigateTo ? { navigateTo } : {}),
    state: {
      messages: savedStored.messages,
      proactiveSuggestions,
      updatedAt: savedStored.updatedAt,
    },
  };
}

export async function dismissChatAction(
  actionId: string,
  origin?: string,
): Promise<{ ok: true; state: ChatState }> {
  const cleanId = actionId.trim();
  if (!cleanId) {
    throw new PersonalChatError('Informe o actionId da ação.', 400);
  }

  const savedStored = await withWriteLock(getChatLockScope(), async () => {
    const stored = await readStoredChatUnlocked();
    let matchedMessageAction = false;

    for (const msg of stored.messages) {
      if (!msg.actions) continue;
      for (const act of msg.actions) {
        if (act.id === cleanId) {
          act.status = 'dismissed';
          matchedMessageAction = true;
        }
      }
    }

    if (!matchedMessageAction) {
      stored.dismissedProactiveIds.push(cleanId);
      for (const act of stored.proactiveActions) {
        if (act.id === cleanId) {
          act.status = 'dismissed';
        }
      }
    }

    return writeStoredChatUnlocked(stored);
  });

  const live = await loadAccountLiveSnapshot(origin);
  const proactiveSuggestions = buildLiveProactiveSuggestions(live, savedStored);

  return {
    ok: true,
    state: {
      messages: savedStored.messages,
      proactiveSuggestions,
      updatedAt: savedStored.updatedAt,
    },
  };
}

export async function clearChatHistory(origin?: string): Promise<{ ok: true; state: ChatState }> {
  const savedStored = await withWriteLock(getChatLockScope(), async () => {
    return writeStoredChatUnlocked(createEmptyStoredChat());
  });

  const live = await loadAccountLiveSnapshot(origin);
  const proactiveSuggestions = buildLiveProactiveSuggestions(live, savedStored);

  return {
    ok: true,
    state: {
      messages: savedStored.messages,
      proactiveSuggestions,
      updatedAt: savedStored.updatedAt,
    },
  };
}

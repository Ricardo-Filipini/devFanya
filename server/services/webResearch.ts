import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { generateText } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createGoogleGenerativeAI, type GoogleProviderMetadata } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { z } from 'zod';
import type {
  InterviewQuestion,
  InterviewState,
  OkfConcept,
  OkfFolder,
  PersonalHarnessSnapshot,
  ResearchCategory,
  ResearchFinding,
  ResearchJobEvent,
  ResearchRunRequest,
  ResearchSourceLink,
} from '../../shared/contracts.js';
import {
  OKF_FOLDERS,
  OkfFolderSchema,
  ResearchCategorySchema,
  ResearchConfidenceSchema,
  ResearchFindingSchema,
  ResearchRunRequestSchema,
} from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toSafeSlug,
  withWriteLock,
} from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { DEFAULT_INTERVIEW_QUESTIONS, refreshContextualInterviewQuestions } from './interviewQuestions.js';
import { createOpenRouterProvider, modelFactory } from './modelFactory.js';
import { sanitizePii } from './piiSanitizer.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';
import { readPersonalStagingSlot, writePersonalStagingSlot } from './supabaseHarnessStorage.js';

// ============================================================================
// Errors
// ============================================================================

export class ResearchServiceError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 502 = 400,
  ) {
    super(message);
    this.name = 'ResearchServiceError';
  }
}

// ============================================================================
// Constants & Flat Cross-Provider Zod Schemas
// ============================================================================

const FINDINGS_REL_PATH = 'personal/.staging/research-findings.json';
const MAX_FINDINGS_STORED = 120;
const MAX_JOBS_RETAINED = 30;
const JOB_TTL_MS = 30 * 60 * 1000;
const MAX_INTERVIEW_QUESTIONS = 12;
const MAX_DISAMBIGUATION_INJECTIONS = 2;

const PlannedQueryItemSchema = z.object({
  query: z.string(),
  category: ResearchCategorySchema,
  rationale: z.string(),
});

const QueryPlanOutputSchema = z.object({
  queries: z.array(PlannedQueryItemSchema),
});

const SynthesizedFindingItemSchema = z.object({
  category: ResearchCategorySchema,
  targetFolder: OkfFolderSchema,
  title: z.string(),
  summary: z.string(),
  details: z.string(),
  confidence: ResearchConfidenceSchema,
  disambiguationQuestion: z.string(),
  sourceUrls: z.array(z.string()),
  queryUsed: z.string(),
});

const SynthesisOutputSchema = z.object({
  findings: z.array(SynthesizedFindingItemSchema),
});

export const AcceptResearchFindingEditsSchema = z.object({
  title: z.string().min(1).optional(),
  summary: z.string().optional(),
  details: z.string().optional(),
  targetFolder: OkfFolderSchema.optional(),
});
export type AcceptResearchFindingEdits = z.infer<typeof AcceptResearchFindingEditsSchema>;

// ============================================================================
// Retry & Timeout Helpers
// ============================================================================

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableLlmError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  const status =
    typeof err === 'object' && err !== null && 'statusCode' in err
      ? Number((err as { statusCode?: unknown }).statusCode)
      : typeof err === 'object' && err !== null && 'status' in err
        ? Number((err as { status?: unknown }).status)
        : NaN;

  if (status === 429 || status === 502 || status === 503 || status === 504) {
    return true;
  }

  return /429|503|502|504|rate.?limit|quota|overloaded|resource_exhausted|timeout|timed out|etimedout|econnreset|fetch failed|temporarily unavailable/i.test(
    msg,
  );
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
              `Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) durante a pesquisa web.`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function callWithBackoff<T>(
  fn: () => Promise<T>,
  options: { maxAttempts?: number; baseDelayMs?: number; timeoutMs?: number } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 2;
  const baseDelayMs = options.baseDelayMs ?? 900;
  const timeoutMs = options.timeoutMs ?? 60_000;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await withTimeout(fn(), timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isRetryableLlmError(err)) {
        const jitter = Math.floor(Math.random() * 400);
        await sleep(baseDelayMs * Math.pow(2, attempt - 1) + jitter);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

// ============================================================================
// In-Memory Job Store with Replay Buffer
// ============================================================================

export interface ResearchJob {
  id: string;
  status: 'running' | 'completed' | 'error';
  events: ResearchJobEvent[];
  listeners: Set<(event: ResearchJobEvent) => void>;
  createdAt: number;
  finishedAt?: number;
}

const jobs = new Map<string, ResearchJob>();

function pruneOldJobs(): void {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > JOB_TTL_MS) {
      jobs.delete(id);
    }
  }
  while (jobs.size > MAX_JOBS_RETAINED) {
    const oldestKey = jobs.keys().next().value;
    if (!oldestKey) break;
    jobs.delete(oldestKey);
  }
}

function createJob(): ResearchJob {
  pruneOldJobs();
  const job: ResearchJob = {
    id: randomUUID(),
    status: 'running',
    events: [],
    listeners: new Set(),
    createdAt: Date.now(),
  };
  jobs.set(job.id, job);
  return job;
}

function emitJobEvent(job: ResearchJob, event: ResearchJobEvent): void {
  job.events.push(event);
  if (event.stage === 'done') {
    job.status = 'completed';
    job.finishedAt = Date.now();
  } else if (event.stage === 'error') {
    job.status = 'error';
    job.finishedAt = Date.now();
  }
  for (const listener of job.listeners) {
    try {
      listener(event);
    } catch {
      // ignore closed subscriber errors
    }
  }
}

export function getResearchJob(jobId: string): ResearchJob | undefined {
  return jobs.get(jobId);
}

export function subscribeResearchJob(
  jobId: string,
  listener: (event: ResearchJobEvent) => void,
): () => void {
  const job = jobs.get(jobId);
  if (!job) {
    return () => undefined;
  }
  job.listeners.add(listener);
  return () => {
    job.listeners.delete(listener);
  };
}

// ============================================================================
// Persistence: workspace/personal/.staging/research-findings.json
// ============================================================================

function getResearchLockScope(suffix = ''): string {
  const ctx = getRequestAuthContext();
  const base = suffix ? `research:${suffix}` : 'research';
  return ctx ? `sb:${ctx.userId}:${base}` : base;
}

async function readFindingsUnlocked(): Promise<ResearchFinding[]> {
  if (shouldUseCloudStorage()) {
    const { payload } = await readPersonalStagingSlot<unknown>('research_findings');
    if (!Array.isArray(payload)) return [];
    return payload
      .map((item) => ResearchFindingSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  await harnessStorage.ensureWorkspaceBootstrap();
  try {
    const raw = await readFile(resolveSafeWorkspacePath(FINDINGS_REL_PATH), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => ResearchFindingSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  } catch {
    return [];
  }
}

async function writeFindingsUnlocked(findings: ResearchFinding[]): Promise<void> {
  const trimmed = findings.slice(0, MAX_FINDINGS_STORED);
  if (shouldUseCloudStorage()) {
    await writePersonalStagingSlot('research_findings', trimmed);
    return;
  }

  await harnessStorage.ensureWorkspaceBootstrap();
  await atomicWriteFile(
    resolveSafeWorkspacePath(FINDINGS_REL_PATH),
    JSON.stringify(trimmed, null, 2) + '\n',
  );
}

export async function listResearchFindings(): Promise<ResearchFinding[]> {
  const findings = await readFindingsUnlocked();
  return findings.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// ============================================================================
// Memory Grounding & PII-Safe Query Sanitization
// ============================================================================

function hasSubstantialMemory(snapshot: PersonalHarnessSnapshot): boolean {
  const defaultAgentLen = 350;
  return (
    snapshot.privateConcepts.length > 0 ||
    snapshot.skills.length > 0 ||
    snapshot.uploads.length > 0 ||
    snapshot.interview.answers.some((a) => a.answer.trim().length > 0) ||
    snapshot.agentMd.trim().length > defaultAgentLen
  );
}

function buildMemoryGroundingBrief(
  snapshot: PersonalHarnessSnapshot,
  existingFindings: ResearchFinding[],
): string {
  const sections: string[] = [];

  if (snapshot.agentMd.trim()) {
    sections.push(`=== GUIA DO ASSISTENTE (AGENT.MD) ===\n${snapshot.agentMd.slice(0, 1800)}`);
  }

  const byFolder = new Map<OkfFolder, OkfConcept[]>();
  for (const f of OKF_FOLDERS) byFolder.set(f, []);
  for (const concept of snapshot.privateConcepts) {
    byFolder.get(concept.folder)?.push(concept);
  }

  const folderBlocks: string[] = [];
  for (const folder of OKF_FOLDERS) {
    const items = byFolder.get(folder) ?? [];
    if (items.length === 0) continue;
    const lines = items
      .slice(0, 12)
      .map((c) => {
        const snippet = c.summary.trim() || c.body.slice(0, 200).replace(/\s+/g, ' ').trim();
        const tags = c.tags.length > 0 ? ` [${c.tags.slice(0, 4).join(', ')}]` : '';
        return `  - ${c.title}${tags}: ${snippet}`;
      })
      .join('\n');
    folderBlocks.push(`Pasta "${folder}" (${items.length}):\n${lines}`);
  }
  if (folderBlocks.length > 0) {
    sections.push(`=== MEMÓRIA PRIVADA EXISTENTE ===\n${folderBlocks.join('\n')}`);
  }

  if (snapshot.skills.length > 0) {
    const skillLines = snapshot.skills
      .slice(0, 10)
      .map((s) => `- ${s.name}: ${s.description}`)
      .join('\n');
    sections.push(`=== REGRAS E HABILIDADES ===\n${skillLines}`);
  }

  if (snapshot.interview.answers.length > 0) {
    const ansLines = snapshot.interview.answers
      .filter((a) => a.answer.trim().length > 0)
      .slice(0, 12)
      .map((a) => `- ${a.question}\n  Resposta: ${a.answer}`)
      .join('\n');
    if (ansLines) {
      sections.push(`=== RESPOSTAS DO USUÁRIO ===\n${ansLines}`);
    }
  }

  if (snapshot.uploads.length > 0) {
    const uploadLines = snapshot.uploads
      .slice(0, 10)
      .map((u) => `- ${u.filename} (${u.detectedKind})`)
      .join('\n');
    sections.push(`=== ARQUIVOS IMPORTADOS ===\n${uploadLines}`);
  }

  const dismissed = existingFindings.filter((f) => f.status === 'dismissed');
  if (dismissed.length > 0) {
    const dismissedLines = dismissed
      .slice(0, 20)
      .map((f) => `- [DESCARTADO / HOMÔNIMO] ${f.title}: ${f.summary}`)
      .join('\n');
    sections.push(
      `=== ACHADOS DESCARTADOS PELO USUÁRIO (NUNCA REPETIR ESTES HOMÔNIMOS/ITENS) ===\n${dismissedLines}`,
    );
  }

  const active = existingFindings.filter((f) => f.status !== 'dismissed');
  if (active.length > 0) {
    const activeLines = active
      .slice(0, 20)
      .map((f) => `- [${f.status}] ${f.title}: ${f.summary}`)
      .join('\n');
    sections.push(`=== ACHADOS JÁ REGISTRADOS (EVITE DUPLICAR) ===\n${activeLines}`);
  }

  return sections.join('\n\n').slice(0, 24_000);
}

/**
 * Strips any accidental PII from an outgoing public search query.
 * Uses deterministic PII sanitizer + extra numeric/contact stripping so
 * emails, phones, CPFs, CNPJs, CEPs, addresses, and financial values NEVER leave local disk.
 */
function sanitizePublicSearchQuery(raw: string): string {
  const { sanitizedText } = sanitizePii(raw);
  return sanitizedText
    .replace(/\[[^\]]*removido[^\]]*\]/gi, ' ')
    .replace(/\b\d{11,14}\b/g, ' ') // raw unformatted CPF/CNPJ/phone digits
    .replace(/\b\d{5}-\d{3}\b/g, ' ') // raw CEP
    .replace(/\b\d{2}\s?\d{4,5}-?\d{4}\b/g, ' ') // raw phone
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

interface PlannedQuery {
  query: string;
  category: ResearchCategory;
  rationale: string;
}

async function planSearchQueries(
  snapshot: PersonalHarnessSnapshot,
  existingFindings: ResearchFinding[],
  request: Required<Pick<ResearchRunRequest, 'includeUser' | 'includeProjects' | 'includePeople'>> & {
    focusQuery: string;
  },
): Promise<PlannedQuery[]> {
  const memoryBrief = buildMemoryGroundingBrief(snapshot, existingFindings);

  const scopesEnabled: string[] = [];
  if (request.includeUser) {
    scopesEnabled.push('usuario (presença pública do usuário: perfil profissional, LinkedIn, GitHub, site, palestras, publicações)');
  }
  if (request.includeProjects) {
    scopesEnabled.push('projeto / mercado (projetos, empresas, produtos, concorrentes e contexto de mercado citados)');
  }
  if (request.includePeople) {
    scopesEnabled.push('pessoa (pessoas públicas, sócios, líderes ou parceiros relevantes mencionados)');
  }

  const prompt = [
    request.focusQuery
      ? `=== FOCO EXPLICITO DO USUÁRIO (PRIORIDADE MÁXIMA) ===\n${request.focusQuery}`
      : '=== FOCO EXPLICITO DO USUÁRIO ===\n(nenhum foco específico — baseie-se na memória abaixo)',
    `=== ESCOPOS ATIVADOS ===\n${scopesEnabled.length > 0 ? scopesEnabled.join('\n- ') : 'geral conforme o foco'}`,
    memoryBrief || '(memória ainda vazia — utilize apenas o foco informado)',
    'Planeje entre 2 e 4 consultas de busca web públicas, seguras e objetivas.',
  ].join('\n\n');

  const planned = await callWithBackoff(
    () =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: QueryPlanOutputSchema,
        temperature: 0.3,
        system: [
          'Você é o planejador de pesquisa web pública do FANYA.',
          'Sua tarefa é gerar de 2 a 4 buscas públicas seguras na web que enriqueçam a Memória do usuário com fatos públicos verificáveis.',
          'REGRAS DE SEGURANÇA E PRIVACIDADE (CRÍTICAS — ZERO EXCEÇÕES):',
          '- NUNCA inclua dados privados/PII nas queries: proibido incluir e-mail, telefone, WhatsApp, CPF, CNPJ pessoal, endereço residencial, CEP, valores financeiros, senhas, segredos íntimos, saúde ou conversas privadas.',
          '- Use APENAS nomes públicos, empresas, cargos, projetos públicos, temas profissionais ou termos de mercado.',
          '- Respeite estritamente os escopos ativados pelo usuário.',
          '- Não gere buscas sobre homônimos ou itens que já constam como DESCARTADOS.',
          '- Se houver "FOCO EXPLICITO DO USUÁRIO", priorize-o na maioria das consultas.',
          '- Cada query deve ser curta (3 a 10 palavras), direta e otimizada para busca no Google.',
        ].join('\n'),
        prompt,
      }),
    { maxAttempts: 2, timeoutMs: 40_000 },
  );

  const seen = new Set<string>();
  const cleaned: PlannedQuery[] = [];

  for (const item of planned.queries) {
    const safeQuery = sanitizePublicSearchQuery(item.query);
    if (safeQuery.length < 3) continue;
    const key = safeQuery.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    cleaned.push({
      query: safeQuery,
      category: item.category,
      rationale: item.rationale.trim() || 'Pesquisa pública complementar',
    });

    if (cleaned.length >= 4) break;
  }

  // Fallback if LLM returned no usable queries but focusQuery exists
  if (cleaned.length === 0 && request.focusQuery) {
    const safeFocus = sanitizePublicSearchQuery(request.focusQuery);
    if (safeFocus.length >= 3) {
      cleaned.push({
        query: safeFocus,
        category: request.includeUser ? 'usuario' : 'mercado',
        rationale: 'Busca direta pelo foco informado pelo usuário',
      });
    }
  }

  return cleaned;
}

// ============================================================================
// Provider-Native Grounded Web Search Execution
// ============================================================================

interface RawWebSearchResult {
  query: string;
  category: ResearchCategory;
  text: string;
  sources: ResearchSourceLink[];
}

function normalizeUrlForKey(url: string): string {
  try {
    const parsed = new URL(url.trim());
    parsed.hash = '';
    const str = parsed.toString();
    return str.endsWith('/') ? str.slice(0, -1).toLowerCase() : str.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

function isValidHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function domainFallbackTitle(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return url.slice(0, 60);
  }
}

function addSourceIfValid(
  map: Map<string, ResearchSourceLink>,
  url: unknown,
  title?: unknown,
): void {
  if (typeof url !== 'string') return;
  const trimmedUrl = url.trim();
  if (!isValidHttpUrl(trimmedUrl)) return;
  const key = normalizeUrlForKey(trimmedUrl);
  const cleanTitle =
    typeof title === 'string' && title.trim().length > 0
      ? title.trim().slice(0, 140)
      : domainFallbackTitle(trimmedUrl);

  const existing = map.get(key);
  if (!existing) {
    map.set(key, { title: cleanTitle, url: trimmedUrl });
  } else if (existing.title === domainFallbackTitle(existing.url) && cleanTitle !== existing.title) {
    map.set(key, { title: cleanTitle, url: trimmedUrl });
  }
}

function extractSourcesFromResult(result: {
  sources?: Array<{ sourceType?: string; url?: string; title?: string }>;
  providerMetadata?: Record<string, unknown>;
  toolResults?: Array<{ output?: unknown }>;
}): ResearchSourceLink[] {
  const byKey = new Map<string, ResearchSourceLink>();

  // 1. Standard AI SDK normalized sources (works across Gemini, OpenAI, Anthropic)
  if (Array.isArray(result.sources)) {
    for (const src of result.sources) {
      if (src && (src.sourceType === 'url' || typeof src.url === 'string')) {
        addSourceIfValid(byKey, src.url, src.title);
      }
    }
  }

  // 2. Gemini Google Grounding Metadata (providerMetadata.google.groundingMetadata)
  const googleMeta = result.providerMetadata?.google as Partial<GoogleProviderMetadata> | undefined;
  if (googleMeta) {
    const metadataList = [
      googleMeta.groundingMetadata,
      ...(Array.isArray(googleMeta.groundingMetadataPerRequest)
        ? googleMeta.groundingMetadataPerRequest
        : []),
    ];

    for (const gm of metadataList) {
      if (!gm || !Array.isArray(gm.groundingChunks)) continue;
      for (const chunk of gm.groundingChunks) {
        if (chunk?.web?.uri) {
          addSourceIfValid(byKey, chunk.web.uri, chunk.web.title);
        }
      }
    }
  }

  // 3. Tool results fallback (OpenAI web_search & Anthropic web_search_20250305)
  if (Array.isArray(result.toolResults)) {
    for (const tr of result.toolResults) {
      const output = tr?.output;
      if (!output) continue;
      if (Array.isArray(output)) {
        for (const item of output) {
          if (item && typeof item === 'object' && 'url' in item) {
            const rec = item as { url?: unknown; title?: unknown };
            addSourceIfValid(byKey, rec.url, rec.title);
          }
        }
      } else if (typeof output === 'object' && 'sources' in output) {
        const sources = (output as { sources?: unknown }).sources;
        if (Array.isArray(sources)) {
          for (const item of sources) {
            if (item && typeof item === 'object' && 'url' in item) {
              const rec = item as { url?: unknown; title?: unknown };
              addSourceIfValid(byKey, rec.url, rec.title);
            }
          }
        }
      }
    }
  }

  return [...byKey.values()];
}

function isUnsupportedSearchToolError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /tool|web_search|web search|not supported|unsupported|invalid_request|unknown parameter|responses api/i.test(
    msg,
  );
}

function extractOpenRouterCitationSources(
  text: string,
  providerMetadata: Record<string, unknown> | undefined,
  baseSources: ResearchSourceLink[],
): ResearchSourceLink[] {
  const byKey = new Map<string, ResearchSourceLink>();
  for (const src of baseSources) {
    addSourceIfValid(byKey, src.url, src.title);
  }

  // Extract markdown links first so titles are preserved when available
  const mdLinkRe = /\[([^\]]{1,140})\]\((https?:\/\/[^\s<>()]+)\)/g;
  for (const match of text.matchAll(mdLinkRe)) {
    const title = match[1]?.trim();
    const url = match[2]?.trim();
    if (url) {
      addSourceIfValid(byKey, url, title);
    }
  }

  // Extract any bare https:// URLs in the response text
  const bareUrlRe = /https?:\/\/[^\s<>()\]"']+/g;
  for (const match of text.matchAll(bareUrlRe)) {
    const cleanedUrl = match[0].replace(/[.,;:!?]+$/, '');
    addSourceIfValid(byKey, cleanedUrl);
  }

  // Walk providerMetadata safely for any nested citation/annotation URLs
  const visited = new Set<unknown>();
  const walkMetadata = (node: unknown, depth: number) => {
    if (!node || depth > 5 || visited.has(node)) return;
    if (typeof node === 'string') {
      if (node.startsWith('https://') || node.startsWith('http://')) {
        addSourceIfValid(byKey, node);
      }
      return;
    }
    if (typeof node !== 'object') return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        walkMetadata(item, depth + 1);
      }
      return;
    }

    const rec = node as Record<string, unknown>;
    if (typeof rec.url === 'string') {
      addSourceIfValid(byKey, rec.url, rec.title);
    }
    for (const value of Object.values(rec)) {
      walkMetadata(value, depth + 1);
    }
  };
  walkMetadata(providerMetadata, 0);

  return [...byKey.values()];
}

async function executeSingleWebSearch(planned: PlannedQuery): Promise<RawWebSearchResult> {
  const config = await getRuntimeConfig();
  const apiKey = getActiveApiKey(config);

  if (!apiKey) {
    throw new ResearchServiceError(
      `Nenhuma API key configurada para o provedor "${config.provider}". Abra "Configurar IA" para adicionar sua chave.`,
      400,
    );
  }

  const systemPrompt = [
    'Você é um pesquisador web objetivo do FANYA.',
    'Use a ferramenta de busca na web para pesquisar informações públicas, atuais e verificáveis sobre a consulta recebida.',
    'Regras:',
    '- Responda em português do Brasil de forma factual, concisa e estruturada.',
    '- Diferencie claramente se houver múltiplos homônimos ou empresas diferentes com o mesmo nome.',
    '- Não invente informações nem URLs: relate apenas o que for efetivamente encontrado nas fontes públicas.',
  ].join('\n');

  const userPrompt = `Pesquise na web sobre: "${planned.query}"\nContexto da busca (categoria: ${planned.category}): ${planned.rationale}\nTraga fatos públicos objetivos, organizações, cargos, projetos, links oficiais e possíveis ambiguidades/homônimos encontrados.`;

  if (config.provider === 'openrouter') {
    const openrouter = createOpenRouterProvider(apiKey);
    const onlineModelId = config.fastModel.endsWith(':online')
      ? config.fastModel
      : `${config.fastModel}:online`;

    const result = await callWithBackoff(
      () =>
        generateText({
          model: openrouter.chat(onlineModelId),
          system: systemPrompt,
          prompt: userPrompt,
          temperature: 0.2,
        }),
      { maxAttempts: 2, timeoutMs: 65_000 },
    );

    const sdkSources = extractSourcesFromResult({
      sources: result.sources as Array<{ sourceType?: string; url?: string; title?: string }>,
      providerMetadata: result.providerMetadata as Record<string, unknown> | undefined,
      toolResults: result.toolResults as Array<{ output?: unknown }> | undefined,
    });
    const sources = extractOpenRouterCitationSources(
      result.text,
      result.providerMetadata as Record<string, unknown> | undefined,
      sdkSources,
    );

    return {
      query: planned.query,
      category: planned.category,
      text: result.text.trim(),
      sources,
    };
  }

  if (config.provider === 'gemini') {
    const google = createGoogleGenerativeAI({ apiKey });
    const result = await callWithBackoff(
      () =>
        generateText({
          model: google(config.fastModel),
          tools: {
            google_search: google.tools.googleSearch({}),
          },
          system: systemPrompt,
          prompt: userPrompt,
          temperature: 0.2,
        }),
      { maxAttempts: 2, timeoutMs: 65_000 },
    );

    const sources = extractSourcesFromResult({
      sources: result.sources as Array<{ sourceType?: string; url?: string; title?: string }>,
      providerMetadata: result.providerMetadata as Record<string, unknown> | undefined,
      toolResults: result.toolResults as Array<{ output?: unknown }> | undefined,
    });

    return {
      query: planned.query,
      category: planned.category,
      text: result.text.trim(),
      sources,
    };
  }

  if (config.provider === 'openai') {
    const openai = createOpenAI({ apiKey });
    if (typeof openai.tools?.webSearch !== 'function') {
      throw new ResearchServiceError(
        'A busca web nativa não está disponível neste SDK OpenAI. Recomendamos ativar o provedor Gemini em "Configurar IA" para pesquisa web com Google Search.',
        400,
      );
    }

    try {
      const result = await callWithBackoff(
        () =>
          generateText({
            model: openai(config.fastModel),
            tools: {
              web_search: openai.tools.webSearch({}),
            },
            system: systemPrompt,
            prompt: userPrompt,
            temperature: 0.2,
          }),
        { maxAttempts: 2, timeoutMs: 65_000 },
      );

      const sources = extractSourcesFromResult({
        sources: result.sources as Array<{ sourceType?: string; url?: string; title?: string }>,
        providerMetadata: result.providerMetadata as Record<string, unknown> | undefined,
        toolResults: result.toolResults as Array<{ output?: unknown }> | undefined,
      });

      return {
        query: planned.query,
        category: planned.category,
        text: result.text.trim(),
        sources,
      };
    } catch (err) {
      if (isUnsupportedSearchToolError(err)) {
        throw new ResearchServiceError(
          `O modelo "${config.fastModel}" na OpenAI não suportou busca web nativa. Recomendamos configurar o provedor Gemini (com Google Search nativo) em "Configurar IA".`,
          400,
        );
      }
      throw err;
    }
  }

  // Anthropic
  const anthropic = createAnthropic({ apiKey });
  if (typeof anthropic.tools?.webSearch_20250305 !== 'function') {
    throw new ResearchServiceError(
      'A busca web nativa não está disponível neste SDK Anthropic. Recomendamos ativar o provedor Gemini em "Configurar IA" para pesquisa web com Google Search.',
      400,
    );
  }

  try {
    const result = await callWithBackoff(
      () =>
        generateText({
          model: anthropic(config.fastModel),
          tools: {
            web_search: anthropic.tools.webSearch_20250305({ maxUses: 3 }),
          },
          system: systemPrompt,
          prompt: userPrompt,
          temperature: 0.2,
        }),
      { maxAttempts: 2, timeoutMs: 65_000 },
    );

    const sources = extractSourcesFromResult({
      sources: result.sources as Array<{ sourceType?: string; url?: string; title?: string }>,
      providerMetadata: result.providerMetadata as Record<string, unknown> | undefined,
      toolResults: result.toolResults as Array<{ output?: unknown }> | undefined,
    });

    return {
      query: planned.query,
      category: planned.category,
      text: result.text.trim(),
      sources,
    };
  } catch (err) {
    if (isUnsupportedSearchToolError(err)) {
      throw new ResearchServiceError(
        `O modelo "${config.fastModel}" na Anthropic não suportou busca web nativa (web_search_20250305). Recomendamos configurar o provedor Gemini (com Google Search nativo) em "Configurar IA".`,
        400,
      );
    }
    throw err;
  }
}

// ============================================================================
// Synthesis, Grounded Source Verification & Deduplication
// ============================================================================

function normalizeTokens(text: string): Set<string> {
  const cleaned = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ');
  const tokens = cleaned
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function isDuplicateOfExistingFinding(
  candidate: Pick<ResearchFinding, 'title' | 'summary' | 'sources'>,
  existing: ResearchFinding,
): boolean {
  const candSlug = toSafeSlug(candidate.title);
  const existSlug = toSafeSlug(existing.title);
  if (candSlug && candSlug === existSlug) return true;

  const titleSim = jaccardSimilarity(normalizeTokens(candidate.title), normalizeTokens(existing.title));
  if (titleSim >= 0.72) return true;

  const candUrls = new Set(candidate.sources.map((s) => normalizeUrlForKey(s.url)));
  const existUrls = new Set(existing.sources.map((s) => normalizeUrlForKey(s.url)));
  if (candUrls.size > 0 && existUrls.size > 0) {
    let sharedUrls = 0;
    for (const u of candUrls) {
      if (existUrls.has(u)) sharedUrls += 1;
    }
    // Same URL + related title (especially catches dismissed homonyms!)
    if (sharedUrls > 0 && titleSim >= 0.35) return true;
    // Exact same single source URL for dismissed item
    if (existing.status === 'dismissed' && sharedUrls === candUrls.size) return true;
  }

  const combinedSim = jaccardSimilarity(
    normalizeTokens(`${candidate.title} ${candidate.summary}`),
    normalizeTokens(`${existing.title} ${existing.summary}`),
  );
  if (combinedSim >= 0.68) return true;

  return false;
}

function isRedundantWithPrivateConcept(
  candidate: Pick<ResearchFinding, 'title' | 'summary' | 'details'>,
  concept: OkfConcept,
): boolean {
  const titleSim = jaccardSimilarity(normalizeTokens(candidate.title), normalizeTokens(concept.title));
  if (titleSim < 0.7) return false;

  const candText = normalizeTokens(`${candidate.summary} ${candidate.details}`);
  const conceptText = normalizeTokens(`${concept.summary} ${concept.body}`);
  if (candText.size === 0) return true;

  let novelTokens = 0;
  for (const token of candText) {
    if (!conceptText.has(token)) novelTokens += 1;
  }
  // If >80% of candidate's content is already present in a concept with matching title, treat as duplicate
  const novelRatio = novelTokens / candText.size;
  return novelRatio < 0.2;
}

function defaultFolderForCategory(category: ResearchCategory): OkfFolder {
  switch (category) {
    case 'usuario':
      return 'perfil';
    case 'pessoa':
      return 'pessoas';
    case 'projeto':
    case 'mercado':
      return 'projetos';
  }
}

async function synthesizeAndDeduplicateFindings(
  snapshot: PersonalHarnessSnapshot,
  existingFindings: ResearchFinding[],
  searchResults: RawWebSearchResult[],
): Promise<ResearchFinding[]> {
  // Build authoritative catalog of real retrieved URLs so zero hallucinated URLs ever pass through
  const authoritativeSources = new Map<string, ResearchSourceLink>();
  const sourcesByQuery = new Map<string, ResearchSourceLink[]>();

  for (const res of searchResults) {
    sourcesByQuery.set(res.query.toLowerCase(), res.sources);
    for (const src of res.sources) {
      authoritativeSources.set(normalizeUrlForKey(src.url), src);
    }
  }

  const resultsBlock = searchResults
    .map((r, idx) => {
      const urlsList =
        r.sources.length > 0
          ? r.sources.map((s) => `  - ${s.title}: ${s.url}`).join('\n')
          : '  (nenhuma URL retornada diretamente)';
      return [
        `--- BUSCA ${idx + 1} ---`,
        `Query: ${r.query}`,
        `Categoria planejada: ${r.category}`,
        `Resumo encontrado:\n${r.text.slice(0, 3500)}`,
        `Fontes reais encontradas:\n${urlsList}`,
      ].join('\n');
    })
    .join('\n\n');

  const existingPrivateBlock =
    snapshot.privateConcepts.length > 0
      ? snapshot.privateConcepts
          .slice(0, 25)
          .map((c) => `- [${c.folder}] ${c.title}: ${c.summary || c.body.slice(0, 160)}`)
          .join('\n')
      : '(vazio)';

  const existingFindingsBlock =
    existingFindings.length > 0
      ? existingFindings
          .slice(0, 40)
          .map((f) => {
            const urls = f.sources.map((s) => s.url).slice(0, 2).join(', ');
            return `- [${f.status.toUpperCase()}] ${f.title} (${f.category}): ${f.summary}${urls ? ` | fontes: ${urls}` : ''}`;
          })
          .join('\n')
      : '(nenhum achado anterior)';

  const synthesis = await callWithBackoff(
    () =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: SynthesisOutputSchema,
        temperature: 0.25,
        system: [
          'Você é o curador e sintetizador de pesquisa web do FANYA.',
          'Receberá resultados reais de buscas públicas na web e a Memória atual do usuário.',
          'Sua tarefa é extrair achados úteis, estruturados, NOVOS e verificáveis para confirmação humana (HITL).',
          'Regras obrigatórias:',
          '- Escreva tudo em português do Brasil claro, natural e objetivo.',
          '- DEDUPLICAÇÃO ESTRITA: NUNCA crie achados que repitam fatos já presentes na Memória privada ou em "ACHADOS ANTERIORES".',
          '- HOMÔNIMOS DESCARTADOS: NUNCA repita itens marcados como DISMISSED (descartados pelo usuário).',
          '- CLASSIFICAÇÃO DE CONFIANÇA:',
          '  * "alta": conexão clara e inequívoca com a memória do usuário (ex.: mesmo projeto, empresa ou contexto exato).',
          '  * "media": contexto público relevante (mercado, projeto ou referência) com ligação provável.',
          '  * "duvida": qualquer ambiguidade de identidade (ex.: homônimo em LinkedIn/GitHub/artigo, perfil com nome igual sem certeza absoluta se é o usuário ou outra pessoa).',
          '- Quando `confidence` for `"duvida"`, escreva uma `disambiguationQuestion` direta e educada (ex.: "Encontrei um perfil com esse nome atuando na empresa X. É você mesmo?"). Quando não houver dúvida, deixe `disambiguationQuestion` como string vazia "".',
          '- `category`: "usuario" (sobre o usuário), "projeto" (projeto/empresa do usuário), "pessoa" (pessoa relevante), ou "mercado" (contexto de mercado/setor/concorrentes).',
          '- `targetFolder`: "perfil" (usuario), "pessoas" (pessoa), "projetos" (projeto ou mercado), ou "rotinas" (apenas se for prática/rotina clara).',
          '- `sourceUrls`: copie EXATAMENTE as URLs da seção "Fontes reais encontradas" que embasam o achado. NUNCA invente URLs.',
          '- Gere no máximo 6 achados de alta qualidade (ou 0 se nada de novo e relevante tiver sido encontrado).',
        ].join('\n'),
        prompt: [
          `=== RESULTADOS DAS BUSCAS WEB ===\n${resultsBlock}`,
          `=== MEMÓRIA PRIVADA EXISTENTE (EVITE DUPLICAR) ===\n${existingPrivateBlock}`,
          `=== ACHADOS ANTERIORES (INCLUINDO DISMISSED — NUNCA REPETIR) ===\n${existingFindingsBlock}`,
        ].join('\n\n'),
      }),
    { maxAttempts: 2, timeoutMs: 55_000 },
  );

  const now = new Date().toISOString();
  const acceptedNew: ResearchFinding[] = [];

  for (const item of synthesis.findings) {
    const title = item.title.trim();
    const summary = item.summary.trim();
    const details = item.details.trim() || summary;
    if (!title || !summary) continue;

    // Resolve strictly verified real sources
    const matchedSources: ResearchSourceLink[] = [];
    const usedUrlKeys = new Set<string>();
    for (const rawUrl of item.sourceUrls) {
      const key = normalizeUrlForKey(rawUrl);
      const verified = authoritativeSources.get(key);
      if (verified && !usedUrlKeys.has(key)) {
        usedUrlKeys.add(key);
        matchedSources.push(verified);
      }
    }

    // Fallback to sources from the corresponding executed query if LLM omitted exact URL strings
    if (matchedSources.length === 0) {
      const queryKey = item.queryUsed.trim().toLowerCase();
      const fromQuery =
        sourcesByQuery.get(queryKey) ??
        searchResults.find((r) => r.category === item.category)?.sources ??
        searchResults[0]?.sources ??
        [];
      for (const src of fromQuery.slice(0, 3)) {
        const key = normalizeUrlForKey(src.url);
        if (!usedUrlKeys.has(key)) {
          usedUrlKeys.add(key);
          matchedSources.push(src);
        }
      }
    }

    const disambiguation = item.disambiguationQuestion.trim();
    const finalDisambiguation =
      item.confidence === 'duvida'
        ? disambiguation || `Encontrei "${title}" em fontes públicas. Isso se refere a você ou ao seu contexto?`
        : disambiguation || undefined;

    const candidate: ResearchFinding = {
      id: `rf-${toSafeSlug(title, 'achado').slice(0, 32)}-${randomUUID().slice(0, 6)}`,
      category: item.category,
      targetFolder: item.targetFolder || defaultFolderForCategory(item.category),
      title,
      summary,
      details,
      confidence: item.confidence,
      disambiguationQuestion: finalDisambiguation,
      sources: matchedSources.slice(0, 5),
      queryUsed: item.queryUsed.trim() || searchResults[0]?.query || '',
      status: 'pending',
      createdAt: now,
    };

    // Deterministic deduplication against existing findings (including dismissed!), private concepts, and this batch
    if (existingFindings.some((ex) => isDuplicateOfExistingFinding(candidate, ex))) {
      continue;
    }
    if (acceptedNew.some((ex) => isDuplicateOfExistingFinding(candidate, ex))) {
      continue;
    }
    if (snapshot.privateConcepts.some((c) => isRedundantWithPrivateConcept(candidate, c))) {
      continue;
    }

    acceptedNew.push(candidate);
    if (acceptedNew.length >= 6) break;
  }

  return acceptedNew;
}

// ============================================================================
// Auto-Inject Disambiguation Confirm Questions into interview.json
// ============================================================================

async function injectDisambiguationQuestions(newFindings: ResearchFinding[]): Promise<number> {
  const ambiguous = newFindings.filter(
    (f) => f.confidence === 'duvida' && Boolean(f.disambiguationQuestion?.trim()),
  );
  if (ambiguous.length === 0) return 0;

  return withWriteLock(getResearchLockScope('interview-inject'), async () => {
    const latest = await harnessStorage.readInterview();
    const existingQuestions: InterviewQuestion[] =
      latest.questions && latest.questions.length > 0
        ? [...latest.questions]
        : DEFAULT_INTERVIEW_QUESTIONS.map((q) => ({ ...q, chips: [...q.chips] }));

    const usedIds = new Set<string>([
      ...existingQuestions.map((q) => q.id),
      ...latest.answers.map((a) => a.questionId),
    ]);
    const existingQuestionTexts = [
      ...existingQuestions.map((q) => q.question),
      ...latest.answers.map((a) => a.question),
    ];

    const toAdd: InterviewQuestion[] = [];

    for (const finding of ambiguous) {
      if (toAdd.length >= MAX_DISAMBIGUATION_INJECTIONS) break;
      if (existingQuestions.length + toAdd.length >= MAX_INTERVIEW_QUESTIONS) break;

      const questionText = finding.disambiguationQuestion!.trim();
      const qTokens = normalizeTokens(questionText);

      // Avoid duplicating an existing or already-answered question
      const alreadyExists = existingQuestionTexts.some((existingText) => {
        const sim = jaccardSimilarity(qTokens, normalizeTokens(existingText));
        return sim >= 0.65 || existingText.trim().toLowerCase() === questionText.toLowerCase();
      });
      if (alreadyExists) continue;

      const baseId = `web-confirm-${toSafeSlug(finding.title, 'item').slice(0, 26)}`;
      let candidateId = baseId;
      let suffix = 2;
      while (usedIds.has(candidateId)) {
        candidateId = `${baseId}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(candidateId);
      existingQuestionTexts.push(questionText);

      const shortLabel =
        finding.category === 'usuario'
          ? 'Identidade'
          : finding.category === 'pessoa'
            ? 'Contato'
            : finding.category === 'projeto'
              ? 'Projeto'
              : 'Pesquisa';

      toAdd.push({
        id: candidateId,
        shortLabel,
        question: questionText,
        placeholder: 'Ex.: Sim, sou eu mesmo / Não, é outra pessoa com o mesmo nome...',
        chips: ['Sim, confere', 'Não, é homônimo', 'Parcialmente (ajustar)'],
        kind: 'confirm',
        contextHint: 'Com base na pesquisa web',
      });
    }

    if (toAdd.length === 0) return 0;

    const now = new Date().toISOString();
    const nextState: InterviewState = {
      completed: false,
      answers: latest.answers,
      questions: [...existingQuestions, ...toAdd].slice(0, MAX_INTERVIEW_QUESTIONS),
      questionsUpdatedAt: now,
      updatedAt: now,
    };

    await harnessStorage.writeInterview(nextState);
    return toAdd.length;
  });
}

// ============================================================================
// Async Research Pipeline (SSE-driven)
// ============================================================================

async function runWebResearchPipeline(
  job: ResearchJob,
  rawRequest: ResearchRunRequest,
): Promise<void> {
  const focusQuery = rawRequest.focusQuery?.trim() ?? '';
  const includeUser = rawRequest.includeUser ?? true;
  const includeProjects = rawRequest.includeProjects ?? true;
  const includePeople = rawRequest.includePeople ?? true;

  try {
    emitJobEvent(job, {
      stage: 'planning',
      message: 'Analisando sua Memória para planejar buscas públicas seguras...',
    });

    const [snapshot, existingFindings] = await Promise.all([
      harnessStorage.getPersonalSnapshot(),
      readFindingsUnlocked(),
    ]);

    if (!focusQuery && !hasSubstantialMemory(snapshot)) {
      emitJobEvent(job, {
        stage: 'error',
        message:
          'Informe um foco de busca ou adicione informações na sua Memória antes de iniciar a pesquisa web.',
        error: 'Memória vazia e nenhum foco informado.',
      });
      return;
    }

    const plannedQueries = await planSearchQueries(snapshot, existingFindings, {
      focusQuery,
      includeUser,
      includeProjects,
      includePeople,
    });

    if (plannedQueries.length === 0) {
      emitJobEvent(job, {
        stage: 'error',
        message:
          'Não foi possível gerar termos públicos seguros para pesquisa. Tente informar um foco específico (nome, empresa ou projeto).',
        error: 'Nenhuma consulta segura gerada.',
      });
      return;
    }

    emitJobEvent(job, {
      stage: 'searching',
      message: `Executando ${plannedQueries.length} ${plannedQueries.length === 1 ? 'busca pública' : 'buscas públicas'} na web...`,
      queriesCount: plannedQueries.length,
    });

    const rawResults: RawWebSearchResult[] = [];
    let lastSearchError: unknown;

    for (let i = 0; i < plannedQueries.length; i++) {
      const q = plannedQueries[i];
      emitJobEvent(job, {
        stage: 'searching',
        message: `Pesquisando fontes públicas (${i + 1}/${plannedQueries.length}): "${q.query}"`,
        queriesCount: plannedQueries.length,
      });

      try {
        const res = await executeSingleWebSearch(q);
        if (res.text.length > 0 || res.sources.length > 0) {
          rawResults.push(res);
        }
      } catch (err) {
        lastSearchError = err;
        // Provider-level incompatibility should abort early with clear message
        if (err instanceof ResearchServiceError && err.statusCode === 400) {
          emitJobEvent(job, {
            stage: 'error',
            message: err.message,
            error: err.message,
            queriesCount: plannedQueries.length,
          });
          return;
        }
      }
    }

    if (rawResults.length === 0) {
      const errMsg =
        lastSearchError instanceof Error
          ? lastSearchError.message
          : 'Não foi possível obter resultados nas buscas web.';
      emitJobEvent(job, {
        stage: 'error',
        message: errMsg,
        error: errMsg,
        queriesCount: plannedQueries.length,
      });
      return;
    }

    emitJobEvent(job, {
      stage: 'synthesizing',
      message: 'Sintetizando achados, verificando fontes e deduplicando contra sua Memória...',
      queriesCount: plannedQueries.length,
    });

    const newFindings = await synthesizeAndDeduplicateFindings(
      snapshot,
      existingFindings,
      rawResults,
    );

    if (newFindings.length > 0) {
      await withWriteLock(getResearchLockScope(), async () => {
        const latest = await readFindingsUnlocked();
        // Final dedup check against latest persisted list in case of concurrent runs
        const trulyNew = newFindings.filter(
          (cand) => !latest.some((ex) => isDuplicateOfExistingFinding(cand, ex)),
        );
        if (trulyNew.length > 0) {
          await writeFindingsUnlocked([...trulyNew, ...latest]);
        }
      });

      // Auto-inject up to 2 confirmation questions into interview.json for ambiguous items
      await injectDisambiguationQuestions(newFindings).catch((err) => {
        console.warn('[WebResearch] Falha ao injetar perguntas de desambiguação:', err);
      });
    }

    const doneMessage =
      newFindings.length === 0
        ? 'Pesquisa concluída — nenhuma novidade relevante além do que já está na sua Memória.'
        : newFindings.length === 1
          ? 'Pesquisa concluída — 1 novo achado aguardando sua confirmação.'
          : `Pesquisa concluída — ${newFindings.length} novos achados aguardando sua confirmação.`;

    emitJobEvent(job, {
      stage: 'done',
      message: doneMessage,
      queriesCount: plannedQueries.length,
      findingsAdded: newFindings.length,
    });
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : 'Erro inesperado durante a pesquisa web.';
    emitJobEvent(job, {
      stage: 'error',
      message,
      error: message,
    });
  }
}

export async function startWebResearchRun(rawInput: ResearchRunRequest): Promise<string> {
  const parsed = ResearchRunRequestSchema.safeParse(rawInput ?? {});
  if (!parsed.success) {
    throw new ResearchServiceError('Parâmetros inválidos para iniciar a pesquisa web.', 400);
  }

  const config = await getRuntimeConfig();
  if (!getActiveApiKey(config)) {
    throw new ResearchServiceError(
      `Nenhuma API key configurada para o provedor "${config.provider}". Abra "Configurar IA" para adicionar sua chave antes de pesquisar na web.`,
      400,
    );
  }

  const job = createJob();
  void runWebResearchPipeline(job, parsed.data);
  return job.id;
}

// ============================================================================
// HITL Actions: Accept (Merge into Private OKF), Dismiss, Delete
// ============================================================================

function formatSourcesMarkdown(sources: ResearchSourceLink[]): string {
  if (sources.length === 0) return '';
  const lines = sources.map((s) => `- [${s.title}](${s.url})`);
  return `## Fontes verificadas\n\n${lines.join('\n')}`;
}

function buildConceptBody(details: string, sources: ResearchSourceLink[], existingBody?: string): string {
  const cleanDetails = details.trim();
  const sourcesBlock = formatSourcesMarkdown(sources);
  const newSection = [cleanDetails, sourcesBlock].filter(Boolean).join('\n\n');

  if (!existingBody || !existingBody.trim()) {
    return newSection;
  }

  const dateStamp = new Date().toISOString().slice(0, 10);
  const trimmedExisting = existingBody.trim();

  // Avoid duplicating the exact same paragraph if re-accepted
  if (cleanDetails && trimmedExisting.includes(cleanDetails)) {
    const missingSources = sources.filter((s) => !trimmedExisting.includes(s.url));
    if (missingSources.length === 0) {
      return trimmedExisting;
    }
    return `${trimmedExisting}\n\n${formatSourcesMarkdown(missingSources)}`;
  }

  return `${trimmedExisting}\n\n## Complemento via Pesquisa Web (${dateStamp})\n\n${newSection}`;
}

export async function acceptResearchFinding(
  id: string,
  rawEdits?: AcceptResearchFindingEdits,
): Promise<{ finding: ResearchFinding; concept: OkfConcept }> {
  const editsResult = AcceptResearchFindingEditsSchema.safeParse(rawEdits ?? {});
  if (!editsResult.success) {
    throw new ResearchServiceError('Dados inválidos ao confirmar achado da pesquisa.', 400);
  }
  const edits = editsResult.data;

  const outcome = await withWriteLock(getResearchLockScope(), async () => {
    const findings = await readFindingsUnlocked();
    const idx = findings.findIndex((f) => f.id === id);
    if (idx === -1) {
      throw new ResearchServiceError('Achado de pesquisa não encontrado.', 404);
    }

    const current = findings[idx];
    const finalTitle = (edits.title ?? current.title).trim();
    const finalSummary = (edits.summary ?? current.summary).trim();
    const finalDetails = (edits.details ?? current.details).trim();
    const finalFolder: OkfFolder = edits.targetFolder ?? current.targetFolder;

    if (!finalTitle) {
      throw new ResearchServiceError('O título do achado não pode ficar vazio.', 400);
    }

    const conceptId = toSafeSlug(finalTitle, 'pesquisa-web');
    const existingConcept = await harnessStorage.getConcept('private', finalFolder, conceptId);

    const mergedTags = [
      ...(existingConcept?.tags ?? []),
      'pesquisa-web',
      current.category,
    ];
    const mergedBody = buildConceptBody(
      finalDetails || finalSummary,
      current.sources,
      existingConcept?.body,
    );
    const mergedSummary = finalSummary || existingConcept?.summary || finalTitle;

    const { concept } = await harnessStorage.upsertConcept('private', finalFolder, conceptId, {
      title: finalTitle,
      tags: mergedTags,
      summary: mergedSummary,
      body: mergedBody,
      source: 'web-research',
      editedByUser: true,
    });

    const updatedFinding: ResearchFinding = {
      ...current,
      title: finalTitle,
      summary: finalSummary,
      details: finalDetails,
      targetFolder: finalFolder,
      status: 'accepted',
    };

    const nextFindings = [...findings];
    nextFindings[idx] = updatedFinding;
    await writeFindingsUnlocked(nextFindings);

    return { finding: updatedFinding, concept };
  });

  // Refresh contextual interview questions asynchronously and safely
  void refreshContextualInterviewQuestions({
    sourceHint: 'Pesquisa web confirmada',
  }).catch((err) => {
    console.warn('[WebResearch] Falha ao atualizar perguntas após confirmação:', err);
  });

  return outcome;
}

export async function dismissResearchFinding(id: string): Promise<{ finding: ResearchFinding }> {
  return withWriteLock(getResearchLockScope(), async () => {
    const findings = await readFindingsUnlocked();
    const idx = findings.findIndex((f) => f.id === id);
    if (idx === -1) {
      throw new ResearchServiceError('Achado de pesquisa não encontrado.', 404);
    }

    const updatedFinding: ResearchFinding = {
      ...findings[idx],
      status: 'dismissed',
    };

    const nextFindings = [...findings];
    nextFindings[idx] = updatedFinding;
    await writeFindingsUnlocked(nextFindings);

    return { finding: updatedFinding };
  });
}

export async function deleteResearchFinding(id: string): Promise<{ ok: true }> {
  return withWriteLock(getResearchLockScope(), async () => {
    const findings = await readFindingsUnlocked();
    const idx = findings.findIndex((f) => f.id === id);
    if (idx === -1) {
      throw new ResearchServiceError('Achado de pesquisa não encontrado.', 404);
    }

    const nextFindings = findings.filter((f) => f.id !== id);
    await writeFindingsUnlocked(nextFindings);

    return { ok: true };
  });
}

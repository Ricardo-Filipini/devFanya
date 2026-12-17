import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type {
  AppIdea,
  InterviewAnswer,
  InterviewState,
  OkfConcept,
  OkfFolder,
  OnboardingEventCounts,
  OnboardingJobEvent,
  PersonalHarnessSnapshot,
  PublicCandidate,
} from '../../shared/contracts.js';
import { OkfFolderSchema } from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import { buildSampledCorpus, type ParsedSourceFile } from './fileParser.js';
import { toSafeSlug } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { refreshContextualInterviewQuestions } from './interviewQuestions.js';
import { modelFactory } from './modelFactory.js';
import { mergeRedactions, sanitizePii } from './piiSanitizer.js';

export type OnboardingAgentName = 'perfil' | 'rotinas' | 'pessoas' | 'curador';

export const ONBOARDING_AGENTS: readonly OnboardingAgentName[] = [
  'perfil',
  'rotinas',
  'pessoas',
  'curador',
] as const;

export const OnboardingAgentNameSchema = z.enum(['perfil', 'rotinas', 'pessoas', 'curador']);

// ============================================================================
// Flat, Cross-Provider Zod Schemas (NO z.record(), NO complex unions)
// ============================================================================

const ExtractedConceptItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  tags: z.array(z.string()),
  summary: z.string(),
  body: z.string(),
});

const ExtractedSkillItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  triggers: z.array(z.string()),
  instructions: z.string(),
});

const PerfilOutputSchema = z.object({
  agentMd: z.string(),
  concepts: z.array(ExtractedConceptItemSchema),
});

const RotinasOutputSchema = z.object({
  concepts: z.array(ExtractedConceptItemSchema),
  skills: z.array(ExtractedSkillItemSchema),
});

const PessoasProjetosOutputSchema = z.object({
  pessoas: z.array(ExtractedConceptItemSchema),
  projetos: z.array(ExtractedConceptItemSchema),
});

const CuradorCandidateItemSchema = z.object({
  id: z.string(),
  sourcePath: z.string(),
  title: z.string(),
  originalSnippet: z.string(),
  sanitizedText: z.string(),
});

const CuradorAppIdeaItemSchema = z.object({
  id: z.string(),
  title: z.string(),
  tagline: z.string(),
  whyItHelps: z.string(),
  suggestedScopes: z.array(OkfFolderSchema),
  exampleActions: z.array(z.string()),
});

const CuradorOutputSchema = z.object({
  publicCandidates: z.array(CuradorCandidateItemSchema),
  appIdeas: z.array(CuradorAppIdeaItemSchema),
});

// ============================================================================
// In-Memory Semaphore (maxConcurrency = 2) & Exponential Backoff Retry
// ============================================================================

class AsyncSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) next();
    }
  }
}

const agentSemaphore = new AsyncSemaphore(2);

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
          reject(new Error(`Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) ao consultar o modelo de IA.`));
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
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 900;
  const timeoutMs = options.timeoutMs ?? 60_000;

  let lastErr: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await withTimeout(fn(), timeoutMs);
    } catch (err) {
      lastErr = err;
      if (attempt < maxAttempts && isRetryableLlmError(err)) {
        const jitter = Math.floor(Math.random() * 450);
        const delayMs = baseDelayMs * Math.pow(2, attempt - 1) + jitter;
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw lastErr;
}

// ============================================================================
// In-Memory Job Store with Event Replay Buffer
// ============================================================================

export interface OnboardingJob {
  id: string;
  status: 'running' | 'completed' | 'error';
  events: OnboardingJobEvent[];
  listeners: Set<(event: OnboardingJobEvent) => void>;
  createdAt: number;
  finishedAt?: number;
}

const MAX_JOBS_RETAINED = 40;
const JOB_TTL_MS = 30 * 60 * 1000;

const jobs = new Map<string, OnboardingJob>();
let lastSourceBundle = '';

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

function createJob(): OnboardingJob {
  pruneOldJobs();
  const job: OnboardingJob = {
    id: randomUUID(),
    status: 'running',
    events: [],
    listeners: new Set(),
    createdAt: Date.now(),
  };
  jobs.set(job.id, job);
  return job;
}

function emitJobEvent(job: OnboardingJob, event: OnboardingJobEvent): void {
  job.events.push(event);
  if (event.status === 'done') {
    job.status = event.error ? 'error' : 'completed';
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

export function getOnboardingJob(jobId: string): OnboardingJob | undefined {
  return jobs.get(jobId);
}

export function subscribeOnboardingJob(
  jobId: string,
  listener: (event: OnboardingJobEvent) => void,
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

export function setLastSourceBundle(sampledText: string): void {
  if (sampledText.trim().length > 0) {
    lastSourceBundle = sampledText.trim();
  }
}

// ============================================================================
// Context Builders for Subagents
// ============================================================================

function formatConceptsBrief(concepts: OkfConcept[], maxItems = 18): string {
  if (concepts.length === 0) return '(nenhum conceito registrado ainda)';
  return concepts
    .slice(0, maxItems)
    .map(
      (c) =>
        `- [${c.path}] ${c.title} (${c.folder}${c.editedByUser ? ', editado pelo usuário' : ''}): ${c.summary}\n  ${c.body.slice(0, 360)}`,
    )
    .join('\n');
}

function formatInterviewBrief(interview: InterviewState): string {
  if (interview.answers.length === 0) return '(nenhuma resposta de entrevista ainda)';
  return interview.answers
    .map((a) => `- Pergunta (${a.questionId}): ${a.question}\n  Resposta: ${a.answer}`)
    .join('\n');
}

async function buildUnifiedContext(options: {
  extraSourceText?: string;
  latestInterviewAnswer?: InterviewAnswer;
}): Promise<{ snapshot: PersonalHarnessSnapshot; contextText: string }> {
  const snapshot = await harnessStorage.getPersonalSnapshot();
  const sections: string[] = [];

  if (options.latestInterviewAnswer) {
    sections.push(
      `=== NOVA RESPOSTA DA ENTREVISTA (PRIORIDADE ALTA) ===\nPergunta: ${options.latestInterviewAnswer.question}\nResposta: ${options.latestInterviewAnswer.answer}`,
    );
  }

  const interviewText = formatInterviewBrief(snapshot.interview);
  if (snapshot.interview.answers.length > 0) {
    sections.push(`=== TODAS AS RESPOSTAS DA ENTREVISTA ===\n${interviewText}`);
  }

  const sourceText = options.extraSourceText?.trim() || lastSourceBundle.trim();
  if (sourceText) {
    sections.push(`=== CONTEÚDO EXTRAÍDO DOS ARQUIVOS DO USUÁRIO ===\n${sourceText}`);
  }

  if (snapshot.privateConcepts.length > 0) {
    sections.push(
      `=== MEMÓRIA PRIVADA EXISTENTE (OKF) ===\n${formatConceptsBrief(snapshot.privateConcepts)}`,
    );
  }

  if (snapshot.skills.length > 0) {
    const skillsBrief = snapshot.skills
      .slice(0, 12)
      .map((s) => `- ${s.name} (gatilhos: ${s.triggers.join(', ')}): ${s.description}`)
      .join('\n');
    sections.push(`=== HABILIDADES EXISTENTES ===\n${skillsBrief}`);
  }

  sections.push(`=== AGENT.MD ATUAL ===\n${snapshot.agentMd.slice(0, 2000)}`);

  return {
    snapshot,
    contextText: sections.join('\n\n').slice(0, 52_000),
  };
}

async function getCurrentCounts(): Promise<OnboardingEventCounts> {
  const snapshot = await harnessStorage.getPersonalSnapshot();
  return {
    concepts: snapshot.privateConcepts.length,
    skills: snapshot.skills.length,
    publicCandidates: snapshot.publicCandidates.filter((c) => c.status === 'pending').length,
    appIdeas: snapshot.appIdeas.length,
  };
}

// ============================================================================
// Individual Subagent Runners
// ============================================================================

async function runPerfilAgent(contextText: string): Promise<{ writtenConcepts: number }> {
  const output = await agentSemaphore.run(() =>
    callWithBackoff(() =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: PerfilOutputSchema,
        temperature: 0.3,
        system: [
          'Você é o subagente "Perfil & Estilo" do FANYA.',
          'Sua tarefa é ler os materiais pessoais do usuário e atualizar:',
          '1. `agentMd`: um guia em Markdown claro e acolhedor em PT-BR explicando como o assistente pessoal deve falar, priorizar e agir para este usuário. Preserve orientações úteis já existentes no agent.md atual.',
          '2. `concepts`: de 1 a 3 conceitos estruturados para a pasta OKF `perfil` (ex.: papel profissional, estilo de comunicação, objetivos e valores).',
          'Regras:',
          '- Escreva sempre em português do Brasil natural, claro e útil para leigos.',
          '- Use `id` curto em slug minúsculo sem acentos (ex: "estilo-de-comunicacao", "perfil-profissional").',
          '- Não invente fatos que não estejam no material fornecido.',
        ].join('\n'),
        prompt: contextText,
      }),
    ),
  );

  if (output.agentMd && output.agentMd.trim().length >= 30) {
    await harnessStorage.writeAgentMd(output.agentMd.trim() + '\n');
  }

  let writtenConcepts = 0;
  for (const item of output.concepts.slice(0, 4)) {
    if (!item.title.trim()) continue;
    const id = toSafeSlug(item.id || item.title, 'perfil');
    const res = await harnessStorage.upsertConcept(
      'private',
      'perfil',
      id,
      {
        title: item.title,
        tags: item.tags,
        summary: item.summary,
        body: item.body,
        source: 'onboarding:perfil',
      },
      { fromAutomation: true },
    );
    if (!res.skippedReason) writtenConcepts += 1;
  }

  return { writtenConcepts };
}

async function runRotinasAgent(
  contextText: string,
): Promise<{ writtenConcepts: number; writtenSkills: number }> {
  const output = await agentSemaphore.run(() =>
    callWithBackoff(() =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: RotinasOutputSchema,
        temperature: 0.3,
        system: [
          'Você é o subagente "Rotinas & Dores" do FANYA.',
          'Sua tarefa é extrair do material do usuário:',
          '1. `concepts`: de 2 a 4 conceitos para a pasta OKF `rotinas` (cadência semanal, horários de foco, principais dores/retrabalhos, compromissos recorrentes).',
          '2. `skills`: de 2 a 4 habilidades pessoais (regras práticas de como a IA deve ajudar o usuário em situações recorrentes — ex.: gerar ata após reunião, cobrar follow-up de proposta, montar resumo semanal).',
          'Regras:',
          '- Tudo em português do Brasil claro, direto e humano.',
          '- Cada skill deve ter `id` em slug, `name` legível, `description` curta, `triggers` (2 a 4 situações que ativam a regra) e `instructions` passo a passo em Markdown.',
          '- Não invente fatos fora do material.',
        ].join('\n'),
        prompt: contextText,
      }),
    ),
  );

  let writtenConcepts = 0;
  for (const item of output.concepts.slice(0, 5)) {
    if (!item.title.trim()) continue;
    const id = toSafeSlug(item.id || item.title, 'rotina');
    const res = await harnessStorage.upsertConcept(
      'private',
      'rotinas',
      id,
      {
        title: item.title,
        tags: item.tags,
        summary: item.summary,
        body: item.body,
        source: 'onboarding:rotinas',
      },
      { fromAutomation: true },
    );
    if (!res.skippedReason) writtenConcepts += 1;
  }

  let writtenSkills = 0;
  for (const item of output.skills.slice(0, 5)) {
    if (!item.name.trim()) continue;
    const id = toSafeSlug(item.id || item.name, 'habilidade');
    const res = await harnessStorage.upsertSkill(
      id,
      {
        name: item.name,
        description: item.description,
        triggers: item.triggers,
        instructions: item.instructions,
        source: 'onboarding:rotinas',
      },
      { fromAutomation: true },
    );
    if (!res.skippedReason) writtenSkills += 1;
  }

  return { writtenConcepts, writtenSkills };
}

async function runPessoasAgent(contextText: string): Promise<{ writtenConcepts: number }> {
  const output = await agentSemaphore.run(() =>
    callWithBackoff(() =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: PessoasProjetosOutputSchema,
        temperature: 0.3,
        system: [
          'Você é o subagente "Pessoas & Projetos" do FANYA.',
          'Sua tarefa é organizar na memória PRIVADA do usuário:',
          '1. `pessoas`: de 2 a 5 conceitos para `okf/pessoas` (colegas, sócios, clientes ou contatos relevantes citados, papel e contexto de relacionamento).',
          '2. `projetos`: de 2 a 5 conceitos para `okf/projetos` (projetos ativos, entregas, clientes atendidos, status, prazos e prioridades).',
          'Regras:',
          '- Escreva em português do Brasil claro e organizado.',
          '- IMPORTANTE (telefones/WhatsApp): sempre que o material (como conversas do WhatsApp, assinaturas ou anotações) trouxer um telefone ou WhatsApp de uma pessoa, PRESERVE esse número explicitamente no `body` do conceito em `okf/pessoas` em uma linha dedicada no formato legível `Telefone: +55 XX XXXXX-XXXX` (ou o código internacional original). Nunca omita nem mascare telefones reais na memória privada `okf/pessoas`, pois eles habilitam o atalho direto para abrir a conversa no WhatsApp.',
          '- Se o usuário ainda não citou muitas pessoas ou projetos, retorne apenas o que houver de fato no material (pode retornar lista menor sem inventar).',
          '- Use `id` em slug minúsculo sem acentos.',
        ].join('\n'),
        prompt: contextText,
      }),
    ),
  );

  let writtenConcepts = 0;

  const writeList = async (folder: OkfFolder, items: z.infer<typeof ExtractedConceptItemSchema>[]) => {
    for (const item of items.slice(0, 6)) {
      if (!item.title.trim()) continue;
      const id = toSafeSlug(item.id || item.title, folder);
      const res = await harnessStorage.upsertConcept(
        'private',
        folder,
        id,
        {
          title: item.title,
          tags: item.tags,
          summary: item.summary,
          body: item.body,
          source: 'onboarding:pessoas',
        },
        { fromAutomation: true },
      );
      if (!res.skippedReason) writtenConcepts += 1;
    }
  };

  await writeList('pessoas', output.pessoas);
  await writeList('projetos', output.projetos);

  return { writtenConcepts };
}

async function runCuradorAgent(
  extraSourceText?: string,
  latestInterviewAnswer?: InterviewAnswer,
): Promise<{ candidatesCount: number; ideasCount: number }> {
  // Always reload fresh context AFTER Wave 1 has persisted concepts and skills
  const { contextText } = await buildUnifiedContext({
    extraSourceText,
    latestInterviewAnswer,
  });

  const output = await agentSemaphore.run(() =>
    callWithBackoff(() =>
      modelFactory.generateStructuredObject({
        role: 'fast',
        schema: CuradorOutputSchema,
        temperature: 0.4,
        system: [
          'Você é o subagente "Curador Público & Ideias de Apps" do FANYA.',
          'Com base na memória privada, arquivos e entrevista do usuário, gere duas entregas em PT-BR:',
          '1. `publicCandidates` (3 a 5 itens): trechos reaproveitáveis que podem ir para o Escopo Público (ex.: forma de trabalhar, metodologia, estilo de comunicação, cadência produtiva, especialidade profissional).',
          '   - REGRA CRÍTICA DE PRIVACIDADE FINANCEIRA: saldos bancários, posições da B3/corretoras, tickers ou quantidades de ativos da carteira, valores de patrimônio, contas/cartões, extratos OFX, conexões Open Finance (Pluggy) e transações financeiras são ESTRITAMENTE PRIVADOS e NUNCA devem ser sugeridos em `publicCandidates` (nem mesmo de forma resumida). Sugira apenas habilidades profissionais gerais e práticas de trabalho não financeiras.',
          '   - `sourcePath`: caminho de origem (ex.: "personal/private/okf/perfil/estilo-de-comunicacao.md" ou "personal/private/okf/rotinas/fechamento-semanal.md").',
          '   - `originalSnippet`: trecho fiel contendo o contexto original privado (pode incluir nomes, valores, e-mails ou telefones se existirem na fonte, para o usuário comparar no diff).',
          '   - `sanitizedText`: versão limpa, generalizada e segura para compartilhar publicamente, SEM telefones, SEM e-mails, SEM CPF/CNPJ, SEM valores financeiros específicos, SEM endereços, SEM links privados e SEM nomes reais de clientes.',
          '2. `appIdeas` (3 a 4 ideias de mini-apps pessoais sob medida):',
          '   - Cada ideia deve resolver uma dor real identificada na rotina do usuário.',
          '   - `suggestedScopes`: lista de pastas OKF que o app usaria ("perfil", "rotinas", "pessoas", "projetos").',
          '   - `exampleActions`: 2 a 4 exemplos curtos de ações concretas dentro do app.',
          'Regras: português do Brasil natural, direto e sem jargão técnico.',
        ].join('\n'),
        prompt: contextText,
      }),
    ),
  );

  const now = new Date().toISOString();
  const existingCandidates = await harnessStorage.readPublicCandidates();
  const decidedById = new Map<string, PublicCandidate>();
  for (const c of existingCandidates) {
    if (c.status === 'promoted' || c.status === 'dismissed') {
      decidedById.set(c.id, c);
    }
  }

  const nextPending: PublicCandidate[] = [];
  for (const raw of output.publicCandidates.slice(0, 6)) {
    if (!raw.title.trim() || !raw.sanitizedText.trim()) continue;
    const safeId = toSafeSlug(raw.id || raw.title, 'publico');
    if (decidedById.has(safeId)) {
      continue;
    }

    const originalSnippet = raw.originalSnippet.trim() || raw.sanitizedText.trim();
    const originalScan = sanitizePii(originalSnippet);
    const sanitizedPass = sanitizePii(raw.sanitizedText.trim());
    let redactions = mergeRedactions(originalScan.redactions, sanitizedPass.redactions);

    if (redactions.length === 0 && originalSnippet !== sanitizedPass.sanitizedText) {
      redactions = [
        {
          type: 'generalization',
          label: 'detalhe pessoal generalizado',
          count: 1,
        },
      ];
    }

    nextPending.push({
      id: safeId,
      sourcePath: raw.sourcePath.trim() || 'personal/private/okf/perfil/index.md',
      title: raw.title.trim(),
      originalSnippet,
      sanitizedText: sanitizedPass.sanitizedText,
      redactions,
      status: 'pending',
      createdAt: now,
    });
  }

  const combinedCandidates: PublicCandidate[] = [
    ...nextPending,
    ...[...decidedById.values()],
  ].slice(0, 20);

  await harnessStorage.writePublicCandidates(combinedCandidates);

  const nextIdeas: AppIdea[] = output.appIdeas
    .filter((idea) => idea.title.trim().length > 0)
    .slice(0, 4)
    .map((idea) => ({
      id: toSafeSlug(idea.id || idea.title, 'app-idea'),
      title: idea.title.trim(),
      tagline: idea.tagline.trim(),
      whyItHelps: idea.whyItHelps.trim(),
      suggestedScopes:
        idea.suggestedScopes.length > 0 ? [...new Set(idea.suggestedScopes)] : ['rotinas'],
      exampleActions: idea.exampleActions.map((a) => a.trim()).filter(Boolean).slice(0, 4),
      createdAt: now,
    }));

  if (nextIdeas.length > 0) {
    await harnessStorage.writeAppIdeas(nextIdeas);
  }

  return {
    candidatesCount: nextPending.length,
    ideasCount: nextIdeas.length,
  };
}

// ============================================================================
// Pipeline Orchestration Helpers
// ============================================================================

async function executeAgentStep(
  job: OnboardingJob,
  agent: OnboardingAgentName,
  startMsg: string,
  runner: () => Promise<string>,
): Promise<boolean> {
  emitJobEvent(job, {
    agent,
    status: 'started',
    humanMessage: startMsg,
  });

  try {
    const doneMsg = await runner();
    const counts = await getCurrentCounts();
    emitJobEvent(job, {
      agent,
      status: 'completed',
      humanMessage: doneMsg,
      counts,
    });
    return true;
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : 'Falha inesperada ao processar etapa.';
    emitJobEvent(job, {
      agent,
      status: 'error',
      humanMessage: `Não foi possível concluir "${agent}". Você pode tentar novamente esta etapa.`,
      error: errorMsg,
    });
    return false;
  }
}

async function runFullPipeline(
  job: OnboardingJob,
  options: {
    extraSourceText?: string;
    latestInterviewAnswer?: InterviewAnswer;
  },
): Promise<void> {
  const { contextText } = await buildUnifiedContext(options);

  // Wave 1: 3 parallel subagents controlled by semaphore (maxConcurrency = 2)
  const wave1Results = await Promise.allSettled([
    executeAgentStep(
      job,
      'perfil',
      'Lendo seu perfil e estilo de comunicação...',
      async () => {
        const res = await runPerfilAgent(contextText);
        return res.writtenConcepts > 0
          ? `Perfil atualizado (${res.writtenConcepts} ${res.writtenConcepts === 1 ? 'registro' : 'registros'}) e guia do assistente pronto.`
          : 'Guia do assistente e perfil revisados.';
      },
    ),
    executeAgentStep(
      job,
      'rotinas',
      'Mapeando sua rotina, prioridades e regras da IA...',
      async () => {
        const res = await runRotinasAgent(contextText);
        return `Rotinas (${res.writtenConcepts}) e regras de ação da IA (${res.writtenSkills}) organizadas.`;
      },
    ),
    executeAgentStep(
      job,
      'pessoas',
      'Identificando pessoas, clientes e projetos ativos...',
      async () => {
        const res = await runPessoasAgent(contextText);
        return res.writtenConcepts > 0
          ? `${res.writtenConcepts} contatos e projetos adicionados à memória privada.`
          : 'Contatos e projetos revisados na memória privada.';
      },
    ),
  ]);

  // Wave 2: 4th subagent (Curator + App Ideas) runs after Wave 1 settles
  const curadorOk = await executeAgentStep(
    job,
    'curador',
    'Sanitizando sugestões públicas e criando ideias de apps sob medida...',
    async () => {
      const res = await runCuradorAgent(options.extraSourceText, options.latestInterviewAnswer);
      return `${res.candidatesCount} sugestões públicas prontas para revisão e ${res.ideasCount} ideias de apps criadas.`;
    },
  );

  const wave1Failures = wave1Results.filter(
    (r) => r.status === 'rejected' || (r.status === 'fulfilled' && r.value === false),
  ).length;
  const totalFailures = wave1Failures + (curadorOk ? 0 : 1);

  // Wave 3 (best-effort): refresh contextual interview questions using the updated memory
  if (totalFailures < 4) {
    emitJobEvent(job, {
      agent: 'entrevista',
      status: 'started',
      humanMessage: 'Atualizando perguntas rápidas com o contexto da sua memória...',
    });

    try {
      const sourceHint = options.latestInterviewAnswer
        ? 'sua memória e respostas anteriores'
        : 'arquivos enviados e memória atual';
      await refreshContextualInterviewQuestions({ sourceHint });
      const refreshedCounts = await getCurrentCounts();
      emitJobEvent(job, {
        agent: 'entrevista',
        status: 'completed',
        humanMessage: 'Perguntas atualizadas com o contexto da sua memória',
        counts: refreshedCounts,
      });
    } catch {
      // Graceful fallback: never fail the main onboarding job if contextual questions refresh fails
    }
  }

  const counts = await getCurrentCounts();

  if (totalFailures > 0) {
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage:
        totalFailures === 4
          ? 'Não conseguimos processar a análise com a IA. Verifique sua API key e tente novamente.'
          : 'Análise concluída parcialmente. Você pode tentar novamente as etapas com erro.',
      counts,
      error: `${totalFailures} etapa(s) falharam durante o onboarding.`,
    });
  } else {
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage: 'Sua memória pessoal, sugestões públicas e ideias de apps estão prontas!',
      counts,
    });
  }
}

async function hasActiveApiKey(): Promise<boolean> {
  const config = await getRuntimeConfig();
  return Boolean(getActiveApiKey(config));
}

// ============================================================================
// Public Orchestrator API
// ============================================================================

export async function startFromFiles(
  parsedFiles: ParsedSourceFile[],
  precomputedSampledText?: string,
): Promise<string | null> {
  const sampledText = precomputedSampledText ?? buildSampledCorpus(parsedFiles);
  setLastSourceBundle(sampledText);

  if (!sampledText.trim()) {
    return null;
  }

  if (!(await hasActiveApiKey())) {
    return null;
  }

  const job = createJob();
  void runFullPipeline(job, { extraSourceText: sampledText }).catch((err) => {
    const errorMsg = err instanceof Error ? err.message : 'Erro inesperado no pipeline.';
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage: 'Ocorreu um erro inesperado ao organizar sua memória.',
      error: errorMsg,
    });
  });

  return job.id;
}

export async function startFromInterviewAnswer(
  answer: InterviewAnswer,
  _interviewState?: InterviewState,
): Promise<string | null> {
  if (!answer.answer.trim()) {
    return null;
  }

  if (!(await hasActiveApiKey())) {
    return null;
  }

  const job = createJob();
  void runFullPipeline(job, { latestInterviewAnswer: answer }).catch((err) => {
    const errorMsg = err instanceof Error ? err.message : 'Erro inesperado no refinamento.';
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage: 'Ocorreu um erro ao incorporar sua resposta à memória.',
      error: errorMsg,
    });
  });

  return job.id;
}

export async function retrySingleAgent(agentName: OnboardingAgentName): Promise<string> {
  if (!(await hasActiveApiKey())) {
    throw new Error(
      'Nenhuma API key configurada para o provedor ativo. Abra "Configurar IA" para adicionar sua chave.',
    );
  }

  const job = createJob();

  void (async () => {
    const { contextText } = await buildUnifiedContext({});
    let ok = false;

    switch (agentName) {
      case 'perfil':
        ok = await executeAgentStep(
          job,
          'perfil',
          'Reprocessando seu perfil e estilo de comunicação...',
          async () => {
            const res = await runPerfilAgent(contextText);
            return `Perfil atualizado (${res.writtenConcepts} registros) e guia do assistente pronto.`;
          },
        );
        break;
      case 'rotinas':
        ok = await executeAgentStep(
          job,
          'rotinas',
          'Reprocessando suas rotinas e regras de ação da IA...',
          async () => {
            const res = await runRotinasAgent(contextText);
            return `Rotinas (${res.writtenConcepts}) e regras da IA (${res.writtenSkills}) atualizadas.`;
          },
        );
        break;
      case 'pessoas':
        ok = await executeAgentStep(
          job,
          'pessoas',
          'Reprocessando pessoas, clientes e projetos...',
          async () => {
            const res = await runPessoasAgent(contextText);
            return `${res.writtenConcepts} contatos e projetos atualizados na memória privada.`;
          },
        );
        break;
      case 'curador':
        ok = await executeAgentStep(
          job,
          'curador',
          'Regerando sugestões públicas sanitizadas e ideias de apps...',
          async () => {
            const res = await runCuradorAgent();
            return `${res.candidatesCount} sugestões públicas e ${res.ideasCount} ideias de apps atualizadas.`;
          },
        );
        break;
    }

    const counts = await getCurrentCounts();
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage: ok
        ? `Etapa "${agentName}" concluída com sucesso!`
        : `Não foi possível concluir a etapa "${agentName}".`,
      counts,
      error: ok ? undefined : `Falha ao executar "${agentName}".`,
    });
  })().catch((err) => {
    const errorMsg = err instanceof Error ? err.message : 'Erro inesperado.';
    emitJobEvent(job, {
      agent: 'pipeline',
      status: 'done',
      humanMessage: `Erro ao reexecutar "${agentName}".`,
      error: errorMsg,
    });
  });

  return job.id;
}

export const onboardingOrchestrator = {
  setLastSourceBundle,
  startFromFiles,
  startFromInterviewAnswer,
  retrySingleAgent,
  getJob: getOnboardingJob,
  subscribeJob: subscribeOnboardingJob,
};

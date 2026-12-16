import { z } from 'zod';
import type {
  InterviewQuestion,
  InterviewState,
  OkfConcept,
  OkfFolder,
  PersonalHarnessSnapshot,
} from '../../shared/contracts.js';
import { InterviewQuestionKindSchema, OKF_FOLDERS } from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import { toSafeSlug } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { modelFactory } from './modelFactory.js';

// ============================================================================
// Default Initial Questions (used when memory is empty or as clean fallback)
// ============================================================================

export const DEFAULT_INTERVIEW_QUESTIONS: InterviewQuestion[] = [
  {
    id: 'q1-role',
    shortLabel: 'Papel',
    question: 'Qual é seu papel ou foco principal hoje?',
    placeholder: 'Ex.: Consultora de marketing atendendo 6 clientes pequenos...',
    chips: [
      'Empreendedor',
      'Gestor de equipe',
      'Autônomo / Consultor',
      'Produto / Tecnologia',
      'Vendas / Atendimento',
    ],
    kind: 'general',
  },
  {
    id: 'q2-bottlenecks',
    shortLabel: 'Tempo',
    question: 'O que mais consome seu tempo ou gera retrabalho na semana?',
    placeholder: 'Ex.: Follow-up no WhatsApp e prazos espalhados em mensagens...',
    chips: [
      'Follow-up de clientes',
      'Tarefas e prazos',
      'WhatsApp e e-mails',
      'Propostas e relatórios',
      'Cobranças e financeiro',
    ],
    kind: 'general',
  },
  {
    id: 'q3-communication',
    shortLabel: 'Estilo',
    question: 'Como você prefere que a IA se comunique com você?',
    placeholder: 'Ex.: Direto ao ponto, listas curtas e próximo passo claro...',
    chips: ['Direto ao ponto', 'Detalhado', 'Informal', 'Executivo'],
    kind: 'general',
  },
  {
    id: 'q4-first-app',
    shortLabel: 'Primeiro app',
    question: 'Qual problema um primeiro mini-app resolveria para você?',
    placeholder: 'Ex.: Painel de clientes ativos, próximo contato e rascunho de mensagem...',
    chips: [
      'Clientes e follow-ups',
      'Organizador semanal',
      'Projetos e entregas',
      'Triagem e orçamentos',
    ],
    kind: 'general',
  },
];

// ============================================================================
// Flat, Cross-Provider Zod Schema (no z.record, no unions, no optional fields)
// ============================================================================

const GeneratedQuestionItemSchema = z.object({
  id: z.string(),
  shortLabel: z.string(),
  question: z.string(),
  placeholder: z.string(),
  chips: z.array(z.string()),
  kind: InterviewQuestionKindSchema,
  contextHint: z.string(),
});

const GeneratedQuestionsOutputSchema = z.object({
  questions: z.array(GeneratedQuestionItemSchema),
});

const MAX_TOTAL_QUESTIONS = 12;
const LLM_TIMEOUT_MS = 40_000;

function cloneDefaults(): InterviewQuestion[] {
  return DEFAULT_INTERVIEW_QUESTIONS.map((q) => ({
    ...q,
    chips: [...q.chips],
  }));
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
              `Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) ao gerar perguntas contextualizadas.`,
            ),
          );
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function inferDefaultContextHint(snapshot: PersonalHarnessSnapshot, sourceHint?: string): string {
  const hint = sourceHint?.trim();
  if (hint) {
    return hint.startsWith('Com base') || hint.startsWith('Baseado')
      ? hint
      : `Com base em ${hint}`;
  }

  const uploadMeta = snapshot.uploads
    .map((u) => `${u.detectedKind} ${u.filename}`.toLowerCase())
    .join(' ');

  if (uploadMeta.includes('whatsapp')) {
    return 'Com base nas conversas do WhatsApp';
  }
  if (
    uploadMeta.includes('google') ||
    uploadMeta.includes('gmail') ||
    uploadMeta.includes('calendar') ||
    uploadMeta.includes('drive')
  ) {
    return 'Com base no Google Workspace';
  }
  if (snapshot.uploads.length > 0) {
    return 'Baseado nos arquivos enviados';
  }
  return 'Com base na sua memória';
}

function buildCompactMemoryPrompt(params: {
  snapshot: PersonalHarnessSnapshot;
  answeredQuestions: InterviewQuestion[];
  unansweredCount: number;
  targetNewCount: number;
  expandingAfterAllAnswered: boolean;
  sourceHint?: string;
}): string {
  const {
    snapshot,
    answeredQuestions,
    targetNewCount,
    expandingAfterAllAnswered,
    sourceHint,
  } = params;

  const sections: string[] = [];

  sections.push(
    [
      `=== TAREFA ===`,
      `Gere exatamente ${targetNewCount} pergunta(s) contextualizada(s) em português do Brasil.`,
      expandingAfterAllAnswered
        ? 'O usuário já respondeu às perguntas anteriores. Crie perguntas NOVAS de aprofundamento (confirm ou explore) sobre aspectos ainda pouco explorados na memória.'
        : 'Estas perguntas substituirão os espaços ainda NÃO respondidos. Misture confirmação de fatos reais observados (confirm) com abertura de lacunas ainda ausentes na memória (explore).',
      sourceHint ? `Origem recente da atualização: ${sourceHint}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  );

  if (snapshot.uploads.length > 0) {
    const uploadsLines = snapshot.uploads
      .slice(0, 12)
      .map((u) => `- ${u.filename} (tipo: ${u.detectedKind}, ${u.charCount} chars)`)
      .join('\n');
    sections.push(`=== FONTES E ARQUIVOS IMPORTADOS ===\n${uploadsLines}`);
  }

  const byFolder = new Map<OkfFolder, OkfConcept[]>();
  for (const folder of OKF_FOLDERS) {
    byFolder.set(folder, []);
  }
  for (const concept of snapshot.privateConcepts) {
    byFolder.get(concept.folder)?.push(concept);
  }

  const folderSummaries: string[] = [];
  const emptyFolders: string[] = [];
  for (const folder of OKF_FOLDERS) {
    const items = byFolder.get(folder) ?? [];
    if (items.length === 0) {
      emptyFolders.push(folder);
      continue;
    }
    const lines = items
      .slice(0, 8)
      .map((c) => {
        const snippet = c.summary.trim() || c.body.slice(0, 180).replace(/\s+/g, ' ').trim();
        const tags = c.tags.length > 0 ? ` [${c.tags.slice(0, 4).join(', ')}]` : '';
        return `  - ${c.title}${tags}: ${snippet}`;
      })
      .join('\n');
    folderSummaries.push(`Pasta "${folder}" (${items.length}):\n${lines}`);
  }

  if (folderSummaries.length > 0) {
    sections.push(`=== MEMÓRIA PRIVADA (CONCEITOS) ===\n${folderSummaries.join('\n')}`);
  }
  if (emptyFolders.length > 0) {
    sections.push(
      `=== LACUNAS NA MEMÓRIA (PASTAS AINDA VAZIAS) ===\n${emptyFolders.join(', ')}`,
    );
  }

  if (snapshot.skills.length > 0) {
    const skillsLines = snapshot.skills
      .slice(0, 10)
      .map((s) => `- ${s.name}: ${s.description} (gatilhos: ${s.triggers.slice(0, 3).join(', ')})`)
      .join('\n');
    sections.push(`=== REGRAS E HABILIDADES DA IA ===\n${skillsLines}`);
  }

  if (snapshot.agentMd.trim()) {
    sections.push(`=== GUIA DO ASSISTENTE (AGENT.MD) ===\n${snapshot.agentMd.slice(0, 1400)}`);
  }

  if (snapshot.interview.answers.length > 0) {
    const answersLines = snapshot.interview.answers
      .map((a) => `- [${a.questionId}] Pergunta: ${a.question}\n  Resposta: ${a.answer}`)
      .join('\n');
    sections.push(
      `=== RESPOSTAS JÁ DADAS PELO USUÁRIO (NÃO PERGUNTE ISSO NOVAMENTE) ===\n${answersLines}`,
    );
  }

  if (answeredQuestions.length > 0) {
    const covered = answeredQuestions.map((q) => `- (${q.id}) ${q.shortLabel}: ${q.question}`).join('\n');
    sections.push(`=== PERGUNTAS JÁ RESPONDIDAS QUE SERÃO MANTIDAS INTACTAS ===\n${covered}`);
  }

  return sections.join('\n\n').slice(0, 28_000);
}

function normalizeShortLabel(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/\s+/g, ' ');
  if (!cleaned) return fallback;
  const words = cleaned.split(' ').slice(0, 2).join(' ');
  return words.length <= 22 ? words : words.slice(0, 22).trim();
}

function normalizeChips(rawChips: string[]): string[] {
  const seen = new Set<string>();
  const chips: string[] = [];
  for (const item of rawChips) {
    const clean = item.trim().replace(/\s+/g, ' ');
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    chips.push(clean.length > 42 ? clean.slice(0, 42).trim() : clean);
    if (chips.length >= 5) break;
  }
  return chips;
}

function allocateUniqueId(rawId: string, fallbackBase: string, usedIds: Set<string>): string {
  const base = toSafeSlug(rawId || fallbackBase, 'pergunta').slice(0, 40) || 'pergunta';
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  let suffix = 2;
  while (usedIds.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  const candidate = `${base}-${suffix}`;
  usedIds.add(candidate);
  return candidate;
}

function sanitizeGeneratedQuestions(
  rawItems: z.infer<typeof GeneratedQuestionItemSchema>[],
  usedIds: Set<string>,
  defaultContextHint: string,
  targetCount: number,
): InterviewQuestion[] {
  const result: InterviewQuestion[] = [];

  for (let i = 0; i < rawItems.length && result.length < targetCount; i++) {
    const raw = rawItems[i];
    const questionText = raw.question.trim();
    if (!questionText) continue;

    const shortLabel = normalizeShortLabel(raw.shortLabel, `Tema ${result.length + 1}`);
    const id = allocateUniqueId(raw.id || shortLabel, `ctx-${result.length + 1}`, usedIds);
    const chips = normalizeChips(raw.chips);
    const placeholder =
      raw.placeholder.trim() || 'Ex.: Conte em poucas palavras como isso funciona na sua rotina...';
    const contextHint = raw.contextHint.trim() || defaultContextHint;

    result.push({
      id,
      shortLabel,
      question: questionText,
      placeholder,
      chips:
        chips.length >= 2
          ? chips
          : ['Sim, faz sentido', 'Parcialmente', 'Quero ajustar isso'],
      kind: raw.kind,
      contextHint,
    });
  }

  return result;
}

function mergeFinalQuestions(params: {
  latestQuestions: InterviewQuestion[];
  latestAnsweredIds: Set<string>;
  generated: InterviewQuestion[];
  expandingAfterAllAnswered: boolean;
}): InterviewQuestion[] {
  const { latestQuestions, latestAnsweredIds, generated, expandingAfterAllAnswered } = params;

  if (expandingAfterAllAnswered) {
    // Keep every existing question intact and append new deep-dive questions
    const usedIds = new Set(latestQuestions.map((q) => q.id));
    const appended: InterviewQuestion[] = [];
    for (const q of generated) {
      if (usedIds.has(q.id) || latestAnsweredIds.has(q.id)) {
        const uniqueId = allocateUniqueId(q.id, 'extra', usedIds);
        appended.push({ ...q, id: uniqueId });
      } else {
        usedIds.add(q.id);
        appended.push(q);
      }
    }
    return [...latestQuestions, ...appended].slice(0, MAX_TOTAL_QUESTIONS);
  }

  // Replace unanswered slots in-place while preserving every answered question intact
  const usedIds = new Set<string>();
  for (const q of latestQuestions) {
    if (latestAnsweredIds.has(q.id)) {
      usedIds.add(q.id);
    }
  }

  const nextList: InterviewQuestion[] = [];
  let genCursor = 0;

  for (const slot of latestQuestions) {
    if (latestAnsweredIds.has(slot.id)) {
      nextList.push(slot);
      continue;
    }

    const candidate = generated[genCursor];
    if (candidate) {
      genCursor += 1;
      const safeId =
        usedIds.has(candidate.id) || latestAnsweredIds.has(candidate.id)
          ? allocateUniqueId(candidate.id, slot.id, usedIds)
          : (usedIds.add(candidate.id), candidate.id);
      nextList.push({ ...candidate, id: safeId });
    } else {
      const safeId = usedIds.has(slot.id)
        ? allocateUniqueId(slot.id, 'pergunta', usedIds)
        : (usedIds.add(slot.id), slot.id);
      nextList.push({ ...slot, id: safeId });
    }
  }

  // If existing list had fewer than 4 questions, top up with any extra generated items (up to 4)
  while (nextList.length < 4 && genCursor < generated.length) {
    const candidate = generated[genCursor];
    genCursor += 1;
    const safeId =
      usedIds.has(candidate.id) || latestAnsweredIds.has(candidate.id)
        ? allocateUniqueId(candidate.id, 'pergunta', usedIds)
        : (usedIds.add(candidate.id), candidate.id);
    nextList.push({ ...candidate, id: safeId });
  }

  return nextList;
}

// ============================================================================
// Public Service API
// ============================================================================

export async function refreshContextualInterviewQuestions(options?: {
  sourceHint?: string;
}): Promise<InterviewState> {
  const snapshot = await harnessStorage.getPersonalSnapshot();
  const currentInterview = snapshot.interview;

  const hasMemoryContext =
    snapshot.privateConcepts.length > 0 ||
    snapshot.skills.length > 0 ||
    snapshot.uploads.length > 0 ||
    currentInterview.answers.some((a) => a.answer.trim().length > 0);

  // Empty memory -> guarantee clean default questions and return without LLM call
  if (!hasMemoryContext) {
    const now = new Date().toISOString();
    const defaults = cloneDefaults();
    const alreadyDefaults =
      currentInterview.questions &&
      currentInterview.questions.length === defaults.length &&
      currentInterview.questions.every((q, idx) => q.id === defaults[idx].id && q.kind === 'general');

    const nextState: InterviewState = {
      ...currentInterview,
      questions: defaults,
      questionsUpdatedAt: currentInterview.questionsUpdatedAt ?? now,
      updatedAt: currentInterview.updatedAt || now,
    };

    if (!alreadyDefaults) {
      await harnessStorage.writeInterview(nextState);
    }
    return nextState;
  }

  const existingQuestions =
    currentInterview.questions && currentInterview.questions.length > 0
      ? currentInterview.questions
      : cloneDefaults();

  // No active API key -> keep existing questions (or defaults) cleanly without error
  const config = await getRuntimeConfig();
  if (!getActiveApiKey(config)) {
    const now = new Date().toISOString();
    const nextState: InterviewState = {
      ...currentInterview,
      questions: existingQuestions,
      questionsUpdatedAt: currentInterview.questionsUpdatedAt ?? now,
    };
    if (!currentInterview.questions || currentInterview.questions.length === 0) {
      await harnessStorage.writeInterview(nextState);
    }
    return nextState;
  }

  const answeredIds = new Set(
    currentInterview.answers
      .filter((a) => a.answer.trim().length > 0)
      .map((a) => a.questionId),
  );
  const answeredQuestions = existingQuestions.filter((q) => answeredIds.has(q.id));
  const unansweredQuestions = existingQuestions.filter((q) => !answeredIds.has(q.id));
  const expandingAfterAllAnswered = unansweredQuestions.length === 0;

  if (expandingAfterAllAnswered && existingQuestions.length >= MAX_TOTAL_QUESTIONS) {
    return {
      ...currentInterview,
      questions: existingQuestions,
    };
  }

  const targetNewCount = expandingAfterAllAnswered
    ? Math.min(2, MAX_TOTAL_QUESTIONS - existingQuestions.length)
    : Math.min(4, Math.max(unansweredQuestions.length, Math.max(1, 4 - answeredQuestions.length)));

  const prompt = buildCompactMemoryPrompt({
    snapshot,
    answeredQuestions,
    unansweredCount: unansweredQuestions.length,
    targetNewCount,
    expandingAfterAllAnswered,
    sourceHint: options?.sourceHint,
  });

  const output = await withTimeout(
    modelFactory.generateStructuredObject({
      role: 'fast',
      schema: GeneratedQuestionsOutputSchema,
      temperature: 0.4,
      system: [
        'Você é o agente de entrevista adaptativa do FANYA.',
        'Seu objetivo é criar perguntas rápidas altamente contextualizadas com base na memória atual do usuário (arquivos enviados, conversas do WhatsApp, Google sincronizado, conceitos privados, regras e respostas anteriores).',
        'Regras obrigatórias:',
        '- Escreva em português do Brasil natural, acolhedor, direto e sem jargão técnico (nunca diga "OKF", "harness" ou "prompt").',
        '- Seja específico: cite nomes reais de projetos, rotinas, pessoas ou ferramentas presentes na memória quando fizer perguntas de confirmação (`kind: "confirm"`).',
        '- Use `kind: "explore"` para preencher lacunas importantes que ainda não apareceram na memória (ex.: preferências de comunicação, prioridades atuais, ferramentas ou qual mini-app ajudaria mais).',
        '- Use `kind: "general"` apenas se houver pouquíssimo contexto disponível.',
        '- NUNCA repita perguntas que o usuário já respondeu.',
        '- `id`: slug minúsculo curto sem acentos e único (ex.: "prioridade-projetos", "estilo-respostas").',
        '- `shortLabel`: 1 a 2 palavras curtas para o rótulo da etapa (ex.: "Projetos", "Rotina", "Estilo", "Primeiro app").',
        '- `question`: pergunta objetiva de 1 a 2 frases.',
        '- `placeholder`: exemplo realista de resposta começando com "Ex.: ..." ligado ao contexto real do usuário.',
        '- `chips`: de 3 a 5 opções curtas (até ~35 caracteres cada) que o usuário pode clicar rapidamente, contextualizadas com os dados reais da memória.',
        '- `contextHint`: dica curta de origem (ex.: "Baseado nos arquivos enviados", "Com base no WhatsApp", "Com base no Google Workspace", "Com base na sua memória").',
      ].join('\n'),
      prompt,
    }),
    LLM_TIMEOUT_MS,
  );

  const defaultContextHint = inferDefaultContextHint(snapshot, options?.sourceHint);

  // Re-read interview right before persisting so we never overwrite answers submitted concurrently
  const latestInterview = await harnessStorage.readInterview();
  const latestQuestions =
    latestInterview.questions && latestInterview.questions.length > 0
      ? latestInterview.questions
      : cloneDefaults();

  const latestAnsweredIds = new Set(
    latestInterview.answers
      .filter((a) => a.answer.trim().length > 0)
      .map((a) => a.questionId),
  );

  const reservedIds = new Set<string>([
    ...latestAnsweredIds,
    ...latestQuestions.filter((q) => latestAnsweredIds.has(q.id)).map((q) => q.id),
  ]);

  const sanitized = sanitizeGeneratedQuestions(
    output.questions,
    reservedIds,
    defaultContextHint,
    targetNewCount,
  );

  const finalQuestions =
    sanitized.length > 0
      ? mergeFinalQuestions({
          latestQuestions,
          latestAnsweredIds,
          generated: sanitized,
          expandingAfterAllAnswered,
        })
      : latestQuestions;

  const hasNewUnanswered = finalQuestions.some((q) => !latestAnsweredIds.has(q.id));
  const now = new Date().toISOString();

  const nextState: InterviewState = {
    completed:
      expandingAfterAllAnswered && sanitized.length > 0 && hasNewUnanswered
        ? false
        : latestInterview.completed,
    answers: latestInterview.answers,
    questions: finalQuestions,
    questionsUpdatedAt: now,
    updatedAt: now,
  };

  await harnessStorage.writeInterview(nextState);
  return nextState;
}

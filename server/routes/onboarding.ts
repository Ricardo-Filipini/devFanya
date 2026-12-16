import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import {
  type InterviewAnswer,
  type InterviewState,
  UrlImportRequestSchema,
} from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from '../services/config.js';
import {
  getSamplePackFiles,
  type IncomingFileInput,
  MAX_FILE_SIZE_BYTES,
  parseUploadedFiles,
} from '../services/fileParser.js';
import { harnessStorage } from '../services/harnessStorage.js';
import { refreshContextualInterviewQuestions } from '../services/interviewQuestions.js';
import {
  getOnboardingJob,
  OnboardingAgentNameSchema,
  retrySingleAgent,
  startFromFiles,
  startFromInterviewAnswer,
  subscribeOnboardingJob,
} from '../services/onboardingOrchestrator.js';
import { importUrlToMemory, UrlImportError } from '../services/urlImporter.js';

export const onboardingRoutes = new Hono();

const InterviewSubmitSchema = z.object({
  questionId: z.string().min(1),
  question: z.string().min(1),
  answer: z.string(),
  completed: z.boolean().optional(),
});

const InterviewRefreshSchema = z.object({
  sourceHint: z.string().optional(),
});

const RetryAgentSchema = z.object({
  agent: OnboardingAgentNameSchema,
});

function isFileLike(value: unknown): value is File {
  return (
    typeof value === 'object' &&
    value !== null &&
    'arrayBuffer' in value &&
    typeof (value as File).arrayBuffer === 'function' &&
    'name' in value &&
    typeof (value as File).name === 'string'
  );
}

async function appendUploadsHistory(
  newUploads: Awaited<ReturnType<typeof parseUploadedFiles>>['uploads'],
): Promise<void> {
  const existing = await harnessStorage.readUploads();
  const combined = [...newUploads, ...existing].slice(0, 50);
  await harnessStorage.writeUploads(combined);
}

// POST /api/onboarding/upload
onboardingRoutes.post('/upload', async (c) => {
  let formData: FormData;
  try {
    formData = await c.req.formData();
  } catch {
    return c.json(
      { error: 'Envie os arquivos usando multipart/form-data no campo "files".' },
      400,
    );
  }

  const rawEntries = [...formData.getAll('files'), ...formData.getAll('file')];
  const fileEntries = rawEntries.filter(isFileLike);

  if (fileEntries.length === 0) {
    return c.json({ error: 'Nenhum arquivo enviado no campo "files".' }, 400);
  }

  const incoming: IncomingFileInput[] = [];
  for (const file of fileEntries) {
    if (file.size > MAX_FILE_SIZE_BYTES) {
      return c.json(
        {
          error: `O arquivo "${file.name}" excede o limite de 25 MB.`,
        },
        400,
      );
    }
    const ab = await file.arrayBuffer();
    incoming.push({
      filename: file.name || 'arquivo.txt',
      mimeType: file.type || 'text/plain',
      sizeBytes: ab.byteLength,
      buffer: new Uint8Array(ab),
    });
  }

  const parsed = await parseUploadedFiles(incoming);
  await appendUploadsHistory(parsed.uploads);

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  return c.json({
    uploads: parsed.uploads,
    stats: parsed.stats,
    jobId,
  });
});

// POST /api/onboarding/import-url
onboardingRoutes.post('/import-url', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = UrlImportRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message;
    return c.json(
      {
        error: firstIssue || 'Informe uma URL válida começando com http:// ou https://',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await importUrlToMemory(parsed.data.url);
    return c.json(result);
  } catch (err) {
    if (err instanceof UrlImportError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 502 | 504);
    }
    const message = err instanceof Error ? err.message : 'Falha ao importar conteúdo da URL.';
    return c.json({ error: message }, 502);
  }
});

// POST /api/onboarding/sample-pack
onboardingRoutes.post('/sample-pack', async (c) => {
  const sampleFiles = getSamplePackFiles();
  const parsed = await parseUploadedFiles(sampleFiles);
  await appendUploadsHistory(parsed.uploads);

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  return c.json({
    uploads: parsed.uploads,
    stats: parsed.stats,
    jobId,
  });
});

// POST /api/onboarding/import-url
onboardingRoutes.post('/import-url', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = UrlImportRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message;
    return c.json(
      {
        error: firstIssue || 'Informe uma URL válida começando com http:// ou https://',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await importUrlToMemory(parsed.data.url);
    return c.json(result);
  } catch (err) {
    if (err instanceof UrlImportError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 502 | 504);
    }
    const message = err instanceof Error ? err.message : 'Falha ao importar conteúdo da URL.';
    return c.json({ error: message }, 502);
  }
});

// POST /api/onboarding/interview
onboardingRoutes.post('/interview', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = InterviewSubmitSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Dados inválidos para a resposta da entrevista.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const { questionId, question, answer, completed } = parsed.data;
  const now = new Date().toISOString();
  const current = await harnessStorage.readInterview();

  const savedAnswer: InterviewAnswer = {
    questionId: questionId.trim(),
    question: question.trim(),
    answer: answer.trim(),
    updatedAt: now,
  };

  const existingIdx = current.answers.findIndex((a) => a.questionId === savedAnswer.questionId);
  const nextAnswers = [...current.answers];
  if (existingIdx >= 0) {
    nextAnswers[existingIdx] = savedAnswer;
  } else {
    nextAnswers.push(savedAnswer);
  }

  const nextState: InterviewState = {
    completed: completed ?? current.completed,
    answers: nextAnswers,
    questions: current.questions,
    questionsUpdatedAt: current.questionsUpdatedAt,
    updatedAt: now,
  };

  await harnessStorage.writeInterview(nextState);

  const jobId =
    savedAnswer.answer.length > 0
      ? await startFromInterviewAnswer(savedAnswer, nextState)
      : null;

  return c.json({
    interview: nextState,
    jobId,
  });
});

// POST /api/onboarding/interview/refresh
onboardingRoutes.post('/interview/refresh', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = InterviewRefreshSchema.safeParse(rawBody);
  const sourceHint = parsed.success ? parsed.data.sourceHint : undefined;

  try {
    const interview = await refreshContextualInterviewQuestions({ sourceHint });
    return c.json({ interview });
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : 'Não foi possível atualizar as perguntas com base na memória.';
    return c.json({ error: message }, 502);
  }
});

// POST /api/onboarding/retry-agent
onboardingRoutes.post('/retry-agent', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = RetryAgentSchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Agente inválido. Use: perfil, rotinas, pessoas ou curador.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const config = await getRuntimeConfig();
  if (!getActiveApiKey(config)) {
    return c.json(
      {
        error:
          'Nenhuma API key configurada para o provedor ativo. Abra "Configurar IA" para configurar sua chave.',
      },
      400,
    );
  }

  const jobId = await retrySingleAgent(parsed.data.agent);
  return c.json({ jobId });
});

// GET /api/onboarding/jobs/:jobId/events
onboardingRoutes.get('/jobs/:jobId/events', (c) => {
  const jobId = c.req.param('jobId');
  const job = getOnboardingJob(jobId);

  if (!job) {
    return c.json({ error: 'Job de onboarding não encontrado.' }, 404);
  }

  c.header('Content-Type', 'text/event-stream');
  c.header('Cache-Control', 'no-cache');
  c.header('Connection', 'keep-alive');
  c.header('X-Accel-Buffering', 'no');

  return streamSSE(c, async (stream) => {
    let cursor = 0;
    let closed = false;
    let flushing = false;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });

    const finish = () => {
      if (closed) return;
      closed = true;
      resolveDone();
    };

    const flushPending = async (): Promise<void> => {
      if (flushing || closed) return;
      flushing = true;
      try {
        while (!closed && cursor < job.events.length) {
          const ev = job.events[cursor];
          cursor += 1;
          await stream.writeSSE({
            id: String(cursor),
            data: JSON.stringify(ev),
          });
          if (ev.status === 'done') {
            finish();
            return;
          }
        }
        if (job.status !== 'running' && cursor >= job.events.length) {
          finish();
        }
      } catch {
        finish();
      } finally {
        flushing = false;
        if (!closed && cursor < job.events.length) {
          void flushPending();
        }
      }
    };

    const unsubscribe = subscribeOnboardingJob(jobId, () => {
      void flushPending();
    });

    const heartbeat = setInterval(() => {
      if (closed) return;
      void stream.write(': ping\n\n').catch(() => {
        finish();
      });
    }, 15_000);

    stream.onAbort(() => {
      finish();
    });

    try {
      await flushPending();
      if (!closed) {
        await donePromise;
      }
    } finally {
      clearInterval(heartbeat);
      unsubscribe();
    }
  });
});

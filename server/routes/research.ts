import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';
import { ResearchRunRequestSchema } from '../../shared/contracts.js';
import {
  AcceptResearchFindingEditsSchema,
  acceptResearchFinding,
  deleteResearchFinding,
  dismissResearchFinding,
  getResearchJob,
  listResearchFindings,
  ResearchServiceError,
  startWebResearchRun,
  subscribeResearchJob,
} from '../services/webResearch.js';

export const researchRoutes = new Hono();

async function parseOptionalJsonBody(
  readText: () => Promise<string>,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const rawText = await readText().catch(() => '');
  if (!rawText.trim()) {
    return { ok: true, value: {} };
  }
  try {
    return { ok: true, value: JSON.parse(rawText) };
  } catch {
    return { ok: false, error: 'Corpo JSON inválido.' };
  }
}

// GET /api/research/findings
researchRoutes.get('/findings', async (c) => {
  const findings = await listResearchFindings();
  return c.json({ findings });
});

// POST /api/research/run
researchRoutes.post('/run', async (c) => {
  const bodyResult = await parseOptionalJsonBody(() => c.req.text());
  if (!bodyResult.ok) {
    return c.json({ error: bodyResult.error }, 400);
  }

  const parsed = ResearchRunRequestSchema.safeParse(bodyResult.value ?? {});
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para iniciar a pesquisa web.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const jobId = await startWebResearchRun(parsed.data);
    return c.json({ jobId });
  } catch (err) {
    if (err instanceof ResearchServiceError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// GET /api/research/jobs/:jobId/events
researchRoutes.get('/jobs/:jobId/events', (c) => {
  const jobId = c.req.param('jobId');
  const job = getResearchJob(jobId);

  if (!job) {
    return c.json({ error: 'Job de pesquisa web não encontrado.' }, 404);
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
          if (ev.stage === 'done' || ev.stage === 'error') {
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

    const unsubscribe = subscribeResearchJob(jobId, () => {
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

// POST /api/research/findings/:id/accept
researchRoutes.post('/findings/:id/accept', async (c) => {
  const id = c.req.param('id');
  const bodyResult = await parseOptionalJsonBody(() => c.req.text());
  if (!bodyResult.ok) {
    return c.json({ error: bodyResult.error }, 400);
  }

  const parsed = AcceptResearchFindingEditsSchema.safeParse(bodyResult.value ?? {});
  if (!parsed.success) {
    return c.json(
      {
        error: 'Edições inválidas ao confirmar achado da pesquisa.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await acceptResearchFinding(id, parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof ResearchServiceError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// POST /api/research/findings/:id/dismiss
researchRoutes.post('/findings/:id/dismiss', async (c) => {
  const id = c.req.param('id');
  try {
    const result = await dismissResearchFinding(id);
    return c.json(result);
  } catch (err) {
    if (err instanceof ResearchServiceError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// DELETE /api/research/findings/:id
researchRoutes.delete('/findings/:id', async (c) => {
  const id = c.req.param('id');
  try {
    const result = await deleteResearchFinding(id);
    return c.json(result);
  } catch (err) {
    if (err instanceof ResearchServiceError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

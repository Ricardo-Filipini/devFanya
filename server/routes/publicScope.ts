import { Hono } from 'hono';
import { z } from 'zod';
import { type OkfFolder, OkfFolderSchema, type PublicCandidate } from '../../shared/contracts.js';
import { harnessStorage } from '../services/harnessStorage.js';
import { computeTextDiff } from '../services/piiSanitizer.js';

export const publicScopeRoutes = new Hono();

const DiffRequestSchema = z.object({
  sanitizedText: z.string().optional(),
});

const PromoteRequestSchema = z.object({
  title: z.string().min(1).optional(),
  sanitizedText: z.string().min(1).optional(),
  folder: OkfFolderSchema.optional(),
});

function inferFolderFromSourcePath(sourcePath: string): OkfFolder {
  const lower = sourcePath.toLowerCase();
  if (lower.includes('/rotinas/') || lower.includes('rotina')) return 'rotinas';
  if (lower.includes('/pessoas/') || lower.includes('pessoa')) return 'pessoas';
  if (lower.includes('/projetos/') || lower.includes('projeto')) return 'projetos';
  return 'perfil';
}

function buildShortSummary(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned.length <= 140) return cleaned;
  return `${cleaned.slice(0, 137).trimEnd()}...`;
}

// GET /api/public-scope/candidates
publicScopeRoutes.get('/candidates', async (c) => {
  const [candidates, promoted] = await Promise.all([
    harnessStorage.readPublicCandidates(),
    harnessStorage.listConcepts('public'),
  ]);

  return c.json({
    candidates,
    promoted,
  });
});

// POST /api/public-scope/candidates/:id/diff
publicScopeRoutes.post('/candidates/:id/diff', async (c) => {
  const id = c.req.param('id');
  const candidates = await harnessStorage.readPublicCandidates();
  const candidate = candidates.find((item) => item.id === id);

  if (!candidate) {
    return c.json({ error: 'Candidato público não encontrado.' }, 404);
  }

  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = DiffRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return c.json(
      { error: 'Payload inválido para diff.', details: parsed.error.flatten() },
      400,
    );
  }

  const targetSanitized = parsed.data.sanitizedText ?? candidate.sanitizedText;
  const changes = computeTextDiff(candidate.originalSnippet, targetSanitized);

  return c.json({ changes });
});

// POST /api/public-scope/candidates/:id/promote
publicScopeRoutes.post('/candidates/:id/promote', async (c) => {
  const id = c.req.param('id');
  const candidates = await harnessStorage.readPublicCandidates();
  const idx = candidates.findIndex((item) => item.id === id);

  if (idx === -1) {
    return c.json({ error: 'Candidato público não encontrado.' }, 404);
  }

  const rawBody = await c.req.json().catch(() => ({}));
  const parsed = PromoteRequestSchema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    return c.json(
      { error: 'Dados inválidos para publicação no escopo público.', details: parsed.error.flatten() },
      400,
    );
  }

  const current = candidates[idx];
  const finalTitle = (parsed.data.title ?? current.title).trim();
  const finalSanitizedText = (parsed.data.sanitizedText ?? current.sanitizedText).trim();
  const targetFolder = parsed.data.folder ?? inferFolderFromSourcePath(current.sourcePath);

  if (!finalTitle || !finalSanitizedText) {
    return c.json({ error: 'Título e texto sanitizado não podem ficar vazios.' }, 400);
  }

  const { concept } = await harnessStorage.upsertConcept('public', targetFolder, current.id, {
    title: finalTitle,
    tags: ['publico', targetFolder],
    summary: buildShortSummary(finalSanitizedText),
    body: finalSanitizedText,
    source: 'public-scope-review',
    editedByUser: true,
  });

  const updatedCandidate: PublicCandidate = {
    ...current,
    title: finalTitle,
    sanitizedText: finalSanitizedText,
    status: 'promoted',
  };

  const nextCandidates = [...candidates];
  nextCandidates[idx] = updatedCandidate;
  await harnessStorage.writePublicCandidates(nextCandidates);

  return c.json({
    concept,
    candidate: updatedCandidate,
  });
});

// POST /api/public-scope/candidates/:id/dismiss
publicScopeRoutes.post('/candidates/:id/dismiss', async (c) => {
  const id = c.req.param('id');
  const candidates = await harnessStorage.readPublicCandidates();
  const idx = candidates.findIndex((item) => item.id === id);

  if (idx === -1) {
    return c.json({ error: 'Candidato público não encontrado.' }, 404);
  }

  const updatedCandidate: PublicCandidate = {
    ...candidates[idx],
    status: 'dismissed',
  };

  const nextCandidates = [...candidates];
  nextCandidates[idx] = updatedCandidate;
  await harnessStorage.writePublicCandidates(nextCandidates);

  return c.json({ candidate: updatedCandidate });
});

// DELETE /api/public-scope/concepts/:folder/:id
publicScopeRoutes.delete('/concepts/:folder/:id', async (c) => {
  const folderResult = OkfFolderSchema.safeParse(c.req.param('folder'));
  if (!folderResult.success) {
    return c.json(
      { error: 'Pasta OKF inválida. Use perfil, rotinas, pessoas ou projetos.' },
      400,
    );
  }

  const id = c.req.param('id');
  const deleted = await harnessStorage.deleteConcept('public', folderResult.data, id, {
    recordTombstone: true,
  });

  if (!deleted) {
    return c.json({ error: 'Conceito público não encontrado.' }, 404);
  }

  return c.json({ ok: true });
});

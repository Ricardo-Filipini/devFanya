import { Hono } from 'hono';
import { z } from 'zod';
import { OkfFolderSchema, type AppSummary } from '../../shared/contracts.js';
import {
  applyFix,
  deleteApp,
  discardFix,
  editApp,
  proposeFix,
  renderAppPackage,
  restoreRevision,
} from '../services/appEditor.js';
import { generateApp } from '../services/appGenerator.js';
import { toSafeSlug } from '../services/fsUtils.js';
import { harnessStorage } from '../services/harnessStorage.js';
import { ensureCanaryApp, issueSessionToken } from '../services/sandboxRuntime.js';

export const appsRoutes = new Hono();

const GenerateAppBodySchema = z.object({
  ideaId: z.string().optional(),
  title: z.string().min(1, 'Título do app é obrigatório.'),
  prompt: z.string().min(1, 'Descrição/objetivo do app é obrigatório.'),
  selectedScopes: z.array(OkfFolderSchema).default([]),
});

const EditAppBodySchema = z.object({
  instruction: z.string().min(1, 'Descreva a alteração desejada.'),
});

const ProposeFixBodySchema = z.object({
  errorMessage: z.string().min(1, 'Mensagem de erro é obrigatória.'),
  stack: z.string().optional(),
});

// GET /api/apps -> { apps }
appsRoutes.get('/', async (c) => {
  const apps = await harnessStorage.listApps();
  return c.json({ apps });
});

// POST /api/apps/canary -> { app }
appsRoutes.post('/canary', async (c) => {
  const app = await ensureCanaryApp();
  const manifest = await harnessStorage.readAppManifest(app.id, 'draft');
  return c.json({ app, manifest: manifest ?? undefined });
});

// POST /api/apps/generate -> { app, manifest, usedContextNodes, summary }
appsRoutes.post('/generate', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = GenerateAppBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Dados inválidos para gerar o aplicativo.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const result = await generateApp(parsed.data);
  return c.json(result);
});

// GET /api/apps/:id -> { summary, manifest, revisions, pendingProposal, sessionToken }
appsRoutes.get('/:id', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const manifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifest) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const [activeState, revisions, pendingProposal] = await Promise.all([
    harnessStorage.readActiveState(safeId),
    harnessStorage.listRevisions(safeId),
    harnessStorage.readPendingProposal(safeId),
  ]);

  const summary: AppSummary = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    requestedPersonalScopes: manifest.requestedPersonalScopes,
    collectionsCount: manifest.collections.length,
    revisionsCount: revisions.length,
    activeRevisionId: activeState?.activeRevisionId ?? undefined,
    hasPendingProposal: Boolean(pendingProposal),
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
  };

  const sessionToken = issueSessionToken(safeId);

  return c.json({
    summary,
    manifest,
    revisions,
    pendingProposal,
    sessionToken,
  });
});

// GET /api/apps/:id/render?source=draft|proposal -> { srcdoc, sessionToken, source }
appsRoutes.get('/:id/render', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const manifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifest) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const rawSource = c.req.query('source');
  const requestedSource: 'draft' | 'proposal' = rawSource === 'proposal' ? 'proposal' : 'draft';

  const rendered = await renderAppPackage(safeId, requestedSource);
  return c.json(rendered);
});

// POST /api/apps/:id/edit -> { revision, manifest, srcdoc, sessionToken }
appsRoutes.post('/:id/edit', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const rawBody = await c.req.json().catch(() => null);
  const parsed = EditAppBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Instrução de edição inválida.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const manifestExists = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifestExists) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const { revision, manifest } = await editApp(safeId, parsed.data.instruction);
  const { srcdoc, sessionToken } = await renderAppPackage(safeId, 'draft');

  return c.json({
    revision,
    manifest,
    srcdoc,
    sessionToken,
  });
});

// POST /api/apps/:id/propose-fix -> { proposal, srcdoc, sessionToken }
appsRoutes.post('/:id/propose-fix', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const rawBody = await c.req.json().catch(() => null);
  const parsed = ProposeFixBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Detalhes do erro inválidos.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const manifestExists = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifestExists) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const { proposal } = await proposeFix(safeId, parsed.data);
  const { srcdoc, sessionToken } = await renderAppPackage(safeId, 'proposal');

  return c.json({
    proposal,
    srcdoc,
    sessionToken,
  });
});

// POST /api/apps/:id/apply-fix -> { revision, srcdoc, sessionToken }
appsRoutes.post('/:id/apply-fix', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const pending = await harnessStorage.readPendingProposal(safeId);
  if (!pending) {
    return c.json({ error: 'Nenhuma correção pendente encontrada para este app.' }, 404);
  }

  const { revision } = await applyFix(safeId);
  const { srcdoc, sessionToken } = await renderAppPackage(safeId, 'draft');

  return c.json({
    revision,
    srcdoc,
    sessionToken,
  });
});

// POST /api/apps/:id/discard-fix -> { ok: true, srcdoc, sessionToken }
appsRoutes.post('/:id/discard-fix', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const manifestExists = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifestExists) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  await discardFix(safeId);
  const { srcdoc, sessionToken } = await renderAppPackage(safeId, 'draft');

  return c.json({
    ok: true,
    srcdoc,
    sessionToken,
  });
});

// POST /api/apps/:id/revisions/:revId/restore -> { ok: true, activeRevisionId, srcdoc, sessionToken }
appsRoutes.post('/:id/revisions/:revId/restore', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const revId = c.req.param('revId');

  const manifestExists = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifestExists) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const result = await restoreRevision(safeId, revId);
  const { srcdoc, sessionToken } = await renderAppPackage(safeId, 'draft');

  return c.json({
    ok: result.ok,
    activeRevisionId: result.activeRevisionId,
    srcdoc,
    sessionToken,
  });
});

// DELETE /api/apps/:id -> { ok: true }
appsRoutes.delete('/:id', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const manifestExists = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifestExists) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  await deleteApp(safeId);
  return c.json({ ok: true });
});

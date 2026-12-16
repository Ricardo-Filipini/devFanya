import { Hono } from 'hono';
import {
  OkfConceptUpsertInputSchema,
  OkfFolderSchema,
  PersonalSkillUpsertInputSchema,
} from '../../shared/contracts.js';
import { harnessStorage } from '../services/harnessStorage.js';

export const harnessRoutes = new Hono();

harnessRoutes.get('/personal', async (c) => {
  const snapshot = await harnessStorage.getPersonalSnapshot();
  return c.json(snapshot);
});

harnessRoutes.put('/personal/private/agent', async (c) => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.content !== 'string') {
    return c.json({ error: 'Campo "content" (string) é obrigatório.' }, 400);
  }
  await harnessStorage.writeAgentMd(body.content);
  return c.json({ ok: true, content: body.content });
});

harnessRoutes.put('/personal/private/okf/:folder/:id', async (c) => {
  const folderResult = OkfFolderSchema.safeParse(c.req.param('folder'));
  if (!folderResult.success) {
    return c.json({ error: 'Pasta OKF inválida. Use perfil, rotinas, pessoas ou projetos.' }, 400);
  }

  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const parsed = OkfConceptUpsertInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Dados inválidos para o conceito OKF.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const { concept } = await harnessStorage.upsertConcept('private', folderResult.data, id, {
    ...parsed.data,
    editedByUser: parsed.data.editedByUser ?? true,
    source: parsed.data.source ?? 'user',
  });

  return c.json(concept);
});

harnessRoutes.delete('/personal/private/okf/:folder/:id', async (c) => {
  const folderResult = OkfFolderSchema.safeParse(c.req.param('folder'));
  if (!folderResult.success) {
    return c.json({ error: 'Pasta OKF inválida.' }, 400);
  }

  const id = c.req.param('id');
  const deleted = await harnessStorage.deleteConcept('private', folderResult.data, id, {
    recordTombstone: true,
  });

  if (!deleted) {
    return c.json({ error: 'Conceito não encontrado.' }, 404);
  }

  return c.json({ ok: true, id, folder: folderResult.data });
});

harnessRoutes.put('/personal/private/skills/:id', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json().catch(() => null);
  const parsed = PersonalSkillUpsertInputSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Dados inválidos para a habilidade pessoal.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const { skill } = await harnessStorage.upsertSkill(id, {
    ...parsed.data,
    editedByUser: parsed.data.editedByUser ?? true,
    source: parsed.data.source ?? 'user',
  });

  return c.json(skill);
});

harnessRoutes.delete('/personal/private/skills/:id', async (c) => {
  const id = c.req.param('id');
  const deleted = await harnessStorage.deleteSkill(id, { recordTombstone: true });
  if (!deleted) {
    return c.json({ error: 'Habilidade não encontrada.' }, 404);
  }
  return c.json({ ok: true, id });
});

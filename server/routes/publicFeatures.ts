import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  askPublicAgent,
  forkSharedApp,
  getAppShareState,
  getMyPublicProfile,
  getPublicAgentByHandle,
  getSharedAppPublic,
  PublicShareError,
  setAppShareState,
  updateMyPublicProfile,
} from '../services/publicShare.js';

function handleRouteError(c: Context, err: unknown, fallbackMessage: string) {
  if (err instanceof PublicShareError) {
    return c.json({ error: err.message }, err.statusCode as 400 | 401 | 404 | 409 | 429 | 500 | 503);
  }
  const message = err instanceof Error ? err.message : fallbackMessage;
  return c.json({ error: message }, 500);
}

function extractClientIp(c: Context): string {
  const forwarded = c.req.header('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = c.req.header('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'local-client';
}

// ============================================================================
// Public Agent Routes (/api/public-agent)
// ============================================================================

export const publicAgentRoutes = new Hono();

// Register static /me routes BEFORE /:handle
publicAgentRoutes.get('/me', async (c) => {
  try {
    const profile = await getMyPublicProfile();
    return c.json(profile);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao carregar perfil público.');
  }
});

publicAgentRoutes.put('/me', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  if (!rawBody || typeof rawBody !== 'object') {
    return c.json({ error: 'Dados inválidos para atualizar o perfil público.' }, 400);
  }

  try {
    const profile = await updateMyPublicProfile(rawBody as Record<string, unknown>);
    return c.json(profile);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao salvar perfil público.');
  }
});

publicAgentRoutes.get('/:handle', async (c) => {
  const handle = c.req.param('handle');
  try {
    const data = await getPublicAgentByHandle(handle);
    return c.json(data);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao carregar agente público.');
  }
});

const PublicChatBodySchema = z.object({
  question: z.string().min(1).optional(),
  message: z.string().min(1).optional(),
});

publicAgentRoutes.post('/:handle/chat', async (c) => {
  const handle = c.req.param('handle');
  const rawBody = await c.req.json().catch(() => null);
  const parsed = PublicChatBodySchema.safeParse(rawBody);
  const question = parsed.success ? (parsed.data.question ?? parsed.data.message ?? '') : '';

  if (!question.trim()) {
    return c.json({ error: 'Envie uma pergunta no campo "question".' }, 400);
  }

  try {
    const result = await askPublicAgent(handle, question, extractClientIp(c));
    return c.json(result);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao consultar agente público.');
  }
});

// ============================================================================
// Shared Apps & Clean Fork Routes (/api/shared)
// ============================================================================

export const sharedAppsRoutes = new Hono();

const SetAppShareBodySchema = z.object({
  isShared: z.boolean(),
});

sharedAppsRoutes.get('/apps/:appId/share', async (c) => {
  const appId = c.req.param('appId');
  try {
    const state = await getAppShareState(appId);
    return c.json(state);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao consultar estado de compartilhamento.');
  }
});

sharedAppsRoutes.post('/apps/:appId/share', async (c) => {
  const appId = c.req.param('appId');
  const rawBody = await c.req.json().catch(() => null);
  const parsed = SetAppShareBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      { error: 'Campo "isShared" (boolean) é obrigatório.', details: parsed.error.flatten() },
      400,
    );
  }

  try {
    const state = await setAppShareState(appId, parsed.data.isShared);
    return c.json(state);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao atualizar compartilhamento do app.');
  }
});

sharedAppsRoutes.get('/:slug', async (c) => {
  const slug = c.req.param('slug');
  try {
    const payload = await getSharedAppPublic(slug);
    return c.json(payload);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao carregar aplicativo compartilhado.');
  }
});

sharedAppsRoutes.post('/:slug/fork', async (c) => {
  const slug = c.req.param('slug');
  try {
    const result = await forkSharedApp(slug);
    return c.json(result);
  } catch (err) {
    return handleRouteError(c, err, 'Erro ao copiar aplicativo para sua conta.');
  }
});

import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  clearChatHistory,
  dismissChatAction,
  executeChatAction,
  getChatState,
  PersonalChatError,
  sendPersonalChatMessage,
} from '../services/personalChat.js';

export const chatRoutes = new Hono();

const SendMessageBodySchema = z.object({
  content: z.string().trim().min(1, 'Escreva uma mensagem antes de enviar.'),
});

const ActionIdBodySchema = z.object({
  actionId: z.string().trim().min(1, 'Informe o actionId da ação.'),
});

function getRequestOrigin(c: Context): string {
  const forwardedHost = c.req.header('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || c.req.header('host')?.trim();
  const forwardedProto = c.req.header('x-forwarded-proto')?.split(',')[0]?.trim();

  if (host) {
    const proto = forwardedProto || (c.req.url.startsWith('https://') ? 'https' : 'http');
    return `${proto}://${host}`;
  }

  try {
    return new URL(c.req.url).origin;
  } catch {
    const port = Number(process.env.PORT) || 3000;
    return `http://localhost:${port}`;
  }
}

// GET /api/chat
chatRoutes.get('/', async (c) => {
  const origin = getRequestOrigin(c);
  const state = await getChatState(origin);
  return c.json(state);
});

// POST /api/chat/message
chatRoutes.post('/message', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = SendMessageBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Mensagem inválida. Envie um campo "content" não vazio.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    const result = await sendPersonalChatMessage(parsed.data.content, origin);
    return c.json(result);
  } catch (err) {
    if (err instanceof PersonalChatError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// POST /api/chat/actions/execute
chatRoutes.post('/actions/execute', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ActionIdBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Informe o "actionId" da ação que deseja executar.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    const result = await executeChatAction(parsed.data.actionId, origin);
    return c.json(result);
  } catch (err) {
    if (err instanceof PersonalChatError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// POST /api/chat/actions/dismiss
chatRoutes.post('/actions/dismiss', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = ActionIdBodySchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Informe o "actionId" da ação que deseja ignorar.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    const result = await dismissChatAction(parsed.data.actionId, origin);
    return c.json(result);
  } catch (err) {
    if (err instanceof PersonalChatError) {
      return c.json({ error: err.message }, err.statusCode);
    }
    throw err;
  }
});

// DELETE /api/chat/history
chatRoutes.delete('/history', async (c) => {
  const origin = getRequestOrigin(c);
  const result = await clearChatHistory(origin);
  return c.json(result);
});

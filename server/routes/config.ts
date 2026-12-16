import { Hono } from 'hono';
import { AppConfigUpdateSchema } from '../../shared/contracts.js';
import { getPublicConfig, updateConfig } from '../services/config.js';
import { modelFactory } from '../services/modelFactory.js';

export const configRoutes = new Hono();

configRoutes.get('/', async (c) => {
  const config = await getPublicConfig();
  return c.json(config);
});

configRoutes.put('/', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = AppConfigUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Configuração inválida.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const updated = await updateConfig(parsed.data);
  return c.json(updated);
});

configRoutes.post('/test', async (c) => {
  const result = await modelFactory.testConnection();
  return c.json(result, result.ok ? 200 : 400);
});

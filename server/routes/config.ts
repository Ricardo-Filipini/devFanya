import { Hono } from 'hono';
import { AppConfigUpdateSchema } from '../../shared/contracts.js';
import { getPublicConfig, updateConfig } from '../services/config.js';
import { modelFactory } from '../services/modelFactory.js';
import { searchOpenRouterModels } from '../services/openrouterCatalog.js';

export const configRoutes = new Hono();

configRoutes.get('/', async (c) => {
  const config = await getPublicConfig();
  return c.json(config);
});

configRoutes.get('/openrouter/models', async (c) => {
  const query = c.req.query('q') ?? '';
  const rawTier = c.req.query('tier');
  const tier: 'all' | 'free' | 'paid' =
    rawTier === 'free' || rawTier === 'paid' ? rawTier : 'all';

  const result = await searchOpenRouterModels(query, tier);
  return c.json(result);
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

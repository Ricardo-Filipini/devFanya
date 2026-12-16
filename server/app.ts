import { Hono } from 'hono';
import { getPublicConfig } from './services/config.js';
import { configRoutes } from './routes/config.js';
import { harnessRoutes } from './routes/harness.js';
import { onboardingRoutes } from './routes/onboarding.js';
import { publicScopeRoutes } from './routes/publicScope.js';
import { appsRoutes } from './routes/apps.js';
import { bridgeRoutes } from './routes/bridge.js';
import { advancedRoutes } from './routes/advanced.js';
import { connectorRoutes } from './routes/connectors.js';
import { researchRoutes } from './routes/research.js';
import { chatRoutes } from './routes/chat.js';
import { graphRoutes } from './routes/graph.js';
import { authRoutes } from './routes/auth.js';
import { publicAgentRoutes, sharedAppsRoutes } from './routes/publicFeatures.js';
import { supabaseAuthMiddleware } from './services/supabaseContext.js';

export const api = new Hono().basePath('/api');

api.use('*', supabaseAuthMiddleware);

api.onError((err, c) => {
  console.error('[FANYA API Error]', err);
  const message = err instanceof Error ? err.message : 'Erro interno no servidor.';
  return c.json({ error: message }, 500);
});

api.get('/health', async (c) => {
  const config = await getPublicConfig();
  return c.json({
    ok: true,
    service: 'fanya-local-rad',
    timestamp: new Date().toISOString(),
    provider: config.provider,
    activeKeyConfigured: config.activeKeyConfigured,
  });
});

// Phase 1 core routes
api.route('/config', configRoutes);
api.route('/harness', harnessRoutes);

// Phase 2 & Phase 3 Routes
api.route('/onboarding', onboardingRoutes);
api.route('/public-scope', publicScopeRoutes);
api.route('/apps', appsRoutes);
api.route('/bridge', bridgeRoutes);
api.route('/advanced', advancedRoutes);
api.route('/connectors', connectorRoutes);
api.route('/research', researchRoutes);
api.route('/chat', chatRoutes);
api.route('/graph', graphRoutes);
api.route('/auth', authRoutes);
api.route('/public-agent', publicAgentRoutes);
api.route('/shared', sharedAppsRoutes);

api.notFound((c) => c.json({ error: `Rota não encontrada: ${c.req.path}` }, 404));

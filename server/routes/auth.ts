import { Hono } from 'hono';
import type { AuthBootstrap } from '../../shared/contracts.js';
import { loadDotEnvFiles } from '../services/config.js';
import { getRequestAuthContext, isSupabaseCloudMode } from '../services/supabaseContext.js';

export const authRoutes = new Hono();

function hasCentralAiKeyConfigured(): boolean {
  loadDotEnvFiles();
  return Boolean(
    (
      process.env.OPENROUTER_API_KEY ||
      process.env.GOOGLE_GENERATIVE_AI_API_KEY ||
      process.env.GEMINI_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.ANTHROPIC_API_KEY ||
      ''
    ).trim(),
  );
}

// GET /api/auth/bootstrap -> AuthBootstrap
authRoutes.get('/bootstrap', (c) => {
  const cloudMode = isSupabaseCloudMode();
  const supabaseUrl = cloudMode ? process.env.SUPABASE_URL?.trim() || undefined : undefined;
  const supabasePublishableKey = cloudMode
    ? process.env.SUPABASE_PUBLISHABLE_KEY?.trim() || undefined
    : undefined;

  const payload: AuthBootstrap = {
    cloudMode,
    ...(supabaseUrl ? { supabaseUrl } : {}),
    ...(supabasePublishableKey ? { supabasePublishableKey } : {}),
    hasCentralAiKey: hasCentralAiKeyConfigured(),
  };

  return c.json(payload);
});

// GET /api/auth/me -> { user }
authRoutes.get('/me', (c) => {
  if (!isSupabaseCloudMode()) {
    return c.json({ user: null });
  }

  const ctx = getRequestAuthContext();
  if (!ctx) {
    return c.json({ error: 'Autenticação necessária.' }, 401);
  }

  return c.json({
    user: {
      id: ctx.userId,
      email: ctx.email,
    },
  });
});

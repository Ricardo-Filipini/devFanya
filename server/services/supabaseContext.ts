import { AsyncLocalStorage } from 'node:async_hooks';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Context, Next } from 'hono';
import { loadDotEnvFiles } from './config.js';

export interface RequestAuthContext {
  userId: string;
  email: string;
  accessToken: string;
  supabase: SupabaseClient;
}

const authStorage = new AsyncLocalStorage<RequestAuthContext>();

let cachedAnonClient: SupabaseClient | null = null;
let cachedAnonKey = '';

function getSupabaseEnvConfig(): { url: string; publishableKey: string } {
  loadDotEnvFiles();
  const url = (process.env.SUPABASE_URL ?? '').trim();
  const publishableKey = (process.env.SUPABASE_PUBLISHABLE_KEY ?? '').trim();
  if (!url || !publishableKey) {
    throw new Error(
      'SUPABASE_URL e SUPABASE_PUBLISHABLE_KEY precisam estar configurados para o modo nuvem.',
    );
  }
  return { url, publishableKey };
}

export function isSupabaseCloudMode(): boolean {
  loadDotEnvFiles();
  const mode = (process.env.FANYA_STORAGE_MODE ?? '').trim().toLowerCase();
  if (mode === 'supabase') return true;
  if (mode === 'local') return false;
  return Boolean(
    process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_PUBLISHABLE_KEY?.trim(),
  );
}

export function getSupabaseAnonClient(): SupabaseClient {
  const { url, publishableKey } = getSupabaseEnvConfig();
  const cacheKey = `${url}|${publishableKey}`;
  if (cachedAnonClient && cachedAnonKey === cacheKey) {
    return cachedAnonClient;
  }
  cachedAnonClient = createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  cachedAnonKey = cacheKey;
  return cachedAnonClient;
}

export function createUserSupabaseClient(accessToken: string): SupabaseClient {
  const { url, publishableKey } = getSupabaseEnvConfig();
  return createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    },
  });
}

export function getRequestAuthContext(): RequestAuthContext | undefined {
  return authStorage.getStore();
}

export function runWithAuthContext<T>(ctx: RequestAuthContext, fn: () => T): T {
  return authStorage.run(ctx, fn);
}

export function shouldUseCloudStorage(): boolean {
  return isSupabaseCloudMode() && Boolean(getRequestAuthContext());
}

function isPublicCloudApiRoute(method: string, rawPath: string): boolean {
  const clean = rawPath.replace(/\/+$/, '') || '/';
  const upperMethod = method.toUpperCase();

  if (upperMethod === 'OPTIONS') return true;
  if (upperMethod === 'GET' && clean === '/api/health') return true;
  if (upperMethod === 'GET' && clean === '/api/auth/bootstrap') return true;
  if (upperMethod === 'GET' && clean === '/api/connectors/google/callback') return true;

  // Public Agent: GET /api/public-agent/:handle and POST /api/public-agent/:handle/chat
  // /api/public-agent/me requires authentication
  const publicAgentGet = /^\/api\/public-agent\/([^/]+)$/.exec(clean);
  if (upperMethod === 'GET' && publicAgentGet && publicAgentGet[1] !== 'me') {
    return true;
  }

  const publicAgentChat = /^\/api\/public-agent\/([^/]+)\/chat$/.exec(clean);
  if (upperMethod === 'POST' && publicAgentChat && publicAgentChat[1] !== 'me') {
    return true;
  }

  // Shared Apps: GET /api/shared/:slug is public; /api/shared/apps/... and /api/shared/:slug/fork require auth
  const sharedAppGet = /^\/api\/shared\/([^/]+)$/.exec(clean);
  if (upperMethod === 'GET' && sharedAppGet && sharedAppGet[1] !== 'apps') {
    return true;
  }

  return false;
}

function extractBearerOrQueryToken(c: Context): string {
  const authHeader = c.req.header('authorization') || '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    const headerToken = authHeader.slice(7).trim();
    if (headerToken) return headerToken;
  }
  const queryToken = (c.req.query('token') ?? '').trim();
  return queryToken;
}

export async function supabaseAuthMiddleware(
  c: Context,
  next: Next,
): Promise<Response | void> {
  if (!isSupabaseCloudMode()) {
    await next();
    return;
  }

  if (isPublicCloudApiRoute(c.req.method, c.req.path)) {
    await next();
    return;
  }

  const token = extractBearerOrQueryToken(c);
  if (!token) {
    return c.json({ error: 'Autenticação necessária.' }, 401);
  }

  let authUser: { id: string; email?: string } | null = null;
  try {
    const anonClient = getSupabaseAnonClient();
    const { data, error } = await anonClient.auth.getUser(token);
    if (!error && data?.user) {
      authUser = {
        id: data.user.id,
        email: data.user.email ?? '',
      };
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Falha ao validar configuração do Supabase.';
    return c.json({ error: message }, 500);
  }

  if (!authUser) {
    return c.json({ error: 'Sessão inválida ou expirada. Faça login novamente.' }, 401);
  }

  const ctx: RequestAuthContext = {
    userId: authUser.id,
    email: authUser.email ?? '',
    accessToken: token,
    supabase: createUserSupabaseClient(token),
  };

  await runWithAuthContext(ctx, () => next());
}

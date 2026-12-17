import { Hono, type Context } from 'hono';
import { z } from 'zod';
import {
  GitHubSyncRequestSchema,
  GoogleConnectorConfigUpdateSchema,
  GoogleSyncRequestSchema,
  McpConnectRequestSchema,
  PluggyConfigUpdateSchema,
  PluggyItemAttachSchema,
} from '../../shared/contracts.js';
import {
  buildGoogleAuthUrl,
  disconnectGoogle,
  getGoogleConnectorStatus,
  GoogleConnectorError,
  handleGoogleOAuthCallback,
  syncGoogleWorkspace,
  updateGoogleConnectorConfig,
} from '../services/googleConnector.js';
import {
  disconnectGitHub,
  getGitHubConnectorStatus,
  GitHubConnectorError,
  syncGitHubProfile,
} from '../services/githubConnector.js';
import {
  connectMcpServer,
  disconnectMcpServer,
  listMcpCatalog,
  McpCatalogError,
} from '../services/mcpCatalog.js';
import { NotionConnectorError, syncNotionWorkspace } from '../services/notionConnector.js';
import { LinearConnectorError, syncLinearWorkspace } from '../services/linearConnector.js';
import {
  attachPluggyItem,
  createPluggyConnectToken,
  disconnectPluggy,
  getPluggyStatus,
  PluggyConnectorError,
  syncPluggyFinance,
  updatePluggyConfig,
} from '../services/pluggyConnector.js';

export const connectorRoutes = new Hono();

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

function buildErrorRedirect(message: string): string {
  const safeMsg = message.trim().slice(0, 320) || 'Erro na autenticação com o Google.';
  return `/?connector=google&status=error&message=${encodeURIComponent(safeMsg)}`;
}

function humanizeCallbackError(errorCode: string, errorDescription?: string): string {
  if (errorCode === 'access_denied') {
    return 'Autorização cancelada ou conta sem permissão (verifique se seu e-mail está em "Usuários de teste" na tela de consentimento OAuth).';
  }
  if (errorDescription?.trim()) {
    return errorDescription.trim();
  }
  return `Erro retornado pelo Google: ${errorCode}`;
}

// GET /api/connectors/google/status
connectorRoutes.get('/google/status', async (c) => {
  const origin = getRequestOrigin(c);
  const status = await getGoogleConnectorStatus(origin);
  return c.json(status);
});

// PUT /api/connectors/google/config
connectorRoutes.put('/google/config', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GoogleConnectorConfigUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Configuração do conector Google inválida. Informe um Client ID válido.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    const status = await updateGoogleConnectorConfig(parsed.data, origin);
    return c.json(status);
  } catch (err) {
    if (err instanceof GoogleConnectorError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 401 | 504);
    }
    throw err;
  }
});

// POST /api/connectors/google/auth-url
connectorRoutes.post('/google/auth-url', async (c) => {
  try {
    const origin = getRequestOrigin(c);
    const url = await buildGoogleAuthUrl(origin);
    return c.json({ url });
  } catch (err) {
    if (err instanceof GoogleConnectorError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 401 | 504);
    }
    throw err;
  }
});

// GET /api/connectors/google/callback
connectorRoutes.get('/google/callback', async (c) => {
  const oauthError = c.req.query('error');
  const errorDescription = c.req.query('error_description');
  if (oauthError) {
    return c.redirect(buildErrorRedirect(humanizeCallbackError(oauthError, errorDescription)), 302);
  }

  const code = c.req.query('code')?.trim();
  const state = c.req.query('state')?.trim();

  if (!code || !state) {
    return c.redirect(
      buildErrorRedirect('Parâmetros de retorno OAuth incompletos (code ou state ausentes).'),
      302,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    await handleGoogleOAuthCallback(code, state, origin);
    return c.redirect('/?connector=google&status=connected', 302);
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : 'Não foi possível concluir a conexão com o Google.';
    return c.redirect(buildErrorRedirect(msg), 302);
  }
});

// POST /api/connectors/google/sync
connectorRoutes.post('/google/sync', async (c) => {
  const rawText = await c.req.text().catch(() => '');
  let body: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Corpo JSON inválido para sincronização.' }, 400);
    }
  }

  const parsed = GoogleSyncRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para sincronização Google.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const origin = getRequestOrigin(c);
    const result = await syncGoogleWorkspace(parsed.data, origin);
    return c.json(result);
  } catch (err) {
    if (err instanceof GoogleConnectorError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 401 | 504);
    }
    throw err;
  }
});

// POST /api/connectors/google/disconnect
connectorRoutes.post('/google/disconnect', async (c) => {
  const origin = getRequestOrigin(c);
  const status = await disconnectGoogle(origin);
  return c.json(status);
});

// ============================================================================
// GitHub Connector Routes
// ============================================================================

// GET /api/connectors/github/status
connectorRoutes.get('/github/status', async (c) => {
  const status = await getGitHubConnectorStatus();
  return c.json(status);
});

// POST /api/connectors/github/sync
connectorRoutes.post('/github/sync', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = GitHubSyncRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Informe um usuário do GitHub válido para sincronizar.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await syncGitHubProfile(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof GitHubConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// POST /api/connectors/github/disconnect
connectorRoutes.post('/github/disconnect', async (c) => {
  const status = await disconnectGitHub();
  return c.json(status);
});

// ============================================================================
// 1-Click MCP Catalog Routes
// ============================================================================

const McpDisconnectRequestSchema = z.object({
  serverId: z.string().min(1),
});

// GET /api/connectors/mcp/catalog
connectorRoutes.get('/mcp/catalog', async (c) => {
  const items = await listMcpCatalog();
  return c.json({ items });
});

// POST /api/connectors/mcp/connect
connectorRoutes.post('/mcp/connect', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = McpConnectRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para conectar servidor MCP.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const { item, catalog } = await connectMcpServer(parsed.data);
    return c.json({ item, items: catalog });
  } catch (err) {
    if (err instanceof McpCatalogError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 404);
    }
    throw err;
  }
});

// POST /api/connectors/mcp/disconnect
connectorRoutes.post('/mcp/disconnect', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = McpDisconnectRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Informe o serverId do servidor MCP para desconectar.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const { catalog } = await disconnectMcpServer(parsed.data.serverId);
    return c.json({ items: catalog });
  } catch (err) {
    if (err instanceof McpCatalogError) {
      return c.json({ error: err.message }, err.statusCode as 400 | 404);
    }
    throw err;
  }
});

// ============================================================================
// Notion Sync Route
// ============================================================================

const NotionSyncRequestSchema = z.object({
  token: z.string().optional(),
});

// POST /api/connectors/notion/sync
connectorRoutes.post('/notion/sync', async (c) => {
  const rawText = await c.req.text().catch(() => '');
  let body: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Corpo JSON inválido para sincronização do Notion.' }, 400);
    }
  }

  const parsed = NotionSyncRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para sincronização do Notion.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await syncNotionWorkspace(parsed.data.token);
    return c.json(result);
  } catch (err) {
    if (err instanceof NotionConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// ============================================================================
// Linear Sync Route
// ============================================================================

const LinearSyncRequestSchema = z.object({
  token: z.string().optional(),
});

// POST /api/connectors/linear/sync
connectorRoutes.post('/linear/sync', async (c) => {
  const rawText = await c.req.text().catch(() => '');
  let body: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Corpo JSON inválido para sincronização do Linear.' }, 400);
    }
  }

  const parsed = LinearSyncRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para sincronização do Linear.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await syncLinearWorkspace(parsed.data.token);
    return c.json(result);
  } catch (err) {
    if (err instanceof LinearConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// ============================================================================
// Open Finance Brasil & Investimentos (Pluggy) Routes
// ============================================================================

const PluggyDisconnectRequestSchema = z.object({
  itemId: z.string().optional(),
});

// GET /api/connectors/pluggy/status
connectorRoutes.get('/pluggy/status', async (c) => {
  try {
    const status = await getPluggyStatus();
    return c.json(status);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// PUT /api/connectors/pluggy/config
connectorRoutes.put('/pluggy/config', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PluggyConfigUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Configuração Pluggy inválida. Informe um Client ID válido.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const status = await updatePluggyConfig(parsed.data);
    return c.json(status);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// POST /api/connectors/pluggy/connect-token
connectorRoutes.post('/pluggy/connect-token', async (c) => {
  try {
    const tokenPayload = await createPluggyConnectToken();
    return c.json(tokenPayload);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// POST /api/connectors/pluggy/items
connectorRoutes.post('/pluggy/items', async (c) => {
  const body = await c.req.json().catch(() => null);
  const parsed = PluggyItemAttachSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Informe um itemId válido retornado pelo Pluggy Connect.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const result = await attachPluggyItem(parsed.data);
    return c.json(result);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// POST /api/connectors/pluggy/sync
connectorRoutes.post('/pluggy/sync', async (c) => {
  try {
    const result = await syncPluggyFinance();
    return c.json(result);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

// POST /api/connectors/pluggy/disconnect
connectorRoutes.post('/pluggy/disconnect', async (c) => {
  const rawText = await c.req.text().catch(() => '');
  let body: unknown = {};
  if (rawText.trim().length > 0) {
    try {
      body = JSON.parse(rawText);
    } catch {
      return c.json({ error: 'Corpo JSON inválido para desconexão Pluggy.' }, 400);
    }
  }

  const parsed = PluggyDisconnectRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para desconexão Pluggy.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  try {
    const status = await disconnectPluggy(parsed.data.itemId);
    return c.json(status);
  } catch (err) {
    if (err instanceof PluggyConnectorError) {
      return c.json(
        { error: err.message },
        err.statusCode as 400 | 401 | 403 | 404 | 429 | 502 | 504,
      );
    }
    throw err;
  }
});

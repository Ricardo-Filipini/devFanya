import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  McpAuthType,
  McpCatalogItem,
  McpConnectRequest,
} from '../../shared/contracts.js';
import { McpConnectRequestSchema } from '../../shared/contracts.js';
import { getRuntimeConfig, maskApiKey } from './config.js';
import { atomicWriteFile, REPO_ROOT, toSafeSlug, withWriteLock } from './fsUtils.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';

// ============================================================================
// Constants & Types
// ============================================================================

const CONNECTORS_FILE_PATH = resolve(REPO_ROOT, '.fanya.connectors.local.json');
const CONNECTORS_LOCK_SCOPE = 'connectors-file';

interface BuiltinMcpServerDef {
  id: string;
  name: string;
  category: string;
  tagline: string;
  description: string;
  iconKey: string;
  authType: McpAuthType;
  authLabel?: string;
  authPlaceholder?: string;
  defaultEndpoint?: string;
  envTokenKey?: string;
}

interface StoredMcpServerState {
  connected?: boolean;
  endpoint?: string;
  token?: string;
  connectedAt?: string;
  disconnected?: boolean;
}

interface StoredCustomMcpServer {
  id: string;
  name: string;
  endpoint: string;
  token?: string;
  connected: boolean;
  connectedAt: string;
}

interface StoredMcpSection {
  servers?: Record<string, StoredMcpServerState>;
  custom?: StoredCustomMcpServer[];
}

export class McpCatalogError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'McpCatalogError';
    this.statusCode = statusCode;
  }
}

export const BUILTIN_MCP_CATALOG: readonly BuiltinMcpServerDef[] = [
  {
    id: 'notion',
    name: 'Notion',
    category: 'Produtividade',
    tagline: 'Páginas, wikis e bases de dados',
    description: 'Consulte notas, documentos de projeto e bases do seu workspace Notion.',
    iconKey: 'notion',
    authType: 'token',
    authLabel: 'Integration Token',
    authPlaceholder: 'ntn_...',
    defaultEndpoint: 'https://mcp.notion.com/mcp',
  },
  {
    id: 'linear',
    name: 'Linear',
    category: 'Produto & Issues',
    tagline: 'Issues, ciclos e roadmaps',
    description: 'Acompanhe tarefas, sprints e entregas do seu produto direto do Linear.',
    iconKey: 'linear',
    authType: 'token',
    authLabel: 'API Key',
    authPlaceholder: 'lin_api_...',
    defaultEndpoint: 'https://mcp.linear.app/sse',
  },
  {
    id: 'slack',
    name: 'Slack',
    category: 'Comunicação',
    tagline: 'Canais, threads e decisões',
    description: 'Conecte canais e mensagens importantes da sua equipe no Slack.',
    iconKey: 'slack',
    authType: 'token',
    authLabel: 'Bot/User Token',
    authPlaceholder: 'xoxb-...',
    defaultEndpoint: 'https://mcp.slack.com/mcp',
  },
  {
    id: 'figma',
    name: 'Figma',
    category: 'Design',
    tagline: 'Telas, componentes e tokens',
    description: 'Leia bibliotecas de componentes, layouts e especificações do Figma.',
    iconKey: 'figma',
    authType: 'token',
    authLabel: 'Personal Access Token',
    authPlaceholder: 'figd_...',
    defaultEndpoint: 'https://mcp.figma.com/mcp',
  },
  {
    id: 'supabase',
    name: 'Supabase',
    category: 'Dados & Backend',
    tagline: 'Postgres, auth e funções',
    description: 'Integre esquemas, tabelas e projetos da sua conta Supabase.',
    iconKey: 'supabase',
    authType: 'token',
    authLabel: 'Access Token',
    authPlaceholder: 'sbp_...',
    defaultEndpoint: 'https://mcp.supabase.com/mcp',
  },
  {
    id: 'github-mcp',
    name: 'GitHub MCP',
    category: 'Código',
    tagline: 'Repositórios, PRs e issues',
    description: 'Acesse pull requests, issues e repositórios via servidor MCP do GitHub.',
    iconKey: 'github',
    authType: 'token',
    authLabel: 'Personal Access Token',
    authPlaceholder: 'ghp_...',
    defaultEndpoint: 'https://api.githubcopilot.com/mcp/',
  },
  {
    id: 'google-stitch',
    name: 'Google Stitch',
    category: 'Design IA',
    tagline: 'Interfaces e design systems com IA',
    description: 'Conecte projetos e sistemas visuais criados no Google Stitch.',
    iconKey: 'stitch',
    authType: 'token',
    authLabel: 'Stitch API Key',
    authPlaceholder: 'AIza...',
    defaultEndpoint: 'https://stitch.googleapis.com/mcp',
    envTokenKey: 'STITCH_API_KEY',
  },
  {
    id: 'local-workspace',
    name: 'Workspace Local',
    category: 'Arquivos',
    tagline: 'Pasta local do FANYA em 1 clique',
    description: 'Habilita leitura direta da pasta local do workspace sem precisar de chaves.',
    iconKey: 'folder',
    authType: 'none',
    defaultEndpoint: 'local://workspace',
  },
] as const;

const BUILTIN_BY_ID = new Map<string, BuiltinMcpServerDef>(
  BUILTIN_MCP_CATALOG.map((item) => [item.id, item]),
);

// ============================================================================
// Connectors File Helpers (preserves google, github, mcp & any extra keys)
// ============================================================================

async function readRawConnectorsFile(): Promise<Record<string, unknown>> {
  try {
    const raw = await readFile(CONNECTORS_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    return { ...(parsed as Record<string, unknown>) };
  } catch {
    return {};
  }
}

function parseStoredMcp(rawFile: Record<string, unknown>): StoredMcpSection {
  const raw = rawFile.mcp;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { servers: {}, custom: [] };
  }
  const obj = raw as Record<string, unknown>;

  const servers: Record<string, StoredMcpServerState> = {};
  if (obj.servers && typeof obj.servers === 'object' && !Array.isArray(obj.servers)) {
    for (const [id, value] of Object.entries(obj.servers as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const entry = value as Record<string, unknown>;
      servers[id] = {
        connected: typeof entry.connected === 'boolean' ? entry.connected : undefined,
        endpoint:
          typeof entry.endpoint === 'string' && entry.endpoint.trim()
            ? entry.endpoint.trim()
            : undefined,
        token:
          typeof entry.token === 'string' && entry.token.trim() ? entry.token.trim() : undefined,
        connectedAt:
          typeof entry.connectedAt === 'string' && entry.connectedAt.trim()
            ? entry.connectedAt.trim()
            : undefined,
        disconnected: typeof entry.disconnected === 'boolean' ? entry.disconnected : undefined,
      };
    }
  }

  const custom: StoredCustomMcpServer[] = [];
  if (Array.isArray(obj.custom)) {
    for (const item of obj.custom) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      const endpoint = typeof entry.endpoint === 'string' ? entry.endpoint.trim() : '';
      if (!id || !name || !endpoint) continue;
      custom.push({
        id,
        name,
        endpoint,
        token:
          typeof entry.token === 'string' && entry.token.trim() ? entry.token.trim() : undefined,
        connected: entry.connected !== false,
        connectedAt:
          typeof entry.connectedAt === 'string' && entry.connectedAt.trim()
            ? entry.connectedAt.trim()
            : new Date().toISOString(),
      });
    }
  }

  return { servers, custom };
}

function getLockScope(): string {
  const ctx = getRequestAuthContext();
  return ctx ? `sb:${ctx.userId}:${CONNECTORS_LOCK_SCOPE}` : CONNECTORS_LOCK_SCOPE;
}

async function writeRawConnectorsFileUnlocked(data: Record<string, unknown>): Promise<void> {
  await atomicWriteFile(CONNECTORS_FILE_PATH, JSON.stringify(data, null, 2) + '\n');
}

async function readStoredMcpSection(): Promise<StoredMcpSection> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_connectors')
      .select('mcp')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao ler catálogo MCP: ${error.message}`);
    }
    return parseStoredMcp({ mcp: data?.mcp });
  }

  const rawFile = await readRawConnectorsFile();
  return parseStoredMcp(rawFile);
}

async function writeStoredMcpSectionUnlocked(nextMcp: StoredMcpSection): Promise<void> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { error } = await ctx.supabase.from('user_connectors').upsert(
      {
        user_id: ctx.userId,
        mcp: nextMcp,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );

    if (error) {
      throw new Error(`Erro ao salvar catálogo MCP: ${error.message}`);
    }
    return;
  }

  const rawFile = await readRawConnectorsFile();
  await writeRawConnectorsFileUnlocked({ ...rawFile, mcp: nextMcp });
}

function validateHttpEndpoint(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim();
  if (!trimmed) {
    throw new McpCatalogError('Informe a URL do endpoint HTTP/SSE do servidor MCP.', 400);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new McpCatalogError(
      'URL de endpoint inválida. Use um endereço completo começando com https:// ou http://.',
      400,
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new McpCatalogError(
      'O endpoint do servidor MCP deve usar protocolo https:// ou http://.',
      400,
    );
  }
  return parsed.toString();
}

function buildBuiltinItem(
  def: BuiltinMcpServerDef,
  storedState: StoredMcpServerState | undefined,
): McpCatalogItem {
  const envToken = def.envTokenKey ? (process.env[def.envTokenKey] ?? '').trim() : '';
  const storedToken = storedState?.token?.trim() || '';
  const envAutoConnected = Boolean(envToken && storedState?.disconnected !== true);

  let connected = false;
  if (def.authType === 'none') {
    connected = Boolean(storedState?.connected && storedState?.disconnected !== true);
  } else {
    connected = Boolean(
      (storedState?.connected && (storedToken || envToken)) ||
        (storedState === undefined && envAutoConnected) ||
        (storedState?.connected === undefined && envAutoConnected),
    );
  }

  const effectiveToken = connected ? storedToken || envToken : '';
  const maskedCredential = effectiveToken ? maskApiKey(effectiveToken) : undefined;
  const endpoint = connected ? storedState?.endpoint || def.defaultEndpoint : undefined;

  return {
    id: def.id,
    name: def.name,
    category: def.category,
    tagline: def.tagline,
    description: def.description,
    iconKey: def.iconKey,
    authType: def.authType,
    authLabel: def.authLabel,
    authPlaceholder: def.authPlaceholder,
    defaultEndpoint: def.defaultEndpoint,
    connected,
    endpoint,
    maskedCredential,
    connectedAt: connected ? storedState?.connectedAt : undefined,
    isCustom: false,
  };
}

function buildCustomItem(entry: StoredCustomMcpServer): McpCatalogItem {
  return {
    id: entry.id,
    name: entry.name,
    category: 'Customizado',
    tagline: 'Servidor MCP HTTP/SSE',
    description: entry.endpoint,
    iconKey: 'server',
    authType: 'url',
    authLabel: 'Bearer Token (opcional)',
    authPlaceholder: 'Opcional...',
    defaultEndpoint: entry.endpoint,
    connected: entry.connected,
    endpoint: entry.endpoint,
    maskedCredential: entry.token ? maskApiKey(entry.token) : undefined,
    connectedAt: entry.connectedAt,
    isCustom: true,
  };
}

function buildCatalogList(storedMcp: StoredMcpSection): McpCatalogItem[] {
  const builtins = BUILTIN_MCP_CATALOG.map((def) =>
    buildBuiltinItem(def, storedMcp.servers?.[def.id]),
  );
  const customs = (storedMcp.custom ?? []).map(buildCustomItem);
  return [...builtins, ...customs];
}

// ============================================================================
// Public MCP Catalog API
// ============================================================================

export async function listMcpCatalog(): Promise<McpCatalogItem[]> {
  await getRuntimeConfig();
  const storedMcp = await readStoredMcpSection();
  return buildCatalogList(storedMcp);
}

export async function connectMcpServer(
  rawRequest: McpConnectRequest,
): Promise<{ item: McpCatalogItem; catalog: McpCatalogItem[] }> {
  const parsedReq = McpConnectRequestSchema.parse(rawRequest);
  const serverId = parsedReq.serverId.trim();
  const incomingToken = parsedReq.token?.trim() || '';
  const incomingEndpoint = parsedReq.endpoint?.trim() || '';
  const incomingName = parsedReq.name?.trim() || '';

  await getRuntimeConfig();

  return withWriteLock(getLockScope(), async () => {
    const storedMcp = await readStoredMcpSection();
    const nextServers = { ...(storedMcp.servers ?? {}) };
    const nextCustom = [...(storedMcp.custom ?? [])];
    const nowIso = new Date().toISOString();

    if (serverId === 'custom' || serverId.startsWith('custom-')) {
      const validEndpoint = validateHttpEndpoint(incomingEndpoint);
      const fallbackName = new URL(validEndpoint).hostname;
      const finalName = incomingName || fallbackName;

      let finalId: string;
      const existingIdx =
        serverId !== 'custom' ? nextCustom.findIndex((c) => c.id === serverId) : -1;

      if (existingIdx >= 0) {
        finalId = nextCustom[existingIdx].id;
        const prev = nextCustom[existingIdx];
        nextCustom[existingIdx] = {
          id: finalId,
          name: finalName,
          endpoint: validEndpoint,
          token: incomingToken || prev.token,
          connected: true,
          connectedAt: nowIso,
        };
      } else {
        const slug = toSafeSlug(finalName, 'server');
        const suffix = randomBytes(3).toString('hex');
        finalId =
          serverId === 'custom'
            ? `custom-${slug}-${suffix}`
            : `custom-${toSafeSlug(serverId.slice('custom-'.length), slug)}-${suffix}`;

        nextCustom.push({
          id: finalId,
          name: finalName,
          endpoint: validEndpoint,
          token: incomingToken || undefined,
          connected: true,
          connectedAt: nowIso,
        });
      }

      const nextMcp: StoredMcpSection = {
        servers: nextServers,
        custom: nextCustom,
      };
      await writeStoredMcpSectionUnlocked(nextMcp);

      const catalog = buildCatalogList(nextMcp);
      const item = catalog.find((entry) => entry.id === finalId)!;
      return { item, catalog };
    }

    const def = BUILTIN_BY_ID.get(serverId);
    if (!def) {
      throw new McpCatalogError(`Servidor MCP não encontrado no catálogo: "${serverId}".`, 404);
    }

    const prevState = nextServers[serverId];
    const envToken = def.envTokenKey ? (process.env[def.envTokenKey] ?? '').trim() : '';

    let resolvedToken = incomingToken || prevState?.token || '';
    if (def.authType === 'token' && !resolvedToken && !envToken) {
      throw new McpCatalogError(
        `Informe ${def.authLabel ?? 'o token de acesso'} para conectar ${def.name}.`,
        400,
      );
    }

    let resolvedEndpoint = def.defaultEndpoint;
    if (incomingEndpoint) {
      resolvedEndpoint =
        def.authType === 'none' && incomingEndpoint.startsWith('local://')
          ? incomingEndpoint
          : validateHttpEndpoint(incomingEndpoint);
    } else if (prevState?.endpoint) {
      resolvedEndpoint = prevState.endpoint;
    }

    // If authenticating purely via env var and no explicit token was supplied,
    // avoid copying the env var unnecessarily into the JSON file.
    if (!incomingToken && !prevState?.token && envToken) {
      resolvedToken = '';
    }

    nextServers[serverId] = {
      connected: true,
      endpoint: resolvedEndpoint,
      token: resolvedToken || undefined,
      connectedAt: nowIso,
      disconnected: false,
    };

    const nextMcp: StoredMcpSection = {
      servers: nextServers,
      custom: nextCustom,
    };
    await writeStoredMcpSectionUnlocked(nextMcp);

    const catalog = buildCatalogList(nextMcp);
    const item = catalog.find((entry) => entry.id === serverId)!;
    return { item, catalog };
  });
}

export async function disconnectMcpServer(
  rawServerId: string,
): Promise<{ catalog: McpCatalogItem[] }> {
  const serverId = (rawServerId ?? '').trim();
  if (!serverId) {
    throw new McpCatalogError('Informe o serverId do servidor MCP para desconectar.', 400);
  }

  await getRuntimeConfig();

  return withWriteLock(getLockScope(), async () => {
    const storedMcp = await readStoredMcpSection();
    const nextServers = { ...(storedMcp.servers ?? {}) };
    let nextCustom = [...(storedMcp.custom ?? [])];

    const customExists = nextCustom.some((c) => c.id === serverId);
    if (customExists) {
      nextCustom = nextCustom.filter((c) => c.id !== serverId);
    } else if (BUILTIN_BY_ID.has(serverId)) {
      nextServers[serverId] = {
        connected: false,
        disconnected: true,
      };
    } else {
      throw new McpCatalogError(`Servidor MCP não encontrado: "${serverId}".`, 404);
    }

    const nextMcp: StoredMcpSection = {
      servers: nextServers,
      custom: nextCustom,
    };
    await writeStoredMcpSectionUnlocked(nextMcp);

    const catalog = buildCatalogList(nextMcp);
    return { catalog };
  });
}

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getRuntimeConfig, loadDotEnvFiles } from './config.js';
import {
  type IncomingFileInput,
  type ParseBatchResult,
  parseUploadedFiles,
} from './fileParser.js';
import { REPO_ROOT } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { startFromFiles } from './onboardingOrchestrator.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';

const CONNECTORS_FILE_PATH = resolve(REPO_ROOT, '.fanya.connectors.local.json');
const LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
const LINEAR_TIMEOUT_MS = 12_000;
const MAX_LINEAR_ISSUES = 25;
const MAX_LINEAR_PROJECTS = 15;
const MAX_LINEAR_MARKDOWN_CHARS = 35_000;

export class LinearConnectorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'LinearConnectorError';
    this.statusCode = statusCode;
  }
}

export interface LinearSyncResult {
  summary: string;
  issueCount: number;
  projectCount: number;
  stats: ParseBatchResult['stats'];
  jobId: string | null;
}

interface LinearViewer {
  id?: string;
  name?: string;
  displayName?: string;
  email?: string;
}

interface LinearIssue {
  id?: string;
  identifier?: string;
  title?: string;
  priorityLabel?: string;
  url?: string;
  updatedAt?: string;
  description?: string | null;
  state?: {
    name?: string;
    type?: string;
  } | null;
  project?: {
    name?: string;
  } | null;
  assignee?: {
    name?: string;
  } | null;
  labels?: {
    nodes?: Array<{ name?: string }>;
  } | null;
}

interface LinearProject {
  id?: string;
  name?: string;
  state?: string;
  progress?: number;
  targetDate?: string | null;
  url?: string;
  description?: string | null;
  lead?: {
    name?: string;
  } | null;
}

interface LinearGraphqlPayload {
  data?: {
    viewer?: LinearViewer;
    issues?: {
      nodes?: LinearIssue[];
    };
    projects?: {
      nodes?: LinearProject[];
    };
  };
  errors?: Array<{ message?: string }>;
}

function extractStoredLinearToken(rawMcp: unknown): string {
  if (!rawMcp || typeof rawMcp !== 'object' || Array.isArray(rawMcp)) {
    return '';
  }
  const mcpObj = rawMcp as Record<string, unknown>;

  // Primary layout from mcpCatalog.ts: mcp.servers.linear.token
  const servers = mcpObj.servers;
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    const linearEntry = (servers as Record<string, unknown>).linear;
    if (linearEntry && typeof linearEntry === 'object' && !Array.isArray(linearEntry)) {
      const rec = linearEntry as Record<string, unknown>;
      if (rec.disconnected !== true && typeof rec.token === 'string' && rec.token.trim()) {
        return rec.token.trim();
      }
    }
  }

  // Direct layout: mcp['linear'].token
  const directLinear = mcpObj.linear;
  if (directLinear && typeof directLinear === 'object' && !Array.isArray(directLinear)) {
    const rec = directLinear as Record<string, unknown>;
    if (rec.disconnected !== true && typeof rec.token === 'string' && rec.token.trim()) {
      return rec.token.trim();
    }
  }

  return '';
}

async function resolveLinearToken(tokenOverride?: string): Promise<string> {
  const override = tokenOverride?.trim();
  if (override) return override;

  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_connectors')
      .select('mcp')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new LinearConnectorError(`Erro ao ler conector Linear: ${error.message}`, 502);
    }

    const storedToken = extractStoredLinearToken(data?.mcp);
    if (storedToken) return storedToken;
  } else {
    try {
      const raw = await readFile(CONNECTORS_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const storedToken = extractStoredLinearToken(parsed?.mcp);
      if (storedToken) return storedToken;
    } catch {
      // ignore missing local connectors file
    }
  }

  loadDotEnvFiles();
  const envToken = (process.env.LINEAR_API_KEY || process.env.LINEAR_TOKEN || '').trim();
  if (envToken) return envToken;

  throw new LinearConnectorError(
    'Token do Linear não encontrado. Conecte o servidor Linear nos Conectores MCP antes de sincronizar.',
    400,
  );
}

const LINEAR_SYNC_QUERY = `
query FanyaLinearSync($issueLimit: Int!, $projectLimit: Int!) {
  viewer {
    id
    name
    displayName
    email
  }
  issues(
    first: $issueLimit
    filter: { state: { type: { nin: ["completed", "canceled"] } } }
    orderBy: updatedAt
  ) {
    nodes {
      id
      identifier
      title
      priorityLabel
      url
      updatedAt
      description
      state {
        name
        type
      }
      project {
        name
      }
      assignee {
        name
      }
      labels {
        nodes {
          name
        }
      }
    }
  }
  projects(first: $projectLimit, orderBy: updatedAt) {
    nodes {
      id
      name
      state
      progress
      targetDate
      url
      description
      lead {
        name
      }
    }
  }
}
`;

async function executeLinearGraphql(
  token: string,
  useBearer: boolean,
): Promise<{ status: number; payload: LinearGraphqlPayload }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LINEAR_TIMEOUT_MS);

  try {
    const authHeader = useBearer && !token.toLowerCase().startsWith('bearer ')
      ? `Bearer ${token}`
      : token;

    const res = await fetch(LINEAR_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query: LINEAR_SYNC_QUERY,
        variables: {
          issueLimit: MAX_LINEAR_ISSUES,
          projectLimit: MAX_LINEAR_PROJECTS,
        },
      }),
      signal: controller.signal,
    });

    const payload = (await res.json().catch(() => ({}))) as LinearGraphqlPayload;
    return { status: res.status, payload };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new LinearConnectorError(
        `Tempo limite excedido (${Math.round(LINEAR_TIMEOUT_MS / 1000)}s) ao consultar a API do Linear.`,
        504,
      );
    }
    throw new LinearConnectorError(
      'Não foi possível conectar à API do Linear. Verifique sua conexão.',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLinearWorkspace(token: string): Promise<{
  viewer: LinearViewer | undefined;
  issues: LinearIssue[];
  projects: LinearProject[];
}> {
  let { status, payload } = await executeLinearGraphql(token, false);

  // Linear API keys use raw token in Authorization; OAuth tokens use Bearer.
  // Fallback gracefully to Bearer on 401.
  if (status === 401 && !token.toLowerCase().startsWith('bearer ')) {
    ({ status, payload } = await executeLinearGraphql(token, true));
  }

  if (status === 401 || status === 403) {
    throw new LinearConnectorError(
      'Token do Linear inválido ou expirado. Reconecte o Linear com uma API Key válida.',
      status,
    );
  }

  if (status === 429) {
    throw new LinearConnectorError(
      'Limite de requisições da API do Linear atingido. Tente novamente em instantes.',
      429,
    );
  }

  if (status < 200 || status >= 300) {
    const apiErr = payload.errors?.[0]?.message || `HTTP ${status}`;
    throw new LinearConnectorError(`Erro na API do Linear: ${apiErr}`, 502);
  }

  if (Array.isArray(payload.errors) && payload.errors.length > 0 && !payload.data) {
    throw new LinearConnectorError(
      `Erro GraphQL do Linear: ${payload.errors[0]?.message || 'consulta inválida.'}`,
      502,
    );
  }

  return {
    viewer: payload.data?.viewer,
    issues: Array.isArray(payload.data?.issues?.nodes) ? payload.data!.issues!.nodes! : [],
    projects: Array.isArray(payload.data?.projects?.nodes) ? payload.data!.projects!.nodes! : [],
  };
}

function truncateText(raw: string | null | undefined, maxLen = 280): string {
  const compact = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3)).trim()}...`;
}

function buildLinearMarkdown(
  viewer: LinearViewer | undefined,
  issues: LinearIssue[],
  projects: LinearProject[],
): string {
  const lines: string[] = [
    '# Linear Workspace',
    `Sincronizado em: ${new Date().toISOString().slice(0, 10)}`,
    '',
  ];

  if (viewer?.name || viewer?.displayName || viewer?.email) {
    lines.push('## Usuário Conectado');
    lines.push(
      `- **Nome:** ${viewer.displayName || viewer.name || 'Não informado'}${viewer.email ? ` (${viewer.email})` : ''}`,
    );
    lines.push('');
  }

  if (projects.length > 0) {
    lines.push(`## Projetos (${projects.length})`);
    for (const proj of projects) {
      const progressPct =
        typeof proj.progress === 'number' && Number.isFinite(proj.progress)
          ? `${Math.round(proj.progress * 100)}%`
          : undefined;
      const meta = [
        proj.state ? `Status: ${proj.state}` : '',
        progressPct ? `Progresso: ${progressPct}` : '',
        proj.targetDate ? `Alvo: ${proj.targetDate}` : '',
        proj.lead?.name ? `Lead: ${proj.lead.name}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      lines.push(`### ${proj.name || 'Projeto sem nome'}`);
      if (meta) lines.push(`- ${meta}`);
      if (proj.url) lines.push(`- URL: ${proj.url}`);
      const desc = truncateText(proj.description, 260);
      if (desc) lines.push(`- Resumo: ${desc}`);
      lines.push('');
    }
  }

  if (issues.length > 0) {
    lines.push(`## Issues Abertas / Ativas (${issues.length})`);
    for (const issue of issues) {
      const idLabel = issue.identifier ? `[${issue.identifier}] ` : '';
      const labels = (issue.labels?.nodes ?? [])
        .map((l) => l.name?.trim())
        .filter(Boolean)
        .join(', ');

      const meta = [
        issue.state?.name ? `Status: ${issue.state.name}` : '',
        issue.priorityLabel ? `Prioridade: ${issue.priorityLabel}` : '',
        issue.project?.name ? `Projeto: ${issue.project.name}` : '',
        issue.assignee?.name ? `Responsável: ${issue.assignee.name}` : '',
        labels ? `Labels: ${labels}` : '',
      ]
        .filter(Boolean)
        .join(' · ');

      lines.push(`### ${idLabel}${issue.title || 'Issue sem título'}`);
      if (meta) lines.push(`- ${meta}`);
      if (issue.url) lines.push(`- URL: ${issue.url}`);
      const desc = truncateText(issue.description, 320);
      if (desc) lines.push(`- Descrição: ${desc}`);
      lines.push('');
    }
  }

  return lines.join('\n').slice(0, MAX_LINEAR_MARKDOWN_CHARS).trimEnd() + '\n';
}

export async function syncLinearWorkspace(tokenOverride?: string): Promise<LinearSyncResult> {
  await getRuntimeConfig();
  const token = await resolveLinearToken(tokenOverride);

  const { viewer, issues, projects } = await fetchLinearWorkspace(token);

  if (issues.length === 0 && projects.length === 0) {
    throw new LinearConnectorError(
      'Nenhuma issue ativa ou projeto encontrado no Linear para este token.',
      400,
    );
  }

  const markdown = buildLinearMarkdown(viewer, issues, projects);
  const bytes = new TextEncoder().encode(markdown);

  const incoming: IncomingFileInput[] = [
    {
      filename: 'Linear_Workspace.md',
      mimeType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      buffer: bytes,
    },
  ];

  const parsed = await parseUploadedFiles(incoming);
  const existingUploads = await harnessStorage.readUploads();
  await harnessStorage.writeUploads([...parsed.uploads, ...existingUploads].slice(0, 50));

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  const summary = `${issues.length} ${issues.length === 1 ? 'issue ativa' : 'issues ativas'} e ${projects.length} ${projects.length === 1 ? 'projeto sincronizado' : 'projetos sincronizados'} do Linear`;

  return {
    summary,
    issueCount: issues.length,
    projectCount: projects.length,
    stats: parsed.stats,
    jobId,
  };
}

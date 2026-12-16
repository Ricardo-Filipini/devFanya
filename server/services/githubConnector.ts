import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  GitHubConnectorStatus,
  GitHubSyncRequest,
} from '../../shared/contracts.js';
import { GitHubSyncRequestSchema } from '../../shared/contracts.js';
import { getRuntimeConfig } from './config.js';
import { type IncomingFileInput, parseUploadedFiles } from './fileParser.js';
import { atomicWriteFile, REPO_ROOT, withWriteLock } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { startFromFiles } from './onboardingOrchestrator.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';

// ============================================================================
// Constants & Types
// ============================================================================

const CONNECTORS_FILE_PATH = resolve(REPO_ROOT, '.fanya.connectors.local.json');
const CONNECTORS_LOCK_SCOPE = 'connectors-file';
const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_HTTP_TIMEOUT_MS = 18_000;
const MAX_REPOS_FETCH = 20;
const MAX_READMES_FETCH = 4;
const MAX_README_CHARS = 2_500;

const GITHUB_USERNAME_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

interface StoredGitHubConnectorData {
  username?: string;
  token?: string;
  avatarUrl?: string;
  lastSyncAt?: string;
  lastSyncSummary?: string;
}

interface GitHubUserResponse {
  login: string;
  name?: string | null;
  bio?: string | null;
  company?: string | null;
  blog?: string | null;
  location?: string | null;
  email?: string | null;
  twitter_username?: string | null;
  avatar_url?: string | null;
  html_url?: string | null;
  public_repos?: number;
  followers?: number;
  following?: number;
  created_at?: string;
}

interface GitHubRepoResponse {
  name: string;
  full_name?: string;
  description?: string | null;
  language?: string | null;
  stargazers_count?: number;
  forks_count?: number;
  open_issues_count?: number;
  fork?: boolean;
  archived?: boolean;
  private?: boolean;
  topics?: string[];
  homepage?: string | null;
  html_url?: string | null;
  pushed_at?: string | null;
  updated_at?: string | null;
  owner?: {
    login?: string;
  };
}

interface GitHubReadmeResponse {
  name?: string;
  content?: string;
  encoding?: string;
}

export interface GitHubSyncStats {
  username: string;
  reposCount: number;
  readmesCount: number;
  languages: Array<{ name: string; count: number }>;
  totalFiles: number;
  totalChars: number;
  sampledChars: number;
  warnings: string[];
}

export interface GitHubSyncResult {
  summary: string;
  stats: GitHubSyncStats;
  jobId: string | null;
  status: GitHubConnectorStatus;
}

export class GitHubConnectorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'GitHubConnectorError';
    this.statusCode = statusCode;
  }
}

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

function parseStoredGitHub(rawFile: Record<string, unknown>): StoredGitHubConnectorData {
  const raw = rawFile.github;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  return {
    username: typeof obj.username === 'string' && obj.username.trim() ? obj.username.trim() : undefined,
    token: typeof obj.token === 'string' && obj.token.trim() ? obj.token.trim() : undefined,
    avatarUrl:
      typeof obj.avatarUrl === 'string' && obj.avatarUrl.trim() ? obj.avatarUrl.trim() : undefined,
    lastSyncAt:
      typeof obj.lastSyncAt === 'string' && obj.lastSyncAt.trim()
        ? obj.lastSyncAt.trim()
        : undefined,
    lastSyncSummary:
      typeof obj.lastSyncSummary === 'string' && obj.lastSyncSummary.trim()
        ? obj.lastSyncSummary.trim()
        : undefined,
  };
}

function getLockScope(): string {
  const ctx = getRequestAuthContext();
  return ctx ? `sb:${ctx.userId}:${CONNECTORS_LOCK_SCOPE}` : CONNECTORS_LOCK_SCOPE;
}

async function writeRawConnectorsFileUnlocked(data: Record<string, unknown>): Promise<void> {
  await atomicWriteFile(CONNECTORS_FILE_PATH, JSON.stringify(data, null, 2) + '\n');
}

async function readStoredGitHub(): Promise<StoredGitHubConnectorData> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_connectors')
      .select('github')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao ler conector GitHub: ${error.message}`);
    }
    return parseStoredGitHub({ github: data?.github });
  }

  const rawFile = await readRawConnectorsFile();
  return parseStoredGitHub(rawFile);
}

async function writeStoredGitHubUnlocked(nextGitHub: StoredGitHubConnectorData | null): Promise<void> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { error } = await ctx.supabase.from('user_connectors').upsert(
      {
        user_id: ctx.userId,
        github: nextGitHub ?? {},
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );

    if (error) {
      throw new Error(`Erro ao salvar conector GitHub: ${error.message}`);
    }
    return;
  }

  const rawFile = await readRawConnectorsFile();
  if (nextGitHub === null) {
    const nextFile = { ...rawFile };
    delete nextFile.github;
    await writeRawConnectorsFileUnlocked(nextFile);
    return;
  }
  await writeRawConnectorsFileUnlocked({
    ...rawFile,
    github: nextGitHub,
  });
}

function toPublicStatus(stored: StoredGitHubConnectorData, envToken: string): GitHubConnectorStatus {
  const hasToken = Boolean(stored.token || envToken);
  const connected = Boolean(stored.username);
  return {
    connected,
    username: stored.username || undefined,
    hasToken,
    avatarUrl: stored.avatarUrl || undefined,
    lastSyncAt: stored.lastSyncAt || undefined,
    lastSyncSummary: stored.lastSyncSummary || undefined,
  };
}

// ============================================================================
// Username Parsing & GitHub HTTP Client
// ============================================================================

export function normalizeGitHubUsername(rawInput: string): string {
  let candidate = rawInput.trim();
  if (!candidate) {
    throw new GitHubConnectorError('Informe um usuário ou URL de perfil do GitHub.', 400);
  }

  // Handle full URLs or github.com/<user> shorthand
  if (/^https?:\/\//i.test(candidate) || /^(?:www\.)?github\.com\//i.test(candidate)) {
    const withProtocol = /^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`;
    try {
      const parsedUrl = new URL(withProtocol);
      const host = parsedUrl.hostname.toLowerCase();
      if (host !== 'github.com' && host !== 'www.github.com') {
        throw new GitHubConnectorError(
          'Informe um endereço válido do GitHub (ex.: https://github.com/seu-usuario).',
          400,
        );
      }
      const segments = parsedUrl.pathname
        .split('/')
        .map((s) => s.trim())
        .filter(Boolean);
      candidate = segments[0] ?? '';
    } catch (err) {
      if (err instanceof GitHubConnectorError) throw err;
      throw new GitHubConnectorError('URL de perfil do GitHub inválida.', 400);
    }
  }

  candidate = candidate.replace(/^@+/, '').replace(/\/+$/, '').trim();

  if (!candidate || !GITHUB_USERNAME_RE.test(candidate)) {
    throw new GitHubConnectorError(
      'Usuário do GitHub inválido. Use apenas o handle (ex.: seu-usuario) ou a URL do perfil.',
      400,
    );
  }

  return candidate;
}

function buildGitHubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'fanya-local-rad',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchGitHubWithTimeout(
  url: string,
  token?: string,
  timeoutMs = GITHUB_HTTP_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      headers: buildGitHubHeaders(token),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new GitHubConnectorError(
        `Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) ao consultar a API do GitHub.`,
        504,
      );
    }
    throw new GitHubConnectorError(
      'Não foi possível conectar à API do GitHub. Verifique sua conexão com a internet.',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function parseGitHubErrorMessage(res: Response, username: string): Promise<GitHubConnectorError> {
  const body = (await res.json().catch(() => ({}))) as { message?: string };
  const apiMessage = (body.message ?? '').trim();

  if (res.status === 404) {
    return new GitHubConnectorError(`Usuário do GitHub "${username}" não encontrado.`, 404);
  }
  if (res.status === 401) {
    return new GitHubConnectorError(
      'Token do GitHub inválido ou expirado. Revise o token ou deixe em branco para sincronizar repositórios públicos.',
      401,
    );
  }
  if (res.status === 403) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining === '0' || /rate limit/i.test(apiMessage)) {
      return new GitHubConnectorError(
        'Limite de requisições da API do GitHub atingido. Informe um token opcional do GitHub ou aguarde alguns minutos.',
        429,
      );
    }
    return new GitHubConnectorError(
      `Acesso negado pela API do GitHub${apiMessage ? `: ${apiMessage}` : '.'}`,
      403,
    );
  }
  if (res.status === 429) {
    return new GitHubConnectorError(
      'Muitas requisições para a API do GitHub. Aguarde instantes e tente novamente.',
      429,
    );
  }

  return new GitHubConnectorError(
    `Erro na API do GitHub (HTTP ${res.status})${apiMessage ? `: ${apiMessage}` : '.'}`,
    502,
  );
}

async function fetchGitHubJson<T>(url: string, username: string, token?: string): Promise<T> {
  const res = await fetchGitHubWithTimeout(url, token);
  if (!res.ok) {
    throw await parseGitHubErrorMessage(res, username);
  }
  return (await res.json()) as T;
}

// ============================================================================
// README Fetching & Markdown Assembly
// ============================================================================

function formatIsoDatePtBr(iso?: string | null): string {
  if (!iso) return 'não informado';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

function selectTopReposForReadmes(repos: GitHubRepoResponse[], limit: number): GitHubRepoResponse[] {
  const now = Date.now();
  const scored = repos.map((repo) => {
    const updatedMs = Date.parse(repo.pushed_at || repo.updated_at || '') || 0;
    const ageDays = updatedMs > 0 ? Math.max(0, (now - updatedMs) / (1000 * 60 * 60 * 24)) : 3650;
    const recencyScore = Math.max(0, 180 - Math.min(ageDays, 180));
    const starsScore = Math.min((repo.stargazers_count ?? 0) * 8, 120);
    const descBonus = repo.description?.trim() ? 15 : 0;
    const forkPenalty = repo.fork ? -200 : 0;
    const archivedPenalty = repo.archived ? -80 : 0;

    return {
      repo,
      score: recencyScore + starsScore + descBonus + forkPenalty + archivedPenalty,
    };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((item) => item.repo);
}

function decodeAndTruncateReadme(contentBase64: string, maxChars = MAX_README_CHARS): string {
  const cleanedB64 = contentBase64.replace(/\s+/g, '');
  const decoded = Buffer.from(cleanedB64, 'base64').toString('utf8');
  const normalized = decoded
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (normalized.length <= maxChars) {
    return normalized;
  }

  const sliced = normalized.slice(0, maxChars);
  const lastBreak = Math.max(sliced.lastIndexOf('\n'), sliced.lastIndexOf(' '));
  const cut = lastBreak > maxChars * 0.7 ? sliced.slice(0, lastBreak) : sliced;
  return `${cut.trimEnd()}\n\n… (README truncado em ~${maxChars} caracteres)`;
}

async function fetchRepoReadme(
  owner: string,
  repoName: string,
  token?: string,
): Promise<string | null> {
  const url = `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/readme`;
  try {
    const res = await fetchGitHubWithTimeout(url, token, 10_000);
    if (res.status === 404 || !res.ok) {
      return null;
    }
    const data = (await res.json().catch(() => null)) as GitHubReadmeResponse | null;
    if (!data?.content) {
      return null;
    }
    if (data.encoding && data.encoding !== 'base64') {
      const text = data.content.trim();
      return text.length <= MAX_README_CHARS
        ? text
        : `${text.slice(0, MAX_README_CHARS).trimEnd()}…`;
    }
    const decoded = decodeAndTruncateReadme(data.content, MAX_README_CHARS);
    return decoded || null;
  } catch {
    return null;
  }
}

function buildGitHubProfileMarkdown(
  profile: GitHubUserResponse,
  repos: GitHubRepoResponse[],
  languages: Array<{ name: string; count: number }>,
  readmes: Array<{ repo: GitHubRepoResponse; content: string }>,
): string {
  const displayName = profile.name?.trim() || profile.login;
  const lines: string[] = [
    `# Perfil GitHub: ${displayName} (@${profile.login})`,
    `Sincronizado em: ${formatIsoDatePtBr(new Date().toISOString())}`,
    '',
    '## Sobre o perfil',
    `- Usuário: @${profile.login}`,
  ];

  if (profile.name?.trim()) lines.push(`- Nome: ${profile.name.trim()}`);
  if (profile.bio?.trim()) lines.push(`- Bio: ${profile.bio.trim()}`);
  if (profile.company?.trim()) lines.push(`- Empresa / Organização: ${profile.company.trim()}`);
  if (profile.location?.trim()) lines.push(`- Localização: ${profile.location.trim()}`);
  if (profile.blog?.trim()) lines.push(`- Site / Blog: ${profile.blog.trim()}`);
  if (profile.twitter_username?.trim()) lines.push(`- X / Twitter: @${profile.twitter_username.trim()}`);
  if (profile.html_url?.trim()) lines.push(`- URL: ${profile.html_url.trim()}`);

  const statsBits: string[] = [];
  if (typeof profile.public_repos === 'number') statsBits.push(`${profile.public_repos} repositórios públicos`);
  if (typeof profile.followers === 'number') statsBits.push(`${profile.followers} seguidores`);
  if (typeof profile.following === 'number') statsBits.push(`seguindo ${profile.following}`);
  if (profile.created_at) statsBits.push(`no GitHub desde ${formatIsoDatePtBr(profile.created_at)}`);
  if (statsBits.length > 0) {
    lines.push(`- Métricas: ${statsBits.join(' · ')}`);
  }

  lines.push('', '## Linguagens principais');
  if (languages.length > 0) {
    for (const lang of languages) {
      lines.push(`- ${lang.name} (${lang.count} ${lang.count === 1 ? 'repositório' : 'repositórios'})`);
    }
  } else {
    lines.push('- Nenhuma linguagem dominante identificada.');
  }

  const topicCounts = new Map<string, number>();
  for (const repo of repos) {
    for (const topic of repo.topics ?? []) {
      const cleaned = topic.trim();
      if (cleaned) {
        topicCounts.set(cleaned, (topicCounts.get(cleaned) ?? 0) + 1);
      }
    }
  }
  const topTopics = [...topicCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15);

  if (topTopics.length > 0) {
    lines.push('', '## Tópicos e áreas recorrentes');
    lines.push(`- ${topTopics.map(([topic]) => topic).join(', ')}`);
  }

  lines.push('', `## Projetos e repositórios recentes (${repos.length})`);
  if (repos.length === 0) {
    lines.push('- Nenhum repositório público recente encontrado.');
  } else {
    for (const repo of repos) {
      const badges: string[] = [];
      if (repo.language) badges.push(repo.language);
      if (repo.private) badges.push('privado');
      if (repo.fork) badges.push('fork');
      if (repo.archived) badges.push('arquivado');
      if (repo.stargazers_count && repo.stargazers_count > 0) {
        badges.push(`${repo.stargazers_count} stars`);
      }

      const meta = badges.length > 0 ? ` [${badges.join(' · ')}]` : '';
      const updated = formatIsoDatePtBr(repo.pushed_at || repo.updated_at);
      lines.push(`- **${repo.name}**${meta} — atualizado em ${updated}`);
      if (repo.description?.trim()) {
        lines.push(`  Descrição: ${repo.description.trim()}`);
      }
      if (repo.topics && repo.topics.length > 0) {
        lines.push(`  Tópicos: ${repo.topics.slice(0, 8).join(', ')}`);
      }
      if (repo.homepage?.trim()) {
        lines.push(`  Site: ${repo.homepage.trim()}`);
      }
    }
  }

  if (readmes.length > 0) {
    lines.push('', '## Destaques dos READMEs (principais repositórios)');
    for (const item of readmes) {
      lines.push('', `### README — ${item.repo.name}`);
      if (item.repo.description?.trim()) {
        lines.push(`> ${item.repo.description.trim()}`, '');
      }
      lines.push(item.content);
    }
  }

  lines.push('');
  return lines.join('\n');
}

// ============================================================================
// Public GitHub Connector API
// ============================================================================

export async function getGitHubConnectorStatus(): Promise<GitHubConnectorStatus> {
  await getRuntimeConfig();
  const stored = await readStoredGitHub();
  const envToken = (process.env.GITHUB_TOKEN ?? '').trim();
  return toPublicStatus(stored, envToken);
}

export async function syncGitHubProfile(rawRequest: GitHubSyncRequest): Promise<GitHubSyncResult> {
  const parsedReq = GitHubSyncRequestSchema.parse(rawRequest);
  const cleanUsername = normalizeGitHubUsername(parsedReq.username);
  const includeReadmes = parsedReq.includeReadmes ?? true;

  await getRuntimeConfig();
  const stored = await readStoredGitHub();

  const incomingToken = parsedReq.token?.trim() || '';
  const envToken = (process.env.GITHUB_TOKEN ?? '').trim();
  const effectiveToken = incomingToken || stored.token || envToken;

  const userUrl = `${GITHUB_API_BASE}/users/${encodeURIComponent(cleanUsername)}`;
  const publicReposUrl = `${GITHUB_API_BASE}/users/${encodeURIComponent(cleanUsername)}/repos?sort=updated&per_page=${MAX_REPOS_FETCH}`;

  const [profile, publicRepos] = await Promise.all([
    fetchGitHubJson<GitHubUserResponse>(userUrl, cleanUsername, effectiveToken || undefined),
    fetchGitHubJson<GitHubRepoResponse[]>(publicReposUrl, cleanUsername, effectiveToken || undefined),
  ]);

  let repos: GitHubRepoResponse[] = Array.isArray(publicRepos) ? [...publicRepos] : [];

  // When a token is available, best-effort merge of authenticated user's own private repos
  // if the token belongs to the same username.
  if (effectiveToken) {
    try {
      const authReposRes = await fetchGitHubWithTimeout(
        `${GITHUB_API_BASE}/user/repos?affiliation=owner&sort=updated&per_page=${MAX_REPOS_FETCH}`,
        effectiveToken,
        10_000,
      );
      if (authReposRes.ok) {
        const authRepos = (await authReposRes.json().catch(() => [])) as GitHubRepoResponse[];
        const targetLower = profile.login.toLowerCase();
        const ownRepos = authRepos.filter(
          (r) => r.owner?.login?.toLowerCase() === targetLower,
        );
        if (ownRepos.length > 0) {
          const byName = new Map<string, GitHubRepoResponse>();
          for (const repo of ownRepos) {
            byName.set(repo.name.toLowerCase(), repo);
          }
          for (const repo of repos) {
            if (!byName.has(repo.name.toLowerCase())) {
              byName.set(repo.name.toLowerCase(), repo);
            }
          }
          repos = [...byName.values()]
            .sort((a, b) => {
              const aTime = Date.parse(a.updated_at || a.pushed_at || '') || 0;
              const bTime = Date.parse(b.updated_at || b.pushed_at || '') || 0;
              return bTime - aTime;
            })
            .slice(0, MAX_REPOS_FETCH);
        }
      }
    } catch {
      // Ignore optional private-repo merge errors; public repos are already loaded
    }
  }

  const languageCounts = new Map<string, number>();
  for (const repo of repos) {
    const lang = repo.language?.trim();
    if (lang) {
      languageCounts.set(lang, (languageCounts.get(lang) ?? 0) + 1);
    }
  }
  const languages = [...languageCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const readmes: Array<{ repo: GitHubRepoResponse; content: string }> = [];
  if (includeReadmes && repos.length > 0) {
    const candidates = selectTopReposForReadmes(repos, MAX_READMES_FETCH);
    const fetched = await Promise.all(
      candidates.map(async (repo) => {
        const ownerLogin = repo.owner?.login || profile.login;
        const content = await fetchRepoReadme(ownerLogin, repo.name, effectiveToken || undefined);
        return content ? { repo, content } : null;
      }),
    );
    for (const item of fetched) {
      if (item) readmes.push(item);
    }
  }

  const markdownDoc = buildGitHubProfileMarkdown(profile, repos, languages, readmes);
  const encoder = new TextEncoder();
  const bytes = encoder.encode(markdownDoc);

  const incoming: IncomingFileInput[] = [
    {
      filename: `GitHub_${profile.login}.md`,
      mimeType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      buffer: bytes,
    },
  ];

  const parsed = await parseUploadedFiles(incoming);
  const existingUploads = await harnessStorage.readUploads();
  const combinedUploads = [...parsed.uploads, ...existingUploads].slice(0, 50);
  await harnessStorage.writeUploads(combinedUploads);

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  const topLangLabels = languages.slice(0, 3).map((l) => l.name);
  const summaryParts = [
    `@${profile.login}`,
    `${repos.length} ${repos.length === 1 ? 'repositório' : 'repositórios'}`,
    ...(includeReadmes
      ? [`${readmes.length} ${readmes.length === 1 ? 'README' : 'READMEs'}`]
      : []),
    ...(topLangLabels.length > 0 ? [topLangLabels.join(', ')] : []),
  ];
  const summary = summaryParts.join(' · ');
  const syncedAt = new Date().toISOString();

  const updatedStatus = await withWriteLock(getLockScope(), async () => {
    const prev = await readStoredGitHub();
    const nextGitHub: StoredGitHubConnectorData = {
      ...prev,
      username: profile.login,
      avatarUrl: profile.avatar_url || prev.avatarUrl || undefined,
      token: incomingToken ? incomingToken : prev.token,
      lastSyncAt: syncedAt,
      lastSyncSummary: summary,
    };

    await writeStoredGitHubUnlocked(nextGitHub);

    return toPublicStatus(nextGitHub, envToken);
  });

  return {
    summary,
    stats: {
      username: profile.login,
      reposCount: repos.length,
      readmesCount: readmes.length,
      languages,
      totalFiles: parsed.stats.totalFiles,
      totalChars: parsed.stats.totalChars,
      sampledChars: parsed.stats.sampledChars,
      warnings: parsed.stats.warnings,
    },
    jobId,
    status: updatedStatus,
  };
}

export async function disconnectGitHub(): Promise<GitHubConnectorStatus> {
  await getRuntimeConfig();
  const envToken = (process.env.GITHUB_TOKEN ?? '').trim();

  return withWriteLock(getLockScope(), async () => {
    await writeStoredGitHubUnlocked(null);
    return toPublicStatus({}, envToken);
  });
}

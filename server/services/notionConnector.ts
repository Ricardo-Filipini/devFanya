import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getRuntimeConfig } from './config.js';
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
const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const NOTION_TIMEOUT_MS = 10_000;
const NOTION_PAGE_LIMIT = 12;
const NOTION_BLOCKS_PAGE_SIZE = 40;
const NOTION_CONCURRENCY = 3;
const MAX_TOTAL_MARKDOWN_CHARS = 35_000;

export class NotionConnectorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'NotionConnectorError';
    this.statusCode = statusCode;
  }
}

export interface NotionSyncResult {
  summary: string;
  pageCount: number;
  stats: ParseBatchResult['stats'];
  jobId: string | null;
}

interface NotionRichTextItem {
  plain_text?: string;
}

interface NotionPageProperty {
  type?: string;
  title?: NotionRichTextItem[];
}

interface NotionPageObject {
  id: string;
  url?: string;
  last_edited_time?: string;
  properties?: Record<string, NotionPageProperty>;
}

interface NotionSearchResponse {
  results?: NotionPageObject[];
}

interface NotionBlockObject {
  id?: string;
  type?: string;
  [key: string]: unknown;
}

interface NotionBlocksResponse {
  results?: NotionBlockObject[];
}

function extractStoredNotionToken(rawMcp: unknown): string {
  if (!rawMcp || typeof rawMcp !== 'object' || Array.isArray(rawMcp)) {
    return '';
  }
  const mcpObj = rawMcp as Record<string, unknown>;

  // Primary storage layout from mcpCatalog.ts: mcp.servers.notion.token
  const servers = mcpObj.servers;
  if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
    const notionEntry = (servers as Record<string, unknown>).notion;
    if (notionEntry && typeof notionEntry === 'object' && !Array.isArray(notionEntry)) {
      const rec = notionEntry as Record<string, unknown>;
      if (rec.disconnected !== true && typeof rec.token === 'string' && rec.token.trim()) {
        return rec.token.trim();
      }
    }
  }

  // Direct fallback layout: mcp['notion'].token
  const directNotion = mcpObj.notion;
  if (directNotion && typeof directNotion === 'object' && !Array.isArray(directNotion)) {
    const rec = directNotion as Record<string, unknown>;
    if (rec.disconnected !== true && typeof rec.token === 'string' && rec.token.trim()) {
      return rec.token.trim();
    }
  }

  return '';
}

async function resolveNotionToken(tokenOverride?: string): Promise<string> {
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
      throw new NotionConnectorError(`Erro ao ler conector Notion: ${error.message}`, 502);
    }

    const storedToken = extractStoredNotionToken(data?.mcp);
    if (storedToken) return storedToken;
  } else {
    try {
      const raw = await readFile(CONNECTORS_FILE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const storedToken = extractStoredNotionToken(parsed?.mcp);
      if (storedToken) return storedToken;
    } catch {
      // ignore missing local connectors file
    }
  }

  const envToken = (process.env.NOTION_TOKEN || process.env.NOTION_API_KEY || '').trim();
  if (envToken) return envToken;

  throw new NotionConnectorError(
    'Token do Notion não encontrado. Conecte o servidor Notion nos Conectores MCP antes de sincronizar.',
    400,
  );
}

async function fetchNotionJson<T>(
  path: string,
  token: string,
  init: { method: 'GET' | 'POST'; body?: unknown },
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTION_TIMEOUT_MS);

  try {
    const res = await fetch(`${NOTION_API_BASE}${path}`, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Notion-Version': NOTION_VERSION,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      const apiMsg = (errBody.message ?? '').trim();

      if (res.status === 401) {
        throw new NotionConnectorError(
          'Token do Notion inválido ou expirado. Reconecte o Notion com um Integration Token válido.',
          401,
        );
      }
      if (res.status === 403) {
        throw new NotionConnectorError(
          'Sem permissão para acessar páginas no Notion. Compartilhe as páginas desejadas com sua integração ("Connections").',
          403,
        );
      }
      if (res.status === 429) {
        throw new NotionConnectorError(
          'Limite de requisições da API do Notion atingido. Tente novamente em instantes.',
          429,
        );
      }

      throw new NotionConnectorError(
        `Erro na API do Notion (HTTP ${res.status})${apiMsg ? `: ${apiMsg}` : '.'}`,
        502,
      );
    }

    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof NotionConnectorError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new NotionConnectorError(
        `Tempo limite excedido (${Math.round(NOTION_TIMEOUT_MS / 1000)}s) ao consultar a API do Notion.`,
        504,
      );
    }
    throw new NotionConnectorError(
      'Não foi possível conectar à API do Notion. Verifique sua conexão.',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

function extractRichText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return items
    .map((entry) => {
      if (entry && typeof entry === 'object' && 'plain_text' in entry) {
        const plain = (entry as NotionRichTextItem).plain_text;
        return typeof plain === 'string' ? plain : '';
      }
      return '';
    })
    .join('')
    .trim();
}

function extractPageTitle(page: NotionPageObject): string {
  if (page.properties && typeof page.properties === 'object') {
    for (const prop of Object.values(page.properties)) {
      if (prop?.type === 'title' && Array.isArray(prop.title)) {
        const title = extractRichText(prop.title);
        if (title) return title;
      }
    }
  }
  return 'Página sem título';
}

function formatBlockMarkdown(block: NotionBlockObject): string {
  const type = typeof block.type === 'string' ? block.type : '';
  if (!type) return '';
  const data = block[type];
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return type === 'divider' ? '---' : '';
  }

  const rec = data as Record<string, unknown>;
  const text = extractRichText(rec.rich_text);

  switch (type) {
    case 'heading_1':
      return text ? `### ${text}` : '';
    case 'heading_2':
      return text ? `#### ${text}` : '';
    case 'heading_3':
      return text ? `##### ${text}` : '';
    case 'bulleted_list_item':
    case 'toggle':
      return text ? `- ${text}` : '';
    case 'numbered_list_item':
      return text ? `1. ${text}` : '';
    case 'to_do': {
      if (!text) return '';
      const checked = rec.checked === true ? 'x' : ' ';
      return `- [${checked}] ${text}`;
    }
    case 'quote':
    case 'callout':
      return text ? `> ${text}` : '';
    case 'code': {
      if (!text) return '';
      const lang = typeof rec.language === 'string' ? rec.language : '';
      return `\`\`\`${lang}\n${text}\n\`\`\``;
    }
    case 'divider':
      return '---';
    case 'child_page': {
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      return title ? `- Subpágina: ${title}` : '';
    }
    case 'child_database': {
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      return title ? `- Base de dados: ${title}` : '';
    }
    default:
      return text;
  }
}

function formatIsoDate(iso?: string): string {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  return new Date(ms).toISOString().slice(0, 10);
}

function buildNotionMarkdown(
  pages: Array<{ page: NotionPageObject; title: string; blocks: NotionBlockObject[] }>,
): { markdown: string; includedPages: number } {
  const header = [
    '# Notion Workspace',
    `Sincronizado em: ${new Date().toISOString().slice(0, 10)}`,
    '',
  ].join('\n');

  let output = header;
  let includedPages = 0;

  for (const item of pages) {
    const blockLines = item.blocks.map(formatBlockMarkdown).filter(Boolean);
    const metaParts: string[] = [];
    const edited = formatIsoDate(item.page.last_edited_time);
    if (edited) metaParts.push(`Editado em: ${edited}`);
    if (item.page.url) metaParts.push(`URL: ${item.page.url}`);

    const section = [
      `## ${item.title}`,
      ...(metaParts.length > 0 ? [metaParts.join(' · ')] : []),
      '',
      ...(blockLines.length > 0 ? blockLines : ['(Página sem conteúdo textual direto)']),
      '',
    ].join('\n');

    if (output.length + section.length > MAX_TOTAL_MARKDOWN_CHARS) {
      const remaining = MAX_TOTAL_MARKDOWN_CHARS - output.length;
      if (remaining > 180) {
        output += `${section.slice(0, remaining).trimEnd()}\n\n… (conteúdo truncado em ~${MAX_TOTAL_MARKDOWN_CHARS} caracteres)\n`;
        includedPages += 1;
      }
      break;
    }

    output += `${section}\n`;
    includedPages += 1;
  }

  return { markdown: output.trimEnd() + '\n', includedPages };
}

export async function syncNotionWorkspace(tokenOverride?: string): Promise<NotionSyncResult> {
  await getRuntimeConfig();
  const token = await resolveNotionToken(tokenOverride);

  const searchRes = await fetchNotionJson<NotionSearchResponse>('/search', token, {
    method: 'POST',
    body: {
      page_size: NOTION_PAGE_LIMIT,
      filter: { value: 'page', property: 'object' },
      sort: { direction: 'descending', timestamp: 'last_edited_time' },
    },
  });

  const pages = Array.isArray(searchRes.results) ? searchRes.results.slice(0, NOTION_PAGE_LIMIT) : [];
  if (pages.length === 0) {
    throw new NotionConnectorError(
      'Nenhuma página encontrada no Notion para este token. Compartilhe páginas com sua integração no Notion ("Connections") e tente novamente.',
      400,
    );
  }

  const loadedPages = await mapWithConcurrency(pages, NOTION_CONCURRENCY, async (page) => {
    const title = extractPageTitle(page);
    try {
      const blocksRes = await fetchNotionJson<NotionBlocksResponse>(
        `/blocks/${encodeURIComponent(page.id)}/children?page_size=${NOTION_BLOCKS_PAGE_SIZE}`,
        token,
        { method: 'GET' },
      );
      return {
        page,
        title,
        blocks: Array.isArray(blocksRes.results) ? blocksRes.results : [],
      };
    } catch {
      return {
        page,
        title,
        blocks: [] as NotionBlockObject[],
      };
    }
  });

  const { markdown, includedPages } = buildNotionMarkdown(loadedPages);
  const pageCount = includedPages > 0 ? includedPages : loadedPages.length;

  const encoder = new TextEncoder();
  const bytes = encoder.encode(markdown);

  const incoming: IncomingFileInput[] = [
    {
      filename: 'Notion_Workspace.md',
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

  const summary = `${pageCount} ${pageCount === 1 ? 'página sincronizada' : 'páginas sincronizadas'} do Notion`;

  return {
    summary,
    pageCount,
    stats: parsed.stats,
    jobId,
  };
}

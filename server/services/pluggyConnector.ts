import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  PluggyConfigUpdate,
  PluggyConnectorStatus,
  PluggyItemAttach,
  PluggyItemSummary,
} from '../../shared/contracts.js';
import { PluggyConfigUpdateSchema, PluggyItemAttachSchema } from '../../shared/contracts.js';
import { loadDotEnvFiles, maskApiKey } from './config.js';
import { type IncomingFileInput, type ParseBatchResult, parseUploadedFiles } from './fileParser.js';
import { atomicWriteFile, REPO_ROOT, withWriteLock } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { startFromFiles } from './onboardingOrchestrator.js';
import { getRequestAuthContext, shouldUseCloudStorage } from './supabaseContext.js';

const CONNECTORS_FILE_PATH = resolve(REPO_ROOT, '.fanya.connectors.local.json');
const CONNECTORS_LOCK_SCOPE = 'connectors-file';
const PLUGGY_API_BASE = 'https://api.pluggy.ai';
const PLUGGY_TIMEOUT_MS = 12_000;
const PLUGGY_TX_PAGE_SIZE = 80;
const MAX_PLUGGY_MARKDOWN_CHARS = 35_000;

const KNOWN_INVESTMENT_TYPES = [
  'EQUITY',
  'FIXED_INCOME',
  'MUTUAL_FUND',
  'ETF',
  'SECURITY',
  'COE',
  'OTHER',
] as const;

const INVESTMENT_TYPE_LABELS: Record<string, string> = {
  EQUITY: 'Ações / Renda Variável (EQUITY)',
  FIXED_INCOME: 'Renda Fixa (FIXED_INCOME)',
  MUTUAL_FUND: 'Fundos de Investimento (MUTUAL_FUND)',
  ETF: 'ETFs (ETF)',
  SECURITY: 'Títulos / Tesouro (SECURITY)',
  COE: 'COE (COE)',
  OTHER: 'Outros Investimentos (OTHER)',
};

export class PluggyConnectorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'PluggyConnectorError';
    this.statusCode = statusCode;
  }
}

export interface PluggySyncResult {
  summary: string;
  accountsCount: number;
  investmentsCount: number;
  transactionsCount: number;
  stats: ParseBatchResult['stats'];
  jobId: string | null;
  status: PluggyConnectorStatus;
}

interface StoredPluggyConnectorData {
  clientId?: string;
  clientSecret?: string;
  items: PluggyItemSummary[];
  lastSyncAt?: string;
  lastSyncSummary?: string;
}

interface PluggyAuthResponse {
  apiKey?: string;
}

interface PluggyConnectTokenResponse {
  accessToken?: string;
}

interface PluggyItemResponse {
  id?: string;
  status?: string;
  connector?: {
    id?: number;
    name?: string;
  };
}

interface PluggyAccount {
  id?: string;
  type?: string;
  subtype?: string;
  name?: string;
  number?: string;
  balance?: number;
  currencyCode?: string;
  creditData?: {
    creditLimit?: number;
    availableCreditLimit?: number;
  };
}

interface PluggyInvestment {
  id?: string;
  name?: string;
  code?: string;
  isin?: string;
  type?: string;
  subtype?: string;
  balance?: number;
  amount?: number;
  quantity?: number;
  value?: number;
  rate?: number;
  rateType?: string;
  annualRate?: number;
  lastTwelveMonthsRate?: number;
  profit?: number;
  currencyCode?: string;
  issuer?: string;
  institution?: {
    name?: string;
  };
}

interface PluggyTransaction {
  id?: string;
  description?: string;
  descriptionRaw?: string;
  amount?: number;
  date?: string;
  category?: string;
  type?: string;
  currencyCode?: string;
}

interface PluggyListResponse<T> {
  results?: T[];
}

// ============================================================================
// Persistence Helpers (Cloud Supabase RLS + Local .fanya.connectors.local.json)
// ============================================================================

function getLockScope(): string {
  const ctx = getRequestAuthContext();
  return ctx ? `sb:${ctx.userId}:${CONNECTORS_LOCK_SCOPE}` : CONNECTORS_LOCK_SCOPE;
}

function parseStoredPluggyData(raw: unknown): StoredPluggyConnectorData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { items: [] };
  }
  const obj = raw as Record<string, unknown>;
  const items: PluggyItemSummary[] = [];

  if (Array.isArray(obj.items)) {
    const seen = new Set<string>();
    for (const entry of obj.items) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const itemId = typeof rec.itemId === 'string' ? rec.itemId.trim() : '';
      if (!itemId || seen.has(itemId)) continue;
      seen.add(itemId);
      const institutionName =
        typeof rec.institutionName === 'string' && rec.institutionName.trim()
          ? rec.institutionName.trim()
          : 'Instituição conectada';
      const connectedAt =
        typeof rec.connectedAt === 'string' && rec.connectedAt.trim()
          ? rec.connectedAt.trim()
          : new Date().toISOString();
      const lastSyncAt =
        typeof rec.lastSyncAt === 'string' && rec.lastSyncAt.trim()
          ? rec.lastSyncAt.trim()
          : undefined;
      items.push({ itemId, institutionName, connectedAt, lastSyncAt });
    }
  }

  return {
    clientId:
      typeof obj.clientId === 'string' && obj.clientId.trim() ? obj.clientId.trim() : undefined,
    clientSecret:
      typeof obj.clientSecret === 'string' && obj.clientSecret.trim()
        ? obj.clientSecret.trim()
        : undefined,
    items,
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

async function readStoredPluggyData(): Promise<StoredPluggyConnectorData> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_connectors')
      .select('pluggy')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new PluggyConnectorError(`Erro ao ler conector Pluggy: ${error.message}`, 502);
    }
    return parseStoredPluggyData(data?.pluggy);
  }

  const rawFile = await readRawConnectorsFile();
  return parseStoredPluggyData(rawFile.pluggy);
}

async function writeStoredPluggyDataUnlocked(nextPluggy: StoredPluggyConnectorData): Promise<void> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { error } = await ctx.supabase.from('user_connectors').upsert(
      {
        user_id: ctx.userId,
        pluggy: nextPluggy,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );

    if (error) {
      throw new PluggyConnectorError(`Erro ao salvar conector Pluggy: ${error.message}`, 502);
    }
    return;
  }

  const rawFile = await readRawConnectorsFile();
  await atomicWriteFile(
    CONNECTORS_FILE_PATH,
    JSON.stringify({ ...rawFile, pluggy: nextPluggy }, null, 2) + '\n',
  );
}

async function resolveEffectivePluggyData(): Promise<{
  stored: StoredPluggyConnectorData;
  clientId: string;
  clientSecret: string;
}> {
  loadDotEnvFiles();
  const stored = await readStoredPluggyData();
  const clientId = (stored.clientId || process.env.PLUGGY_CLIENT_ID || '').trim();
  const clientSecret = (stored.clientSecret || process.env.PLUGGY_CLIENT_SECRET || '').trim();
  return { stored, clientId, clientSecret };
}

function toPublicStatus(
  stored: StoredPluggyConnectorData,
  clientId: string,
  clientSecret: string,
): PluggyConnectorStatus {
  const configured = Boolean(clientId && clientSecret);
  const connected = stored.items.length > 0;
  return {
    configured,
    connected,
    clientIdPreview: clientId ? maskApiKey(clientId) : undefined,
    hasClientSecret: Boolean(clientSecret),
    items: stored.items,
    lastSyncAt: stored.lastSyncAt || undefined,
    lastSyncSummary: stored.lastSyncSummary || undefined,
  };
}

// ============================================================================
// Pluggy HTTP Helpers
// ============================================================================

async function fetchPluggyJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST';
    apiKey?: string;
    body?: unknown;
  } = {},
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PLUGGY_TIMEOUT_MS);

  try {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (options.apiKey) {
      headers['X-API-KEY'] = options.apiKey;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    const res = await fetch(`${PLUGGY_API_BASE}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { message?: string };
      const apiMsg = (errBody.message ?? '').trim();

      if (res.status === 401 || res.status === 403) {
        throw new PluggyConnectorError(
          `Credenciais da Pluggy inválidas ou sem permissão (HTTP ${res.status})${apiMsg ? `: ${apiMsg}` : '.'}`,
          res.status,
        );
      }
      if (res.status === 404) {
        throw new PluggyConnectorError(
          `Recurso não encontrado na Pluggy${apiMsg ? `: ${apiMsg}` : '.'}`,
          404,
        );
      }
      if (res.status === 429) {
        throw new PluggyConnectorError(
          'Limite de requisições da API Pluggy atingido. Tente novamente em instantes.',
          429,
        );
      }
      throw new PluggyConnectorError(
        `Erro na API Pluggy (HTTP ${res.status})${apiMsg ? `: ${apiMsg}` : '.'}`,
        502,
      );
    }

    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof PluggyConnectorError) throw err;
    if (err instanceof Error && err.name === 'AbortError') {
      throw new PluggyConnectorError(
        `Tempo limite excedido (${Math.round(PLUGGY_TIMEOUT_MS / 1000)}s) ao consultar a API Pluggy.`,
        504,
      );
    }
    throw new PluggyConnectorError(
      'Não foi possível conectar à API da Pluggy. Verifique sua conexão.',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}

async function authenticatePluggy(clientId: string, clientSecret: string): Promise<string> {
  if (!clientId || !clientSecret) {
    throw new PluggyConnectorError(
      'Configure o Client ID e o Client Secret da Pluggy antes de conectar.',
      400,
    );
  }

  const authRes = await fetchPluggyJson<PluggyAuthResponse>('/auth', {
    method: 'POST',
    body: { clientId, clientSecret },
  });

  const apiKey = (authRes.apiKey ?? '').trim();
  if (!apiKey) {
    throw new PluggyConnectorError('A API da Pluggy não retornou uma chave de sessão (apiKey).', 502);
  }
  return apiKey;
}

// ============================================================================
// Formatting Helpers (Privacy-first: masked account numbers)
// ============================================================================

function maskAccountNumber(rawNumber?: string): string {
  const clean = (rawNumber ?? '').trim();
  if (!clean) return '••••';
  const last4 = clean.length <= 4 ? clean : clean.slice(-4);
  return `••••${last4}`;
}

function formatCurrency(value: number | undefined, currency = 'BRL'): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  const prefix = currency === 'BRL' ? 'R$' : currency;
  const formatted = Math.abs(value).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return value < 0 ? `-${prefix} ${formatted}` : `${prefix} ${formatted}`;
}

function formatDateShort(raw?: string): string {
  if (!raw) return '-';
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  const ms = Date.parse(trimmed);
  if (!Number.isNaN(ms)) {
    return new Date(ms).toISOString().slice(0, 10);
  }
  return trimmed.slice(0, 10);
}

function cleanCell(text?: string, maxLen = 80): string {
  const compact = (text ?? '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3)).trim()}...`;
}

interface ItemSyncSnapshot {
  item: PluggyItemSummary;
  accounts: PluggyAccount[];
  investments: PluggyInvestment[];
  transactions: Array<PluggyTransaction & { accountName?: string }>;
}

function buildPluggyMarkdown(snapshots: ItemSyncSnapshot[]): string {
  const totalAccounts = snapshots.reduce((sum, s) => sum + s.accounts.length, 0);
  const totalInvestments = snapshots.reduce((sum, s) => sum + s.investments.length, 0);
  const totalTransactions = snapshots.reduce((sum, s) => sum + s.transactions.length, 0);

  const lines: string[] = [
    '# Dossiê Financeiro & Investimentos (Open Finance Brasil / Pluggy)',
    '',
    '> **CONTEXTO ESTRITAMENTE PRIVADO — Finanças & Investimentos**',
    '> Dados sincronizados via Open Finance exclusivamente para sua memória privada. Nunca exponha saldos, posições ou transações em perfis públicos.',
    '',
    `Sincronizado em: ${new Date().toISOString().slice(0, 10)}`,
    `- **Instituições conectadas:** ${snapshots.map((s) => s.item.institutionName).join(', ')}`,
    `- **Resumo:** ${totalAccounts} conta(s), ${totalInvestments} ativo(s)/investimento(s), ${totalTransactions} transação(ões) recente(s).`,
    '',
  ];

  // Accounts section (masked numbers)
  const allAccounts = snapshots.flatMap((s) =>
    s.accounts.map((acc) => ({ institution: s.item.institutionName, acc })),
  );
  if (allAccounts.length > 0) {
    lines.push('## Contas Bancárias e Cartões');
    lines.push('| Instituição | Conta (mascarada) | Tipo | Saldo | Moeda |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const { institution, acc } of allAccounts) {
      const tipo = [acc.type, acc.subtype].filter(Boolean).join(' / ') || 'CONTA';
      const label = cleanCell(acc.name || institution, 40);
      const masked = maskAccountNumber(acc.number);
      const cur = acc.currencyCode || 'BRL';
      const extraLimit =
        typeof acc.creditData?.creditLimit === 'number'
          ? ` (limite ${formatCurrency(acc.creditData.creditLimit, cur)})`
          : '';
      lines.push(
        `| ${cleanCell(institution, 40)} | ${label} (${masked}) | ${cleanCell(tipo, 30)} | ${formatCurrency(acc.balance, cur)}${extraLimit} | ${cur} |`,
      );
    }
    lines.push('');
  }

  // Investments distribution by type
  const allInvestments = snapshots.flatMap((s) =>
    s.investments.map((inv) => ({ institution: s.item.institutionName, inv })),
  );
  if (allInvestments.length > 0) {
    lines.push('## Carteira de Investimentos & Distribuição de Ativos');

    const byType = new Map<string, Array<{ institution: string; inv: PluggyInvestment }>>();
    for (const entry of allInvestments) {
      const rawType = (entry.inv.type || 'OTHER').toUpperCase();
      const bucket = KNOWN_INVESTMENT_TYPES.includes(rawType as (typeof KNOWN_INVESTMENT_TYPES)[number])
        ? rawType
        : 'OTHER';
      const list = byType.get(bucket) ?? [];
      list.push(entry);
      byType.set(bucket, list);
    }

    for (const typeKey of KNOWN_INVESTMENT_TYPES) {
      const group = byType.get(typeKey);
      if (!group || group.length === 0) continue;

      const groupTotal = group.reduce((sum, { inv }) => {
        const val = inv.balance ?? inv.amount ?? inv.value ?? 0;
        return sum + (Number.isFinite(val) ? val : 0);
      }, 0);

      lines.push(
        `### ${INVESTMENT_TYPE_LABELS[typeKey] ?? typeKey} — ${group.length} ativo(s) · Total: ${formatCurrency(groupTotal, 'BRL')}`,
      );
      lines.push('| Ativo | Código / Ticker | Instituição | Quantidade | Valor / Saldo | Rendimento / Taxa |');
      lines.push('| --- | --- | --- | --- | --- | --- |');

      for (const { institution, inv } of group) {
        const name = cleanCell(inv.name || inv.subtype || 'Ativo', 55);
        const ticker = cleanCell(inv.code || inv.isin || '-', 20);
        const inst = cleanCell(inv.institution?.name || inv.issuer || institution, 40);
        const qty =
          typeof inv.quantity === 'number' && Number.isFinite(inv.quantity)
            ? inv.quantity.toLocaleString('pt-BR', { maximumFractionDigits: 4 })
            : '-';
        const cur = inv.currencyCode || 'BRL';
        const val = formatCurrency(inv.balance ?? inv.amount ?? inv.value, cur);

        const rateParts: string[] = [];
        if (typeof inv.annualRate === 'number' && Number.isFinite(inv.annualRate)) {
          rateParts.push(`${inv.annualRate.toFixed(2)}% a.a.`);
        } else if (typeof inv.rate === 'number' && Number.isFinite(inv.rate)) {
          rateParts.push(`${inv.rate.toFixed(2)}%${inv.rateType ? ` ${inv.rateType}` : ''}`);
        }
        if (
          typeof inv.lastTwelveMonthsRate === 'number' &&
          Number.isFinite(inv.lastTwelveMonthsRate)
        ) {
          rateParts.push(`12m: ${inv.lastTwelveMonthsRate.toFixed(2)}%`);
        }
        if (typeof inv.profit === 'number' && Number.isFinite(inv.profit)) {
          rateParts.push(`lucro: ${formatCurrency(inv.profit, cur)}`);
        }

        lines.push(
          `| ${name} | ${ticker} | ${inst} | ${qty} | ${val} | ${rateParts.join(' · ') || '-'} |`,
        );
      }
      lines.push('');
    }
  }

  // Transactions & Categories
  const allTx = snapshots.flatMap((s) =>
    s.transactions.map((tx) => ({ institution: s.item.institutionName, tx })),
  );
  if (allTx.length > 0) {
    const categoryTotals = new Map<string, { count: number; total: number }>();
    for (const { tx } of allTx) {
      const cat = cleanCell(tx.category || 'Sem categoria', 40);
      const amt = typeof tx.amount === 'number' && Number.isFinite(tx.amount) ? tx.amount : 0;
      const cur = categoryTotals.get(cat) ?? { count: 0, total: 0 };
      cur.count += 1;
      cur.total += amt;
      categoryTotals.set(cat, cur);
    }

    const topCategories = [...categoryTotals.entries()]
      .sort((a, b) => Math.abs(b[1].total) - Math.abs(a[1].total))
      .slice(0, 10);

    if (topCategories.length > 0) {
      lines.push('## Principais Categorias de Transações');
      for (const [cat, stat] of topCategories) {
        lines.push(`- **${cat}:** ${stat.count} lançamento(s) · líquido ${formatCurrency(stat.total, 'BRL')}`);
      }
      lines.push('');
    }

    const sortedTx = [...allTx].sort((a, b) =>
      (b.tx.date || '').localeCompare(a.tx.date || ''),
    );

    lines.push('## Transações Recentes');
    lines.push('| Data | Instituição | Categoria | Descrição | Valor |');
    lines.push('| --- | --- | --- | --- | --- |');

    let currentLen = lines.join('\n').length;
    for (const { institution, tx } of sortedTx.slice(0, 100)) {
      const desc = cleanCell(tx.description || tx.descriptionRaw || tx.type || '-', 65);
      const cat = cleanCell(tx.category || '-', 30);
      const cur = tx.currencyCode || 'BRL';
      const row = `| ${formatDateShort(tx.date)} | ${cleanCell(institution, 28)} | ${cat} | ${desc} | ${formatCurrency(tx.amount, cur)} |`;
      if (currentLen + row.length + 120 > MAX_PLUGGY_MARKDOWN_CHARS) {
        lines.push('', `_(Transações truncadas em ~${MAX_PLUGGY_MARKDOWN_CHARS} caracteres.)_`);
        break;
      }
      lines.push(row);
      currentLen += row.length + 1;
    }
    lines.push('');
  }

  return lines.join('\n').slice(0, MAX_PLUGGY_MARKDOWN_CHARS).trimEnd() + '\n';
}

// ============================================================================
// Public Pluggy Connector API
// ============================================================================

export async function getPluggyStatus(): Promise<PluggyConnectorStatus> {
  const { stored, clientId, clientSecret } = await resolveEffectivePluggyData();
  return toPublicStatus(stored, clientId, clientSecret);
}

export async function updatePluggyConfig(
  rawPatch: PluggyConfigUpdate,
): Promise<PluggyConnectorStatus> {
  const patch = PluggyConfigUpdateSchema.parse(rawPatch);
  const trimmedClientId = patch.clientId.trim();
  if (!trimmedClientId) {
    throw new PluggyConnectorError('Informe um Client ID válido da Pluggy.', 400);
  }

  return withWriteLock(getLockScope(), async () => {
    loadDotEnvFiles();
    const prev = await readStoredPluggyData();
    const prevClientId = (prev.clientId || process.env.PLUGGY_CLIENT_ID || '').trim();
    const clientIdChanged = Boolean(prevClientId && prevClientId !== trimmedClientId);

    const incomingSecret = patch.clientSecret?.trim();
    const nextClientSecret =
      incomingSecret && incomingSecret.length > 0
        ? incomingSecret
        : clientIdChanged
          ? undefined
          : prev.clientSecret;

    const nextPluggy: StoredPluggyConnectorData = {
      ...prev,
      clientId: trimmedClientId,
      clientSecret: nextClientSecret,
    };

    await writeStoredPluggyDataUnlocked(nextPluggy);

    const effectiveSecret = (
      nextPluggy.clientSecret ||
      process.env.PLUGGY_CLIENT_SECRET ||
      ''
    ).trim();

    return toPublicStatus(nextPluggy, trimmedClientId, effectiveSecret);
  });
}

export async function createPluggyConnectToken(): Promise<{
  accessToken: string;
  widgetUrl: string;
}> {
  const { clientId, clientSecret } = await resolveEffectivePluggyData();
  const apiKey = await authenticatePluggy(clientId, clientSecret);

  const authCtx = getRequestAuthContext();
  const body = authCtx?.userId
    ? { options: { clientUserId: authCtx.userId } }
    : {};

  const tokenRes = await fetchPluggyJson<PluggyConnectTokenResponse>('/connect_token', {
    method: 'POST',
    apiKey,
    body,
  });

  const accessToken = (tokenRes.accessToken ?? '').trim();
  if (!accessToken) {
    throw new PluggyConnectorError('A API da Pluggy não retornou o connect_token.', 502);
  }

  return {
    accessToken,
    widgetUrl: `https://connect.pluggy.ai/?connect_token=${encodeURIComponent(accessToken)}`,
  };
}

export async function attachPluggyItem(rawPayload: PluggyItemAttach): Promise<PluggySyncResult> {
  const payload = PluggyItemAttachSchema.parse(rawPayload);
  const itemId = payload.itemId.trim();
  if (!itemId) {
    throw new PluggyConnectorError('Informe um Item ID válido da Pluggy.', 400);
  }

  const { clientId, clientSecret } = await resolveEffectivePluggyData();
  let resolvedInstitution = payload.institutionName?.trim() || '';

  if (clientId && clientSecret) {
    try {
      const apiKey = await authenticatePluggy(clientId, clientSecret);
      const itemData = await fetchPluggyJson<PluggyItemResponse>(
        `/items/${encodeURIComponent(itemId)}`,
        { method: 'GET', apiKey },
      );
      if (itemData.connector?.name?.trim()) {
        resolvedInstitution = itemData.connector.name.trim();
      }
    } catch {
      // Best-effort metadata lookup; fallback to provided institutionName
    }
  }

  const finalInstitution = resolvedInstitution || 'Instituição conectada';

  await withWriteLock(getLockScope(), async () => {
    const prev = await readStoredPluggyData();
    const nowIso = new Date().toISOString();
    const existingIdx = prev.items.findIndex((item) => item.itemId === itemId);
    const nextItems = [...prev.items];

    if (existingIdx >= 0) {
      nextItems[existingIdx] = {
        ...nextItems[existingIdx],
        institutionName: finalInstitution,
      };
    } else {
      nextItems.push({
        itemId,
        institutionName: finalInstitution,
        connectedAt: nowIso,
      });
    }

    await writeStoredPluggyDataUnlocked({
      ...prev,
      items: nextItems,
    });
  });

  return syncPluggyFinance();
}

export async function syncPluggyFinance(): Promise<PluggySyncResult> {
  const { stored, clientId, clientSecret } = await resolveEffectivePluggyData();
  if (stored.items.length === 0) {
    throw new PluggyConnectorError(
      'Nenhuma conta ou corretora conectada na Pluggy. Conecte uma instituição primeiro.',
      400,
    );
  }

  const apiKey = await authenticatePluggy(clientId, clientSecret);
  const snapshots: ItemSyncSnapshot[] = [];
  const syncWarnings: string[] = [];

  for (const item of stored.items) {
    let resolvedName = item.institutionName;
    try {
      const itemMeta = await fetchPluggyJson<PluggyItemResponse>(
        `/items/${encodeURIComponent(item.itemId)}`,
        { method: 'GET', apiKey },
      );
      if (itemMeta.connector?.name?.trim()) {
        resolvedName = itemMeta.connector.name.trim();
      }
    } catch {
      // Keep stored institution name if item lookup fails
    }

    let accounts: PluggyAccount[] = [];
    try {
      const accRes = await fetchPluggyJson<PluggyListResponse<PluggyAccount>>(
        `/accounts?itemId=${encodeURIComponent(item.itemId)}`,
        { method: 'GET', apiKey },
      );
      accounts = Array.isArray(accRes.results) ? accRes.results : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'falha ao ler contas';
      syncWarnings.push(`${resolvedName} (contas): ${msg}`);
    }

    let investments: PluggyInvestment[] = [];
    try {
      const invRes = await fetchPluggyJson<PluggyListResponse<PluggyInvestment>>(
        `/investments?itemId=${encodeURIComponent(item.itemId)}`,
        { method: 'GET', apiKey },
      );
      investments = Array.isArray(invRes.results) ? invRes.results : [];
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'falha ao ler investimentos';
      syncWarnings.push(`${resolvedName} (investimentos): ${msg}`);
    }

    const transactions: Array<PluggyTransaction & { accountName?: string }> = [];
    for (const acc of accounts.slice(0, 6)) {
      if (!acc.id) continue;
      try {
        const txRes = await fetchPluggyJson<PluggyListResponse<PluggyTransaction>>(
          `/transactions?accountId=${encodeURIComponent(acc.id)}&pageSize=${PLUGGY_TX_PAGE_SIZE}`,
          { method: 'GET', apiKey },
        );
        const list = Array.isArray(txRes.results) ? txRes.results : [];
        for (const tx of list) {
          transactions.push({ ...tx, accountName: acc.name });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'falha ao ler transações';
        syncWarnings.push(`${resolvedName} (transações): ${msg}`);
      }
    }

    snapshots.push({
      item: { ...item, institutionName: resolvedName },
      accounts,
      investments,
      transactions,
    });
  }

  const accountsCount = snapshots.reduce((sum, s) => sum + s.accounts.length, 0);
  const investmentsCount = snapshots.reduce((sum, s) => sum + s.investments.length, 0);
  const transactionsCount = snapshots.reduce((sum, s) => sum + s.transactions.length, 0);

  const nowIso = new Date().toISOString();

  if (accountsCount === 0 && investmentsCount === 0 && transactionsCount === 0) {
    const emptySummary =
      syncWarnings.length > 0
        ? `Instituição conectada, mas sem dados retornados ainda (${syncWarnings[0]}).`
        : 'Instituição conectada; nenhum dado financeiro disponível ainda. Tente sincronizar novamente em instantes.';

    const updatedStatus = await withWriteLock(getLockScope(), async () => {
      const prev = await readStoredPluggyData();
      const nextPluggy: StoredPluggyConnectorData = {
        ...prev,
        items: prev.items.map((it) => {
          const snap = snapshots.find((s) => s.item.itemId === it.itemId);
          return snap ? { ...it, institutionName: snap.item.institutionName } : it;
        }),
        lastSyncAt: nowIso,
        lastSyncSummary: emptySummary,
      };
      await writeStoredPluggyDataUnlocked(nextPluggy);
      return toPublicStatus(nextPluggy, clientId, clientSecret);
    });

    return {
      summary: emptySummary,
      accountsCount: 0,
      investmentsCount: 0,
      transactionsCount: 0,
      stats: {
        totalFiles: 0,
        totalMessages: 0,
        totalChars: 0,
        sampledChars: 0,
        topParticipants: [],
        warnings: syncWarnings,
      },
      jobId: null,
      status: updatedStatus,
    };
  }

  const markdown = buildPluggyMarkdown(snapshots);
  const bytes = new TextEncoder().encode(markdown);

  const incoming: IncomingFileInput[] = [
    {
      filename: 'OpenFinance_Pluggy_Privado.md',
      mimeType: 'text/markdown',
      sizeBytes: bytes.byteLength,
      buffer: bytes,
    },
  ];

  const parsed = await parseUploadedFiles(incoming);
  if (syncWarnings.length > 0) {
    parsed.stats.warnings.push(...syncWarnings);
  }

  const existingUploads = await harnessStorage.readUploads();
  await harnessStorage.writeUploads([...parsed.uploads, ...existingUploads].slice(0, 50));

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  const summary = `${accountsCount} conta(s), ${investmentsCount} investimento(s) e ${transactionsCount} transação(ões) sincronizadas via Pluggy`;

  const status = await withWriteLock(getLockScope(), async () => {
    const prev = await readStoredPluggyData();
    const nextItems = prev.items.map((it) => {
      const snap = snapshots.find((s) => s.item.itemId === it.itemId);
      return {
        ...it,
        institutionName: snap?.item.institutionName || it.institutionName,
        lastSyncAt: nowIso,
      };
    });
    const nextPluggy: StoredPluggyConnectorData = {
      ...prev,
      items: nextItems,
      lastSyncAt: nowIso,
      lastSyncSummary: summary,
    };
    await writeStoredPluggyDataUnlocked(nextPluggy);
    return toPublicStatus(nextPluggy, clientId, clientSecret);
  });

  return {
    summary,
    accountsCount,
    investmentsCount,
    transactionsCount,
    stats: parsed.stats,
    jobId,
    status,
  };
}

export async function disconnectPluggy(itemId?: string): Promise<PluggyConnectorStatus> {
  return withWriteLock(getLockScope(), async () => {
    loadDotEnvFiles();
    const prev = await readStoredPluggyData();
    const targetId = itemId?.trim();
    const nextItems = targetId
      ? prev.items.filter((item) => item.itemId !== targetId)
      : [];

    const nextPluggy: StoredPluggyConnectorData = {
      ...prev,
      items: nextItems,
    };

    if (nextItems.length === 0) {
      delete nextPluggy.lastSyncAt;
      delete nextPluggy.lastSyncSummary;
    }

    await writeStoredPluggyDataUnlocked(nextPluggy);

    const clientId = (nextPluggy.clientId || process.env.PLUGGY_CLIENT_ID || '').trim();
    const clientSecret = (nextPluggy.clientSecret || process.env.PLUGGY_CLIENT_SECRET || '').trim();

    return toPublicStatus(nextPluggy, clientId, clientSecret);
  });
}

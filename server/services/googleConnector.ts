import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type {
  GoogleConnectorConfigUpdate,
  GoogleConnectorStatus,
  GoogleServiceId,
  GoogleSyncRequest,
} from '../../shared/contracts.js';
import {
  GoogleConnectorConfigUpdateSchema,
  GoogleServiceIdSchema,
  GoogleSyncRequestSchema,
} from '../../shared/contracts.js';
import { getRuntimeConfig } from './config.js';
import { type IncomingFileInput, parseUploadedFiles } from './fileParser.js';
import { atomicWriteFile, REPO_ROOT, withWriteLock } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { startFromFiles } from './onboardingOrchestrator.js';
import {
  getRequestAuthContext,
  type RequestAuthContext,
  runWithAuthContext,
  shouldUseCloudStorage,
} from './supabaseContext.js';

// ============================================================================
// Constants & Types
// ============================================================================

const CONNECTORS_FILE_PATH = resolve(REPO_ROOT, '.fanya.connectors.local.json');
const WRITE_LOCK_SCOPE = 'google-connector';
const PENDING_OAUTH_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_PENDING_OAUTH_STATES = 50;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60 * 1000; // 60 seconds
const DEFAULT_HTTP_TIMEOUT_MS = 20_000;
const REVOKE_HTTP_TIMEOUT_MS = 5_000;

export const GOOGLE_OAUTH_SCOPES = [
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar.readonly',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
] as const;

export const DEFAULT_GOOGLE_SERVICES: readonly GoogleServiceId[] = [
  'gmail',
  'calendar',
  'drive',
] as const;

interface StoredGoogleConnectorData {
  clientId?: string;
  clientSecret?: string;
  enabledServices?: GoogleServiceId[];
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  email?: string;
  grantedScopes?: string[];
  lastSyncAt?: string;
  lastSyncSummary?: string;
}

interface StoredConnectorsFile {
  google?: StoredGoogleConnectorData;
}

interface PendingOAuthState {
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
  authContext?: RequestAuthContext;
}

export interface GoogleSyncStats {
  gmailMessages: number;
  calendarEvents: number;
  driveFiles: number;
  totalFiles: number;
  totalMessages: number;
  totalChars: number;
  sampledChars: number;
  topParticipants: Array<{ name: string; count: number }>;
  warnings: string[];
}

export interface GoogleSyncResult {
  summary: string;
  warnings: string[];
  stats: GoogleSyncStats;
  jobId: string | null;
  status: GoogleConnectorStatus;
}

export class GoogleConnectorError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'GoogleConnectorError';
    this.statusCode = statusCode;
  }
}

// In-memory PKCE state store (single-use, 10 min TTL)
const pendingOAuthStates = new Map<string, PendingOAuthState>();

// ============================================================================
// Origin, Masking & Storage Helpers
// ============================================================================

function getDefaultOrigin(): string {
  const port = Number(process.env.PORT) || 3000;
  return `http://localhost:${port}`;
}

export function normalizeOrigin(origin?: string): string {
  const raw = (origin ?? '').trim();
  if (!raw) return getDefaultOrigin();
  return raw.replace(/\/+$/, '');
}

export function buildGoogleRedirectUri(origin?: string): string {
  return `${normalizeOrigin(origin)}/api/connectors/google/callback`;
}

function maskClientId(clientId: string): string | undefined {
  const trimmed = clientId.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= 12) {
    return `${trimmed.slice(0, 4)}••••`;
  }
  return `${trimmed.slice(0, 8)}••••${trimmed.slice(-8)}`;
}

function sanitizeEnabledServices(services: unknown): GoogleServiceId[] {
  if (!Array.isArray(services)) {
    return [...DEFAULT_GOOGLE_SERVICES];
  }
  const valid: GoogleServiceId[] = [];
  for (const item of services) {
    const parsed = GoogleServiceIdSchema.safeParse(item);
    if (parsed.success && !valid.includes(parsed.data)) {
      valid.push(parsed.data);
    }
  }
  return valid.length > 0 ? valid : [...DEFAULT_GOOGLE_SERVICES];
}

function getWriteLockScope(): string {
  const ctx = getRequestAuthContext();
  return ctx ? `sb:${ctx.userId}:${WRITE_LOCK_SCOPE}` : WRITE_LOCK_SCOPE;
}

function parseStoredGoogleData(raw: unknown): StoredGoogleConnectorData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const rawGoogle = raw as Record<string, unknown>;
  return {
    clientId: typeof rawGoogle.clientId === 'string' ? rawGoogle.clientId.trim() : undefined,
    clientSecret:
      typeof rawGoogle.clientSecret === 'string' ? rawGoogle.clientSecret.trim() : undefined,
    enabledServices: Array.isArray(rawGoogle.enabledServices)
      ? sanitizeEnabledServices(rawGoogle.enabledServices)
      : undefined,
    accessToken:
      typeof rawGoogle.accessToken === 'string' ? rawGoogle.accessToken.trim() : undefined,
    refreshToken:
      typeof rawGoogle.refreshToken === 'string' ? rawGoogle.refreshToken.trim() : undefined,
    expiresAt:
      typeof rawGoogle.expiresAt === 'number' && Number.isFinite(rawGoogle.expiresAt)
        ? rawGoogle.expiresAt
        : undefined,
    email: typeof rawGoogle.email === 'string' ? rawGoogle.email.trim() : undefined,
    grantedScopes: Array.isArray(rawGoogle.grantedScopes)
      ? rawGoogle.grantedScopes.filter(
          (s): s is string => typeof s === 'string' && s.trim().length > 0,
        )
      : undefined,
    lastSyncAt:
      typeof rawGoogle.lastSyncAt === 'string' ? rawGoogle.lastSyncAt.trim() : undefined,
    lastSyncSummary:
      typeof rawGoogle.lastSyncSummary === 'string'
        ? rawGoogle.lastSyncSummary.trim()
        : undefined,
  };
}

async function readConnectorsFile(): Promise<StoredConnectorsFile> {
  try {
    const raw = await readFile(CONNECTORS_FILE_PATH, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') {
      return {};
    }
    const obj = parsed as Record<string, unknown>;
    return { google: parseStoredGoogleData(obj.google) };
  } catch {
    return {};
  }
}

async function writeConnectorsFileUnlocked(file: StoredConnectorsFile): Promise<void> {
  await atomicWriteFile(CONNECTORS_FILE_PATH, JSON.stringify(file, null, 2) + '\n');
}

async function readStoredGoogleData(): Promise<StoredGoogleConnectorData> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { data, error } = await ctx.supabase
      .from('user_connectors')
      .select('google')
      .eq('user_id', ctx.userId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao ler conector Google: ${error.message}`);
    }
    return parseStoredGoogleData(data?.google);
  }

  const file = await readConnectorsFile();
  return file.google ?? {};
}

async function writeStoredGoogleDataUnlocked(nextGoogle: StoredGoogleConnectorData): Promise<void> {
  if (shouldUseCloudStorage()) {
    const ctx = getRequestAuthContext()!;
    const { error } = await ctx.supabase.from('user_connectors').upsert(
      {
        user_id: ctx.userId,
        google: nextGoogle,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'user_id' },
    );
    if (error) {
      throw new Error(`Erro ao salvar conector Google: ${error.message}`);
    }
    return;
  }

  const file = await readConnectorsFile();
  await writeConnectorsFileUnlocked({ ...file, google: nextGoogle });
}

async function resolveEffectiveGoogleData(): Promise<{
  stored: StoredGoogleConnectorData;
  clientId: string;
  clientSecret: string;
}> {
  // Ensure .env / .env.local files are loaded once via existing config loader
  await getRuntimeConfig();
  const stored = await readStoredGoogleData();

  const clientId = (stored.clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const clientSecret = (stored.clientSecret || process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();

  return { stored, clientId, clientSecret };
}

function toPublicStatus(
  stored: StoredGoogleConnectorData,
  clientId: string,
  clientSecret: string,
  origin?: string,
): GoogleConnectorStatus {
  const configured = Boolean(clientId);
  const connected = Boolean(configured && (stored.accessToken || stored.refreshToken));
  const scopes =
    stored.grantedScopes && stored.grantedScopes.length > 0
      ? stored.grantedScopes
      : [...GOOGLE_OAUTH_SCOPES];

  return {
    configured,
    connected,
    email: connected ? stored.email || undefined : undefined,
    clientIdPreview: maskClientId(clientId),
    hasClientSecret: Boolean(clientSecret),
    redirectUri: buildGoogleRedirectUri(origin),
    scopes,
    enabledServices: sanitizeEnabledServices(stored.enabledServices),
    lastSyncAt: stored.lastSyncAt || undefined,
    lastSyncSummary: stored.lastSyncSummary || undefined,
  };
}

// ============================================================================
// Public Config & Status API
// ============================================================================

export async function getGoogleConnectorStatus(origin?: string): Promise<GoogleConnectorStatus> {
  const { stored, clientId, clientSecret } = await resolveEffectiveGoogleData();
  return toPublicStatus(stored, clientId, clientSecret, origin);
}

export async function updateGoogleConnectorConfig(
  rawUpdate: GoogleConnectorConfigUpdate,
  origin?: string,
): Promise<GoogleConnectorStatus> {
  const patch = GoogleConnectorConfigUpdateSchema.parse(rawUpdate);
  const trimmedClientId = patch.clientId.trim();
  if (!trimmedClientId) {
    throw new GoogleConnectorError('Informe um Client ID válido do Google Cloud.', 400);
  }

  return withWriteLock(getWriteLockScope(), async () => {
    await getRuntimeConfig();
    const prev = await readStoredGoogleData();
    const prevClientId = (prev.clientId || process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
    const clientIdChanged = Boolean(prevClientId && prevClientId !== trimmedClientId);

    const incomingSecret = patch.clientSecret?.trim();
    const nextClientSecret =
      incomingSecret && incomingSecret.length > 0
        ? incomingSecret
        : clientIdChanged
          ? undefined
          : prev.clientSecret;

    const nextGoogle: StoredGoogleConnectorData = {
      ...prev,
      clientId: trimmedClientId,
      clientSecret: nextClientSecret,
      enabledServices:
        patch.enabledServices !== undefined
          ? sanitizeEnabledServices(patch.enabledServices)
          : sanitizeEnabledServices(prev.enabledServices),
    };

    if (clientIdChanged) {
      delete nextGoogle.accessToken;
      delete nextGoogle.refreshToken;
      delete nextGoogle.expiresAt;
      delete nextGoogle.email;
      delete nextGoogle.grantedScopes;
    }

    await writeStoredGoogleDataUnlocked(nextGoogle);

    const effectiveSecret = (
      nextGoogle.clientSecret ||
      process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
      ''
    ).trim();

    return toPublicStatus(nextGoogle, trimmedClientId, effectiveSecret, origin);
  });
}

// ============================================================================
// OAuth 2.0 Authorization Code + PKCE (S256)
// ============================================================================

function prunePendingOAuthStates(): void {
  const now = Date.now();
  for (const [state, entry] of pendingOAuthStates.entries()) {
    if (now - entry.createdAt > PENDING_OAUTH_TTL_MS) {
      pendingOAuthStates.delete(state);
    }
  }
  while (pendingOAuthStates.size > MAX_PENDING_OAUTH_STATES) {
    const oldest = pendingOAuthStates.keys().next().value;
    if (!oldest) break;
    pendingOAuthStates.delete(oldest);
  }
}

function generatePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

export async function buildGoogleAuthUrl(origin?: string): Promise<string> {
  const { clientId } = await resolveEffectiveGoogleData();
  if (!clientId) {
    throw new GoogleConnectorError(
      'Configure o Client ID do Google OAuth antes de conectar sua conta.',
      400,
    );
  }

  prunePendingOAuthStates();

  const state = randomBytes(24).toString('base64url');
  const { codeVerifier, codeChallenge } = generatePkcePair();
  const redirectUri = buildGoogleRedirectUri(origin);

  pendingOAuthStates.set(state, {
    codeVerifier,
    redirectUri,
    createdAt: Date.now(),
    authContext: getRequestAuthContext(),
  });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_OAUTH_SCOPES.join(' '),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
  });

  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

interface GoogleUserInfoResponse {
  email?: string;
  verified_email?: boolean;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new GoogleConnectorError(
        `Tempo limite excedido (${Math.round(timeoutMs / 1000)}s) ao comunicar com o Google.`,
        504,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function humanizeOAuthTokenError(data: GoogleTokenResponse, fallbackStatus: number): string {
  const code = (data.error || '').toLowerCase();
  const desc = (data.error_description || '').trim();

  if (/client_secret is missing/i.test(desc)) {
    return 'O Google exigiu o Client Secret para este Client ID (aplicativo Web). Salve o Client Secret na configuração e tente novamente.';
  }
  if (code === 'redirect_uri_mismatch') {
    return 'URI de redirecionamento não autorizada no Google Cloud Console. Adicione exatamente a Redirect URI exibida no FANYA.';
  }
  if (code === 'invalid_client') {
    return 'Client ID ou Client Secret inválidos. Revise as credenciais copiadas do Google Cloud Console.';
  }
  if (code === 'invalid_grant') {
    return 'Código ou permissão do Google expirados ou revogados. Conecte sua conta novamente.';
  }
  if (desc) {
    return `Erro na autenticação Google (${code || fallbackStatus}): ${desc}`;
  }
  return `Falha na autenticação com o Google (HTTP ${fallbackStatus}).`;
}

export async function handleGoogleOAuthCallback(
  code: string,
  state: string,
  origin?: string,
): Promise<GoogleConnectorStatus> {
  prunePendingOAuthStates();

  const pending = pendingOAuthStates.get(state);
  if (!pending) {
    throw new GoogleConnectorError(
      'Sessão de autenticação expirada ou inválida. Clique em "Conectar com Google" novamente.',
      400,
    );
  }
  // Consume state immediately (single-use)
  pendingOAuthStates.delete(state);

  const completeOAuthCallback = async (): Promise<GoogleConnectorStatus> => {
    const { clientId, clientSecret } = await resolveEffectiveGoogleData();
    if (!clientId) {
      throw new GoogleConnectorError('Client ID do Google OAuth não configurado.', 400);
    }

    const redirectUri = pending.redirectUri || buildGoogleRedirectUri(origin);

    const tokenBody = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      code_verifier: pending.codeVerifier,
      redirect_uri: redirectUri,
    });
    if (clientSecret) {
      tokenBody.set('client_secret', clientSecret);
    }

    const tokenRes = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString(),
    });

    const tokenData = (await tokenRes.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!tokenRes.ok || !tokenData.access_token) {
      throw new GoogleConnectorError(humanizeOAuthTokenError(tokenData, tokenRes.status), 400);
    }

    const accessToken = tokenData.access_token;
    const expiresInSec =
      typeof tokenData.expires_in === 'number' && Number.isFinite(tokenData.expires_in)
        ? tokenData.expires_in
        : 3600;
    const expiresAt = Date.now() + expiresInSec * 1000;
    const grantedScopes =
      typeof tokenData.scope === 'string' && tokenData.scope.trim().length > 0
        ? tokenData.scope.trim().split(/\s+/).filter(Boolean)
        : [...GOOGLE_OAUTH_SCOPES];

    let email: string | undefined;
    try {
      const userInfoRes = await fetchWithTimeout(
        'https://www.googleapis.com/oauth2/v2/userinfo',
        {
          headers: { Authorization: `Bearer ${accessToken}` },
        },
        10_000,
      );
      if (userInfoRes.ok) {
        const userInfo = (await userInfoRes.json().catch(() => ({}))) as GoogleUserInfoResponse;
        if (typeof userInfo.email === 'string' && userInfo.email.trim()) {
          email = userInfo.email.trim();
        }
      }
    } catch {
      // Best-effort email lookup; connection still succeeds with valid tokens
    }

    return withWriteLock(getWriteLockScope(), async () => {
      const prev = await readStoredGoogleData();
      const nextGoogle: StoredGoogleConnectorData = {
        ...prev,
        accessToken,
        refreshToken: tokenData.refresh_token?.trim() || prev.refreshToken,
        expiresAt,
        email: email || prev.email,
        grantedScopes,
      };

      await writeStoredGoogleDataUnlocked(nextGoogle);
      return toPublicStatus(nextGoogle, clientId, clientSecret, origin);
    });
  };

  if (pending.authContext) {
    return runWithAuthContext(pending.authContext, completeOAuthCallback);
  }
  return completeOAuthCallback();
}

export async function getValidGoogleAccessToken(): Promise<string> {
  const initial = await resolveEffectiveGoogleData();
  if (!initial.clientId) {
    throw new GoogleConnectorError('Conector Google não configurado.', 400);
  }
  if (!initial.stored.accessToken && !initial.stored.refreshToken) {
    throw new GoogleConnectorError(
      'Conta Google não conectada. Clique em "Conectar com Google" primeiro.',
      400,
    );
  }

  const now = Date.now();
  if (
    initial.stored.accessToken &&
    initial.stored.expiresAt &&
    initial.stored.expiresAt - now > ACCESS_TOKEN_REFRESH_MARGIN_MS
  ) {
    return initial.stored.accessToken;
  }

  return withWriteLock(getWriteLockScope(), async () => {
    const { stored, clientId, clientSecret } = await resolveEffectiveGoogleData();
    const lockedNow = Date.now();

    if (
      stored.accessToken &&
      stored.expiresAt &&
      stored.expiresAt - lockedNow > ACCESS_TOKEN_REFRESH_MARGIN_MS
    ) {
      return stored.accessToken;
    }

    if (!stored.refreshToken) {
      throw new GoogleConnectorError(
        'Sessão Google expirada e sem refresh token disponível. Reconecte sua conta Google.',
        401,
      );
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: stored.refreshToken,
    });
    if (clientSecret) {
      body.set('client_secret', clientSecret);
    }

    const res = await fetchWithTimeout('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    const data = (await res.json().catch(() => ({}))) as GoogleTokenResponse;
    if (!res.ok || !data.access_token) {
      if ((data.error || '').toLowerCase() === 'invalid_grant') {
        const prev = await readStoredGoogleData();
        const cleaned: StoredGoogleConnectorData = { ...prev };
        delete cleaned.accessToken;
        delete cleaned.refreshToken;
        delete cleaned.expiresAt;
        delete cleaned.email;
        delete cleaned.grantedScopes;
        await writeStoredGoogleDataUnlocked(cleaned);
      }
      throw new GoogleConnectorError(humanizeOAuthTokenError(data, res.status), 401);
    }

    const expiresInSec =
      typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
        ? data.expires_in
        : 3600;
    const nextExpiresAt = Date.now() + expiresInSec * 1000;

    const prev = await readStoredGoogleData();
    const nextGoogle: StoredGoogleConnectorData = {
      ...prev,
      accessToken: data.access_token,
      refreshToken: data.refresh_token?.trim() || prev.refreshToken,
      expiresAt: nextExpiresAt,
    };

    await writeStoredGoogleDataUnlocked(nextGoogle);
    return data.access_token;
  });
}

export async function disconnectGoogle(origin?: string): Promise<GoogleConnectorStatus> {
  const { stored } = await resolveEffectiveGoogleData();
  const tokenToRevoke = stored.refreshToken || stored.accessToken;

  if (tokenToRevoke) {
    try {
      await fetchWithTimeout(
        'https://oauth2.googleapis.com/revoke',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: tokenToRevoke }).toString(),
        },
        REVOKE_HTTP_TIMEOUT_MS,
      );
    } catch {
      // Best-effort revocation; local tokens are still cleared
    }
  }

  return withWriteLock(getWriteLockScope(), async () => {
    await getRuntimeConfig();
    const prev = await readStoredGoogleData();
    const nextGoogle: StoredGoogleConnectorData = { ...prev };
    delete nextGoogle.accessToken;
    delete nextGoogle.refreshToken;
    delete nextGoogle.expiresAt;
    delete nextGoogle.email;
    delete nextGoogle.grantedScopes;

    await writeStoredGoogleDataUnlocked(nextGoogle);

    const effectiveClientId = (
      nextGoogle.clientId ||
      process.env.GOOGLE_OAUTH_CLIENT_ID ||
      ''
    ).trim();
    const effectiveClientSecret = (
      nextGoogle.clientSecret ||
      process.env.GOOGLE_OAUTH_CLIENT_SECRET ||
      ''
    ).trim();

    return toPublicStatus(nextGoogle, effectiveClientId, effectiveClientSecret, origin);
  });
}

// ============================================================================
// Google Workspace API Helpers & Service Extractors
// ============================================================================

interface GoogleApiErrorBody {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    errors?: Array<{ reason?: string; message?: string }>;
  };
}

class GoogleApiHttpError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly apiStatus: string;

  constructor(message: string, status: number, reason: string, apiStatus: string) {
    super(message);
    this.name = 'GoogleApiHttpError';
    this.status = status;
    this.reason = reason;
    this.apiStatus = apiStatus;
  }
}

async function fetchGoogleApiJson<T>(url: string, accessToken: string): Promise<T> {
  const res = await fetchWithTimeout(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json',
    },
  });

  if (!res.ok) {
    const errBody = (await res.json().catch(() => ({}))) as GoogleApiErrorBody;
    const message = errBody.error?.message || `HTTP ${res.status}`;
    const reason = errBody.error?.errors?.[0]?.reason || '';
    const apiStatus = errBody.error?.status || '';
    throw new GoogleApiHttpError(message, res.status, reason, apiStatus);
  }

  return (await res.json()) as T;
}

function formatServiceErrorWarning(service: GoogleServiceId, err: unknown): string {
  const meta: Record<GoogleServiceId, { label: string; apiName: string }> = {
    gmail: { label: 'Gmail', apiName: 'Gmail API' },
    calendar: { label: 'Google Agenda', apiName: 'Google Calendar API' },
    drive: { label: 'Google Drive', apiName: 'Google Drive API' },
  };
  const { label, apiName } = meta[service];

  if (err instanceof GoogleApiHttpError) {
    const msgLower = err.message.toLowerCase();
    const reasonLower = err.reason.toLowerCase();

    if (
      reasonLower === 'accessnotconfigured' ||
      msgLower.includes('has not been used in project') ||
      msgLower.includes('it is disabled') ||
      msgLower.includes('api is not enabled')
    ) {
      return `${label}: a ${apiName} não está ativada no seu projeto do Google Cloud Console. Ative-a em "APIs e serviços > Biblioteca" e sincronize novamente.`;
    }

    if (
      reasonLower === 'insufficientpermissions' ||
      err.apiStatus === 'PERMISSION_DENIED' && msgLower.includes('insufficient')
    ) {
      return `${label}: permissão de leitura não concedida. Desconecte e conecte novamente autorizando todos os escopos solicitados.`;
    }

    if (err.status === 401 || err.apiStatus === 'UNAUTHENTICATED') {
      return `${label}: sessão do Google expirada ou revogada. Reconecte sua conta Google.`;
    }

    if (err.status === 429 || reasonLower === 'ratelimitexceeded' || reasonLower === 'userratelimitexceeded') {
      return `${label}: limite temporário de requisições da API do Google atingido. Aguarde alguns instantes e sincronize novamente.`;
    }

    return `${label}: não foi possível sincronizar (${err.message}).`;
  }

  const detail = err instanceof Error ? err.message : 'erro inesperado';
  return `${label}: não foi possível sincronizar (${detail}).`;
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await mapper(items[idx], idx);
    }
  });

  await Promise.all(workers);
  return results;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_match, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : '';
    });
}

function cleanSnippetText(input: string, maxLen = 280): string {
  const withoutTags = input.replace(/<[^>]+>/g, ' ');
  const decoded = decodeHtmlEntities(withoutTags).replace(/\s+/g, ' ').trim();
  if (decoded.length <= maxLen) return decoded;
  return `${decoded.slice(0, maxLen - 1).trimEnd()}…`;
}

function formatIsoDatePtBr(iso?: string): string {
  if (!iso) return 'data não informada';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  const datePart = `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
  if (!iso.includes('T')) return datePart;
  return `${datePart} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface ExtractedServiceDocument {
  service: GoogleServiceId;
  filename: string;
  text: string;
  count: number;
}

// ----------------------------------------------------------------------------
// 1. Gmail Extractor
// ----------------------------------------------------------------------------

interface GmailMessageListResponse {
  messages?: Array<{ id: string; threadId?: string }>;
}

interface GmailMessageMetadataResponse {
  id: string;
  snippet?: string;
  payload?: {
    headers?: Array<{ name?: string; value?: string }>;
  };
}

async function extractGmailDocument(
  accessToken: string,
  daysBack: number,
): Promise<ExtractedServiceDocument> {
  const query = `newer_than:${daysBack}d -category:promotions -category:social`;
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=35&q=${encodeURIComponent(query)}`;
  const listData = await fetchGoogleApiJson<GmailMessageListResponse>(listUrl, accessToken);
  const refs = (listData.messages ?? []).slice(0, 35);

  if (refs.length === 0) {
    return {
      service: 'gmail',
      filename: `Google_Gmail_ultimos_${daysBack}d.txt`,
      text: '',
      count: 0,
    };
  }

  const rawDetails = await mapWithConcurrency(refs, 5, async (ref) => {
    const detailUrl =
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}` +
      '?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject&metadataHeaders=Date';
    try {
      return await fetchGoogleApiJson<GmailMessageMetadataResponse>(detailUrl, accessToken);
    } catch {
      return null;
    }
  });

  const messages = rawDetails.filter((m): m is GmailMessageMetadataResponse => m !== null);
  const senderCounts = new Map<string, number>();

  const formattedItems: string[] = [];
  for (const msg of messages) {
    const headers = msg.payload?.headers ?? [];
    const getHeader = (name: string): string => {
      const target = name.toLowerCase();
      return headers.find((h) => h.name?.toLowerCase() === target)?.value?.trim() ?? '';
    };

    const from = getHeader('From') || 'Remetente desconhecido';
    const to = getHeader('To');
    const subject = getHeader('Subject') || '(sem assunto)';
    const date = getHeader('Date');
    const snippet = cleanSnippetText(msg.snippet ?? '', 260);

    senderCounts.set(from, (senderCounts.get(from) ?? 0) + 1);

    const lines = [
      `- Assunto: ${subject}`,
      `  De: ${from}${to ? ` | Para: ${to}` : ''}${date ? ` | Data: ${date}` : ''}`,
    ];
    if (snippet) {
      lines.push(`  Trecho: ${snippet}`);
    }
    formattedItems.push(lines.join('\n'));
  }

  const topSenders = [...senderCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12);

  const docLines: string[] = [
    `# Resumo do Gmail (últimos ${daysBack} dias)`,
    `Sincronizado em: ${formatIsoDatePtBr(new Date().toISOString())}`,
    `Mensagens analisadas: ${messages.length} (excluindo promoções e redes sociais)`,
    '',
    '## Remetentes mais frequentes',
    ...(topSenders.length > 0
      ? topSenders.map(([sender, count]) => `- ${sender} (${count} ${count === 1 ? 'e-mail' : 'e-mails'})`)
      : ['- Nenhum remetente recorrente identificado.']),
    '',
    '## Assuntos e trechos recentes',
    ...formattedItems,
    '',
  ];

  return {
    service: 'gmail',
    filename: `Google_Gmail_ultimos_${daysBack}d.txt`,
    text: docLines.join('\n'),
    count: messages.length,
  };
}

// ----------------------------------------------------------------------------
// 2. Google Calendar Extractor
// ----------------------------------------------------------------------------

interface GoogleCalendarEvent {
  id?: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  recurringEventId?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  organizer?: { displayName?: string; email?: string; self?: boolean };
  attendees?: Array<{ displayName?: string; email?: string; self?: boolean; resource?: boolean }>;
}

interface GoogleCalendarEventsResponse {
  items?: GoogleCalendarEvent[];
}

async function extractCalendarDocument(
  accessToken: string,
  daysBack: number,
): Promise<ExtractedServiceDocument> {
  const nowMs = Date.now();
  const timeMin = new Date(nowMs - daysBack * 24 * 60 * 60 * 1000).toISOString();
  const timeMax = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();

  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy: 'startTime',
    maxResults: '60',
    timeMin,
    timeMax,
  });

  const url = `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`;
  const data = await fetchGoogleApiJson<GoogleCalendarEventsResponse>(url, accessToken);
  const events = (data.items ?? []).filter((ev) => ev.status !== 'cancelled').slice(0, 60);

  if (events.length === 0) {
    return {
      service: 'calendar',
      filename: `Google_Agenda_${daysBack}d_a_30d.txt`,
      text: '',
      count: 0,
    };
  }

  const titleCounts = new Map<string, { label: string; count: number; recurring: boolean }>();
  const participantCounts = new Map<string, number>();

  const eventLines: string[] = [];

  for (const ev of events) {
    const title = ev.summary?.trim() || '(Evento sem título)';
    const key = title.toLowerCase();
    const prevTitle = titleCounts.get(key);
    titleCounts.set(key, {
      label: prevTitle?.label ?? title,
      count: (prevTitle?.count ?? 0) + 1,
      recurring: Boolean(prevTitle?.recurring || ev.recurringEventId),
    });

    const startRaw = ev.start?.dateTime ?? ev.start?.date;
    const endRaw = ev.end?.dateTime ?? ev.end?.date;
    const isAllDay = Boolean(ev.start?.date && !ev.start?.dateTime);
    const whenText = isAllDay
      ? `${formatIsoDatePtBr(startRaw)} (dia inteiro)`
      : `${formatIsoDatePtBr(startRaw)}${endRaw ? ` até ${formatIsoDatePtBr(endRaw)}` : ''}`;

    const attendees = (ev.attendees ?? [])
      .filter((a) => !a.resource && !a.self)
      .map((a) => {
        if (a.displayName && a.email) return `${a.displayName} <${a.email}>`;
        return a.displayName || a.email || '';
      })
      .filter(Boolean);

    for (const person of attendees) {
      participantCounts.set(person, (participantCounts.get(person) ?? 0) + 1);
    }

    const lines = [
      `- ${whenText} | ${title}${ev.recurringEventId ? ' [recorrente]' : ''}`,
    ];
    if (attendees.length > 0) {
      lines.push(`  Participantes: ${attendees.slice(0, 6).join(', ')}${attendees.length > 6 ? ` (+${attendees.length - 6})` : ''}`);
    }
    if (ev.location?.trim()) {
      lines.push(`  Local: ${ev.location.trim().slice(0, 140)}`);
    }
    if (ev.description?.trim()) {
      const cleanedDesc = cleanSnippetText(ev.description, 180);
      if (cleanedDesc) {
        lines.push(`  Notas: ${cleanedDesc}`);
      }
    }
    eventLines.push(lines.join('\n'));
  }

  const recurringOrFrequent = [...titleCounts.values()]
    .filter((entry) => entry.recurring || entry.count >= 2)
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
    .slice(0, 15);

  const topParticipants = [...participantCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12);

  const docLines: string[] = [
    `# Resumo do Google Agenda (-${daysBack} dias até +30 dias)`,
    `Sincronizado em: ${formatIsoDatePtBr(new Date().toISOString())}`,
    `Eventos analisados: ${events.length}`,
    '',
    '## Eventos recorrentes e compromissos frequentes',
    ...(recurringOrFrequent.length > 0
      ? recurringOrFrequent.map(
          (item) => `- ${item.label} (${item.count} ${item.count === 1 ? 'ocorrência' : 'ocorrências'})`,
        )
      : ['- Nenhum evento recorrente identificado no período.']),
    '',
    '## Participantes frequentes em reuniões',
    ...(topParticipants.length > 0
      ? topParticipants.map(
          ([person, count]) => `- ${person} (${count} ${count === 1 ? 'evento' : 'eventos'})`,
        )
      : ['- Nenhum participante recorrente identificado.']),
    '',
    '## Compromissos e reuniões no período',
    ...eventLines,
    '',
  ];

  return {
    service: 'calendar',
    filename: `Google_Agenda_${daysBack}d_a_30d.txt`,
    text: docLines.join('\n'),
    count: events.length,
  };
}

// ----------------------------------------------------------------------------
// 3. Google Drive Extractor
// ----------------------------------------------------------------------------

interface GoogleDriveFile {
  id?: string;
  name?: string;
  mimeType?: string;
  modifiedTime?: string;
  owners?: Array<{ displayName?: string; emailAddress?: string }>;
}

interface GoogleDriveFilesResponse {
  files?: GoogleDriveFile[];
}

function friendlyDriveMimeType(mimeType?: string): string {
  switch (mimeType) {
    case 'application/vnd.google-apps.document':
      return 'Google Docs';
    case 'application/vnd.google-apps.spreadsheet':
      return 'Google Planilhas';
    case 'application/vnd.google-apps.presentation':
      return 'Google Apresentações';
    case 'application/vnd.google-apps.folder':
      return 'Pasta';
    case 'application/vnd.google-apps.form':
      return 'Google Formulários';
    case 'application/pdf':
      return 'PDF';
    case 'text/plain':
      return 'Texto';
    case 'text/markdown':
      return 'Markdown';
    case 'text/csv':
      return 'CSV';
    default: {
      if (!mimeType) return 'Arquivo';
      if (mimeType.startsWith('image/')) return 'Imagem';
      if (mimeType.startsWith('video/')) return 'Vídeo';
      if (mimeType.startsWith('audio/')) return 'Áudio';
      if (mimeType.includes('wordprocessingml') || mimeType.includes('msword')) return 'Documento Word';
      if (mimeType.includes('spreadsheetml') || mimeType.includes('ms-excel')) return 'Planilha Excel';
      if (mimeType.includes('presentationml') || mimeType.includes('ms-powerpoint')) {
        return 'Apresentação';
      }
      return mimeType.split('/').pop() || 'Arquivo';
    }
  }
}

async function extractDriveDocument(accessToken: string): Promise<ExtractedServiceDocument> {
  const params = new URLSearchParams({
    pageSize: '40',
    q: 'trashed = false',
    orderBy: 'modifiedTime desc',
    fields: 'files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress))',
  });

  const url = `https://www.googleapis.com/drive/v3/files?${params.toString()}`;
  const data = await fetchGoogleApiJson<GoogleDriveFilesResponse>(url, accessToken);
  const files = (data.files ?? []).slice(0, 40);

  if (files.length === 0) {
    return {
      service: 'drive',
      filename: 'Google_Drive_arquivos_recentes.txt',
      text: '',
      count: 0,
    };
  }

  const typeCounts = new Map<string, number>();
  const ownerCounts = new Map<string, number>();
  const fileLines: string[] = [];

  for (const file of files) {
    const name = file.name?.trim() || '(Sem nome)';
    const typeLabel = friendlyDriveMimeType(file.mimeType);
    typeCounts.set(typeLabel, (typeCounts.get(typeLabel) ?? 0) + 1);

    const ownerObj = file.owners?.[0];
    const ownerLabel = ownerObj
      ? ownerObj.displayName && ownerObj.emailAddress
        ? `${ownerObj.displayName} <${ownerObj.emailAddress}>`
        : ownerObj.displayName || ownerObj.emailAddress || ''
      : '';

    if (ownerLabel) {
      ownerCounts.set(ownerLabel, (ownerCounts.get(ownerLabel) ?? 0) + 1);
    }

    const modified = formatIsoDatePtBr(file.modifiedTime);
    fileLines.push(
      `- [${typeLabel}] ${name} | Modificado em: ${modified}${ownerLabel ? ` | Dono: ${ownerLabel}` : ''}`,
    );
  }

  const sortedTypes = [...typeCounts.entries()].sort((a, b) => b[1] - a[1]);
  const sortedOwners = [...ownerCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10);

  const docLines: string[] = [
    '# Resumo do Google Drive (arquivos modificados recentemente)',
    `Sincronizado em: ${formatIsoDatePtBr(new Date().toISOString())}`,
    `Arquivos analisados: ${files.length}`,
    '',
    '## Tipos de arquivos mais ativos',
    ...sortedTypes.map(([type, count]) => `- ${type}: ${count}`),
    '',
    '## Principais proprietários / colaboradores',
    ...(sortedOwners.length > 0
      ? sortedOwners.map(([owner, count]) => `- ${owner} (${count} ${count === 1 ? 'arquivo' : 'arquivos'})`)
      : ['- Não informado']),
    '',
    '## Documentos, planilhas e projetos recentes',
    ...fileLines,
    '',
  ];

  return {
    service: 'drive',
    filename: 'Google_Drive_arquivos_recentes.txt',
    text: docLines.join('\n'),
    count: files.length,
  };
}

// ============================================================================
// Workspace Sync Orchestration
// ============================================================================

export async function syncGoogleWorkspace(
  rawRequest: GoogleSyncRequest = {},
  origin?: string,
): Promise<GoogleSyncResult> {
  const parsedReq = GoogleSyncRequestSchema.parse(rawRequest);
  const daysBack = parsedReq.daysBack ?? 30;

  const { stored, clientId, clientSecret } = await resolveEffectiveGoogleData();
  const requestedServices =
    parsedReq.services !== undefined
      ? [...new Set(parsedReq.services)]
      : sanitizeEnabledServices(stored.enabledServices);

  if (requestedServices.length === 0) {
    throw new GoogleConnectorError(
      'Selecione ao menos um serviço Google (Gmail, Agenda ou Drive) para sincronizar.',
      400,
    );
  }

  const accessToken = await getValidGoogleAccessToken();

  const warnings: string[] = [];
  const extractedDocs: ExtractedServiceDocument[] = [];
  const counts: Record<GoogleServiceId, number> = {
    gmail: 0,
    calendar: 0,
    drive: 0,
  };
  const succeededServices = new Set<GoogleServiceId>();

  await Promise.all(
    requestedServices.map(async (service) => {
      try {
        let doc: ExtractedServiceDocument;
        if (service === 'gmail') {
          doc = await extractGmailDocument(accessToken, daysBack);
        } else if (service === 'calendar') {
          doc = await extractCalendarDocument(accessToken, daysBack);
        } else {
          doc = await extractDriveDocument(accessToken);
        }

        succeededServices.add(service);
        counts[service] = doc.count;
        if (doc.text.trim().length > 0) {
          extractedDocs.push(doc);
        }
      } catch (err) {
        warnings.push(formatServiceErrorWarning(service, err));
      }
    }),
  );

  // Keep deterministic order (gmail, calendar, drive)
  const serviceOrder: Record<GoogleServiceId, number> = { gmail: 0, calendar: 1, drive: 2 };
  extractedDocs.sort((a, b) => serviceOrder[a.service] - serviceOrder[b.service]);

  let jobId: string | null = null;
  let totalFiles = 0;
  let totalChars = 0;
  let sampledChars = 0;
  let topParticipants: Array<{ name: string; count: number }> = [];

  if (extractedDocs.length > 0) {
    const encoder = new TextEncoder();
    const incoming: IncomingFileInput[] = extractedDocs.map((doc) => {
      const bytes = encoder.encode(doc.text);
      return {
        filename: doc.filename,
        mimeType: 'text/plain',
        sizeBytes: bytes.byteLength,
        buffer: bytes,
      };
    });

    const parsed = await parseUploadedFiles(incoming);
    warnings.push(...parsed.stats.warnings);

    const existingUploads = await harnessStorage.readUploads();
    const combinedUploads = [...parsed.uploads, ...existingUploads].slice(0, 50);
    await harnessStorage.writeUploads(combinedUploads);

    jobId = await startFromFiles(parsed.files, parsed.sampledText);

    totalFiles = parsed.stats.totalFiles;
    totalChars = parsed.stats.totalChars;
    sampledChars = parsed.stats.sampledChars;
    topParticipants = parsed.stats.topParticipants;
  }

  const summaryParts: string[] = [];
  if (succeededServices.has('gmail')) {
    summaryParts.push(`Gmail: ${counts.gmail} ${counts.gmail === 1 ? 'e-mail' : 'e-mails'}`);
  }
  if (succeededServices.has('calendar')) {
    summaryParts.push(
      `Agenda: ${counts.calendar} ${counts.calendar === 1 ? 'evento' : 'eventos'}`,
    );
  }
  if (succeededServices.has('drive')) {
    summaryParts.push(`Drive: ${counts.drive} ${counts.drive === 1 ? 'arquivo' : 'arquivos'}`);
  }

  const summary =
    summaryParts.length > 0
      ? summaryParts.join(' · ')
      : 'Nenhum serviço pôde ser sincronizado. Veja os avisos abaixo.';

  const syncedAt = new Date().toISOString();

  const updatedStatus = await withWriteLock(getWriteLockScope(), async () => {
    const prev = await readStoredGoogleData();
    const nextGoogle: StoredGoogleConnectorData = {
      ...prev,
      enabledServices: requestedServices,
      lastSyncAt: syncedAt,
      lastSyncSummary: summary,
    };
    await writeStoredGoogleDataUnlocked(nextGoogle);
    return toPublicStatus(nextGoogle, clientId, clientSecret, origin);
  });

  return {
    summary,
    warnings,
    stats: {
      gmailMessages: counts.gmail,
      calendarEvents: counts.calendar,
      driveFiles: counts.drive,
      totalFiles,
      totalMessages: counts.gmail + counts.calendar + counts.drive,
      totalChars,
      sampledChars,
      topParticipants,
      warnings,
    },
    jobId,
    status: updatedStatus,
  };
}

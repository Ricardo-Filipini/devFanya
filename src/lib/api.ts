import type {
  AppConfigUpdate,
  AppConfigView,
  ConfigTestResult,
  OkfConcept,
  OkfConceptUpsertInput,
  OkfFolder,
  OpenRouterModelsResponse,
  PersonalHarnessSnapshot,
  PersonalSkill,
  PersonalSkillUpsertInput,
} from '../../shared/contracts.js';
import { getAccessToken } from './supabaseAuth.js';

export interface HealthResponse {
  ok: boolean;
  service: string;
  timestamp: string;
  provider: string;
  activeKeyConfigured: boolean;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

function buildAuthHeaders(initHeaders?: HeadersInit): Headers {
  const headers = new Headers(initHeaders);
  const token = getAccessToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  return headers;
}

export function withAuthTokenQuery(url: string): string {
  const token = getAccessToken();
  if (!token) return url;
  if (typeof window === 'undefined') {
    const sep = url.includes('?') ? '&' : '?';
    return `${url}${sep}token=${encodeURIComponent(token)}`;
  }
  const parsed = new URL(url, window.location.origin);
  parsed.searchParams.set('token', token);
  if (url.startsWith('/')) {
    return `${parsed.pathname}${parsed.search}`;
  }
  return parsed.toString();
}

export async function apiDownloadBlob(url: string, filename: string): Promise<void> {
  const headers = buildAuthHeaders();
  const res = await fetch(url, { headers });

  if (!res.ok) {
    const isJson = res.headers.get('content-type')?.includes('application/json');
    const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');
    const message =
      (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : null) || `Erro HTTP ${res.status}`;
    throw new ApiError(message, res.status, data);
  }

  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 1000);
}

export async function apiRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = buildAuthHeaders(init?.headers);
  if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, {
    ...init,
    headers,
  });

  const isJson = res.headers.get('content-type')?.includes('application/json');
  const data = isJson ? await res.json().catch(() => null) : await res.text().catch(() => '');

  if (!res.ok) {
    const message =
      (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string'
        ? data.error
        : null) || `Erro HTTP ${res.status}`;
    throw new ApiError(message, res.status, data);
  }

  return data as T;
}

export function apiGetHealth(): Promise<HealthResponse> {
  return apiRequest<HealthResponse>('/api/health');
}

export function apiGetConfig(): Promise<AppConfigView> {
  return apiRequest<AppConfigView>('/api/config');
}

export function apiUpdateConfig(payload: AppConfigUpdate): Promise<AppConfigView> {
  return apiRequest<AppConfigView>('/api/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function apiTestConfig(): Promise<ConfigTestResult> {
  const res = await fetch('/api/config/test', {
    method: 'POST',
    headers: buildAuthHeaders(),
  });
  const data = (await res.json()) as ConfigTestResult;
  return data;
}

export function apiSearchOpenRouterModels(
  query = '',
  tier: 'all' | 'free' | 'paid' = 'all',
): Promise<OpenRouterModelsResponse> {
  const params = new URLSearchParams();
  params.set('q', query.trim());
  params.set('tier', tier);
  return apiRequest<OpenRouterModelsResponse>(
    `/api/config/openrouter/models?${params.toString()}`,
  );
}

export function apiGetPersonalHarness(): Promise<PersonalHarnessSnapshot> {
  return apiRequest<PersonalHarnessSnapshot>('/api/harness/personal');
}

export function apiUpsertPrivateConcept(
  folder: OkfFolder,
  id: string,
  payload: OkfConceptUpsertInput,
): Promise<OkfConcept> {
  return apiRequest<OkfConcept>(
    `/api/harness/personal/private/okf/${encodeURIComponent(folder)}/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export function apiDeletePrivateConcept(
  folder: OkfFolder,
  id: string,
): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(
    `/api/harness/personal/private/okf/${encodeURIComponent(folder)}/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

export function apiUpsertSkill(
  id: string,
  payload: PersonalSkillUpsertInput,
): Promise<PersonalSkill> {
  return apiRequest<PersonalSkill>(
    `/api/harness/personal/private/skills/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      body: JSON.stringify(payload),
    },
  );
}

export function apiDeleteSkill(id: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(
    `/api/harness/personal/private/skills/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

import type {
  AppManifest,
  AppRevisionSummary,
  AppShareState,
  AppSummary,
  BridgeHttpRequest,
  OkfFolder,
  PendingProposal,
} from '../../../shared/contracts.js';
import { apiRequest } from '../../lib/api.js';

export interface AppsListResponse {
  apps: AppSummary[];
}

export interface CanaryAppResponse {
  app: AppSummary;
  manifest?: AppManifest;
}

export interface GenerateAppRequest {
  ideaId?: string;
  title: string;
  prompt: string;
  selectedScopes: OkfFolder[];
}

export interface GenerateAppResponse {
  app: AppSummary;
  manifest: AppManifest;
  usedContextNodes: string[];
  summary: string;
}

export interface AppDetailResponse {
  summary: AppSummary;
  manifest: AppManifest;
  revisions: AppRevisionSummary[];
  pendingProposal: PendingProposal | null;
  sessionToken: string;
}

export interface AppRenderResponse {
  srcdoc: string;
  sessionToken: string;
  source: 'draft' | 'proposal';
}

export interface EditAppResponse {
  revision: AppRevisionSummary;
  manifest: AppManifest;
  srcdoc: string;
  sessionToken: string;
}

export interface ProposeFixResponse {
  proposal: PendingProposal;
  srcdoc: string;
  sessionToken: string;
}

export interface ApplyFixResponse {
  revision: AppRevisionSummary;
  srcdoc: string;
  sessionToken: string;
}

export interface DiscardFixResponse {
  ok: boolean;
  srcdoc: string;
  sessionToken: string;
}

export interface RestoreRevisionResponse {
  ok: boolean;
  activeRevisionId: string;
  srcdoc: string;
  sessionToken: string;
}

export interface BridgeHttpResponse {
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface SharedAppPublicResponse {
  app: {
    id: string;
    name: string;
    description: string;
    collections: AppManifest['collections'];
    requestedPersonalScopes: OkfFolder[];
    shareSlug: string;
    createdAt: string;
    updatedAt: string;
  };
  agentMd: string;
  srcdoc: string;
  sessionToken: string;
}

export interface ForkSharedAppResponse {
  appId: string;
  name: string;
}

export function apiListApps(): Promise<AppsListResponse> {
  return apiRequest<AppsListResponse>('/api/apps');
}

export function apiCreateCanaryApp(): Promise<CanaryAppResponse> {
  return apiRequest<CanaryAppResponse>('/api/apps/canary', {
    method: 'POST',
  });
}

export function apiGenerateApp(payload: GenerateAppRequest): Promise<GenerateAppResponse> {
  return apiRequest<GenerateAppResponse>('/api/apps/generate', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function apiGetAppDetail(appId: string): Promise<AppDetailResponse> {
  return apiRequest<AppDetailResponse>(`/api/apps/${encodeURIComponent(appId)}`);
}

export function apiRenderApp(
  appId: string,
  source: 'draft' | 'proposal' = 'draft',
): Promise<AppRenderResponse> {
  return apiRequest<AppRenderResponse>(
    `/api/apps/${encodeURIComponent(appId)}/render?source=${encodeURIComponent(source)}`,
  );
}

export function apiEditApp(appId: string, instruction: string): Promise<EditAppResponse> {
  return apiRequest<EditAppResponse>(`/api/apps/${encodeURIComponent(appId)}/edit`, {
    method: 'POST',
    body: JSON.stringify({ instruction }),
  });
}

export function apiProposeFix(
  appId: string,
  payload: { errorMessage: string; stack?: string },
): Promise<ProposeFixResponse> {
  return apiRequest<ProposeFixResponse>(`/api/apps/${encodeURIComponent(appId)}/propose-fix`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function apiApplyFix(appId: string): Promise<ApplyFixResponse> {
  return apiRequest<ApplyFixResponse>(`/api/apps/${encodeURIComponent(appId)}/apply-fix`, {
    method: 'POST',
  });
}

export function apiDiscardFix(appId: string): Promise<DiscardFixResponse> {
  return apiRequest<DiscardFixResponse>(`/api/apps/${encodeURIComponent(appId)}/discard-fix`, {
    method: 'POST',
  });
}

export function apiRestoreRevision(
  appId: string,
  revId: string,
): Promise<RestoreRevisionResponse> {
  return apiRequest<RestoreRevisionResponse>(
    `/api/apps/${encodeURIComponent(appId)}/revisions/${encodeURIComponent(revId)}/restore`,
    {
      method: 'POST',
    },
  );
}

export function apiDeleteApp(appId: string): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(`/api/apps/${encodeURIComponent(appId)}`, {
    method: 'DELETE',
  });
}

export function apiGetAppShareState(appId: string): Promise<AppShareState> {
  return apiRequest<AppShareState>(
    `/api/shared/apps/${encodeURIComponent(appId)}/share`,
  );
}

export function apiSetAppShareState(
  appId: string,
  isShared: boolean,
): Promise<AppShareState> {
  return apiRequest<AppShareState>(
    `/api/shared/apps/${encodeURIComponent(appId)}/share`,
    {
      method: 'POST',
      body: JSON.stringify({ isShared }),
    },
  );
}

export function apiGetSharedApp(slug: string): Promise<SharedAppPublicResponse> {
  return apiRequest<SharedAppPublicResponse>(
    `/api/shared/${encodeURIComponent(slug)}`,
  );
}

export function apiForkSharedApp(slug: string): Promise<ForkSharedAppResponse> {
  return apiRequest<ForkSharedAppResponse>(
    `/api/shared/${encodeURIComponent(slug)}/fork`,
    {
      method: 'POST',
    },
  );
}

export async function apiBridgeCall(
  appId: string,
  body: BridgeHttpRequest,
): Promise<BridgeHttpResponse> {
  try {
    return await apiRequest<BridgeHttpResponse>(`/api/bridge/${encodeURIComponent(appId)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Erro ao comunicar com a ponte local.',
    };
  }
}

export const SCOPE_LABELS: Record<
  OkfFolder,
  { label: string; description: string; badgeClass: string }
> = {
  perfil: {
    label: 'Perfil',
    description: 'Seu papel, preferências e estilo de comunicação',
    badgeClass: 'bg-zinc-100 text-zinc-800 border-zinc-200/80',
  },
  rotinas: {
    label: 'Rotinas',
    description: 'Seus hábitos, horários e fluxos recorrentes',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200/80',
  },
  pessoas: {
    label: 'Pessoas',
    description: 'Contatos, equipe, clientes e relações',
    badgeClass: 'bg-sky-50 text-sky-700 border-sky-200/80',
  },
  projetos: {
    label: 'Projetos',
    description: 'Demandas, metas e iniciativas em andamento',
    badgeClass: 'bg-zinc-100 text-zinc-700 border-zinc-300/80',
  },
};

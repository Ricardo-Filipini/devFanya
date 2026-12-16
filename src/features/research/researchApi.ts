import type {
  OkfConcept,
  OkfFolder,
  ResearchFinding,
  ResearchJobEvent,
  ResearchRunRequest,
} from '../../../shared/contracts.js';
import { apiRequest, withAuthTokenQuery } from '../../lib/api.js';

export interface ResearchFindingsResponse {
  findings: ResearchFinding[];
}

export interface ResearchRunResponse {
  jobId: string;
}

export interface AcceptResearchFindingPayload {
  title?: string;
  summary?: string;
  details?: string;
  targetFolder?: OkfFolder;
}

export interface AcceptResearchFindingResponse {
  finding: ResearchFinding;
  concept: OkfConcept;
}

export interface DismissResearchFindingResponse {
  finding: ResearchFinding;
}

export interface DeleteResearchFindingResponse {
  ok: boolean;
}

export function apiGetResearchFindings(): Promise<ResearchFindingsResponse> {
  return apiRequest<ResearchFindingsResponse>('/api/research/findings');
}

export function apiRunWebResearch(payload?: ResearchRunRequest): Promise<ResearchRunResponse> {
  return apiRequest<ResearchRunResponse>('/api/research/run', {
    method: 'POST',
    body: JSON.stringify(payload ?? {}),
  });
}

export function createResearchEventSource(jobId: string): EventSource {
  return new EventSource(
    withAuthTokenQuery(`/api/research/jobs/${encodeURIComponent(jobId)}/events`),
  );
}

export function parseResearchJobEvent(raw: string): ResearchJobEvent | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'stage' in parsed &&
      'message' in parsed &&
      typeof (parsed as { stage: unknown }).stage === 'string' &&
      typeof (parsed as { message: unknown }).message === 'string'
    ) {
      return parsed as ResearchJobEvent;
    }
    return null;
  } catch {
    return null;
  }
}

export function apiAcceptResearchFinding(
  id: string,
  payload?: AcceptResearchFindingPayload,
): Promise<AcceptResearchFindingResponse> {
  return apiRequest<AcceptResearchFindingResponse>(
    `/api/research/findings/${encodeURIComponent(id)}/accept`,
    {
      method: 'POST',
      body: JSON.stringify(payload ?? {}),
    },
  );
}

export function apiDismissResearchFinding(id: string): Promise<DismissResearchFindingResponse> {
  return apiRequest<DismissResearchFindingResponse>(
    `/api/research/findings/${encodeURIComponent(id)}/dismiss`,
    {
      method: 'POST',
    },
  );
}

export function apiDeleteResearchFinding(id: string): Promise<DeleteResearchFindingResponse> {
  return apiRequest<DeleteResearchFindingResponse>(
    `/api/research/findings/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

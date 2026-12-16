import type {
  InterviewState,
  OkfConcept,
  OkfConceptUpsertInput,
  OkfFolder,
  OnboardingJobEvent,
  PersonalHarnessSnapshot,
  PersonalSkill,
  PersonalSkillUpsertInput,
  PublicCandidate,
  UploadRecord,
} from '../../../shared/contracts.js';
import {
  apiDeletePrivateConcept,
  apiDeleteSkill,
  apiGetPersonalHarness,
  apiRequest,
  apiUpsertPrivateConcept,
  apiUpsertSkill,
  withAuthTokenQuery,
} from '../../lib/api.js';

export type OnboardingAgentId = 'perfil' | 'rotinas' | 'pessoas' | 'curador';

export interface ParticipantStat {
  name: string;
  count?: number;
}

export interface OnboardingUploadStats {
  totalFiles: number;
  totalMessages: number;
  totalChars: number;
  topParticipants?: Array<string | ParticipantStat>;
  warnings?: string[];
}

export interface OnboardingUploadResponse {
  uploads: UploadRecord[];
  stats: OnboardingUploadStats;
  jobId?: string | null;
}

export interface OnboardingUrlImportResponse extends OnboardingUploadResponse {
  title: string;
  url: string;
}

export interface InterviewSubmitPayload {
  questionId: string;
  question: string;
  answer: string;
  completed?: boolean;
}

export interface InterviewSubmitResponse {
  interview: InterviewState;
  jobId?: string | null;
}

export interface RetryAgentResponse {
  jobId?: string | null;
}

export interface TextDiffChange {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export interface PublicCandidatesResponse {
  candidates: PublicCandidate[];
  promoted: OkfConcept[];
}

export interface PromoteCandidatePayload {
  title?: string;
  sanitizedText?: string;
  folder?: OkfFolder;
}

export interface PromoteCandidateResponse {
  concept: OkfConcept;
  candidate: PublicCandidate;
}

export const FOLDER_LABELS: Record<OkfFolder, string> = {
  perfil: 'Perfil',
  rotinas: 'Rotinas',
  pessoas: 'Pessoas',
  projetos: 'Projetos',
};

export const FOLDER_COLORS: Record<OkfFolder, string> = {
  perfil: 'border-zinc-200 bg-zinc-50 text-zinc-600',
  rotinas: 'border-zinc-200 bg-zinc-50 text-zinc-600',
  pessoas: 'border-zinc-200 bg-zinc-50 text-zinc-600',
  projetos: 'border-zinc-200 bg-zinc-50 text-zinc-600',
};

export const AGENT_LABELS: Record<
  OnboardingAgentId,
  { title: string; defaultMessage: string }
> = {
  perfil: {
    title: 'Perfil e estilo',
    defaultMessage: 'Entendendo seu perfil e jeito de trabalhar...',
  },
  rotinas: {
    title: 'Rotinas e regras',
    defaultMessage: 'Lendo sua rotina e preferências de IA...',
  },
  pessoas: {
    title: 'Contatos e projetos',
    defaultMessage: 'Identificando contatos e projetos ativos...',
  },
  curador: {
    title: 'Privacidade e apps',
    defaultMessage: 'Limpando dados sensíveis e gerando ideias de apps...',
  },
};

export function inferFolderFromSourcePath(sourcePath: string): OkfFolder {
  const normalized = sourcePath.toLowerCase();
  if (normalized.includes('rotinas')) return 'rotinas';
  if (normalized.includes('pessoas')) return 'pessoas';
  if (normalized.includes('projetos')) return 'projetos';
  return 'perfil';
}

export function normalizeParticipant(
  item: string | ParticipantStat,
): { name: string; count?: number } {
  if (typeof item === 'string') {
    return { name: item };
  }
  return { name: item.name, count: item.count };
}

export function apiUploadOnboardingFiles(files: File[]): Promise<OnboardingUploadResponse> {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file);
  }
  return apiRequest<OnboardingUploadResponse>('/api/onboarding/upload', {
    method: 'POST',
    body: formData,
  });
}

export function apiImportOnboardingUrl(url: string): Promise<OnboardingUrlImportResponse> {
  return apiRequest<OnboardingUrlImportResponse>('/api/onboarding/import-url', {
    method: 'POST',
    body: JSON.stringify({ url }),
  });
}

export function apiLoadSamplePack(): Promise<OnboardingUploadResponse> {
  return apiRequest<OnboardingUploadResponse>('/api/onboarding/sample-pack', {
    method: 'POST',
  });
}

export function apiSubmitInterviewAnswer(
  payload: InterviewSubmitPayload,
): Promise<InterviewSubmitResponse> {
  return apiRequest<InterviewSubmitResponse>('/api/onboarding/interview', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function apiRefreshInterviewQuestions(): Promise<{ interview: InterviewState }> {
  return apiRequest<{ interview: InterviewState }>('/api/onboarding/interview/refresh', {
    method: 'POST',
  });
}

export function apiRetryOnboardingAgent(
  agent: OnboardingAgentId,
): Promise<RetryAgentResponse> {
  return apiRequest<RetryAgentResponse>('/api/onboarding/retry-agent', {
    method: 'POST',
    body: JSON.stringify({ agent }),
  });
}

export function createOnboardingEventSource(jobId: string): EventSource {
  return new EventSource(
    withAuthTokenQuery(`/api/onboarding/jobs/${encodeURIComponent(jobId)}/events`),
  );
}

export function parseOnboardingEvent(raw: string): OnboardingJobEvent | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      'agent' in parsed &&
      'status' in parsed &&
      'humanMessage' in parsed
    ) {
      return parsed as OnboardingJobEvent;
    }
    return null;
  } catch {
    return null;
  }
}

export function apiGetPublicCandidates(): Promise<PublicCandidatesResponse> {
  return apiRequest<PublicCandidatesResponse>('/api/public-scope/candidates');
}

export function apiGetCandidateDiff(
  id: string,
  sanitizedText?: string,
): Promise<{ changes: TextDiffChange[] }> {
  return apiRequest<{ changes: TextDiffChange[] }>(
    `/api/public-scope/candidates/${encodeURIComponent(id)}/diff`,
    {
      method: 'POST',
      body: JSON.stringify({ sanitizedText }),
    },
  );
}

export function apiPromoteCandidate(
  id: string,
  payload: PromoteCandidatePayload,
): Promise<PromoteCandidateResponse> {
  return apiRequest<PromoteCandidateResponse>(
    `/api/public-scope/candidates/${encodeURIComponent(id)}/promote`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export function apiDismissCandidate(
  id: string,
): Promise<{ candidate: PublicCandidate }> {
  return apiRequest<{ candidate: PublicCandidate }>(
    `/api/public-scope/candidates/${encodeURIComponent(id)}/dismiss`,
    {
      method: 'POST',
    },
  );
}

export function apiDeletePublicConcept(
  folder: OkfFolder,
  id: string,
): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>(
    `/api/public-scope/concepts/${encodeURIComponent(folder)}/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

export {
  apiGetPersonalHarness,
  apiUpsertPrivateConcept,
  apiDeletePrivateConcept,
  apiUpsertSkill,
  apiDeleteSkill,
};

export type {
  PersonalHarnessSnapshot,
  OkfConcept,
  OkfConceptUpsertInput,
  PersonalSkill,
  PersonalSkillUpsertInput,
};

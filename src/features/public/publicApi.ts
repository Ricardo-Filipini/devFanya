import type {
  OkfConcept,
  PublicProfileSettings,
  PublicProfileUpdate,
} from '../../../shared/contracts.js';
import { apiRequest } from '../../lib/api.js';

export interface PublicAgentProfileResponse {
  profile: PublicProfileSettings;
  concepts: OkfConcept[];
}

export interface PublicAgentChatResponse {
  answer: string;
  consultedTitles: string[];
}

export function normalizePublicHandle(rawHandle: string): string {
  return rawHandle.trim().replace(/^@+/, '').toLowerCase();
}

export function apiGetMyPublicProfile(): Promise<PublicProfileSettings> {
  return apiRequest<PublicProfileSettings>('/api/public-agent/me');
}

export function apiUpdateMyPublicProfile(
  payload: PublicProfileUpdate,
): Promise<PublicProfileSettings> {
  return apiRequest<PublicProfileSettings>('/api/public-agent/me', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function apiGetPublicAgent(handle: string): Promise<PublicAgentProfileResponse> {
  const clean = normalizePublicHandle(handle);
  return apiRequest<PublicAgentProfileResponse>(
    `/api/public-agent/${encodeURIComponent(clean)}`,
  );
}

export function apiAskPublicAgent(
  handle: string,
  question: string,
): Promise<PublicAgentChatResponse> {
  const clean = normalizePublicHandle(handle);
  return apiRequest<PublicAgentChatResponse>(
    `/api/public-agent/${encodeURIComponent(clean)}/chat`,
    {
      method: 'POST',
      body: JSON.stringify({ question }),
    },
  );
}

import type {
  AppManifest,
  HarnessFileEntry,
  OkfFolder,
} from '../../../shared/contracts.js';
import { apiDownloadBlob, apiRequest } from '../../lib/api.js';

export type AdvancedTarget = 'personal' | 'app';
export type AdvancedExportTarget = 'personal-private' | 'personal-public' | 'app';

export interface AdvancedFilesResponse {
  files: HarnessFileEntry[];
}

export interface AdvancedFileContentResponse {
  path: string;
  content: string;
}

export interface DiffChangeChunk {
  value: string;
  added?: boolean;
  removed?: boolean;
}

export interface AppFileDiffEntry {
  path: string;
  status?: 'added' | 'removed' | 'modified' | 'unchanged';
  additions?: number;
  deletions?: number;
  changes?: DiffChangeChunk[];
  parts?: DiffChangeChunk[];
  lines?: Array<{ type: 'added' | 'removed' | 'context'; text: string }>;
}

export interface AppDiffResponse {
  baseLabel: string;
  targetLabel: string;
  diffs: AppFileDiffEntry[];
}

export interface UpdateAppScopesResponse {
  manifest: AppManifest;
  sessionToken: string;
}

export function apiGetAdvancedFiles(
  target: AdvancedTarget,
  appId?: string | null,
): Promise<AdvancedFilesResponse> {
  const params = new URLSearchParams({ target });
  if (target === 'app' && appId) {
    params.set('appId', appId);
  }
  return apiRequest<AdvancedFilesResponse>(`/api/advanced/files?${params.toString()}`);
}

export function apiGetAdvancedFile(filePath: string): Promise<AdvancedFileContentResponse> {
  const params = new URLSearchParams({ path: filePath });
  return apiRequest<AdvancedFileContentResponse>(`/api/advanced/file?${params.toString()}`);
}

export function apiSaveAdvancedFile(
  filePath: string,
  content: string,
): Promise<{ ok: boolean }> {
  return apiRequest<{ ok: boolean }>('/api/advanced/file', {
    method: 'PUT',
    body: JSON.stringify({ path: filePath, content }),
  });
}

export function apiGetAppDiff(appId: string): Promise<AppDiffResponse> {
  return apiRequest<AppDiffResponse>(`/api/advanced/app/${encodeURIComponent(appId)}/diff`);
}

export function apiUpdateAppScopes(
  appId: string,
  requestedPersonalScopes: OkfFolder[],
): Promise<UpdateAppScopesResponse> {
  return apiRequest<UpdateAppScopesResponse>(
    `/api/advanced/app/${encodeURIComponent(appId)}/scopes`,
    {
      method: 'PUT',
      body: JSON.stringify({ requestedPersonalScopes }),
    },
  );
}

export function getAdvancedExportUrl(
  target: AdvancedExportTarget,
  appId?: string | null,
): string {
  const params = new URLSearchParams({ target });
  if (target === 'app' && appId) {
    params.set('appId', appId);
  }
  return `/api/advanced/export?${params.toString()}`;
}

export function getAdvancedExportFilename(
  target: AdvancedExportTarget,
  appId?: string | null,
): string {
  if (target === 'personal-private') return 'fanya-personal-private.zip';
  if (target === 'personal-public') return 'fanya-personal-public.zip';
  return `fanya-app-${appId || 'export'}.zip`;
}

export function apiDownloadAdvancedExport(
  target: AdvancedExportTarget,
  appId?: string | null,
): Promise<void> {
  return apiDownloadBlob(
    getAdvancedExportUrl(target, appId),
    getAdvancedExportFilename(target, appId),
  );
}

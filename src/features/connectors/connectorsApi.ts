import type {
  GitHubConnectorStatus,
  GitHubSyncRequest,
  GoogleConnectorConfigUpdate,
  GoogleConnectorStatus,
  GoogleSyncRequest,
  McpCatalogItem,
  McpConnectRequest,
} from '../../../shared/contracts.js';
import { apiRequest } from '../../lib/api.js';
import type { OnboardingUploadStats } from '../onboarding/onboardingApi.js';

// ============================================================================
// Google Workspace Connector
// ============================================================================

export interface GoogleAuthUrlResponse {
  url: string;
}

export interface GoogleSyncResponse {
  summary: string;
  warnings: string[];
  stats?: OnboardingUploadStats;
  jobId?: string | null;
  status: GoogleConnectorStatus;
}

export function apiGetGoogleConnectorStatus(): Promise<GoogleConnectorStatus> {
  return apiRequest<GoogleConnectorStatus>('/api/connectors/google/status');
}

export function apiUpdateGoogleConnectorConfig(
  payload: GoogleConnectorConfigUpdate,
): Promise<GoogleConnectorStatus> {
  return apiRequest<GoogleConnectorStatus>('/api/connectors/google/config', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function apiCreateGoogleAuthUrl(): Promise<GoogleAuthUrlResponse> {
  return apiRequest<GoogleAuthUrlResponse>('/api/connectors/google/auth-url', {
    method: 'POST',
  });
}

export function apiSyncGoogleWorkspace(
  payload?: GoogleSyncRequest,
): Promise<GoogleSyncResponse> {
  return apiRequest<GoogleSyncResponse>('/api/connectors/google/sync', {
    method: 'POST',
    body: JSON.stringify(payload ?? {}),
  });
}

export function apiDisconnectGoogleConnector(): Promise<GoogleConnectorStatus> {
  return apiRequest<GoogleConnectorStatus>('/api/connectors/google/disconnect', {
    method: 'POST',
  });
}

// ============================================================================
// GitHub Connector
// ============================================================================

export interface GitHubSyncResponse {
  summary: string;
  stats?: OnboardingUploadStats;
  jobId?: string | null;
  status: GitHubConnectorStatus;
}

export function apiGetGitHubConnectorStatus(): Promise<GitHubConnectorStatus> {
  return apiRequest<GitHubConnectorStatus>('/api/connectors/github/status');
}

export function apiSyncGitHubProfile(
  payload: GitHubSyncRequest,
): Promise<GitHubSyncResponse> {
  return apiRequest<GitHubSyncResponse>('/api/connectors/github/sync', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function apiDisconnectGitHubConnector(): Promise<GitHubConnectorStatus> {
  return apiRequest<GitHubConnectorStatus>('/api/connectors/github/disconnect', {
    method: 'POST',
  });
}

// ============================================================================
// 1-Click MCP Catalog
// ============================================================================

export interface McpCatalogResponse {
  items: McpCatalogItem[];
}

export interface McpConnectResponse {
  item: McpCatalogItem;
  items: McpCatalogItem[];
}

export function apiGetMcpCatalog(): Promise<McpCatalogResponse> {
  return apiRequest<McpCatalogResponse>('/api/connectors/mcp/catalog');
}

export function apiConnectMcpServer(
  payload: McpConnectRequest,
): Promise<McpConnectResponse> {
  return apiRequest<McpConnectResponse>('/api/connectors/mcp/connect', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function apiDisconnectMcpServer(serverId: string): Promise<McpCatalogResponse> {
  return apiRequest<McpCatalogResponse>('/api/connectors/mcp/disconnect', {
    method: 'POST',
    body: JSON.stringify({ serverId }),
  });
}

// ============================================================================
// Notion Sync (via connected Notion MCP token)
// ============================================================================

export interface NotionSyncResponse {
  summary: string;
  pageCount: number;
  stats?: OnboardingUploadStats;
  jobId?: string | null;
}

export function apiSyncNotionWorkspace(): Promise<NotionSyncResponse> {
  return apiRequest<NotionSyncResponse>('/api/connectors/notion/sync', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

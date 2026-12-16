import type { z } from 'zod';
import type {
  AppActiveState,
  AppIdea,
  AppManifest,
  AppRevisionSummary,
  AppSummary,
  ConfigTestResult,
  HarnessFileEntry,
  InterviewState,
  OkfConcept,
  OkfConceptUpsertInput,
  OkfFolder,
  OkfScope,
  PendingProposal,
  PersonalHarnessSnapshot,
  PersonalSkill,
  PersonalSkillUpsertInput,
  PublicCandidate,
  TombstoneEntry,
  UploadRecord,
} from '../../shared/contracts.js';

// ============================================================================
// Harness Storage Port
// ============================================================================

export type AppPackageArea = 'draft' | 'proposal' | { revisionId: string };

export interface HarnessStoragePort {
  ensureWorkspaceBootstrap(): Promise<void>;

  // Personal Harness
  getPersonalSnapshot(): Promise<PersonalHarnessSnapshot>;
  readAgentMd(): Promise<string>;
  writeAgentMd(content: string): Promise<void>;

  listConcepts(scope: OkfScope, folder?: OkfFolder): Promise<OkfConcept[]>;
  getConcept(scope: OkfScope, folder: OkfFolder, id: string): Promise<OkfConcept | null>;
  upsertConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    input: OkfConceptUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ concept: OkfConcept; skippedReason?: 'editedByUser' | 'tombstone' }>;
  deleteConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    options?: { recordTombstone?: boolean },
  ): Promise<boolean>;

  listSkills(): Promise<PersonalSkill[]>;
  getSkill(id: string): Promise<PersonalSkill | null>;
  upsertSkill(
    id: string,
    input: PersonalSkillUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ skill: PersonalSkill; skippedReason?: 'editedByUser' | 'tombstone' }>;
  deleteSkill(id: string, options?: { recordTombstone?: boolean }): Promise<boolean>;

  regenerateOkfIndexes(scope: OkfScope): Promise<void>;

  // Staging
  readPublicCandidates(): Promise<PublicCandidate[]>;
  writePublicCandidates(items: PublicCandidate[]): Promise<void>;
  readAppIdeas(): Promise<AppIdea[]>;
  writeAppIdeas(items: AppIdea[]): Promise<void>;
  readTombstones(): Promise<TombstoneEntry[]>;
  writeTombstones(items: TombstoneEntry[]): Promise<void>;
  readInterview(): Promise<InterviewState>;
  writeInterview(state: InterviewState): Promise<void>;
  readUploads(): Promise<UploadRecord[]>;
  writeUploads(items: UploadRecord[]): Promise<void>;

  // Apps Packages
  listApps(): Promise<AppSummary[]>;
  readAppManifest(appId: string, area?: AppPackageArea): Promise<AppManifest | null>;
  writeAppManifest(appId: string, manifest: AppManifest, area?: AppPackageArea): Promise<void>;
  readAppFile(appId: string, relFilePath: string, area?: AppPackageArea): Promise<string | null>;
  writeAppFile(
    appId: string,
    relFilePath: string,
    content: string,
    area?: AppPackageArea,
  ): Promise<void>;
  listAppFiles(appId: string, area?: AppPackageArea): Promise<HarnessFileEntry[]>;
  readActiveState(appId: string): Promise<AppActiveState | null>;
  writeActiveState(appId: string, state: AppActiveState): Promise<void>;
  listRevisions(appId: string): Promise<AppRevisionSummary[]>;
  readRevisionSummary(appId: string, revisionId: string): Promise<AppRevisionSummary | null>;
  writeRevisionSummary(appId: string, summary: AppRevisionSummary): Promise<void>;
  readPendingProposal(appId: string): Promise<PendingProposal | null>;
  writePendingProposal(appId: string, proposal: PendingProposal | null): Promise<void>;

  // Generic Harness inspection
  listWorkspaceFiles(prefix?: string): Promise<HarnessFileEntry[]>;
  readWorkspaceTextFile(relPath: string): Promise<string | null>;
}

// ============================================================================
// Instance Data Port
// ============================================================================

export type InstanceDocument = Record<string, unknown> & {
  id: string;
  updatedAt: string;
};

export interface InstanceDataPort {
  query(
    appId: string,
    collection: string,
    filter?: Record<string, unknown>,
  ): Promise<InstanceDocument[]>;
  upsert(
    appId: string,
    collection: string,
    doc: Record<string, unknown>,
  ): Promise<InstanceDocument>;
  delete(appId: string, collection: string, id: string): Promise<boolean>;
  seedIfEmpty(
    appId: string,
    seedData: Record<string, Array<Record<string, unknown>>>,
  ): Promise<void>;
  getSchemaSample(appId: string): Promise<Record<string, InstanceDocument[]>>;
}

// ============================================================================
// Model Factory Port
// ============================================================================

export type ModelRole = 'fast' | 'builder';

export interface StructuredObjectRequest<TSchema extends z.ZodTypeAny> {
  role: ModelRole;
  schema: TSchema;
  system: string;
  prompt: string;
  temperature?: number;
}

export interface PlainTextRequest {
  role: ModelRole;
  system: string;
  prompt: string;
  temperature?: number;
}

export interface ModelFactoryPort {
  generateStructuredObject<TSchema extends z.ZodTypeAny>(
    request: StructuredObjectRequest<TSchema>,
  ): Promise<z.infer<TSchema>>;
  generatePlainText(request: PlainTextRequest): Promise<string>;
  testConnection(): Promise<ConfigTestResult>;
}

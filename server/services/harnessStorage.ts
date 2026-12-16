import { mkdir, readdir, readFile, stat, unlink } from 'node:fs/promises';
import { relative } from 'node:path';
import type {
  AppActiveState,
  AppIdea,
  AppManifest,
  AppRevisionSummary,
  AppSummary,
  HarnessFileEntry,
  InterviewState,
  OkfConcept,
  OkfConceptFrontmatter,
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
import {
  AppActiveStateSchema,
  AppIdeaSchema,
  AppManifestSchema,
  AppRevisionSummarySchema,
  InterviewStateSchema,
  OKF_FOLDERS,
  OkfFolderSchema,
  PendingProposalSchema,
  PublicCandidateSchema,
  TombstoneEntrySchema,
  UploadRecordSchema,
} from '../../shared/contracts.js';
import type { AppPackageArea, HarnessStoragePort } from '../ports/index.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toPosixPath,
  toSafeSlug,
  withWriteLock,
  WORKSPACE_ROOT,
} from './fsUtils.js';
import { shouldUseCloudStorage } from './supabaseContext.js';
import { supabaseHarnessStorage } from './supabaseHarnessStorage.js';

const DEFAULT_AGENT_MD = `# Meu Assistente Pessoal FANYA

Este arquivo orienta como a IA deve se comunicar e apoiar o usuário usando a memória pessoal (OKF) e habilidades aprendidas.

- Seja claro, objetivo e respeite o contexto registrado nas pastas \`perfil\`, \`rotinas\`, \`pessoas\` e \`projetos\`.
- Nunca exponha dados privados fora dos escopos autorizados.
`;

// ============================================================================
// Frontmatter Serialization & Parsing
// ============================================================================

function yamlString(value: string): string {
  return JSON.stringify(value ?? '');
}

function serializeConceptMarkdown(frontmatter: OkfConceptFrontmatter, body: string): string {
  const tagsYaml =
    frontmatter.tags.length === 0
      ? '[]'
      : `\n${frontmatter.tags.map((t) => `  - ${yamlString(t)}`).join('\n')}`;

  return [
    '---',
    `id: ${yamlString(frontmatter.id)}`,
    `title: ${yamlString(frontmatter.title)}`,
    `folder: ${yamlString(frontmatter.folder)}`,
    `tags: ${tagsYaml}`,
    `summary: ${yamlString(frontmatter.summary)}`,
    `updatedAt: ${yamlString(frontmatter.updatedAt)}`,
    `source: ${yamlString(frontmatter.source)}`,
    `editedByUser: ${frontmatter.editedByUser ? 'true' : 'false'}`,
    '---',
    '',
    body.trim(),
    '',
  ].join('\n');
}

function serializeSkillMarkdown(skill: Omit<PersonalSkill, 'path'>): string {
  const triggersYaml =
    skill.triggers.length === 0
      ? '[]'
      : `\n${skill.triggers.map((t) => `  - ${yamlString(t)}`).join('\n')}`;

  return [
    '---',
    `id: ${yamlString(skill.id)}`,
    `name: ${yamlString(skill.name)}`,
    `description: ${yamlString(skill.description)}`,
    `triggers: ${triggersYaml}`,
    `updatedAt: ${yamlString(skill.updatedAt)}`,
    `source: ${yamlString(skill.source)}`,
    `editedByUser: ${skill.editedByUser ? 'true' : 'false'}`,
    '---',
    '',
    skill.instructions.trim(),
    '',
  ].join('\n');
}

interface ParsedFrontmatter {
  fields: Record<string, string | boolean | string[]>;
  body: string;
}

function parseScalar(raw: string): string | boolean {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    try {
      if (trimmed.startsWith('"')) return JSON.parse(trimmed) as string;
      return trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function parseFrontmatter(content: string): ParsedFrontmatter {
  const normalized = content.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { fields: {}, body: normalized.trim() };
  }

  const endIdx = normalized.indexOf('\n---\n', 4);
  const altEndIdx = endIdx === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : endIdx;
  if (altEndIdx === -1) {
    return { fields: {}, body: normalized.trim() };
  }

  const headerBlock = normalized.slice(4, altEndIdx);
  const body = normalized.slice(altEndIdx + 5).trim();
  const fields: Record<string, string | boolean | string[]> = {};

  let currentArrayKey: string | null = null;
  for (const line of headerBlock.split('\n')) {
    if (currentArrayKey && /^\s+-\s+/.test(line)) {
      const itemRaw = line.replace(/^\s+-\s+/, '');
      const parsedItem = String(parseScalar(itemRaw));
      const arr = fields[currentArrayKey];
      if (Array.isArray(arr)) {
        arr.push(parsedItem);
      }
      continue;
    }

    currentArrayKey = null;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;

    const key = line.slice(0, colonIdx).trim();
    const rest = line.slice(colonIdx + 1).trim();

    if (rest === '' || rest === '[]') {
      fields[key] = [];
      if (rest === '') {
        currentArrayKey = key;
      }
      continue;
    }

    if (rest.startsWith('[') && rest.endsWith(']')) {
      try {
        const parsed = JSON.parse(rest) as unknown;
        if (Array.isArray(parsed)) {
          fields[key] = parsed.map((v) => String(v));
          continue;
        }
      } catch {
        const items = rest
          .slice(1, -1)
          .split(',')
          .map((s) => String(parseScalar(s)))
          .filter(Boolean);
        fields[key] = items;
        continue;
      }
    }

    fields[key] = parseScalar(rest);
  }

  return { fields, body };
}

function asString(value: string | boolean | string[] | undefined, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean') return String(value);
  return fallback;
}

function asStringArray(value: string | boolean | string[] | undefined): string[] {
  if (Array.isArray(value)) return value.filter((v) => typeof v === 'string' && v.trim().length > 0);
  return [];
}

function asBoolean(value: string | boolean | string[] | undefined, fallback = false): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value === 'true';
  return fallback;
}

// ============================================================================
// LocalFsHarnessStorage
// ============================================================================

export class LocalFsHarnessStorage implements HarnessStoragePort {
  private bootstrapped = false;

  async ensureWorkspaceBootstrap(): Promise<void> {
    if (this.bootstrapped) return;
    await withWriteLock('workspace:bootstrap', async () => {
      if (this.bootstrapped) return;

      const dirs = [
        'personal/private/skills',
        'personal/.staging',
        'apps',
        'instances',
        ...OKF_FOLDERS.map((f) => `personal/private/okf/${f}`),
        ...OKF_FOLDERS.map((f) => `personal/public/okf/${f}`),
      ];

      for (const dir of dirs) {
        await mkdir(resolveSafeWorkspacePath(dir), { recursive: true });
      }

      const agentMdPath = resolveSafeWorkspacePath('personal/private/agent.md');
      try {
        await stat(agentMdPath);
      } catch {
        await atomicWriteFile(agentMdPath, DEFAULT_AGENT_MD);
      }

      const stagingDefaults: Array<[string, unknown]> = [
        ['personal/.staging/public-candidates.json', []],
        ['personal/.staging/app-ideas.json', []],
        ['personal/.staging/tombstones.json', []],
        [
          'personal/.staging/interview.json',
          { completed: false, answers: [], updatedAt: new Date().toISOString() },
        ],
        ['personal/.staging/uploads.json', []],
      ];

      for (const [relPath, defaultVal] of stagingDefaults) {
        const absPath = resolveSafeWorkspacePath(relPath);
        try {
          await stat(absPath);
        } catch {
          await atomicWriteFile(absPath, JSON.stringify(defaultVal, null, 2) + '\n');
        }
      }

      this.bootstrapped = true;
      await this.regenerateOkfIndexesUnlocked('private');
      await this.regenerateOkfIndexesUnlocked('public');
    });
  }

  private conceptRelPath(scope: OkfScope, folder: OkfFolder, id: string): string {
    const safeId = toSafeSlug(id);
    return `personal/${scope}/okf/${folder}/${safeId}.md`;
  }

  private skillRelPath(id: string): string {
    const safeId = toSafeSlug(id);
    return `personal/private/skills/${safeId}.md`;
  }

  private appAreaBase(appId: string, area: AppPackageArea = 'draft'): string {
    const safeAppId = toSafeSlug(appId, 'app');
    if (area === 'draft') return `apps/${safeAppId}/draft`;
    if (area === 'proposal') return `apps/${safeAppId}/proposal`;
    const safeRev = toSafeSlug(area.revisionId, 'rev');
    return `apps/${safeAppId}/revisions/${safeRev}`;
  }

  // --------------------------------------------------------------------------
  // Personal Harness
  // --------------------------------------------------------------------------

  async readAgentMd(): Promise<string> {
    await this.ensureWorkspaceBootstrap();
    try {
      return await readFile(resolveSafeWorkspacePath('personal/private/agent.md'), 'utf8');
    } catch {
      return DEFAULT_AGENT_MD;
    }
  }

  async writeAgentMd(content: string): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('personal:agent', async () => {
      await atomicWriteFile(resolveSafeWorkspacePath('personal/private/agent.md'), content);
    });
  }

  async getPersonalSnapshot(): Promise<PersonalHarnessSnapshot> {
    await this.ensureWorkspaceBootstrap();
    const [
      agentMd,
      privateConcepts,
      publicConcepts,
      skills,
      publicCandidates,
      appIdeas,
      interview,
      uploads,
    ] = await Promise.all([
      this.readAgentMd(),
      this.listConcepts('private'),
      this.listConcepts('public'),
      this.listSkills(),
      this.readPublicCandidates(),
      this.readAppIdeas(),
      this.readInterview(),
      this.readUploads(),
    ]);

    return {
      agentMd,
      privateConcepts,
      publicConcepts,
      skills,
      publicCandidates,
      appIdeas,
      interview,
      uploads,
    };
  }

  private async readConceptFile(
    scope: OkfScope,
    folder: OkfFolder,
    relPath: string,
    fallbackId: string,
  ): Promise<OkfConcept | null> {
    try {
      const raw = await readFile(resolveSafeWorkspacePath(relPath), 'utf8');
      const { fields, body } = parseFrontmatter(raw);
      const parsedFolder = OkfFolderSchema.safeParse(fields.folder);
      const id = asString(fields.id, fallbackId) || fallbackId;
      return {
        id,
        title: asString(fields.title, id),
        folder: parsedFolder.success ? parsedFolder.data : folder,
        tags: asStringArray(fields.tags),
        summary: asString(fields.summary, ''),
        updatedAt: asString(fields.updatedAt, new Date().toISOString()),
        source: asString(fields.source, 'manual'),
        editedByUser: asBoolean(fields.editedByUser, false),
        body,
        path: toPosixPath(relPath),
        scope,
      };
    } catch {
      return null;
    }
  }

  async listConcepts(scope: OkfScope, folder?: OkfFolder): Promise<OkfConcept[]> {
    await this.ensureWorkspaceBootstrap();
    const folders = folder ? [folder] : [...OKF_FOLDERS];
    const results: OkfConcept[] = [];

    for (const f of folders) {
      const folderRel = `personal/${scope}/okf/${f}`;
      const absDir = resolveSafeWorkspacePath(folderRel);
      let entries: string[] = [];
      try {
        entries = await readdir(absDir);
      } catch {
        continue;
      }

      const mdFiles = entries
        .filter((name) => name.endsWith('.md') && name.toLowerCase() !== 'index.md')
        .sort((a, b) => a.localeCompare(b));

      for (const file of mdFiles) {
        const relPath = `${folderRel}/${file}`;
        const fallbackId = file.replace(/\.md$/i, '');
        const concept = await this.readConceptFile(scope, f, relPath, fallbackId);
        if (concept) results.push(concept);
      }
    }

    return results;
  }

  async getConcept(scope: OkfScope, folder: OkfFolder, id: string): Promise<OkfConcept | null> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    const relPath = this.conceptRelPath(scope, folder, safeId);
    return this.readConceptFile(scope, folder, relPath, safeId);
  }

  async upsertConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    input: OkfConceptUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ concept: OkfConcept; skippedReason?: 'editedByUser' | 'tombstone' }> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    const relPath = this.conceptRelPath(scope, folder, safeId);
    const fromAutomation = options?.fromAutomation === true;

    return withWriteLock(`personal:${scope}:okf`, async () => {
      const tombstones = await this.readTombstones();
      const hasTombstone = tombstones.some(
        (t) => t.scope === scope && t.kind === 'okf' && t.folder === folder && t.id === safeId,
      );

      const existing = await this.readConceptFile(scope, folder, relPath, safeId);

      if (fromAutomation) {
        if (hasTombstone) {
          return {
            concept: existing ?? {
              id: safeId,
              title: input.title,
              folder,
              tags: input.tags,
              summary: input.summary,
              updatedAt: new Date().toISOString(),
              source: input.source ?? 'automation',
              editedByUser: false,
              body: input.body,
              path: toPosixPath(relPath),
              scope,
            },
            skippedReason: 'tombstone',
          };
        }
        if (existing?.editedByUser) {
          return { concept: existing, skippedReason: 'editedByUser' };
        }
      } else if (hasTombstone) {
        const filtered = tombstones.filter(
          (t) => !(t.scope === scope && t.kind === 'okf' && t.folder === folder && t.id === safeId),
        );
        await this.writeStagingJson('tombstones.json', filtered);
      }

      const now = new Date().toISOString();
      const frontmatter: OkfConceptFrontmatter = {
        id: safeId,
        title: input.title.trim(),
        folder,
        tags: [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))],
        summary: input.summary.trim(),
        updatedAt: now,
        source: input.source ?? (fromAutomation ? 'onboarding' : 'user'),
        editedByUser: fromAutomation ? false : (input.editedByUser ?? true),
      };

      const content = serializeConceptMarkdown(frontmatter, input.body);
      await atomicWriteFile(resolveSafeWorkspacePath(relPath), content);
      await this.regenerateOkfIndexesUnlocked(scope);

      return {
        concept: {
          ...frontmatter,
          body: input.body.trim(),
          path: toPosixPath(relPath),
          scope,
        },
      };
    });
  }

  async deleteConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    options?: { recordTombstone?: boolean },
  ): Promise<boolean> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    const relPath = this.conceptRelPath(scope, folder, safeId);
    const recordTombstone = options?.recordTombstone ?? true;

    return withWriteLock(`personal:${scope}:okf`, async () => {
      let deleted = false;
      try {
        await unlink(resolveSafeWorkspacePath(relPath));
        deleted = true;
      } catch {
        deleted = false;
      }

      if (recordTombstone) {
        const tombstones = await this.readTombstones();
        const exists = tombstones.some(
          (t) => t.scope === scope && t.kind === 'okf' && t.folder === folder && t.id === safeId,
        );
        if (!exists) {
          tombstones.push({
            scope,
            kind: 'okf',
            folder,
            id: safeId,
            deletedAt: new Date().toISOString(),
          });
          await this.writeStagingJson('tombstones.json', tombstones);
        }
      }

      await this.regenerateOkfIndexesUnlocked(scope);
      return deleted;
    });
  }

  async regenerateOkfIndexes(scope: OkfScope): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock(`personal:${scope}:okf`, async () => {
      await this.regenerateOkfIndexesUnlocked(scope);
    });
  }

  private async regenerateOkfIndexesUnlocked(scope: OkfScope): Promise<void> {
    const folderCounts: Array<{ folder: OkfFolder; concepts: OkfConcept[] }> = [];

    for (const folder of OKF_FOLDERS) {
      const folderRel = `personal/${scope}/okf/${folder}`;
      const absDir = resolveSafeWorkspacePath(folderRel);
      let entries: string[] = [];
      try {
        entries = await readdir(absDir);
      } catch {
        await mkdir(absDir, { recursive: true });
      }

      const mdFiles = entries
        .filter((name) => name.endsWith('.md') && name.toLowerCase() !== 'index.md')
        .sort((a, b) => a.localeCompare(b));

      const concepts: OkfConcept[] = [];
      for (const file of mdFiles) {
        const c = await this.readConceptFile(
          scope,
          folder,
          `${folderRel}/${file}`,
          file.replace(/\.md$/i, ''),
        );
        if (c) concepts.push(c);
      }

      concepts.sort((a, b) => a.id.localeCompare(b.id));
      folderCounts.push({ folder, concepts });

      const folderLines: string[] = [
        `# OKF (${scope}) — ${folder}`,
        '',
        `Total: ${concepts.length}`,
        '',
      ];

      if (concepts.length === 0) {
        folderLines.push('_Nenhum registro ainda._', '');
      } else {
        for (const c of concepts) {
          const tagsPart = c.tags.length > 0 ? ` | tags: ${c.tags.join(', ')}` : '';
          const summaryPart = c.summary ? ` — ${c.summary}` : '';
          folderLines.push(`- [${c.title}](./${c.id}.md)${tagsPart}${summaryPart}`);
        }
        folderLines.push('');
      }

      await atomicWriteFile(
        resolveSafeWorkspacePath(`${folderRel}/index.md`),
        folderLines.join('\n'),
      );
    }

    const totalConcepts = folderCounts.reduce((acc, item) => acc + item.concepts.length, 0);
    const rootLines: string[] = [
      `# Índice OKF (${scope})`,
      '',
      `Total de conceitos: ${totalConcepts}`,
      '',
    ];

    for (const { folder, concepts } of folderCounts) {
      rootLines.push(`## [${folder}](./${folder}/index.md) (${concepts.length})`);
      if (concepts.length === 0) {
        rootLines.push('- _vazio_');
      } else {
        for (const c of concepts) {
          const relLink = toPosixPath(`./${folder}/${c.id}.md`);
          const tagsPart = c.tags.length > 0 ? ` [${c.tags.join(', ')}]` : '';
          const summaryPart = c.summary ? ` — ${c.summary}` : '';
          rootLines.push(`- [${c.title}](${relLink})${tagsPart}${summaryPart}`);
        }
      }
      rootLines.push('');
    }

    await atomicWriteFile(
      resolveSafeWorkspacePath(`personal/${scope}/okf/index.md`),
      rootLines.join('\n'),
    );
  }

  // --------------------------------------------------------------------------
  // Personal Skills
  // --------------------------------------------------------------------------

  private async readSkillFile(relPath: string, fallbackId: string): Promise<PersonalSkill | null> {
    try {
      const raw = await readFile(resolveSafeWorkspacePath(relPath), 'utf8');
      const { fields, body } = parseFrontmatter(raw);
      const id = asString(fields.id, fallbackId) || fallbackId;
      return {
        id,
        name: asString(fields.name, id),
        description: asString(fields.description, ''),
        triggers: asStringArray(fields.triggers),
        instructions: body,
        updatedAt: asString(fields.updatedAt, new Date().toISOString()),
        source: asString(fields.source, 'manual'),
        editedByUser: asBoolean(fields.editedByUser, false),
        path: toPosixPath(relPath),
      };
    } catch {
      return null;
    }
  }

  async listSkills(): Promise<PersonalSkill[]> {
    await this.ensureWorkspaceBootstrap();
    const absDir = resolveSafeWorkspacePath('personal/private/skills');
    let entries: string[] = [];
    try {
      entries = await readdir(absDir);
    } catch {
      return [];
    }

    const mdFiles = entries
      .filter((name) => name.endsWith('.md'))
      .sort((a, b) => a.localeCompare(b));

    const results: PersonalSkill[] = [];
    for (const file of mdFiles) {
      const relPath = `personal/private/skills/${file}`;
      const skill = await this.readSkillFile(relPath, file.replace(/\.md$/i, ''));
      if (skill) results.push(skill);
    }
    return results;
  }

  async getSkill(id: string): Promise<PersonalSkill | null> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    return this.readSkillFile(this.skillRelPath(safeId), safeId);
  }

  async upsertSkill(
    id: string,
    input: PersonalSkillUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ skill: PersonalSkill; skippedReason?: 'editedByUser' | 'tombstone' }> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    const relPath = this.skillRelPath(safeId);
    const fromAutomation = options?.fromAutomation === true;

    return withWriteLock('personal:private:skills', async () => {
      const tombstones = await this.readTombstones();
      const hasTombstone = tombstones.some(
        (t) => t.scope === 'private' && t.kind === 'skill' && t.id === safeId,
      );
      const existing = await this.readSkillFile(relPath, safeId);

      if (fromAutomation) {
        if (hasTombstone) {
          return {
            skill: existing ?? {
              id: safeId,
              name: input.name,
              description: input.description,
              triggers: input.triggers,
              instructions: input.instructions,
              updatedAt: new Date().toISOString(),
              source: input.source ?? 'onboarding',
              editedByUser: false,
              path: toPosixPath(relPath),
            },
            skippedReason: 'tombstone',
          };
        }
        if (existing?.editedByUser) {
          return { skill: existing, skippedReason: 'editedByUser' };
        }
      } else if (hasTombstone) {
        const filtered = tombstones.filter(
          (t) => !(t.scope === 'private' && t.kind === 'skill' && t.id === safeId),
        );
        await this.writeStagingJson('tombstones.json', filtered);
      }

      const now = new Date().toISOString();
      const skill: PersonalSkill = {
        id: safeId,
        name: input.name.trim(),
        description: input.description.trim(),
        triggers: [...new Set(input.triggers.map((t) => t.trim()).filter(Boolean))],
        instructions: input.instructions.trim(),
        updatedAt: now,
        source: input.source ?? (fromAutomation ? 'onboarding' : 'user'),
        editedByUser: fromAutomation ? false : (input.editedByUser ?? true),
        path: toPosixPath(relPath),
      };

      const content = serializeSkillMarkdown(skill);
      await atomicWriteFile(resolveSafeWorkspacePath(relPath), content);
      return { skill };
    });
  }

  async deleteSkill(id: string, options?: { recordTombstone?: boolean }): Promise<boolean> {
    await this.ensureWorkspaceBootstrap();
    const safeId = toSafeSlug(id);
    const relPath = this.skillRelPath(safeId);
    const recordTombstone = options?.recordTombstone ?? true;

    return withWriteLock('personal:private:skills', async () => {
      let deleted = false;
      try {
        await unlink(resolveSafeWorkspacePath(relPath));
        deleted = true;
      } catch {
        deleted = false;
      }

      if (recordTombstone) {
        const tombstones = await this.readTombstones();
        const exists = tombstones.some(
          (t) => t.scope === 'private' && t.kind === 'skill' && t.id === safeId,
        );
        if (!exists) {
          tombstones.push({
            scope: 'private',
            kind: 'skill',
            id: safeId,
            deletedAt: new Date().toISOString(),
          });
          await this.writeStagingJson('tombstones.json', tombstones);
        }
      }

      return deleted;
    });
  }

  // --------------------------------------------------------------------------
  // Staging JSON Helpers
  // --------------------------------------------------------------------------

  private async readStagingJson<T>(filename: string, fallback: T): Promise<T> {
    try {
      const raw = await readFile(
        resolveSafeWorkspacePath(`personal/.staging/${filename}`),
        'utf8',
      );
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private async writeStagingJson(filename: string, value: unknown): Promise<void> {
    await atomicWriteFile(
      resolveSafeWorkspacePath(`personal/.staging/${filename}`),
      JSON.stringify(value, null, 2) + '\n',
    );
  }

  async readPublicCandidates(): Promise<PublicCandidate[]> {
    await this.ensureWorkspaceBootstrap();
    const raw = await this.readStagingJson<unknown[]>('public-candidates.json', []);
    return raw
      .map((item) => PublicCandidateSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writePublicCandidates(items: PublicCandidate[]): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('staging:public-candidates', async () => {
      await this.writeStagingJson('public-candidates.json', items);
    });
  }

  async readAppIdeas(): Promise<AppIdea[]> {
    await this.ensureWorkspaceBootstrap();
    const raw = await this.readStagingJson<unknown[]>('app-ideas.json', []);
    return raw
      .map((item) => AppIdeaSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeAppIdeas(items: AppIdea[]): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('staging:app-ideas', async () => {
      await this.writeStagingJson('app-ideas.json', items);
    });
  }

  async readTombstones(): Promise<TombstoneEntry[]> {
    const raw = await this.readStagingJson<unknown[]>('tombstones.json', []);
    return raw
      .map((item) => TombstoneEntrySchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeTombstones(items: TombstoneEntry[]): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('staging:tombstones', async () => {
      await this.writeStagingJson('tombstones.json', items);
    });
  }

  async readInterview(): Promise<InterviewState> {
    await this.ensureWorkspaceBootstrap();
    const raw = await this.readStagingJson<unknown>('interview.json', {
      completed: false,
      answers: [],
      updatedAt: new Date().toISOString(),
    });
    const parsed = InterviewStateSchema.safeParse(raw);
    return parsed.success
      ? parsed.data
      : { completed: false, answers: [], updatedAt: new Date().toISOString() };
  }

  async writeInterview(state: InterviewState): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('staging:interview', async () => {
      await this.writeStagingJson('interview.json', state);
    });
  }

  async readUploads(): Promise<UploadRecord[]> {
    await this.ensureWorkspaceBootstrap();
    const raw = await this.readStagingJson<unknown[]>('uploads.json', []);
    return raw
      .map((item) => UploadRecordSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeUploads(items: UploadRecord[]): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    await withWriteLock('staging:uploads', async () => {
      await this.writeStagingJson('uploads.json', items);
    });
  }

  // --------------------------------------------------------------------------
  // Apps Packages
  // --------------------------------------------------------------------------

  async listApps(): Promise<AppSummary[]> {
    await this.ensureWorkspaceBootstrap();
    const appsDir = resolveSafeWorkspacePath('apps');
    let entries: string[] = [];
    try {
      entries = await readdir(appsDir);
    } catch {
      return [];
    }

    const summaries: AppSummary[] = [];
    for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
      const manifest = await this.readAppManifest(entry, 'draft');
      if (!manifest) continue;
      const [activeState, revisions, pendingProposal] = await Promise.all([
        this.readActiveState(entry),
        this.listRevisions(entry),
        this.readPendingProposal(entry),
      ]);

      summaries.push({
        id: manifest.id,
        name: manifest.name,
        description: manifest.description,
        requestedPersonalScopes: manifest.requestedPersonalScopes,
        collectionsCount: manifest.collections.length,
        revisionsCount: revisions.length,
        activeRevisionId: activeState?.activeRevisionId ?? undefined,
        hasPendingProposal: Boolean(pendingProposal),
        createdAt: manifest.createdAt,
        updatedAt: manifest.updatedAt,
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async readAppManifest(
    appId: string,
    area: AppPackageArea = 'draft',
  ): Promise<AppManifest | null> {
    const raw = await this.readAppFile(appId, 'manifest.json', area);
    if (!raw) return null;
    try {
      const parsed = AppManifestSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writeAppManifest(
    appId: string,
    manifest: AppManifest,
    area: AppPackageArea = 'draft',
  ): Promise<void> {
    const validated = AppManifestSchema.parse(manifest);
    await this.writeAppFile(appId, 'manifest.json', JSON.stringify(validated, null, 2) + '\n', area);
  }

  async readAppFile(
    appId: string,
    relFilePath: string,
    area: AppPackageArea = 'draft',
  ): Promise<string | null> {
    await this.ensureWorkspaceBootstrap();
    const fullRel = `${this.appAreaBase(appId, area)}/${toPosixPath(relFilePath)}`;
    try {
      return await readFile(resolveSafeWorkspacePath(fullRel), 'utf8');
    } catch {
      return null;
    }
  }

  async writeAppFile(
    appId: string,
    relFilePath: string,
    content: string,
    area: AppPackageArea = 'draft',
  ): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const fullRel = `${this.appAreaBase(safeAppId, area)}/${toPosixPath(relFilePath)}`;
    await withWriteLock(`app:${safeAppId}`, async () => {
      await atomicWriteFile(resolveSafeWorkspacePath(fullRel), content);
    });
  }

  async listAppFiles(
    appId: string,
    area: AppPackageArea = 'draft',
  ): Promise<HarnessFileEntry[]> {
    await this.ensureWorkspaceBootstrap();
    return this.listWorkspaceFiles(this.appAreaBase(appId, area));
  }

  async readActiveState(appId: string): Promise<AppActiveState | null> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    try {
      const raw = await readFile(resolveSafeWorkspacePath(`apps/${safeAppId}/active.json`), 'utf8');
      const parsed = AppActiveStateSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writeActiveState(appId: string, state: AppActiveState): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const validated = AppActiveStateSchema.parse(state);
    await withWriteLock(`app:${safeAppId}`, async () => {
      await atomicWriteFile(
        resolveSafeWorkspacePath(`apps/${safeAppId}/active.json`),
        JSON.stringify(validated, null, 2) + '\n',
      );
    });
  }

  async listRevisions(appId: string): Promise<AppRevisionSummary[]> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const revDir = resolveSafeWorkspacePath(`apps/${safeAppId}/revisions`);
    let entries: string[] = [];
    try {
      entries = await readdir(revDir);
    } catch {
      return [];
    }

    const summaries: AppRevisionSummary[] = [];
    for (const revId of entries) {
      const summary = await this.readRevisionSummary(safeAppId, revId);
      if (summary) summaries.push(summary);
    }
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async readRevisionSummary(
    appId: string,
    revisionId: string,
  ): Promise<AppRevisionSummary | null> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeRev = toSafeSlug(revisionId, 'rev');
    try {
      const raw = await readFile(
        resolveSafeWorkspacePath(`apps/${safeAppId}/revisions/${safeRev}/revision.json`),
        'utf8',
      );
      const parsed = AppRevisionSummarySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writeRevisionSummary(appId: string, summary: AppRevisionSummary): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeRev = toSafeSlug(summary.id, 'rev');
    const validated = AppRevisionSummarySchema.parse(summary);
    await withWriteLock(`app:${safeAppId}`, async () => {
      await atomicWriteFile(
        resolveSafeWorkspacePath(`apps/${safeAppId}/revisions/${safeRev}/revision.json`),
        JSON.stringify(validated, null, 2) + '\n',
      );
    });
  }

  async readPendingProposal(appId: string): Promise<PendingProposal | null> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    try {
      const raw = await readFile(
        resolveSafeWorkspacePath(`apps/${safeAppId}/proposal/proposal.json`),
        'utf8',
      );
      const parsed = PendingProposalSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  async writePendingProposal(appId: string, proposal: PendingProposal | null): Promise<void> {
    await this.ensureWorkspaceBootstrap();
    const safeAppId = toSafeSlug(appId, 'app');
    const targetPath = resolveSafeWorkspacePath(`apps/${safeAppId}/proposal/proposal.json`);
    await withWriteLock(`app:${safeAppId}`, async () => {
      if (!proposal) {
        try {
          await unlink(targetPath);
        } catch {
          // ignore if absent
        }
        return;
      }
      const validated = PendingProposalSchema.parse(proposal);
      await atomicWriteFile(targetPath, JSON.stringify(validated, null, 2) + '\n');
    });
  }

  // --------------------------------------------------------------------------
  // Generic Workspace File Listing & Reading
  // --------------------------------------------------------------------------

  async listWorkspaceFiles(prefix = ''): Promise<HarnessFileEntry[]> {
    await this.ensureWorkspaceBootstrap();
    const startDir = prefix ? resolveSafeWorkspacePath(prefix) : WORKSPACE_ROOT;
    const files: HarnessFileEntry[] = [];

    const walk = async (dirPath: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const abs = `${dirPath}/${entry.name}`;
        if (entry.isDirectory()) {
          await walk(abs);
        } else if (entry.isFile()) {
          try {
            const info = await stat(abs);
            const rel = toPosixPath(relative(WORKSPACE_ROOT, abs));
            files.push({
              path: rel,
              sizeBytes: info.size,
              updatedAt: info.mtime.toISOString(),
            });
          } catch {
            // skip transient files
          }
        }
      }
    };

    await walk(startDir);
    return files.sort((a, b) => a.path.localeCompare(b.path));
  }

  async readWorkspaceTextFile(relPath: string): Promise<string | null> {
    await this.ensureWorkspaceBootstrap();
    try {
      return await readFile(resolveSafeWorkspacePath(relPath), 'utf8');
    } catch {
      return null;
    }
  }
}

export const localHarnessStorage = new LocalFsHarnessStorage();

class DelegatingHarnessStorage implements HarnessStoragePort {
  private target(): HarnessStoragePort {
    return shouldUseCloudStorage() ? supabaseHarnessStorage : localHarnessStorage;
  }

  ensureWorkspaceBootstrap(): Promise<void> {
    return this.target().ensureWorkspaceBootstrap();
  }

  getPersonalSnapshot(): Promise<PersonalHarnessSnapshot> {
    return this.target().getPersonalSnapshot();
  }

  readAgentMd(): Promise<string> {
    return this.target().readAgentMd();
  }

  writeAgentMd(content: string): Promise<void> {
    return this.target().writeAgentMd(content);
  }

  listConcepts(scope: OkfScope, folder?: OkfFolder): Promise<OkfConcept[]> {
    return this.target().listConcepts(scope, folder);
  }

  getConcept(scope: OkfScope, folder: OkfFolder, id: string): Promise<OkfConcept | null> {
    return this.target().getConcept(scope, folder, id);
  }

  upsertConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    input: OkfConceptUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ concept: OkfConcept; skippedReason?: 'editedByUser' | 'tombstone' }> {
    return this.target().upsertConcept(scope, folder, id, input, options);
  }

  deleteConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    options?: { recordTombstone?: boolean },
  ): Promise<boolean> {
    return this.target().deleteConcept(scope, folder, id, options);
  }

  listSkills(): Promise<PersonalSkill[]> {
    return this.target().listSkills();
  }

  getSkill(id: string): Promise<PersonalSkill | null> {
    return this.target().getSkill(id);
  }

  upsertSkill(
    id: string,
    input: PersonalSkillUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ skill: PersonalSkill; skippedReason?: 'editedByUser' | 'tombstone' }> {
    return this.target().upsertSkill(id, input, options);
  }

  deleteSkill(id: string, options?: { recordTombstone?: boolean }): Promise<boolean> {
    return this.target().deleteSkill(id, options);
  }

  regenerateOkfIndexes(scope: OkfScope): Promise<void> {
    return this.target().regenerateOkfIndexes(scope);
  }

  readPublicCandidates(): Promise<PublicCandidate[]> {
    return this.target().readPublicCandidates();
  }

  writePublicCandidates(items: PublicCandidate[]): Promise<void> {
    return this.target().writePublicCandidates(items);
  }

  readAppIdeas(): Promise<AppIdea[]> {
    return this.target().readAppIdeas();
  }

  writeAppIdeas(items: AppIdea[]): Promise<void> {
    return this.target().writeAppIdeas(items);
  }

  readTombstones(): Promise<TombstoneEntry[]> {
    return this.target().readTombstones();
  }

  writeTombstones(items: TombstoneEntry[]): Promise<void> {
    return this.target().writeTombstones(items);
  }

  readInterview(): Promise<InterviewState> {
    return this.target().readInterview();
  }

  writeInterview(state: InterviewState): Promise<void> {
    return this.target().writeInterview(state);
  }

  readUploads(): Promise<UploadRecord[]> {
    return this.target().readUploads();
  }

  writeUploads(items: UploadRecord[]): Promise<void> {
    return this.target().writeUploads(items);
  }

  listApps(): Promise<AppSummary[]> {
    return this.target().listApps();
  }

  readAppManifest(appId: string, area?: AppPackageArea): Promise<AppManifest | null> {
    return this.target().readAppManifest(appId, area);
  }

  writeAppManifest(
    appId: string,
    manifest: AppManifest,
    area?: AppPackageArea,
  ): Promise<void> {
    return this.target().writeAppManifest(appId, manifest, area);
  }

  readAppFile(
    appId: string,
    relFilePath: string,
    area?: AppPackageArea,
  ): Promise<string | null> {
    return this.target().readAppFile(appId, relFilePath, area);
  }

  writeAppFile(
    appId: string,
    relFilePath: string,
    content: string,
    area?: AppPackageArea,
  ): Promise<void> {
    return this.target().writeAppFile(appId, relFilePath, content, area);
  }

  listAppFiles(appId: string, area?: AppPackageArea): Promise<HarnessFileEntry[]> {
    return this.target().listAppFiles(appId, area);
  }

  readActiveState(appId: string): Promise<AppActiveState | null> {
    return this.target().readActiveState(appId);
  }

  writeActiveState(appId: string, state: AppActiveState): Promise<void> {
    return this.target().writeActiveState(appId, state);
  }

  listRevisions(appId: string): Promise<AppRevisionSummary[]> {
    return this.target().listRevisions(appId);
  }

  readRevisionSummary(
    appId: string,
    revisionId: string,
  ): Promise<AppRevisionSummary | null> {
    return this.target().readRevisionSummary(appId, revisionId);
  }

  writeRevisionSummary(appId: string, summary: AppRevisionSummary): Promise<void> {
    return this.target().writeRevisionSummary(appId, summary);
  }

  readPendingProposal(appId: string): Promise<PendingProposal | null> {
    return this.target().readPendingProposal(appId);
  }

  writePendingProposal(appId: string, proposal: PendingProposal | null): Promise<void> {
    return this.target().writePendingProposal(appId, proposal);
  }

  listWorkspaceFiles(prefix?: string): Promise<HarnessFileEntry[]> {
    return this.target().listWorkspaceFiles(prefix);
  }

  readWorkspaceTextFile(relPath: string): Promise<string | null> {
    return this.target().readWorkspaceTextFile(relPath);
  }
}

export const harnessStorage: HarnessStoragePort = new DelegatingHarnessStorage();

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
  AppChangeBreakdownSchema,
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
import { toPosixPath, toSafeSlug, withWriteLock } from './fsUtils.js';
import { getRequestAuthContext, type RequestAuthContext } from './supabaseContext.js';

const DEFAULT_AGENT_MD = `# Meu Assistente Pessoal FANYA

Este arquivo orienta como a IA deve se comunicar e apoiar o usuário usando a memória pessoal (OKF) e habilidades aprendidas.

- Seja claro, objetivo e respeite o contexto registrado nas pastas \`perfil\`, \`rotinas\`, \`pessoas\` e \`projetos\`.
- Nunca exponha dados privados fora dos escopos autorizados.
`;

// ============================================================================
// Pure Markdown & Path Helpers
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

function synthesizeFolderIndexMarkdown(
  scope: OkfScope,
  folder: OkfFolder,
  concepts: OkfConcept[],
): string {
  const sorted = [...concepts].sort((a, b) => a.id.localeCompare(b.id));
  const lines: string[] = [`# OKF (${scope}) — ${folder}`, '', `Total: ${sorted.length}`, ''];

  if (sorted.length === 0) {
    lines.push('_Nenhum registro ainda._', '');
  } else {
    for (const c of sorted) {
      const tagsPart = c.tags.length > 0 ? ` | tags: ${c.tags.join(', ')}` : '';
      const summaryPart = c.summary ? ` — ${c.summary}` : '';
      lines.push(`- [${c.title}](./${c.id}.md)${tagsPart}${summaryPart}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function synthesizeRootIndexMarkdown(scope: OkfScope, concepts: OkfConcept[]): string {
  const byFolder = new Map<OkfFolder, OkfConcept[]>();
  for (const folder of OKF_FOLDERS) {
    byFolder.set(folder, []);
  }
  for (const c of concepts) {
    byFolder.get(c.folder)?.push(c);
  }

  const lines: string[] = [
    `# Índice OKF (${scope})`,
    '',
    `Total de conceitos: ${concepts.length}`,
    '',
  ];

  for (const folder of OKF_FOLDERS) {
    const items = [...(byFolder.get(folder) ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    lines.push(`## [${folder}](./${folder}/index.md) (${items.length})`);
    if (items.length === 0) {
      lines.push('- _vazio_');
    } else {
      for (const c of items) {
        const relLink = `./${folder}/${c.id}.md`;
        const tagsPart = c.tags.length > 0 ? ` [${c.tags.join(', ')}]` : '';
        const summaryPart = c.summary ? ` — ${c.summary}` : '';
        lines.push(`- [${c.title}](${relLink})${tagsPart}${summaryPart}`);
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function toAreaKey(area: AppPackageArea = 'draft'): string {
  if (area === 'draft') return 'draft';
  if (area === 'proposal') return 'proposal';
  const safeRev = toSafeSlug(area.revisionId, 'rev');
  return `revisions/${safeRev}`;
}

function requireAuthContext(): RequestAuthContext {
  const ctx = getRequestAuthContext();
  if (!ctx) {
    throw new Error('Contexto de autenticação ausente para acesso ao armazenamento Supabase.');
  }
  return ctx;
}

function unwrapArrayPayload(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object' && 'items' in payload) {
    const items = (payload as { items?: unknown }).items;
    if (Array.isArray(items)) return items;
  }
  return [];
}

// ============================================================================
// Shared Staging Slot Helpers (also used by personalChat & webResearch)
// ============================================================================

export async function readPersonalStagingSlot<T = unknown>(
  slot: string,
): Promise<{ payload: T | null; updatedAt?: string }> {
  const ctx = requireAuthContext();
  const { data, error } = await ctx.supabase
    .from('personal_staging')
    .select('payload, updated_at')
    .eq('user_id', ctx.userId)
    .eq('slot', slot)
    .maybeSingle();

  if (error) {
    throw new Error(`Erro ao ler personal_staging (${slot}): ${error.message}`);
  }
  if (!data) {
    return { payload: null };
  }
  return {
    payload: (data.payload as T) ?? null,
    updatedAt: typeof data.updated_at === 'string' ? data.updated_at : undefined,
  };
}

export async function writePersonalStagingSlot(slot: string, payload: unknown): Promise<void> {
  const ctx = requireAuthContext();
  const { error } = await ctx.supabase.from('personal_staging').upsert(
    {
      user_id: ctx.userId,
      slot,
      payload,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'user_id,slot' },
  );

  if (error) {
    throw new Error(`Erro ao salvar personal_staging (${slot}): ${error.message}`);
  }
}

// ============================================================================
// SupabaseHarnessStorage
// ============================================================================

interface OkfRow {
  folder: string;
  node_id: string;
  title: string;
  tags: string[] | null;
  summary: string | null;
  body: string | null;
  source: string | null;
  edited_by_user?: boolean | null;
  updated_at: string;
}

interface SkillRow {
  skill_id: string;
  name: string;
  description: string | null;
  triggers: string[] | null;
  instructions: string | null;
  source: string | null;
  edited_by_user: boolean | null;
  updated_at: string;
}

interface AppRow {
  app_id: string;
  name: string;
  description: string | null;
  manifest: unknown;
  active_revision_id: string | null;
  pending_proposal: unknown;
  share_slug: string | null;
  is_shared: boolean | null;
  forked_from_slug: string | null;
  created_at: string;
  updated_at: string;
}

interface AppFileRow {
  app_id: string;
  area: string;
  rel_path: string;
  content: string;
  updated_at: string;
}

interface AppRevisionRow {
  app_id: string;
  revision_id: string;
  summary: string | null;
  changes: unknown;
  created_at: string;
}

function mapOkfRowToConcept(scope: OkfScope, row: OkfRow): OkfConcept {
  const parsedFolder = OkfFolderSchema.safeParse(row.folder);
  const folder: OkfFolder = parsedFolder.success ? parsedFolder.data : 'perfil';
  const id = row.node_id;
  return {
    id,
    title: row.title || id,
    folder,
    tags: Array.isArray(row.tags) ? row.tags : [],
    summary: row.summary ?? '',
    body: row.body ?? '',
    updatedAt: row.updated_at || new Date().toISOString(),
    source: row.source || 'manual',
    editedByUser: scope === 'private' ? Boolean(row.edited_by_user) : false,
    path: `personal/${scope}/okf/${folder}/${id}.md`,
    scope,
  };
}

function mapSkillRowToSkill(row: SkillRow): PersonalSkill {
  return {
    id: row.skill_id,
    name: row.name || row.skill_id,
    description: row.description ?? '',
    triggers: Array.isArray(row.triggers) ? row.triggers : [],
    instructions: row.instructions ?? '',
    updatedAt: row.updated_at || new Date().toISOString(),
    source: row.source || 'manual',
    editedByUser: Boolean(row.edited_by_user),
    path: `personal/private/skills/${row.skill_id}.md`,
  };
}

function mapRevisionRow(row: AppRevisionRow): AppRevisionSummary | null {
  const changesParsed = AppChangeBreakdownSchema.safeParse(row.changes);
  const changes = changesParsed.success
    ? changesParsed.data
    : { screen: [], data: [], rules: [] };
  const candidate = {
    id: row.revision_id,
    createdAt: row.created_at || new Date().toISOString(),
    summary: row.summary ?? '',
    changes,
  };
  const parsed = AppRevisionSummarySchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export class SupabaseHarnessStorage implements HarnessStoragePort {
  async ensureWorkspaceBootstrap(): Promise<void> {
    // Cloud workspace rows are created lazily per authenticated user; nothing to pre-seed on disk.
  }

  // --------------------------------------------------------------------------
  // Personal Harness: agent.md & snapshot
  // --------------------------------------------------------------------------

  async readAgentMd(): Promise<string> {
    const { payload } = await readPersonalStagingSlot<unknown>('agent_md');
    if (typeof payload === 'string' && payload.trim().length > 0) {
      return payload;
    }
    if (
      payload &&
      typeof payload === 'object' &&
      'content' in payload &&
      typeof (payload as { content?: unknown }).content === 'string'
    ) {
      return (payload as { content: string }).content;
    }
    return DEFAULT_AGENT_MD;
  }

  async writeAgentMd(content: string): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:personal:agent`, async () => {
      await writePersonalStagingSlot('agent_md', { content });
    });
  }

  async getPersonalSnapshot(): Promise<PersonalHarnessSnapshot> {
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

  // --------------------------------------------------------------------------
  // OKF Concepts
  // --------------------------------------------------------------------------

  async listConcepts(scope: OkfScope, folder?: OkfFolder): Promise<OkfConcept[]> {
    const ctx = requireAuthContext();
    const table = scope === 'private' ? 'okf_private_nodes' : 'okf_public_nodes';
    let query = ctx.supabase
      .from(table)
      .select('*')
      .eq('user_id', ctx.userId);

    if (folder) {
      query = query.eq('folder', folder);
    }

    const { data, error } = await query
      .order('folder', { ascending: true })
      .order('node_id', { ascending: true });

    if (error) {
      throw new Error(`Erro ao listar conceitos (${scope}): ${error.message}`);
    }

    return ((data ?? []) as OkfRow[]).map((row) => mapOkfRowToConcept(scope, row));
  }

  async getConcept(scope: OkfScope, folder: OkfFolder, id: string): Promise<OkfConcept | null> {
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const table = scope === 'private' ? 'okf_private_nodes' : 'okf_public_nodes';

    const { data, error } = await ctx.supabase
      .from(table)
      .select('*')
      .eq('user_id', ctx.userId)
      .eq('folder', folder)
      .eq('node_id', safeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao buscar conceito (${scope}/${folder}/${safeId}): ${error.message}`);
    }

    return data ? mapOkfRowToConcept(scope, data as OkfRow) : null;
  }

  async upsertConcept(
    scope: OkfScope,
    folder: OkfFolder,
    id: string,
    input: OkfConceptUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ concept: OkfConcept; skippedReason?: 'editedByUser' | 'tombstone' }> {
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const relPath = `personal/${scope}/okf/${folder}/${safeId}.md`;
    const fromAutomation = options?.fromAutomation === true;

    return withWriteLock(`sb:${ctx.userId}:personal:${scope}:okf`, async () => {
      const tombstones = await this.readTombstones();
      const hasTombstone = tombstones.some(
        (t) => t.scope === scope && t.kind === 'okf' && t.folder === folder && t.id === safeId,
      );

      const existing = await this.getConcept(scope, folder, safeId);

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
              path: relPath,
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
        await writePersonalStagingSlot('tombstones', filtered);
      }

      const now = new Date().toISOString();
      const tags = [...new Set(input.tags.map((t) => t.trim()).filter(Boolean))];
      const title = input.title.trim();
      const summary = input.summary.trim();
      const body = input.body.trim();
      const source = input.source ?? (fromAutomation ? 'onboarding' : 'user');
      const editedByUser = fromAutomation ? false : (input.editedByUser ?? true);

      if (scope === 'private') {
        const { error } = await ctx.supabase.from('okf_private_nodes').upsert(
          {
            user_id: ctx.userId,
            folder,
            node_id: safeId,
            title,
            tags,
            summary,
            body,
            source,
            edited_by_user: editedByUser,
            updated_at: now,
          },
          { onConflict: 'user_id,folder,node_id' },
        );
        if (error) {
          throw new Error(`Erro ao salvar conceito privado: ${error.message}`);
        }
      } else {
        const { error } = await ctx.supabase.from('okf_public_nodes').upsert(
          {
            user_id: ctx.userId,
            folder,
            node_id: safeId,
            title,
            tags,
            summary,
            body,
            source,
            updated_at: now,
          },
          { onConflict: 'user_id,folder,node_id' },
        );
        if (error) {
          throw new Error(`Erro ao salvar conceito público: ${error.message}`);
        }
      }

      return {
        concept: {
          id: safeId,
          title,
          folder,
          tags,
          summary,
          updatedAt: now,
          source,
          editedByUser: scope === 'private' ? editedByUser : false,
          body,
          path: relPath,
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
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const recordTombstone = options?.recordTombstone ?? true;
    const table = scope === 'private' ? 'okf_private_nodes' : 'okf_public_nodes';

    return withWriteLock(`sb:${ctx.userId}:personal:${scope}:okf`, async () => {
      const { data, error } = await ctx.supabase
        .from(table)
        .delete()
        .eq('user_id', ctx.userId)
        .eq('folder', folder)
        .eq('node_id', safeId)
        .select('node_id');

      if (error) {
        throw new Error(`Erro ao excluir conceito (${scope}/${folder}/${safeId}): ${error.message}`);
      }

      const deleted = (data?.length ?? 0) > 0;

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
          await writePersonalStagingSlot('tombstones', tombstones);
        }
      }

      return deleted;
    });
  }

  async regenerateOkfIndexes(_scope: OkfScope): Promise<void> {
    // Virtual index.md files are synthesized on demand in listWorkspaceFiles / readWorkspaceTextFile.
  }

  // --------------------------------------------------------------------------
  // Personal Skills
  // --------------------------------------------------------------------------

  async listSkills(): Promise<PersonalSkill[]> {
    const ctx = requireAuthContext();
    const { data, error } = await ctx.supabase
      .from('personal_skills')
      .select('*')
      .eq('user_id', ctx.userId)
      .order('skill_id', { ascending: true });

    if (error) {
      throw new Error(`Erro ao listar habilidades pessoais: ${error.message}`);
    }

    return ((data ?? []) as SkillRow[]).map(mapSkillRowToSkill);
  }

  async getSkill(id: string): Promise<PersonalSkill | null> {
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const { data, error } = await ctx.supabase
      .from('personal_skills')
      .select('*')
      .eq('user_id', ctx.userId)
      .eq('skill_id', safeId)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao buscar habilidade (${safeId}): ${error.message}`);
    }

    return data ? mapSkillRowToSkill(data as SkillRow) : null;
  }

  async upsertSkill(
    id: string,
    input: PersonalSkillUpsertInput,
    options?: { fromAutomation?: boolean },
  ): Promise<{ skill: PersonalSkill; skippedReason?: 'editedByUser' | 'tombstone' }> {
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const relPath = `personal/private/skills/${safeId}.md`;
    const fromAutomation = options?.fromAutomation === true;

    return withWriteLock(`sb:${ctx.userId}:personal:private:skills`, async () => {
      const tombstones = await this.readTombstones();
      const hasTombstone = tombstones.some(
        (t) => t.scope === 'private' && t.kind === 'skill' && t.id === safeId,
      );
      const existing = await this.getSkill(safeId);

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
              path: relPath,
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
        await writePersonalStagingSlot('tombstones', filtered);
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
        path: relPath,
      };

      const { error } = await ctx.supabase.from('personal_skills').upsert(
        {
          user_id: ctx.userId,
          skill_id: skill.id,
          name: skill.name,
          description: skill.description,
          triggers: skill.triggers,
          instructions: skill.instructions,
          source: skill.source,
          edited_by_user: skill.editedByUser,
          updated_at: skill.updatedAt,
        },
        { onConflict: 'user_id,skill_id' },
      );

      if (error) {
        throw new Error(`Erro ao salvar habilidade (${safeId}): ${error.message}`);
      }

      return { skill };
    });
  }

  async deleteSkill(id: string, options?: { recordTombstone?: boolean }): Promise<boolean> {
    const ctx = requireAuthContext();
    const safeId = toSafeSlug(id);
    const recordTombstone = options?.recordTombstone ?? true;

    return withWriteLock(`sb:${ctx.userId}:personal:private:skills`, async () => {
      const { data, error } = await ctx.supabase
        .from('personal_skills')
        .delete()
        .eq('user_id', ctx.userId)
        .eq('skill_id', safeId)
        .select('skill_id');

      if (error) {
        throw new Error(`Erro ao excluir habilidade (${safeId}): ${error.message}`);
      }

      const deleted = (data?.length ?? 0) > 0;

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
          await writePersonalStagingSlot('tombstones', tombstones);
        }
      }

      return deleted;
    });
  }

  // --------------------------------------------------------------------------
  // Staging Slots
  // --------------------------------------------------------------------------

  async readPublicCandidates(): Promise<PublicCandidate[]> {
    const { payload } = await readPersonalStagingSlot<unknown>('public_candidates');
    return unwrapArrayPayload(payload)
      .map((item) => PublicCandidateSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writePublicCandidates(items: PublicCandidate[]): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:staging:public-candidates`, async () => {
      await writePersonalStagingSlot('public_candidates', items);
    });
  }

  async readAppIdeas(): Promise<AppIdea[]> {
    const { payload } = await readPersonalStagingSlot<unknown>('app_ideas');
    return unwrapArrayPayload(payload)
      .map((item) => AppIdeaSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeAppIdeas(items: AppIdea[]): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:staging:app-ideas`, async () => {
      await writePersonalStagingSlot('app_ideas', items);
    });
  }

  async readTombstones(): Promise<TombstoneEntry[]> {
    const { payload } = await readPersonalStagingSlot<unknown>('tombstones');
    return unwrapArrayPayload(payload)
      .map((item) => TombstoneEntrySchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeTombstones(items: TombstoneEntry[]): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:staging:tombstones`, async () => {
      await writePersonalStagingSlot('tombstones', items);
    });
  }

  async readInterview(): Promise<InterviewState> {
    const { payload } = await readPersonalStagingSlot<unknown>('interview');
    const parsed = InterviewStateSchema.safeParse(payload);
    return parsed.success
      ? parsed.data
      : { completed: false, answers: [], updatedAt: new Date().toISOString() };
  }

  async writeInterview(state: InterviewState): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:staging:interview`, async () => {
      await writePersonalStagingSlot('interview', state);
    });
  }

  async readUploads(): Promise<UploadRecord[]> {
    const { payload } = await readPersonalStagingSlot<unknown>('uploads');
    return unwrapArrayPayload(payload)
      .map((item) => UploadRecordSchema.safeParse(item))
      .filter((r) => r.success)
      .map((r) => r.data);
  }

  async writeUploads(items: UploadRecord[]): Promise<void> {
    const ctx = requireAuthContext();
    await withWriteLock(`sb:${ctx.userId}:staging:uploads`, async () => {
      await writePersonalStagingSlot('uploads', items);
    });
  }

  // --------------------------------------------------------------------------
  // Apps Packages
  // --------------------------------------------------------------------------

  async listApps(): Promise<AppSummary[]> {
    const ctx = requireAuthContext();
    const [appsResult, revisionsResult] = await Promise.all([
      ctx.supabase
        .from('apps')
        .select('*')
        .eq('user_id', ctx.userId)
        .order('updated_at', { ascending: false }),
      ctx.supabase
        .from('app_revisions')
        .select('app_id, revision_id')
        .eq('user_id', ctx.userId),
    ]);

    if (appsResult.error) {
      throw new Error(`Erro ao listar apps: ${appsResult.error.message}`);
    }

    const revisionCounts = new Map<string, number>();
    if (!revisionsResult.error && Array.isArray(revisionsResult.data)) {
      for (const rev of revisionsResult.data as Array<{ app_id: string }>) {
        revisionCounts.set(rev.app_id, (revisionCounts.get(rev.app_id) ?? 0) + 1);
      }
    }

    const summaries: AppSummary[] = [];
    for (const row of (appsResult.data ?? []) as AppRow[]) {
      const parsedManifest = AppManifestSchema.safeParse(row.manifest);
      const manifest = parsedManifest.success ? parsedManifest.data : null;
      const pendingProposal = PendingProposalSchema.safeParse(row.pending_proposal);

      summaries.push({
        id: manifest?.id ?? row.app_id,
        name: manifest?.name ?? row.name,
        description: manifest?.description ?? row.description ?? '',
        requestedPersonalScopes: manifest?.requestedPersonalScopes ?? [],
        collectionsCount: manifest?.collections.length ?? 0,
        revisionsCount: revisionCounts.get(row.app_id) ?? 0,
        activeRevisionId: row.active_revision_id ?? undefined,
        hasPendingProposal: pendingProposal.success,
        createdAt: manifest?.createdAt ?? row.created_at,
        updatedAt: manifest?.updatedAt ?? row.updated_at,
      });
    }

    return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async readAppManifest(
    appId: string,
    area: AppPackageArea = 'draft',
  ): Promise<AppManifest | null> {
    const safeAppId = toSafeSlug(appId, 'app');
    const raw = await this.readAppFile(safeAppId, 'manifest.json', area);
    if (raw) {
      try {
        const parsed = AppManifestSchema.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data;
      } catch {
        // fall through
      }
    }

    if (area === 'draft') {
      const ctx = requireAuthContext();
      const { data, error } = await ctx.supabase
        .from('apps')
        .select('manifest')
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId)
        .maybeSingle();

      if (!error && data?.manifest) {
        const parsed = AppManifestSchema.safeParse(data.manifest);
        if (parsed.success) return parsed.data;
      }
    }

    return null;
  }

  async writeAppManifest(
    appId: string,
    manifest: AppManifest,
    area: AppPackageArea = 'draft',
  ): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const validated = AppManifestSchema.parse(manifest);

    if (area === 'draft') {
      await withWriteLock(`sb:${ctx.userId}:app:${safeAppId}`, async () => {
        const { data: existing, error: lookupError } = await ctx.supabase
          .from('apps')
          .select('app_id')
          .eq('user_id', ctx.userId)
          .eq('app_id', safeAppId)
          .maybeSingle();

        if (lookupError) {
          throw new Error(`Erro ao consultar app (${safeAppId}): ${lookupError.message}`);
        }

        if (existing) {
          // Update only metadata/manifest so share_slug, is_shared, forked_from_slug, etc. are preserved
          const { error: updateError } = await ctx.supabase
            .from('apps')
            .update({
              name: validated.name,
              description: validated.description,
              manifest: validated,
              updated_at: validated.updatedAt,
            })
            .eq('user_id', ctx.userId)
            .eq('app_id', safeAppId);

          if (updateError) {
            throw new Error(`Erro ao atualizar app (${safeAppId}): ${updateError.message}`);
          }
        } else {
          const { error: insertError } = await ctx.supabase.from('apps').insert({
            user_id: ctx.userId,
            app_id: safeAppId,
            name: validated.name,
            description: validated.description,
            manifest: validated,
            created_at: validated.createdAt,
            updated_at: validated.updatedAt,
          });

          if (insertError) {
            throw new Error(`Erro ao criar app (${safeAppId}): ${insertError.message}`);
          }
        }
      });
    }

    await this.writeAppFile(safeAppId, 'manifest.json', JSON.stringify(validated, null, 2) + '\n', area);
  }

  async readAppFile(
    appId: string,
    relFilePath: string,
    area: AppPackageArea = 'draft',
  ): Promise<string | null> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const cleanRel = toPosixPath(relFilePath);
    const areaKey = toAreaKey(area);

    const { data, error } = await ctx.supabase
      .from('app_files')
      .select('content')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .eq('area', areaKey)
      .eq('rel_path', cleanRel)
      .maybeSingle();

    if (error) {
      throw new Error(`Erro ao ler arquivo do app (${safeAppId}/${areaKey}/${cleanRel}): ${error.message}`);
    }

    return typeof data?.content === 'string' ? data.content : null;
  }

  async writeAppFile(
    appId: string,
    relFilePath: string,
    content: string,
    area: AppPackageArea = 'draft',
  ): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const cleanRel = toPosixPath(relFilePath);
    const areaKey = toAreaKey(area);

    await withWriteLock(`sb:${ctx.userId}:app:${safeAppId}`, async () => {
      const { error } = await ctx.supabase.from('app_files').upsert(
        {
          user_id: ctx.userId,
          app_id: safeAppId,
          area: areaKey,
          rel_path: cleanRel,
          content,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,app_id,area,rel_path' },
      );

      if (error) {
        throw new Error(`Erro ao gravar arquivo do app (${safeAppId}/${areaKey}/${cleanRel}): ${error.message}`);
      }
    });
  }

  async listAppFiles(
    appId: string,
    area: AppPackageArea = 'draft',
  ): Promise<HarnessFileEntry[]> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const areaKey = toAreaKey(area);

    const { data, error } = await ctx.supabase
      .from('app_files')
      .select('rel_path, content, updated_at')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .eq('area', areaKey)
      .order('rel_path', { ascending: true });

    if (error) {
      throw new Error(`Erro ao listar arquivos do app (${safeAppId}/${areaKey}): ${error.message}`);
    }

    return ((data ?? []) as Array<{ rel_path: string; content: string; updated_at: string }>).map(
      (row) => ({
        path: `apps/${safeAppId}/${areaKey}/${row.rel_path}`,
        sizeBytes: Buffer.byteLength(row.content ?? '', 'utf8'),
        updatedAt: row.updated_at || new Date().toISOString(),
      }),
    );
  }

  async readActiveState(appId: string): Promise<AppActiveState | null> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    const { data, error } = await ctx.supabase
      .from('apps')
      .select('active_revision_id, updated_at')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .maybeSingle();

    if (error || !data) return null;

    const parsed = AppActiveStateSchema.safeParse({
      activeRevisionId: data.active_revision_id ?? null,
      updatedAt: data.updated_at || new Date().toISOString(),
    });
    return parsed.success ? parsed.data : null;
  }

  async writeActiveState(appId: string, state: AppActiveState): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const validated = AppActiveStateSchema.parse(state);

    await withWriteLock(`sb:${ctx.userId}:app:${safeAppId}`, async () => {
      const { error } = await ctx.supabase
        .from('apps')
        .update({
          active_revision_id: validated.activeRevisionId,
          updated_at: validated.updatedAt,
        })
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId);

      if (error) {
        throw new Error(`Erro ao atualizar estado ativo do app (${safeAppId}): ${error.message}`);
      }
    });
  }

  async listRevisions(appId: string): Promise<AppRevisionSummary[]> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    const { data, error } = await ctx.supabase
      .from('app_revisions')
      .select('*')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .order('created_at', { ascending: false });

    if (error) {
      throw new Error(`Erro ao listar revisões do app (${safeAppId}): ${error.message}`);
    }

    return ((data ?? []) as AppRevisionRow[])
      .map(mapRevisionRow)
      .filter((r): r is AppRevisionSummary => r !== null);
  }

  async readRevisionSummary(
    appId: string,
    revisionId: string,
  ): Promise<AppRevisionSummary | null> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeRev = toSafeSlug(revisionId, 'rev');

    const { data, error } = await ctx.supabase
      .from('app_revisions')
      .select('*')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .eq('revision_id', safeRev)
      .maybeSingle();

    if (error || !data) return null;
    return mapRevisionRow(data as AppRevisionRow);
  }

  async writeRevisionSummary(appId: string, summary: AppRevisionSummary): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');
    const safeRev = toSafeSlug(summary.id, 'rev');
    const validated = AppRevisionSummarySchema.parse(summary);

    await withWriteLock(`sb:${ctx.userId}:app:${safeAppId}`, async () => {
      const { error } = await ctx.supabase.from('app_revisions').upsert(
        {
          user_id: ctx.userId,
          app_id: safeAppId,
          revision_id: safeRev,
          summary: validated.summary,
          changes: validated.changes,
          created_at: validated.createdAt,
        },
        { onConflict: 'user_id,app_id,revision_id' },
      );

      if (error) {
        throw new Error(`Erro ao salvar revisão (${safeAppId}/${safeRev}): ${error.message}`);
      }
    });
  }

  async readPendingProposal(appId: string): Promise<PendingProposal | null> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    const { data, error } = await ctx.supabase
      .from('apps')
      .select('pending_proposal')
      .eq('user_id', ctx.userId)
      .eq('app_id', safeAppId)
      .maybeSingle();

    if (error || !data || !data.pending_proposal) return null;
    const parsed = PendingProposalSchema.safeParse(data.pending_proposal);
    return parsed.success ? parsed.data : null;
  }

  async writePendingProposal(appId: string, proposal: PendingProposal | null): Promise<void> {
    const ctx = requireAuthContext();
    const safeAppId = toSafeSlug(appId, 'app');

    await withWriteLock(`sb:${ctx.userId}:app:${safeAppId}`, async () => {
      if (!proposal) {
        const { error } = await ctx.supabase
          .from('apps')
          .update({ pending_proposal: null })
          .eq('user_id', ctx.userId)
          .eq('app_id', safeAppId);

        if (error) {
          throw new Error(`Erro ao limpar proposta pendente (${safeAppId}): ${error.message}`);
        }

        await ctx.supabase
          .from('app_files')
          .delete()
          .eq('user_id', ctx.userId)
          .eq('app_id', safeAppId)
          .eq('area', 'proposal');
        return;
      }

      const validated = PendingProposalSchema.parse(proposal);
      const { error } = await ctx.supabase
        .from('apps')
        .update({ pending_proposal: validated })
        .eq('user_id', ctx.userId)
        .eq('app_id', safeAppId);

      if (error) {
        throw new Error(`Erro ao salvar proposta pendente (${safeAppId}): ${error.message}`);
      }
    });
  }

  // --------------------------------------------------------------------------
  // Generic Workspace Virtual File Listing & Reading
  // --------------------------------------------------------------------------

  async listWorkspaceFiles(prefix = ''): Promise<HarnessFileEntry[]> {
    const ctx = requireAuthContext();
    const cleanPrefix = toPosixPath(prefix).replace(/\/+$/, '');
    const entries: HarnessFileEntry[] = [];

    const wantsPersonal = !cleanPrefix || cleanPrefix === 'personal' || cleanPrefix.startsWith('personal/');
    const wantsApps = !cleanPrefix || cleanPrefix === 'apps' || cleanPrefix.startsWith('apps/');

    if (wantsPersonal) {
      const [agentSlot, agentMd, privateConcepts, publicConcepts, skills] = await Promise.all([
        readPersonalStagingSlot<unknown>('agent_md'),
        this.readAgentMd(),
        this.listConcepts('private'),
        this.listConcepts('public'),
        this.listSkills(),
      ]);

      const nowIso = new Date().toISOString();
      entries.push({
        path: 'personal/private/agent.md',
        sizeBytes: Buffer.byteLength(agentMd, 'utf8'),
        updatedAt: agentSlot.updatedAt ?? nowIso,
      });

      const addScopeOkf = (scope: OkfScope, concepts: OkfConcept[]) => {
        const rootIdx = synthesizeRootIndexMarkdown(scope, concepts);
        const latestOverall =
          concepts.reduce((latest, c) => (c.updatedAt > latest ? c.updatedAt : latest), '') || nowIso;
        entries.push({
          path: `personal/${scope}/okf/index.md`,
          sizeBytes: Buffer.byteLength(rootIdx, 'utf8'),
          updatedAt: latestOverall,
        });

        for (const folder of OKF_FOLDERS) {
          const folderConcepts = concepts.filter((c) => c.folder === folder);
          const folderIdx = synthesizeFolderIndexMarkdown(scope, folder, folderConcepts);
          const folderUpdated =
            folderConcepts.reduce((latest, c) => (c.updatedAt > latest ? c.updatedAt : latest), '') ||
            nowIso;
          entries.push({
            path: `personal/${scope}/okf/${folder}/index.md`,
            sizeBytes: Buffer.byteLength(folderIdx, 'utf8'),
            updatedAt: folderUpdated,
          });

          for (const c of folderConcepts) {
            const md = serializeConceptMarkdown(
              {
                id: c.id,
                title: c.title,
                folder: c.folder,
                tags: c.tags,
                summary: c.summary,
                updatedAt: c.updatedAt,
                source: c.source,
                editedByUser: c.editedByUser,
              },
              c.body,
            );
            entries.push({
              path: c.path,
              sizeBytes: Buffer.byteLength(md, 'utf8'),
              updatedAt: c.updatedAt,
            });
          }
        }
      };

      addScopeOkf('private', privateConcepts);
      addScopeOkf('public', publicConcepts);

      for (const skill of skills) {
        const md = serializeSkillMarkdown({
          id: skill.id,
          name: skill.name,
          description: skill.description,
          triggers: skill.triggers,
          instructions: skill.instructions,
          updatedAt: skill.updatedAt,
          source: skill.source,
          editedByUser: skill.editedByUser,
        });
        entries.push({
          path: skill.path,
          sizeBytes: Buffer.byteLength(md, 'utf8'),
          updatedAt: skill.updatedAt,
        });
      }
    }

    if (wantsApps) {
      let query = ctx.supabase
        .from('app_files')
        .select('app_id, area, rel_path, content, updated_at')
        .eq('user_id', ctx.userId);

      const appMatch = /^apps\/([^/]+)(?:\/(draft|proposal|revisions\/[^/]+))?/.exec(cleanPrefix);
      if (appMatch) {
        query = query.eq('app_id', toSafeSlug(appMatch[1], 'app'));
        if (appMatch[2]) {
          query = query.eq('area', appMatch[2]);
        }
      }

      const { data, error } = await query;
      if (error) {
        throw new Error(`Erro ao listar arquivos de apps: ${error.message}`);
      }

      for (const row of (data ?? []) as AppFileRow[]) {
        entries.push({
          path: `apps/${row.app_id}/${row.area}/${row.rel_path}`,
          sizeBytes: Buffer.byteLength(row.content ?? '', 'utf8'),
          updatedAt: row.updated_at || new Date().toISOString(),
        });
      }
    }

    const filtered = cleanPrefix
      ? entries.filter((e) => e.path === cleanPrefix || e.path.startsWith(`${cleanPrefix}/`))
      : entries;

    return filtered.sort((a, b) => a.path.localeCompare(b.path));
  }

  async readWorkspaceTextFile(relPath: string): Promise<string | null> {
    const clean = toPosixPath(relPath);
    if (!clean || clean.includes('..')) return null;

    if (clean === 'personal/private/agent.md') {
      return this.readAgentMd();
    }

    const rootIndexMatch = /^personal\/(private|public)\/okf\/index\.md$/.exec(clean);
    if (rootIndexMatch) {
      const scope = rootIndexMatch[1] as OkfScope;
      const concepts = await this.listConcepts(scope);
      return synthesizeRootIndexMarkdown(scope, concepts);
    }

    const folderIndexMatch = /^personal\/(private|public)\/okf\/([^/]+)\/index\.md$/.exec(clean);
    if (folderIndexMatch) {
      const scope = folderIndexMatch[1] as OkfScope;
      const folderParsed = OkfFolderSchema.safeParse(folderIndexMatch[2]);
      if (!folderParsed.success) return null;
      const concepts = await this.listConcepts(scope, folderParsed.data);
      return synthesizeFolderIndexMarkdown(scope, folderParsed.data, concepts);
    }

    const conceptMatch = /^personal\/(private|public)\/okf\/([^/]+)\/([^/]+)\.md$/.exec(clean);
    if (conceptMatch) {
      const scope = conceptMatch[1] as OkfScope;
      const folderParsed = OkfFolderSchema.safeParse(conceptMatch[2]);
      if (!folderParsed.success) return null;
      const concept = await this.getConcept(scope, folderParsed.data, conceptMatch[3]);
      if (!concept) return null;
      return serializeConceptMarkdown(
        {
          id: concept.id,
          title: concept.title,
          folder: concept.folder,
          tags: concept.tags,
          summary: concept.summary,
          updatedAt: concept.updatedAt,
          source: concept.source,
          editedByUser: concept.editedByUser,
        },
        concept.body,
      );
    }

    const skillMatch = /^personal\/private\/skills\/([^/]+)\.md$/.exec(clean);
    if (skillMatch) {
      const skill = await this.getSkill(skillMatch[1]);
      if (!skill) return null;
      return serializeSkillMarkdown({
        id: skill.id,
        name: skill.name,
        description: skill.description,
        triggers: skill.triggers,
        instructions: skill.instructions,
        updatedAt: skill.updatedAt,
        source: skill.source,
        editedByUser: skill.editedByUser,
      });
    }

    const appAreaMatch = /^apps\/([^/]+)\/(draft|proposal)\/(.+)$/.exec(clean);
    if (appAreaMatch) {
      return this.readAppFile(
        appAreaMatch[1],
        appAreaMatch[3],
        appAreaMatch[2] as 'draft' | 'proposal',
      );
    }

    const appRevMatch = /^apps\/([^/]+)\/revisions\/([^/]+)\/(.+)$/.exec(clean);
    if (appRevMatch) {
      return this.readAppFile(appRevMatch[1], appRevMatch[3], { revisionId: appRevMatch[2] });
    }

    return null;
  }
}

export const supabaseHarnessStorage = new SupabaseHarnessStorage();

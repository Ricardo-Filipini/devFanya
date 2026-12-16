import { z } from 'zod';
import {
  AppFieldTypeSchema,
  type AppCollection,
  type AppManifest,
  type AppSummary,
  type OkfFolder,
} from '../../shared/contracts.js';
import { selectContext } from './decision.js';
import { toSafeSlug } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { instanceStore } from './instanceStore.js';
import { modelFactory } from './modelFactory.js';
import { CANARY_APP_JS, validateAppCode } from './sandboxRuntime.js';

// ============================================================================
// Input / Output Types
// ============================================================================

export interface GenerateAppInput {
  ideaId?: string;
  title: string;
  prompt: string;
  selectedScopes: OkfFolder[];
}

export interface GenerateAppResult {
  app: AppSummary;
  manifest: AppManifest;
  usedContextNodes: string[];
  summary: string;
}

// ============================================================================
// Shallow Zod Schemas for 2-Stage Generation
// ============================================================================

const StageACollectionFieldSchema = z.object({
  name: z.string(),
  type: AppFieldTypeSchema,
  required: z.boolean(),
});

const StageACollectionSchema = z.object({
  name: z.string(),
  label: z.string(),
  fields: z.array(StageACollectionFieldSchema),
});

const StageASkillSchema = z.object({
  slug: z.string(),
  name: z.string(),
  description: z.string(),
  triggers: z.array(z.string()),
  instructions: z.string(),
});

const StageASeedItemSchema = z.object({
  collection: z.string(),
  recordJson: z.string(),
});

const StageAOutputSchema = z.object({
  appName: z.string(),
  description: z.string(),
  collections: z.array(StageACollectionSchema),
  agentMd: z.string(),
  skills: z.array(StageASkillSchema),
  appOkfSummary: z.string(),
  seedItems: z.array(StageASeedItemSchema),
});

const StageBOutputSchema = z.object({
  stylesCss: z.string(),
  appJs: z.string(),
  summary: z.string(),
});

const StageBRepairSchema = z.object({
  stylesCss: z.string(),
  appJs: z.string(),
});

// ============================================================================
// Helpers
// ============================================================================

const DESIGN_KIT_REFERENCE = `
Classes CSS já disponíveis localmente no Design Kit do sandbox (não importe bibliotecas nem CDNs):
- Layout: .app-shell, .app-header, .app-title, .app-subtitle, .section-title, .stack, .row, .between, .wrap, .grid, .grid-2, .grid-3, .divider
- Cartões e métricas: .card, .card-header, .stat-card, .stat-label, .stat-value
- Botões: .btn, .btn-primary, .btn-secondary, .btn-ghost, .btn-danger, .btn-sm
- Formulários: .field, .label, .input, .textarea, .select
- Badges e alertas: .badge, .badge-primary, .badge-success, .badge-warning, .badge-danger, .alert, .alert-info, .alert-success, .alert-warning, .alert-danger
- Listas e tabelas: .list, .list-item, .table, .empty-state, .muted, .text-sm, .mono
`.trim();

function sanitizeCollections(rawCollections: z.infer<typeof StageACollectionSchema>[]): AppCollection[] {
  const seen = new Set<string>();
  const normalized: AppCollection[] = [];

  for (const col of rawCollections) {
    const safeName = toSafeSlug(col.name, 'items').replace(/-/g, '_');
    if (seen.has(safeName)) continue;
    seen.add(safeName);

    const fields = (col.fields ?? [])
      .map((f) => ({
        name: toSafeSlug(f.name, 'field').replace(/-/g, '_'),
        type: f.type,
        required: Boolean(f.required),
      }))
      .filter((f) => f.name.length > 0 && f.name !== 'id' && f.name !== 'updatedAt');

    normalized.push({
      name: safeName,
      label: col.label.trim() || safeName,
      fields:
        fields.length > 0
          ? fields
          : [
              { name: 'title', type: 'string', required: true },
              { name: 'status', type: 'string', required: false },
              { name: 'notes', type: 'text', required: false },
            ],
    });
  }

  if (normalized.length === 0) {
    normalized.push({
      name: 'items',
      label: 'Registros',
      fields: [
        { name: 'title', type: 'string', required: true },
        { name: 'status', type: 'string', required: false },
        { name: 'notes', type: 'text', required: false },
      ],
    });
  }

  return normalized.slice(0, 4);
}

function serializeAppSkillMarkdown(skill: z.infer<typeof StageASkillSchema>): string {
  const safeId = toSafeSlug(skill.slug || skill.name, 'skill');
  const triggersYaml =
    skill.triggers.length === 0
      ? '[]'
      : `\n${skill.triggers.map((t) => `  - ${JSON.stringify(t)}`).join('\n')}`;

  return [
    '---',
    `id: ${JSON.stringify(safeId)}`,
    `name: ${JSON.stringify(skill.name.trim() || safeId)}`,
    `description: ${JSON.stringify(skill.description.trim())}`,
    `triggers: ${triggersYaml}`,
    '---',
    '',
    skill.instructions.trim(),
    '',
  ].join('\n');
}

function parseSeedData(
  seedItems: z.infer<typeof StageASeedItemSchema>[],
  collections: AppCollection[],
): Record<string, Array<Record<string, unknown>>> {
  const validCollectionNames = new Set(collections.map((c) => c.name));
  const defaultCollection = collections[0]?.name ?? 'items';
  const grouped: Record<string, Array<Record<string, unknown>>> = {};

  for (const item of seedItems) {
    const rawCol = toSafeSlug(item.collection, defaultCollection).replace(/-/g, '_');
    const colName = validCollectionNames.has(rawCol) ? rawCol : defaultCollection;
    try {
      const parsed = JSON.parse(item.recordJson) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (!grouped[colName]) grouped[colName] = [];
        grouped[colName].push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore malformed seed record JSON
    }
  }

  return grouped;
}

async function allocateUniqueAppId(title: string): Promise<string> {
  const baseSlug = toSafeSlug(title, 'meu-app');
  const existing = await harnessStorage.listApps();
  const existingIds = new Set(existing.map((a) => a.id));

  if (!existingIds.has(baseSlug)) {
    return baseSlug;
  }

  for (let i = 2; i <= 99; i += 1) {
    const candidate = `${baseSlug}-${i}`;
    if (!existingIds.has(candidate)) {
      return candidate;
    }
  }

  return `${baseSlug}-${Date.now().toString(36)}`;
}

// ============================================================================
// Main 2-Stage App Generator
// ============================================================================

export async function generateApp(input: GenerateAppInput): Promise<GenerateAppResult> {
  await harnessStorage.ensureWorkspaceBootstrap();

  const title = input.title.trim();
  const prompt = input.prompt.trim();
  const selectedScopes = [...new Set(input.selectedScopes)];

  // Load authorized personal OKF context via Decision Layer
  const contextResult = await selectContext({
    query: `${title} ${prompt}`,
    policy: { type: 'app-scoped', allowedScopes: selectedScopes },
    maxChars: 6000,
  });

  // Load optional idea metadata if ideaId provided
  let ideaContextText = '';
  if (input.ideaId) {
    const ideas = await harnessStorage.readAppIdeas();
    const matchedIdea = ideas.find((idea) => idea.id === input.ideaId);
    if (matchedIdea) {
      ideaContextText = [
        `Ideia original: ${matchedIdea.title}`,
        `Subtítulo: ${matchedIdea.tagline}`,
        `Por que ajuda: ${matchedIdea.whyItHelps}`,
        `Ações sugeridas: ${matchedIdea.exampleActions.join('; ')}`,
      ].join('\n');
    }
  }

  const formattedSnippets =
    contextResult.snippets.length > 0
      ? contextResult.snippets
          .map(
            (s) =>
              `### [${s.folder}] ${s.title} (${s.path})\n${s.content}`,
          )
          .join('\n\n')
      : '_Nenhum trecho do OKF pessoal selecionado para este app._';

  // --------------------------------------------------------------------------
  // Stage A: Contract + Agent + Skills + OKF + Realistic Seed Data
  // --------------------------------------------------------------------------

  const stageASystem = [
    'Você é o arquiteto de aplicativos pessoais da plataforma FANYA.',
    'Crie o contrato de dados, agente interno, skills e dados iniciais realistas para um micro-aplicativo pessoal em português do Brasil.',
    'Regras obrigatórias:',
    '- Defina 1 a 3 coleções claras e enxutas em snake_case (ex.: tasks, habits, notes).',
    '- Crie 1 a 2 skills úteis e práticas para o assistente do app.',
    '- Crie de 3 a 5 registros iniciais (seedItems) realistas em recordJson (JSON válido de objeto) inspirados no contexto real do usuário fornecido abaixo.',
    '- Não invente dados sensíveis; use apenas o contexto fornecido ou exemplos cotidianos coerentes.',
    '- Escreva tudo em português do Brasil claro e amigável.',
  ].join('\n');

  const stageAPrompt = [
    `Título solicitado: ${title}`,
    `Objetivo / pedido do usuário: ${prompt}`,
    `Escopos pessoais autorizados para este app: ${selectedScopes.length > 0 ? selectedScopes.join(', ') : 'nenhum'}`,
    ideaContextText ? `\nDetalhes da ideia:\n${ideaContextText}` : '',
    `\nTrechos reais autorizados do OKF pessoal do usuário:\n${formattedSnippets}`,
    '\nGere o objeto estruturado da Etapa A (appName, description, collections, agentMd, skills, appOkfSummary, seedItems).',
  ]
    .filter(Boolean)
    .join('\n');

  const stageA = await modelFactory.generateStructuredObject({
    role: 'builder',
    schema: StageAOutputSchema,
    system: stageASystem,
    prompt: stageAPrompt,
    temperature: 0.4,
  });

  const collections = sanitizeCollections(stageA.collections);
  const seedData = parseSeedData(stageA.seedItems, collections);

  // --------------------------------------------------------------------------
  // Stage B: Preact + HTM UI (with Canary 1-Shot Reference + Static Gate)
  // --------------------------------------------------------------------------

  const stageBSystem = [
    'Você é um engenheiro de frontend especialista em Preact + HTM para o sandbox isolado da FANYA.',
    'REGRAS INEGOCIÁVEIS PARA ui/app.js:',
    '1. SEM JSX! Use EXCLUSIVAMENTE tagged templates html`<div>...</div>` via const html = window.html.',
    '2. SEM import e SEM export! Não use módulos ES.',
    '3. SEM fetch, SEM XMLHttpRequest, SEM localStorage, SEM sessionStorage, SEM document.cookie, SEM CDNs externos.',
    '4. Comece ui/app.js com:',
    '   const { useState, useEffect } = window.preactHooks;',
    '   const html = window.html;',
    '   window.App = function App() { ... };',
    '5. Para dados persistentes, use APENAS:',
    '   - await window.harness.data.query(collection, filter?)',
    '   - await window.harness.data.upsert(collection, doc)',
    '   - await window.harness.data.delete(collection, id)',
    '6. Para IA integrada, use: await window.harness.ai.suggest(prompt, context?) -> retorna { text }.',
    '7. Para consultar a memória pessoal (se houver escopos autorizados), use: await window.harness.context.query(query) -> retorna { snippets }.',
    '8. Interface 100% em português do Brasil, clara, moderna, responsiva e intuitiva, usando as classes do Design Kit local.',
    '9. Implemente criação, listagem, atualização/conclusão, filtro ou busca quando fizer sentido, e exclusão de itens nas coleções definidas no contrato.',
    '10. Trate estados de carregamento, vazio e erro de forma amigável na tela.',
    '',
    DESIGN_KIT_REFERENCE,
    '',
    'EXEMPLO CANÔNICO 1-SHOT OBRIGATÓRIO (siga exatamente esta estrutura técnica de Preact + HTM):',
    '```js',
    CANARY_APP_JS,
    '```',
  ].join('\n');

  const stageBPrompt = [
    `Nome do app: ${stageA.appName || title}`,
    `Descrição: ${stageA.description}`,
    `Pedido original do usuário: ${prompt}`,
    `Escopos pessoais autorizados: ${selectedScopes.length > 0 ? selectedScopes.join(', ') : 'nenhum'}`,
    `Coleções definidas na Etapa A:\n${JSON.stringify(collections, null, 2)}`,
    `Resumo do domínio (OKF do app):\n${stageA.appOkfSummary}`,
    `Habilidades do assistente do app:\n${stageA.skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')}`,
    `Amostra dos dados iniciais (seed):\n${JSON.stringify(seedData, null, 2)}`,
    '\nGere stylesCss (CSS complementar limpo, sem fontes externas), appJs (Preact + HTM válido conforme o exemplo canônico) e summary (resumo humano curto do que o app faz).',
  ].join('\n\n');

  const stageB = await modelFactory.generateStructuredObject({
    role: 'builder',
    schema: StageBOutputSchema,
    system: stageBSystem,
    prompt: stageBPrompt,
    temperature: 0.3,
  });

  let finalStylesCss = stageB.stylesCss ?? '';
  let finalAppJs = stageB.appJs ?? '';
  const finalSummary = stageB.summary?.trim() || stageA.description.trim() || `App ${title} criado.`;

  // Static Pre-Preview Gate + at most 1 silent auto-repair
  const firstValidation = validateAppCode(finalAppJs);
  if (!firstValidation.ok) {
    const repairPrompt = [
      'O código ui/app.js gerado falhou na validação estática do sandbox.',
      'Erros encontrados:',
      ...firstValidation.errors.map((e, i) => `${i + 1}. ${e}`),
      '',
      'Corrija o código mantendo toda a funcionalidade do app. Lembre-se: SEM JSX, SEM import/export, SEM fetch/localStorage, usando window.preactHooks, window.html e window.App = function App() { ... }.',
      '',
      'Código atual com erro:',
      '```js',
      finalAppJs,
      '```',
    ].join('\n');

    const repaired = await modelFactory.generateStructuredObject({
      role: 'builder',
      schema: StageBRepairSchema,
      system: stageBSystem,
      prompt: repairPrompt,
      temperature: 0.15,
    });

    finalStylesCss = repaired.stylesCss || finalStylesCss;
    finalAppJs = repaired.appJs || finalAppJs;

    const secondValidation = validateAppCode(finalAppJs);
    if (!secondValidation.ok) {
      throw new Error(
        `O código gerado não passou na validação do sandbox após auto-reparo: ${secondValidation.errors.join(' | ')}`,
      );
    }
  }

  // --------------------------------------------------------------------------
  // Persist App Package (draft/ + revisions/rev-001/ + active.json + seed)
  // --------------------------------------------------------------------------

  const appId = await allocateUniqueAppId(title || stageA.appName);
  const now = new Date().toISOString();

  const manifest: AppManifest = {
    id: appId,
    name: stageA.appName.trim() || title,
    description: stageA.description.trim() || prompt,
    entry: 'ui/app.js',
    collections,
    requestedOperations: [
      'data.query',
      'data.upsert',
      'data.delete',
      'ai.suggest',
      'context.query',
      'reportError',
    ],
    requestedPersonalScopes: selectedScopes,
    createdAt: now,
    updatedAt: now,
  };

  const skillsToSave = (stageA.skills ?? []).slice(0, 2);
  const packageFiles: Array<[string, string]> = [
    ['agent.md', (stageA.agentMd || `# Agente de ${manifest.name}\n`).trim() + '\n'],
    [
      'okf/index.md',
      `# OKF do App: ${manifest.name}\n\n${(stageA.appOkfSummary || manifest.description).trim()}\n`,
    ],
    ['ui/styles.css', finalStylesCss.trim() + '\n'],
    ['ui/app.js', finalAppJs.trim() + '\n'],
  ];

  for (const skill of skillsToSave) {
    const skillSlug = toSafeSlug(skill.slug || skill.name, 'assistente');
    packageFiles.push([`skills/${skillSlug}.md`, serializeAppSkillMarkdown(skill)]);
  }

  // Write draft/
  await harnessStorage.writeAppManifest(appId, manifest, 'draft');
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(appId, relPath, content, 'draft');
  }

  // Write initial revision rev-001/
  const revArea = { revisionId: 'rev-001' } as const;
  await harnessStorage.writeAppManifest(appId, manifest, revArea);
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(appId, relPath, content, revArea);
  }
  await harnessStorage.writeRevisionSummary(appId, {
    id: 'rev-001',
    createdAt: now,
    summary: finalSummary,
    changes: {
      screen: [`Interface inicial de "${manifest.name}" criada.`],
      data: collections.map((c) => `Coleção "${c.label}" (${c.name}) criada.`),
      rules: [
        selectedScopes.length > 0
          ? `Leitura autorizada dos escopos: ${selectedScopes.join(', ')}.`
          : 'Sem leitura da memória pessoal (isolado).',
      ],
    },
  });

  await harnessStorage.writeActiveState(appId, {
    activeRevisionId: 'rev-001',
    updatedAt: now,
  });

  // Seed instance data if empty
  if (Object.keys(seedData).length > 0) {
    await instanceStore.seedIfEmpty(appId, seedData);
  }

  const appSummary: AppSummary = {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    requestedPersonalScopes: manifest.requestedPersonalScopes,
    collectionsCount: manifest.collections.length,
    revisionsCount: 1,
    activeRevisionId: 'rev-001',
    hasPendingProposal: false,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
  };

  return {
    app: appSummary,
    manifest,
    usedContextNodes: contextResult.loadedNodes,
    summary: finalSummary,
  };
}

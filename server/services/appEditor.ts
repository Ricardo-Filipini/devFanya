import { rm } from 'node:fs/promises';
import { z } from 'zod';
import {
  AppCollectionSchema,
  type AppChangeBreakdown,
  type AppManifest,
  type AppRevisionSummary,
  type PendingProposal,
} from '../../shared/contracts.js';
import type { AppPackageArea } from '../ports/index.js';
import { resolveSafeWorkspacePath, toSafeSlug, withWriteLock } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { instanceStore } from './instanceStore.js';
import { modelFactory } from './modelFactory.js';
import {
  buildAppSrcdoc,
  CANARY_APP_JS,
  issueSessionToken,
  revokeSessionToken,
  validateAppCode,
} from './sandboxRuntime.js';

// ============================================================================
// Shallow Zod Schemas for Edit & Propose-Fix
// ============================================================================

const EditAppOutputSchema = z.object({
  summary: z.string(),
  screenChanges: z.array(z.string()),
  dataChanges: z.array(z.string()),
  rulesChanges: z.array(z.string()),
  appName: z.string(),
  description: z.string(),
  collections: z.array(AppCollectionSchema),
  agentMd: z.string(),
  stylesCss: z.string(),
  appJs: z.string(),
});

const ProposeFixOutputSchema = z.object({
  summary: z.string(),
  screenChanges: z.array(z.string()),
  dataChanges: z.array(z.string()),
  rulesChanges: z.array(z.string()),
  stylesCss: z.string(),
  appJs: z.string(),
});

const RepairCodeOutputSchema = z.object({
  stylesCss: z.string(),
  appJs: z.string(),
});

// ============================================================================
// Area & Package File Helpers
// ============================================================================

const IGNORED_META_FILES = new Set(['revision.json', 'proposal.json']);

function getAreaPrefix(appId: string, area: AppPackageArea): string {
  const safeId = toSafeSlug(appId, 'app');
  if (area === 'draft') return `apps/${safeId}/draft/`;
  if (area === 'proposal') return `apps/${safeId}/proposal/`;
  const safeRev = toSafeSlug(area.revisionId, 'rev');
  return `apps/${safeId}/revisions/${safeRev}/`;
}

export async function listPackageRelativeFiles(
  appId: string,
  area: AppPackageArea,
): Promise<string[]> {
  const prefix = getAreaPrefix(appId, area);
  const entries = await harnessStorage.listAppFiles(appId, area);
  return entries
    .map((entry) => (entry.path.startsWith(prefix) ? entry.path.slice(prefix.length) : entry.path))
    .filter((rel) => rel.length > 0 && !IGNORED_META_FILES.has(rel));
}

async function copyPackageArea(
  appId: string,
  fromArea: AppPackageArea,
  toArea: AppPackageArea,
): Promise<void> {
  const sourceRelFiles = await listPackageRelativeFiles(appId, fromArea);
  const targetRelFiles = await listPackageRelativeFiles(appId, toArea);
  const sourceSet = new Set(sourceRelFiles);

  // Copy all files from source to target
  for (const relPath of sourceRelFiles) {
    const content = await harnessStorage.readAppFile(appId, relPath, fromArea);
    if (content !== null) {
      await harnessStorage.writeAppFile(appId, relPath, content, toArea);
    }
  }

  // Remove stale files in target that do not exist in source
  const staleFiles = targetRelFiles.filter((rel) => !sourceSet.has(rel));
  if (staleFiles.length > 0) {
    const safeId = toSafeSlug(appId, 'app');
    const targetPrefix = getAreaPrefix(safeId, toArea);
    await withWriteLock(`app:${safeId}`, async () => {
      for (const relPath of staleFiles) {
        await rm(resolveSafeWorkspacePath(`${targetPrefix}${relPath}`), { force: true });
      }
    });
  }
}

async function clearProposalDirectory(appId: string): Promise<void> {
  const safeId = toSafeSlug(appId, 'app');
  const proposalDir = resolveSafeWorkspacePath(`apps/${safeId}/proposal`);
  await withWriteLock(`app:${safeId}`, async () => {
    await rm(proposalDir, { recursive: true, force: true });
  });
}

async function allocateNextRevisionId(appId: string): Promise<string> {
  const revisions = await harnessStorage.listRevisions(appId);
  let maxNum = 0;
  for (const rev of revisions) {
    const match = /^rev-(\d+)$/i.exec(rev.id);
    if (match) {
      const n = Number.parseInt(match[1], 10);
      if (Number.isFinite(n) && n > maxNum) {
        maxNum = n;
      }
    }
  }
  return `rev-${String(maxNum + 1).padStart(3, '0')}`;
}

async function snapshotCurrentDraft(
  appId: string,
  summary: string,
  changes: AppChangeBreakdown,
): Promise<AppRevisionSummary> {
  const revId = await allocateNextRevisionId(appId);
  await copyPackageArea(appId, 'draft', { revisionId: revId });

  const revision: AppRevisionSummary = {
    id: revId,
    createdAt: new Date().toISOString(),
    summary: summary.trim() || `Alteração registrada (${revId}).`,
    changes: {
      screen: changes.screen.filter((s) => s.trim().length > 0),
      data: changes.data.filter((s) => s.trim().length > 0),
      rules: changes.rules.filter((s) => s.trim().length > 0),
    },
  };

  await harnessStorage.writeRevisionSummary(appId, revision);
  return revision;
}

const SANDBOX_CODING_RULES = [
  'REGRAS INEGOCIÁVEIS PARA ui/app.js:',
  '- SEM JSX! Use EXCLUSIVAMENTE tagged templates html`<div>...</div>` via const html = window.html.',
  '- SEM import e SEM export.',
  '- SEM fetch, XMLHttpRequest, localStorage, sessionStorage ou document.cookie.',
  '- Mantenha const { useState, useEffect } = window.preactHooks; const html = window.html; window.App = function App() { ... };',
  '- Preserve compatibilidade com coleções e documentos já salvos pelo usuário.',
  '- Mantenha a interface em português do Brasil, clara, moderna e responsiva.',
].join('\n');

async function validateOrRepairCode(
  appJs: string,
  stylesCss: string,
  contextNote: string,
): Promise<{ appJs: string; stylesCss: string }> {
  const firstCheck = validateAppCode(appJs);
  if (firstCheck.ok) {
    return { appJs, stylesCss };
  }

  const repaired = await modelFactory.generateStructuredObject({
    role: 'builder',
    schema: RepairCodeOutputSchema,
    system: [
      'Você é um engenheiro especialista em Preact + HTM para o sandbox da FANYA.',
      SANDBOX_CODING_RULES,
      '',
      'Exemplo canônico válido de referência:',
      '```js',
      CANARY_APP_JS,
      '```',
    ].join('\n'),
    prompt: [
      `Contexto: ${contextNote}`,
      'O código ui/app.js gerado falhou na validação estática do sandbox:',
      ...firstCheck.errors.map((e, idx) => `${idx + 1}. ${e}`),
      '',
      'Corrija apenas o necessário para passar na validação mantendo a funcionalidade pedida.',
      'Código atual:',
      '```js',
      appJs,
      '```',
    ].join('\n'),
    temperature: 0.15,
  });

  const nextAppJs = repaired.appJs || appJs;
  const nextStylesCss = repaired.stylesCss || stylesCss;

  const secondCheck = validateAppCode(nextAppJs);
  if (!secondCheck.ok) {
    throw new Error(
      `O código atualizado não passou na validação do sandbox: ${secondCheck.errors.join(' | ')}`,
    );
  }

  return { appJs: nextAppJs, stylesCss: nextStylesCss };
}

// ============================================================================
// Public Editor Operations
// ============================================================================

export async function editApp(
  appId: string,
  instruction: string,
): Promise<{ revision: AppRevisionSummary; manifest: AppManifest }> {
  const safeId = toSafeSlug(appId, 'app');
  const currentManifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!currentManifest) {
    throw new Error(`App "${safeId}" não encontrado.`);
  }

  const [currentAgentMd, currentStylesCss, currentAppJs, schemaSample] = await Promise.all([
    harnessStorage.readAppFile(safeId, 'agent.md', 'draft'),
    harnessStorage.readAppFile(safeId, 'ui/styles.css', 'draft'),
    harnessStorage.readAppFile(safeId, 'ui/app.js', 'draft'),
    instanceStore.getSchemaSample(safeId),
  ]);

  const system = [
    'Você é o editor seguro de micro-aplicativos da plataforma FANYA.',
    'Aplique exatamente o pedido do usuário preservando dados já salvos na instância.',
    'NUNCA remova nem renomeie campos existentes que já possuem registros salvos na amostra abaixo — apenas adicione novos campos com valores padrão seguros.',
    SANDBOX_CODING_RULES,
  ].join('\n');

  const prompt = [
    `Pedido de alteração do usuário: ${instruction.trim()}`,
    '',
    `Manifesto atual:\n${JSON.stringify(currentManifest, null, 2)}`,
    '',
    `Amostra REAL de registros já salvos pelo usuário (preserve compatibilidade total!):\n${JSON.stringify(schemaSample, null, 2)}`,
    '',
    `agent.md atual:\n${currentAgentMd ?? ''}`,
    '',
    `ui/styles.css atual:\n${currentStylesCss ?? ''}`,
    '',
    `ui/app.js atual:\n${currentAppJs ?? ''}`,
    '',
    'Retorne o objeto completo com summary, screenChanges, dataChanges, rulesChanges, appName, description, collections, agentMd, stylesCss e appJs.',
  ].join('\n');

  const edited = await modelFactory.generateStructuredObject({
    role: 'builder',
    schema: EditAppOutputSchema,
    system,
    prompt,
    temperature: 0.25,
  });

  const validatedCode = await validateOrRepairCode(
    edited.appJs,
    edited.stylesCss,
    `Edição solicitada: ${instruction}`,
  );

  const changes: AppChangeBreakdown = {
    screen: edited.screenChanges ?? [],
    data: edited.dataChanges ?? [],
    rules: edited.rulesChanges ?? [],
  };

  // Snapshot the previous draft before writing the new draft
  const revision = await snapshotCurrentDraft(safeId, edited.summary, changes);

  const now = new Date().toISOString();
  const nextManifest: AppManifest = {
    ...currentManifest,
    name: edited.appName?.trim() || currentManifest.name,
    description: edited.description?.trim() || currentManifest.description,
    collections:
      edited.collections && edited.collections.length > 0
        ? edited.collections
        : currentManifest.collections,
    updatedAt: now,
  };

  await harnessStorage.writeAppManifest(safeId, nextManifest, 'draft');
  await harnessStorage.writeAppFile(
    safeId,
    'agent.md',
    (edited.agentMd || currentAgentMd || '').trim() + '\n',
    'draft',
  );
  await harnessStorage.writeAppFile(
    safeId,
    'ui/styles.css',
    validatedCode.stylesCss.trim() + '\n',
    'draft',
  );
  await harnessStorage.writeAppFile(
    safeId,
    'ui/app.js',
    validatedCode.appJs.trim() + '\n',
    'draft',
  );

  await harnessStorage.writeActiveState(safeId, {
    activeRevisionId: revision.id,
    updatedAt: now,
  });

  return { revision, manifest: nextManifest };
}

export async function proposeFix(
  appId: string,
  errorInput: { errorMessage: string; stack?: string },
): Promise<{ proposal: PendingProposal }> {
  const safeId = toSafeSlug(appId, 'app');
  const currentManifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!currentManifest) {
    throw new Error(`App "${safeId}" não encontrado.`);
  }

  const [currentStylesCss, currentAppJs, schemaSample] = await Promise.all([
    harnessStorage.readAppFile(safeId, 'ui/styles.css', 'draft'),
    harnessStorage.readAppFile(safeId, 'ui/app.js', 'draft'),
    instanceStore.getSchemaSample(safeId),
  ]);

  const system = [
    'Você é o engenheiro de correção de bugs da plataforma FANYA.',
    'Analise o erro de runtime ocorrido no sandbox e produza uma correção segura, cirúrgica e testável para ui/app.js (e ui/styles.css se necessário).',
    'Se o erro tiver vindo de um botão de simulação de erro (como no App Canário), corrija o comportamento para que o erro seja tratado com segurança sem quebrar a renderização.',
    'Preserve 100% da compatibilidade com os dados já salvos pelo usuário.',
    SANDBOX_CODING_RULES,
  ].join('\n');

  const errorContext = [
    `Mensagem de erro: ${errorInput.errorMessage}`,
    errorInput.stack ? `Stack trace:\n${errorInput.stack}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  const prompt = [
    errorContext,
    '',
    `Manifesto do app:\n${JSON.stringify(currentManifest, null, 2)}`,
    '',
    `Amostra de registros salvos:\n${JSON.stringify(schemaSample, null, 2)}`,
    '',
    `ui/styles.css atual:\n${currentStylesCss ?? ''}`,
    '',
    `ui/app.js atual:\n${currentAppJs ?? ''}`,
    '',
    'Retorne summary (explicação humana curta do que foi corrigido), screenChanges, dataChanges, rulesChanges, stylesCss e appJs corrigido.',
  ].join('\n');

  const fixOutput = await modelFactory.generateStructuredObject({
    role: 'builder',
    schema: ProposeFixOutputSchema,
    system,
    prompt,
    temperature: 0.2,
  });

  const validatedCode = await validateOrRepairCode(
    fixOutput.appJs,
    fixOutput.stylesCss || currentStylesCss || '',
    `Proposta de correção para erro: ${errorInput.errorMessage}`,
  );

  // Stage ONLY into apps/<id>/proposal/ — NEVER touch draft/
  await clearProposalDirectory(safeId);
  await copyPackageArea(safeId, 'draft', 'proposal');
  await harnessStorage.writeAppFile(
    safeId,
    'ui/styles.css',
    validatedCode.stylesCss.trim() + '\n',
    'proposal',
  );
  await harnessStorage.writeAppFile(
    safeId,
    'ui/app.js',
    validatedCode.appJs.trim() + '\n',
    'proposal',
  );

  const proposal: PendingProposal = {
    summary: fixOutput.summary.trim() || 'Correção sugerida para o erro encontrado.',
    changes: {
      screen: fixOutput.screenChanges ?? [],
      data: fixOutput.dataChanges ?? [],
      rules: fixOutput.rulesChanges ?? [],
    },
    errorContext,
    createdAt: new Date().toISOString(),
  };

  await harnessStorage.writePendingProposal(safeId, proposal);
  return { proposal };
}

export async function applyFix(appId: string): Promise<{ revision: AppRevisionSummary }> {
  const safeId = toSafeSlug(appId, 'app');
  const pending = await harnessStorage.readPendingProposal(safeId);
  if (!pending) {
    throw new Error('Não há nenhuma correção pendente para aplicar.');
  }

  const proposalAppJs = await harnessStorage.readAppFile(safeId, 'ui/app.js', 'proposal');
  if (!proposalAppJs) {
    throw new Error('Os arquivos da correção proposta não foram encontrados.');
  }

  // Snapshot current draft before overwriting
  const revision = await snapshotCurrentDraft(safeId, pending.summary, pending.changes);

  // Copy all proposal package files into draft
  await copyPackageArea(safeId, 'proposal', 'draft');

  // Bump manifest updatedAt and active state
  const now = new Date().toISOString();
  const draftManifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (draftManifest) {
    await harnessStorage.writeAppManifest(
      safeId,
      { ...draftManifest, updatedAt: now },
      'draft',
    );
  }

  await harnessStorage.writeActiveState(safeId, {
    activeRevisionId: revision.id,
    updatedAt: now,
  });

  // Clean up proposal/ and pendingProposal
  await clearProposalDirectory(safeId);

  return { revision };
}

export async function discardFix(appId: string): Promise<{ ok: true }> {
  const safeId = toSafeSlug(appId, 'app');
  await clearProposalDirectory(safeId);
  await harnessStorage.writePendingProposal(safeId, null);
  return { ok: true };
}

export async function restoreRevision(
  appId: string,
  revId: string,
): Promise<{ ok: true; activeRevisionId: string }> {
  const safeId = toSafeSlug(appId, 'app');
  const safeRevId = toSafeSlug(revId, 'rev');

  const revisionManifest = await harnessStorage.readAppManifest(safeId, { revisionId: safeRevId });
  if (!revisionManifest) {
    throw new Error(`Revisão "${safeRevId}" não encontrada para o app "${safeId}".`);
  }

  // Restore files from revisions/<revId>/ to draft/ without touching instances/<id>-default/data/collections.json
  await copyPackageArea(safeId, { revisionId: safeRevId }, 'draft');

  const now = new Date().toISOString();
  await harnessStorage.writeActiveState(safeId, {
    activeRevisionId: safeRevId,
    updatedAt: now,
  });

  return { ok: true, activeRevisionId: safeRevId };
}

export async function deleteApp(appId: string): Promise<{ ok: true }> {
  const safeId = toSafeSlug(appId, 'app');
  const appDir = resolveSafeWorkspacePath(`apps/${safeId}`);
  const instanceDir = resolveSafeWorkspacePath(`instances/${safeId}-default`);

  revokeSessionToken(safeId);

  await withWriteLock(`app:${safeId}`, async () => {
    await rm(appDir, { recursive: true, force: true });
  });
  await withWriteLock(`instance:${safeId}`, async () => {
    await rm(instanceDir, { recursive: true, force: true });
  });

  return { ok: true };
}

export async function renderAppPackage(
  appId: string,
  requestedSource: 'draft' | 'proposal' = 'draft',
): Promise<{ srcdoc: string; sessionToken: string; source: 'draft' | 'proposal' }> {
  const safeId = toSafeSlug(appId, 'app');

  let actualSource: 'draft' | 'proposal' = requestedSource;
  if (requestedSource === 'proposal') {
    const hasProposal = Boolean(await harnessStorage.readPendingProposal(safeId));
    const hasProposalJs = Boolean(await harnessStorage.readAppFile(safeId, 'ui/app.js', 'proposal'));
    if (!hasProposal || !hasProposalJs) {
      actualSource = 'draft';
    }
  }

  const manifest =
    (await harnessStorage.readAppManifest(safeId, actualSource)) ??
    (await harnessStorage.readAppManifest(safeId, 'draft'));

  if (!manifest) {
    throw new Error(`App "${safeId}" não encontrado.`);
  }

  const [stylesCss, appJs] = await Promise.all([
    harnessStorage.readAppFile(safeId, 'ui/styles.css', actualSource),
    harnessStorage.readAppFile(safeId, 'ui/app.js', actualSource),
  ]);

  const sessionToken = issueSessionToken(safeId);
  const srcdoc = buildAppSrcdoc({
    appId: safeId,
    sessionToken,
    stylesCss: stylesCss ?? '',
    appJs: appJs ?? '',
    title: manifest.name,
  });

  return { srcdoc, sessionToken, source: actualSource };
}

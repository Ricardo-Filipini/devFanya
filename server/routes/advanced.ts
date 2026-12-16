import { readFile } from 'node:fs/promises';
import { diffLines } from 'diff';
import { strToU8, zipSync } from 'fflate';
import { Hono } from 'hono';
import { z } from 'zod';
import { AppManifestSchema, OkfFolderSchema } from '../../shared/contracts.js';
import type { AppPackageArea } from '../ports/index.js';
import { listPackageRelativeFiles } from '../services/appEditor.js';
import {
  atomicWriteFile,
  resolveSafeWorkspacePath,
  toPosixPath,
  toSafeSlug,
  withWriteLock,
} from '../services/fsUtils.js';
import { harnessStorage } from '../services/harnessStorage.js';
import { rotateSessionToken } from '../services/sandboxRuntime.js';

export const advancedRoutes = new Hono();

const PutFileBodySchema = z.object({
  path: z.string().min(1, 'Caminho do arquivo é obrigatório.'),
  content: z.string(),
});

const PutScopesBodySchema = z.object({
  requestedPersonalScopes: z.array(OkfFolderSchema),
});

function isAllowedAdvancedReadPath(relPath: string): boolean {
  const clean = toPosixPath(relPath);
  if (clean.includes('..') || clean.startsWith('/')) return false;
  return (
    clean.startsWith('personal/private/') ||
    clean.startsWith('personal/public/') ||
    clean.startsWith('apps/')
  );
}

function isAllowedAdvancedWritePath(relPath: string): boolean {
  const clean = toPosixPath(relPath);
  if (clean.includes('..') || clean.startsWith('/')) return false;
  if (clean.startsWith('personal/.staging/')) return false;
  return (
    clean.startsWith('personal/private/') ||
    clean.startsWith('personal/public/') ||
    clean.startsWith('apps/')
  );
}

function lockScopeForPath(relPath: string): string {
  const clean = toPosixPath(relPath);
  if (clean.startsWith('personal/private/okf/')) return 'personal:private:okf';
  if (clean.startsWith('personal/public/okf/')) return 'personal:public:okf';
  if (clean.startsWith('personal/private/skills/')) return 'personal:private:skills';
  if (clean === 'personal/private/agent.md') return 'personal:agent';
  const appMatch = /^apps\/([^/]+)\//.exec(clean);
  if (appMatch) return `app:${appMatch[1]}`;
  return `file:${clean}`;
}

// GET /api/advanced/files?target=personal|app&appId=... -> { files }
advancedRoutes.get('/files', async (c) => {
  const target = c.req.query('target') || 'personal';
  const appId = c.req.query('appId');

  if (target === 'app') {
    if (!appId) {
      return c.json({ error: 'Parâmetro "appId" é obrigatório quando target=app.' }, 400);
    }
    const safeId = toSafeSlug(appId, 'app');
    const files = await harnessStorage.listAppFiles(safeId, 'draft');
    return c.json({ files });
  }

  const allPersonal = await harnessStorage.listWorkspaceFiles('personal');
  const files = allPersonal.filter((entry) => !entry.path.startsWith('personal/.staging/'));
  return c.json({ files });
});

// GET /api/advanced/file?path=... -> { path, content }
advancedRoutes.get('/file', async (c) => {
  const rawPath = c.req.query('path') || '';
  const cleanPath = toPosixPath(rawPath);

  if (!cleanPath || !isAllowedAdvancedReadPath(cleanPath)) {
    return c.json({ error: 'Caminho de arquivo inválido ou fora do escopo permitido.' }, 400);
  }

  try {
    // Ensure path traversal protection
    resolveSafeWorkspacePath(cleanPath);
  } catch {
    return c.json({ error: 'Caminho de arquivo bloqueado por segurança.' }, 400);
  }

  const content = await harnessStorage.readWorkspaceTextFile(cleanPath);
  if (content === null) {
    return c.json({ error: `Arquivo não encontrado: ${cleanPath}` }, 404);
  }

  return c.json({ path: cleanPath, content });
});

// PUT /api/advanced/file (JSON { path, content }) -> { ok: true }
advancedRoutes.put('/file', async (c) => {
  const rawBody = await c.req.json().catch(() => null);
  const parsed = PutFileBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Parâmetros inválidos para salvar arquivo.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const cleanPath = toPosixPath(parsed.data.path);
  if (!isAllowedAdvancedWritePath(cleanPath)) {
    return c.json({ error: 'Escrita não permitida neste caminho.' }, 400);
  }

  let absPath: string;
  try {
    absPath = resolveSafeWorkspacePath(cleanPath);
  } catch {
    return c.json({ error: 'Caminho de arquivo bloqueado por segurança.' }, 400);
  }

  // Validate manifest.json structure if user edits an app manifest directly
  if (/^apps\/[^/]+\/draft\/manifest\.json$/.test(cleanPath)) {
    try {
      const jsonObj = JSON.parse(parsed.data.content) as unknown;
      const manifestCheck = AppManifestSchema.safeParse(jsonObj);
      if (!manifestCheck.success) {
        return c.json(
          {
            error: 'manifest.json inválido. Verifique os campos obrigatórios antes de salvar.',
            details: manifestCheck.error.flatten(),
          },
          400,
        );
      }
    } catch {
      return c.json({ error: 'manifest.json contém JSON inválido.' }, 400);
    }
  }

  await withWriteLock(lockScopeForPath(cleanPath), async () => {
    await atomicWriteFile(absPath, parsed.data.content);
  });

  // Regenerate OKF indexes if a personal OKF file was edited
  if (cleanPath.startsWith('personal/private/okf/') && !cleanPath.endsWith('/index.md')) {
    await harnessStorage.regenerateOkfIndexes('private');
  } else if (cleanPath.startsWith('personal/public/okf/') && !cleanPath.endsWith('/index.md')) {
    await harnessStorage.regenerateOkfIndexes('public');
  }

  return c.json({ ok: true });
});

// GET /api/advanced/app/:id/diff -> { baseLabel, targetLabel, diffs }
advancedRoutes.get('/app/:id/diff', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const manifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifest) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const pendingProposal = await harnessStorage.readPendingProposal(safeId);
  let baseArea: AppPackageArea;
  let targetArea: AppPackageArea;
  let baseLabel: string;
  let targetLabel: string;

  if (pendingProposal) {
    baseArea = 'draft';
    targetArea = 'proposal';
    baseLabel = 'Versão atual (draft)';
    targetLabel = 'Correção proposta (proposal)';
  } else {
    const revisions = await harnessStorage.listRevisions(safeId);
    if (revisions.length === 0) {
      return c.json({
        baseLabel: 'Sem revisão anterior',
        targetLabel: 'Versão atual (draft)',
        diffs: [],
      });
    }
    const latestRevision = revisions[0];
    baseArea = { revisionId: latestRevision.id };
    targetArea = 'draft';
    baseLabel = `Revisão ${latestRevision.id}`;
    targetLabel = 'Versão atual (draft)';
  }

  const [baseFiles, targetFiles] = await Promise.all([
    listPackageRelativeFiles(safeId, baseArea),
    listPackageRelativeFiles(safeId, targetArea),
  ]);

  const allRelPaths = [...new Set([...baseFiles, ...targetFiles])].sort((a, b) =>
    a.localeCompare(b),
  );

  const diffs: Array<{
    path: string;
    status: 'added' | 'removed' | 'modified';
    additions: number;
    deletions: number;
    changes: Array<{ value: string; added?: boolean; removed?: boolean }>;
  }> = [];

  for (const relPath of allRelPaths) {
    const [baseContent, targetContent] = await Promise.all([
      harnessStorage.readAppFile(safeId, relPath, baseArea),
      harnessStorage.readAppFile(safeId, relPath, targetArea),
    ]);

    const oldText = baseContent ?? '';
    const newText = targetContent ?? '';
    if (oldText === newText) continue;

    const status: 'added' | 'removed' | 'modified' =
      baseContent === null ? 'added' : targetContent === null ? 'removed' : 'modified';

    const rawChanges = diffLines(oldText, newText);
    let additions = 0;
    let deletions = 0;

    const changes = rawChanges.map((part) => {
      const lineCount = part.count ?? part.value.split('\n').filter(Boolean).length;
      if (part.added) additions += lineCount;
      if (part.removed) deletions += lineCount;
      return {
        value: part.value,
        added: Boolean(part.added),
        removed: Boolean(part.removed),
      };
    });

    diffs.push({
      path: relPath,
      status,
      additions,
      deletions,
      changes,
    });
  }

  return c.json({
    baseLabel,
    targetLabel,
    diffs,
  });
});

// PUT /api/advanced/app/:id/scopes (JSON { requestedPersonalScopes }) -> { manifest, sessionToken }
advancedRoutes.put('/app/:id/scopes', async (c) => {
  const safeId = toSafeSlug(c.req.param('id'), 'app');
  const rawBody = await c.req.json().catch(() => null);
  const parsed = PutScopesBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return c.json(
      {
        error: 'Lista de escopos inválida.',
        details: parsed.error.flatten(),
      },
      400,
    );
  }

  const manifest = await harnessStorage.readAppManifest(safeId, 'draft');
  if (!manifest) {
    return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
  }

  const uniqueScopes = [...new Set(parsed.data.requestedPersonalScopes)];
  const nextManifest = {
    ...manifest,
    requestedPersonalScopes: uniqueScopes,
    updatedAt: new Date().toISOString(),
  };

  await harnessStorage.writeAppManifest(safeId, nextManifest, 'draft');
  const sessionToken = rotateSessionToken(safeId);

  return c.json({
    manifest: nextManifest,
    sessionToken,
  });
});

// GET /api/advanced/export?target=personal-private|personal-public|app&appId=... -> application/zip
advancedRoutes.get('/export', async (c) => {
  const target = c.req.query('target') || 'personal-private';
  const appId = c.req.query('appId');

  let prefix: string;
  let filename: string;

  if (target === 'personal-private') {
    prefix = 'personal/private';
    filename = 'fanya-personal-private.zip';
  } else if (target === 'personal-public') {
    prefix = 'personal/public';
    filename = 'fanya-personal-public.zip';
  } else if (target === 'app') {
    if (!appId) {
      return c.json({ error: 'Parâmetro "appId" é obrigatório para exportar um app.' }, 400);
    }
    const safeId = toSafeSlug(appId, 'app');
    const manifest = await harnessStorage.readAppManifest(safeId, 'draft');
    if (!manifest) {
      return c.json({ error: `App "${safeId}" não encontrado.` }, 404);
    }
    prefix = `apps/${safeId}/draft`;
    filename = `fanya-app-${safeId}.zip`;
  } else {
    return c.json(
      { error: 'Parâmetro "target" inválido. Use personal-private, personal-public ou app.' },
      400,
    );
  }

  const entries = await harnessStorage.listWorkspaceFiles(prefix);
  const zipEntries: Record<string, Uint8Array> = {};
  const stripPrefix = `${prefix}/`;

  for (const entry of entries) {
    const zipPath = entry.path.startsWith(stripPrefix)
      ? entry.path.slice(stripPrefix.length)
      : entry.path;
    if (!zipPath) continue;
    try {
      const absPath = resolveSafeWorkspacePath(entry.path);
      const buf = await readFile(absPath);
      zipEntries[zipPath] = new Uint8Array(buf);
    } catch {
      // skip transient unreadable file
    }
  }

  if (Object.keys(zipEntries).length === 0) {
    zipEntries['README.txt'] = strToU8('Pasta vazia no momento da exportação.\n');
  }

  const zipped = zipSync(zipEntries, { level: 6 });

  return new Response(Buffer.from(zipped), {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
    },
  });
});

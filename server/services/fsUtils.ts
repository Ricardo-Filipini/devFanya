import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';

export const REPO_ROOT = process.cwd();
export const WORKSPACE_ROOT = resolve(REPO_ROOT, 'workspace');

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

export function toPosixPath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function toSafeSlug(text: string, fallback = 'item'): string {
  const normalized = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

  let slug = normalized || fallback;
  if (WINDOWS_RESERVED_NAMES.has(slug)) {
    slug = `${slug}-item`;
  }
  return slug;
}

export function resolveSafeWorkspacePath(relPath: string, baseDir = WORKSPACE_ROOT): string {
  if (!relPath || relPath.includes('\0')) {
    throw new Error(`Invalid workspace path: ${relPath}`);
  }
  const cleanRel = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, cleanRel);
  const rel = relative(resolvedBase, resolvedTarget);

  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path traversal blocked: ${relPath}`);
  }

  return resolvedTarget;
}

const RETRY_DELAYS_MS = [40, 80, 160] as const;

function isRetryableFsError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

export async function atomicWriteFile(absPath: string, content: string): Promise<void> {
  const dir = dirname(absPath);
  await mkdir(dir, { recursive: true });

  const suffix = randomBytes(6).toString('hex');
  const tempPath = `${absPath}.${process.pid}.${suffix}.tmp`;

  try {
    await writeFile(tempPath, content, 'utf8');

    let lastError: unknown;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        await rename(tempPath, absPath);
        return;
      } catch (err) {
        lastError = err;
        if (attempt < RETRY_DELAYS_MS.length && isRetryableFsError(err)) {
          await sleep(RETRY_DELAYS_MS[attempt]);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  } catch (err) {
    try {
      await unlink(tempPath);
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

const scopeQueues = new Map<string, Promise<unknown>>();

export async function withWriteLock<T>(scope: string, fn: () => Promise<T>): Promise<T> {
  const previous = scopeQueues.get(scope) ?? Promise.resolve();
  let release!: () => void;
  const currentGate = new Promise<void>((resolvePromise) => {
    release = resolvePromise;
  });

  const nextTail = previous.catch(() => undefined).then(() => currentGate);
  scopeQueues.set(scope, nextTail);

  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (scopeQueues.get(scope) === nextTail) {
      scopeQueues.delete(scope);
    }
  }
}

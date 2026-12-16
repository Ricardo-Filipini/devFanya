import type {
  ContextSelectionResult,
  ContextSnippet,
  OkfFolder,
  OkfScope,
} from '../../shared/contracts.js';
import { OKF_FOLDERS } from '../../shared/contracts.js';
import type { HarnessStoragePort } from '../ports/index.js';
import { harnessStorage } from './harnessStorage.js';

export type ContextSelectionPolicy =
  | 'personal-full'
  | { type: 'app-scoped'; allowedScopes: OkfFolder[] };

export interface SelectContextParams {
  query: string;
  policy: ContextSelectionPolicy;
  maxChars?: number;
  storage?: HarnessStoragePort;
}

const PT_BR_STOPWORDS = new Set([
  'a',
  'ao',
  'aos',
  'as',
  'ate',
  'com',
  'como',
  'da',
  'das',
  'de',
  'del',
  'dela',
  'dele',
  'do',
  'dos',
  'e',
  'em',
  'entre',
  'era',
  'essa',
  'esse',
  'esta',
  'este',
  'eu',
  'foi',
  'ha',
  'isso',
  'isto',
  'ja',
  'mais',
  'mas',
  'me',
  'meu',
  'meus',
  'minha',
  'minhas',
  'muito',
  'na',
  'nao',
  'nas',
  'no',
  'nos',
  'o',
  'os',
  'ou',
  'para',
  'pela',
  'pelo',
  'por',
  'pra',
  'qual',
  'quando',
  'que',
  'quem',
  'sao',
  'se',
  'sem',
  'ser',
  'seu',
  'seus',
  'sobre',
  'sua',
  'suas',
  'tambem',
  'tem',
  'ter',
  'um',
  'uma',
  'uns',
  'umas',
  'voce',
]);

export function normalizeTextForSearch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

export function tokenizeQuery(text: string): string[] {
  const normalized = normalizeTextForSearch(text);
  const rawTokens = normalized.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  return [...new Set(rawTokens.filter((token) => !PT_BR_STOPWORDS.has(token)))];
}

interface IndexCandidate {
  scope: OkfScope;
  folder: OkfFolder;
  id: string;
  relPath: string;
  title: string;
  tags: string[];
  summary: string;
  score: number;
}

function parseFolderIndexMarkdown(
  markdown: string,
  scope: OkfScope,
  folder: OkfFolder,
): IndexCandidate[] {
  const candidates: IndexCandidate[] = [];
  const lineRegex = /^- \[([^\]]+)\]\(\.\/([^)]+\.md)\)(.*)$/;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const match = lineRegex.exec(rawLine.trim());
    if (!match) continue;

    const title = match[1].trim();
    const filename = match[2].trim();
    const rest = match[3] ?? '';
    const id = filename.replace(/\.md$/i, '');

    let tags: string[] = [];
    let summary = '';

    const tagsMatch = /\|\s*tags:\s*([^—]+)/.exec(rest);
    if (tagsMatch) {
      tags = tagsMatch[1]
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    }

    const summaryIdx = rest.indexOf('—');
    if (summaryIdx >= 0) {
      summary = rest.slice(summaryIdx + 1).trim();
    }

    candidates.push({
      scope,
      folder,
      id,
      relPath: `personal/${scope}/okf/${folder}/${filename}`,
      title,
      tags,
      summary,
      score: 0,
    });
  }

  return candidates;
}

function scoreCandidate(candidate: IndexCandidate, queryTokens: string[]): number {
  if (queryTokens.length === 0) {
    return candidate.scope === 'private' ? 2 : 1;
  }

  const folderNorm = normalizeTextForSearch(candidate.folder);
  const titleNorm = normalizeTextForSearch(candidate.title);
  const summaryNorm = normalizeTextForSearch(candidate.summary);
  const tagsNorm = candidate.tags.map(normalizeTextForSearch);

  let score = 0;
  for (const token of queryTokens) {
    if (folderNorm === token || folderNorm.includes(token)) {
      score += 4;
    }
    if (tagsNorm.some((tag) => tag === token || tag.includes(token))) {
      score += 5;
    }
    if (titleNorm.includes(token)) {
      score += 4;
    }
    if (summaryNorm.includes(token)) {
      score += 2;
    }
  }

  if (score > 0 && candidate.scope === 'private') {
    score += 0.5;
  }

  return score;
}

export async function selectContext(params: SelectContextParams): Promise<ContextSelectionResult> {
  const storage = params.storage ?? harnessStorage;
  const maxChars = params.maxChars ?? 6000;
  const queryTokens = tokenizeQuery(params.query);

  const allowedFolders: OkfFolder[] =
    params.policy === 'personal-full'
      ? [...OKF_FOLDERS]
      : params.policy.allowedScopes.filter((f) => OKF_FOLDERS.includes(f));

  if (allowedFolders.length === 0) {
    return { snippets: [], loadedNodes: [] };
  }

  const scopes: OkfScope[] = ['private', 'public'];
  const loadedNodes: string[] = [];
  const candidates: IndexCandidate[] = [];
  const seenKeys = new Set<string>();

  // Step 1: Progressive disclosure — read root & folder index.md files first
  for (const scope of scopes) {
    const rootIndexPath = `personal/${scope}/okf/index.md`;
    const rootIndex = await storage.readWorkspaceTextFile(rootIndexPath);
    if (rootIndex !== null) {
      loadedNodes.push(rootIndexPath);
    }

    for (const folder of allowedFolders) {
      const folderIndexPath = `personal/${scope}/okf/${folder}/index.md`;
      const folderIndex = await storage.readWorkspaceTextFile(folderIndexPath);
      if (folderIndex === null) continue;
      loadedNodes.push(folderIndexPath);

      const parsed = parseFolderIndexMarkdown(folderIndex, scope, folder);
      for (const item of parsed) {
        const dedupeKey = `${item.folder}:${item.id}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        item.score = scoreCandidate(item, queryTokens);
        candidates.push(item);
      }
    }
  }

  // Step 2: Rank candidates and keep relevant items (or top items when query has no hits)
  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.relPath.localeCompare(b.relPath);
  });

  const matched = candidates.filter((c) => c.score > 0);
  const selectedPool = matched.length > 0 ? matched : candidates.slice(0, 6);

  // Step 3: Load full markdown nodes within maxChars budget
  const snippets: ContextSnippet[] = [];
  let usedChars = 0;

  for (const candidate of selectedPool) {
    if (usedChars >= maxChars) break;
    const rawContent = await storage.readWorkspaceTextFile(candidate.relPath);
    if (!rawContent) continue;

    const remaining = maxChars - usedChars;
    const content =
      rawContent.length <= remaining
        ? rawContent.trim()
        : `${rawContent.slice(0, Math.max(0, remaining - 3)).trim()}...`;

    if (!content) continue;
    usedChars += content.length;
    loadedNodes.push(candidate.relPath);
    snippets.push({
      path: candidate.relPath,
      title: candidate.title,
      folder: candidate.folder,
      scope: candidate.scope,
      score: candidate.score,
      content,
    });
  }

  return { snippets, loadedNodes };
}

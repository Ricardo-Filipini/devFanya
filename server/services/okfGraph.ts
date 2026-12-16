import type {
  GraphCluster,
  GraphEdge,
  GraphFilterResult,
  GraphNode,
  OkfConcept,
  OkfGraphPayload,
  PersonalSkill,
} from '../../shared/contracts.js';
import { GraphFilterResultSchema } from '../../shared/contracts.js';
import { getActiveApiKey, getRuntimeConfig } from './config.js';
import { normalizeTextForSearch } from './decision.js';
import { harnessStorage } from './harnessStorage.js';
import { modelFactory } from './modelFactory.js';

// ============================================================================
// Constants & Normalization Helpers
// ============================================================================

interface ClusterDefinition {
  id: string;
  label: string;
  folder: string;
  indexPath: string;
}

const CLUSTER_DEFINITIONS: readonly ClusterDefinition[] = [
  {
    id: 'cluster:perfil',
    label: 'Perfil',
    folder: 'perfil',
    indexPath: 'personal/private/okf/perfil/index.md',
  },
  {
    id: 'cluster:rotinas',
    label: 'Rotinas',
    folder: 'rotinas',
    indexPath: 'personal/private/okf/rotinas/index.md',
  },
  {
    id: 'cluster:pessoas',
    label: 'Pessoas',
    folder: 'pessoas',
    indexPath: 'personal/private/okf/pessoas/index.md',
  },
  {
    id: 'cluster:projetos',
    label: 'Projetos',
    folder: 'projetos',
    indexPath: 'personal/private/okf/projetos/index.md',
  },
  {
    id: 'cluster:skills',
    label: 'Regras',
    folder: 'skills',
    indexPath: 'personal/private/skills',
  },
] as const;

const PT_STOPWORDS = new Set([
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

const GENERIC_GRAPH_TERMS = new Set([
  'acao',
  'acoes',
  'agora',
  'ainda',
  'ajuda',
  'ajudar',
  'alvo',
  'apenas',
  'arquivo',
  'arquivos',
  'assistente',
  'base',
  'cada',
  'caso',
  'claro',
  'coisa',
  'coisas',
  'conceito',
  'conceitos',
  'contexto',
  'criar',
  'dado',
  'dados',
  'deve',
  'devem',
  'dia',
  'dias',
  'dizer',
  'entao',
  'evitar',
  'exemplo',
  'fazer',
  'forma',
  'geral',
  'informacao',
  'informacoes',
  'item',
  'itens',
  'lista',
  'manter',
  'memoria',
  'mesmo',
  'modo',
  'nota',
  'notas',
  'novo',
  'nova',
  'nunca',
  'objetivo',
  'onde',
  'outro',
  'outra',
  'outros',
  'outras',
  'padrao',
  'parte',
  'passo',
  'passos',
  'perfil',
  'pessoal',
  'pessoa',
  'pessoas',
  'pode',
  'podem',
  'ponto',
  'pontos',
  'precisa',
  'primeiro',
  'principal',
  'privado',
  'projeto',
  'projetos',
  'quando',
  'regra',
  'regras',
  'registro',
  'registros',
  'resumo',
  'rotina',
  'rotinas',
  'secao',
  'sempre',
  'sendo',
  'sequencia',
  'skill',
  'skills',
  'somente',
  'texto',
  'tipo',
  'toda',
  'todas',
  'todo',
  'todos',
  'tudo',
  'usar',
  'usuario',
  'usuarios',
  'valor',
  'valores',
]);

const GENERIC_ALIAS_TERMS = new Set([
  'grupo',
  'familia',
  'equipe',
  'time',
  'projeto',
  'projetos',
  'iniciativas',
  'retrospectivas',
  'utilitarios',
  'hubs',
  'contato',
  'contatos',
  'pessoa',
  'pessoas',
  'rotina',
  'rotinas',
  'perfil',
  'notas',
  'geral',
]);

const FILTER_COMMAND_STOPWORDS = new Set([
  'abrir',
  'abra',
  'apenas',
  'buscar',
  'busque',
  'cluster',
  'clusters',
  'conceito',
  'conceitos',
  'conectada',
  'conectadas',
  'conectado',
  'conectados',
  'conexao',
  'conexoes',
  'deixar',
  'deixe',
  'destaca',
  'destacar',
  'destaque',
  'esconde',
  'esconder',
  'exceto',
  'exibe',
  'exibir',
  'expande',
  'expandir',
  'filtra',
  'filtrar',
  'filtro',
  'foca',
  'focar',
  'foco',
  'fora',
  'grafo',
  'item',
  'itens',
  'ligada',
  'ligadas',
  'ligado',
  'ligados',
  'limpa',
  'limpar',
  'mapa',
  'menos',
  'mostra',
  'mostrar',
  'mostre',
  'no',
  'nos',
  'oculta',
  'ocultar',
  'oculte',
  'pasta',
  'pastas',
  'recorta',
  'recortar',
  'recorte',
  'relacionada',
  'relacionadas',
  'relacionado',
  'relacionados',
  'remove',
  'remover',
  'remova',
  'so',
  'somente',
  'tira',
  'tirar',
  'tire',
  'tudo',
  'ver',
  'vizinho',
  'vizinhos',
]);

const FOLDER_ALIASES: Record<string, readonly string[]> = {
  perfil: ['perfil', 'identidade', 'biografia', 'bio', 'sobre mim'],
  rotinas: ['rotina', 'rotinas', 'habito', 'habitos', 'dia a dia', 'cadencia'],
  pessoas: ['pessoa', 'pessoas', 'contato', 'contatos', 'gente', 'amigos', 'clientes'],
  projetos: ['projeto', 'projetos', 'iniciativa', 'iniciativas', 'produto', 'produtos'],
  skills: ['regra', 'regras', 'skill', 'skills', 'habilidade', 'habilidades', 'instrucao', 'instrucoes'],
};

const MAX_SHARED_TAG_EDGES_PER_NODE = 3;
const MAX_MENTION_EDGES_PER_SOURCE = 8;
const MAX_SKILL_LINK_EDGES_PER_SKILL = 4;

function normalizePhrase(text: string): string {
  return normalizeTextForSearch(text)
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function toPaddedNormalizedText(text: string): string {
  const norm = normalizePhrase(text);
  return norm ? ` ${norm} ` : ' ';
}

function containsWholePhrase(paddedHaystack: string, normalizedPhrase: string): boolean {
  if (!normalizedPhrase) return false;
  return paddedHaystack.includes(` ${normalizedPhrase} `);
}

function extractStrongTokens(text: string, minLength = 4): string[] {
  const normalized = normalizeTextForSearch(text);
  const rawTokens = normalized.split(/[^a-z0-9]+/);
  const unique = new Set<string>();
  for (const token of rawTokens) {
    if (token.length < minLength) continue;
    if (/^\d+$/.test(token)) continue;
    if (PT_STOPWORDS.has(token) || GENERIC_GRAPH_TERMS.has(token)) continue;
    unique.add(token);
  }
  return [...unique];
}

function firstLineExcerpt(body: string, maxChars = 160): string {
  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*•]\s*/, '').trim())
    .filter((line) => line.length > 0 && !line.startsWith('---'));

  const first = lines[0] ?? '';
  if (first.length <= maxChars) return first;
  return `${first.slice(0, maxChars - 1).trim()}…`;
}

// ============================================================================
// Phone Detection (BR & International -> WhatsApp digits)
// ============================================================================

function normalizePhoneDigits(raw: string, hasExplicitPlus: boolean): string | undefined {
  let digits = raw.replace(/\D/g, '');
  if (!digits) return undefined;

  // Strip Brazilian trunk prefix '0' on 11/12-digit domestic numbers (e.g. 011 99999-8888)
  if (!hasExplicitPlus && digits.startsWith('0') && (digits.length === 11 || digits.length === 12)) {
    digits = digits.slice(1);
  }

  if (hasExplicitPlus) {
    if (digits.length >= 10 && digits.length <= 15) {
      return digits;
    }
    return undefined;
  }

  // 10 or 11 digits without country code -> prefix Brazil country code '55'
  if (digits.length === 10 || digits.length === 11) {
    const ddd = Number(digits.slice(0, 2));
    if (ddd >= 11 && ddd <= 99) {
      return `55${digits}`;
    }
    return undefined;
  }

  // 12 or 13 digits already prefixed with '55'
  if ((digits.length === 12 || digits.length === 13) && digits.startsWith('55')) {
    return digits;
  }

  // International numbers captured from explicit labels / wa.me links
  if (digits.length >= 12 && digits.length <= 15) {
    return digits;
  }

  return undefined;
}

export function extractPhoneDigits(...texts: Array<string | undefined>): string | undefined {
  const combined = texts.filter(Boolean).join('\n');
  if (!combined.trim()) return undefined;

  // Strip non-phone numeric patterns (CNPJ, CPF, ISO dates, CEP) to prevent false positives
  const cleaned = combined
    .replace(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g, ' ')
    .replace(/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g, ' ')
    .replace(/\b\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?\b/g, ' ')
    .replace(/\bCEP[:\s]*\d{5}-?\d{3}\b/gi, ' ');

  // 1. Direct WhatsApp link
  const waMatch = /(?:wa\.me\/|whatsapp\.com\/send\?[^#\s]*phone=)(\+?)(\d{10,15})\b/i.exec(cleaned);
  if (waMatch) {
    const hasPlus = waMatch[1] === '+' || waMatch[2].length >= 12;
    const normalized = normalizePhoneDigits(waMatch[2], hasPlus);
    if (normalized) return normalized;
  }

  // 2. Explicitly labeled phone numbers
  const labeledRegex =
    /(?:telefone|whatsapp|whats|wpp|celular|cel|fone|tel|numero|número)\s*[:=\-]?\s*(\+?\d[\d\s().-]{8,20}\d)/gi;
  let match: RegExpExecArray | null;
  while ((match = labeledRegex.exec(cleaned)) !== null) {
    const raw = match[1].trim();
    const normalized = normalizePhoneDigits(raw, raw.startsWith('+'));
    if (normalized) return normalized;
  }

  // 3. International format with explicit '+'
  const intlRegex = /(\+\d{1,3}[\s.-]?(?:\(\d{1,4}\)|\d{1,4})[\s.-]?\d{3,5}[\s.-]?\d{3,5})\b/g;
  while ((match = intlRegex.exec(cleaned)) !== null) {
    const normalized = normalizePhoneDigits(match[1], true);
    if (normalized) return normalized;
  }

  // 4. Brazilian formatted numbers: (11) 99999-8888, (11) 3333-4444, 11 99999-8888, 55 11 99999-8888
  const brPatterns = [
    /\(\d{2,3}\)[\s.-]?\d{4,5}[\s.-]?\d{4}\b/g,
    /\b(?:55[\s.-]?)?\d{2}[\s.-]9\d{4}[\s.-]?\d{4}\b/g,
    /\b(?:55[\s.-]?)?\d{2}[\s.-]\d{4}[\s.-]\d{4}\b/g,
  ];

  for (const pattern of brPatterns) {
    while ((match = pattern.exec(cleaned)) !== null) {
      const normalized = normalizePhoneDigits(match[0], false);
      if (normalized) return normalized;
    }
  }

  return undefined;
}

// ============================================================================
// Graph Construction
// ============================================================================

function conceptNodeId(concept: Pick<OkfConcept, 'folder' | 'id'>): string {
  return `okf:${concept.folder}:${concept.id}`;
}

function skillNodeId(skill: Pick<PersonalSkill, 'id'>): string {
  return `skill:${skill.id}`;
}

function buildSharedTagEdges(concepts: OkfConcept[]): GraphEdge[] {
  if (concepts.length < 2) return [];

  // Map each concept to normalized tag -> display tag
  const conceptTags = concepts.map((concept) => {
    const map = new Map<string, string>();
    for (const rawTag of concept.tags) {
      const norm = normalizePhrase(rawTag);
      if (norm.length < 2 || PT_STOPWORDS.has(norm)) continue;
      if (!map.has(norm)) {
        map.set(norm, rawTag.trim());
      }
    }
    return {
      nodeId: conceptNodeId(concept),
      tagMap: map,
    };
  });

  // Compute tag document frequency to down-weight overly broad tags
  const docFreq = new Map<string, number>();
  for (const item of conceptTags) {
    for (const normTag of item.tagMap.keys()) {
      docFreq.set(normTag, (docFreq.get(normTag) ?? 0) + 1);
    }
  }

  const maxAllowedFreq = concepts.length >= 6 ? Math.ceil(concepts.length * 0.65) : concepts.length;

  interface CandidateTagPair {
    source: string;
    target: string;
    score: number;
    sharedLabels: string[];
  }

  const candidates: CandidateTagPair[] = [];

  for (let i = 0; i < conceptTags.length; i++) {
    const a = conceptTags[i];
    if (a.tagMap.size === 0) continue;

    for (let j = i + 1; j < conceptTags.length; j++) {
      const b = conceptTags[j];
      if (b.tagMap.size === 0) continue;

      let score = 0;
      const shared: Array<{ label: string; weight: number }> = [];

      for (const [normTag, displayTag] of a.tagMap.entries()) {
        if (!b.tagMap.has(normTag)) continue;
        const freq = docFreq.get(normTag) ?? 2;
        if (freq > maxAllowedFreq) continue;
        // Rarer shared tags carry stronger semantic signal
        const tagWeight = 1 + 1 / Math.max(1, freq - 1);
        score += tagWeight;
        shared.push({ label: displayTag, weight: tagWeight });
      }

      if (shared.length === 0) continue;
      shared.sort((x, y) => y.weight - x.weight || x.label.localeCompare(y.label));

      candidates.push({
        source: a.nodeId,
        target: b.nodeId,
        score,
        sharedLabels: shared.map((s) => s.label),
      });
    }
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.sharedLabels.length !== a.sharedLabels.length) {
      return b.sharedLabels.length - a.sharedLabels.length;
    }
    return `${a.source}:${a.target}`.localeCompare(`${b.source}:${b.target}`);
  });

  const perNodeCount = new Map<string, number>();
  const edges: GraphEdge[] = [];

  for (const pair of candidates) {
    const countA = perNodeCount.get(pair.source) ?? 0;
    const countB = perNodeCount.get(pair.target) ?? 0;
    if (countA >= MAX_SHARED_TAG_EDGES_PER_NODE || countB >= MAX_SHARED_TAG_EDGES_PER_NODE) {
      continue;
    }

    perNodeCount.set(pair.source, countA + 1);
    perNodeCount.set(pair.target, countB + 1);

    const label = pair.sharedLabels
      .slice(0, 2)
      .map((tag) => `#${tag}`)
      .join(', ');

    edges.push({
      id: `edge:shared_tag:${pair.source}<->${pair.target}`,
      source: pair.source,
      target: pair.target,
      relation: 'shared_tag',
      label,
      weight: Number(Math.min(5, pair.score).toFixed(2)),
    });
  }

  return edges;
}

function buildMentionTargets(
  concepts: OkfConcept[],
): Array<{ nodeId: string; title: string; phrases: string[] }> {
  const mentionable = concepts.filter((c) => c.folder === 'pessoas' || c.folder === 'projetos');

  // Track candidate alias frequencies so shortened aliases are only used when unambiguous
  const aliasOwners = new Map<string, Set<string>>();
  const rawEntries = mentionable.map((concept) => {
    const nodeId = conceptNodeId(concept);
    const fullPhrase = normalizePhrase(concept.title);
    const primaryPart = concept.title.split(/[(\-—–/:]/)[0]?.trim() ?? '';
    const primaryPhrase = normalizePhrase(primaryPart);

    const candidateAliases: string[] = [];
    if (primaryPhrase.length >= 4 && primaryPhrase !== fullPhrase && !GENERIC_ALIAS_TERMS.has(primaryPhrase)) {
      candidateAliases.push(primaryPhrase);
    }

    if (concept.folder === 'pessoas') {
      const firstWord = primaryPhrase.split(' ')[0] ?? '';
      if (
        firstWord.length >= 5 &&
        firstWord !== fullPhrase &&
        firstWord !== primaryPhrase &&
        !PT_STOPWORDS.has(firstWord) &&
        !GENERIC_ALIAS_TERMS.has(firstWord)
      ) {
        candidateAliases.push(firstWord);
      }
    }

    for (const alias of candidateAliases) {
      let owners = aliasOwners.get(alias);
      if (!owners) {
        owners = new Set<string>();
        aliasOwners.set(alias, owners);
      }
      owners.add(nodeId);
    }

    return {
      nodeId,
      title: concept.title,
      fullPhrase,
      candidateAliases,
    };
  });

  return rawEntries
    .map((entry) => {
      const phrases: string[] = [];
      if (entry.fullPhrase.length >= 4 && !GENERIC_ALIAS_TERMS.has(entry.fullPhrase)) {
        phrases.push(entry.fullPhrase);
      }
      for (const alias of entry.candidateAliases) {
        if ((aliasOwners.get(alias)?.size ?? 0) === 1) {
          phrases.push(alias);
        }
      }
      return {
        nodeId: entry.nodeId,
        title: entry.title,
        phrases,
      };
    })
    .filter((entry) => entry.phrases.length > 0);
}

function buildMentionEdges(concepts: OkfConcept[]): GraphEdge[] {
  if (concepts.length < 2) return [];

  const targets = buildMentionTargets(concepts);
  if (targets.length === 0) return [];

  const edges: GraphEdge[] = [];

  for (const sourceConcept of concepts) {
    const sourceId = conceptNodeId(sourceConcept);
    const paddedSummary = toPaddedNormalizedText(sourceConcept.summary);
    const paddedBody = toPaddedNormalizedText(sourceConcept.body);

    const hits: Array<{ targetId: string; weight: number }> = [];

    for (const target of targets) {
      if (target.nodeId === sourceId) continue;

      let matchedInSummary = false;
      let matchedInBody = false;

      for (const phrase of target.phrases) {
        if (!matchedInSummary && containsWholePhrase(paddedSummary, phrase)) {
          matchedInSummary = true;
        }
        if (!matchedInBody && containsWholePhrase(paddedBody, phrase)) {
          matchedInBody = true;
        }
        if (matchedInSummary && matchedInBody) break;
      }

      if (matchedInSummary || matchedInBody) {
        hits.push({
          targetId: target.nodeId,
          weight: matchedInSummary ? 2.5 : 2,
        });
      }
    }

    hits.sort((a, b) => b.weight - a.weight || a.targetId.localeCompare(b.targetId));

    for (const hit of hits.slice(0, MAX_MENTION_EDGES_PER_SOURCE)) {
      edges.push({
        id: `edge:mentions:${sourceId}->${hit.targetId}`,
        source: sourceId,
        target: hit.targetId,
        relation: 'mentions',
        label: 'menciona',
        weight: hit.weight,
      });
    }
  }

  return edges;
}

function buildSkillLinkEdges(skills: PersonalSkill[], concepts: OkfConcept[]): GraphEdge[] {
  const eligibleConcepts = concepts.filter(
    (c) => c.folder === 'rotinas' || c.folder === 'projetos' || c.folder === 'perfil',
  );
  if (skills.length === 0 || eligibleConcepts.length === 0) return [];

  const preparedConcepts = eligibleConcepts.map((concept) => {
    const tokenWeights = new Map<string, number>();
    const addTokens = (tokens: string[], weight: number) => {
      for (const t of tokens) {
        tokenWeights.set(t, Math.max(tokenWeights.get(t) ?? 0, weight));
      }
    };

    addTokens(extractStrongTokens(concept.tags.join(' '), 3), 1.8);
    addTokens(extractStrongTokens(concept.title, 4), 1.6);
    addTokens(extractStrongTokens(concept.summary, 4), 1.1);
    addTokens(extractStrongTokens(concept.body, 4), 0.7);

    const paddedFullText = toPaddedNormalizedText(
      [concept.title, concept.tags.join(' '), concept.summary, concept.body].join(' '),
    );

    return {
      nodeId: conceptNodeId(concept),
      tokenWeights,
      paddedFullText,
    };
  });

  const edges: GraphEdge[] = [];

  for (const skill of skills) {
    const sNodeId = skillNodeId(skill);
    const triggerPhrases = skill.triggers
      .map((t) => ({ raw: t.trim(), norm: normalizePhrase(t) }))
      .filter((t) => t.norm.length >= 4 && !GENERIC_GRAPH_TERMS.has(t.norm));

    const skillTokenWeights = new Map<string, number>();
    const addSkillTokens = (tokens: string[], weight: number) => {
      for (const t of tokens) {
        skillTokenWeights.set(t, Math.max(skillTokenWeights.get(t) ?? 0, weight));
      }
    };

    addSkillTokens(extractStrongTokens(skill.triggers.join(' '), 3), 2.0);
    addSkillTokens(extractStrongTokens(skill.name, 4), 1.8);
    addSkillTokens(extractStrongTokens(skill.description, 4), 1.2);
    addSkillTokens(extractStrongTokens(skill.instructions, 4), 0.8);

    const candidates: Array<{
      targetId: string;
      score: number;
      matchedLabels: string[];
    }> = [];

    for (const concept of preparedConcepts) {
      let score = 0;
      let exactTriggerHits = 0;
      const matchedTerms: Array<{ term: string; score: number }> = [];

      for (const trigger of triggerPhrases) {
        if (containsWholePhrase(concept.paddedFullText, trigger.norm)) {
          exactTriggerHits += 1;
          score += 3.0;
          matchedTerms.push({ term: trigger.raw, score: 3.0 });
        }
      }

      let sharedTokenCount = 0;
      for (const [token, sWeight] of skillTokenWeights.entries()) {
        const cWeight = concept.tokenWeights.get(token);
        if (cWeight === undefined) continue;
        sharedTokenCount += 1;
        const pairWeight = (sWeight + cWeight) / 2;
        score += pairWeight;
        if (!matchedTerms.some((m) => normalizePhrase(m.term) === token)) {
          matchedTerms.push({ term: token, score: pairWeight });
        }
      }

      const qualifies = exactTriggerHits > 0 || (sharedTokenCount >= 2 && score >= 3.2);
      if (!qualifies) continue;

      matchedTerms.sort((a, b) => b.score - a.score || a.term.localeCompare(b.term));
      candidates.push({
        targetId: concept.nodeId,
        score,
        matchedLabels: matchedTerms.map((m) => m.term),
      });
    }

    candidates.sort((a, b) => b.score - a.score || a.targetId.localeCompare(b.targetId));

    for (const match of candidates.slice(0, MAX_SKILL_LINK_EDGES_PER_SKILL)) {
      edges.push({
        id: `edge:skill_link:${sNodeId}->${match.targetId}`,
        source: sNodeId,
        target: match.targetId,
        relation: 'skill_link',
        label: match.matchedLabels.slice(0, 2).join(', ') || 'regra',
        weight: Number(Math.min(5, Math.max(1, match.score / 2)).toFixed(2)),
      });
    }
  }

  return edges;
}

export async function buildOkfGraph(): Promise<OkfGraphPayload> {
  const snapshot = await harnessStorage.getPersonalSnapshot();
  const concepts = snapshot.privateConcepts;
  const skills = snapshot.skills;

  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const clusterCounts = new Map<string, number>();

  for (const def of CLUSTER_DEFINITIONS) {
    clusterCounts.set(def.id, 0);
  }

  for (const concept of concepts) {
    const clusterId = `cluster:${concept.folder}`;
    const id = conceptNodeId(concept);
    const phoneDigits = extractPhoneDigits(concept.body, concept.summary);
    const summary = concept.summary.trim() || firstLineExcerpt(concept.body);

    const node: GraphNode = {
      id,
      kind: 'concept',
      clusterId,
      folder: concept.folder,
      title: concept.title,
      summary,
      tags: concept.tags,
      path: concept.path,
      updatedAt: concept.updatedAt,
      ...(phoneDigits ? { phoneDigits } : {}),
    };

    nodes.push(node);
    clusterCounts.set(clusterId, (clusterCounts.get(clusterId) ?? 0) + 1);

    edges.push({
      id: `edge:contains:${clusterId}->${id}`,
      source: clusterId,
      target: id,
      relation: 'contains',
      label: 'contém',
      weight: 1,
    });
  }

  for (const skill of skills) {
    const clusterId = 'cluster:skills';
    const id = skillNodeId(skill);
    const phoneDigits = extractPhoneDigits(skill.instructions, skill.description);
    const summary = skill.description.trim() || firstLineExcerpt(skill.instructions);

    const node: GraphNode = {
      id,
      kind: 'skill',
      clusterId,
      folder: 'skills',
      title: skill.name,
      summary,
      tags: skill.triggers,
      path: skill.path,
      updatedAt: skill.updatedAt,
      ...(phoneDigits ? { phoneDigits } : {}),
    };

    nodes.push(node);
    clusterCounts.set(clusterId, (clusterCounts.get(clusterId) ?? 0) + 1);

    edges.push({
      id: `edge:contains:${clusterId}->${id}`,
      source: clusterId,
      target: id,
      relation: 'contains',
      label: 'contém',
      weight: 1,
    });
  }

  const clusters: GraphCluster[] = CLUSTER_DEFINITIONS.map((def) => ({
    id: def.id,
    label: def.label,
    folder: def.folder,
    nodeCount: clusterCounts.get(def.id) ?? 0,
    indexPath: def.indexPath,
  }));

  edges.push(...buildSharedTagEdges(concepts));
  edges.push(...buildMentionEdges(concepts));
  edges.push(...buildSkillLinkEdges(skills, concepts));

  return {
    clusters,
    nodes,
    edges,
    generatedAt: new Date().toISOString(),
  };
}

// ============================================================================
// Graph Filtering via Natural Language Chat (LLM + Deterministic Fallback)
// ============================================================================

function buildAdjacencyMap(edges: GraphEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.relation === 'contains') continue;
    let fromSet = adjacency.get(edge.source);
    if (!fromSet) {
      fromSet = new Set<string>();
      adjacency.set(edge.source, fromSet);
    }
    fromSet.add(edge.target);

    let toSet = adjacency.get(edge.target);
    if (!toSet) {
      toSet = new Set<string>();
      adjacency.set(edge.target, toSet);
    }
    toSet.add(edge.source);
  }
  return adjacency;
}

function isResetInstruction(normInstruction: string): boolean {
  if (!normInstruction) return true;
  return /^(?:mostrar?\s+tudo|ver\s+tudo|exibir\s+tudo|tudo|todos(?:\s+os\s+nos)?|limpar(?:\s+recorte|\s+filtro)?|sem\s+filtro|reset(?:ar)?)$/.test(
    normInstruction,
  );
}

function isCollapseIntent(normInstruction: string): boolean {
  return /\b(?:recolher|recolhe|agrupar|agrupa|colapsar|colapsa|fechar\s+clusters?|minimizar)\b/.test(
    normInstruction,
  );
}

function detectTargetFolders(normInstruction: string): Set<string> {
  const padded = ` ${normInstruction} `;
  const matched = new Set<string>();
  for (const [folder, aliases] of Object.entries(FOLDER_ALIASES)) {
    if (aliases.some((alias) => padded.includes(` ${alias} `))) {
      matched.add(folder);
    }
  }
  return matched;
}

function extractFilterTopicTokens(normInstruction: string): string[] {
  const folderWords = new Set(
    Object.values(FOLDER_ALIASES).flatMap((aliases) => aliases.flatMap((a) => a.split(' '))),
  );
  const tokens = normInstruction.split(' ').filter((token) => {
    if (token.length < 2) return false;
    if (PT_STOPWORDS.has(token) || FILTER_COMMAND_STOPWORDS.has(token)) return false;
    if (folderWords.has(token)) return false;
    return true;
  });
  return [...new Set(tokens)];
}

function scoreNodeForTokens(node: GraphNode, tokens: string[]): number {
  if (tokens.length === 0) return 0;

  const titleNorm = normalizePhrase(node.title);
  const folderNorm = normalizePhrase(node.folder);
  const summaryNorm = normalizePhrase(node.summary);
  const tagsNorm = node.tags.map((t) => normalizePhrase(t));

  let score = 0;
  for (const token of tokens) {
    if (titleNorm === token || ` ${titleNorm} `.includes(` ${token} `)) {
      score += 5;
    } else if (titleNorm.includes(token)) {
      score += 3;
    }

    if (tagsNorm.some((tag) => tag === token || ` ${tag} `.includes(` ${token} `))) {
      score += 4;
    } else if (tagsNorm.some((tag) => tag.includes(token))) {
      score += 2.5;
    }

    if (` ${summaryNorm} `.includes(` ${token} `)) {
      score += 2;
    } else if (summaryNorm.includes(token)) {
      score += 1;
    }

    if (folderNorm === token) {
      score += 1.5;
    }
  }

  return score;
}

export function deterministicFilterOkfGraph(
  graph: OkfGraphPayload,
  instruction: string,
): GraphFilterResult {
  const norm = normalizePhrase(instruction);
  const allNodeIds = graph.nodes.map((n) => n.id);
  const nonEmptyClusters = graph.clusters.filter((c) => c.nodeCount > 0).map((c) => c.id);

  if (isResetInstruction(norm)) {
    return {
      visibleNodeIds: allNodeIds,
      expandedClusterIds: nonEmptyClusters,
      highlightedNodeIds: [],
      explanation: `Mostrando todos os ${allNodeIds.length} itens do mapa em ${nonEmptyClusters.length} clusters ativos.`,
    };
  }

  if (isCollapseIntent(norm) && !/\b(?:so|apenas|somente|sem|exceto|fora)\b/.test(norm)) {
    return {
      visibleNodeIds: allNodeIds,
      expandedClusterIds: [],
      highlightedNodeIds: [],
      explanation: 'Clusters agrupados na visão macro para facilitar a navegação.',
    };
  }

  const isExclusion =
    /\b(?:recorta\s+fora|recortar\s+fora|remove|remover|remova|esconde|esconder|oculta|ocultar|oculte|tira|tirar|tire|exceto|menos|sem)\b/.test(
      norm,
    );
  const wantsConnected =
    /\b(?:conectado|conectados|conectada|conectadas|ligado|ligados|ligada|ligadas|relacionado|relacionados|relacionada|relacionadas|vizinho|vizinhos|em\s+volta)\b/.test(
      norm,
    );
  const wantsWhatsApp = /\b(?:whatsapp|whats|wpp|telefone|celular|ligar)\b/.test(norm);

  const targetFolders = detectTargetFolders(norm);
  const topicTokens = extractFilterTopicTokens(norm).filter(
    (t) => !(wantsWhatsApp && ['whatsapp', 'whats', 'wpp', 'telefone', 'celular', 'ligar'].includes(t)),
  );
  const adjacency = buildAdjacencyMap(graph.edges);

  // WhatsApp / phone quick filter when no other topic tokens
  if (wantsWhatsApp && topicTokens.length === 0 && !isExclusion) {
    const withPhone = graph.nodes.filter(
      (n) => Boolean(n.phoneDigits) && (targetFolders.size === 0 || targetFolders.has(n.folder)),
    );
    const visibleIds = withPhone.map((n) => n.id);
    const expanded = [...new Set(withPhone.map((n) => n.clusterId))];
    return {
      visibleNodeIds: visibleIds,
      expandedClusterIds: expanded,
      highlightedNodeIds: visibleIds,
      explanation:
        visibleIds.length > 0
          ? `Filtrados ${visibleIds.length} contato(s) com telefone/WhatsApp detectado.`
          : 'Nenhum nó com número de telefone/WhatsApp foi encontrado na memória atual.',
    };
  }

  // Exclusion mode: remove nodes matching folders and/or topic tokens
  if (isExclusion) {
    const excluded = new Set<string>();
    for (const node of graph.nodes) {
      const folderMatch = targetFolders.size > 0 && targetFolders.has(node.folder);
      const tokenMatch = topicTokens.length > 0 && scoreNodeForTokens(node, topicTokens) > 0;

      if (targetFolders.size > 0 && topicTokens.length > 0) {
        if (folderMatch && tokenMatch) excluded.add(node.id);
      } else if (folderMatch || tokenMatch) {
        excluded.add(node.id);
      }
    }

    const keptNodes = graph.nodes.filter((n) => !excluded.has(n.id));
    const visibleIds = keptNodes.map((n) => n.id);
    const expanded = [...new Set(keptNodes.map((n) => n.clusterId))];

    return {
      visibleNodeIds: visibleIds,
      expandedClusterIds: expanded,
      highlightedNodeIds: [],
      explanation:
        excluded.size > 0
          ? `Recorte aplicado: ${excluded.size} item(ns) ocultado(s), mantendo ${visibleIds.length} visível(is) no mapa.`
          : `Nenhum item correspondeu ao critério de exclusão ("${instruction.trim()}"), mantendo todos os ${visibleIds.length} itens visíveis.`,
    };
  }

  // Folder-only filter (e.g. "Só pessoas e projetos", "Expandir rotinas", "Foca no cluster de pessoas")
  if (targetFolders.size > 0 && topicTokens.length === 0) {
    const matchingNodes = graph.nodes.filter((n) => targetFolders.has(n.folder));
    const visibleIds = matchingNodes.map((n) => n.id);
    const expanded = [...targetFolders]
      .map((f) => `cluster:${f}`)
      .filter((cid) => graph.clusters.some((c) => c.id === cid));
    const folderLabels = graph.clusters
      .filter((c) => expanded.includes(c.id))
      .map((c) => c.label)
      .join(', ');

    return {
      visibleNodeIds: visibleIds,
      expandedClusterIds: expanded,
      highlightedNodeIds: visibleIds.slice(0, 8),
      explanation: `Foco aplicado em ${folderLabels || 'clusters selecionados'} (${visibleIds.length} item(ns)).`,
    };
  }

  // Topic-based or hybrid (folder + topic) filter
  const scored = graph.nodes
    .map((node) => ({ node, score: scoreNodeForTokens(node, topicTokens) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.node.title.localeCompare(b.node.title));

  const anchorIds = new Set(scored.map((s) => s.node.id));
  const visibleSet = new Set<string>();

  if (targetFolders.size > 0) {
    // Keep matching nodes inside target folders + neighbors of anchor nodes that live in target folders
    for (const entry of scored) {
      if (targetFolders.has(entry.node.folder)) {
        visibleSet.add(entry.node.id);
      }
      if (wantsConnected || !targetFolders.has(entry.node.folder)) {
        const neighbors = adjacency.get(entry.node.id);
        if (neighbors) {
          for (const neighborId of neighbors) {
            const neighbor = graph.nodes.find((n) => n.id === neighborId);
            if (neighbor && targetFolders.has(neighbor.folder)) {
              visibleSet.add(neighborId);
            }
          }
        }
      }
    }
  } else {
    for (const entry of scored) {
      visibleSet.add(entry.node.id);
      if (wantsConnected) {
        const neighbors = adjacency.get(entry.node.id);
        if (neighbors) {
          for (const neighborId of neighbors) {
            visibleSet.add(neighborId);
          }
        }
      }
    }
  }

  const visibleNodes = graph.nodes.filter((n) => visibleSet.has(n.id));
  const visibleIds = visibleNodes.map((n) => n.id);
  const highlightedIds = scored
    .filter((s) => visibleSet.has(s.node.id))
    .slice(0, 8)
    .map((s) => s.node.id);
  const expanded = [...new Set(visibleNodes.map((n) => n.clusterId))];

  if (visibleIds.length === 0) {
    return {
      visibleNodeIds: [],
      expandedClusterIds: [],
      highlightedNodeIds: [],
      explanation: `Nenhum nó correspondeu ao filtro "${instruction.trim()}". Tente outros termos ou limpe o recorte.`,
    };
  }

  return {
    visibleNodeIds: visibleIds,
    expandedClusterIds: expanded,
    highlightedNodeIds: highlightedIds,
    explanation: wantsConnected
      ? `Mostrando ${visibleIds.length} item(ns) relacionados e conectados ao recorte "${instruction.trim()}".`
      : `Filtrados ${visibleIds.length} item(ns) correspondentes a "${instruction.trim()}".`,
  };
}

function sanitizeFilterResult(
  raw: GraphFilterResult,
  graph: OkfGraphPayload,
  instruction: string,
): GraphFilterResult {
  const validNodeIds = new Set(graph.nodes.map((n) => n.id));
  const validClusterIds = new Set(graph.clusters.map((c) => c.id));
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  const visibleSet = new Set<string>();
  for (const id of raw.visibleNodeIds) {
    if (validNodeIds.has(id)) visibleSet.add(id);
  }

  const highlightedSet = new Set<string>();
  for (const id of raw.highlightedNodeIds) {
    if (validNodeIds.has(id)) {
      highlightedSet.add(id);
      visibleSet.add(id);
    }
  }

  const expandedSet = new Set<string>();
  for (const cid of raw.expandedClusterIds) {
    if (validClusterIds.has(cid)) expandedSet.add(cid);
  }

  // If nodes were selected and the user did not ask to collapse, auto-expand their clusters
  if (visibleSet.size > 0 && expandedSet.size === 0 && !isCollapseIntent(normalizePhrase(instruction))) {
    for (const nodeId of visibleSet) {
      const node = nodeById.get(nodeId);
      if (node && validClusterIds.has(node.clusterId)) {
        expandedSet.add(node.clusterId);
      }
    }
  }

  const visibleNodeIds = [...visibleSet];
  const expandedClusterIds = [...expandedSet];
  const highlightedNodeIds = [...highlightedSet];
  const explanation =
    raw.explanation.trim() ||
    (visibleNodeIds.length > 0
      ? `Recorte aplicado com ${visibleNodeIds.length} item(ns) visível(is).`
      : 'Nenhum item permaneceu visível após o recorte.');

  return GraphFilterResultSchema.parse({
    visibleNodeIds,
    expandedClusterIds,
    highlightedNodeIds,
    explanation,
  });
}

function buildCompactGraphPrompt(graph: OkfGraphPayload, instruction: string): string {
  const clusterLines = graph.clusters.map(
    (c) => `- ${c.id} | label="${c.label}" | folder="${c.folder}" | count=${c.nodeCount}`,
  );

  const nodeLines = graph.nodes.map((n) => {
    const tagsPart = n.tags.slice(0, 6).join(', ');
    const summaryPart = n.summary.replace(/\s+/g, ' ').slice(0, 140);
    const phonePart = n.phoneDigits ? ' | hasWhatsApp=true' : '';
    return `- ${n.id} | cluster=${n.clusterId} | folder=${n.folder} | title="${n.title}" | tags=[${tagsPart}]${phonePart} | summary="${summaryPart}"`;
  });

  const semanticEdges = graph.edges
    .filter((e) => e.relation !== 'contains')
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 120)
    .map((e) => `- ${e.source} -> ${e.target} (${e.relation}: ${e.label})`);

  return [
    'CLUSTERS DISPONÍVEIS:',
    ...clusterLines,
    '',
    'NÓS DO GRAFO:',
    ...nodeLines,
    '',
    'CONEXÕES ENTRE NÓS:',
    ...(semanticEdges.length > 0 ? semanticEdges : ['- (nenhuma conexão direta ainda)']),
    '',
    `COMANDO DO USUÁRIO: "${instruction.trim()}"`,
  ].join('\n');
}

export async function filterOkfGraphByChat(instruction: string): Promise<GraphFilterResult> {
  const graph = await buildOkfGraph();

  if (graph.nodes.length === 0) {
    return {
      visibleNodeIds: [],
      expandedClusterIds: [],
      highlightedNodeIds: [],
      explanation:
        'Sua memória ainda não possui conceitos ou regras mapeados. Importe dados ou adicione itens na Memória Privada para explorar o grafo.',
    };
  }

  const trimmed = instruction.trim();
  const norm = normalizePhrase(trimmed);

  // Instant deterministic path for empty / reset instructions
  if (isResetInstruction(norm)) {
    return deterministicFilterOkfGraph(graph, trimmed);
  }

  const runtimeConfig = await getRuntimeConfig();
  const hasApiKey = Boolean(getActiveApiKey(runtimeConfig));

  if (!hasApiKey) {
    return deterministicFilterOkfGraph(graph, trimmed);
  }

  try {
    const llmResult = await modelFactory.generateStructuredObject({
      role: 'fast',
      schema: GraphFilterResultSchema,
      temperature: 0.1,
      system: [
        'Você interpreta comandos em linguagem natural para filtrar, recortar e focar um grafo de memória pessoal (OKF).',
        'Regras obrigatórias:',
        '1. Use EXCLUSIVAMENTE IDs exatos listados em CLUSTERS DISPONÍVEIS (para expandedClusterIds) e NÓS DO GRAFO (para visibleNodeIds e highlightedNodeIds). Nunca invente IDs.',
        '2. Para comandos de inclusão ("Mostra só projetos e pessoas ligadas a vendas"), coloque em visibleNodeIds apenas os nós relevantes e expanda os clusters deles em expandedClusterIds.',
        '3. Para comandos de exclusão ("Recorta fora tudo sobre finanças"), coloque em visibleNodeIds todos os nós que DEVEM PERMANECER visíveis (excluindo os removidos).',
        '4. Para comandos de conexão ("Mostra tudo conectado ao projeto X"), inclua o nó central em highlightedNodeIds e todos os vizinhos conectados em visibleNodeIds.',
        '5. Para foco em um cluster ("Foca no cluster de pessoas" ou "Expandir rotinas"), inclua os nós desse cluster em visibleNodeIds e o ID do cluster em expandedClusterIds.',
        '6. Escreva "explanation" em português (PT-BR) claro, direto e conciso (1 frase) explicando o recorte aplicado.',
      ].join('\n'),
      prompt: buildCompactGraphPrompt(graph, trimmed),
    });

    return sanitizeFilterResult(llmResult, graph, trimmed);
  } catch {
    // Graceful deterministic fallback if the provider call fails
    return deterministicFilterOkfGraph(graph, trimmed);
  }
}

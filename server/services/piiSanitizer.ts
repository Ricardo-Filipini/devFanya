import { diffWordsWithSpace } from 'diff';
import type { RedactionEntry } from '../../shared/contracts.js';

export interface PiiSanitizationResult {
  sanitizedText: string;
  redactions: RedactionEntry[];
}

export interface TextDiffChange {
  value: string;
  added?: boolean;
  removed?: boolean;
}

interface PiiRule {
  type: string;
  singularLabel: string;
  pluralLabel: string;
  placeholder: string;
  patterns: RegExp[];
}

const PII_RULES: readonly PiiRule[] = [
  {
    type: 'email',
    singularLabel: 'e-mail removido',
    pluralLabel: 'e-mails removidos',
    placeholder: '[e-mail removido]',
    patterns: [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  },
  {
    type: 'url',
    singularLabel: 'link privado removido',
    pluralLabel: 'links privados removidos',
    placeholder: '[link removido]',
    patterns: [
      /\bhttps?:\/\/[^\s<>()[\]"']+/gi,
      /\bwww\.[A-Za-z0-9.-]+\.[A-Za-z]{2,}[^\s<>()[\]"']*/gi,
    ],
  },
  {
    type: 'cnpj',
    singularLabel: 'CNPJ removido',
    pluralLabel: 'CNPJs removidos',
    placeholder: '[CNPJ removido]',
    patterns: [/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b/g],
  },
  {
    type: 'cpf',
    singularLabel: 'CPF removido',
    pluralLabel: 'CPFs removidos',
    placeholder: '[CPF removido]',
    patterns: [/\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g],
  },
  {
    type: 'money',
    singularLabel: 'valor financeiro removido',
    pluralLabel: 'valores financeiros removidos',
    placeholder: '[valor removido]',
    patterns: [
      /R\$\s*\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?(?:\s*(?:mil|milh(?:ão|ões)|k|M))?/gi,
      /R\$\s*\d+(?:[.,]\d{1,2})?(?:\s*(?:mil|milh(?:ão|ões)|k|M))?/gi,
      /(?:US\$|USD|EUR|€|\$)\s*\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?(?:\s*(?:mil|k|M))?\b/gi,
      /\b\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?\s+reais\b/gi,
    ],
  },
  {
    type: 'bank_account',
    singularLabel: 'conta bancária removida',
    pluralLabel: 'contas bancárias removidas',
    placeholder: '[conta bancária removida]',
    patterns: [
      /ag[êe]ncia[:\s]*[\d.-]+\s*(?:[,;/]|\s+)*conta(?:\s+corrente|\s+poupan[çc]a)?[:\s]*[\d.-]+/gi,
    ],
  },
  {
    type: 'card_number',
    singularLabel: 'número de cartão removido',
    pluralLabel: 'números de cartão removidos',
    placeholder: '[cartão removido]',
    patterns: [/\b(?:\d{4}[-\s]?){3}\d{4}\b/g],
  },
  {
    type: 'phone',
    singularLabel: 'telefone removido',
    pluralLabel: 'telefones removidos',
    placeholder: '[telefone removido]',
    patterns: [
      /(?:\+\d{1,3}[\s.-]?)(?:\(\d{2,3}\)|\d{2,3})[\s.-]?\d{4,5}[\s.-]\d{4}\b/g,
      /\(\d{2,3}\)[\s.-]?\d{4,5}[\s.-]\d{4}\b/g,
      /\b\d{2}\s+9\d{4}[\s.-]?\d{4}\b/g,
    ],
  },
  {
    type: 'address',
    singularLabel: 'endereço removido',
    pluralLabel: 'endereços removidos',
    placeholder: '[endereço removido]',
    patterns: [
      /\b(?:Rua|Av\.?|Avenida|Alameda|Travessa|Praça|Estrada|Rodovia)\s+[A-ZÀ-Úa-zà-ú0-9][A-ZÀ-Úa-zà-ú0-9\s.'-]{2,60},\s*(?:n[º°.]?\s*)?\d{1,5}(?:\s*[-,]\s*(?:apto?\.?|bloco|sala|conj\.?|andar|casa|bairro|CEP)?\s*[A-ZÀ-Úa-zà-ú0-9\s.'-]{1,40}){0,3}/gi,
      /\bCEP[:\s]*\d{5}-?\d{3}\b/gi,
    ],
  },
];

function formatLabel(rule: PiiRule, count: number): string {
  return count === 1 ? rule.singularLabel : rule.pluralLabel;
}

export function sanitizePii(input: string): PiiSanitizationResult {
  let sanitizedText = input;
  const redactions: RedactionEntry[] = [];

  for (const rule of PII_RULES) {
    let count = 0;

    for (const pattern of rule.patterns) {
      // Clone regex to reset lastIndex safely across concurrent calls
      const regex = new RegExp(pattern.source, pattern.flags);
      sanitizedText = sanitizedText.replace(regex, (match) => {
        // Avoid double-redacting already inserted placeholders
        if (match === rule.placeholder) return match;
        count += 1;
        return rule.placeholder;
      });
    }

    if (count > 0) {
      redactions.push({
        type: rule.type,
        label: formatLabel(rule, count),
        count,
      });
    }
  }

  return {
    sanitizedText,
    redactions,
  };
}

export function mergeRedactions(
  first: RedactionEntry[],
  second: RedactionEntry[],
): RedactionEntry[] {
  const byType = new Map<string, RedactionEntry>();

  for (const entry of [...first, ...second]) {
    if (entry.count <= 0) continue;
    const existing = byType.get(entry.type);
    if (!existing) {
      byType.set(entry.type, { ...entry });
    } else {
      const nextCount = existing.count + entry.count;
      const rule = PII_RULES.find((r) => r.type === entry.type);
      byType.set(entry.type, {
        type: entry.type,
        count: nextCount,
        label: rule ? formatLabel(rule, nextCount) : entry.label,
      });
    }
  }

  return [...byType.values()];
}

export function computeTextDiff(original: string, sanitized: string): TextDiffChange[] {
  const rawChanges = diffWordsWithSpace(original, sanitized);
  return rawChanges.map((part) => {
    const change: TextDiffChange = { value: part.value };
    if (part.added) change.added = true;
    if (part.removed) change.removed = true;
    return change;
  });
}

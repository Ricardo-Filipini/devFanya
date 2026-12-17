import { unzipSync } from 'fflate';

const MAX_FINANCIAL_MARKDOWN_CHARS = 30_000;
const MAX_XLSX_REPRESENTATIVE_ROWS = 120;
const MAX_OFX_RECENT_TRANSACTIONS = 100;

const XML_ENTITY_MAP: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

function decodeXmlEntities(input: string): string {
  return input
    .replace(/_x000D_/gi, '\n')
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      if (entity.startsWith('#')) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return XML_ENTITY_MAP[entity.toLowerCase()] ?? match;
    });
}

function normalizeForMatch(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function formatBrl(value: number, currency = 'BRL'): string {
  if (!Number.isFinite(value)) return '-';
  const prefix = currency === 'BRL' ? 'R$' : currency;
  const absFormatted = Math.abs(value).toLocaleString('pt-BR', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return value < 0 ? `-${prefix} ${absFormatted}` : `${prefix} ${absFormatted}`;
}

function sanitizeMarkdownCell(text: string, maxLen = 90): string {
  const compact = text.replace(/\r?\n+/g, ' ').replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3)).trim()}...`;
}

// ============================================================================
// XLSX Parser (zero new deps — uses fflate.unzipSync)
// ============================================================================

interface ParsedWorksheet {
  name: string;
  path: string;
  rows: string[][];
}

function findZipEntry(files: Record<string, Uint8Array>, targetPath: string): Uint8Array | undefined {
  const normalizedTarget = targetPath.replace(/^\/+/, '').toLowerCase();
  for (const [key, value] of Object.entries(files)) {
    if (key.replace(/^\/+/, '').toLowerCase() === normalizedTarget) {
      return value;
    }
  }
  return undefined;
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function extractInlineTextFromXml(fragment: string): string {
  const withoutPhonetic = fragment.replace(/<rPh\b[^>]*>[\s\S]*?<\/rPh>/gi, '');
  const parts: string[] = [];
  const tRe = /<t(?:\s[^>]*)?\/>|<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/gi;
  let match: RegExpExecArray | null;
  while ((match = tRe.exec(withoutPhonetic)) !== null) {
    if (match[1] !== undefined) {
      parts.push(decodeXmlEntities(match[1]));
    }
  }
  return parts.join('');
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si(?:\s[^>]*)?\/>|<si(?:\s[^>]*)?>([\s\S]*?)<\/si>/gi;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    const body = match[1];
    if (body === undefined) {
      strings.push('');
      continue;
    }
    strings.push(extractInlineTextFromXml(body));
  }
  return strings;
}

function extractXmlAttr(attrText: string, attrName: string): string | undefined {
  const escapedName = attrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escapedName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = re.exec(attrText);
  if (!match) return undefined;
  return decodeXmlEntities(match[1] ?? match[2] ?? '');
}

function normalizeWorksheetTarget(target: string): string {
  const cleaned = target.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (cleaned.startsWith('../')) {
    return cleaned.replace(/^(\.\.\/)+/, '');
  }
  if (cleaned.toLowerCase().startsWith('xl/')) {
    return cleaned;
  }
  return `xl/${cleaned}`;
}

function naturalSheetSort(a: string, b: string): number {
  const numA = /(\d+)\.xml$/i.exec(a);
  const numB = /(\d+)\.xml$/i.exec(b);
  if (numA && numB) {
    return Number.parseInt(numA[1], 10) - Number.parseInt(numB[1], 10);
  }
  return a.localeCompare(b);
}

function resolveOrderedSheets(
  files: Record<string, Uint8Array>,
): Array<{ name: string; path: string }> {
  const relsBytes = findZipEntry(files, 'xl/_rels/workbook.xml.rels');
  const workbookBytes = findZipEntry(files, 'xl/workbook.xml');

  const rIdToPath = new Map<string, string>();
  if (relsBytes) {
    const relsXml = decodeUtf8(relsBytes);
    const relRe = /<Relationship\b([^>]*?)\/?>(?:<\/Relationship>)?/gi;
    let match: RegExpExecArray | null;
    while ((match = relRe.exec(relsXml)) !== null) {
      const attrs = match[1];
      const id = extractXmlAttr(attrs, 'Id');
      const target = extractXmlAttr(attrs, 'Target');
      if (id && target && /sheet/i.test(target)) {
        rIdToPath.set(id, normalizeWorksheetTarget(target));
      }
    }
  }

  const ordered: Array<{ name: string; path: string }> = [];
  const seenPaths = new Set<string>();

  if (workbookBytes) {
    const workbookXml = decodeUtf8(workbookBytes);
    const sheetRe = /<sheet\b([^>]*?)\/?>(?:<\/sheet>)?/gi;
    let match: RegExpExecArray | null;
    while ((match = sheetRe.exec(workbookXml)) !== null) {
      const attrs = match[1];
      const name = (extractXmlAttr(attrs, 'name') || '').trim();
      const rId = extractXmlAttr(attrs, 'r:id') || extractXmlAttr(attrs, 'id');
      const targetPath = rId ? rIdToPath.get(rId) : undefined;
      if (targetPath && findZipEntry(files, targetPath)) {
        const lower = targetPath.toLowerCase();
        if (!seenPaths.has(lower)) {
          seenPaths.add(lower);
          ordered.push({
            name: name || `Aba ${ordered.length + 1}`,
            path: targetPath,
          });
        }
      }
    }
  }

  // Fallback for any worksheet files not referenced in workbook.xml
  const extraSheetPaths = Object.keys(files)
    .filter((p) => /^\/?xl\/worksheets\/sheet[^/]*\.xml$/i.test(p))
    .sort(naturalSheetSort);

  for (const sheetPath of extraSheetPaths) {
    const normalized = sheetPath.replace(/^\/+/, '');
    if (!seenPaths.has(normalized.toLowerCase())) {
      seenPaths.add(normalized.toLowerCase());
      ordered.push({
        name: `Aba ${ordered.length + 1}`,
        path: normalized,
      });
    }
  }

  return ordered;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      index = index * 26 + (code - 64);
    }
  }
  return Math.max(0, index - 1);
}

function cleanNumericString(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^-?\d+\.\d*(?:000000|999999)\d+$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) {
      return Number(num.toFixed(6)).toString();
    }
  }
  return trimmed;
}

function parseWorksheetRows(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/gi;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowBody = rowMatch[1];
    const cells: string[] = [];
    let nextCol = 0;

    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gi;
    let cellMatch: RegExpExecArray | null;

    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = cellMatch[1];
      const cellBody = cellMatch[2] ?? '';

      const ref = extractXmlAttr(attrs, 'r');
      const colMatch = ref ? /^([A-Z]+)\d+$/i.exec(ref.trim()) : null;
      const colIdx = colMatch ? columnLettersToIndex(colMatch[1].toUpperCase()) : nextCol;
      nextCol = colIdx + 1;

      if (colIdx > 60) continue; // Guard against malformed huge column offsets

      const cellType = (extractXmlAttr(attrs, 't') || '').trim();
      let value = '';

      if (cellType === 'inlineStr') {
        const isMatch = /<is\b[^>]*>([\s\S]*?)<\/is>/i.exec(cellBody);
        value = extractInlineTextFromXml(isMatch ? isMatch[1] : cellBody);
      } else {
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/i.exec(cellBody);
        const rawV = vMatch ? decodeXmlEntities(vMatch[1]).trim() : '';

        if (cellType === 's') {
          const idx = Number.parseInt(rawV, 10);
          value = Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : '';
        } else if (cellType === 'b') {
          value = rawV === '1' ? 'Sim' : rawV === '0' ? 'Não' : rawV;
        } else {
          value = cleanNumericString(rawV);
        }
      }

      const trimmedVal = value.trim();
      if (trimmedVal) {
        while (cells.length <= colIdx) {
          cells.push('');
        }
        cells[colIdx] = trimmedVal;
      }
    }

    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
  }

  return rows;
}

const B3_DETECTION_TERMS = [
  'produto',
  'instituicao',
  'codigo de negociacao',
  'posicao',
  'quantidade',
  'valor atualizado',
  'fii',
  'tesouro direto',
  'renda fixa',
  'movimentacao',
  'negociacao',
  'area do investidor',
] as const;

function detectIsB3Workbook(sheets: ParsedWorksheet[]): boolean {
  const sampleChunks: string[] = [];
  for (const sheet of sheets) {
    sampleChunks.push(sheet.name);
    for (const row of sheet.rows.slice(0, 12)) {
      sampleChunks.push(row.join(' '));
    }
  }
  const corpus = normalizeForMatch(sampleChunks.join(' | '));
  let hits = 0;
  for (const term of B3_DETECTION_TERMS) {
    if (corpus.includes(term)) {
      hits += 1;
    }
  }
  return (
    hits >= 3 ||
    corpus.includes('codigo de negociacao') ||
    corpus.includes('area do investidor') ||
    (corpus.includes('tesouro direto') && corpus.includes('valor atualizado'))
  );
}

function findHeaderRowIndex(rows: string[][]): number {
  const limit = Math.min(rows.length, 6);
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < limit; i++) {
    const nonEmpty = rows[i].filter((c) => c.trim().length > 0);
    if (nonEmpty.length < 2) continue;

    const norm = normalizeForMatch(nonEmpty.join(' '));
    let score = nonEmpty.length;
    if (/produto|instituicao|codigo|ativo|quantidade|valor|data|tipo|descricao|categoria/.test(norm)) {
      score += 8;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  return bestIdx;
}

function collectB3Highlights(sheets: ParsedWorksheet[]): {
  institutions: string[];
  assets: string[];
} {
  const institutions = new Set<string>();
  const assets = new Set<string>();

  for (const sheet of sheets) {
    if (sheet.rows.length < 2) continue;
    const headerIdx = findHeaderRowIndex(sheet.rows);
    const headers = sheet.rows[headerIdx].map(normalizeForMatch);

    const instCol = headers.findIndex((h) => h.includes('instituicao') || h.includes('corretora'));
    const codeCol = headers.findIndex(
      (h) => h.includes('codigo de negociacao') || h === 'codigo' || h === 'ticker',
    );
    const prodCol = headers.findIndex(
      (h) => h.includes('produto') || h.includes('ativo') || h.includes('titulo'),
    );

    for (const row of sheet.rows.slice(headerIdx + 1)) {
      if (instCol >= 0 && row[instCol] && institutions.size < 20) {
        const inst = sanitizeMarkdownCell(row[instCol], 60);
        if (inst && !/^(total|subtotal|-)$/i.test(inst)) {
          institutions.add(inst);
        }
      }
      const ticker = codeCol >= 0 ? sanitizeMarkdownCell(row[codeCol] ?? '', 30) : '';
      const prod = prodCol >= 0 ? sanitizeMarkdownCell(row[prodCol] ?? '', 65) : '';
      const label = ticker && prod && ticker !== prod ? `${ticker} (${prod})` : ticker || prod;
      if (label && assets.size < 30 && !/^(total|subtotal|-)$/i.test(label)) {
        assets.add(label);
      }
    }
  }

  return {
    institutions: [...institutions],
    assets: [...assets],
  };
}

export function parseXlsxFinancialBuffer(buffer: Uint8Array, filename: string): string {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(buffer);
  } catch {
    throw new Error(
      `O arquivo "${filename}" não é uma planilha XLSX válida ou está corrompido.`,
    );
  }

  const sharedStringsBytes = findZipEntry(files, 'xl/sharedStrings.xml');
  const sharedStrings = sharedStringsBytes ? parseSharedStrings(decodeUtf8(sharedStringsBytes)) : [];

  const orderedDefs = resolveOrderedSheets(files);
  const parsedSheets: ParsedWorksheet[] = [];

  for (const def of orderedDefs) {
    const sheetBytes = findZipEntry(files, def.path);
    if (!sheetBytes) continue;
    const rows = parseWorksheetRows(decodeUtf8(sheetBytes), sharedStrings);
    if (rows.length > 0) {
      parsedSheets.push({
        name: def.name,
        path: def.path,
        rows,
      });
    }
  }

  if (parsedSheets.length === 0) {
    return '';
  }

  const isB3 = detectIsB3Workbook(parsedSheets);
  const highlights = collectB3Highlights(parsedSheets);
  const totalDataRows = parsedSheets.reduce((acc, s) => acc + Math.max(0, s.rows.length - 1), 0);

  const lines: string[] = [
    `# Dossiê Financeiro (Planilha XLSX) — ${filename}`,
    '',
    '> **CONTEXTO ESTRITAMENTE PRIVADO — Finanças & Investimentos**',
    '> Documento pessoal importado exclusivamente para sua memória privada. Nunca exponha saldos, quantidades, instituições ou posições em perfis públicos.',
    '',
    '## Resumo da Planilha',
    `- **Arquivo:** ${filename}`,
    `- **Formato detectado:** ${isB3 ? 'Planilha B3 (Área do Investidor)' : 'Planilha Financeira (.xlsx)'}`,
    `- **Abas com dados (${parsedSheets.length}):** ${parsedSheets.map((s) => s.name).join(', ')}`,
    `- **Linhas de dados lidas:** ${totalDataRows}`,
  ];

  if (highlights.institutions.length > 0) {
    lines.push(
      `- **Principais instituições / corretoras (${highlights.institutions.length}):** ${highlights.institutions.slice(0, 12).join(', ')}`,
    );
  }

  if (highlights.assets.length > 0) {
    lines.push(
      `- **Principais ativos / produtos (${highlights.assets.length}):** ${highlights.assets.slice(0, 18).join(', ')}`,
    );
  }

  let output = `${lines.join('\n')}\n\n`;
  let remainingRowBudget = MAX_XLSX_REPRESENTATIVE_ROWS;

  for (let sIdx = 0; sIdx < parsedSheets.length; sIdx++) {
    if (remainingRowBudget <= 0 || output.length >= MAX_FINANCIAL_MARKDOWN_CHARS - 300) {
      break;
    }

    const sheet = parsedSheets[sIdx];
    const sheetsLeft = parsedSheets.length - sIdx;
    const headerIdx = findHeaderRowIndex(sheet.rows);
    const headerRow = sheet.rows[headerIdx] ?? [];
    const dataRows = sheet.rows.slice(headerIdx + 1);
    const colCount = Math.max(
      headerRow.length,
      ...dataRows.slice(0, 20).map((r) => r.length),
      1,
    );

    const headers = Array.from({ length: colCount }, (_, idx) => {
      const label = sanitizeMarkdownCell(headerRow[idx] ?? '', 45);
      return label || `Coluna ${idx + 1}`;
    });

    const sheetSectionLines: string[] = [
      `## Aba: ${sheet.name}`,
      `- **Cabeçalhos:** ${headers.join(' | ')}`,
      `- **Registros na aba:** ${dataRows.length}`,
      '',
    ];

    if (headerIdx > 0) {
      const preHeaders = sheet.rows
        .slice(0, headerIdx)
        .map((r) => r.filter(Boolean).join(' — '))
        .filter(Boolean);
      if (preHeaders.length > 0) {
        sheetSectionLines.push(`_Metadados da aba:_ ${preHeaders.join(' · ')}`, '');
      }
    }

    if (dataRows.length > 0) {
      const fairShare = Math.max(8, Math.ceil(remainingRowBudget / sheetsLeft));
      const rowsToInclude = Math.min(dataRows.length, fairShare, remainingRowBudget);

      sheetSectionLines.push(`| ${headers.join(' | ')} |`);
      sheetSectionLines.push(`| ${headers.map(() => '---').join(' | ')} |`);

      let addedForSheet = 0;
      for (const row of dataRows.slice(0, rowsToInclude)) {
        const formattedCells = Array.from({ length: colCount }, (_, idx) => {
          const val = sanitizeMarkdownCell(row[idx] ?? '', 75);
          return val || '-';
        });
        const rowLine = `| ${formattedCells.join(' | ')} |`;
        if (
          output.length + sheetSectionLines.join('\n').length + rowLine.length + 120 >
          MAX_FINANCIAL_MARKDOWN_CHARS
        ) {
          break;
        }
        sheetSectionLines.push(rowLine);
        addedForSheet += 1;
      }

      remainingRowBudget -= addedForSheet;

      if (dataRows.length > addedForSheet) {
        sheetSectionLines.push(
          '',
          `_(Mostrando ${addedForSheet} de ${dataRows.length} linhas desta aba dentro do limite de resumo.)_`,
        );
      }
    }

    const sectionBlock = `${sheetSectionLines.join('\n')}\n\n`;
    if (output.length + sectionBlock.length > MAX_FINANCIAL_MARKDOWN_CHARS) {
      const remaining = MAX_FINANCIAL_MARKDOWN_CHARS - output.length - 80;
      if (remaining > 200) {
        output += `${sectionBlock.slice(0, remaining).trimEnd()}\n\n… _(conteúdo truncado em ~${MAX_FINANCIAL_MARKDOWN_CHARS} caracteres)_\n`;
      }
      break;
    }

    output += sectionBlock;
  }

  return output.trimEnd() + '\n';
}

// ============================================================================
// OFX Parser (UTF-8 + Latin-1/Windows-1252 auto-detection, masked ACCTID)
// ============================================================================

interface OfxTransaction {
  type: string;
  dateRaw: string;
  dateFormatted: string;
  amount: number;
  name: string;
  memo: string;
}

function decodeOfxText(buffer: Uint8Array): string {
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const needsLatin1 =
    /CHARSET\s*:\s*(?:1252|WINDOWS-1252|ISO-8859-1)/i.test(utf8) ||
    /ENCODING\s*:\s*(?:USASCII|ISO-8859-1|1252)/i.test(utf8) ||
    utf8.includes('\uFFFD');

  if (needsLatin1) {
    return new TextDecoder('iso-8859-1', { fatal: false }).decode(buffer);
  }
  return utf8;
}

function extractOfxTag(block: string, tagName: string): string {
  const xmlRe = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const xmlMatch = xmlRe.exec(block);
  if (xmlMatch) {
    return decodeXmlEntities(xmlMatch[1]).replace(/\s+/g, ' ').trim();
  }

  const sgmlRe = new RegExp(`<${tagName}>([^<\\r\\n]+)`, 'i');
  const sgmlMatch = sgmlRe.exec(block);
  if (sgmlMatch) {
    return decodeXmlEntities(sgmlMatch[1]).replace(/\s+/g, ' ').trim();
  }

  return '';
}

function maskAccountId(rawAcctId: string): string {
  const clean = rawAcctId.trim();
  if (!clean) return 'não informada';
  const last4 = clean.length <= 4 ? clean : clean.slice(-4);
  return `••••${last4}`;
}

function formatOfxDate(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 8) {
    return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)}`;
  }
  return raw.trim() || '-';
}

function parseOfxNumber(raw: string): number {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return Number.NaN;
  // Support occasional Brazilian comma decimal if no dot is present
  const normalized =
    cleaned.includes(',') && !cleaned.includes('.')
      ? cleaned.replace(',', '.')
      : cleaned.replace(/,/g, '');
  return Number.parseFloat(normalized);
}

export function parseOfxBuffer(buffer: Uint8Array, filename: string): string {
  const rawText = decodeOfxText(buffer).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!rawText.trim()) {
    return '';
  }

  const looksLikeOfx = /<OFX\b|OFXHEADER:|<STMTTRN>|<ACCTID>|<BALAMT>/i.test(rawText);
  if (!looksLikeOfx) {
    return '';
  }

  const org = extractOfxTag(rawText, 'ORG');
  const bankId = extractOfxTag(rawText, 'BANKID');
  const acctIdRaw = extractOfxTag(rawText, 'ACCTID');
  const acctMasked = maskAccountId(acctIdRaw);
  const acctType = extractOfxTag(rawText, 'ACCTTYPE');
  const curDef = extractOfxTag(rawText, 'CURDEF') || 'BRL';
  const dtStartRaw = extractOfxTag(rawText, 'DTSTART');
  const dtEndRaw = extractOfxTag(rawText, 'DTEND');
  const balAmtRaw = extractOfxTag(rawText, 'BALAMT');
  const balAmt = parseOfxNumber(balAmtRaw);

  const transactions: OfxTransaction[] = [];
  const trnRe = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>|<\/BANKTRANLIST>|<LEDGERBAL>|<AVAILBAL>|$))/gi;
  let trnMatch: RegExpExecArray | null;

  while ((trnMatch = trnRe.exec(rawText)) !== null) {
    const block = trnMatch[1];
    const type = extractOfxTag(block, 'TRNTYPE') || 'OTHER';
    const dateRaw = extractOfxTag(block, 'DTPOSTED');
    const amtRaw = extractOfxTag(block, 'TRNAMT');
    const name = extractOfxTag(block, 'NAME');
    const memo = extractOfxTag(block, 'MEMO');
    const amount = parseOfxNumber(amtRaw);

    if (!Number.isFinite(amount) && !name && !memo) {
      continue;
    }

    transactions.push({
      type,
      dateRaw,
      dateFormatted: formatOfxDate(dateRaw),
      amount: Number.isFinite(amount) ? amount : 0,
      name,
      memo,
    });
  }

  if (transactions.length === 0 && !org && !acctIdRaw && !Number.isFinite(balAmt)) {
    return '';
  }

  let totalInflows = 0;
  let totalOutflows = 0;
  const merchantStats = new Map<string, { label: string; count: number; totalAbs: number; net: number }>();

  for (const tx of transactions) {
    if (tx.amount >= 0) {
      totalInflows += tx.amount;
    } else {
      totalOutflows += Math.abs(tx.amount);
    }

    const rawLabel = tx.name || tx.memo || tx.type;
    const cleanLabel = sanitizeMarkdownCell(rawLabel, 60);
    if (cleanLabel) {
      const key = normalizeForMatch(cleanLabel).replace(/\d+/g, '').trim() || normalizeForMatch(cleanLabel);
      const existing = merchantStats.get(key);
      if (existing) {
        existing.count += 1;
        existing.totalAbs += Math.abs(tx.amount);
        existing.net += tx.amount;
      } else {
        merchantStats.set(key, {
          label: cleanLabel,
          count: 1,
          totalAbs: Math.abs(tx.amount),
          net: tx.amount,
        });
      }
    }
  }

  const topRecurring = [...merchantStats.values()]
    .sort((a, b) => b.count - a.count || b.totalAbs - a.totalAbs)
    .slice(0, 12);

  const sortedRecent = [...transactions].sort((a, b) => {
    const da = a.dateRaw.replace(/\D/g, '').slice(0, 14);
    const db = b.dateRaw.replace(/\D/g, '').slice(0, 14);
    return db.localeCompare(da);
  });

  const lines: string[] = [
    `# Extrato Bancário OFX — ${filename}`,
    '',
    '> **CONTEXTO ESTRITAMENTE PRIVADO — Finanças & Investimentos**',
    '> Extrato bancário importado exclusivamente para sua memória privada. Nunca exponha saldos, contas ou transações em perfis públicos.',
    '',
    '## Dados da Conta e Período',
    `- **Instituição (ORG):** ${org || 'Não informada'}`,
    ...(bankId ? [`- **Código do Banco (BANKID):** ${bankId}`] : []),
    `- **Conta (ACCTID mascarado):** ${acctMasked}${acctType ? ` (${acctType})` : ''}`,
    ...(dtStartRaw || dtEndRaw
      ? [`- **Período:** ${formatOfxDate(dtStartRaw)} até ${formatOfxDate(dtEndRaw)}`]
      : []),
    ...(Number.isFinite(balAmt)
      ? [`- **Saldo informado (BALAMT):** ${formatBrl(balAmt, curDef)}`]
      : []),
    `- **Transações no extrato:** ${transactions.length}`,
    `- **Total de entradas:** ${formatBrl(totalInflows, curDef)}`,
    `- **Total de saídas:** ${formatBrl(-totalOutflows, curDef)}`,
    `- **Fluxo líquido no período:** ${formatBrl(totalInflows - totalOutflows, curDef)}`,
    '',
  ];

  if (topRecurring.length > 0) {
    lines.push('## Principais Destinatários / Estabelecimentos Recorrentes');
    for (const item of topRecurring) {
      lines.push(
        `- **${item.label}** — ${item.count}x · líquido ${formatBrl(item.net, curDef)}`,
      );
    }
    lines.push('');
  }

  if (sortedRecent.length > 0) {
    lines.push('## Transações Recentes');
    lines.push('| Data | Tipo | Descrição | Valor |');
    lines.push('| --- | --- | --- | --- |');

    const headerLen = lines.join('\n').length;
    let currentLen = headerLen;
    let addedTx = 0;

    for (const tx of sortedRecent.slice(0, MAX_OFX_RECENT_TRANSACTIONS)) {
      const descParts = [tx.name, tx.memo && tx.memo !== tx.name ? tx.memo : ''].filter(Boolean);
      const desc = sanitizeMarkdownCell(descParts.join(' — ') || tx.type, 80);
      const rowLine = `| ${tx.dateFormatted} | ${sanitizeMarkdownCell(tx.type, 20)} | ${desc} | ${formatBrl(tx.amount, curDef)} |`;
      if (currentLen + rowLine.length + 120 > MAX_FINANCIAL_MARKDOWN_CHARS) {
        break;
      }
      lines.push(rowLine);
      currentLen += rowLine.length + 1;
      addedTx += 1;
    }

    if (sortedRecent.length > addedTx) {
      lines.push(
        '',
        `_(Mostrando ${addedTx} de ${sortedRecent.length} transações dentro do limite de resumo.)_`,
      );
    }
  }

  return lines.join('\n').trimEnd() + '\n';
}

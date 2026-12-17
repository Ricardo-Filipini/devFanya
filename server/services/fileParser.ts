import { randomUUID } from 'node:crypto';
import { extractText, getDocumentProxy } from 'unpdf';
import type { UploadRecord } from '../../shared/contracts.js';
import { parseOfxBuffer, parseXlsxFinancialBuffer } from './financialParsers.js';

export const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB
export const DEFAULT_SAMPLING_BUDGET_CHARS = 45_000;

export type DetectedFileKind =
  | 'whatsapp'
  | 'pdf'
  | 'markdown'
  | 'csv'
  | 'ai-chat-export'
  | 'b3-xlsx'
  | 'bank-ofx'
  | 'text';

export interface IncomingFileInput {
  filename: string;
  mimeType: string;
  sizeBytes: number;
  buffer: Uint8Array;
}

export interface WhatsAppMessage {
  timestamp: string;
  sender: string;
  text: string;
  index: number;
}

export interface ParsedSourceFile {
  record: UploadRecord;
  detectedKind: DetectedFileKind;
  rawText: string;
  messages: WhatsAppMessage[];
  warnings: string[];
}

export interface ParticipantStat {
  name: string;
  count: number;
}

export interface ParseBatchStats {
  totalFiles: number;
  totalMessages: number;
  totalChars: number;
  sampledChars: number;
  topParticipants: ParticipantStat[];
  warnings: string[];
}

export interface ParseBatchResult {
  files: ParsedSourceFile[];
  uploads: UploadRecord[];
  stats: ParseBatchStats;
  sampledText: string;
}

// ============================================================================
// Text Cleaning & WhatsApp Parsing
// ============================================================================

const INVISIBLE_CHARS_RE = /[\uFEFF\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const NARROW_SPACE_RE = /[\u202F\u00A0]/g;

export function cleanTextInvisibleChars(input: string): string {
  return input
    .replace(INVISIBLE_CHARS_RE, '')
    .replace(NARROW_SPACE_RE, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

// Supports iOS & Android, PT-BR & EN, 12h & 24h:
// [14/03/2026, 08:15:12] Mariana Costa: Olá
// [3/14/26, 8:15:12 PM] John: Hi
// 14/03/2026 08:15 - Mariana Costa: Olá
// 14/03/2026, 8:15 a.m. - Mariana Costa: Olá
// 2026-03-14, 08:15:00 - Mariana Costa: Olá
const WA_BRACKET_RE =
  /^\[(\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:[ap]\.?m\.?))?)\]\s+(.+)$/i;

const WA_DASH_RE =
  /^(\d{1,4}[/.-]\d{1,2}[/.-]\d{2,4},?\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:[ap]\.?m\.?))?)\s*[-–—]\s*(.+)$/i;

const MEDIA_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^<m[ií]dia oculta>$/i,
  /^<media omitted>$/i,
  /^arquivo de m[ií]dia oculto$/i,
  /^imagem ocultada$/i,
  /^[aá]udio ocultado$/i,
  /^v[ií]deo ocultado$/i,
  /^figurinha omitida$/i,
  /^documento omitido$/i,
  /^gif omitido$/i,
  /^cart[aã]o de contato omitido$/i,
  /^image omitted$/i,
  /^audio omitted$/i,
  /^video omitted$/i,
  /^sticker omitted$/i,
  /^document omitted$/i,
  /^gif omitted$/i,
  /^contact card omitted$/i,
  /^this message was deleted\.?$/i,
  /^you deleted this message\.?$/i,
  /^mensagem apagada\.?$/i,
  /^voc[eê] apagou esta mensagem\.?$/i,
  /^null$/i,
  /\(arquivo anexado\)$/i,
  /\(file attached\)$/i,
];

const SYSTEM_NOTICE_PATTERNS: readonly RegExp[] = [
  /criptografia de ponta a ponta/i,
  /end-to-end encrypted/i,
  /c[oó]digo de seguran[cç]a.*mudou/i,
  /security code.*changed/i,
  /criou o grupo/i,
  /created group/i,
  /adicionou .+ ao grupo/i,
  /voc[eê] foi adicionado/i,
  /mudou o assunto/i,
  /changed the subject/i,
  /mudou a imagem deste grupo/i,
  /changed this group's icon/i,
  /saiu$/i,
  /left$/i,
  /entrou usando o link de convite/i,
  /joined using this group's invite link/i,
  /mensagens tempor[aá]rias/i,
  /disappearing messages/i,
  /chamada de voz perdida/i,
  /chamada de v[ií]deo perdida/i,
  /missed voice call/i,
  /missed video call/i,
];

function isMediaOrNoiseMessage(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  return MEDIA_PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function isSystemNotice(content: string): boolean {
  return SYSTEM_NOTICE_PATTERNS.some((pattern) => pattern.test(content));
}

function parseWhatsAppLine(line: string): { timestamp: string; rest: string } | null {
  const bracketMatch = WA_BRACKET_RE.exec(line);
  if (bracketMatch) {
    return { timestamp: bracketMatch[1].trim(), rest: bracketMatch[2] };
  }
  const dashMatch = WA_DASH_RE.exec(line);
  if (dashMatch) {
    return { timestamp: dashMatch[1].trim(), rest: dashMatch[2] };
  }
  return null;
}

function splitSenderAndText(rest: string): { sender: string; text: string } | null {
  const colonIdx = rest.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 80) return null;
  const sender = rest.slice(0, colonIdx).trim();
  const text = rest.slice(colonIdx + 1).trim();
  if (!sender || sender.includes('http://') || sender.includes('https://')) {
    return null;
  }
  return { sender, text };
}

export interface WhatsAppParseResult {
  isWhatsApp: boolean;
  matchRatio: number;
  messages: WhatsAppMessage[];
  formattedText: string;
}

export function parseWhatsAppText(rawInput: string): WhatsAppParseResult {
  const cleaned = cleanTextInvisibleChars(rawInput);
  const lines = cleaned.split('\n');
  const nonEmptyLines = lines.filter((l) => l.trim().length > 0);

  if (nonEmptyLines.length === 0) {
    return { isWhatsApp: false, matchRatio: 0, messages: [], formattedText: '' };
  }

  let matchedHeaderLines = 0;
  for (const line of nonEmptyLines) {
    if (parseWhatsAppLine(line.trim())) {
      matchedHeaderLines += 1;
    }
  }

  const matchRatio = matchedHeaderLines / nonEmptyLines.length;
  // Require at least 20% of non-empty lines (and at least 2 matched headers) to qualify as WhatsApp export
  if (matchRatio < 0.2 || matchedHeaderLines < 2) {
    return {
      isWhatsApp: false,
      matchRatio,
      messages: [],
      formattedText: cleaned.trim(),
    };
  }

  const messages: WhatsAppMessage[] = [];
  let current: WhatsAppMessage | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const header = trimmed ? parseWhatsAppLine(trimmed) : null;

    if (header) {
      if (current && !isMediaOrNoiseMessage(current.text)) {
        messages.push(current);
      }
      current = null;

      const split = splitSenderAndText(header.rest);
      if (!split) {
        // Timestamped system notice without sender
        continue;
      }
      if (isSystemNotice(header.rest) || isSystemNotice(split.text)) {
        continue;
      }

      current = {
        timestamp: header.timestamp,
        sender: split.sender,
        text: split.text,
        index: messages.length,
      };
    } else if (current) {
      if (trimmed.length > 0) {
        current.text = current.text ? `${current.text}\n${trimmed}` : trimmed;
      }
    }
  }

  if (current && !isMediaOrNoiseMessage(current.text)) {
    messages.push(current);
  }

  // Re-index cleanly after filtering
  const filtered = messages
    .filter((m) => !isMediaOrNoiseMessage(m.text))
    .map((m, idx) => ({ ...m, index: idx }));

  if (filtered.length === 0) {
    return {
      isWhatsApp: false,
      matchRatio,
      messages: [],
      formattedText: cleaned.trim(),
    };
  }

  const formattedText = filtered
    .map((m) => `[${m.timestamp}] ${m.sender}: ${m.text}`)
    .join('\n');

  return {
    isWhatsApp: true,
    matchRatio,
    messages: filtered,
    formattedText,
  };
}

// ============================================================================
// ChatGPT & Claude conversations.json Parsing
// ============================================================================

interface ExtractedAiTurn {
  speaker: 'Usuário' | 'Assistente';
  text: string;
}

interface ExtractedAiConversation {
  provider: 'ChatGPT' | 'Claude';
  title: string;
  timestampMs: number;
  dateLabel?: string;
  turns: ExtractedAiTurn[];
}

export interface AiChatExportParseResult {
  isAiChatExport: boolean;
  provider?: 'ChatGPT' | 'Claude';
  conversationCount: number;
  formattedText: string;
  warnings: string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatDateStamp(ms: number): string | undefined {
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  try {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return undefined;
    return d.toISOString().slice(0, 10);
  } catch {
    return undefined;
  }
}

function extractChatGptContentText(content: unknown): string {
  if (!isPlainRecord(content)) return '';

  const parts = content.parts;
  if (Array.isArray(parts)) {
    const chunks: string[] = [];
    for (const part of parts) {
      if (typeof part === 'string') {
        const trimmed = part.trim();
        if (trimmed) chunks.push(trimmed);
      } else if (isPlainRecord(part) && typeof part.text === 'string') {
        const trimmed = part.text.trim();
        if (trimmed) chunks.push(trimmed);
      }
    }
    if (chunks.length > 0) {
      return chunks.join('\n').trim();
    }
  }

  if (typeof content.text === 'string' && content.text.trim()) {
    return content.text.trim();
  }

  return '';
}

function extractChatGptConversation(raw: Record<string, unknown>): ExtractedAiConversation | null {
  const mapping = raw.mapping;
  if (!isPlainRecord(mapping)) return null;

  const nodesById = mapping;
  const orderedNodes: Record<string, unknown>[] = [];

  const currentNodeId = typeof raw.current_node === 'string' ? raw.current_node : null;
  if (currentNodeId && isPlainRecord(nodesById[currentNodeId])) {
    const visited = new Set<string>();
    let cursor: string | null = currentNodeId;
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const node: unknown = nodesById[cursor];
      if (!isPlainRecord(node)) break;
      orderedNodes.push(node);
      cursor = typeof node.parent === 'string' ? node.parent : null;
    }
    orderedNodes.reverse();
  }

  if (orderedNodes.length === 0) {
    const allNodes = Object.values(nodesById).filter(isPlainRecord);
    allNodes.sort((a, b) => {
      const msgA = isPlainRecord(a.message) ? a.message : null;
      const msgB = isPlainRecord(b.message) ? b.message : null;
      const tA = typeof msgA?.create_time === 'number' ? msgA.create_time : 0;
      const tB = typeof msgB?.create_time === 'number' ? msgB.create_time : 0;
      return tA - tB;
    });
    orderedNodes.push(...allNodes);
  }

  const turns: ExtractedAiTurn[] = [];
  for (const node of orderedNodes) {
    const message = node.message;
    if (!isPlainRecord(message)) continue;

    const author = isPlainRecord(message.author) ? message.author : null;
    const role = typeof author?.role === 'string' ? author.role.toLowerCase() : '';
    if (role !== 'user' && role !== 'assistant') continue;

    const text = cleanTextInvisibleChars(extractChatGptContentText(message.content)).trim();
    if (!text) continue;

    turns.push({
      speaker: role === 'user' ? 'Usuário' : 'Assistente',
      text,
    });
  }

  if (turns.length === 0) return null;

  const updateSec = typeof raw.update_time === 'number' ? raw.update_time : 0;
  const createSec = typeof raw.create_time === 'number' ? raw.create_time : 0;
  const bestSec = updateSec || createSec;
  const timestampMs = bestSec > 0 ? (bestSec > 1e12 ? bestSec : bestSec * 1000) : 0;
  const title =
    typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : 'Conversa sem título';

  return {
    provider: 'ChatGPT',
    title,
    timestampMs,
    dateLabel: formatDateStamp(timestampMs),
    turns,
  };
}

function extractClaudeMessageText(msg: Record<string, unknown>): string {
  if (typeof msg.text === 'string' && msg.text.trim()) {
    return msg.text.trim();
  }

  if (Array.isArray(msg.content)) {
    const chunks: string[] = [];
    for (const block of msg.content) {
      if (typeof block === 'string' && block.trim()) {
        chunks.push(block.trim());
      } else if (isPlainRecord(block) && typeof block.text === 'string' && block.text.trim()) {
        chunks.push(block.text.trim());
      }
    }
    if (chunks.length > 0) {
      return chunks.join('\n').trim();
    }
  }

  return '';
}

function extractClaudeConversation(raw: Record<string, unknown>): ExtractedAiConversation | null {
  const chatMessages = raw.chat_messages;
  if (!Array.isArray(chatMessages)) return null;

  const turns: ExtractedAiTurn[] = [];
  for (const item of chatMessages) {
    if (!isPlainRecord(item)) continue;
    const sender = typeof item.sender === 'string' ? item.sender.toLowerCase() : '';
    if (sender !== 'human' && sender !== 'user' && sender !== 'assistant') continue;

    const text = cleanTextInvisibleChars(extractClaudeMessageText(item)).trim();
    if (!text) continue;

    turns.push({
      speaker: sender === 'assistant' ? 'Assistente' : 'Usuário',
      text,
    });
  }

  if (turns.length === 0) return null;

  const rawDate =
    (typeof raw.updated_at === 'string' && raw.updated_at) ||
    (typeof raw.created_at === 'string' && raw.created_at) ||
    '';
  const parsedMs = rawDate ? Date.parse(rawDate) : 0;
  const timestampMs = Number.isFinite(parsedMs) && parsedMs > 0 ? parsedMs : 0;
  const title =
    (typeof raw.name === 'string' && raw.name.trim()) ||
    (typeof raw.title === 'string' && raw.title.trim()) ||
    'Conversa sem título';

  return {
    provider: 'Claude',
    title,
    timestampMs,
    dateLabel: formatDateStamp(timestampMs),
    turns,
  };
}

function truncateAiTurnText(text: string, maxChars: number): string {
  const compact = text.replace(/\n{3,}/g, '\n\n').trim();
  if (compact.length <= maxChars) return compact;
  return `${compact.slice(0, Math.max(0, maxChars - 3)).trim()}...`;
}

export function parseAiChatExportJson(
  rawInput: string,
  budgetChars = DEFAULT_SAMPLING_BUDGET_CHARS,
): AiChatExportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return {
      isAiChatExport: false,
      conversationCount: 0,
      formattedText: '',
      warnings: [],
    };
  }

  const list: unknown[] | null = Array.isArray(parsed)
    ? parsed
    : isPlainRecord(parsed) && Array.isArray(parsed.conversations)
      ? parsed.conversations
      : null;

  if (!list || list.length === 0) {
    return {
      isAiChatExport: false,
      conversationCount: 0,
      formattedText: '',
      warnings: [],
    };
  }

  const conversations: ExtractedAiConversation[] = [];
  let chatGptHits = 0;
  let claudeHits = 0;

  for (const entry of list) {
    if (!isPlainRecord(entry)) continue;

    if (isPlainRecord(entry.mapping)) {
      const conv = extractChatGptConversation(entry);
      if (conv) {
        conversations.push(conv);
        chatGptHits += 1;
      }
      continue;
    }

    if (Array.isArray(entry.chat_messages)) {
      const conv = extractClaudeConversation(entry);
      if (conv) {
        conversations.push(conv);
        claudeHits += 1;
      }
    }
  }

  if (conversations.length === 0) {
    return {
      isAiChatExport: false,
      conversationCount: 0,
      formattedText: '',
      warnings: [],
    };
  }

  // Prioritize most recent conversations first
  conversations.sort((a, b) => b.timestampMs - a.timestampMs);

  const blocks: string[] = [];
  let usedChars = 0;
  let includedCount = 0;

  for (const conv of conversations) {
    if (usedChars >= budgetChars) break;

    const header = conv.dateLabel
      ? `[${conv.provider}] ${conv.title} (${conv.dateLabel})`
      : `[${conv.provider}] ${conv.title}`;

    const turnLines: string[] = [];
    // Keep up to the most informative/recent 16 turns per conversation so multiple recent chats fit
    const turnsSlice = conv.turns.length > 16 ? conv.turns.slice(-16) : conv.turns;
    for (const turn of turnsSlice) {
      const maxTurnChars = turn.speaker === 'Usuário' ? 650 : 500;
      turnLines.push(`${turn.speaker}: ${truncateAiTurnText(turn.text, maxTurnChars)}`);
    }

    const block = `${header}\n${turnLines.join('\n')}`;
    const remaining = budgetChars - usedChars;

    if (block.length <= remaining) {
      blocks.push(block);
      usedChars += block.length + 2;
      includedCount += 1;
    } else if (remaining > 280) {
      blocks.push(`${block.slice(0, remaining - 4).trim()}...`);
      usedChars = budgetChars;
      includedCount += 1;
      break;
    } else {
      break;
    }
  }

  const provider: 'ChatGPT' | 'Claude' = chatGptHits >= claudeHits ? 'ChatGPT' : 'Claude';
  const warnings: string[] = [];
  if (includedCount < conversations.length) {
    warnings.push(
      `Export do ${provider} com ${conversations.length} conversas: priorizamos as ${includedCount} conversas mais recentes dentro do orçamento de análise.`,
    );
  }

  return {
    isAiChatExport: true,
    provider,
    conversationCount: conversations.length,
    formattedText: blocks.join('\n\n').slice(0, budgetChars),
    warnings,
  };
}

// ============================================================================
// PDF & Generic File Extraction
// ============================================================================

function getExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  return idx >= 0 ? filename.slice(idx).toLowerCase() : '';
}

async function extractPdfText(
  filename: string,
  buffer: Uint8Array,
): Promise<{ text: string; warnings: string[] }> {
  const warnings: string[] = [];
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | null = null;

  try {
    pdf = await getDocumentProxy(new Uint8Array(buffer));
    const extracted = await extractText(pdf, { mergePages: true });
    const text = cleanTextInvisibleChars(
      Array.isArray(extracted.text) ? extracted.text.join('\n\n') : extracted.text,
    ).trim();

    if (text.replace(/\s+/g, '').length < 20) {
      warnings.push(
        `O PDF "${filename}" parece ser escaneado (somente imagem) e retornou texto vazio. Envie uma versão com texto selecionável ou adicione o conteúdo na entrevista.`,
      );
    }

    return { text, warnings };
  } catch (err) {
    const detail = err instanceof Error ? err.message : 'erro desconhecido';
    warnings.push(`Não foi possível extrair texto do PDF "${filename}" (${detail}).`);
    return { text: '', warnings };
  } finally {
    const disposable = pdf as { destroy?: () => Promise<void> | void } | null;
    if (disposable && typeof disposable.destroy === 'function') {
      try {
        await disposable.destroy();
      } catch {
        // ignore cleanup failure
      }
    }
  }
}

export async function parseSingleFile(input: IncomingFileInput): Promise<ParsedSourceFile> {
  const warnings: string[] = [];

  if (input.sizeBytes > MAX_FILE_SIZE_BYTES) {
    throw new Error(
      `O arquivo "${input.filename}" excede o limite de 25 MB (${(input.sizeBytes / (1024 * 1024)).toFixed(1)} MB).`,
    );
  }

  const ext = getExtension(input.filename);
  const isPdf = ext === '.pdf' || input.mimeType === 'application/pdf';
  const isXlsx =
    ext === '.xlsx' ||
    input.mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const isOfx =
    ext === '.ofx' ||
    input.mimeType === 'application/x-ofx' ||
    input.mimeType === 'application/ofx';

  let detectedKind: DetectedFileKind = 'text';
  let rawText = '';
  let messages: WhatsAppMessage[] = [];

  if (isPdf) {
    detectedKind = 'pdf';
    const pdfRes = await extractPdfText(input.filename, input.buffer);
    rawText = pdfRes.text;
    warnings.push(...pdfRes.warnings);
  } else if (isXlsx) {
    detectedKind = 'b3-xlsx';
    try {
      rawText = parseXlsxFinancialBuffer(input.buffer, input.filename);
      if (!rawText.trim()) {
        warnings.push(
          `A planilha "${input.filename}" está vazia ou não possui células com dados legíveis.`,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'erro desconhecido';
      warnings.push(detail);
      rawText = '';
    }
  } else if (isOfx) {
    detectedKind = 'bank-ofx';
    try {
      rawText = parseOfxBuffer(input.buffer, input.filename);
      if (!rawText.trim()) {
        warnings.push(
          `O extrato OFX "${input.filename}" está vazio ou não contém transações bancárias reconhecíveis.`,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'erro desconhecido';
      warnings.push(`Não foi possível ler o extrato OFX "${input.filename}" (${detail}).`);
      rawText = '';
    }
  } else {
    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(input.buffer);
    const cleaned = cleanTextInvisibleChars(decoded);

    if (ext === '.json' || input.mimeType === 'application/json' || input.mimeType === 'text/json') {
      const aiExport = parseAiChatExportJson(cleaned, DEFAULT_SAMPLING_BUDGET_CHARS);
      if (aiExport.isAiChatExport) {
        detectedKind = 'ai-chat-export';
        rawText = aiExport.formattedText;
        warnings.push(...aiExport.warnings);
      } else {
        detectedKind = 'text';
        rawText = cleaned.trim();
      }
    } else if (ext === '.md' || ext === '.markdown') {
      detectedKind = 'markdown';
      rawText = cleaned.trim();
    } else if (ext === '.csv') {
      detectedKind = 'csv';
      rawText = cleaned.trim();
    } else {
      const wa = parseWhatsAppText(cleaned);
      if (wa.isWhatsApp) {
        detectedKind = 'whatsapp';
        messages = wa.messages;
        rawText = wa.formattedText;
      } else {
        detectedKind = 'text';
        rawText = cleaned.trim();
      }
    }
  }

  const record: UploadRecord = {
    id: randomUUID(),
    filename: input.filename,
    mimeType: input.mimeType || 'text/plain',
    sizeBytes: input.sizeBytes,
    charCount: rawText.length,
    detectedKind,
    uploadedAt: new Date().toISOString(),
  };

  return {
    record,
    detectedKind,
    rawText,
    messages,
    warnings,
  };
}

// ============================================================================
// Deterministic Stratified Sampling (Budgeted)
// ============================================================================

const SIGNAL_KEYWORDS_RE =
  /\b(projeto|cliente|reuni[aã]o|prazo|entrega|rotina|semana|relat[oó]rio|or[cç]amento|proposta|follow[- ]?up|meta|prioridade|urgente|equipe|time|tarefa|agenda|financeiro|fatura|contrato|feedback|prefiro|odeio|sempre|toda\s+(?:segunda|ter[cç]a|quarta|quinta|sexta|semana)|planilha|processo|app|sistema)\b/gi;

function scoreMessageSignal(msg: WhatsAppMessage): number {
  let score = 0;
  const len = msg.text.length;
  if (len >= 35) score += 2;
  if (len >= 100) score += 3;
  if (len >= 220) score += 2;
  if (len < 12) score -= 2;

  const keywordMatches = msg.text.match(SIGNAL_KEYWORDS_RE);
  if (keywordMatches) {
    score += Math.min(keywordMatches.length * 3, 12);
  }

  if (msg.text.includes('\n')) score += 2;
  if (/\d/.test(msg.text)) score += 1;
  if (/[?:]/.test(msg.text)) score += 1;

  return score;
}

function sampleWhatsAppMessages(messages: WhatsAppMessage[], budgetChars: number): string {
  const formatMsg = (m: WhatsAppMessage) => `[${m.timestamp}] ${m.sender}: ${m.text}`;
  const full = messages.map(formatMsg).join('\n');
  if (full.length <= budgetChars) return full;

  const selectedIndices = new Set<number>();
  let usedChars = 0;

  // 1. Reserve ~45% of budget for the most recent messages (recency priority)
  const recentBudget = Math.floor(budgetChars * 0.45);
  for (let i = messages.length - 1; i >= 0; i--) {
    const lineLen = formatMsg(messages[i]).length + 1;
    if (usedChars + lineLen > recentBudget && selectedIndices.size > 0) {
      break;
    }
    selectedIndices.add(i);
    usedChars += lineLen;
  }

  // 2. Divide remaining earlier history into deterministic windows of 5 messages,
  //    rank windows by signal density + participant diversity, and fill remaining budget.
  const earliestRecent =
    selectedIndices.size > 0 ? Math.min(...selectedIndices) : messages.length;
  const windowSize = 5;
  const windows: Array<{ start: number; end: number; score: number }> = [];

  for (let start = 0; start < earliestRecent; start += windowSize) {
    const end = Math.min(start + windowSize, earliestRecent);
    const slice = messages.slice(start, end);
    const senders = new Set(slice.map((m) => m.sender));
    let score = senders.size > 1 ? 3 : 0;
    for (const m of slice) {
      score += scoreMessageSignal(m);
    }
    // Slight deterministic tie-breaker favoring slightly newer windows
    score += (start / Math.max(earliestRecent, 1)) * 0.5;
    windows.push({ start, end, score });
  }

  windows.sort((a, b) => b.score - a.score || b.start - a.start);

  for (const w of windows) {
    if (usedChars >= budgetChars) break;
    for (let i = w.start; i < w.end; i++) {
      if (selectedIndices.has(i)) continue;
      const lineLen = formatMsg(messages[i]).length + 1;
      if (usedChars + lineLen > budgetChars) break;
      selectedIndices.add(i);
      usedChars += lineLen;
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b);
  const lines: string[] = [];
  let prevIdx = -1;

  for (const idx of ordered) {
    if (prevIdx !== -1 && idx - prevIdx > 1) {
      lines.push(`[... ${idx - prevIdx - 1} mensagens omitidas na amostragem ...]`);
    }
    lines.push(formatMsg(messages[idx]));
    prevIdx = idx;
  }

  return lines.join('\n').slice(0, budgetChars);
}

function sampleGenericText(text: string, budgetChars: number): string {
  if (text.length <= budgetChars) return text;
  if (budgetChars <= 400) return text.slice(0, budgetChars);

  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  if (paragraphs.length <= 3) {
    const headLen = Math.floor(budgetChars * 0.6);
    const tailLen = budgetChars - headLen - 40;
    return `${text.slice(0, headLen)}\n\n[... trecho omitido ...]\n\n${text.slice(-Math.max(tailLen, 0))}`;
  }

  // Keep first paragraph, last paragraph, and highest-signal middle paragraphs
  const selected = new Set<number>([0, paragraphs.length - 1]);
  let used = paragraphs[0].length + paragraphs[paragraphs.length - 1].length + 4;

  const middleScored = paragraphs
    .slice(1, -1)
    .map((p, idx) => {
      const matches = p.match(SIGNAL_KEYWORDS_RE);
      const score = (matches ? matches.length * 4 : 0) + Math.min(p.length / 80, 6);
      return { index: idx + 1, score, length: p.length };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);

  for (const item of middleScored) {
    if (used + item.length + 2 > budgetChars) continue;
    selected.add(item.index);
    used += item.length + 2;
  }

  const ordered = [...selected].sort((a, b) => a - b);
  const parts: string[] = [];
  let prev = -1;
  for (const idx of ordered) {
    if (prev !== -1 && idx - prev > 1) {
      parts.push('[... trecho omitido na amostragem ...]');
    }
    parts.push(paragraphs[idx]);
    prev = idx;
  }

  return parts.join('\n\n').slice(0, budgetChars);
}

export function buildSampledCorpus(
  files: ParsedSourceFile[],
  budgetChars = DEFAULT_SAMPLING_BUDGET_CHARS,
): string {
  const nonEmpty = files.filter((f) => f.rawText.trim().length > 0);
  if (nonEmpty.length === 0) return '';

  // Distribute budget fairly: smaller files take only what they need, surplus goes to larger files
  const budgets = new Map<ParsedSourceFile, number>();
  let remainingBudget = budgetChars;
  let remainingFiles = [...nonEmpty].sort((a, b) => a.rawText.length - b.rawText.length);

  while (remainingFiles.length > 0) {
    const fairShare = Math.floor(remainingBudget / remainingFiles.length);
    const smallest = remainingFiles[0];
    if (smallest.rawText.length <= fairShare) {
      budgets.set(smallest, smallest.rawText.length);
      remainingBudget -= smallest.rawText.length;
      remainingFiles = remainingFiles.slice(1);
    } else {
      for (const f of remainingFiles) {
        budgets.set(f, fairShare);
      }
      break;
    }
  }

  const sections = nonEmpty.map((file) => {
    const fileBudget = Math.max(budgets.get(file) ?? 2000, 1000);
    const body =
      file.detectedKind === 'whatsapp' && file.messages.length > 0
        ? sampleWhatsAppMessages(file.messages, fileBudget)
        : sampleGenericText(file.rawText, fileBudget);

    return `=== ARQUIVO: ${file.record.filename} (tipo: ${file.detectedKind}) ===\n${body}`;
  });

  return sections.join('\n\n').slice(0, budgetChars + nonEmpty.length * 120);
}

export async function parseUploadedFiles(
  inputs: IncomingFileInput[],
  budgetChars = DEFAULT_SAMPLING_BUDGET_CHARS,
): Promise<ParseBatchResult> {
  const parsedFiles: ParsedSourceFile[] = [];
  const warnings: string[] = [];

  for (const input of inputs) {
    const parsed = await parseSingleFile(input);
    parsedFiles.push(parsed);
    warnings.push(...parsed.warnings);
  }

  const participantCounts = new Map<string, number>();
  let totalMessages = 0;
  let totalChars = 0;

  for (const file of parsedFiles) {
    totalChars += file.rawText.length;
    totalMessages += file.messages.length;
    for (const msg of file.messages) {
      participantCounts.set(msg.sender, (participantCounts.get(msg.sender) ?? 0) + 1);
    }
  }

  const topParticipants: ParticipantStat[] = [...participantCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, 8);

  const sampledText = buildSampledCorpus(parsedFiles, budgetChars);

  if (totalChars > budgetChars) {
    warnings.push(
      `Conteúdo extenso (${totalChars.toLocaleString('pt-BR')} caracteres). Aplicamos amostragem estratificada determinística priorizando mensagens recentes e trechos de maior sinal.`,
    );
  }

  return {
    files: parsedFiles,
    uploads: parsedFiles.map((f) => f.record),
    stats: {
      totalFiles: parsedFiles.length,
      totalMessages,
      totalChars,
      sampledChars: sampledText.length,
      topParticipants,
      warnings,
    },
    sampledText,
  };
}

// ============================================================================
// Embedded Realistic Sample Pack (PT-BR)
// ============================================================================

const SAMPLE_WHATSAPP_TXT = `[09/03/2026, 08:12:04] As mensagens e chamadas são protegidas com a criptografia de ponta a ponta.
[09/03/2026, 08:14:22] Mariana Costa: Bom dia, Lucas! Começando a semana no modo turbo. Hoje preciso fechar o escopo do redesign do portal da Clínica Vida Plena antes das 11h, senão perco minha janela de foco.
[09/03/2026, 08:16:09] Lucas Pereira: Bom dia Mari! O Dr. Carlos Mendes mandou áudio ontem perguntando se o orçamento de R$ 18.500,00 já inclui o agendamento online.
[09/03/2026, 08:17:45] Mariana Costa: Inclui sim, dividido em 2 entregas! O problema é que eu sempre perco o fio dos follow-ups de orçamento no meio de tanto grupo de WhatsApp. Ontem quase esqueci de responder a Ana da Padaria Fermento.
[09/03/2026, 08:18:30] Lucas Pereira: <Mídia oculta>
[09/03/2026, 08:19:12] Mariana Costa: Aliás, anota o contato direto do financeiro da Clínica: carlos.mendes@clinicavidaplena.com.br e WhatsApp (11) 98765-4321. O CNPJ deles para a nota fiscal é 12.345.678/0001-99.
[09/03/2026, 11:32:10] Ana Beatriz (Padaria Fermento): Oi Mariana! Tudo bem? Queria saber se conseguimos lançar a campanha de Páscoa até dia 20/03. Nosso budget de tráfego e artes está em R$ 4.200,00.
[09/03/2026, 11:36:40] Mariana Costa: Oi Ana! Conseguimos sim. Vou te mandar hoje à tarde o cronograma em 3 passos objetivos (sem enrolação, do jeito que você gosta).
Você prefere aprovar os textos por aqui ou no link https://drive.google.com/drive/folders/1aBcDeFgHiJkLmNoPqRsTuVwXyZ?
[09/03/2026, 14:05:18] Rafael Souza (Construtora Horizonte): Mari, consegue me passar uma prévia do dashboard financeiro? Nossa reunião de diretoria na sexta precisa dos indicadores de obra atualizados.
[09/03/2026, 14:08:55] Mariana Costa: Claro Rafael! Toda sexta entre 14h e 16h eu monto os relatórios semanais dos 3 clientes ativos, mas confesso que copiar dados de planilha para mensagem de resumo consome fácil 2 horas da minha sexta.
[09/03/2026, 14:11:02] Rafael Souza (Construtora Horizonte): Se precisar de ajuda da contabilidade, fala com a Paula no +55 11 91234-5678 ou paula.lima@horizonteobras.com.br. O escritório novo fica na Rua Augusta, 1450, sala 82, São Paulo - SP.
[10/03/2026, 09:04:11] Lucas Pereira: Mari, lembra que quinta às 10h temos review interno do Estúdio Brisas? Queria alinhar nosso processo de onboarding de novos clientes para parar de pedir as mesmas coisas duas vezes.
[10/03/2026, 09:07:33] Mariana Costa: Ótima ideia! Pauta fechada em 30 minutos no máximo — você sabe que eu detesto reunião sem pauta e sem próximos passos claros com dono e data.
1. Checklist padrão de entrada de cliente
2. Controle de propostas abertas (hoje temos 5 propostas somando R$ 41.000,00 paradas sem retorno)
3. Modelo de resumo semanal automático às sextas
[10/03/2026, 17:42:50] Mariana Costa: Fechei o contrato de consultoria de UX com a Loja Verde! Valor mensal de R$ 6.800,00. Meu CPF para o recibo de adiantamento da pessoa física era 123.456.789-00, mas agora vou emitir tudo pela PJ (mariana.costa@estudiobrisas.com.br).
[11/03/2026, 08:20:15] Mariana Costa: Lucas, outra dor gigante da minha semana: quando termino uma call com cliente, anoto tudo solto no bloco de notas e depois demoro para transformar em tarefas e enviar a ata. Queria um fluxo que já transformasse minhas notas brutas em resumo executivo + lista de pendências com prazo.
[11/03/2026, 08:23:44] Lucas Pereira: Total! E se desse para puxar automaticamente o histórico do cliente antes da call, tipo um briefing de 1 minuto? Ia salvar demais nas terças que você tem 4 reuniões seguidas.
[11/03/2026, 18:10:02] Mariana Costa: Fechado! Hoje vou parar às 18h30 porque tenho corrida no parque às 19h — prometi proteger minha rotina de treino 3x na semana (segunda, quarta e sexta).
[12/03/2026, 10:15:30] Dra. Camila Rocha: Oi Mariana, peguei seu contato com o Dr. Carlos! Você atende projetos de reposicionamento digital para consultórios? Meu telefone é (21) 99811-2233 e nosso orçamento inicial é $1,500.00.
[12/03/2026, 10:19:05] Mariana Costa: Oi Dra. Camila! Atendo sim, será um prazer conversar. Posso te enviar um diagnóstico inicial na segunda de manhã e agendamos um papo rápido de 20 minutos na terça às 14h?
[13/03/2026, 15:40:12] Mariana Costa: Sobrevivi à sexta dos relatórios! Enviei o status da Clínica Vida Plena, da Padaria Fermento e da Construtora Horizonte. Semana que vem quero testar ferramentas simples sob medida para acompanhar propostas, pautas de reunião e entregas da semana sem depender de 4 planilhas diferentes.
`;

const SAMPLE_ROUTINE_MD = `# Minha Rotina, Estilo e Prioridades — Mariana Costa

## Quem eu sou
- Fundadora e consultora de produto/design digital no **Estúdio Brisas** (atendimento a PMEs e clínicas).
- Trabalho em dupla com **Lucas Pereira** (operações e desenvolvimento front-end).
- Contato profissional privado: mariana.costa@estudiobrisas.com.br | (11) 98844-1122.

## Como prefiro me comunicar com a IA
- **Direta ao ponto**, estruturada em tópicos curtos e acionáveis.
- Sempre sugerir **próximo passo com responsável e prazo** quando organizarmos tarefas ou atas.
- Evitar jargão corporativo exagerado; tom profissional, humano e objetivo em português do Brasil.

## Cadência da semana
- **Manhãs (08h00–11h00):** Bloco sagrado de foco profundo para entregas de clientes e desenho de soluções. Evitar reuniões nesse horário.
- **Terças à tarde:** Concentro calls de alinhamento com clientes e prospecção (até 4 reuniões).
- **Quintas 10h00:** Alinhamento interno de 30 min com Lucas sobre capacidade da equipe e propostas comerciais.
- **Sextas 14h00–16h00:** Fechamento semanal — envio de status para cada cliente ativo e revisão de financeiro (atualmente R$ 32.000,00/mês em contratos recorrentes).
- **Seg/Qua/Sex 19h00:** Corrida ao ar livre (não marcar compromissos após 18h30).

## Principais dores que quero resolver
1. **Follow-up de propostas e leads:** Esqueço de cobrar retorno de orçamentos enviados pelo WhatsApp depois de 3–5 dias.
2. **Relatório semanal de sexta:** Muito trabalho manual consolidando o que foi feito, bloqueios e próximos passos por cliente.
3. **Atas e briefing pré-reunião:** Preciso transformar anotações soltas em pauta/ata limpa e revisar o contexto de cada cliente em 1 minuto antes de entrar na call.
`;

export function getSamplePackFiles(): IncomingFileInput[] {
  const encoder = new TextEncoder();
  const waBytes = encoder.encode(SAMPLE_WHATSAPP_TXT);
  const mdBytes = encoder.encode(SAMPLE_ROUTINE_MD);

  return [
    {
      filename: 'Conversa_WhatsApp_Estudio_Brisas.txt',
      mimeType: 'text/plain',
      sizeBytes: waBytes.byteLength,
      buffer: waBytes,
    },
    {
      filename: 'Minha_Rotina_e_Prioridades.md',
      mimeType: 'text/markdown',
      sizeBytes: mdBytes.byteLength,
      buffer: mdBytes,
    },
  ];
}

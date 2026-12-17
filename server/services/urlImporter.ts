import { lookup } from 'node:dns/promises';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import type { UploadRecord } from '../../shared/contracts.js';
import {
  cleanTextInvisibleChars,
  type IncomingFileInput,
  type ParseBatchStats,
  parseUploadedFiles,
} from './fileParser.js';
import { toSafeSlug } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { startFromFiles } from './onboardingOrchestrator.js';

const MAX_URL_BODY_BYTES = 2 * 1024 * 1024; // 2 MB
const FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 5;

export class UrlImportError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 400,
  ) {
    super(message);
    this.name = 'UrlImportError';
  }
}

export interface UrlImportResult {
  title: string;
  url: string;
  uploads: UploadRecord[];
  stats: ParseBatchStats;
  jobId: string | null;
}

// ============================================================================
// Strict SSRF Protection (Protocol, Hostname, IP Literals & DNS Resolution)
// ============================================================================

function isBlockedIpv4Octets(o1: number, o2: number, _o3: number, _o4: number): boolean {
  if (o1 === 0) return true; // 0.0.0.0/8
  if (o1 === 10) return true; // 10.0.0.0/8
  if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (o1 === 127) return true; // 127.0.0.0/8 (loopback)
  if (o1 === 169 && o2 === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12
  if (o1 === 192 && o2 === 168) return true; // 192.168.0.0/16
  if (o1 >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  return false;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.');
  if (parts.length !== 4) return true;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  return isBlockedIpv4Octets(nums[0], nums[1], nums[2], nums[3]);
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.split('%')[0].toLowerCase();
  if (!isIPv6(ip)) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes('.')) {
        // Embedded IPv4 only valid at the end
        if (i !== tokens.length - 1 || !isIPv4(token)) return null;
        const octets = token.split('.').map((n) => Number(n));
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tail = parseSegment(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;

  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isBlockedIpv6(rawIp: string): boolean {
  if (rawIp.includes('%')) return true;
  const groups = expandIpv6Groups(rawIp);
  if (!groups) return true;

  const isAllZeroPrefix = (count: number) => groups.slice(0, count).every((g) => g === 0);

  // :: (unspecified) and ::1 (loopback)
  if (isAllZeroPrefix(7) && (groups[7] === 0 || groups[7] === 1)) {
    return true;
  }

  // fc00::/7 (Unique Local Addresses)
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return true;
  }

  // fe80::/10 (Link-local)
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return true;
  }

  // ff00::/8 (Multicast)
  if ((groups[0] & 0xff00) === 0xff00) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96) or IPv4-compatible (::/96)
  if (isAllZeroPrefix(5) && (groups[5] === 0xffff || groups[5] === 0)) {
    const o1 = (groups[6] >>> 8) & 0xff;
    const o2 = groups[6] & 0xff;
    const o3 = (groups[7] >>> 8) & 0xff;
    const o4 = groups[7] & 0xff;
    return isBlockedIpv4Octets(o1, o2, o3, o4);
  }

  // NAT64 well-known prefix (64:ff9b::/96)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const o1 = (groups[6] >>> 8) & 0xff;
    const o2 = groups[6] & 0xff;
    const o3 = (groups[7] >>> 8) & 0xff;
    const o4 = groups[7] & 0xff;
    return isBlockedIpv4Octets(o1, o2, o3, o4);
  }

  return false;
}

export function isBlockedIpAddress(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, '');
  const version = isIP(cleaned);
  if (version === 4) return isBlockedIpv4(cleaned);
  if (version === 6) return isBlockedIpv6(cleaned);
  return true;
}

function isBlockedHostname(rawHostname: string): boolean {
  const host = rawHostname.trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.localdomain')
  ) {
    return true;
  }
  return false;
}

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UrlImportError('URL inválida. Informe um endereço começando com http:// ou https://.', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UrlImportError('Apenas URLs com protocolo http:// ou https:// são permitidas.', 400);
  }

  if (parsed.username || parsed.password) {
    throw new UrlImportError('URLs com credenciais embutidas não são permitidas.', 400);
  }

  const cleanHost = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(cleanHost)) {
    throw new UrlImportError('Acesso bloqueado: endereços locais ou internos não são permitidos.', 400);
  }

  if (isIP(cleanHost) !== 0) {
    if (isBlockedIpAddress(cleanHost)) {
      throw new UrlImportError('Acesso bloqueado: endereços IP privados ou reservados não são permitidos.', 400);
    }
    return parsed;
  }

  let resolvedAddresses: Array<{ address: string; family: number }>;
  try {
    resolvedAddresses = await lookup(cleanHost, { all: true, verbatim: true });
  } catch {
    throw new UrlImportError(`Não foi possível resolver o endereço DNS de "${cleanHost}".`, 400);
  }

  if (!resolvedAddresses || resolvedAddresses.length === 0) {
    throw new UrlImportError(`Nenhum endereço IP público encontrado para "${cleanHost}".`, 400);
  }

  for (const record of resolvedAddresses) {
    if (isBlockedIpAddress(record.address)) {
      throw new UrlImportError(
        'Acesso bloqueado: o domínio aponta para uma faixa de IP privada ou reservada.',
        400,
      );
    }
  }

  return parsed;
}

// ============================================================================
// Safe Fetch with Manual Redirects & 2 MB Body Cap
// ============================================================================

async function fetchSafeUrl(initialUrl: string): Promise<{
  finalUrl: string;
  contentType: string;
  bodyText: string;
}> {
  let currentUrl = await assertSafePublicUrl(initialUrl);

  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          'User-Agent': 'FANYA-Memory-Importer/1.0 (+https://fanya.app)',
          Accept:
            'text/html, text/markdown, text/plain, application/rss+xml, application/atom+xml, application/xml, application/xhtml+xml;q=0.9, */*;q=0.2',
          'Accept-Language': 'pt-BR,pt;q=0.9,en;q=0.8',
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'erro de rede';
      if (/timeout|aborted|abort/i.test(msg)) {
        throw new UrlImportError('Tempo limite esgotado (10s) ao acessar a URL informada.', 504);
      }
      throw new UrlImportError(`Não foi possível acessar a URL: ${msg}`, 502);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      try {
        await response.body?.cancel();
      } catch {
        // ignore stream cancel error
      }
      if (!location) {
        throw new UrlImportError('O servidor retornou um redirecionamento sem destino.', 502);
      }
      if (redirectCount >= MAX_REDIRECTS) {
        throw new UrlImportError('Muitos redirecionamentos ao tentar acessar a URL.', 400);
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new UrlImportError('Destino de redirecionamento inválido.', 502);
      }
      currentUrl = await assertSafePublicUrl(nextUrl.toString());
      continue;
    }

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      throw new UrlImportError(
        `A página retornou erro HTTP ${response.status} (${response.statusText || 'falha'}).`,
        502,
      );
    }

    const contentType = (response.headers.get('content-type') || 'text/html').toLowerCase();
    const isAllowedTextType =
      contentType.includes('text/') ||
      contentType.includes('application/xhtml+xml') ||
      contentType.includes('application/xml') ||
      contentType.includes('application/rss+xml') ||
      contentType.includes('application/atom+xml') ||
      contentType.includes('+xml') ||
      contentType.includes('application/json');

    if (!isAllowedTextType) {
      try {
        await response.body?.cancel();
      } catch {
        // ignore
      }
      throw new UrlImportError(
        `Tipo de conteúdo não suportado para importação direta (${contentType.split(';')[0]}).`,
        400,
      );
    }

    const contentLengthHeader = response.headers.get('content-length');
    if (contentLengthHeader) {
      const declaredSize = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredSize) && declaredSize > MAX_URL_BODY_BYTES) {
        try {
          await response.body?.cancel();
        } catch {
          // ignore
        }
        throw new UrlImportError('O conteúdo da página excede o limite de 2 MB.', 400);
      }
    }

    if (!response.body) {
      const fallbackText = await response.text();
      if (Buffer.byteLength(fallbackText, 'utf8') > MAX_URL_BODY_BYTES) {
        throw new UrlImportError('O conteúdo da página excede o limite de 2 MB.', 400);
      }
      return {
        finalUrl: currentUrl.toString(),
        contentType,
        bodyText: fallbackText,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > MAX_URL_BODY_BYTES) {
            await reader.cancel();
            throw new UrlImportError('O conteúdo da página excede o limite de 2 MB.', 400);
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const bodyText = new TextDecoder('utf-8', { fatal: false }).decode(merged);
    return {
      finalUrl: currentUrl.toString(),
      contentType,
      bodyText,
    };
  }

  throw new UrlImportError('Falha ao seguir redirecionamentos da URL.', 502);
}

// ============================================================================
// HTML Extraction & Entity Decoding
// ============================================================================

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '...',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  aacute: 'á',
  agrave: 'à',
  acirc: 'â',
  atilde: 'ã',
  eacute: 'é',
  ecirc: 'ê',
  iacute: 'í',
  oacute: 'ó',
  ocirc: 'ô',
  otilde: 'õ',
  uacute: 'ú',
  uuml: 'ü',
  ccedil: 'ç',
  Aacute: 'Á',
  Agrave: 'À',
  Acirc: 'Â',
  Atilde: 'Ã',
  Eacute: 'É',
  Ecirc: 'Ê',
  Iacute: 'Í',
  Oacute: 'Ó',
  Ocirc: 'Ô',
  Otilde: 'Õ',
  Uacute: 'Ú',
  Ccedil: 'Ç',
};

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity: string) => {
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
    return NAMED_ENTITIES[entity] ?? NAMED_ENTITIES[entity.toLowerCase()] ?? match;
  });
}

function stripCdataAndHtml(raw: string): string {
  const withoutCdata = raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gi, '$1');
  const withLineBreaks = withoutCdata
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeHtmlEntities(cleanTextInvisibleChars(withLineBreaks))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractXmlTagText(block: string, tagNames: readonly string[]): string {
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)<\\/${escaped}>`, 'i');
    const match = re.exec(block);
    if (match) {
      const cleaned = stripCdataAndHtml(match[1]);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

function extractFeedItemLink(block: string): string {
  // Atom <link rel="alternate" href="..."/> or <link href="..."/>
  const alternateMatch = /<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(
    block,
  );
  if (alternateMatch?.[1]) {
    return decodeHtmlEntities(alternateMatch[1].trim());
  }
  const hrefFirstMatch = /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (hrefFirstMatch?.[1]) {
    return decodeHtmlEntities(hrefFirstMatch[1].trim());
  }
  // RSS <link>https://...</link>
  return extractXmlTagText(block, ['link']);
}

function extractRssOrAtomFeed(
  rawBody: string,
  fallbackUrl: string,
): { title: string; text: string } | null {
  const isRss = /<rss\b/i.test(rawBody) || /<channel\b/i.test(rawBody);
  const isAtom = /<feed\b/i.test(rawBody);
  if (!isRss && !isAtom) {
    return null;
  }

  const itemRegex = isAtom && !isRss
    ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
    : /<item\b[^>]*>([\s\S]*?)<\/item>/gi;

  const entryBlocks: string[] = [];
  let firstMatchIndex = rawBody.length;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(rawBody)) !== null) {
    if (entryBlocks.length === 0) {
      firstMatchIndex = match.index;
    }
    entryBlocks.push(match[1]);
    if (entryBlocks.length >= 15) break;
  }

  // Fallback: if detected <feed> or <rss> but no <entry>/<item> matched, check the opposite tag
  if (entryBlocks.length === 0) {
    const fallbackRegex = isRss
      ? /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
      : /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
    while ((match = fallbackRegex.exec(rawBody)) !== null) {
      if (entryBlocks.length === 0) {
        firstMatchIndex = match.index;
      }
      entryBlocks.push(match[1]);
      if (entryBlocks.length >= 15) break;
    }
  }

  if (entryBlocks.length === 0) {
    return null;
  }

  const headerChunk = rawBody.slice(0, firstMatchIndex);
  const feedTitle =
    extractXmlTagText(headerChunk, ['title']) || new URL(fallbackUrl).hostname;
  const feedSubtitle = extractXmlTagText(headerChunk, ['subtitle', 'description']);

  const sections: string[] = [];
  if (feedSubtitle) {
    sections.push(`_${feedSubtitle}_`);
  }
  sections.push(`## Publicações recentes (${entryBlocks.length})`);

  for (const block of entryBlocks) {
    const itemTitle = extractXmlTagText(block, ['title']) || 'Item sem título';
    const published = extractXmlTagText(block, ['pubDate', 'published', 'updated', 'dc:date']);
    const link = extractFeedItemLink(block);
    const rawSummary = extractXmlTagText(block, [
      'summary',
      'description',
      'content:encoded',
      'content',
      'media:description',
    ]);
    const summary =
      rawSummary.length > 900 ? `${rawSummary.slice(0, 897).trim()}...` : rawSummary;

    const itemLines: string[] = [`### ${itemTitle}`];
    if (published) itemLines.push(`- **Publicado em:** ${published}`);
    if (link) itemLines.push(`- **Link:** ${link}`);
    if (summary) itemLines.push('', summary);
    sections.push(itemLines.join('\n'));
  }

  return {
    title: feedTitle,
    text: sections.join('\n\n').trim(),
  };
}

function extractTitleAndVisibleText(
  rawBody: string,
  contentType: string,
  fallbackUrl: string,
): { title: string; text: string } {
  const feedResult = extractRssOrAtomFeed(rawBody, fallbackUrl);
  if (feedResult) {
    return feedResult;
  }

  const isHtml = contentType.includes('html') || /<!doctype\s+html|<html[\s>]/i.test(rawBody);

  if (!isHtml) {
    const cleanedPlain = cleanTextInvisibleChars(rawBody)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    const fallbackTitle = new URL(fallbackUrl).hostname;
    return { title: fallbackTitle, text: cleanedPlain };
  }

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(rawBody);
  const decodedTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim()
    : '';

  const fallbackTitle = new URL(fallbackUrl).hostname;
  const title = decodedTitle || fallbackTitle;

  let stripped = rawBody
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<svg\b[^>]*\/>/gi, ' ')
    .replace(/<nav\b[^>]*>[\s\S]*?<\/nav>/gi, ' ')
    .replace(/<footer\b[^>]*>[\s\S]*?<\/footer>/gi, ' ');

  // Preserve paragraph / heading / list line breaks before stripping tags
  stripped = stripped
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|aside|header|main|h[1-6]|li|tr|blockquote|pre)>/gi, '\n')
    .replace(/<(li|h[1-6]|tr)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(stripped);
  const normalizedLines = cleanTextInvisibleChars(decoded)
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0);

  const text = normalizedLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, text };
}

// ============================================================================
// Public Entry Point
// ============================================================================

export async function importUrlToMemory(rawUrl: string): Promise<UrlImportResult> {
  const { finalUrl, contentType, bodyText } = await fetchSafeUrl(rawUrl);
  const { title, text } = extractTitleAndVisibleText(bodyText, contentType, finalUrl);

  if (text.replace(/\s+/g, '').length < 20) {
    throw new UrlImportError(
      'Não foi possível extrair texto suficiente desta página. Tente outro link ou envie um arquivo.',
      400,
    );
  }

  const markdown = `# ${title}\n\nFonte: ${finalUrl}\n\n${text}\n`;
  const buffer = Buffer.from(markdown, 'utf8');
  const filename = `${toSafeSlug(title, 'pagina-web')}.md`;

  const incoming: IncomingFileInput = {
    filename,
    mimeType: 'text/markdown',
    sizeBytes: buffer.byteLength,
    buffer: new Uint8Array(buffer),
  };

  const parsed = await parseUploadedFiles([incoming]);
  const existingUploads = await harnessStorage.readUploads();
  await harnessStorage.writeUploads([...parsed.uploads, ...existingUploads].slice(0, 50));

  const jobId = await startFromFiles(parsed.files, parsed.sampledText);

  return {
    title,
    url: finalUrl,
    uploads: parsed.uploads,
    stats: parsed.stats,
    jobId,
  };
}

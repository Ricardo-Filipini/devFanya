import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { strFromU8, unzipSync } from 'fflate';
import type {
  AppConfigView,
  AppManifest,
  AppSummary,
  ContextSelectionResult,
  HarnessFileEntry,
  InterviewState,
  OkfConcept,
  PublicCandidate,
  UploadRecord,
} from '../../shared/contracts.js';
import { api } from '../app.js';
import { WORKSPACE_ROOT } from '../services/fsUtils.js';
import { harnessStorage } from '../services/harnessStorage.js';
import { sanitizePii } from '../services/piiSanitizer.js';
import { CANARY_APP_ID, CANARY_APP_JS, validateAppCode } from '../services/sandboxRuntime.js';

interface CheckResult {
  name: string;
  durationMs: number;
  details: string;
}

const passedChecks: CheckResult[] = [];

async function runCheck(name: string, fn: () => Promise<string>): Promise<void> {
  const startedAt = Date.now();
  const details = await fn();
  const durationMs = Date.now() - startedAt;
  passedChecks.push({ name, durationMs, details });
  console.log(`  [PASS] ${name} (${durationMs}ms) — ${details}`);
}

async function startEphemeralApiServer(): Promise<{ server: Server; baseUrl: string }> {
  const listener = getRequestListener(api.fetch);
  const server = createServer((req, res) => {
    void listener(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo | null;
  if (!address || typeof address === 'string') {
    throw new Error('Falha ao obter porta efêmera do servidor de teste.');
  }

  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function stopServer(server: Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolveClose) => {
    server.close(() => resolveClose());
  });
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; data: T; rawText: string }> {
  const response = await fetch(url, init);
  const rawText = await response.text();
  let data: T;
  try {
    data = JSON.parse(rawText) as T;
  } catch (err) {
    throw new Error(
      `Resposta não-JSON de ${init?.method || 'GET'} ${url} (status ${response.status}): ${rawText.slice(0, 240)}`,
    );
  }
  return { status: response.status, data, rawText };
}

function assertPosixLinksOnly(markdown: string, label: string): void {
  const linkRegex = /\]\(([^)]+)\)/g;
  let match: RegExpExecArray | null;
  let count = 0;
  while ((match = linkRegex.exec(markdown)) !== null) {
    count += 1;
    const target = match[1];
    assert.ok(
      !target.includes('\\'),
      `${label} contém barra invertida Windows em link Markdown: ${target}`,
    );
  }
  assert.ok(count > 0, `${label} deveria conter ao menos um link Markdown.`);
}

async function main(): Promise<void> {
  console.log('[FANYA E2E] Iniciando verificação ponta a ponta...');

  // Save original env keys and ensure clean workspace before starting
  const envBackup = {
    FANYA_PROVIDER: process.env.FANYA_PROVIDER,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_GENERATIVE_AI_API_KEY: process.env.GOOGLE_GENERATIVE_AI_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  };

  let server: Server | null = null;

  try {
    await rm(WORKSPACE_ROOT, { recursive: true, force: true });
    await harnessStorage.ensureWorkspaceBootstrap();

    const started = await startEphemeralApiServer();
    server = started.server;
    const { baseUrl } = started;
    console.log(`[FANYA E2E] Servidor API efêmero ativo em ${baseUrl}`);

    // ========================================================================
    // 1. GET /api/health e GET /api/config (zero API key em texto claro)
    // ========================================================================
    await runCheck('1. Health e Config sem vazamento de API key', async () => {
      const syntheticSecret = 'AIzaSyVerifyE2ESecretKeyNotExposed9876';
      process.env.FANYA_PROVIDER = 'gemini';
      process.env.GEMINI_API_KEY = syntheticSecret;
      delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;

      const healthRes = await fetchJson<{
        ok: boolean;
        service: string;
        timestamp: string;
        provider: string;
        activeKeyConfigured: boolean;
      }>(`${baseUrl}/api/health`);

      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.data.ok, true);
      assert.equal(healthRes.data.service, 'fanya-local-rad');
      assert.ok(healthRes.data.timestamp.length > 0);
      assert.ok(
        !healthRes.rawText.includes(syntheticSecret),
        '/api/health não pode expor API key em texto claro',
      );

      const configRes = await fetchJson<AppConfigView & Record<string, unknown>>(
        `${baseUrl}/api/config`,
      );
      assert.equal(configRes.status, 200);
      assert.equal(configRes.data.provider, 'gemini');
      assert.equal(configRes.data.hasGeminiKey, true);
      assert.equal(configRes.data.activeKeyConfigured, true);
      assert.ok(
        configRes.data.maskedGeminiKey.includes('••••'),
        'Chave mascarada deveria conter máscara ••••',
      );
      assert.ok(
        !configRes.rawText.includes(syntheticSecret),
        '/api/config não pode expor API key em texto claro',
      );
      assert.equal('geminiApiKey' in configRes.data, false);
      assert.equal('openaiApiKey' in configRes.data, false);
      assert.equal('anthropicApiKey' in configRes.data, false);

      // Clear keys so subsequent onboarding endpoints run deterministically offline without LLM calls
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;

      return `health=ok, masked=${configRes.data.maskedGeminiKey}`;
    });

    // ========================================================================
    // 2. POST /api/onboarding/sample-pack e POST /api/onboarding/upload
    // ========================================================================
    await runCheck('2. Onboarding sample-pack e upload WhatsApp PT-BR (<1s)', async () => {
      const sampleStart = Date.now();
      const sampleRes = await fetchJson<{
        uploads: UploadRecord[];
        stats: {
          totalFiles: number;
          totalMessages: number;
          totalChars: number;
          sampledChars: number;
          topParticipants: Array<{ name: string; count: number }>;
        };
        jobId: string | null;
      }>(`${baseUrl}/api/onboarding/sample-pack`, { method: 'POST' });
      const sampleMs = Date.now() - sampleStart;

      assert.equal(sampleRes.status, 200);
      assert.ok(sampleMs < 1000, `sample-pack excedeu 1s (${sampleMs}ms)`);
      assert.equal(sampleRes.data.uploads.length, 2);
      assert.equal(sampleRes.data.stats.totalFiles, 2);
      assert.ok(sampleRes.data.stats.totalMessages >= 10);
      assert.ok(sampleRes.data.stats.totalChars > 500);
      assert.ok(
        sampleRes.data.stats.topParticipants.some((p) => p.name.includes('Mariana')),
        'topParticipants deveria incluir Mariana',
      );

      // Multipart upload with UTF-8 BOM + \u200E + phone + email + CPF
      const waContent = [
        '\uFEFF\u200E[14/03/2026, 08:10:00] As mensagens e chamadas são protegidas com a criptografia de ponta a ponta.',
        '\u200E[14/03/2026, 08:12:15] João Silva: Bom dia! Meu contato direto é (11) 98765-4321 e e-mail joao.silva@exemplo.com.br.',
        '\u200E[14/03/2026, 08:13:02] Maria Souza: Anotei! O CPF para o contrato ficou 123.456.789-00 e o orçamento em R$ 9.500,00.',
        '\u200E[14/03/2026, 08:14:10] João Silva: <Mídia oculta>',
        '\u200E[14/03/2026, 08:15:40] João Silva: Toda segunda às 09h revisamos as entregas da semana.',
      ].join('\r\n');

      const form = new FormData();
      form.append(
        'files',
        new Blob([waContent], { type: 'text/plain;charset=utf-8' }),
        'Conversa_WhatsApp_PTBR.txt',
      );

      const uploadStart = Date.now();
      const uploadRes = await fetchJson<{
        uploads: UploadRecord[];
        stats: {
          totalFiles: number;
          totalMessages: number;
          totalChars: number;
          topParticipants: Array<{ name: string; count: number }>;
        };
        jobId: string | null;
      }>(`${baseUrl}/api/onboarding/upload`, {
        method: 'POST',
        body: form,
      });
      const uploadMs = Date.now() - uploadStart;

      assert.equal(uploadRes.status, 200);
      assert.ok(uploadMs < 1000, `upload excedeu 1s (${uploadMs}ms)`);
      assert.equal(uploadRes.data.uploads.length, 1);
      assert.equal(uploadRes.data.uploads[0].detectedKind, 'whatsapp');
      assert.equal(uploadRes.data.stats.totalFiles, 1);
      // 3 real messages (system encryption notice + <Mídia oculta> filtered out)
      assert.equal(uploadRes.data.stats.totalMessages, 3);
      assert.ok(
        uploadRes.data.stats.topParticipants.some((p) => p.name === 'João Silva' && p.count === 2),
      );
      assert.ok(
        uploadRes.data.stats.topParticipants.some((p) => p.name === 'Maria Souza' && p.count === 1),
      );

      const persistedUploads = JSON.parse(
        await readFile(resolve(WORKSPACE_ROOT, 'personal/.staging/uploads.json'), 'utf8'),
      ) as UploadRecord[];
      assert.equal(persistedUploads.length, 3);

      return `sample=${sampleMs}ms (${sampleRes.data.stats.totalMessages} msgs), upload=${uploadMs}ms (${uploadRes.data.stats.totalMessages} msgs filtradas)`;
    });

    // ========================================================================
    // 3. POST /api/onboarding/interview -> workspace/personal/.staging/interview.json
    // ========================================================================
    await runCheck('3. Entrevista salva em workspace/personal/.staging/interview.json', async () => {
      const interviewRes = await fetchJson<{
        interview: InterviewState;
        jobId: string | null;
      }>(`${baseUrl}/api/onboarding/interview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questionId: 'rotina-foco',
          question: 'Como funciona sua rotina semanal?',
          answer: 'Protejo manhãs das 8h às 11h para trabalho focado e faço revisão às sextas.',
          completed: true,
        }),
      });

      assert.equal(interviewRes.status, 200);
      assert.equal(interviewRes.data.interview.completed, true);
      assert.equal(interviewRes.data.interview.answers.length, 1);

      const diskPath = resolve(WORKSPACE_ROOT, 'personal/.staging/interview.json');
      const diskData = JSON.parse(await readFile(diskPath, 'utf8')) as InterviewState;
      assert.equal(diskData.completed, true);
      assert.equal(diskData.answers[0].questionId, 'rotina-foco');
      assert.ok(diskData.answers[0].answer.includes('8h às 11h'));

      return 'interview.json gravado e validado no disco';
    });

    // ========================================================================
    // 4. PUT / DELETE OKF privado + POSIX index.md + editedByUser + tombstone
    // ========================================================================
    await runCheck('4. OKF privado: escrita, links POSIX, editedByUser e tombstone', async () => {
      const putRes = await fetchJson<OkfConcept>(
        `${baseUrl}/api/harness/personal/private/okf/rotinas/bloco-foco-matinal`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Bloco de Foco Matinal',
            tags: ['foco', 'manha'],
            summary: 'Janela sem reuniões das 08h às 11h.',
            body: 'Sempre manter as manhãs livres para entregas prioritárias.',
          }),
        },
      );

      assert.equal(putRes.status, 200);
      assert.equal(putRes.data.id, 'bloco-foco-matinal');
      assert.equal(putRes.data.editedByUser, true);
      assert.equal(putRes.data.path, 'personal/private/okf/rotinas/bloco-foco-matinal.md');

      const conceptFilePath = resolve(
        WORKSPACE_ROOT,
        'personal/private/okf/rotinas/bloco-foco-matinal.md',
      );
      assert.equal(existsSync(conceptFilePath), true);
      const conceptRaw = await readFile(conceptFilePath, 'utf8');
      assert.ok(conceptRaw.includes('editedByUser: true'));

      const rootIndex = await readFile(
        resolve(WORKSPACE_ROOT, 'personal/private/okf/index.md'),
        'utf8',
      );
      const folderIndex = await readFile(
        resolve(WORKSPACE_ROOT, 'personal/private/okf/rotinas/index.md'),
        'utf8',
      );
      assertPosixLinksOnly(rootIndex, 'personal/private/okf/index.md');
      assertPosixLinksOnly(folderIndex, 'personal/private/okf/rotinas/index.md');
      assert.ok(rootIndex.includes('(./rotinas/bloco-foco-matinal.md)'));
      assert.ok(folderIndex.includes('(./bloco-foco-matinal.md)'));

      // Automation overwrite protection (editedByUser: true)
      const automationSkip = await harnessStorage.upsertConcept(
        'private',
        'rotinas',
        'bloco-foco-matinal',
        {
          title: 'Tentativa da IA',
          tags: ['ia'],
          summary: 'Não deveria sobrescrever',
          body: 'Conteúdo automático bloqueado',
        },
        { fromAutomation: true },
      );
      assert.equal(automationSkip.skippedReason, 'editedByUser');
      assert.equal(automationSkip.concept.title, 'Bloco de Foco Matinal');

      // DELETE + tombstone protection
      const delRes = await fetchJson<{ ok: boolean; id: string; folder: string }>(
        `${baseUrl}/api/harness/personal/private/okf/rotinas/bloco-foco-matinal`,
        { method: 'DELETE' },
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.ok, true);
      assert.equal(existsSync(conceptFilePath), false);

      const tombstoneSkip = await harnessStorage.upsertConcept(
        'private',
        'rotinas',
        'bloco-foco-matinal',
        {
          title: 'Recriação da IA após delete',
          tags: ['ia'],
          summary: 'Não deveria recriar',
          body: 'Conteúdo bloqueado por tombstone',
        },
        { fromAutomation: true },
      );
      assert.equal(tombstoneSkip.skippedReason, 'tombstone');
      assert.equal(existsSync(conceptFilePath), false);

      return 'POSIX links OK, editedByUser=skipped, tombstone=skipped';
    });

    // ========================================================================
    // 5. Fluxo HITL completo de /api/public-scope
    // ========================================================================
    await runCheck('5. Escopo Público HITL: sanitizePii, diff, promote, delete e dismiss', async () => {
      const originalSnippet =
        'Atendo clientes pelo e-mail mariana.costa@estudiobrisas.com.br, telefone (11) 98765-4321, CPF 123.456.789-00 e contratos de R$ 18.500,00 com foco em entregas objetivas.';
      const sanitized = sanitizePii(originalSnippet);

      assert.ok(sanitized.redactions.length >= 4, 'Deveria detectar email, telefone, CPF e valor');
      assert.ok(!sanitized.sanitizedText.includes('mariana.costa@estudiobrisas.com.br'));
      assert.ok(!sanitized.sanitizedText.includes('98765-4321'));
      assert.ok(!sanitized.sanitizedText.includes('123.456.789-00'));
      assert.ok(!sanitized.sanitizedText.includes('18.500,00'));

      const now = new Date().toISOString();
      const candidates: PublicCandidate[] = [
        {
          id: 'estilo-trabalho-publico',
          sourcePath: 'personal/private/okf/perfil/estilo-comunicacao.md',
          title: 'Estilo de Trabalho Objetivo',
          originalSnippet,
          sanitizedText: sanitized.sanitizedText,
          redactions: sanitized.redactions,
          status: 'pending',
          createdAt: now,
        },
        {
          id: 'candidato-descartar',
          sourcePath: 'personal/private/okf/rotinas/corrida.md',
          title: 'Rotina de Corrida',
          originalSnippet: 'Corro segunda, quarta e sexta às 19h.',
          sanitizedText: 'Mantém atividade física regular 3x na semana.',
          redactions: [{ type: 'generalization', label: 'detalhe pessoal generalizado', count: 1 }],
          status: 'pending',
          createdAt: now,
        },
      ];

      await harnessStorage.writePublicCandidates(candidates);

      // Diff endpoint
      const diffRes = await fetchJson<{
        changes: Array<{ value: string; added?: boolean; removed?: boolean }>;
      }>(`${baseUrl}/api/public-scope/candidates/estilo-trabalho-publico/diff`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(diffRes.status, 200);
      assert.ok(diffRes.data.changes.some((c) => c.removed));
      assert.ok(diffRes.data.changes.some((c) => c.added));

      // Promote endpoint
      const promoteRes = await fetchJson<{ concept: OkfConcept; candidate: PublicCandidate }>(
        `${baseUrl}/api/public-scope/candidates/estilo-trabalho-publico/promote`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            title: 'Estilo de Trabalho Objetivo (Público)',
            sanitizedText: sanitized.sanitizedText,
            folder: 'perfil',
          }),
        },
      );
      assert.equal(promoteRes.status, 200);
      assert.equal(promoteRes.data.candidate.status, 'promoted');
      assert.equal(promoteRes.data.concept.scope, 'public');

      const publicFilePath = resolve(
        WORKSPACE_ROOT,
        'personal/public/okf/perfil/estilo-trabalho-publico.md',
      );
      const privateSamePath = resolve(
        WORKSPACE_ROOT,
        'personal/private/okf/perfil/estilo-trabalho-publico.md',
      );
      assert.equal(existsSync(publicFilePath), true, 'Arquivo deveria existir em personal/public/okf/');
      assert.equal(existsSync(privateSamePath), false, 'Escopo público deve ser separado do privado');

      const publicIndex = await readFile(
        resolve(WORKSPACE_ROOT, 'personal/public/okf/index.md'),
        'utf8',
      );
      assertPosixLinksOnly(publicIndex, 'personal/public/okf/index.md');
      assert.ok(publicIndex.includes('(./perfil/estilo-trabalho-publico.md)'));

      // Delete promoted public concept
      const deletePubRes = await fetchJson<{ ok: boolean }>(
        `${baseUrl}/api/public-scope/concepts/perfil/estilo-trabalho-publico`,
        { method: 'DELETE' },
      );
      assert.equal(deletePubRes.status, 200);
      assert.equal(deletePubRes.data.ok, true);
      assert.equal(existsSync(publicFilePath), false);

      // Dismiss second candidate
      const dismissRes = await fetchJson<{ candidate: PublicCandidate }>(
        `${baseUrl}/api/public-scope/candidates/candidato-descartar/dismiss`,
        { method: 'POST' },
      );
      assert.equal(dismissRes.status, 200);
      assert.equal(dismissRes.data.candidate.status, 'dismissed');

      return `redactions=${sanitized.redactions.length}, promote/delete/dismiss OK`;
    });

    // ========================================================================
    // 6. Sandbox & App Canário
    // ========================================================================
    let canarySessionToken = '';

    await runCheck('6. App Canário: criação, detalhe e srcdoc seguro offline', async () => {
      const createRes = await fetchJson<{ app: AppSummary; manifest?: AppManifest }>(
        `${baseUrl}/api/apps/canary`,
        { method: 'POST' },
      );
      assert.equal(createRes.status, 200);
      assert.equal(createRes.data.app.id, CANARY_APP_ID);

      const detailRes = await fetchJson<{
        summary: AppSummary;
        manifest: AppManifest;
        revisions: Array<{ id: string }>;
        pendingProposal: unknown;
        sessionToken: string;
      }>(`${baseUrl}/api/apps/${CANARY_APP_ID}`);
      assert.equal(detailRes.status, 200);
      assert.equal(detailRes.data.manifest.id, CANARY_APP_ID);
      assert.ok(detailRes.data.revisions.some((r) => r.id === 'rev-001'));
      assert.ok(detailRes.data.sessionToken.length >= 32);

      const renderRes = await fetchJson<{
        srcdoc: string;
        sessionToken: string;
        source: 'draft' | 'proposal';
      }>(`${baseUrl}/api/apps/${CANARY_APP_ID}/render`);
      assert.equal(renderRes.status, 200);
      assert.equal(renderRes.data.source, 'draft');
      canarySessionToken = renderRes.data.sessionToken;

      const { srcdoc } = renderRes.data;
      assert.ok(srcdoc.includes("default-src 'none'"), 'CSP deve conter default-src none');
      assert.ok(srcdoc.includes("connect-src 'none'"), 'CSP deve conter connect-src none');
      assert.ok(srcdoc.includes("form-action 'none'"), 'CSP deve conter form-action none');
      assert.ok(srcdoc.includes("base-uri 'none'"), 'CSP deve conter base-uri none');
      assert.ok(
        srcdoc.includes('FanyaSandboxVendor') && srcdoc.includes('preactHooks'),
        'srcdoc deve incluir o bundle offline de Preact+HTM',
      );
      assert.ok(
        !srcdoc.includes('window.sessionToken') &&
          !srcdoc.includes('window.__SESSION_TOKEN__') &&
          !srcdoc.includes('globalThis.sessionToken'),
        'sessionToken não pode ser exposto em window.',
      );
      assert.ok(
        srcdoc.includes('Object.freeze') &&
          srcdoc.includes("Object.defineProperty(window, 'harness'") &&
          srcdoc.includes('writable: false') &&
          srcdoc.includes('configurable: false'),
        'window.harness deve ser congelado e não-reconfigurável',
      );
      assert.ok(
        !/<script[^>]+src=/i.test(srcdoc) && !/<link[^>]+href=/i.test(srcdoc),
        'srcdoc não pode carregar scripts/CSS externos',
      );

      return `srcdoc=${srcdoc.length} chars, CSP estrita + bundle offline + harness congelado`;
    });

    // ========================================================================
    // 7. Ponte POST /api/bridge/canary-demo
    // ========================================================================
    await runCheck('7. Ponte Sandbox: auth, persistência data.*, escopo context.query e reportError', async () => {
      // Seed concepts: one in allowed scope ('rotinas') and one in unauthorized scope ('pessoas')
      await harnessStorage.upsertConcept('private', 'rotinas', 'rotina-e2e-autorizada', {
        title: 'Rotina Autorizada E2E',
        tags: ['rotina', 'foco', 'e2e'],
        summary: 'Rotina semanal autorizada para consulta pelo canário.',
        body: 'MARCADOR_AUTORIZADO_ROTINAS: Revisão toda sexta às 14h.',
      });
      await harnessStorage.upsertConcept('private', 'pessoas', 'pessoa-e2e-restrita', {
        title: 'Contato Restrito Pessoas E2E',
        tags: ['rotina', 'foco', 'e2e', 'pessoas'],
        summary: 'Registro privado na pasta pessoas NÃO liberada no manifesto.',
        body: 'SEGREDO_PESSOAS_NAO_AUTORIZADO: Dados sensíveis de contatos.',
      });

      // Invalid token must fail
      const badTokenRes = await fetchJson<{ ok: boolean; error?: string }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: 'token-invalido-0000',
            op: 'data.query',
            payload: { collection: 'tasks' },
          }),
        },
      );
      assert.ok(badTokenRes.status === 401 || badTokenRes.status === 403);
      assert.equal(badTokenRes.data.ok, false);

      // data.upsert
      const upsertRes = await fetchJson<{ ok: boolean; data: { id: string; title: string } }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: canarySessionToken,
            op: 'data.upsert',
            payload: {
              collection: 'tasks',
              doc: {
                title: 'Tarefa criada no teste E2E',
                priority: 'alta',
                done: false,
              },
            },
          }),
        },
      );
      assert.equal(upsertRes.status, 200);
      assert.equal(upsertRes.data.ok, true);
      const createdTaskId = upsertRes.data.data.id;
      assert.ok(createdTaskId.length > 0);

      // data.query + disk persistence in workspace/instances/canary-demo-default/data/collections.json
      const queryRes = await fetchJson<{ ok: boolean; data: Array<{ id: string; title: string }> }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: canarySessionToken,
            op: 'data.query',
            payload: { collection: 'tasks' },
          }),
        },
      );
      assert.equal(queryRes.status, 200);
      assert.equal(queryRes.data.ok, true);
      assert.ok(queryRes.data.data.some((t) => t.id === createdTaskId));

      const collectionsPath = resolve(
        WORKSPACE_ROOT,
        'instances/canary-demo-default/data/collections.json',
      );
      assert.equal(existsSync(collectionsPath), true);
      const diskCollections = JSON.parse(await readFile(collectionsPath, 'utf8')) as {
        tasks: Array<{ id: string; title: string }>;
      };
      assert.ok(diskCollections.tasks.some((t) => t.id === createdTaskId));

      // data.delete
      const deleteRes = await fetchJson<{ ok: boolean; data: boolean }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: canarySessionToken,
            op: 'data.delete',
            payload: { collection: 'tasks', id: createdTaskId },
          }),
        },
      );
      assert.equal(deleteRes.status, 200);
      assert.equal(deleteRes.data.ok, true);
      assert.equal(deleteRes.data.data, true);

      const diskAfterDelete = JSON.parse(await readFile(collectionsPath, 'utf8')) as {
        tasks: Array<{ id: string }>;
      };
      assert.equal(
        diskAfterDelete.tasks.some((t) => t.id === createdTaskId),
        false,
      );

      // context.query server-side scope enforcement
      const ctxRes = await fetchJson<{ ok: boolean; data: ContextSelectionResult }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: canarySessionToken,
            op: 'context.query',
            payload: { query: 'rotina foco e2e pessoas contato restrito' },
          }),
        },
      );
      assert.equal(ctxRes.status, 200);
      assert.equal(ctxRes.data.ok, true);
      assert.ok(
        ctxRes.data.data.snippets.some((s) => s.folder === 'rotinas' && s.content.includes('MARCADOR_AUTORIZADO_ROTINAS')),
        'context.query deveria retornar conceito da pasta autorizada rotinas',
      );
      assert.equal(
        ctxRes.data.data.snippets.some((s) => s.folder === 'pessoas'),
        false,
        'context.query NUNCA pode retornar pasta pessoas não autorizada no manifest.json',
      );
      assert.ok(
        !ctxRes.rawText.includes('SEGREDO_PESSOAS_NAO_AUTORIZADO'),
        'Conteúdo de pasta não autorizada vazou no context.query!',
      );

      // reportError
      const errRes = await fetchJson<{ ok: boolean; data: { recorded: boolean } }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: canarySessionToken,
            op: 'reportError',
            payload: {
              message: 'Erro de teste E2E reportado com sucesso',
              source: 'verifyE2E',
            },
          }),
        },
      );
      assert.equal(errRes.status, 200);
      assert.equal(errRes.data.ok, true);

      return 'token inválido=401, CRUD persistido em collections.json, escopo pessoas bloqueado, reportError=ok';
    });

    // ========================================================================
    // 8. Gate validateAppCode
    // ========================================================================
    await runCheck('8. Gate estático validateAppCode', async () => {
      const canaryCheck = validateAppCode(CANARY_APP_JS);
      assert.equal(canaryCheck.ok, true, `CANARY_APP_JS deveria passar: ${canaryCheck.errors.join('; ')}`);

      const jsxCheck = validateAppCode('window.App = function App() { return <div>JSX</div>; };');
      assert.equal(jsxCheck.ok, false, 'JSX deve ser rejeitado');

      const fetchCheck = validateAppCode(
        "window.App = function App() { fetch('https://example.com'); return null; };",
      );
      assert.equal(fetchCheck.ok, false, 'fetch( deve ser rejeitado');

      const lsCheck = validateAppCode(
        "window.App = function App() { localStorage.setItem('x', '1'); return null; };",
      );
      assert.equal(lsCheck.ok, false, 'localStorage deve ser rejeitado');

      const importCheck = validateAppCode(
        "import { h } from 'preact';\nwindow.App = function App() { return null; };",
      );
      assert.equal(importCheck.ok, false, 'import deve ser rejeitado');

      return 'CANARY_APP_JS aceito; JSX, fetch(, localStorage e import rejeitados';
    });

    // ========================================================================
    // 9. Painel Avançado (/api/advanced)
    // ========================================================================
    await runCheck('9. Painel Avançado: arquivos, traversal, index regen, scopes/rotação, diff e ZIP', async () => {
      // List personal files
      const personalFilesRes = await fetchJson<{ files: HarnessFileEntry[] }>(
        `${baseUrl}/api/advanced/files?target=personal`,
      );
      assert.equal(personalFilesRes.status, 200);
      assert.ok(personalFilesRes.data.files.some((f) => f.path === 'personal/private/agent.md'));
      assert.equal(
        personalFilesRes.data.files.some((f) => f.path.startsWith('personal/.staging/')),
        false,
        '.staging não deve ser exposto na listagem do painel avançado',
      );

      // List app files
      const appFilesRes = await fetchJson<{ files: HarnessFileEntry[] }>(
        `${baseUrl}/api/advanced/files?target=app&appId=${CANARY_APP_ID}`,
      );
      assert.equal(appFilesRes.status, 200);
      assert.ok(
        appFilesRes.data.files.some((f) => f.path === `apps/${CANARY_APP_ID}/draft/manifest.json`),
      );
      assert.ok(
        appFilesRes.data.files.some((f) => f.path === `apps/${CANARY_APP_ID}/draft/ui/app.js`),
      );

      // Path traversal must be blocked
      const traversalRes = await fetchJson<{ error: string }>(
        `${baseUrl}/api/advanced/file?path=${encodeURIComponent('../../package.json')}`,
      );
      assert.ok(
        traversalRes.status === 400 || traversalRes.status === 403,
        `Traversal deveria retornar 400/403, recebeu ${traversalRes.status}`,
      );

      // PUT /api/advanced/file on private OKF regenerates index.md
      const advConceptRel = 'personal/private/okf/projetos/projeto-painel-avancado.md';
      const advConceptMd = [
        '---',
        'id: "projeto-painel-avancado"',
        'title: "Projeto Painel Avançado"',
        'folder: "projetos"',
        'tags: ["avancado", "e2e"]',
        'summary: "Criado via PUT /api/advanced/file"',
        `updatedAt: "${new Date().toISOString()}"`,
        'source: "advanced"',
        'editedByUser: true',
        '---',
        '',
        'Conteúdo salvo pelo editor avançado.',
        '',
      ].join('\n');

      const putFileRes = await fetchJson<{ ok: boolean }>(`${baseUrl}/api/advanced/file`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: advConceptRel, content: advConceptMd }),
      });
      assert.equal(putFileRes.status, 200);
      assert.equal(putFileRes.data.ok, true);

      const regenRootIdx = await readFile(
        resolve(WORKSPACE_ROOT, 'personal/private/okf/index.md'),
        'utf8',
      );
      assertPosixLinksOnly(regenRootIdx, 'personal/private/okf/index.md (após PUT avançado)');
      assert.ok(regenRootIdx.includes('Projeto Painel Avançado'));
      assert.ok(regenRootIdx.includes('(./projetos/projeto-painel-avancado.md)'));

      // PUT /api/advanced/app/canary-demo/scopes updates manifest.json and rotates sessionToken
      const oldToken = canarySessionToken;
      const scopesRes = await fetchJson<{ manifest: AppManifest; sessionToken: string }>(
        `${baseUrl}/api/advanced/app/${CANARY_APP_ID}/scopes`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestedPersonalScopes: ['perfil'] }),
        },
      );
      assert.equal(scopesRes.status, 200);
      assert.deepEqual(scopesRes.data.manifest.requestedPersonalScopes, ['perfil']);
      assert.notEqual(scopesRes.data.sessionToken, oldToken, 'sessionToken deveria ser rotacionado');

      const manifestDisk = JSON.parse(
        await readFile(resolve(WORKSPACE_ROOT, `apps/${CANARY_APP_ID}/draft/manifest.json`), 'utf8'),
      ) as AppManifest;
      assert.deepEqual(manifestDisk.requestedPersonalScopes, ['perfil']);

      // Old token must fail on bridge now
      const oldTokenBridge = await fetchJson<{ ok: boolean; error?: string }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: oldToken,
            op: 'data.query',
            payload: { collection: 'tasks' },
          }),
        },
      );
      assert.equal(oldTokenBridge.status, 401);
      assert.equal(oldTokenBridge.data.ok, false);

      // New token works and enforces narrowed scope (rotinas no longer returned)
      const newTokenCtx = await fetchJson<{ ok: boolean; data: ContextSelectionResult }>(
        `${baseUrl}/api/bridge/${CANARY_APP_ID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sessionToken: scopesRes.data.sessionToken,
            op: 'context.query',
            payload: { query: 'rotina foco e2e' },
          }),
        },
      );
      assert.equal(newTokenCtx.status, 200);
      assert.equal(newTokenCtx.data.ok, true);
      assert.equal(
        newTokenCtx.data.data.snippets.some((s) => s.folder === 'rotinas'),
        false,
        'Após remover rotinas do escopo, context.query não deve retornar rotinas',
      );

      // GET /api/advanced/app/canary-demo/diff
      const diffRes = await fetchJson<{
        baseLabel: string;
        targetLabel: string;
        diffs: Array<{ path: string; status: string }>;
      }>(`${baseUrl}/api/advanced/app/${CANARY_APP_ID}/diff`);
      assert.equal(diffRes.status, 200);
      assert.ok(diffRes.data.baseLabel.length > 0);
      assert.ok(diffRes.data.diffs.some((d) => d.path === 'manifest.json'));

      // Export ZIP: app
      const appZipHttp = await fetch(
        `${baseUrl}/api/advanced/export?target=app&appId=${CANARY_APP_ID}`,
      );
      assert.equal(appZipHttp.status, 200);
      assert.ok((appZipHttp.headers.get('content-type') || '').includes('application/zip'));
      const appZipBytes = new Uint8Array(await appZipHttp.arrayBuffer());
      const appZipFiles = unzipSync(appZipBytes);
      assert.ok('manifest.json' in appZipFiles, 'ZIP do app deve conter manifest.json');
      assert.ok('ui/app.js' in appZipFiles, 'ZIP do app deve conter ui/app.js');
      assert.ok(strFromU8(appZipFiles['manifest.json']).includes(CANARY_APP_ID));

      // Export ZIP: personal-private
      const personalZipHttp = await fetch(
        `${baseUrl}/api/advanced/export?target=personal-private`,
      );
      assert.equal(personalZipHttp.status, 200);
      assert.ok((personalZipHttp.headers.get('content-type') || '').includes('application/zip'));
      const personalZipBytes = new Uint8Array(await personalZipHttp.arrayBuffer());
      const personalZipFiles = unzipSync(personalZipBytes);
      assert.ok('agent.md' in personalZipFiles, 'ZIP pessoal deve conter agent.md');
      assert.ok('okf/index.md' in personalZipFiles, 'ZIP pessoal deve conter okf/index.md');
      assert.ok(
        'okf/projetos/projeto-painel-avancado.md' in personalZipFiles,
        'ZIP pessoal deve conter o conceito salvo via editor avançado',
      );

      return `traversal=${traversalRes.status}, token rotacionado, diff=${diffRes.data.diffs.length} arquivo(s), ZIPs válidos (${Object.keys(appZipFiles).length} e ${Object.keys(personalZipFiles).length} arquivos)`;
    });

    console.log(
      `\n[FANYA E2E] SUCESSO: ${passedChecks.length}/${passedChecks.length} verificações passaram 100%!`,
    );
  } finally {
    await stopServer(server);

    // Restore process env
    for (const [key, val] of Object.entries(envBackup)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }

    // 10. Clean up workspace/ created during verification so the user starts fresh
    await rm(WORKSPACE_ROOT, { recursive: true, force: true });
    console.log('[FANYA E2E] Pasta workspace/ limpa com sucesso no finally.');
  }
}

main().catch((err) => {
  console.error('\n[FANYA E2E] FALHA NA VERIFICAÇÃO:', err);
  process.exit(1);
});

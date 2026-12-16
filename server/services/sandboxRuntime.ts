import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import type { AppManifest, AppSummary } from '../../shared/contracts.js';
import { REPO_ROOT, toSafeSlug } from './fsUtils.js';
import { harnessStorage } from './harnessStorage.js';
import { instanceStore } from './instanceStore.js';

// ============================================================================
// Session Token Management & AI Rate Limiter (In-Memory)
// ============================================================================

const sessionTokens = new Map<string, string>();
const aiRateBuckets = new Map<string, number[]>();

const AI_RATE_LIMIT_MAX = 10;
const AI_RATE_LIMIT_WINDOW_MS = 60_000;

function normalizeAppId(appId: string): string {
  return toSafeSlug(appId, 'app');
}

export function issueSessionToken(appId: string): string {
  const safeId = normalizeAppId(appId);
  const existing = sessionTokens.get(safeId);
  if (existing) {
    return existing;
  }
  const token = randomBytes(24).toString('hex');
  sessionTokens.set(safeId, token);
  return token;
}

export function validateSessionToken(appId: string, token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const safeId = normalizeAppId(appId);
  const expected = sessionTokens.get(safeId);
  if (!expected) return false;

  const actualBuf = Buffer.from(token, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function rotateSessionToken(appId: string): string {
  const safeId = normalizeAppId(appId);
  const previous = sessionTokens.get(safeId);
  if (previous) {
    aiRateBuckets.delete(previous);
  }
  const next = randomBytes(24).toString('hex');
  sessionTokens.set(safeId, next);
  return next;
}

export function revokeSessionToken(appId: string): void {
  const safeId = normalizeAppId(appId);
  const previous = sessionTokens.get(safeId);
  if (previous) {
    aiRateBuckets.delete(previous);
  }
  sessionTokens.delete(safeId);
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export function checkAiRateLimit(
  sessionToken: string,
  maxRequests = AI_RATE_LIMIT_MAX,
  windowMs = AI_RATE_LIMIT_WINDOW_MS,
): RateLimitResult {
  const now = Date.now();
  const cutoff = now - windowMs;
  const timestamps = (aiRateBuckets.get(sessionToken) ?? []).filter((ts) => ts > cutoff);

  if (timestamps.length >= maxRequests) {
    aiRateBuckets.set(sessionToken, timestamps);
    const oldest = timestamps[0] ?? now;
    const retryAfterMs = Math.max(1000, oldest + windowMs - now);
    return { allowed: false, remaining: 0, retryAfterMs };
  }

  timestamps.push(now);
  aiRateBuckets.set(sessionToken, timestamps);
  return {
    allowed: true,
    remaining: Math.max(0, maxRequests - timestamps.length),
    retryAfterMs: 0,
  };
}

// ============================================================================
// Offline Sandbox Vendor Bundle Loader
// ============================================================================

let cachedVendorBundle: string | null = null;

function getSandboxVendorBundle(): string {
  if (cachedVendorBundle !== null) {
    return cachedVendorBundle;
  }
  const vendorPath = resolve(REPO_ROOT, 'server/assets/sandbox-vendor.iife.js');
  cachedVendorBundle = readFileSync(vendorPath, 'utf8');
  return cachedVendorBundle;
}

// ============================================================================
// Local Design Kit CSS (Zero External CDNs or Fonts)
// ============================================================================

export const SANDBOX_DESIGN_KIT_CSS = `
:root {
  --bg: #ffffff;
  --surface: #ffffff;
  --surface-2: #f7f7f8;
  --border: #e4e4e7;
  --border-strong: #d4d4d8;
  --text: #18181b;
  --text-muted: #52525b;
  --text-subtle: #71717a;
  --primary: #18181b;
  --primary-hover: #27272a;
  --primary-soft: #f4f4f5;
  --success: #166534;
  --success-soft: #f0fdf4;
  --warning: #92400e;
  --warning-soft: #fffbeb;
  --danger: #b91c1c;
  --danger-soft: #fef2f2;
  --radius-sm: 6px;
  --radius: 8px;
  --radius-lg: 8px;
  --shadow-sm: 0 1px 2px rgba(24, 24, 27, 0.04);
  --shadow: 0 2px 8px rgba(24, 24, 27, 0.06);
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

*, *::before, *::after {
  box-sizing: border-box;
}

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--text);
  font-family: var(--font-sans);
  font-size: 15px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

#app-root {
  min-height: 100vh;
}

.app-shell {
  max-width: 980px;
  margin: 0 auto;
  padding: 20px;
}

.app-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 20px;
}

.app-title {
  margin: 0;
  font-size: 1.45rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: var(--text);
}

.app-subtitle {
  margin: 4px 0 0;
  font-size: 0.92rem;
  color: var(--text-muted);
}

.section-title {
  margin: 0 0 12px;
  font-size: 1rem;
  font-weight: 600;
  color: var(--text);
}

.stack {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.between {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.wrap {
  flex-wrap: wrap;
}

.grid {
  display: grid;
  gap: 14px;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 14px;
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 14px;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow-sm);
  padding: 16px;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 12px;
}

.stat-card {
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 14px 16px;
}

.stat-label {
  font-size: 0.8rem;
  font-weight: 500;
  color: var(--text-subtle);
}

.stat-value {
  margin-top: 4px;
  font-size: 1.5rem;
  font-weight: 700;
  color: var(--text);
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text);
  font-family: inherit;
  font-size: 0.88rem;
  font-weight: 600;
  padding: 8px 14px;
  border-radius: var(--radius-sm);
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.05s ease;
}

.btn:hover:not(:disabled) {
  background: var(--surface-2);
}

.btn:active:not(:disabled) {
  transform: translateY(1px);
}

.btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.btn-primary {
  background: var(--primary);
  border-color: var(--primary);
  color: #ffffff;
}

.btn-primary:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}

.btn-secondary {
  background: var(--surface-2);
  border-color: var(--border);
  color: var(--text);
}

.btn-secondary:hover:not(:disabled) {
  background: #ececef;
  border-color: var(--border-strong);
}

.btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--text-muted);
}

.btn-ghost:hover:not(:disabled) {
  background: var(--surface-2);
  color: var(--text);
}

.btn-danger {
  background: var(--danger-soft);
  border-color: #fecaca;
  color: var(--danger);
}

.btn-danger:hover:not(:disabled) {
  background: #fee2e2;
}

.btn-sm {
  font-size: 0.8rem;
  padding: 5px 10px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.label {
  font-size: 0.82rem;
  font-weight: 600;
  color: var(--text-muted);
}

.input, .textarea, .select {
  width: 100%;
  font-family: inherit;
  font-size: 0.92rem;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-sm);
  padding: 8px 11px;
  outline: none;
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.input:focus, .textarea:focus, .select:focus {
  border-color: var(--primary);
  box-shadow: 0 0 0 2px rgba(24, 24, 27, 0.12);
}

.textarea {
  min-height: 84px;
  resize: vertical;
}

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 0.75rem;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: var(--radius-sm);
  background: var(--surface-2);
  color: var(--text-muted);
  border: 1px solid var(--border);
}

.badge-primary {
  background: var(--primary-soft);
  color: var(--text);
  border-color: var(--border-strong);
}

.badge-success {
  background: var(--success-soft);
  color: var(--success);
  border-color: #bbf7d0;
}

.badge-warning {
  background: var(--warning-soft);
  color: var(--warning);
  border-color: #fde68a;
}

.badge-danger {
  background: var(--danger-soft);
  color: var(--danger);
  border-color: #fecaca;
}

.alert {
  padding: 12px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.88rem;
}

.alert-info {
  background: var(--surface-2);
  border-color: var(--border);
  color: var(--text);
}

.alert-success {
  background: var(--success-soft);
  border-color: #bbf7d0;
  color: var(--success);
}

.alert-warning {
  background: var(--warning-soft);
  border-color: #fde68a;
  color: var(--warning);
}

.alert-danger {
  background: var(--danger-soft);
  border-color: #fecaca;
  color: var(--danger);
}

.list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 11px 13px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.88rem;
}

.table th, .table td {
  text-align: left;
  padding: 9px 10px;
  border-bottom: 1px solid var(--border);
}

.table th {
  font-size: 0.78rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--text-subtle);
  font-weight: 600;
}

.empty-state {
  text-align: center;
  padding: 28px 16px;
  color: var(--text-subtle);
  background: var(--surface-2);
  border: 1px dashed var(--border-strong);
  border-radius: var(--radius);
  font-size: 0.9rem;
}

.muted {
  color: var(--text-muted);
}

.text-sm {
  font-size: 0.84rem;
}

.mono {
  font-family: var(--font-mono);
}

.divider {
  height: 1px;
  background: var(--border);
  margin: 12px 0;
}

.fanya-crash-box {
  margin: 24px auto;
  max-width: 560px;
  background: var(--danger-soft);
  border: 1px solid #fecaca;
  border-radius: var(--radius);
  padding: 18px;
  color: var(--danger);
}

.fanya-crash-box h2 {
  margin: 0 0 6px;
  font-size: 1.05rem;
}

.fanya-crash-box pre {
  margin: 10px 0 0;
  padding: 10px;
  border-radius: var(--radius-sm);
  background: rgba(255, 255, 255, 0.75);
  color: #7f1d1d;
  font-size: 0.78rem;
  overflow-x: auto;
  white-space: pre-wrap;
}

@media (max-width: 680px) {
  .app-shell {
    padding: 14px;
  }
  .grid-2, .grid-3 {
    grid-template-columns: 1fr;
  }
}
`.trim();

// ============================================================================
// Static Pre-Preview Validation Gate (<50ms)
// ============================================================================

export interface AppCodeValidationResult {
  ok: boolean;
  errors: string[];
}

const FORBIDDEN_PATTERNS: ReadonlyArray<{ pattern: RegExp; message: string }> = [
  {
    pattern: /(?:^|\n)\s*import\s+(?:[\w*{}\s,'"]+\s+from\s+|['"])/,
    message:
      'Sintaxe ES "import" não é permitida no sandbox. Use window.preactHooks e window.html diretamente.',
  },
  {
    pattern: /\bimport\s*\(/,
    message: 'Importação dinâmica import() não é permitida no sandbox.',
  },
  {
    pattern: /(?:^|\n)\s*export\s+(?:default|const|let|var|function|class|\{)/,
    message:
      'Sintaxe ES "export" não é permitida no sandbox. Defina function App() ou atribua window.App = function App() { ... }.',
  },
  {
    pattern: /\blocalStorage\b/,
    message: 'localStorage não é permitido no sandbox. Use window.harness.data.* para persistência.',
  },
  {
    pattern: /\bsessionStorage\b/,
    message:
      'sessionStorage não é permitido no sandbox. Use window.harness.data.* para persistência.',
  },
  {
    pattern: /\bfetch\s*\(/,
    message:
      'fetch() é bloqueado pela CSP do sandbox. Use window.harness.data.*, window.harness.context.query ou window.harness.ai.suggest.',
  },
  {
    pattern: /\bXMLHttpRequest\b/,
    message: 'XMLHttpRequest é bloqueado pela CSP do sandbox. Use window.harness.*.',
  },
  {
    pattern: /\bdocument\.cookie\b/,
    message: 'document.cookie não é permitido no sandbox.',
  },
];

const APP_DEFINITION_PATTERNS: readonly RegExp[] = [
  /\bfunction\s+App\s*\(/,
  /\b(?:window|globalThis|self)\.App\s*=/,
  /\b(?:const|let|var)\s+App\s*=/,
];

export function validateAppCode(appJs: string): AppCodeValidationResult {
  const errors: string[] = [];

  if (typeof appJs !== 'string' || appJs.trim().length === 0) {
    return { ok: false, errors: ['O código ui/app.js está vazio.'] };
  }

  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.pattern.test(appJs)) {
      errors.push(rule.message);
    }
  }

  const definesApp = APP_DEFINITION_PATTERNS.some((pattern) => pattern.test(appJs));
  if (!definesApp) {
    errors.push(
      'O código deve definir o componente raiz via "function App() { ... }" ou "window.App = function App() { ... }".',
    );
  }

  try {
    new vm.Script(appJs, { filename: 'ui/app.js' });
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const jsxHint = rawMsg.includes("Unexpected token '<'")
      ? ' (Parece JSX — use tagged templates html`<div>...</div>` da window.html em vez de JSX!)'
      : '';
    errors.push(`Erro de sintaxe em ui/app.js: ${rawMsg}${jsxHint}`);
  }

  return { ok: errors.length === 0, errors };
}

// ============================================================================
// Srcdoc Builder
// ============================================================================

export interface BuildAppSrcdocParams {
  appId: string;
  sessionToken: string;
  stylesCss: string;
  appJs: string;
  title?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeForStyleTag(css: string): string {
  return (css ?? '').replace(/<\/style/gi, '<\\/style');
}

function escapeForScriptTag(js: string): string {
  return (js ?? '').replace(/<\/script/gi, '<\\/script');
}

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildAppSrcdoc(params: BuildAppSrcdocParams): string {
  const safeTitle = escapeHtml(params.title || params.appId || 'FANYA App');
  const vendorScript = escapeForScriptTag(getSandboxVendorBundle());
  const safeCss = escapeForStyleTag(params.stylesCss || '');
  const safeAppJs = escapeForScriptTag(params.appJs || '');

  const appIdLiteral = safeJsonLiteral(params.appId);
  const tokenLiteral = safeJsonLiteral(params.sessionToken);

  const bootstrapScript = `
(function () {
  'use strict';

  var __APP_ID__ = ${appIdLiteral};
  var __SESSION_TOKEN__ = ${tokenLiteral};
  var __pending = new Map();
  var __seq = 0;

  function __nextRequestId() {
    __seq += 1;
    return 'req_' + Date.now().toString(36) + '_' + __seq;
  }

  function __callBridge(op, payload, timeoutMs) {
    var requestId = __nextRequestId();
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        __pending.delete(requestId);
        reject(new Error('Tempo esgotado na operação "' + op + '" (' + timeoutMs + 'ms).'));
      }, timeoutMs);

      __pending.set(requestId, {
        resolve: function (value) {
          clearTimeout(timer);
          resolve(value);
        },
        reject: function (err) {
          clearTimeout(timer);
          reject(err);
        }
      });

      try {
        window.parent.postMessage(
          {
            type: 'fanya:rpc',
            requestId: requestId,
            sessionToken: __SESSION_TOKEN__,
            appId: __APP_ID__,
            op: op,
            payload: payload
          },
          '*'
        );
      } catch (postErr) {
        clearTimeout(timer);
        __pending.delete(requestId);
        reject(postErr);
      }
    });
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || typeof msg !== 'object' || typeof msg.requestId !== 'string') return;
    var entry = __pending.get(msg.requestId);
    if (!entry) return;
    __pending.delete(msg.requestId);
    if (msg.ok) {
      entry.resolve(msg.data);
    } else {
      entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Falha na ponte do sandbox.'));
    }
  });

  function __reportError(errorLike, sourceLabel) {
    var message = 'Erro inesperado no aplicativo.';
    var stack = '';
    if (errorLike instanceof Error) {
      message = errorLike.message || message;
      stack = errorLike.stack || '';
    } else if (typeof errorLike === 'string') {
      message = errorLike;
    } else if (errorLike && typeof errorLike === 'object') {
      if (typeof errorLike.message === 'string') message = errorLike.message;
      if (typeof errorLike.stack === 'string') stack = errorLike.stack;
    }

    try {
      window.parent.postMessage(
        {
          type: 'fanya:rpc',
          requestId: __nextRequestId(),
          sessionToken: __SESSION_TOKEN__,
          appId: __APP_ID__,
          op: 'reportError',
          payload: {
            message: message,
            stack: stack,
            source: sourceLabel || 'runtime'
          }
        },
        '*'
      );
    } catch (_ignored) {
      // ignore postMessage failure during error reporting
    }
    return Promise.resolve({ ok: true });
  }

  var harnessApi = Object.freeze({
    data: Object.freeze({
      query: function (collection, filter) {
        return __callBridge('data.query', { collection: collection, filter: filter }, 5000);
      },
      upsert: function (collection, doc) {
        return __callBridge('data.upsert', { collection: collection, doc: doc }, 5000);
      },
      delete: function (collection, id) {
        return __callBridge('data.delete', { collection: collection, id: id }, 5000);
      }
    }),
    ai: Object.freeze({
      suggest: function (promptOrInput, context) {
        var payload =
          promptOrInput && typeof promptOrInput === 'object'
            ? { prompt: String(promptOrInput.prompt || ''), context: promptOrInput.context }
            : { prompt: String(promptOrInput || ''), context: context };
        return __callBridge('ai.suggest', payload, 30000);
      }
    }),
    context: Object.freeze({
      query: function (queryOrInput) {
        var payload =
          queryOrInput && typeof queryOrInput === 'object'
            ? { query: String(queryOrInput.query || ''), maxChars: queryOrInput.maxChars }
            : { query: String(queryOrInput || '') };
        return __callBridge('context.query', payload, 5000);
      }
    }),
    reportError: function (err, sourceLabel) {
      return __reportError(err, sourceLabel || 'app');
    }
  });

  Object.defineProperty(window, 'harness', {
    value: harnessApi,
    writable: false,
    configurable: false,
    enumerable: true
  });

  window.onerror = function (message, source, lineno, colno, error) {
    var msgText = error && error.message ? error.message : String(message || 'Erro de execução');
    var stackText =
      (error && error.stack) ||
      (String(source || 'ui/app.js') + ':' + String(lineno || 0) + ':' + String(colno || 0));
    __reportError({ message: msgText, stack: stackText }, 'window.onerror');
    return false;
  };

  window.onunhandledrejection = function (event) {
    var reason = event && event.reason;
    __reportError(reason || 'Promise rejeitada sem tratamento.', 'unhandledrejection');
  };

  function __mountFanyaApp() {
    var rootEl = document.getElementById('app-root');
    if (!rootEl) return;

    var preactLib = window.preact;
    var h = preactLib && preactLib.h;
    var render = preactLib && preactLib.render;
    var Component = preactLib && preactLib.Component;

    if (!h || !render || !Component) {
      __reportError('Runtime Preact indisponível no sandbox.', 'bootstrap');
      return;
    }

    var RootApp = window.App;
    if (typeof RootApp !== 'function') {
      __reportError(
        'O aplicativo não definiu window.App ou function App().',
        'bootstrap'
      );
      rootEl.innerHTML =
        '<div class="fanya-crash-box"><h2>Não foi possível iniciar o app</h2><p>O componente raiz <code>window.App</code> não foi encontrado.</p></div>';
      return;
    }

    function FanyaErrorBoundary(props) {
      Component.call(this, props);
      this.state = { error: null };
    }
    FanyaErrorBoundary.prototype = Object.create(Component.prototype);
    FanyaErrorBoundary.prototype.constructor = FanyaErrorBoundary;
    FanyaErrorBoundary.getDerivedStateFromError = function (error) {
      return { error: error };
    };
    FanyaErrorBoundary.prototype.componentDidCatch = function (error) {
      __reportError(error, 'ErrorBoundary');
    };
    FanyaErrorBoundary.prototype.render = function () {
      if (this.state.error) {
        var err = this.state.error;
        var msg = (err && err.message) || String(err);
        var stack = (err && err.stack) || '';
        return h(
          'div',
          { className: 'fanya-crash-box' },
          h('h2', null, 'Ops! O aplicativo encontrou um erro ao renderizar.'),
          h('p', null, msg),
          stack ? h('pre', null, stack) : null
        );
      }
      return this.props.children;
    };

    try {
      render(h(FanyaErrorBoundary, null, h(RootApp, null)), rootEl);
      window.parent.postMessage(
        {
          type: 'fanya:ready',
          token: __SESSION_TOKEN__,
          sessionToken: __SESSION_TOKEN__,
          appId: __APP_ID__
        },
        '*'
      );
    } catch (mountErr) {
      __reportError(mountErr, 'mount');
    }
  }

  if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', __mountFanyaApp);
  } else {
    __mountFanyaApp();
  }
})();
`.trim();

  const userAppScript = `
${safeAppJs}
if (typeof window.App !== 'function' && typeof App === 'function') {
  window.App = App;
}
`.trim();

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';" />
  <title>${safeTitle}</title>
  <style>${SANDBOX_DESIGN_KIT_CSS}</style>
  <style>${safeCss}</style>
</head>
<body>
  <div id="app-root"></div>
  <script>${vendorScript}</script>
  <script>${bootstrapScript}</script>
  <script>${userAppScript}</script>
</body>
</html>`;
}

// ============================================================================
// Static Canary App (1-Shot Reference + Sandbox Self-Test)
// ============================================================================

export const CANARY_APP_ID = 'canary-demo';

export const CANARY_APP_CSS = `
.canary-hero {
  background: var(--surface-2);
  border-color: var(--border);
}

.task-done {
  text-decoration: line-through;
  color: var(--text-subtle);
}

.snippet-card {
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 0.85rem;
}

.ai-reply-box {
  white-space: pre-wrap;
  background: var(--surface-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 12px;
  font-size: 0.88rem;
  color: var(--text);
}
`.trim();

export const CANARY_APP_JS = `
const { useState, useEffect } = window.preactHooks;
const html = window.html;

window.App = function App() {
  const [tasks, setTasks] = useState([]);
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState('media');
  const [loading, setLoading] = useState(true);
  const [statusMessage, setStatusMessage] = useState('');
  const [contextSnippets, setContextSnippets] = useState([]);
  const [contextLoading, setContextLoading] = useState(false);
  const [aiSuggestion, setAiSuggestion] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState('');
  const [simulateCrash, setSimulateCrash] = useState(false);

  if (simulateCrash) {
    throw new Error('Erro simulado propositalmente pelo App Canário para testar o fluxo "Propor correção".');
  }

  async function loadTasks() {
    setLoading(true);
    try {
      const items = await window.harness.data.query('tasks');
      setTasks(Array.isArray(items) ? items : []);
    } catch (err) {
      setStatusMessage('Falha ao carregar tarefas: ' + (err && err.message ? err.message : String(err)));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadTasks();
  }, []);

  async function handleAddTask(event) {
    event.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    try {
      const created = await window.harness.data.upsert('tasks', {
        title: cleanTitle,
        priority: priority,
        done: false
      });
      setTasks((prev) => [created, ...prev]);
      setTitle('');
      setStatusMessage('Tarefa salva com sucesso no armazenamento local.');
    } catch (err) {
      setStatusMessage('Erro ao salvar: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function handleToggleTask(task) {
    try {
      const updated = await window.harness.data.upsert('tasks', {
        id: task.id,
        title: task.title,
        priority: task.priority || 'media',
        done: !task.done
      });
      setTasks((prev) => prev.map((item) => (item.id === task.id ? updated : item)));
    } catch (err) {
      setStatusMessage('Erro ao atualizar: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function handleDeleteTask(id) {
    try {
      await window.harness.data.delete('tasks', id);
      setTasks((prev) => prev.filter((item) => item.id !== id));
      setStatusMessage('Tarefa removida.');
    } catch (err) {
      setStatusMessage('Erro ao remover: ' + (err && err.message ? err.message : String(err)));
    }
  }

  async function handleQueryContext() {
    setContextLoading(true);
    try {
      const result = await window.harness.context.query('rotinas projetos foco perfil');
      const snippets = result && Array.isArray(result.snippets) ? result.snippets : [];
      setContextSnippets(snippets);
      setStatusMessage(
        snippets.length > 0
          ? 'Carregados ' + snippets.length + ' trechos autorizados da sua memória pessoal.'
          : 'Nenhum trecho encontrado nos escopos autorizados ainda.'
      );
    } catch (err) {
      setStatusMessage('Erro ao consultar memória: ' + (err && err.message ? err.message : String(err)));
    } finally {
      setContextLoading(false);
    }
  }

  async function handleAskAi() {
    setAiLoading(true);
    setAiError('');
    try {
      const openTasks = tasks.filter((t) => !t.done).map((t) => '- ' + t.title + ' (' + (t.priority || 'media') + ')');
      const promptText = openTasks.length > 0
        ? 'Sugira uma ordem objetiva de foco para estas tarefas abertas:\\n' + openTasks.join('\\n')
        : 'Dê uma sugestão curta de rotina para começar bem o dia.';
      const reply = await window.harness.ai.suggest(promptText, { totalTasks: tasks.length });
      setAiSuggestion(reply && reply.text ? reply.text : String(reply || ''));
    } catch (err) {
      setAiError(err && err.message ? err.message : 'Não foi possível obter sugestão da IA.');
    } finally {
      setAiLoading(false);
    }
  }

  const completedCount = tasks.filter((t) => t.done).length;
  const pendingCount = tasks.length - completedCount;

  return html\`
    <div class="app-shell stack">
      <header class="card canary-hero">
        <div class="app-header" style="margin-bottom: 0;">
          <div>
            <div class="row wrap">
              <h1 class="app-title">App Canário FANYA</h1>
              <span class="badge badge-primary">Sandbox Ativo</span>
            </div>
            <p class="app-subtitle">
              Valida persistência local, leitura autorizada do OKF, sugestão de IA e recuperação automática de erros.
            </p>
          </div>
          <button
            type="button"
            class="btn btn-danger btn-sm"
            onClick=\${() => setSimulateCrash(true)}
          >
            Simular erro
          </button>
        </div>
      </header>

      <section class="grid-3">
        <div class="stat-card">
          <div class="stat-label">Total de tarefas</div>
          <div class="stat-value">\${tasks.length}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Pendentes</div>
          <div class="stat-value">\${pendingCount}</div>
        </div>
        <div class="stat-card">
          <div class="stat-label">Concluídas</div>
          <div class="stat-value">\${completedCount}</div>
        </div>
      </section>

      \${statusMessage
        ? html\`<div class="alert alert-info">\${statusMessage}</div>\`
        : null}

      <section class="card stack">
        <h2 class="section-title" style="margin-bottom: 0;">Nova tarefa</h2>
        <form class="row wrap" onSubmit=\${handleAddTask}>
          <input
            class="input"
            style="flex: 1 1 220px;"
            type="text"
            placeholder="Ex.: Revisar prioridades da semana"
            value=\${title}
            onInput=\${(e) => setTitle(e.target.value)}
          />
          <select
            class="select"
            style="width: auto; min-width: 130px;"
            value=\${priority}
            onChange=\${(e) => setPriority(e.target.value)}
          >
            <option value="alta">Alta</option>
            <option value="media">Média</option>
            <option value="baixa">Baixa</option>
          </select>
          <button type="submit" class="btn btn-primary">Adicionar</button>
        </form>

        \${loading
          ? html\`<div class="empty-state">Carregando registros salvos...</div>\`
          : tasks.length === 0
            ? html\`<div class="empty-state">Nenhuma tarefa registrada ainda.</div>\`
            : html\`
                <div class="list">
                  \${tasks.map(
                    (task) => html\`
                      <div class="list-item" key=\${task.id}>
                        <label class="row" style="cursor: pointer; flex: 1;">
                          <input
                            type="checkbox"
                            checked=\${Boolean(task.done)}
                            onChange=\${() => handleToggleTask(task)}
                          />
                          <span class=\${task.done ? 'task-done' : ''}>\${task.title}</span>
                          <span class=\${
                            task.priority === 'alta'
                              ? 'badge badge-danger'
                              : task.priority === 'baixa'
                                ? 'badge badge-success'
                                : 'badge badge-warning'
                          }>
                            \${task.priority || 'media'}
                          </span>
                        </label>
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          onClick=\${() => handleDeleteTask(task.id)}
                        >
                          Remover
                        </button>
                      </div>
                    \`
                  )}
                </div>
              \`}
      </section>

      <section class="grid-2">
        <div class="card stack">
          <div class="card-header" style="margin-bottom: 0;">
            <h2 class="section-title" style="margin: 0;">Memória Pessoal (OKF)</h2>
            <button
              type="button"
              class="btn btn-secondary btn-sm"
              disabled=\${contextLoading}
              onClick=\${handleQueryContext}
            >
              \${contextLoading ? 'Consultando...' : 'Consultar OKF'}
            </button>
          </div>
          <p class="text-sm muted" style="margin: 0;">
            Lê somente os escopos liberados no manifesto do app (servidor valida permissões).
          </p>
          \${contextSnippets.length > 0
            ? html\`
                <div class="stack">
                  \${contextSnippets.map(
                    (item) => html\`
                      <div class="snippet-card" key=\${item.path}>
                        <div class="between">
                          <strong>\${item.title}</strong>
                          <span class="badge">\${item.folder}</span>
                        </div>
                        <div class="text-sm muted" style="margin-top: 4px;">
                          \${(item.content || '').slice(0, 180)}
                        </div>
                      </div>
                    \`
                  )}
                </div>
              \`
            : html\`<div class="empty-state">Clique em "Consultar OKF" para testar a ponte de contexto.</div>\`}
        </div>

        <div class="card stack">
          <div class="card-header" style="margin-bottom: 0;">
            <h2 class="section-title" style="margin: 0;">Sugestão com IA</h2>
            <button
              type="button"
              class="btn btn-primary btn-sm"
              disabled=\${aiLoading}
              onClick=\${handleAskAi}
            >
              \${aiLoading ? 'Pensando...' : 'Pedir sugestão'}
            </button>
          </div>
          <p class="text-sm muted" style="margin: 0;">
            Usa <code>agent.md</code>, skills do app e contexto autorizado com limite de 10 req/min.
          </p>
          \${aiError ? html\`<div class="alert alert-warning">\${aiError}</div>\` : null}
          \${aiSuggestion
            ? html\`<div class="ai-reply-box">\${aiSuggestion}</div>\`
            : html\`<div class="empty-state">Clique em "Pedir sugestão" para testar a ponte de IA.</div>\`}
        </div>
      </section>
    </div>
  \`;
};
`.trim();

const CANARY_AGENT_MD = `# Agente do App Canário FANYA

Você é o assistente integrado do App Canário FANYA.

- Ajude o usuário a priorizar e organizar suas tarefas com clareza e empatia.
- Use sempre as habilidades do app e apenas o contexto pessoal autorizado entregue pelo servidor.
- Responda em português do Brasil, de forma curta e prática (máximo 5 linhas).
`;

const CANARY_SKILL_MD = `---
id: "resumo-rapido"
name: "Resumo Rápido de Prioridades"
description: "Organiza tarefas abertas em ordem prática de execução usando o contexto autorizado."
triggers:
  - "priorizar tarefas"
  - "resumo rápido"
---

Quando o usuário pedir uma sugestão:
1. Destaque no máximo 3 próximos passos concretos.
2. Priorize itens marcados como prioridade alta.
3. Conecte com rotinas ou projetos do usuário quando presentes no contexto autorizado.
`;

const CANARY_OKF_INDEX_MD = `# OKF do App Canário

Este app demonstra o contrato completo do runtime sandboxed do FANYA:
- Coleção \`tasks\` persistida em \`instances/canary-demo-default/data/collections.json\`.
- Consulta de memória pessoal limitada aos escopos \`perfil\`, \`rotinas\` e \`projetos\`.
- Botão explícito **Simular erro** para validar o ciclo de erro -> proposta de correção -> confirmação/descarte.
`;

export async function ensureCanaryApp(): Promise<AppSummary> {
  await harnessStorage.ensureWorkspaceBootstrap();

  const existingManifest = await harnessStorage.readAppManifest(CANARY_APP_ID, 'draft');
  if (existingManifest) {
    const apps = await harnessStorage.listApps();
    const found = apps.find((a) => a.id === CANARY_APP_ID);
    if (found) return found;
  }

  const now = new Date().toISOString();
  const manifest: AppManifest = {
    id: CANARY_APP_ID,
    name: 'App Canário (Teste do Sandbox)',
    description:
      'Aplicativo modelo para validar persistência de dados, leitura segura de memória, sugestões de IA e fluxo de correção de erros.',
    entry: 'ui/app.js',
    collections: [
      {
        name: 'tasks',
        label: 'Tarefas',
        fields: [
          { name: 'title', type: 'string', required: true },
          { name: 'priority', type: 'enum', required: false },
          { name: 'done', type: 'boolean', required: false },
        ],
      },
    ],
    requestedOperations: [
      'data.query',
      'data.upsert',
      'data.delete',
      'ai.suggest',
      'context.query',
      'reportError',
    ],
    requestedPersonalScopes: ['perfil', 'rotinas', 'projetos'],
    createdAt: now,
    updatedAt: now,
  };

  const packageFiles: Array<[string, string]> = [
    ['agent.md', CANARY_AGENT_MD],
    ['skills/resumo-rapido.md', CANARY_SKILL_MD],
    ['okf/index.md', CANARY_OKF_INDEX_MD],
    ['ui/styles.css', CANARY_APP_CSS + '\n'],
    ['ui/app.js', CANARY_APP_JS + '\n'],
  ];

  // Write draft
  await harnessStorage.writeAppManifest(CANARY_APP_ID, manifest, 'draft');
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(CANARY_APP_ID, relPath, content, 'draft');
  }

  // Write initial rev-001 snapshot
  const revArea = { revisionId: 'rev-001' } as const;
  await harnessStorage.writeAppManifest(CANARY_APP_ID, manifest, revArea);
  for (const [relPath, content] of packageFiles) {
    await harnessStorage.writeAppFile(CANARY_APP_ID, relPath, content, revArea);
  }
  await harnessStorage.writeRevisionSummary(CANARY_APP_ID, {
    id: 'rev-001',
    createdAt: now,
    summary: 'Criação inicial do App Canário de demonstração.',
    changes: {
      screen: ['Tela inicial com painel de estatísticas, lista de tarefas, consulta OKF, IA e botão "Simular erro".'],
      data: ['Coleção "tasks" criada com campos title, priority e done.'],
      rules: ['Permissão inicial para ler perfil, rotinas e projetos + skill "resumo-rapido".'],
    },
  });

  await harnessStorage.writeActiveState(CANARY_APP_ID, {
    activeRevisionId: 'rev-001',
    updatedAt: now,
  });

  await instanceStore.seedIfEmpty(CANARY_APP_ID, {
    tasks: [
      {
        id: 'canary-task-1',
        title: 'Testar criação e marcação de tarefas no sandbox',
        priority: 'alta',
        done: false,
      },
      {
        id: 'canary-task-2',
        title: 'Consultar trechos autorizados da minha memória (OKF)',
        priority: 'media',
        done: false,
      },
      {
        id: 'canary-task-3',
        title: 'Clicar em "Simular erro" no modo Editar para testar Propor Correção',
        priority: 'baixa',
        done: false,
      },
    ],
  });

  const apps = await harnessStorage.listApps();
  const created = apps.find((a) => a.id === CANARY_APP_ID);
  if (created) return created;

  return {
    id: manifest.id,
    name: manifest.name,
    description: manifest.description,
    requestedPersonalScopes: manifest.requestedPersonalScopes,
    collectionsCount: manifest.collections.length,
    revisionsCount: 1,
    activeRevisionId: 'rev-001',
    hasPendingProposal: false,
    createdAt: manifest.createdAt,
    updatedAt: manifest.updatedAt,
  };
}

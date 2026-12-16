import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  CopyPlus,
  Loader2,
  X,
} from 'lucide-react';
import {
  BridgeOperationSchema,
  type BridgeOperation,
  type BridgeResponse,
} from '../../../shared/contracts.js';
import { AuthGate } from '../../components/AuthGate.js';
import { ApiError } from '../../lib/api.js';
import { getAuthState, initAuth } from '../../lib/supabaseAuth.js';
import {
  apiForkSharedApp,
  apiGetSharedApp,
  type SharedAppPublicResponse,
} from '../apps/appsApi.js';

export interface SharedAppPageProps {
  slug?: string;
  onForked?: (appId: string) => void;
}

interface IncomingSandboxMessage {
  type?: string;
  requestId?: string;
  sessionToken?: string;
  token?: string;
  op?: string;
  payload?: unknown;
}

function extractSlugFromPath(): string {
  if (typeof window === 'undefined') return '';
  const match = /^\/s\/([^/]+)/.exec(window.location.pathname);
  if (!match?.[1]) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function SharedAppPage({ slug: slugProp, onForked }: SharedAppPageProps) {
  const resolvedSlug = useMemo(() => (slugProp ?? extractSlugFromPath()).trim(), [slugProp]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sharedData, setSharedData] = useState<SharedAppPublicResponse | null>(null);

  const [iframeReady, setIframeReady] = useState(false);
  const [runtimeNotice, setRuntimeNotice] = useState<string | null>(null);

  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<string | null>(null);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const memoryCollectionsRef = useRef<Map<string, Record<string, unknown>[]>>(new Map());

  const loadShared = useCallback(async () => {
    if (!resolvedSlug) {
      setLoadError('Link de aplicativo compartilhado inválido.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setLoadError(null);
    memoryCollectionsRef.current = new Map();
    try {
      const payload = await apiGetSharedApp(resolvedSlug);
      setSharedData(payload);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Aplicativo compartilhado não encontrado ou desativado.',
      );
    } finally {
      setLoading(false);
    }
  }, [resolvedSlug]);

  useEffect(() => {
    void loadShared();
    void initAuth();
  }, [loadShared]);

  // Read-only in-memory bridge interceptor: zero server calls, zero author data access
  useEffect(() => {
    if (!sharedData?.srcdoc || !sharedData.sessionToken) return;
    setIframeReady(false);
    setRuntimeNotice(null);

    const expectedToken = sharedData.sessionToken;

    const handleMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;
      if (event.origin !== 'null') return;

      const msg = event.data as IncomingSandboxMessage | null;
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'fanya:ready') {
        const msgToken = msg.sessionToken ?? msg.token;
        if (msgToken === expectedToken) {
          setIframeReady(true);
        }
        return;
      }

      if (msg.sessionToken !== expectedToken) return;
      if (typeof msg.requestId !== 'string' || !msg.requestId) return;

      const parsedOp = BridgeOperationSchema.safeParse(msg.op);
      if (!parsedOp.success) {
        const invalidResp: BridgeResponse = {
          requestId: msg.requestId,
          ok: false,
          error: 'Operação não suportada em modo demonstração.',
        };
        iframeWindow.postMessage(invalidResp, '*');
        return;
      }

      const op: BridgeOperation = parsedOp.data;
      const body = asRecord(msg.payload);
      let response: BridgeResponse;

      switch (op) {
        case 'data.query': {
          const collection = typeof body.collection === 'string' ? body.collection.trim() : '';
          const rows = memoryCollectionsRef.current.get(collection) ?? [];
          const filter =
            body.filter && typeof body.filter === 'object' && !Array.isArray(body.filter)
              ? (body.filter as Record<string, unknown>)
              : null;
          const filtered = filter
            ? rows.filter((item) =>
                Object.entries(filter).every(([k, v]) => item[k] === v),
              )
            : rows;
          response = {
            requestId: msg.requestId,
            ok: true,
            data: [...filtered],
          };
          break;
        }

        case 'data.upsert': {
          const collection = typeof body.collection === 'string' ? body.collection.trim() : '';
          const doc = { ...asRecord(body.doc) };
          if (!collection) {
            response = {
              requestId: msg.requestId,
              ok: false,
              error: 'Coleção obrigatória.',
            };
            break;
          }
          const id =
            typeof doc.id === 'string' && doc.id.trim()
              ? doc.id.trim()
              : `demo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          const saved = { ...doc, id };
          const current = [...(memoryCollectionsRef.current.get(collection) ?? [])];
          const existingIdx = current.findIndex((item) => item.id === id);
          if (existingIdx >= 0) {
            current[existingIdx] = saved;
          } else {
            current.unshift(saved);
          }
          memoryCollectionsRef.current.set(collection, current);
          response = {
            requestId: msg.requestId,
            ok: true,
            data: saved,
          };
          break;
        }

        case 'data.delete': {
          const collection = typeof body.collection === 'string' ? body.collection.trim() : '';
          const id = typeof body.id === 'string' ? body.id.trim() : '';
          const current = memoryCollectionsRef.current.get(collection) ?? [];
          const next = current.filter((item) => item.id !== id);
          memoryCollectionsRef.current.set(collection, next);
          response = {
            requestId: msg.requestId,
            ok: true,
            data: next.length < current.length,
          };
          break;
        }

        case 'context.query': {
          response = {
            requestId: msg.requestId,
            ok: true,
            data: { snippets: [], loadedNodes: [] },
          };
          break;
        }

        case 'ai.suggest': {
          response = {
            requestId: msg.requestId,
            ok: true,
            data: 'Modo demonstração: copie este aplicativo para sua conta (Fork) para usar IA conectada à sua memória pessoal.',
          };
          break;
        }

        case 'reportError': {
          const errMessage =
            typeof body.message === 'string' && body.message.trim()
              ? body.message.trim()
              : 'Erro no sandbox de demonstração.';
          setRuntimeNotice(errMessage);
          response = {
            requestId: msg.requestId,
            ok: true,
          };
          break;
        }
      }

      iframeWindow.postMessage(response, '*');
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
    };
  }, [sharedData]);

  const executeFork = useCallback(async () => {
    if (!resolvedSlug || forking) return;
    setForkError(null);
    setForking(true);
    try {
      const result = await apiForkSharedApp(resolvedSlug);
      if (onForked) {
        onForked(result.appId);
      } else {
        window.location.assign(`/?app=${encodeURIComponent(result.appId)}`);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setAuthModalOpen(true);
      } else {
        setForkError(
          err instanceof Error ? err.message : 'Não foi possível copiar este aplicativo.',
        );
      }
    } finally {
      setForking(false);
    }
  }, [resolvedSlug, forking, onForked]);

  const handleForkClick = async () => {
    setForkError(null);
    const auth = await initAuth().catch(() => getAuthState());
    if (auth.cloudMode && !auth.user) {
      setAuthModalOpen(true);
      return;
    }
    await executeFork();
  };

  return (
    <div className="flex min-h-[100dvh] flex-col bg-white text-zinc-900">
      {/* Slim Standalone Header */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-1.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <a
            href="/"
            className="inline-flex min-h-[34px] items-center gap-1 text-sm font-semibold tracking-tight text-zinc-900 hover:text-blue-700"
          >
            <ArrowLeft className="h-3.5 w-3.5 text-zinc-400" />
            <span>FANYA</span>
          </a>

          <span aria-hidden="true" className="text-zinc-300">
            /
          </span>

          <h1 className="truncate text-sm font-semibold tracking-tight text-zinc-900">
            {sharedData?.app.name || 'Aplicativo compartilhado'}
          </h1>

          <span className="hidden rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 sm:inline-flex">
            Demonstração
          </span>
        </div>

        <button
          type="button"
          disabled={loading || Boolean(loadError) || !sharedData || forking}
          onClick={() => void handleForkClick()}
          className="inline-flex min-h-[38px] shrink-0 items-center gap-1.5 rounded-md bg-blue-700 px-3.5 text-xs font-medium text-white shadow-2xs transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[34px]"
        >
          {forking ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
          ) : (
            <CopyPlus className="h-3.5 w-3.5" />
          )}
          <span>{forking ? 'Copiando...' : 'Copiar para minha conta (Fork)'}</span>
        </button>
      </header>

      {forkError && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 sm:px-6">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{forkError}</span>
          </div>
          <button
            type="button"
            onClick={() => setForkError(null)}
            className="font-medium underline"
          >
            Fechar
          </button>
        </div>
      )}

      {runtimeNotice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-amber-200 bg-amber-50 px-4 py-2 text-xs text-amber-900 sm:px-6">
          <span className="truncate">{runtimeNotice}</span>
          <button
            type="button"
            onClick={() => setRuntimeNotice(null)}
            className="font-medium underline"
          >
            Ocultar
          </button>
        </div>
      )}

      {/* Body */}
      {loading ? (
        <div className="flex flex-1 flex-col items-center justify-center bg-[#FAFAFA] px-4">
          <Loader2 className="h-5 w-5 animate-spin text-blue-700" />
          <p className="mt-2.5 text-sm text-zinc-600">Carregando aplicativo compartilhado...</p>
        </div>
      ) : loadError || !sharedData ? (
        <div className="flex flex-1 flex-col items-center justify-center bg-[#FAFAFA] px-4 text-center">
          <AlertCircle className="h-6 w-6 text-rose-600" />
          <h2 className="mt-3 text-base font-semibold tracking-tight text-zinc-900">
            Aplicativo indisponível
          </h2>
          <p className="mt-1 max-w-sm text-sm text-zinc-600">
            {loadError || 'Este link não existe ou teve o compartilhamento desativado.'}
          </p>
          <a
            href="/"
            className="mt-5 inline-flex min-h-[38px] items-center rounded-md bg-zinc-900 px-4 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
          >
            Voltar para o início
          </a>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 flex-col bg-white">
          {!iframeReady && (
            <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-white/85">
              <div className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-700 shadow-2xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                <span>Iniciando demonstração isolada...</span>
              </div>
            </div>
          )}

          <iframe
            ref={iframeRef}
            key={sharedData.app.shareSlug}
            title={sharedData.app.name}
            sandbox="allow-scripts"
            srcDoc={sharedData.srcdoc}
            className="h-full min-h-[calc(100dvh-3.25rem)] w-full flex-1 border-0 bg-white"
          />
        </div>
      )}

      {/* Auth Modal if cloud visitor clicks Fork without being signed in */}
      {authModalOpen && (
        <div
          className="fixed inset-0 z-50 overflow-y-auto bg-zinc-950/40"
          onClick={(e) => {
            if (e.target === e.currentTarget) setAuthModalOpen(false);
          }}
        >
          <div className="relative min-h-[100dvh]">
            <button
              type="button"
              onClick={() => setAuthModalOpen(false)}
              aria-label="Fechar login"
              className="fixed top-4 right-4 z-10 inline-flex h-9 w-9 items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 shadow-2xs hover:bg-zinc-50 hover:text-zinc-900"
            >
              <X className="h-4 w-4" />
            </button>
            <AuthGate
              onSuccess={() => {
                setAuthModalOpen(false);
                void executeFork();
              }}
            />
          </div>
        </div>
      )}
    </div>
  );
}

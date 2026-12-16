import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  BridgeOperationSchema,
  type BridgeOperation,
  type BridgeResponse,
} from '../../../shared/contracts.js';
import { apiBridgeCall } from './appsApi.js';

export interface SandboxRuntimeError {
  message: string;
  stack?: string;
  source: 'runtime' | 'timeout';
  timestamp: string;
}

interface AppSandboxFrameProps {
  appId: string;
  title: string;
  srcdoc: string;
  sessionToken: string;
  reloadKey?: string | number;
  className?: string;
  onReady?: () => void;
  onRuntimeError?: (error: SandboxRuntimeError) => void;
}

interface IncomingSandboxMessage {
  type?: string;
  requestId?: string;
  sessionToken?: string;
  token?: string;
  appId?: string;
  op?: string;
  payload?: unknown;
}

const READY_TIMEOUT_MS = 2500;

function extractErrorDetails(payload: unknown): { message: string; stack?: string } {
  if (typeof payload === 'string' && payload.trim()) {
    return { message: payload.trim() };
  }
  if (payload && typeof payload === 'object') {
    const rec = payload as Record<string, unknown>;
    const rawMessage =
      (typeof rec.message === 'string' && rec.message.trim()) ||
      (typeof rec.errorMessage === 'string' && rec.errorMessage.trim()) ||
      (typeof rec.error === 'string' && rec.error.trim()) ||
      'O aplicativo encontrou um erro inesperado durante a execução.';

    const stackParts: string[] = [];
    if (typeof rec.stack === 'string' && rec.stack.trim()) {
      stackParts.push(rec.stack.trim());
    }
    if (typeof rec.componentStack === 'string' && rec.componentStack.trim()) {
      stackParts.push(`Component stack:\n${rec.componentStack.trim()}`);
    }
    if (typeof rec.source === 'string' && rec.source.trim()) {
      const loc = [rec.source, rec.lineno, rec.colno].filter(Boolean).join(':');
      if (loc && !stackParts.some((p) => p.includes(loc))) {
        stackParts.push(`Origem: ${loc}`);
      }
    }

    return {
      message: rawMessage,
      stack: stackParts.length > 0 ? stackParts.join('\n\n') : undefined,
    };
  }
  return { message: 'O aplicativo encontrou um erro inesperado durante a execução.' };
}

export function AppSandboxFrame({
  appId,
  title,
  srcdoc,
  sessionToken,
  reloadKey = 0,
  className = '',
  onReady,
  onRuntimeError,
}: AppSandboxFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [ready, setReady] = useState(false);

  const onReadyRef = useRef(onReady);
  const onRuntimeErrorRef = useRef(onRuntimeError);
  onReadyRef.current = onReady;
  onRuntimeErrorRef.current = onRuntimeError;

  const readyRef = useRef(false);
  const errorReportedRef = useRef(false);

  useEffect(() => {
    readyRef.current = false;
    errorReportedRef.current = false;
    setReady(false);

    if (!srcdoc || !sessionToken) return;

    const timeoutId = window.setTimeout(() => {
      if (!readyRef.current && !errorReportedRef.current) {
        errorReportedRef.current = true;
        onRuntimeErrorRef.current?.({
          message:
            'O aplicativo não terminou de carregar a tela a tempo (possível tela em branco).',
          stack: `Sinal de inicialização (fanya:ready) não recebido em ${READY_TIMEOUT_MS}ms para o app "${appId}".`,
          source: 'timeout',
          timestamp: new Date().toISOString(),
        });
      }
    }, READY_TIMEOUT_MS);

    const handleMessage = (event: MessageEvent) => {
      const iframeWindow = iframeRef.current?.contentWindow;
      if (!iframeWindow || event.source !== iframeWindow) return;
      if (event.origin !== 'null') return;

      const msg = event.data as IncomingSandboxMessage | null;
      if (!msg || typeof msg !== 'object') return;

      // Handshake: fanya:ready
      if (msg.type === 'fanya:ready') {
        const msgToken = msg.sessionToken ?? msg.token;
        if (msgToken !== sessionToken) return;
        window.clearTimeout(timeoutId);
        if (!readyRef.current) {
          readyRef.current = true;
          setReady(true);
          onReadyRef.current?.();
        }
        return;
      }

      // Strict token validation for all bridge RPC calls
      if (msg.sessionToken !== sessionToken) return;
      if (typeof msg.requestId !== 'string' || !msg.requestId) return;

      const parsedOp = BridgeOperationSchema.safeParse(msg.op);
      if (!parsedOp.success) {
        const invalidResp: BridgeResponse = {
          requestId: msg.requestId,
          ok: false,
          error: `Operação de ponte não permitida: ${String(msg.op)}`,
        };
        iframeWindow.postMessage(invalidResp, '*');
        return;
      }

      const op: BridgeOperation = parsedOp.data;

      if (op === 'reportError') {
        window.clearTimeout(timeoutId);
        errorReportedRef.current = true;
        const details = extractErrorDetails(msg.payload);
        onRuntimeErrorRef.current?.({
          message: details.message,
          stack: details.stack,
          source: 'runtime',
          timestamp: new Date().toISOString(),
        });
      }

      void (async () => {
        const result = await apiBridgeCall(appId, {
          sessionToken,
          op,
          payload: msg.payload,
        });

        const currentIframeWindow = iframeRef.current?.contentWindow;
        if (!currentIframeWindow || currentIframeWindow !== iframeWindow) return;

        const response: BridgeResponse = {
          requestId: msg.requestId!,
          ok: result.ok,
          data: result.data,
          error: result.error,
        };
        currentIframeWindow.postMessage(response, '*');
      })();
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.clearTimeout(timeoutId);
      window.removeEventListener('message', handleMessage);
    };
  }, [appId, srcdoc, sessionToken, reloadKey]);

  return (
    <div className={`relative h-full w-full overflow-hidden bg-white ${className}`}>
      {!ready && srcdoc && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center bg-white/85 backdrop-blur-[1px]">
          <div className="flex items-center gap-2 rounded-md border border-zinc-200 bg-white px-3.5 py-2 text-xs font-medium text-zinc-700 shadow-xs">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
            <span>Carregando app no sandbox...</span>
          </div>
        </div>
      )}
      <iframe
        key={`${appId}-${sessionToken}-${reloadKey}`}
        ref={iframeRef}
        title={title}
        sandbox="allow-scripts"
        srcDoc={srcdoc}
        className="h-full w-full border-0 bg-white"
      />
    </div>
  );
}

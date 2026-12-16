import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  Globe,
  Loader2,
  MessageSquare,
} from 'lucide-react';
import type { OkfConcept, PublicProfileSettings } from '../../../shared/contracts.js';
import { FOLDER_LABELS } from '../onboarding/onboardingApi.js';
import {
  apiAskPublicAgent,
  apiGetPublicAgent,
  normalizePublicHandle,
} from './publicApi.js';

export interface PublicAgentPageProps {
  handle?: string;
}

interface PublicChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  consultedTitles?: string[];
}

function extractHandleFromPath(): string {
  if (typeof window === 'undefined') return '';
  const match = /^\/u\/([^/]+)/.exec(window.location.pathname);
  if (!match?.[1]) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function PublicAgentPage({ handle: handleProp }: PublicAgentPageProps) {
  const resolvedHandle = useMemo(() => {
    const raw = handleProp ?? extractHandleFromPath();
    return normalizePublicHandle(raw);
  }, [handleProp]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [profile, setProfile] = useState<PublicProfileSettings | null>(null);
  const [concepts, setConcepts] = useState<OkfConcept[]>([]);

  const [messages, setMessages] = useState<PublicChatMessage[]>([]);
  const [questionDraft, setQuestionDraft] = useState('');
  const [asking, setAsking] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  const loadAgent = useCallback(async () => {
    if (!resolvedHandle) {
      setLoadError('Identificador de perfil público inválido.');
      setLoading(false);
      return;
    }

    setLoading(true);
    setLoadError(null);
    try {
      const data = await apiGetPublicAgent(resolvedHandle);
      setProfile(data.profile);
      setConcepts(data.concepts);
    } catch (err) {
      setLoadError(
        err instanceof Error
          ? err.message
          : 'Agente público não encontrado ou desativado.',
      );
    } finally {
      setLoading(false);
    }
  }, [resolvedHandle]);

  useEffect(() => {
    void loadAgent();
  }, [loadAgent]);

  const handleAsk = async (e: FormEvent) => {
    e.preventDefault();
    const clean = questionDraft.trim();
    if (!clean || asking || !resolvedHandle) return;

    const userMsg: PublicChatMessage = {
      id: `user-${Date.now()}`,
      role: 'user',
      content: clean,
    };

    setMessages((prev) => [...prev, userMsg]);
    setQuestionDraft('');
    setChatError(null);
    setAsking(true);

    try {
      const res = await apiAskPublicAgent(resolvedHandle, clean);
      const assistantMsg: PublicChatMessage = {
        id: `assistant-${Date.now()}`,
        role: 'assistant',
        content: res.answer,
        consultedTitles: res.consultedTitles,
      };
      setMessages((prev) => [...prev, assistantMsg]);
    } catch (err) {
      setChatError(
        err instanceof Error ? err.message : 'Não foi possível consultar este agente público.',
      );
    } finally {
      setAsking(false);
    }
  };

  const displayName = profile?.displayName?.trim() || (profile ? `@${profile.handle}` : `@${resolvedHandle}`);

  return (
    <div className="flex min-h-[100dvh] flex-col bg-[#FAFAFA] text-zinc-900">
      {/* Standalone Top Bar */}
      <header className="sticky top-0 z-20 flex h-13 shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-white px-4 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <a
            href="/"
            className="text-sm font-semibold tracking-tight text-zinc-900 hover:text-blue-700"
          >
            FANYA
          </a>
          <span aria-hidden="true" className="text-zinc-300">
            /
          </span>
          <span className="truncate font-mono text-xs text-zinc-600">
            @{profile?.handle || resolvedHandle || 'perfil'}
          </span>
        </div>

        <a
          href="/"
          className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[32px]"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Ir para o FANYA</span>
        </a>
      </header>

      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-6 sm:px-6 sm:py-8">
        {loading ? (
          <div className="space-y-4">
            <div className="h-28 animate-pulse rounded-lg border border-zinc-200 bg-white p-5" />
            <div className="h-52 animate-pulse rounded-lg border border-zinc-200 bg-white p-5" />
          </div>
        ) : loadError || !profile ? (
          <div className="rounded-lg border border-zinc-200 bg-white p-6 text-center shadow-2xs sm:p-8">
            <AlertCircle className="mx-auto h-6 w-6 text-rose-600" />
            <h1 className="mt-3 text-base font-semibold tracking-tight text-zinc-900">
              Agente público indisponível
            </h1>
            <p className="mt-1 text-sm text-zinc-600">
              {loadError || 'Este perfil público não existe ou foi desativado pelo autor.'}
            </p>
            <div className="mt-5">
              <a
                href="/"
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-4 text-xs font-medium text-white transition-colors hover:bg-zinc-800"
              >
                Voltar para o início
              </a>
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Profile Header Card */}
            <section className="rounded-lg border border-zinc-200 bg-white p-5 shadow-2xs">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h1 className="text-lg font-semibold tracking-tight text-zinc-900">
                      {displayName}
                    </h1>
                    <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600">
                      @{profile.handle}
                    </span>
                  </div>
                  {profile.bio && (
                    <p className="max-w-[65ch] text-sm leading-relaxed text-zinc-600">
                      {profile.bio}
                    </p>
                  )}
                </div>

                <span className="inline-flex shrink-0 items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                  <Globe className="h-3 w-3" />
                  <span>Agente público</span>
                </span>
              </div>
            </section>

            {/* Public Agent Chat */}
            <section
              aria-label="Conversar com o agente público"
              className="rounded-lg border border-zinc-200 bg-white shadow-2xs"
            >
              <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3">
                <div className="flex items-center gap-2">
                  <MessageSquare className="h-4 w-4 text-blue-700" />
                  <h2 className="text-sm font-semibold tracking-tight text-zinc-900">
                    Pergunte ao agente público
                  </h2>
                </div>
                <span className="font-mono text-[11px] text-zinc-400">
                  baseado apenas em notas públicas
                </span>
              </div>

              <div className="max-h-[420px] min-h-[160px] space-y-4 overflow-y-auto p-4">
                {messages.length === 0 ? (
                  <p className="py-6 text-center text-xs leading-relaxed text-zinc-500">
                    Envie uma pergunta abaixo para consultar informações publicadas por {displayName}.
                  </p>
                ) : (
                  messages.map((msg) =>
                    msg.role === 'user' ? (
                      <div key={msg.id} className="flex justify-end">
                        <div className="max-w-[85%] rounded-lg bg-zinc-900 px-3.5 py-2 text-sm leading-relaxed whitespace-pre-wrap text-white">
                          {msg.content}
                        </div>
                      </div>
                    ) : (
                      <div key={msg.id} className="space-y-1.5">
                        <div className="max-w-[65ch] rounded-lg border border-zinc-200 bg-[#FAFAFA] px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-zinc-800">
                          {msg.content}
                        </div>
                        {msg.consultedTitles && msg.consultedTitles.length > 0 && (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-[11px] text-zinc-400">Fontes públicas:</span>
                            {msg.consultedTitles.map((title, idx) => (
                              <span
                                key={`${title}-${idx}`}
                                className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[11px] text-zinc-600"
                              >
                                {title}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ),
                  )
                )}

                {asking && (
                  <div className="inline-flex items-center gap-2 rounded-md border border-zinc-200 bg-[#FAFAFA] px-3 py-2 text-xs text-zinc-600">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                    <span>Consultando conhecimento público...</span>
                  </div>
                )}
              </div>

              {chatError && (
                <div className="mx-4 mb-3 rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                  {chatError}
                </div>
              )}

              <form
                onSubmit={(e) => void handleAsk(e)}
                className="border-t border-zinc-200 p-3"
              >
                <div className="flex items-center gap-2 rounded-md border border-zinc-300 bg-white p-1 focus-within:border-blue-700 focus-within:ring-2 focus-within:ring-blue-700/20">
                  <input
                    type="text"
                    value={questionDraft}
                    disabled={asking}
                    onChange={(e) => setQuestionDraft(e.target.value)}
                    placeholder={`Pergunte algo para ${displayName}...`}
                    aria-label="Pergunta para o agente público"
                    className="min-h-[38px] flex-1 border-0 bg-transparent px-2.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:shadow-none focus:outline-none"
                  />
                  <button
                    type="submit"
                    disabled={asking || !questionDraft.trim()}
                    className="inline-flex min-h-[38px] shrink-0 items-center justify-center gap-1.5 rounded-md bg-blue-700 px-3.5 text-xs font-medium text-white transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    {asking ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ArrowUp className="h-3.5 w-3.5" />
                    )}
                    <span>Perguntar</span>
                  </button>
                </div>
              </form>
            </section>

            {/* Published Public Concepts */}
            <section className="space-y-3">
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
                  Conhecimento público publicado
                </h2>
                <span className="rounded bg-zinc-200/70 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-zinc-700">
                  {concepts.length}
                </span>
              </div>

              {concepts.length === 0 ? (
                <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-5 py-8 text-center text-xs text-zinc-500">
                  Nenhuma nota pública foi publicada ainda neste perfil.
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3">
                  {concepts.map((concept) => (
                    <article
                      key={`${concept.folder}/${concept.id}`}
                      className="rounded-lg border border-zinc-200 bg-white p-4 shadow-2xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                          {concept.title}
                        </h3>
                        <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                          {FOLDER_LABELS[concept.folder]}
                        </span>
                      </div>

                      {concept.summary && (
                        <p className="mt-1.5 text-sm leading-relaxed text-zinc-700">
                          {concept.summary}
                        </p>
                      )}

                      {concept.body && concept.body.trim() !== concept.summary.trim() && (
                        <p className="mt-2 whitespace-pre-line text-xs leading-relaxed text-zinc-500">
                          {concept.body}
                        </p>
                      )}
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </main>
    </div>
  );
}

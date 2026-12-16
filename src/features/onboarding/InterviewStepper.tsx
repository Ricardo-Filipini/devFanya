import { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Check, Loader2, Plus, RefreshCw } from 'lucide-react';
import type { InterviewQuestion, InterviewState } from '../../../shared/contracts.js';
import { apiRefreshInterviewQuestions } from './onboardingApi.js';

const DEFAULT_QUESTIONS: InterviewQuestion[] = [
  {
    id: 'q1-role',
    shortLabel: 'Papel',
    question: 'Qual é seu papel ou foco principal hoje?',
    placeholder: 'Ex.: Consultora de marketing atendendo 6 clientes pequenos...',
    chips: [
      'Empreendedor',
      'Gestor de equipe',
      'Autônomo / Consultor',
      'Produto / Tecnologia',
      'Vendas / Atendimento',
    ],
    kind: 'general',
  },
  {
    id: 'q2-bottlenecks',
    shortLabel: 'Tempo',
    question: 'O que mais consome seu tempo ou gera retrabalho na semana?',
    placeholder: 'Ex.: Follow-up no WhatsApp e prazos espalhados em mensagens...',
    chips: [
      'Follow-up de clientes',
      'Tarefas e prazos',
      'WhatsApp e e-mails',
      'Propostas e relatórios',
      'Cobranças e financeiro',
    ],
    kind: 'general',
  },
  {
    id: 'q3-communication',
    shortLabel: 'Estilo',
    question: 'Como você prefere que a IA se comunique com você?',
    placeholder: 'Ex.: Direto ao ponto, listas curtas e próximo passo claro...',
    chips: ['Direto ao ponto', 'Detalhado', 'Informal', 'Executivo'],
    kind: 'general',
  },
  {
    id: 'q4-first-app',
    shortLabel: 'Primeiro app',
    question: 'Qual problema um primeiro mini-app resolveria para você?',
    placeholder: 'Ex.: Painel de clientes ativos, próximo contato e rascunho de mensagem...',
    chips: [
      'Clientes e follow-ups',
      'Organizador semanal',
      'Projetos e entregas',
      'Triagem e orçamentos',
    ],
    kind: 'general',
  },
];

export interface InterviewStepperProps {
  interview: InterviewState | null;
  submitting: boolean;
  onSubmitAnswer: (payload: {
    questionId: string;
    question: string;
    answer: string;
    completed?: boolean;
  }) => Promise<boolean>;
  onRefreshQuestions?: () => Promise<InterviewState | void> | void;
  onInterviewUpdated?: (interview: InterviewState) => void;
}

function getKindBadgeLabel(kind: InterviewQuestion['kind']): string | null {
  if (kind === 'confirm') return 'Confirmar';
  if (kind === 'explore') return 'Explorar';
  return null;
}

export function InterviewStepper({
  interview,
  submitting,
  onSubmitAnswer,
  onRefreshQuestions,
  onInterviewUpdated,
}: InterviewStepperProps) {
  const [localInterviewOverride, setLocalInterviewOverride] = useState<InterviewState | null>(null);

  useEffect(() => {
    setLocalInterviewOverride(null);
  }, [interview]);

  const effectiveInterview = localInterviewOverride ?? interview;

  const questions = useMemo<InterviewQuestion[]>(() => {
    const dynamic = effectiveInterview?.questions;
    if (dynamic && dynamic.length > 0) {
      return dynamic;
    }
    return DEFAULT_QUESTIONS;
  }, [effectiveInterview]);

  const answersById = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of effectiveInterview?.answers ?? []) {
      map.set(entry.questionId, entry.answer);
    }
    return map;
  }, [effectiveInterview]);

  const [initialized, setInitialized] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [activeQuestionId, setActiveQuestionId] = useState<string>(DEFAULT_QUESTIONS[0].id);
  const [showSummary, setShowSummary] = useState(false);
  const [draft, setDraft] = useState('');
  const [draftDirty, setDraftDirty] = useState(false);
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [freeNote, setFreeNote] = useState('');
  const [showFreeNoteInput, setShowFreeNoteInput] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  // Initial step selection once interview loads
  useEffect(() => {
    if (!effectiveInterview || initialized) return;
    const firstUnanswered = questions.findIndex(
      (q) => !answersById.has(q.id) || !answersById.get(q.id)?.trim(),
    );
    if (effectiveInterview.completed && firstUnanswered === -1) {
      setShowSummary(true);
    } else if (firstUnanswered === -1) {
      setShowSummary(true);
    } else {
      setStepIndex(firstUnanswered);
      const target = questions[firstUnanswered];
      setActiveQuestionId(target.id);
      if (!draftDirty) {
        setDraft(answersById.get(target.id) ?? '');
      }
      setShowSummary(false);
    }
    setInitialized(true);
  }, [effectiveInterview, initialized, questions, answersById, draftDirty]);

  // Keep stepIndex aligned smoothly when questions update in real time without erasing typed text
  useEffect(() => {
    if (!initialized || questions.length === 0) return;
    const matchingIdx = questions.findIndex((q) => q.id === activeQuestionId);
    if (matchingIdx !== -1) {
      if (matchingIdx !== stepIndex) {
        setStepIndex(matchingIdx);
      }
      return;
    }

    const bounded = Math.max(0, Math.min(questions.length - 1, stepIndex));
    const fallbackQuestion = questions[bounded];
    if (bounded !== stepIndex) {
      setStepIndex(bounded);
    }
    if (fallbackQuestion && fallbackQuestion.id !== activeQuestionId) {
      setActiveQuestionId(fallbackQuestion.id);
      if (!draftDirty && draft.length === 0) {
        setDraft(answersById.get(fallbackQuestion.id) ?? '');
      }
    }
  }, [initialized, questions, activeQuestionId, stepIndex, draftDirty, draft.length, answersById]);

  useEffect(() => {
    if (!savedFeedback) return;
    const timer = window.setTimeout(() => setSavedFeedback(false), 3000);
    return () => window.clearTimeout(timer);
  }, [savedFeedback]);

  const safeStepIndex = Math.max(0, Math.min(questions.length - 1, stepIndex));
  const currentQuestion = questions[safeStepIndex] ?? DEFAULT_QUESTIONS[0];
  const answeredCount = questions.filter((q) => Boolean(answersById.get(q.id)?.trim())).length;

  const extraNotes = (effectiveInterview?.answers ?? []).filter(
    (entry) => !questions.some((q) => q.id === entry.questionId),
  );

  const goToStep = (index: number) => {
    const bounded = Math.max(0, Math.min(questions.length - 1, index));
    const target = questions[bounded];
    setStepIndex(bounded);
    setActiveQuestionId(target.id);
    setShowSummary(false);
    setDraft(answersById.get(target.id) ?? '');
    setDraftDirty(false);
  };

  const handleToggleChip = (chip: string) => {
    setDraftDirty(true);
    setDraft((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return chip;
      const parts = trimmed
        .split(' · ')
        .map((p) => p.trim())
        .filter(Boolean);
      if (parts.includes(chip)) {
        return parts.filter((p) => p !== chip).join(' · ');
      }
      return `${trimmed} · ${chip}`;
    });
  };

  const handleSubmitStep = async () => {
    const trimmed = draft.trim();
    if (!trimmed || submitting) return;

    const isLast = safeStepIndex === questions.length - 1;
    const willBeCompleted =
      isLast ||
      questions.every(
        (q, idx) => idx === safeStepIndex || Boolean(answersById.get(q.id)?.trim()),
      );

    const ok = await onSubmitAnswer({
      questionId: currentQuestion.id,
      question: currentQuestion.question,
      answer: trimmed,
      completed: willBeCompleted,
    });

    if (ok) {
      setSavedFeedback(true);
      setDraftDirty(false);
      if (isLast) {
        setShowSummary(true);
      } else {
        const nextIdx = safeStepIndex + 1;
        const nextQuestion = questions[nextIdx];
        setStepIndex(nextIdx);
        setActiveQuestionId(nextQuestion.id);
        setDraft(answersById.get(nextQuestion.id) ?? '');
      }
    }
  };

  const handleSkip = () => {
    if (safeStepIndex >= questions.length - 1) {
      setShowSummary(true);
      setDraftDirty(false);
    } else {
      const nextIdx = safeStepIndex + 1;
      const nextQuestion = questions[nextIdx];
      setStepIndex(nextIdx);
      setActiveQuestionId(nextQuestion.id);
      setDraft(answersById.get(nextQuestion.id) ?? '');
      setDraftDirty(false);
    }
  };

  const handleSubmitFreeNote = async () => {
    const trimmed = freeNote.trim();
    if (!trimmed || submitting) return;
    const ok = await onSubmitAnswer({
      questionId: `nota-livre-${Date.now()}`,
      question: 'Nota adicional',
      answer: trimmed,
      completed: true,
    });
    if (ok) {
      setFreeNote('');
      setShowFreeNoteInput(false);
      setSavedFeedback(true);
    }
  };

  const handleRefreshQuestions = async (focusNewUnanswered: boolean) => {
    if (refreshing || submitting) return;
    setRefreshing(true);
    setRefreshError(null);
    try {
      let updatedInterview: InterviewState | undefined;
      if (onRefreshQuestions) {
        const result = await onRefreshQuestions();
        if (result && typeof result === 'object' && 'answers' in result) {
          updatedInterview = result;
        }
      } else {
        const res = await apiRefreshInterviewQuestions();
        updatedInterview = res.interview;
        setLocalInterviewOverride(res.interview);
        onInterviewUpdated?.(res.interview);
      }

      if (updatedInterview?.questions && updatedInterview.questions.length > 0 && focusNewUnanswered) {
        const nextAnswers = new Map<string, string>();
        for (const entry of updatedInterview.answers) {
          nextAnswers.set(entry.questionId, entry.answer);
        }
        const firstUnanswered = updatedInterview.questions.findIndex(
          (q) => !nextAnswers.get(q.id)?.trim(),
        );
        if (firstUnanswered !== -1) {
          const target = updatedInterview.questions[firstUnanswered];
          setStepIndex(firstUnanswered);
          setActiveQuestionId(target.id);
          setShowSummary(false);
          if (!draftDirty) {
            setDraft(nextAnswers.get(target.id) ?? '');
          }
        }
      }
    } catch (err) {
      setRefreshError(
        err instanceof Error ? err.message : 'Não foi possível atualizar as perguntas.',
      );
    } finally {
      setRefreshing(false);
    }
  };

  const kindBadge = !showSummary ? getKindBadgeLabel(currentQuestion.kind) : null;

  const getKindBadgeClass = (kind: InterviewQuestion['kind']) =>
    kind === 'confirm'
      ? 'rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700'
      : 'rounded border border-zinc-200 bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600';

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-zinc-900">Perguntas rápidas</h2>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <p className="text-xs tabular-nums text-zinc-500">
              {showSummary
                ? `${answeredCount} de ${questions.length} respondidas`
                : `Etapa ${safeStepIndex + 1} de ${questions.length}`}
            </p>
            {kindBadge && (
              <span className={getKindBadgeClass(currentQuestion.kind)}>{kindBadge}</span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {savedFeedback && (
            <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
              <Check className="h-3.5 w-3.5" />
              Salvo
            </span>
          )}

          <button
            type="button"
            onClick={() => void handleRefreshQuestions(showSummary)}
            disabled={refreshing || submitting}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-600 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:opacity-50 sm:min-h-[32px]"
          >
            <RefreshCw
              className={`h-[13px] w-[13px] ${refreshing ? 'animate-spin text-blue-700' : ''}`}
            />
            <span>{refreshing ? 'Atualizando...' : 'Atualizar perguntas'}</span>
          </button>
        </div>
      </div>

      {refreshError && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{refreshError}</span>
        </div>
      )}

      {/* Step selector: clean horizontally scrollable strip on mobile */}
      <div className="-mx-1 flex items-center gap-1.5 overflow-x-auto border-b border-zinc-200 px-1 pb-2.5">
        {questions.map((q, idx) => {
          const answered = Boolean(answersById.get(q.id)?.trim());
          const active = !showSummary && idx === safeStepIndex;
          return (
            <button
              key={q.id}
              type="button"
              onClick={() => goToStep(idx)}
              className={`inline-flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-xs transition-colors sm:min-h-[32px] ${
                active
                  ? 'border-blue-200 bg-blue-50 font-medium text-blue-700'
                  : 'border-transparent text-zinc-600 hover:bg-zinc-100 hover:text-zinc-900'
              }`}
            >
              {answered ? (
                <Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
              ) : (
                <span
                  className={`font-mono text-[11px] tabular-nums ${
                    active ? 'text-blue-600' : 'text-zinc-400'
                  }`}
                >
                  {idx + 1}.
                </span>
              )}
              <span>{q.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {!showSummary ? (
        <div className="space-y-4 rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs sm:p-5">
          <div className="space-y-1">
            {currentQuestion.contextHint?.trim() && (
              <p className="text-xs leading-relaxed text-zinc-500">
                {currentQuestion.contextHint}
              </p>
            )}
            <p className="text-sm font-medium leading-relaxed text-zinc-900">
              {currentQuestion.question}
            </p>
          </div>

          {currentQuestion.chips.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {currentQuestion.chips.map((chip) => {
                const selected = draft.includes(chip);
                return (
                  <button
                    key={chip}
                    type="button"
                    onClick={() => handleToggleChip(chip)}
                    className={`min-h-[36px] rounded-md border px-3 py-1 text-xs transition-all duration-150 active:translate-y-[0.5px] sm:min-h-[30px] ${
                      selected
                        ? 'border-blue-600 bg-blue-50 font-medium text-blue-800 shadow-2xs'
                        : 'border-zinc-200 bg-white text-zinc-700 hover:border-zinc-300 hover:bg-zinc-50'
                    }`}
                  >
                    {chip}
                  </button>
                );
              })}
            </div>
          )}

          <textarea
            rows={3}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              setDraftDirty(true);
            }}
            placeholder={currentQuestion.placeholder}
            className="w-full resize-none rounded-md border border-zinc-300 bg-white px-3 py-2.5 text-sm leading-relaxed text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
          />

          <div className="flex flex-wrap items-center justify-between gap-3 pt-0.5">
            <button
              type="button"
              onClick={handleSkip}
              disabled={submitting}
              className="min-h-[40px] rounded-md px-2 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px]"
            >
              Pular
            </button>

            <button
              type="button"
              onClick={() => void handleSubmitStep()}
              disabled={submitting || !draft.trim()}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-4 text-sm font-medium text-white transition-all duration-150 hover:bg-zinc-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:opacity-50 sm:min-h-[36px]"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>Salvar e avançar</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
            {questions.map((q, idx) => {
              const saved = answersById.get(q.id)?.trim();
              const badge = getKindBadgeLabel(q.kind);
              return (
                <div
                  key={q.id}
                  className="flex flex-col justify-between gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-4"
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-xs font-medium text-zinc-500">{q.question}</p>
                      {badge && <span className={getKindBadgeClass(q.kind)}>{badge}</span>}
                    </div>
                    <p className="mt-1 text-sm leading-relaxed text-zinc-900">
                      {saved || <span className="text-zinc-400">Sem resposta</span>}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => goToStep(idx)}
                    className="self-start shrink-0 rounded px-2 py-1 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-800"
                  >
                    Editar
                  </button>
                </div>
              );
            })}

            {extraNotes.map((note) => (
              <div key={note.questionId} className="px-4 py-3">
                <p className="text-xs font-medium text-zinc-500">
                  {note.question || 'Nota adicional'}
                </p>
                <p className="mt-1 text-sm leading-relaxed text-zinc-900">{note.answer}</p>
              </div>
            ))}
          </div>

          {showFreeNoteInput ? (
            <div className="space-y-3 rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs">
              <textarea
                rows={3}
                value={freeNote}
                onChange={(e) => setFreeNote(e.target.value)}
                placeholder="Adicione detalhes sobre rotina, clientes ou projetos..."
                className="w-full resize-none rounded-md border border-zinc-300 bg-white px-3 py-2.5 text-sm leading-relaxed text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
              />
              <div className="flex flex-wrap justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowFreeNoteInput(false);
                    setFreeNote('');
                  }}
                  className="min-h-[40px] rounded-md border border-zinc-200 bg-white px-3.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[34px]"
                >
                  Cancelar
                </button>
                <button
                  type="button"
                  onClick={() => void handleSubmitFreeNote()}
                  disabled={submitting || !freeNote.trim()}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[34px]"
                >
                  {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Salvar nota</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowFreeNoteInput(true)}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[34px]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Adicionar nota</span>
              </button>

              <button
                type="button"
                onClick={() => void handleRefreshQuestions(true)}
                disabled={refreshing || submitting}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[34px]"
              >
                <RefreshCw
                  className={`h-[13px] w-[13px] ${refreshing ? 'animate-spin text-blue-700' : ''}`}
                />
                <span>
                  {refreshing
                    ? 'Gerando perguntas...'
                    : 'Gerar mais perguntas com base na memória'}
                </span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

import { useState, type FormEvent } from 'react';
import type { AppIdea } from '../../../shared/contracts.js';
import { FOLDER_LABELS } from './onboardingApi.js';

interface AppIdeasTabProps {
  ideas: AppIdea[];
  onCreateAppFromIdea: (idea: AppIdea) => void;
  onCreateCustomApp: (prompt: string) => void;
}

export function AppIdeasTab({
  ideas,
  onCreateAppFromIdea,
  onCreateCustomApp,
}: AppIdeasTabProps) {
  const [customPrompt, setCustomPrompt] = useState('');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = customPrompt.trim();
    if (!trimmed) return;
    onCreateCustomApp(trimmed);
    setCustomPrompt('');
  };

  return (
    <div className="space-y-6">
      {/* Top custom app input */}
      <form
        onSubmit={handleSubmit}
        className="flex flex-col gap-2 rounded-lg border border-zinc-200/90 bg-white p-3.5 shadow-2xs sm:flex-row sm:items-center"
      >
        <input
          type="text"
          value={customPrompt}
          onChange={(e) => setCustomPrompt(e.target.value)}
          placeholder="Descreva um app que você gostaria de criar..."
          className="min-h-[40px] flex-1 rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[38px]"
        />
        <button
          type="submit"
          disabled={!customPrompt.trim()}
          className="min-h-[40px] shrink-0 rounded-md bg-blue-700 px-4 text-sm font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:opacity-50 sm:min-h-[38px]"
        >
          Criar app
        </button>
      </form>

      {/* Suggested apps list */}
      {ideas.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center shadow-2xs">
          <p className="text-sm font-medium text-zinc-700">Nenhuma sugestão ainda.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Importe arquivos ou descreva acima o app que deseja criar.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
          {ideas.map((idea) => (
            <article
              key={idea.id}
              className="flex flex-col justify-between gap-4 px-4 py-4 transition-colors hover:bg-zinc-50/40 sm:flex-row sm:items-start"
            >
              <div className="min-w-0 flex-1 space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                    {idea.title}
                  </h3>
                  {idea.suggestedScopes.map((scope) => (
                    <span
                      key={scope}
                      className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
                    >
                      {FOLDER_LABELS[scope]}
                    </span>
                  ))}
                </div>

                {idea.tagline && (
                  <p className="text-xs font-medium text-zinc-700">{idea.tagline}</p>
                )}

                {idea.whyItHelps && (
                  <p className="text-sm leading-relaxed text-zinc-600">{idea.whyItHelps}</p>
                )}

                {idea.exampleActions.length > 0 && (
                  <p className="pt-0.5 text-xs text-zinc-500">
                    {idea.exampleActions.slice(0, 3).join(' · ')}
                  </p>
                )}
              </div>

              <button
                type="button"
                onClick={() => onCreateAppFromIdea(idea)}
                className="inline-flex min-h-[40px] shrink-0 items-center justify-center rounded-md border border-blue-200 bg-blue-50/70 px-3.5 text-sm font-medium text-blue-700 transition-all duration-150 hover:border-blue-700 hover:bg-blue-700 hover:text-white active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
              >
                Criar app
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}

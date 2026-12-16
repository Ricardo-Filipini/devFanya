import { useState } from 'react';
import { Loader2, Pencil, Trash2 } from 'lucide-react';
import type { PersonalSkill } from '../../../shared/contracts.js';
import { apiDeleteSkill, apiUpsertSkill } from './onboardingApi.js';

interface SkillsTabProps {
  skills: PersonalSkill[];
  onChanged: () => Promise<void> | void;
}

interface SkillEditDraft {
  name: string;
  description: string;
  triggersText: string;
  instructions: string;
}

export function SkillsTab({ skills, onChanged }: SkillsTabProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<SkillEditDraft>({
    name: '',
    description: '',
    triggersText: '',
    instructions: '',
  });
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const startEdit = (skill: PersonalSkill) => {
    setError(null);
    setEditingId(skill.id);
    setDraft({
      name: skill.name,
      description: skill.description,
      triggersText: skill.triggers.join(', '),
      instructions: skill.instructions,
    });
  };

  const handleSave = async (skill: PersonalSkill) => {
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
      setError('O nome da regra não pode ficar vazio.');
      return;
    }
    setBusyId(skill.id);
    setError(null);
    try {
      const triggers = draft.triggersText
        .split(/[\n,]/)
        .map((t) => t.trim())
        .filter(Boolean);

      await apiUpsertSkill(skill.id, {
        name: trimmedName,
        description: draft.description.trim(),
        triggers,
        instructions: draft.instructions.trim(),
        source: 'user',
        editedByUser: true,
      });
      setEditingId(null);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao salvar regra.');
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (skill: PersonalSkill) => {
    setBusyId(skill.id);
    setError(null);
    try {
      await apiDeleteSkill(skill.id);
      if (editingId === skill.id) setEditingId(null);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao excluir regra.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {skills.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center shadow-2xs">
          <p className="text-sm font-medium text-zinc-700">Nenhuma regra cadastrada.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Importe arquivos ou responda às perguntas para gerar regras de comportamento.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
          {skills.map((skill) => {
            const isEditing = editingId === skill.id;
            const isBusy = busyId === skill.id;

            return (
              <article key={skill.id} className="px-4 py-4 transition-colors hover:bg-zinc-50/40">
                {isEditing ? (
                  <div className="space-y-3">
                    <div>
                      <label className="mb-1 block text-xs font-medium text-zinc-700">Nome</label>
                      <input
                        type="text"
                        value={draft.name}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, name: e.target.value }))
                        }
                        className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-medium text-zinc-700">Resumo</label>
                      <input
                        type="text"
                        value={draft.description}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, description: e.target.value }))
                        }
                        className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-medium text-zinc-700">
                        Gatilhos (separados por vírgula)
                      </label>
                      <input
                        type="text"
                        value={draft.triggersText}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, triggersText: e.target.value }))
                        }
                        placeholder="Ex.: escrever e-mail, responder cliente"
                        className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                      />
                    </div>

                    <div>
                      <label className="mb-1 block text-xs font-medium text-zinc-700">
                        Instrução
                      </label>
                      <textarea
                        rows={4}
                        value={draft.instructions}
                        onChange={(e) =>
                          setDraft((prev) => ({ ...prev, instructions: e.target.value }))
                        }
                        className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-xs leading-relaxed text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                      />
                    </div>

                    <div className="flex flex-wrap justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingId(null)}
                        disabled={isBusy}
                        className="min-h-[38px] rounded-md border border-zinc-200 bg-white px-3.5 text-xs font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-[32px]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSave(skill)}
                        disabled={isBusy}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[32px]"
                      >
                        {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>Salvar</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                            {skill.name}
                          </h3>
                          {skill.editedByUser && (
                            <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] text-zinc-500">
                              editado
                            </span>
                          )}
                        </div>
                        {skill.description && (
                          <p className="mt-0.5 text-sm leading-relaxed text-zinc-600">
                            {skill.description}
                          </p>
                        )}
                      </div>

                      {skill.triggers.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-[11px] font-medium text-zinc-400">Gatilhos:</span>
                          {skill.triggers.map((trigger, idx) => (
                            <span
                              key={`${trigger}-${idx}`}
                              className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] text-zinc-700"
                            >
                              {trigger}
                            </span>
                          ))}
                        </div>
                      )}

                      {skill.instructions && (
                        <p className="whitespace-pre-line text-xs leading-relaxed text-zinc-600">
                          {skill.instructions}
                        </p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => startEdit(skill)}
                        disabled={isBusy}
                        className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-[30px] sm:min-w-[30px]"
                        title="Editar"
                        aria-label={`Editar ${skill.name}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(skill)}
                        disabled={isBusy}
                        className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 sm:min-h-[30px] sm:min-w-[30px]"
                        title="Excluir"
                        aria-label={`Excluir ${skill.name}`}
                      >
                        {isBusy ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-500" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

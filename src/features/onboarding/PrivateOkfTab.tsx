import { useMemo, useState } from 'react';
import {
  Check,
  Loader2,
  MessageCircle,
  Pencil,
  Phone,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  OKF_FOLDERS,
  type OkfConcept,
  type OkfFolder,
} from '../../../shared/contracts.js';
import {
  apiDeletePrivateConcept,
  apiUpsertPrivateConcept,
  FOLDER_LABELS,
} from './onboardingApi.js';

interface PrivateOkfTabProps {
  concepts: OkfConcept[];
  onChanged: () => Promise<void> | void;
}

interface EditDraft {
  title: string;
  summary: string;
  tagsText: string;
  phone: string;
  body: string;
}

const EXPLICIT_PHONE_LINE_RE =
  /^\s*(?:[-*]\s*)?(?:telefone|whatsapp|celular|fone)\s*:\s*(.+?)\s*$/im;

function normalizePhoneDigits(raw: string): string | null {
  const trimmed = raw.trim();
  const hasPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D/g, '');
  if (hasPlus) {
    return digits.length >= 10 && digits.length <= 15 ? digits : null;
  }
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  if (digits.length >= 12 && digits.length <= 15) {
    return digits;
  }
  return null;
}

function extractPhoneFromConcept(concept: Pick<OkfConcept, 'body' | 'summary'>): {
  raw: string;
  digits: string;
} | null {
  const combined = `${concept.body || ''}\n${concept.summary || ''}`;
  const explicitMatch = combined.match(EXPLICIT_PHONE_LINE_RE);
  if (explicitMatch && explicitMatch[1]) {
    const raw = explicitMatch[1].trim();
    const digits = normalizePhoneDigits(raw);
    if (digits) return { raw, digits };
  }

  const genericRe = /(?:\+\d{1,3}[\s.-]?)?(?:\(?\d{2}\)?[\s.-]?)?\d{4,5}[\s.-]?\d{4}\b/g;
  const matches = combined.match(genericRe);
  if (matches) {
    for (const candidate of matches) {
      const clean = candidate.trim();
      if (/^\d{4}[-/]\d{2}[-/]\d{2}$/.test(clean)) continue;
      const digits = normalizePhoneDigits(clean);
      if (digits) {
        return { raw: clean, digits };
      }
    }
  }
  return null;
}

function upsertPhoneLineInBody(body: string, phoneInput: string): string {
  const trimmedPhone = phoneInput.trim();
  const lines = body.split(/\r?\n/);
  const existingIdx = lines.findIndex((line) => EXPLICIT_PHONE_LINE_RE.test(line));

  if (!trimmedPhone) {
    if (existingIdx >= 0) {
      lines.splice(existingIdx, 1);
      return lines.join('\n').trim();
    }
    return body.trim();
  }

  const nextLine = `Telefone: ${trimmedPhone}`;
  if (existingIdx >= 0) {
    lines[existingIdx] = nextLine;
    return lines.join('\n').trim();
  }

  const base = body.trim();
  return base ? `${base}\n${nextLine}` : nextLine;
}

function makeClientSlug(text: string): string {
  const base = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return base || `item-${Date.now()}`;
}

export function PrivateOkfTab({ concepts, onChanged }: PrivateOkfTabProps) {
  const [selectedFolder, setSelectedFolder] = useState<'all' | OkfFolder>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<EditDraft>({
    title: '',
    summary: '',
    tagsText: '',
    phone: '',
    body: '',
  });
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [newFolder, setNewFolder] = useState<OkfFolder>('rotinas');
  const [newTitle, setNewTitle] = useState('');
  const [newSummary, setNewSummary] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newBody, setNewBody] = useState('');

  const countsByFolder = useMemo(() => {
    const counts: Record<OkfFolder, number> = {
      perfil: 0,
      rotinas: 0,
      pessoas: 0,
      projetos: 0,
    };
    for (const c of concepts) {
      counts[c.folder] = (counts[c.folder] ?? 0) + 1;
    }
    return counts;
  }, [concepts]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return concepts.filter((c) => {
      if (selectedFolder !== 'all' && c.folder !== selectedFolder) return false;
      if (!q) return true;
      return (
        c.title.toLowerCase().includes(q) ||
        c.summary.toLowerCase().includes(q) ||
        c.body.toLowerCase().includes(q) ||
        c.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [concepts, selectedFolder, searchQuery]);

  const startEdit = (concept: OkfConcept) => {
    setError(null);
    setEditingKey(`${concept.folder}/${concept.id}`);
    const detectedPhone =
      concept.folder === 'pessoas' ? extractPhoneFromConcept(concept)?.raw ?? '' : '';
    setEditDraft({
      title: concept.title,
      summary: concept.summary,
      tagsText: concept.tags.join(', '),
      phone: detectedPhone,
      body: concept.body,
    });
  };

  const cancelEdit = () => {
    setEditingKey(null);
    setError(null);
  };

  const handleSaveEdit = async (concept: OkfConcept) => {
    const key = `${concept.folder}/${concept.id}`;
    const trimmedTitle = editDraft.title.trim();
    if (!trimmedTitle) {
      setError('O título não pode ficar vazio.');
      return;
    }
    setBusyKey(key);
    setError(null);
    try {
      const tags = editDraft.tagsText
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
      const nextBody =
        concept.folder === 'pessoas'
          ? upsertPhoneLineInBody(editDraft.body, editDraft.phone)
          : editDraft.body.trim();
      await apiUpsertPrivateConcept(concept.folder, concept.id, {
        title: trimmedTitle,
        summary: editDraft.summary.trim(),
        tags,
        body: nextBody,
        source: 'user',
        editedByUser: true,
      });
      setEditingKey(null);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao salvar alteração.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDelete = async (concept: OkfConcept) => {
    const key = `${concept.folder}/${concept.id}`;
    setBusyKey(key);
    setError(null);
    try {
      await apiDeletePrivateConcept(concept.folder, concept.id);
      if (editingKey === key) setEditingKey(null);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao excluir nota.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreate = async () => {
    const title = newTitle.trim();
    if (!title) return;
    setBusyKey('creating');
    setError(null);
    try {
      const id = makeClientSlug(title);
      const rawBody = newBody.trim() || newSummary.trim() || title;
      const finalBody =
        newFolder === 'pessoas'
          ? upsertPhoneLineInBody(rawBody, newPhone)
          : rawBody;
      await apiUpsertPrivateConcept(newFolder, id, {
        title,
        summary: newSummary.trim() || title,
        tags: [],
        body: finalBody,
        source: 'user',
        editedByUser: true,
      });
      setNewTitle('');
      setNewSummary('');
      setNewPhone('');
      setNewBody('');
      setCreating(false);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao criar nota.');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Toolbar: Folder text tabs + search + Nova nota */}
      <div className="flex flex-col gap-3 border-b border-zinc-200 pb-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="-mx-1 flex items-center gap-4 overflow-x-auto px-1">
          <button
            type="button"
            onClick={() => setSelectedFolder('all')}
            className={`-mb-[13px] shrink-0 whitespace-nowrap border-b-2 pb-3 text-sm transition-colors ${
              selectedFolder === 'all'
                ? 'border-blue-700 font-medium text-blue-700'
                : 'border-transparent text-zinc-500 hover:text-zinc-900'
            }`}
          >
            Todos{' '}
            <span
              className={`ml-0.5 font-mono text-xs tabular-nums ${
                selectedFolder === 'all' ? 'text-blue-600/80' : 'text-zinc-400'
              }`}
            >
              {concepts.length}
            </span>
          </button>

          {OKF_FOLDERS.map((folder) => {
            const active = selectedFolder === folder;
            return (
              <button
                key={folder}
                type="button"
                onClick={() => setSelectedFolder(folder)}
                className={`-mb-[13px] shrink-0 whitespace-nowrap border-b-2 pb-3 text-sm transition-colors ${
                  active
                    ? 'border-blue-700 font-medium text-blue-700'
                    : 'border-transparent text-zinc-500 hover:text-zinc-900'
                }`}
              >
                {FOLDER_LABELS[folder]}{' '}
                <span
                  className={`ml-0.5 font-mono text-xs tabular-nums ${
                    active ? 'text-blue-600/80' : 'text-zinc-400'
                  }`}
                >
                  {countsByFolder[folder]}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <div className="relative flex-1 sm:w-56 sm:flex-none">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Buscar notas..."
              className="min-h-[40px] w-full rounded-md border border-zinc-300 bg-white py-1.5 pl-8 pr-2.5 text-sm text-zinc-900 placeholder:text-zinc-400 transition-colors focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
            />
          </div>

          <button
            type="button"
            onClick={() => setCreating((prev) => !prev)}
            className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-sm font-medium text-white transition-all duration-150 hover:bg-zinc-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none sm:min-h-[34px]"
          >
            <Plus className="h-3.5 w-3.5" />
            <span>Nova nota</span>
          </button>
        </div>
      </div>

      {/* Inline Create Form */}
      {creating && (
        <div className="space-y-3 rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs">
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-semibold tracking-tight text-zinc-900">
              Nova nota privada
            </h3>
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="rounded-md p-1.5 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
              aria-label="Fechar"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-3">
            <select
              value={newFolder}
              onChange={(e) => setNewFolder(e.target.value as OkfFolder)}
              className="min-h-[40px] rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-sm text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[36px]"
            >
              {OKF_FOLDERS.map((folder) => (
                <option key={folder} value={folder}>
                  {FOLDER_LABELS[folder]}
                </option>
              ))}
            </select>
            <input
              type="text"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Título"
              className="min-h-[40px] rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:col-span-2 sm:min-h-[36px]"
            />
          </div>

          <input
            type="text"
            value={newSummary}
            onChange={(e) => setNewSummary(e.target.value)}
            placeholder="Resumo curto (opcional)"
            className="min-h-[40px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[36px]"
          />

          {newFolder === 'pessoas' && (
            <div className="space-y-1">
              <label
                htmlFor="new-person-phone"
                className="flex items-center gap-1.5 text-xs font-medium text-zinc-700"
              >
                <Phone className="h-3.5 w-3.5 text-emerald-700" />
                <span>Telefone (WhatsApp)</span>
              </label>
              <input
                id="new-person-phone"
                type="tel"
                value={newPhone}
                onChange={(e) => setNewPhone(e.target.value)}
                placeholder="(11) 99999-8888"
                className="min-h-[40px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[36px]"
              />
            </div>
          )}

          <textarea
            rows={3}
            value={newBody}
            onChange={(e) => setNewBody(e.target.value)}
            placeholder="Conteúdo da nota..."
            className="w-full resize-none rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm leading-relaxed text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
          />

          <div className="flex flex-wrap justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="min-h-[40px] rounded-md border border-zinc-200 bg-white px-3.5 text-sm font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[34px]"
            >
              Cancelar
            </button>
            <button
              type="button"
              onClick={() => void handleCreate()}
              disabled={busyKey === 'creating' || !newTitle.trim()}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-blue-700 px-3.5 text-sm font-medium text-white transition-colors hover:bg-blue-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[34px]"
            >
              {busyKey === 'creating' ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              <span>Salvar</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Notes list */}
      {filtered.length === 0 ? (
        <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-6 py-10 text-center shadow-2xs">
          <p className="text-sm font-medium text-zinc-700">Nenhuma nota encontrada.</p>
          <p className="mt-1 text-xs text-zinc-500">
            Importe arquivos ou clique em &ldquo;Nova nota&rdquo; para adicionar manualmente.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
          {filtered.map((concept) => {
            const key = `${concept.folder}/${concept.id}`;
            const isEditing = editingKey === key;
            const isBusy = busyKey === key;
            const phoneInfo =
              concept.folder === 'pessoas' ? extractPhoneFromConcept(concept) : null;

            return (
              <article key={key} className="px-4 py-3.5 transition-colors hover:bg-zinc-50/50">
                {isEditing ? (
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between text-xs text-zinc-500">
                      <span className="font-medium text-zinc-700">
                        {FOLDER_LABELS[concept.folder]}
                      </span>
                      <span className="text-blue-700">Editando</span>
                    </div>

                    <input
                      type="text"
                      value={editDraft.title}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, title: e.target.value }))
                      }
                      placeholder="Título"
                      className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                    />

                    <input
                      type="text"
                      value={editDraft.summary}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, summary: e.target.value }))
                      }
                      placeholder="Resumo"
                      className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                    />

                    <input
                      type="text"
                      value={editDraft.tagsText}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, tagsText: e.target.value }))
                      }
                      placeholder="Tags separadas por vírgula"
                      className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                    />

                    {concept.folder === 'pessoas' && (
                      <div className="space-y-1">
                        <label
                          htmlFor={`edit-phone-${concept.id}`}
                          className="flex items-center gap-1.5 text-xs font-medium text-zinc-700"
                        >
                          <Phone className="h-3.5 w-3.5 text-emerald-700" />
                          <span>Telefone (WhatsApp)</span>
                        </label>
                        <input
                          id={`edit-phone-${concept.id}`}
                          type="tel"
                          value={editDraft.phone}
                          onChange={(e) =>
                            setEditDraft((prev) => ({ ...prev, phone: e.target.value }))
                          }
                          placeholder="(11) 99999-8888"
                          className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                        />
                      </div>
                    )}

                    <textarea
                      rows={4}
                      value={editDraft.body}
                      onChange={(e) =>
                        setEditDraft((prev) => ({ ...prev, body: e.target.value }))
                      }
                      placeholder="Conteúdo"
                      className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-xs leading-relaxed text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                    />

                    <div className="flex flex-wrap justify-end gap-2">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        disabled={isBusy}
                        className="min-h-[38px] rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-zinc-50 sm:min-h-[32px]"
                      >
                        Cancelar
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleSaveEdit(concept)}
                        disabled={isBusy}
                        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-md bg-zinc-900 px-3 text-xs font-medium text-white hover:bg-zinc-800 disabled:opacity-50 sm:min-h-[32px]"
                      >
                        {isBusy && <Loader2 className="h-3 w-3 animate-spin" />}
                        <span>Salvar</span>
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                          {concept.title}
                        </h3>
                        <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                          {FOLDER_LABELS[concept.folder]}
                        </span>
                        {concept.editedByUser && (
                          <span className="text-[11px] text-zinc-400">editado</span>
                        )}
                      </div>

                      {concept.summary && (
                        <p className="text-sm leading-relaxed text-zinc-600">{concept.summary}</p>
                      )}

                      {concept.body && concept.body.trim() !== concept.summary.trim() && (
                        <p className="whitespace-pre-line pt-0.5 text-xs leading-relaxed text-zinc-500">
                          {concept.body}
                        </p>
                      )}

                      {concept.tags.length > 0 && (
                        <div className="flex flex-wrap gap-1.5 pt-0.5">
                          {concept.tags.map((tag) => (
                            <span key={tag} className="font-mono text-[11px] text-zinc-400">
                              #{tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {phoneInfo && (
                        <a
                          href={`https://wa.me/${phoneInfo.digits}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="Abrir conversa no WhatsApp"
                          aria-label={`Abrir conversa no WhatsApp com ${concept.title}`}
                          className="inline-flex min-h-[36px] items-center gap-1 rounded-md border border-emerald-200 bg-emerald-50 px-2 text-xs font-medium text-emerald-800 transition-colors hover:bg-emerald-100 hover:text-emerald-900 sm:min-h-[30px]"
                        >
                          <MessageCircle className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
                          <span className="hidden sm:inline">WhatsApp</span>
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => startEdit(concept)}
                        disabled={isBusy}
                        className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-900 sm:min-h-[30px] sm:min-w-[30px]"
                        title="Editar"
                        aria-label={`Editar ${concept.title}`}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDelete(concept)}
                        disabled={isBusy}
                        className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-rose-50 hover:text-rose-600 sm:min-h-[30px] sm:min-w-[30px]"
                        title="Excluir"
                        aria-label={`Excluir ${concept.title}`}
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

      <p className="flex items-center gap-1.5 text-xs text-zinc-500">
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600" />
        <span>
          Privado e salvo localmente em{' '}
          <span className="font-mono text-zinc-600">workspace/personal/private</span>
        </span>
      </p>
    </div>
  );
}

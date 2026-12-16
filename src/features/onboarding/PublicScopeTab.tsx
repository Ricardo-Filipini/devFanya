import { useEffect, useState, type FormEvent } from 'react';
import { Check, Copy, ExternalLink, Eye, EyeOff, Globe, Loader2 } from 'lucide-react';
import {
  OKF_FOLDERS,
  type OkfConcept,
  type OkfFolder,
  type PublicCandidate,
  type RedactionEntry,
} from '../../../shared/contracts.js';
import {
  apiGetMyPublicProfile,
  apiUpdateMyPublicProfile,
  normalizePublicHandle,
} from '../public/publicApi.js';
import {
  apiDeletePublicConcept,
  apiDismissCandidate,
  apiGetCandidateDiff,
  apiPromoteCandidate,
  FOLDER_LABELS,
  inferFolderFromSourcePath,
  type TextDiffChange,
} from './onboardingApi.js';

interface PublicScopeTabProps {
  candidates: PublicCandidate[];
  publicConcepts: OkfConcept[];
  onChanged: () => Promise<void> | void;
}

interface CandidateDraft {
  title: string;
  sanitizedText: string;
  folder: OkfFolder;
}

function formatRedactionLabel(entry: RedactionEntry): string {
  const count = entry.count;
  const label = entry.label.trim();
  if (!label) return `${count} removido(s)`;
  if (/^\d/.test(label)) return label;
  return `${count} ${label}`;
}

export function PublicScopeTab({
  candidates,
  publicConcepts,
  onChanged,
}: PublicScopeTabProps) {
  const pendingCandidates = candidates.filter((c) => c.status === 'pending');

  const [drafts, setDrafts] = useState<Record<string, CandidateDraft>>({});
  const [diffOpenMap, setDiffOpenMap] = useState<Record<string, boolean>>({});
  const [diffLoadingMap, setDiffLoadingMap] = useState<Record<string, boolean>>({});
  const [diffChangesMap, setDiffChangesMap] = useState<Record<string, TextDiffChange[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Public Agent (/u/@handle) settings card state
  const [profileLoading, setProfileLoading] = useState(true);
  const [profileSaving, setProfileSaving] = useState(false);
  const [profileHandle, setProfileHandle] = useState('');
  const [profileDisplayName, setProfileDisplayName] = useState('');
  const [profileBio, setProfileBio] = useState('');
  const [profileEnabled, setProfileEnabled] = useState(false);
  const [savedHandle, setSavedHandle] = useState('');
  const [savedEnabled, setSavedEnabled] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [profileSuccess, setProfileSuccess] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  useEffect(() => {
    let active = true;
    setProfileLoading(true);
    void apiGetMyPublicProfile()
      .then((profile) => {
        if (!active) return;
        setProfileHandle(profile.handle);
        setProfileDisplayName(profile.displayName);
        setProfileBio(profile.bio);
        setProfileEnabled(profile.publicAgentEnabled);
        setSavedHandle(profile.handle);
        setSavedEnabled(profile.publicAgentEnabled);
      })
      .catch((err) => {
        if (!active) return;
        setProfileError(
          err instanceof Error ? err.message : 'Não foi possível carregar seu perfil público.',
        );
      })
      .finally(() => {
        if (active) setProfileLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const cleanHandle = normalizePublicHandle(profileHandle);
  const effectiveHandle = cleanHandle || savedHandle;
  const publicPath = effectiveHandle ? `/u/@${effectiveHandle}` : '';
  const publicUrl =
    typeof window !== 'undefined' && publicPath
      ? `${window.location.origin}${publicPath}`
      : publicPath;

  const handleSaveProfile = async (e: FormEvent) => {
    e.preventDefault();
    if (profileSaving) return;

    const normalized = normalizePublicHandle(profileHandle);
    if (!/^[a-z0-9][a-z0-9_-]{2,31}$/.test(normalized)) {
      setProfileError(
        'O @handle deve ter entre 3 e 32 caracteres (a-z, 0-9, hífen ou underscore).',
      );
      setProfileSuccess(null);
      return;
    }

    setProfileSaving(true);
    setProfileError(null);
    setProfileSuccess(null);

    try {
      const updated = await apiUpdateMyPublicProfile({
        handle: normalized,
        displayName: profileDisplayName.trim(),
        bio: profileBio.trim(),
        publicAgentEnabled: profileEnabled,
      });
      setProfileHandle(updated.handle);
      setProfileDisplayName(updated.displayName);
      setProfileBio(updated.bio);
      setProfileEnabled(updated.publicAgentEnabled);
      setSavedHandle(updated.handle);
      setSavedEnabled(updated.publicAgentEnabled);
      setProfileSuccess('Perfil do agente público salvo.');
    } catch (err) {
      setProfileError(
        err instanceof Error ? err.message : 'Não foi possível salvar o perfil público.',
      );
    } finally {
      setProfileSaving(false);
    }
  };

  const handleCopyPublicLink = async () => {
    if (!publicUrl) return;
    try {
      await navigator.clipboard.writeText(publicUrl);
      setCopiedLink(true);
      window.setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      setProfileError('Não foi possível copiar o link automaticamente.');
    }
  };

  const getDraft = (candidate: PublicCandidate): CandidateDraft => {
    return (
      drafts[candidate.id] ?? {
        title: candidate.title,
        sanitizedText: candidate.sanitizedText,
        folder: inferFolderFromSourcePath(candidate.sourcePath),
      }
    );
  };

  const updateDraft = (candidate: PublicCandidate, patch: Partial<CandidateDraft>) => {
    const current = getDraft(candidate);
    setDrafts((prev) => ({
      ...prev,
      [candidate.id]: { ...current, ...patch },
    }));
  };

  const handleToggleDiff = async (candidate: PublicCandidate) => {
    const nextOpen = !diffOpenMap[candidate.id];
    setDiffOpenMap((prev) => ({ ...prev, [candidate.id]: nextOpen }));
    if (!nextOpen) return;

    const currentDraft = getDraft(candidate);
    setDiffLoadingMap((prev) => ({ ...prev, [candidate.id]: true }));
    setError(null);
    try {
      const res = await apiGetCandidateDiff(candidate.id, currentDraft.sanitizedText);
      setDiffChangesMap((prev) => ({ ...prev, [candidate.id]: res.changes }));
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Não foi possível carregar o texto original.',
      );
      setDiffOpenMap((prev) => ({ ...prev, [candidate.id]: false }));
    } finally {
      setDiffLoadingMap((prev) => ({ ...prev, [candidate.id]: false }));
    }
  };

  const handlePromote = async (candidate: PublicCandidate) => {
    const currentDraft = getDraft(candidate);
    setBusyKey(`promote:${candidate.id}`);
    setError(null);
    try {
      await apiPromoteCandidate(candidate.id, {
        title: currentDraft.title.trim() || candidate.title,
        sanitizedText: currentDraft.sanitizedText.trim() || candidate.sanitizedText,
        folder: currentDraft.folder,
      });
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao publicar item.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleDismiss = async (candidate: PublicCandidate) => {
    setBusyKey(`dismiss:${candidate.id}`);
    setError(null);
    try {
      await apiDismissCandidate(candidate.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao ignorar item.');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemovePublic = async (concept: OkfConcept) => {
    const key = `remove:${concept.folder}/${concept.id}`;
    setBusyKey(key);
    setError(null);
    try {
      await apiDeletePublicConcept(concept.folder, concept.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao remover item.');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Public Agent Profile Card */}
      <section className="rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-0.5">
            <div className="flex items-center gap-2">
              <Globe className="h-4 w-4 text-blue-700" />
              <h2 className="text-sm font-semibold tracking-tight text-zinc-900">
                Seu Agente Público (<code className="font-mono text-xs">/u/@handle</code>)
              </h2>
            </div>
            <p className="text-xs leading-relaxed text-zinc-500">
              Permite que visitantes conversem apenas com os itens publicados abaixo. Sua memória privada nunca é exposta.
            </p>
          </div>

          {savedEnabled && savedHandle && (
            <span className="inline-flex items-center gap-1.5 rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
              Ativo
            </span>
          )}
        </div>

        {profileLoading ? (
          <div className="mt-4 flex items-center gap-2 text-xs text-zinc-500">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
            <span>Carregando configurações do agente público...</span>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSaveProfile(e)} className="mt-4 space-y-3.5">
            {profileError && (
              <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
                {profileError}
              </div>
            )}

            {profileSuccess && (
              <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
                {profileSuccess}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label
                  htmlFor="public-agent-handle"
                  className="mb-1 block text-xs font-medium text-zinc-700"
                >
                  @handle
                </label>
                <div className="flex items-center rounded-md border border-zinc-300 bg-white focus-within:border-blue-600 focus-within:ring-2 focus-within:ring-blue-600/20">
                  <span className="pl-3 font-mono text-xs text-zinc-400">@</span>
                  <input
                    id="public-agent-handle"
                    type="text"
                    value={profileHandle}
                    disabled={profileSaving}
                    onChange={(e) => {
                      setProfileHandle(e.target.value.replace(/^@+/, '').toLowerCase());
                      if (profileSuccess) setProfileSuccess(null);
                    }}
                    placeholder="seunome"
                    className="min-h-[38px] w-full border-0 bg-transparent px-2 font-mono text-xs text-zinc-900 placeholder:text-zinc-400 focus:shadow-none focus:outline-none sm:min-h-[34px]"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="public-agent-name"
                  className="mb-1 block text-xs font-medium text-zinc-700"
                >
                  Nome público
                </label>
                <input
                  id="public-agent-name"
                  type="text"
                  maxLength={80}
                  value={profileDisplayName}
                  disabled={profileSaving}
                  onChange={(e) => {
                    setProfileDisplayName(e.target.value);
                    if (profileSuccess) setProfileSuccess(null);
                  }}
                  placeholder="Ex.: Rafael Silva"
                  className="min-h-[38px] w-full rounded-md border border-zinc-300 bg-white px-3 text-xs text-zinc-900 placeholder:text-zinc-400 sm:min-h-[34px]"
                />
              </div>
            </div>

            <div>
              <label
                htmlFor="public-agent-bio"
                className="mb-1 block text-xs font-medium text-zinc-700"
              >
                Bio curta
              </label>
              <textarea
                id="public-agent-bio"
                rows={2}
                maxLength={300}
                value={profileBio}
                disabled={profileSaving}
                onChange={(e) => {
                  setProfileBio(e.target.value);
                  if (profileSuccess) setProfileSuccess(null);
                }}
                placeholder="Descreva em uma ou duas frases o que você faz e sobre o que visitantes podem perguntar."
                className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-xs leading-relaxed text-zinc-900 placeholder:text-zinc-400"
              />
            </div>

            <div className="flex flex-col gap-3 border-t border-zinc-100 pt-3 sm:flex-row sm:items-center sm:justify-between">
              <label className="inline-flex cursor-pointer items-center gap-2.5 select-none">
                <input
                  type="checkbox"
                  checked={profileEnabled}
                  disabled={profileSaving}
                  onChange={(e) => {
                    setProfileEnabled(e.target.checked);
                    if (profileSuccess) setProfileSuccess(null);
                  }}
                  className="h-4 w-4 rounded border-zinc-300 accent-blue-700"
                />
                <span className="text-xs font-medium text-zinc-800">
                  Ativar página pública
                </span>
              </label>

              <div className="flex flex-wrap items-center gap-2">
                {publicPath && (
                  <>
                    <button
                      type="button"
                      onClick={() => void handleCopyPublicLink()}
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[32px]"
                    >
                      {copiedLink ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-emerald-600" />
                          <span>Copiado</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5 text-zinc-500" />
                          <span>Copiar link</span>
                        </>
                      )}
                    </button>

                    <a
                      href={publicPath}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-blue-700 transition-colors hover:border-blue-200 hover:bg-blue-50 sm:min-h-[32px]"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>Abrir página</span>
                    </a>
                  </>
                )}

                <button
                  type="submit"
                  disabled={profileSaving}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-50 sm:min-h-[32px]"
                >
                  {profileSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  <span>Salvar perfil</span>
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
          {error}
        </div>
      )}

      {/* Pending review section */}
      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
              Aguardando revisão
            </h2>
            <span
              className={`rounded px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums ${
                pendingCandidates.length > 0
                  ? 'border border-amber-200 bg-amber-50 text-amber-800'
                  : 'bg-zinc-100 text-zinc-600'
              }`}
            >
              {pendingCandidates.length}
            </span>
          </div>
          <span className="text-xs text-zinc-500">Nada é publicado sem sua aprovação</span>
        </div>

        {pendingCandidates.length === 0 ? (
          <div className="rounded-lg border border-dashed border-zinc-300 bg-white px-5 py-8 text-center text-xs text-zinc-500 shadow-2xs">
            Nenhum item aguardando revisão no momento.
          </div>
        ) : (
          <div className="space-y-3">
            {pendingCandidates.map((candidate) => {
              const draft = getDraft(candidate);
              const diffOpen = Boolean(diffOpenMap[candidate.id]);
              const diffLoading = Boolean(diffLoadingMap[candidate.id]);
              const diffChanges = diffChangesMap[candidate.id] ?? [];
              const isPromoting = busyKey === `promote:${candidate.id}`;
              const isDismissing = busyKey === `dismiss:${candidate.id}`;
              const isBusy = isPromoting || isDismissing;

              const redactionsSummary =
                candidate.redactions.length > 0
                  ? candidate.redactions.map(formatRedactionLabel).join(' · ')
                  : 'Sem dados sensíveis detectados';

              return (
                <article
                  key={candidate.id}
                  className="space-y-3 rounded-lg border border-zinc-200/90 bg-white p-4 shadow-2xs"
                >
                  {/* Title + folder */}
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <input
                      type="text"
                      value={draft.title}
                      onChange={(e) => updateDraft(candidate, { title: e.target.value })}
                      aria-label="Título"
                      className="min-h-[40px] flex-1 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-sm font-medium text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                    />
                    <select
                      value={draft.folder}
                      onChange={(e) =>
                        updateDraft(candidate, { folder: e.target.value as OkfFolder })
                      }
                      aria-label="Pasta"
                      className="min-h-[40px] rounded-md border border-zinc-300 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[34px]"
                    >
                      {OKF_FOLDERS.map((folder) => (
                        <option key={folder} value={folder}>
                          {FOLDER_LABELS[folder]}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Compact PII redaction summary + Ver original toggle */}
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span
                      className={`inline-flex items-center gap-1.5 rounded border px-2 py-0.5 text-[11px] font-medium ${
                        candidate.redactions.length > 0
                          ? 'border-amber-200 bg-amber-50 text-amber-800'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-700'
                      }`}
                    >
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                          candidate.redactions.length > 0 ? 'bg-amber-500' : 'bg-emerald-600'
                        }`}
                      />
                      <span>
                        {candidate.redactions.length > 0
                          ? `Removido: ${redactionsSummary}`
                          : redactionsSummary}
                      </span>
                    </span>

                    <button
                      type="button"
                      onClick={() => void handleToggleDiff(candidate)}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded px-1.5 text-xs font-medium text-blue-700 transition-colors hover:bg-blue-50 hover:text-blue-800 sm:min-h-0"
                    >
                      {diffOpen ? (
                        <>
                          <EyeOff className="h-3.5 w-3.5" />
                          <span>Ocultar original</span>
                        </>
                      ) : (
                        <>
                          <Eye className="h-3.5 w-3.5" />
                          <span>Ver original</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Editable sanitized text */}
                  <textarea
                    rows={4}
                    value={draft.sanitizedText}
                    onChange={(e) =>
                      updateDraft(candidate, { sanitizedText: e.target.value })
                    }
                    className="w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-xs leading-relaxed text-zinc-900 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none"
                  />

                  {/* Diff / original */}
                  {diffOpen && (
                    <div className="rounded-md border border-zinc-200 bg-zinc-50 p-3 text-xs">
                      {diffLoading ? (
                        <div className="flex items-center gap-2 text-zinc-500">
                          <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                          <span>Carregando comparação...</span>
                        </div>
                      ) : diffChanges.length > 0 ? (
                        <p className="whitespace-pre-wrap leading-relaxed text-zinc-700">
                          {diffChanges.map((part, idx) => {
                            if (part.removed) {
                              return (
                                <span
                                  key={idx}
                                  className="rounded bg-rose-100 px-0.5 text-rose-800 line-through"
                                >
                                  {part.value}
                                </span>
                              );
                            }
                            if (part.added) {
                              return (
                                <span
                                  key={idx}
                                  className="rounded bg-emerald-100 px-0.5 text-emerald-900"
                                >
                                  {part.value}
                                </span>
                              );
                            }
                            return <span key={idx}>{part.value}</span>;
                          })}
                        </p>
                      ) : (
                        <p className="whitespace-pre-wrap leading-relaxed text-zinc-600">
                          {candidate.originalSnippet}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Actions */}
                  <div className="flex flex-wrap items-center justify-end gap-2 border-t border-zinc-100 pt-3">
                    <button
                      type="button"
                      onClick={() => void handleDismiss(candidate)}
                      disabled={isBusy}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-50 disabled:opacity-50 sm:min-h-[34px]"
                    >
                      {isDismissing && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>Ignorar</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handlePromote(candidate)}
                      disabled={isBusy || !draft.sanitizedText.trim()}
                      className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md bg-blue-700 px-4 text-xs font-medium text-white shadow-2xs transition-all duration-150 hover:bg-blue-800 active:translate-y-[0.5px] focus:ring-2 focus:ring-blue-600/30 focus:outline-none disabled:opacity-50 sm:min-h-[34px]"
                    >
                      {isPromoting && <Loader2 className="h-3 w-3 animate-spin" />}
                      <span>Publicar</span>
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </section>

      {/* Published section */}
      <section className="space-y-3 border-t border-zinc-200 pt-5">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-500">
            Publicados
          </h2>
          <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-zinc-600">
            {publicConcepts.length}
          </span>
        </div>

        {publicConcepts.length === 0 ? (
          <p className="text-xs text-zinc-500">Nenhum item publicado.</p>
        ) : (
          <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
            {publicConcepts.map((concept) => {
              const key = `remove:${concept.folder}/${concept.id}`;
              const isRemoving = busyKey === key;

              return (
                <article
                  key={`${concept.folder}/${concept.id}`}
                  className="flex flex-col justify-between gap-3 px-4 py-3.5 transition-colors hover:bg-zinc-50/40 sm:flex-row sm:items-start sm:gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-600" />
                      <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                        {concept.title}
                      </h3>
                      <span className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600">
                        {FOLDER_LABELS[concept.folder]}
                      </span>
                    </div>
                    {concept.summary && (
                      <p className="text-sm leading-relaxed text-zinc-600">{concept.summary}</p>
                    )}
                    {concept.body && concept.body.trim() !== concept.summary.trim() && (
                      <p className="whitespace-pre-line pt-0.5 text-xs leading-relaxed text-zinc-500">
                        {concept.body}
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => void handleRemovePublic(concept)}
                    disabled={isRemoving}
                    className="inline-flex min-h-[36px] shrink-0 items-center justify-center gap-1 self-start rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-600 transition-colors hover:border-rose-200 hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50 sm:min-h-[30px]"
                  >
                    {isRemoving && <Loader2 className="h-3 w-3 animate-spin" />}
                    <span>Remover</span>
                  </button>
                </article>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

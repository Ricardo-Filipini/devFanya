import { useRef, useState, type ChangeEvent, type DragEvent, type FormEvent } from 'react';
import {
  AlertCircle,
  ChevronRight,
  FileText,
  Globe,
  Loader2,
  Upload,
} from 'lucide-react';
import type { UploadRecord } from '../../../shared/contracts.js';
import {
  normalizeParticipant,
  type OnboardingUploadStats,
} from './onboardingApi.js';

interface DropzonePanelProps {
  uploads: UploadRecord[];
  stats: OnboardingUploadStats | null;
  uploading: boolean;
  loadingSample: boolean;
  importingUrl?: boolean;
  error: string | null;
  onFilesSelected: (files: File[]) => Promise<void> | void;
  onLoadSamplePack: () => Promise<void> | void;
  onImportUrl?: (url: string) => Promise<boolean | void> | boolean | void;
}

const ACCEPTED_EXTENSIONS = '.txt,.md,.pdf,.csv,.json,.xlsx,.ofx';

function formatCharCount(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(1).replace('.', ',')} mil caracteres`;
  }
  return `${count} caracteres`;
}

function formatFileSize(bytes: number): string {
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${Math.round(bytes / 1024)} KB`;
  }
  return `${bytes} B`;
}

export function DropzonePanel({
  uploads,
  stats,
  uploading,
  loadingSample,
  importingUrl = false,
  error,
  onFilesSelected,
  onLoadSamplePack,
  onImportUrl,
}: DropzonePanelProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [urlDraft, setUrlDraft] = useState('');
  const [urlInputError, setUrlInputError] = useState<string | null>(null);

  const busy = uploading || loadingSample || importingUrl;

  const handleDragOver = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!busy) setIsDragging(true);
  };

  const handleDragLeave = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    if (busy) return;
    const dropped = Array.from(e.dataTransfer.files);
    if (dropped.length > 0) {
      void onFilesSelected(dropped);
    }
  };

  const handleInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (selected.length > 0) {
      void onFilesSelected(selected);
    }
  };

  const handleUrlSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || !onImportUrl) return;
    const raw = urlDraft.trim();
    if (!raw) {
      setUrlInputError('Informe uma URL começando com https:// ou http://.');
      return;
    }
    let normalized = raw;
    if (!/^https?:\/\//i.test(normalized)) {
      normalized = `https://${normalized}`;
    }
    try {
      const parsed = new URL(normalized);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        setUrlInputError('Apenas endereços http:// ou https:// são aceitos.');
        return;
      }
    } catch {
      setUrlInputError('Endereço de URL inválido.');
      return;
    }

    setUrlInputError(null);
    const ok = await onImportUrl(normalized);
    if (ok !== false) {
      setUrlDraft('');
    }
  };

  const participants = (stats?.topParticipants ?? []).map(normalizeParticipant).slice(0, 6);
  const warnings = stats?.warnings ?? [];

  return (
    <section className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold tracking-tight text-zinc-900">Arquivos</h2>
        <p className="mt-1 text-sm leading-relaxed text-zinc-600">
          Envie conversas do WhatsApp (<code className="font-mono text-xs text-zinc-700">.txt</code>), carteira da B3 (<code className="font-mono text-xs text-zinc-700">.xlsx</code>), extratos (<code className="font-mono text-xs text-zinc-700">.ofx</code>), exportações de IA (<code className="font-mono text-xs text-zinc-700">.json</code>) ou notas e PDFs para estruturar sua memória local.
        </p>
      </div>

      {/* Tactile Cobalt-accented Dropzone */}
      <div
        role="button"
        tabIndex={0}
        onClick={() => !busy && fileInputRef.current?.click()}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && !busy) {
            e.preventDefault();
            fileInputRef.current?.click();
          }
        }}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`group flex cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed px-4 py-8 text-center transition-all duration-150 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:px-6 sm:py-10 ${
          isDragging
            ? 'border-blue-600 bg-blue-50/50 ring-2 ring-blue-600/15'
            : 'border-zinc-300 bg-white shadow-2xs hover:border-blue-400 hover:bg-blue-50/30'
        } ${busy ? 'pointer-events-none opacity-60' : ''}`}
      >
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={ACCEPTED_EXTENSIONS}
          onChange={handleInputChange}
          className="hidden"
          aria-label="Selecionar arquivos para importar"
        />

        {uploading ? (
          <>
            <div className="flex h-10 w-10 items-center justify-center rounded-lg border border-blue-200 bg-blue-50 text-blue-700">
              <Loader2 className="h-5 w-5 animate-spin" />
            </div>
            <p className="mt-3 text-sm font-medium text-zinc-900">Lendo arquivos...</p>
            <p className="mt-1 text-xs text-zinc-500">Extraindo conteúdo localmente</p>
          </>
        ) : (
          <>
            <div
              className={`flex h-10 w-10 items-center justify-center rounded-lg border transition-colors ${
                isDragging
                  ? 'border-blue-200 bg-blue-100/70 text-blue-700'
                  : 'border-zinc-200 bg-zinc-50 text-zinc-500 group-hover:border-blue-200 group-hover:bg-blue-50 group-hover:text-blue-700'
              }`}
            >
              <Upload className="h-4.5 w-4.5" />
            </div>
            <p className="mt-3 text-sm font-medium text-zinc-900">
              Arraste arquivos aqui ou{' '}
              <span className="text-blue-700 underline decoration-blue-300 underline-offset-2 group-hover:decoration-blue-600">
                escolha do computador
              </span>
            </p>
            <p className="mt-1 text-xs tabular-nums text-zinc-500">
              WhatsApp (.txt), B3/Excel (.xlsx), extratos (.ofx), ChatGPT/Claude (.json), PDF, Markdown ou CSV · até 25 MB
            </p>
          </>
        )}
      </div>

      {/* URL Import */}
      {onImportUrl && (
        <form
          onSubmit={(e) => void handleUrlSubmit(e)}
          className="rounded-lg border border-zinc-200/90 bg-white p-3 shadow-2xs"
        >
          <label
            htmlFor="onboarding-url-input"
            className="mb-1.5 block text-xs font-medium text-zinc-700"
          >
            Importar conteúdo de uma página web
          </label>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative flex-1">
              <Globe className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
              <input
                id="onboarding-url-input"
                type="text"
                inputMode="url"
                value={urlDraft}
                disabled={busy}
                onChange={(e) => {
                  setUrlDraft(e.target.value);
                  if (urlInputError) setUrlInputError(null);
                }}
                placeholder="https://... (site, artigo, RSS ou feed do YouTube)"
                className="min-h-[40px] w-full rounded-md border border-zinc-300 bg-white pr-3 pl-8 text-sm text-zinc-900 placeholder:text-zinc-400 sm:min-h-[36px]"
              />
            </div>
            <button
              type="submit"
              disabled={busy || !urlDraft.trim()}
              className="inline-flex min-h-[40px] shrink-0 items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[36px]"
            >
              {importingUrl && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              <span>{importingUrl ? 'Importando...' : 'Importar link'}</span>
            </button>
          </div>
          {urlInputError && (
            <p className="mt-1.5 text-xs text-rose-700">{urlInputError}</p>
          )}
        </form>
      )}

      {/* Secondary action row + native WhatsApp disclosure */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => void onLoadSamplePack()}
            disabled={busy}
            className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3.5 text-sm font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 active:translate-y-[0.5px] focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none disabled:opacity-50 sm:min-h-[34px]"
          >
            {loadingSample && <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />}
            <span>Carregar exemplo</span>
          </button>

          <span className="inline-flex items-center gap-1.5 text-xs text-emerald-700">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
            <span>Processamento e armazenamento local</span>
          </span>
        </div>

        {/* Native <details> export guides */}
        <div className="grid grid-cols-1 items-start gap-2.5 sm:grid-cols-2">
          <details className="group rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
            <summary className="flex min-h-[40px] cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-900 sm:min-h-[34px] [&::-webkit-details-marker]:hidden">
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform duration-150 group-open:rotate-90 group-open:text-blue-700" />
                <span>Como exportar uma conversa do WhatsApp</span>
              </span>
              <span className="shrink-0 font-mono text-[11px] text-zinc-400">.txt</span>
            </summary>
            <ol className="space-y-1.5 border-t border-zinc-100 bg-zinc-50/60 px-4 py-3 text-xs leading-relaxed text-zinc-600">
              <li>1. Abra a conversa desejada no WhatsApp.</li>
              <li>
                2. Toque no nome do contato ou em{' '}
                <strong className="font-medium text-zinc-800">⋮ → Mais</strong> e selecione{' '}
                <strong className="font-medium text-zinc-800">Exportar conversa</strong>.
              </li>
              <li>
                3. Escolha <strong className="font-medium text-zinc-800">Sem mídia</strong> e envie o
                arquivo <code className="font-mono text-[11px] text-zinc-800">.txt</code> acima.
              </li>
            </ol>
          </details>

          <details className="group rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
            <summary className="flex min-h-[40px] cursor-pointer list-none items-center justify-between gap-2 px-3.5 py-2 text-xs font-medium text-zinc-600 transition-colors hover:text-zinc-900 sm:min-h-[34px] [&::-webkit-details-marker]:hidden">
              <span className="inline-flex items-center gap-1.5">
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400 transition-transform duration-150 group-open:rotate-90 group-open:text-blue-700" />
                <span>Como exportar carteira da B3 (.xlsx) ou extrato (.ofx)</span>
              </span>
              <span className="shrink-0 font-mono text-[11px] text-zinc-400">.xlsx / .ofx</span>
            </summary>
            <ol className="space-y-1.5 border-t border-zinc-100 bg-zinc-50/60 px-4 py-3 text-xs leading-relaxed text-zinc-600">
              <li>
                1. Acesse a <strong className="font-medium text-zinc-800">Área do Investidor</strong>{' '}
                em <code className="font-mono text-[11px] text-zinc-800">investidor.b3.com.br</code>.
              </li>
              <li>
                2. Entre em <strong className="font-medium text-zinc-800">Extratos / Posição</strong>{' '}
                e clique em <strong className="font-medium text-zinc-800">Exportar Excel</strong>{' '}
                (<code className="font-mono text-[11px] text-zinc-800">.xlsx</code>).
              </li>
              <li>
                3. Para bancos, abra o Internet Banking e selecione{' '}
                <strong className="font-medium text-zinc-800">Exportar extrato</strong> no formato{' '}
                <code className="font-mono text-[11px] text-zinc-800">.ofx</code>.
              </li>
            </ol>
          </details>
        </div>
      </div>

      {/* Error */}
      {error && (
        <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Compact instant read summary */}
      {stats && (
        <div className="space-y-2.5 rounded-lg border border-zinc-200/90 bg-white px-4 py-3 text-xs text-zinc-600 shadow-2xs">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1.5 font-medium text-zinc-900 tabular-nums">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" />
              {stats.totalFiles} {stats.totalFiles === 1 ? 'arquivo' : 'arquivos'}
            </span>
            {stats.totalMessages > 0 && (
              <span className="tabular-nums">
                {stats.totalMessages.toLocaleString('pt-BR')} mensagens
              </span>
            )}
            {stats.totalChars > 0 && (
              <span className="tabular-nums">{formatCharCount(stats.totalChars)}</span>
            )}
          </div>

          {participants.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-zinc-500">Contatos:</span>
              {participants.map((p) => (
                <span
                  key={p.name}
                  className="inline-flex items-center gap-1 rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 text-[11px] text-zinc-700"
                >
                  <span>{p.name}</span>
                  {typeof p.count === 'number' && (
                    <span className="font-mono tabular-nums text-zinc-400">{p.count}</span>
                  )}
                </span>
              ))}
            </div>
          )}

          {warnings.length > 0 && (
            <div className="space-y-1 border-t border-zinc-100 pt-2">
              {warnings.map((warning, idx) => (
                <p key={`${warning}-${idx}`} className="text-[11px] text-amber-700">
                  {warning}
                </p>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Compact uploaded file chips */}
      {uploads.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {uploads.slice(0, 8).map((file) => (
            <span
              key={file.id}
              title={`${file.filename} · ${formatFileSize(file.sizeBytes)}`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs text-zinc-700 shadow-2xs"
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              <span className="max-w-[180px] truncate">{file.filename}</span>
              <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                {formatFileSize(file.sizeBytes)}
              </span>
            </span>
          ))}
          {uploads.length > 8 && (
            <span className="font-mono text-xs tabular-nums text-zinc-500">
              +{uploads.length - 8}
            </span>
          )}
        </div>
      )}
    </section>
  );
}

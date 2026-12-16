import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  FileCode2,
  FileText,
  Folder,
  FolderOpen,
  Loader2,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  X,
} from 'lucide-react';
import {
  OKF_FOLDERS,
  type HarnessFileEntry,
  type OkfFolder,
} from '../../../shared/contracts.js';
import { apiGetAppDetail, SCOPE_LABELS } from '../apps/appsApi.js';
import {
  apiDownloadAdvancedExport,
  apiGetAdvancedFile,
  apiGetAdvancedFiles,
  apiGetAppDiff,
  apiSaveAdvancedFile,
  apiUpdateAppScopes,
  type AdvancedExportTarget,
  type AdvancedTarget,
  type AppDiffResponse,
  type AppFileDiffEntry,
} from './advancedApi.js';

export interface AdvancedDrawerProps {
  open: boolean;
  onClose: () => void;
  activeTab: 'memory' | 'apps';
  activeAppId: string | null;
  onHarnessMutated: () => void;
}

type DrawerInnerTab = 'files' | 'diff' | 'scopes';

interface TreeFolderNode {
  kind: 'folder';
  name: string;
  fullPath: string;
  children: TreeNode[];
}

interface TreeFileNode {
  kind: 'file';
  name: string;
  fullPath: string;
  entry: HarnessFileEntry;
}

type TreeNode = TreeFolderNode | TreeFileNode;

function buildFileTree(entries: HarnessFileEntry[]): TreeNode[] {
  const rootChildren: TreeNode[] = [];

  for (const entry of entries) {
    const normalized = entry.path.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) continue;

    let currentLevel = rootChildren;
    let runningPath = '';

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      runningPath = runningPath ? `${runningPath}/${part}` : part;
      const isFile = i === parts.length - 1;

      if (isFile) {
        currentLevel.push({
          kind: 'file',
          name: part,
          fullPath: entry.path,
          entry,
        });
      } else {
        let folder = currentLevel.find(
          (node): node is TreeFolderNode => node.kind === 'folder' && node.name === part,
        );
        if (!folder) {
          folder = {
            kind: 'folder',
            name: part,
            fullPath: runningPath,
            children: [],
          };
          currentLevel.push(folder);
        }
        currentLevel = folder.children;
      }
    }
  }

  const sortNodes = (nodes: TreeNode[]): TreeNode[] =>
    nodes
      .sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .map((node) =>
        node.kind === 'folder' ? { ...node, children: sortNodes(node.children) } : node,
      );

  return sortNodes(rootChildren);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizeDiffLines(
  entry: AppFileDiffEntry,
): Array<{ type: 'added' | 'removed' | 'context'; text: string }> {
  if (Array.isArray(entry.lines) && entry.lines.length > 0) {
    return entry.lines;
  }

  const chunks = entry.changes ?? entry.parts ?? [];
  const result: Array<{ type: 'added' | 'removed' | 'context'; text: string }> = [];

  for (const chunk of chunks) {
    const type: 'added' | 'removed' | 'context' = chunk.added
      ? 'added'
      : chunk.removed
        ? 'removed'
        : 'context';
    const rawLines = chunk.value.split('\n');
    if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    for (const line of rawLines) {
      result.push({ type, text: line });
    }
  }

  return result;
}

export function AdvancedDrawer({
  open,
  onClose,
  activeTab,
  activeAppId,
  onHarnessMutated,
}: AdvancedDrawerProps) {
  const [contextTarget, setContextTarget] = useState<AdvancedTarget>('personal');
  const [innerTab, setInnerTab] = useState<DrawerInnerTab>('files');

  // Files state
  const [files, setFiles] = useState<HarnessFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [mobileTreeOpen, setMobileTreeOpen] = useState(true);

  // Selected file editor state
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [originalContent, setOriginalContent] = useState('');
  const [editorContent, setEditorContent] = useState('');
  const [loadingFile, setLoadingFile] = useState(false);
  const [savingFile, setSavingFile] = useState(false);
  const [fileFeedback, setFileFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  // Diff state
  const [diffData, setDiffData] = useState<AppDiffResponse | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  // Scopes state
  const [appName, setAppName] = useState<string | null>(null);
  const [appScopes, setAppScopes] = useState<OkfFolder[]>([]);
  const [scopesLoading, setScopesLoading] = useState(false);
  const [savingScopes, setSavingScopes] = useState(false);
  const [scopesFeedback, setScopesFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);
  const [exportingTarget, setExportingTarget] = useState<AdvancedExportTarget | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const nextTarget: AdvancedTarget =
      activeTab === 'apps' && activeAppId ? 'app' : 'personal';
    setContextTarget(nextTarget);
    if (nextTarget === 'personal') {
      setInnerTab('files');
    }
  }, [open, activeTab, activeAppId]);

  useEffect(() => {
    if (contextTarget === 'app' && !activeAppId) {
      setContextTarget('personal');
      setInnerTab('files');
    }
  }, [contextTarget, activeAppId]);

  const loadFiles = useCallback(async () => {
    if (!open) return;
    if (contextTarget === 'app' && !activeAppId) return;

    setFilesLoading(true);
    setFilesError(null);
    try {
      const res = await apiGetAdvancedFiles(contextTarget, activeAppId);
      setFiles(res.files);
      setSelectedPath((prev) => {
        if (prev && res.files.some((f) => f.path === prev)) return prev;
        return res.files[0]?.path ?? null;
      });
    } catch (err) {
      setFilesError(err instanceof Error ? err.message : 'Erro ao listar arquivos.');
      setFiles([]);
    } finally {
      setFilesLoading(false);
    }
  }, [open, contextTarget, activeAppId]);

  const loadFileContent = useCallback(async (filePath: string) => {
    setLoadingFile(true);
    setFileFeedback(null);
    try {
      const res = await apiGetAdvancedFile(filePath);
      setOriginalContent(res.content);
      setEditorContent(res.content);
    } catch (err) {
      setFileFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Não foi possível ler este arquivo.',
      });
    } finally {
      setLoadingFile(false);
    }
  }, []);

  const loadDiff = useCallback(async () => {
    if (!open || !activeAppId) return;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const res = await apiGetAppDiff(activeAppId);
      setDiffData(res);
    } catch (err) {
      setDiffError(err instanceof Error ? err.message : 'Erro ao calcular diff.');
    } finally {
      setDiffLoading(false);
    }
  }, [open, activeAppId]);

  const loadScopes = useCallback(async () => {
    if (!open || !activeAppId) return;
    setScopesLoading(true);
    setScopesFeedback(null);
    try {
      const detail = await apiGetAppDetail(activeAppId);
      setAppName(detail.manifest.name);
      setAppScopes(detail.manifest.requestedPersonalScopes);
    } catch (err) {
      setScopesFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao carregar escopos.',
      });
    } finally {
      setScopesLoading(false);
    }
  }, [open, activeAppId]);

  useEffect(() => {
    if (!open) return;
    if (innerTab === 'files') {
      void loadFiles();
    } else if (innerTab === 'diff' && contextTarget === 'app' && activeAppId) {
      void loadDiff();
    } else if (innerTab === 'scopes' && contextTarget === 'app' && activeAppId) {
      void loadScopes();
    }
  }, [open, contextTarget, innerTab, activeAppId, loadFiles, loadDiff, loadScopes]);

  useEffect(() => {
    if (!open || innerTab !== 'files' || !selectedPath) return;
    void loadFileContent(selectedPath);
  }, [open, innerTab, selectedPath, loadFileContent]);

  useEffect(() => {
    if (!open || !activeAppId) {
      setAppName(null);
      return;
    }
    void apiGetAppDetail(activeAppId)
      .then((d) => setAppName(d.manifest.name))
      .catch(() => setAppName(activeAppId));
  }, [open, activeAppId]);

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return files;
    return files.filter((f) => f.path.toLowerCase().includes(q));
  }, [files, fileQuery]);

  const fileTree = useMemo(() => buildFileTree(filteredFiles), [filteredFiles]);

  if (!open) return null;

  const isDirty = selectedPath !== null && editorContent !== originalContent;

  const handleSaveFile = async () => {
    if (!selectedPath || savingFile) return;
    setSavingFile(true);
    setFileFeedback(null);
    try {
      await apiSaveAdvancedFile(selectedPath, editorContent);
      setOriginalContent(editorContent);
      setFileFeedback({
        type: 'success',
        message: 'Arquivo salvo.',
      });
      onHarnessMutated();
      void loadFiles();
    } catch (err) {
      setFileFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao salvar arquivo.',
      });
    } finally {
      setSavingFile(false);
    }
  };

  const handleToggleScope = async (scope: OkfFolder) => {
    if (!activeAppId || savingScopes) return;
    const nextScopes: OkfFolder[] = appScopes.includes(scope)
      ? appScopes.filter((s) => s !== scope)
      : [...appScopes, scope];

    const previous = appScopes;
    setAppScopes(nextScopes);
    setSavingScopes(true);
    setScopesFeedback(null);

    try {
      const res = await apiUpdateAppScopes(activeAppId, nextScopes);
      setAppScopes(res.manifest.requestedPersonalScopes);
      setScopesFeedback({
        type: 'success',
        message: 'Permissões atualizadas.',
      });
      onHarnessMutated();
    } catch (err) {
      setAppScopes(previous);
      setScopesFeedback({
        type: 'error',
        message: err instanceof Error ? err.message : 'Erro ao atualizar escopos.',
      });
    } finally {
      setSavingScopes(false);
    }
  };

  const handleExportZip = async (target: AdvancedExportTarget) => {
    if (exportingTarget) return;
    setExportingTarget(target);
    setExportError(null);
    try {
      await apiDownloadAdvancedExport(target, activeAppId);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Erro ao exportar arquivo .zip.');
    } finally {
      setExportingTarget(null);
    }
  };

  const toggleFolder = (folderPath: string) => {
    setCollapsedFolders((prev) => ({ ...prev, [folderPath]: !prev[folderPath] }));
  };

  const renderTreeNodes = (nodes: TreeNode[], depth = 0) =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const collapsed = Boolean(collapsedFolders[node.fullPath]) && !fileQuery.trim();
        return (
          <div key={`folder:${node.fullPath}`}>
            <button
              type="button"
              onClick={() => toggleFolder(node.fullPath)}
              style={{ paddingLeft: `${depth * 12 + 8}px` }}
              className="flex w-full items-center gap-1.5 rounded-md py-1 pr-2 text-left text-xs text-zinc-600 hover:bg-zinc-200/50 hover:text-zinc-900"
            >
              {collapsed ? (
                <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              )}
              {collapsed ? (
                <Folder className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
              ) : (
                <FolderOpen className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
              )}
              <span className="truncate font-medium">{node.name}</span>
            </button>
            {!collapsed && <div>{renderTreeNodes(node.children, depth + 1)}</div>}
          </div>
        );
      }

      const active = selectedPath === node.fullPath;
      const isCode = /\.(js|ts|css|json|html)$/i.test(node.name);
      return (
        <button
          key={`file:${node.fullPath}`}
          type="button"
          onClick={() => {
            setSelectedPath(node.fullPath);
            setFileFeedback(null);
            setMobileTreeOpen(false);
          }}
          style={{ paddingLeft: `${depth * 12 + 22}px` }}
          className={`flex min-h-[34px] w-full items-center justify-between gap-2 rounded-md py-1 pr-2 text-left text-xs transition-colors sm:min-h-[28px] ${
            active
              ? 'bg-blue-50 font-medium text-blue-800'
              : 'text-zinc-700 hover:bg-zinc-200/40'
          }`}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            {isCode ? (
              <FileCode2
                className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-blue-700' : 'text-zinc-400'}`}
              />
            ) : (
              <FileText
                className={`h-3.5 w-3.5 shrink-0 ${active ? 'text-blue-700' : 'text-zinc-400'}`}
              />
            )}
            <span className="truncate font-mono text-[11px]">{node.name}</span>
          </span>
          <span className="shrink-0 font-mono text-[10px] tabular-nums text-zinc-400">
            {formatBytes(node.entry.sizeBytes)}
          </span>
        </button>
      );
    });

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-zinc-950/35">
      <div className="hidden flex-1 sm:block" onClick={onClose} aria-hidden="true" />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Arquivos"
        className="flex h-[100dvh] w-full max-w-2xl flex-col border-l border-zinc-200 bg-white shadow-xl"
      >
        {/* Top Drawer Header */}
        <div className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-4 py-2">
          <h2 className="text-sm font-semibold tracking-tight text-zinc-900">Arquivos</h2>

          <div className="flex items-center gap-2">
            {/* Segmented Selector: Memória | App atual */}
            <div className="inline-flex rounded-md border border-zinc-200 bg-zinc-100 p-0.5">
              <button
                type="button"
                onClick={() => {
                  setContextTarget('personal');
                  setInnerTab('files');
                }}
                className={`min-h-[30px] rounded px-2.5 text-xs font-medium transition-colors sm:min-h-[26px] ${
                  contextTarget === 'personal'
                    ? 'bg-white text-zinc-900 shadow-2xs'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                Memória
              </button>
              <button
                type="button"
                disabled={!activeAppId}
                onClick={() => {
                  if (!activeAppId) return;
                  setContextTarget('app');
                }}
                title={
                  activeAppId
                    ? `Inspecionar ${appName ?? activeAppId}`
                    : 'Abra um app para inspecionar seus arquivos'
                }
                className={`min-h-[30px] rounded px-2.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[26px] ${
                  contextTarget === 'app'
                    ? 'bg-white text-zinc-900 shadow-2xs'
                    : 'text-zinc-600 hover:text-zinc-900'
                }`}
              >
                App atual
              </button>
            </div>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-800 sm:min-h-[30px] sm:min-w-[30px]"
              aria-label="Fechar"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Simple Text Tabs Bar */}
        <div className="flex min-h-[40px] shrink-0 items-center justify-between gap-3 border-b border-zinc-200 bg-zinc-50/70 px-4">
          <nav className="flex items-center gap-4 overflow-x-auto">
            <button
              type="button"
              onClick={() => setInnerTab('files')}
              className={`flex min-h-[40px] shrink-0 items-center whitespace-nowrap border-b-2 text-xs font-medium transition-colors ${
                innerTab === 'files'
                  ? 'border-blue-700 text-blue-700'
                  : 'border-transparent text-zinc-500 hover:text-zinc-800'
              }`}
            >
              Arquivos
            </button>

            {contextTarget === 'app' && activeAppId && (
              <>
                <button
                  type="button"
                  onClick={() => setInnerTab('diff')}
                  className={`flex min-h-[40px] shrink-0 items-center whitespace-nowrap border-b-2 text-xs font-medium transition-colors ${
                    innerTab === 'diff'
                      ? 'border-blue-700 text-blue-700'
                      : 'border-transparent text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  Diff
                </button>
                <button
                  type="button"
                  onClick={() => setInnerTab('scopes')}
                  className={`flex min-h-[40px] shrink-0 items-center whitespace-nowrap border-b-2 text-xs font-medium transition-colors ${
                    innerTab === 'scopes'
                      ? 'border-blue-700 text-blue-700'
                      : 'border-transparent text-zinc-500 hover:text-zinc-800'
                  }`}
                >
                  Escopos
                </button>
              </>
            )}
          </nav>

          <span className="hidden truncate font-mono text-[11px] text-zinc-400 sm:inline">
            {contextTarget === 'app' && activeAppId
              ? appName ?? activeAppId
              : 'workspace/personal'}
          </span>
        </div>

        {/* Main Drawer Body */}
        <div className="min-h-0 flex-1 overflow-hidden">
          {innerTab === 'files' && (
            <div className="flex h-full min-h-0 flex-col md:flex-row">
              {/* Mobile collapsible file tree bar */}
              <button
                type="button"
                onClick={() => setMobileTreeOpen((prev) => !prev)}
                aria-expanded={mobileTreeOpen}
                className="flex min-h-[40px] shrink-0 items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 text-xs font-medium text-zinc-700 md:hidden"
              >
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {mobileTreeOpen ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-blue-700" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
                  )}
                  <span className="truncate">
                    {mobileTreeOpen ? 'Ocultar lista de arquivos' : 'Mostrar lista de arquivos'}
                  </span>
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-zinc-400">
                  {files.length}
                </span>
              </button>

              {/* Left File Tree (collapsible & height-bounded on < md, 260px sidebar on md+) */}
              <div
                className={`${
                  mobileTreeOpen ? 'flex max-h-[38dvh]' : 'hidden'
                } min-h-0 shrink-0 flex-col border-b border-zinc-200 bg-zinc-50/50 md:flex md:max-h-none md:w-64 md:border-r md:border-b-0`}
              >
                <div className="flex items-center gap-1.5 border-b border-zinc-200 p-2.5">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                    <input
                      type="text"
                      value={fileQuery}
                      onChange={(e) => setFileQuery(e.target.value)}
                      placeholder="Filtrar..."
                      className="min-h-[36px] w-full rounded-md border border-zinc-300 bg-white py-1 pr-2 pl-7 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/20 focus:outline-none sm:min-h-[30px]"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => void loadFiles()}
                    disabled={filesLoading}
                    title="Recarregar"
                    aria-label="Recarregar lista de arquivos"
                    className="inline-flex min-h-[36px] min-w-[36px] items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-500 transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 sm:min-h-[30px] sm:min-w-[30px]"
                  >
                    <RefreshCw
                      className={`h-3.5 w-3.5 ${filesLoading ? 'animate-spin text-blue-700' : ''}`}
                    />
                  </button>
                </div>

                <div className="min-h-0 flex-1 overflow-y-auto p-2">
                  {filesLoading && files.length === 0 ? (
                    <div className="flex items-center justify-center py-8 text-xs text-zinc-500">
                      <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin text-blue-700" />
                      Carregando...
                    </div>
                  ) : filesError ? (
                    <div className="rounded-md border border-rose-200 bg-rose-50 p-2.5 text-xs text-rose-700">
                      {filesError}
                    </div>
                  ) : fileTree.length === 0 ? (
                    <p className="py-8 text-center text-xs text-zinc-400">Nenhum arquivo.</p>
                  ) : (
                    <div className="space-y-0.5">{renderTreeNodes(fileTree)}</div>
                  )}
                </div>
              </div>

              {/* Right Monospace Editor */}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-white">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 px-3 py-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <code className="truncate font-mono text-xs text-zinc-700">
                      {selectedPath ?? 'Selecione um arquivo'}
                    </code>
                    {isDirty && (
                      <span className="shrink-0 rounded border border-amber-200 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-800">
                        alterado
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isDirty && (
                      <button
                        type="button"
                        onClick={() => {
                          setEditorContent(originalContent);
                          setFileFeedback(null);
                        }}
                        className="inline-flex min-h-[34px] items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[28px]"
                      >
                        <RotateCcw className="h-3 w-3" />
                        Reverter
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={!selectedPath || !isDirty || savingFile || loadingFile}
                      onClick={() => void handleSaveFile()}
                      className="inline-flex min-h-[34px] items-center gap-1 rounded-md bg-zinc-900 px-2.5 text-xs font-medium text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-[28px]"
                    >
                      {savingFile ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Save className="h-3 w-3" />
                      )}
                      Salvar
                    </button>
                  </div>
                </div>

                {fileFeedback && (
                  <div
                    className={`flex items-center gap-2 border-b px-3 py-1.5 text-xs ${
                      fileFeedback.type === 'success'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-rose-200 bg-rose-50 text-rose-700'
                    }`}
                  >
                    {fileFeedback.type === 'success' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{fileFeedback.message}</span>
                  </div>
                )}

                <div className="relative min-h-0 flex-1">
                  {loadingFile ? (
                    <div className="flex h-full items-center justify-center text-xs text-zinc-500">
                      <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin text-blue-700" />
                      Carregando...
                    </div>
                  ) : selectedPath ? (
                    <textarea
                      value={editorContent}
                      onChange={(e) => setEditorContent(e.target.value)}
                      spellCheck={false}
                      className="h-full w-full resize-none bg-white p-3.5 font-mono text-xs leading-relaxed text-zinc-800 focus:ring-2 focus:ring-blue-600/15 focus:outline-none focus:ring-inset"
                    />
                  ) : (
                    <div className="flex h-full items-center justify-center p-6 text-center text-xs text-zinc-400">
                      Selecione um arquivo para visualizar ou editar.
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {innerTab === 'diff' && contextTarget === 'app' && activeAppId && (
            <div className="flex h-full flex-col overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/50 px-4 py-2.5">
                <div className="flex min-w-0 items-center gap-2 font-mono text-xs text-zinc-600">
                  {diffData ? (
                    <>
                      <span className="truncate">{diffData.baseLabel}</span>
                      <span className="text-zinc-400">→</span>
                      <span className="truncate font-medium text-zinc-900">
                        {diffData.targetLabel}
                      </span>
                    </>
                  ) : (
                    <span className="text-zinc-400">Carregando...</span>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void loadDiff()}
                  disabled={diffLoading}
                  className="inline-flex min-h-[34px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-50 sm:min-h-[28px]"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${diffLoading ? 'animate-spin text-blue-700' : ''}`}
                  />
                  Atualizar
                </button>
              </div>

              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4">
                {diffLoading ? (
                  <div className="flex items-center justify-center py-12 text-xs text-zinc-500">
                    <Loader2 className="mr-2 h-4 w-4 animate-spin text-blue-700" />
                    Calculando diferenças...
                  </div>
                ) : diffError ? (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">
                    {diffError}
                  </div>
                ) : !diffData || diffData.diffs.length === 0 ? (
                  <p className="py-12 text-center text-xs text-zinc-500">
                    Nenhuma diferença encontrada.
                  </p>
                ) : (
                  diffData.diffs.map((entry) => {
                    const lines = normalizeDiffLines(entry);
                    const addedCount =
                      entry.additions ?? lines.filter((l) => l.type === 'added').length;
                    const removedCount =
                      entry.deletions ?? lines.filter((l) => l.type === 'removed').length;

                    return (
                      <div
                        key={entry.path}
                        className="overflow-hidden rounded-lg border border-zinc-200/90 bg-white shadow-2xs"
                      >
                        <div className="flex items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50 px-3 py-1.5">
                          <code className="truncate font-mono text-xs font-medium text-zinc-800">
                            {entry.path}
                          </code>
                          <div className="flex shrink-0 items-center gap-2 font-mono text-[11px] tabular-nums">
                            {addedCount > 0 && (
                              <span className="text-emerald-700">+{addedCount}</span>
                            )}
                            {removedCount > 0 && (
                              <span className="text-rose-700">-{removedCount}</span>
                            )}
                          </div>
                        </div>

                        <div className="max-h-80 overflow-auto font-mono text-xs leading-relaxed">
                          {lines.map((line, idx) => (
                            <div
                              key={idx}
                              className={`flex px-3 py-0.5 whitespace-pre-wrap break-all ${
                                line.type === 'added'
                                  ? 'bg-emerald-50 text-emerald-950'
                                  : line.type === 'removed'
                                    ? 'bg-rose-50 text-rose-950'
                                    : 'text-zinc-600'
                              }`}
                            >
                              <span
                                className={`mr-2 inline-block w-3 shrink-0 select-none ${
                                  line.type === 'added'
                                    ? 'text-emerald-600'
                                    : line.type === 'removed'
                                      ? 'text-rose-600'
                                      : 'text-zinc-300'
                                }`}
                              >
                                {line.type === 'added' ? '+' : line.type === 'removed' ? '-' : ' '}
                              </span>
                              <span>{line.text}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          )}

          {innerTab === 'scopes' && contextTarget === 'app' && activeAppId && (
            <div className="h-full overflow-y-auto p-4 sm:p-5">
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                    Escopos de memória
                  </h3>
                  <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                    Pastas da memória pessoal que {appName ?? activeAppId} pode consultar.
                  </p>
                </div>

                {scopesFeedback && (
                  <div
                    className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-xs ${
                      scopesFeedback.type === 'success'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-rose-200 bg-rose-50 text-rose-700'
                    }`}
                  >
                    {scopesFeedback.type === 'success' ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                    ) : (
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    )}
                    <span>{scopesFeedback.message}</span>
                  </div>
                )}

                {scopesLoading ? (
                  <div className="flex items-center gap-2 py-6 text-xs text-zinc-500">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                    Carregando...
                  </div>
                ) : (
                  <div className="divide-y divide-zinc-200 rounded-lg border border-zinc-200/90 bg-white shadow-2xs">
                    {OKF_FOLDERS.map((scope) => {
                      const enabled = appScopes.includes(scope);
                      const meta = SCOPE_LABELS[scope];
                      return (
                        <label
                          key={scope}
                          className="flex cursor-pointer items-center justify-between gap-4 px-3.5 py-3 transition-colors hover:bg-zinc-50"
                        >
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-zinc-900">
                                {meta.label}
                              </span>
                              <code className="font-mono text-[11px] text-zinc-400">
                                okf/{scope}/
                              </code>
                            </div>
                            <p className="mt-0.5 text-xs leading-relaxed text-zinc-500">
                              {meta.description}
                            </p>
                          </div>

                          <input
                            type="checkbox"
                            checked={enabled}
                            disabled={savingScopes}
                            onChange={() => void handleToggleScope(scope)}
                            className="h-4 w-4 shrink-0 rounded border-zinc-300 accent-blue-700 disabled:opacity-50"
                          />
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Footer: Discrete .zip Export Buttons */}
        <div className="shrink-0 space-y-1.5 border-t border-zinc-200 bg-zinc-50 px-4 py-2.5">
          {exportError && (
            <p className="text-xs text-rose-700">{exportError}</p>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <span className="text-xs font-medium text-zinc-500">Exportar (.zip)</span>

            <div className="flex flex-wrap items-center gap-2">
              {contextTarget === 'personal' ? (
                <>
                  <button
                    type="button"
                    disabled={exportingTarget !== null}
                    onClick={() => void handleExportZip('personal-private')}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[30px]"
                  >
                    {exportingTarget === 'personal-private' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                    ) : (
                      <Download className="h-3.5 w-3.5 text-zinc-500" />
                    )}
                    Privado (.zip)
                  </button>
                  <button
                    type="button"
                    disabled={exportingTarget !== null}
                    onClick={() => void handleExportZip('personal-public')}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[30px]"
                  >
                    {exportingTarget === 'personal-public' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                    ) : (
                      <Download className="h-3.5 w-3.5 text-zinc-500" />
                    )}
                    Público (.zip)
                  </button>
                </>
              ) : (
                activeAppId && (
                  <button
                    type="button"
                    disabled={exportingTarget !== null}
                    onClick={() => void handleExportZip('app')}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 shadow-2xs transition-colors hover:border-zinc-300 hover:bg-zinc-50 hover:text-zinc-900 disabled:opacity-50 sm:min-h-[30px]"
                  >
                    {exportingTarget === 'app' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                    ) : (
                      <Download className="h-3.5 w-3.5 text-zinc-500" />
                    )}
                    App (.zip)
                  </button>
                )
              )}
            </div>
          </div>
        </div>
      </aside>
    </div>
  );
}

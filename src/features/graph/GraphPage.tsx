import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import {
  AlertCircle,
  ArrowRight,
  Expand,
  Filter,
  Loader2,
  Maximize2,
  MessageCircle,
  Minimize2,
  RefreshCw,
  RotateCcw,
  Send,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  GraphCluster,
  GraphEdge,
  GraphFilterResult,
  GraphNode,
  OkfGraphPayload,
} from '../../../shared/contracts.js';
import { apiFilterOkfGraph, apiGetOkfGraph } from './graphApi.js';

export interface GraphPageProps {
  activeKeyConfigured: boolean;
  onOpenSettings: () => void;
  refreshSignal?: number;
}

interface Point {
  x: number;
  y: number;
}

interface FolderTheme {
  label: string;
  stroke: string;
  dot: string;
  softFill: string;
  badgeClass: string;
}

const FOLDER_THEMES: Record<string, FolderTheme> = {
  perfil: {
    label: 'Perfil',
    stroke: '#3F3F46',
    dot: '#3F3F46',
    softFill: '#F4F4F5',
    badgeClass: 'border-zinc-300 bg-zinc-100 text-zinc-700',
  },
  rotinas: {
    label: 'Rotinas',
    stroke: '#B45309',
    dot: '#B45309',
    softFill: '#FFFBEB',
    badgeClass: 'border-amber-200 bg-amber-50 text-amber-800',
  },
  pessoas: {
    label: 'Pessoas',
    stroke: '#047857',
    dot: '#047857',
    softFill: '#ECFDF5',
    badgeClass: 'border-emerald-200 bg-emerald-50 text-emerald-800',
  },
  projetos: {
    label: 'Projetos',
    stroke: '#1D4ED8',
    dot: '#1D4ED8',
    softFill: '#EFF6FF',
    badgeClass: 'border-blue-200 bg-blue-50 text-blue-800',
  },
  skills: {
    label: 'Regras',
    stroke: '#0369A1',
    dot: '#0369A1',
    softFill: '#F0F9FF',
    badgeClass: 'border-sky-200 bg-sky-50 text-sky-800',
  },
};

const DEFAULT_THEME: FolderTheme = {
  label: 'Nota',
  stroke: '#52525B',
  dot: '#52525B',
  softFill: '#F4F4F5',
  badgeClass: 'border-zinc-200 bg-zinc-50 text-zinc-700',
};

const QUICK_FILTER_CHIPS = [
  { label: 'Só pessoas e projetos', action: 'filter' as const },
  { label: 'Expandir rotinas', action: 'filter' as const },
  { label: 'Mostrar tudo', action: 'reset' as const },
];

const RELATION_LABELS: Record<GraphEdge['relation'], string> = {
  contains: 'pertence',
  shared_tag: 'tag em comum',
  mentions: 'menciona',
  skill_link: 'regra ligada',
};

function getTheme(folder: string): FolderTheme {
  return FOLDER_THEMES[folder.toLowerCase()] ?? DEFAULT_THEME;
}

function truncateLabel(text: string, max = 22): string {
  const clean = text.trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function buildCurvedPath(a: Point, b: Point, bend = 0.14): string {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const mx = (a.x + b.x) / 2;
  const my = (a.y + b.y) / 2;
  const nx = -dy * bend;
  const ny = dx * bend;
  return `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${(mx + nx).toFixed(1)} ${(my + ny).toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
}

interface FilterHistoryItem {
  id: string;
  instruction: string;
  explanation: string;
  visibleCount: number;
  highlightedCount: number;
}

interface RenderedEdge {
  id: string;
  fromId: string;
  toId: string;
  from: Point;
  to: Point;
  relation: GraphEdge['relation'] | 'cluster_link';
  weight: number;
  label: string;
}

export function GraphPage({
  activeKeyConfigured,
  onOpenSettings,
  refreshSignal = 0,
}: GraphPageProps) {
  const [graph, setGraph] = useState<OkfGraphPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [expandedClusters, setExpandedClusters] = useState<Set<string>>(() => new Set());
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedClusterId, setSelectedClusterId] = useState<string | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  // Active AI / chat filter state
  const [activeFilter, setActiveFilter] = useState<GraphFilterResult | null>(null);
  const [filterInput, setFilterInput] = useState('');
  const [filtering, setFiltering] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);
  const [filterHistory, setFilterHistory] = useState<FilterHistoryItem[]>([]);
  const [mobileFilterOpen, setMobileFilterOpen] = useState(false);

  // Viewport pan & zoom
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 600,
  });
  const [camera, setCamera] = useState<{ x: number; y: number; scale: number }>({
    x: 0,
    y: 0,
    scale: 1,
  });

  // Pointer drag & pinch state
  const pointersRef = useRef<Map<number, Point>>(new Map());
  const dragStartRef = useRef<{
    pointerId: number;
    startClient: Point;
    startCam: Point;
    moved: boolean;
  } | null>(null);
  const pinchStartRef = useRef<{ dist: number; scale: number } | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const fetchGraph = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const data = await apiGetOkfGraph();
      setGraph(data);
    } catch (err) {
      setLoadError(
        err instanceof Error ? err.message : 'Não foi possível carregar o mapa da memória.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchGraph();
  }, [fetchGraph, refreshSignal]);

  // Close mobile filter drawer or inspector with Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (mobileFilterOpen) {
        setMobileFilterOpen(false);
      } else if (selectedNodeId || selectedClusterId) {
        setSelectedNodeId(null);
        setSelectedClusterId(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileFilterOpen, selectedNodeId, selectedClusterId]);

  // Measure canvas container for crisp SVG centering
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;

    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setCanvasSize({ width: rect.width, height: rect.height });
      }
    };
    updateSize();

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  const nodeById = useMemo(() => {
    const map = new Map<string, GraphNode>();
    for (const n of graph?.nodes ?? []) {
      map.set(n.id, n);
    }
    return map;
  }, [graph]);

  const clusterById = useMemo(() => {
    const map = new Map<string, GraphCluster>();
    for (const c of graph?.clusters ?? []) {
      map.set(c.id, c);
    }
    return map;
  }, [graph]);

  // Visible node IDs (all nodes when no filter is active)
  const visibleNodeIdSet = useMemo(() => {
    if (!graph) return new Set<string>();
    if (!activeFilter) {
      return new Set(graph.nodes.map((n) => n.id));
    }
    return new Set(activeFilter.visibleNodeIds);
  }, [graph, activeFilter]);

  const highlightedNodeIdSet = useMemo(() => {
    return new Set(activeFilter?.highlightedNodeIds ?? []);
  }, [activeFilter]);

  const visibleNodesByCluster = useMemo(() => {
    const map = new Map<string, GraphNode[]>();
    for (const c of graph?.clusters ?? []) {
      map.set(c.id, []);
    }
    for (const n of graph?.nodes ?? []) {
      if (!visibleNodeIdSet.has(n.id)) continue;
      const list = map.get(n.clusterId);
      if (list) list.push(n);
      else map.set(n.clusterId, [n]);
    }
    return map;
  }, [graph, visibleNodeIdSet]);

  const visibleClusters = useMemo(() => {
    if (!graph) return [];
    if (!activeFilter) return graph.clusters;
    return graph.clusters.filter(
      (c) =>
        (visibleNodesByCluster.get(c.id)?.length ?? 0) > 0 ||
        expandedClusters.has(c.id),
    );
  }, [graph, activeFilter, visibleNodesByCluster, expandedClusters]);

  // Compute deterministic Macro (cluster ring) + Micro (orbiting concept nodes) coordinates
  const layout = useMemo(() => {
    const clusterPositions = new Map<string, Point & { angle: number; radius: number }>();
    const nodePositions = new Map<string, Point>();

    const clusters = visibleClusters;
    const anyExpanded = expandedClusters.size > 0;
    const ringRadius =
      clusters.length <= 1 ? 0 : anyExpanded ? 255 : 195;

    clusters.forEach((cluster, idx) => {
      const angle =
        clusters.length <= 1
          ? -Math.PI / 2
          : -Math.PI / 2 + (idx / clusters.length) * Math.PI * 2;
      const cx = Math.cos(angle) * ringRadius;
      const cy = Math.sin(angle) * ringRadius;
      const count = visibleNodesByCluster.get(cluster.id)?.length ?? 0;
      const radius = Math.min(48, Math.max(30, 28 + Math.sqrt(Math.max(count, 1)) * 6.5));
      clusterPositions.set(cluster.id, { x: cx, y: cy, angle, radius });

      if (expandedClusters.has(cluster.id)) {
        const items = visibleNodesByCluster.get(cluster.id) ?? [];
        const total = items.length;
        const perInnerRing = 7;

        items.forEach((node, nIdx) => {
          const ringIdx = Math.floor(nIdx / perInnerRing);
          const idxInRing = nIdx % perInnerRing;
          const countInRing = Math.min(perInnerRing, total - ringIdx * perInnerRing);
          const orbitDist = 112 + ringIdx * 72;

          let theta: number;
          if (clusters.length <= 1) {
            theta = -Math.PI / 2 + (idxInRing / Math.max(countInRing, 1)) * Math.PI * 2;
          } else {
            const spread = Math.min(Math.PI * 1.32, Math.max(0.55, (countInRing - 1) * 0.42));
            const startAngle = angle - spread / 2;
            theta =
              countInRing === 1
                ? angle
                : startAngle + (idxInRing / (countInRing - 1)) * spread;
          }

          nodePositions.set(node.id, {
            x: cx + Math.cos(theta) * orbitDist,
            y: cy + Math.sin(theta) * orbitDist,
          });
        });
      }
    });

    return { clusterPositions, nodePositions };
  }, [visibleClusters, visibleNodesByCluster, expandedClusters]);

  // Compute rendered edges: `contains` for expanded clusters + cross-node & aggregated inter-cluster edges
  const renderedEdges = useMemo<RenderedEdge[]>(() => {
    if (!graph) return [];
    const results: RenderedEdge[] = [];
    const aggregatedMap = new Map<
      string,
      { fromId: string; toId: string; from: Point; to: Point; weight: number }
    >();

    for (const edge of graph.edges) {
      if (edge.relation === 'contains') {
        const cPos = layout.clusterPositions.get(edge.source);
        const nPos = layout.nodePositions.get(edge.target);
        if (cPos && nPos && visibleNodeIdSet.has(edge.target)) {
          results.push({
            id: edge.id,
            fromId: edge.source,
            toId: edge.target,
            from: cPos,
            to: nPos,
            relation: 'contains',
            weight: 1,
            label: 'pertence',
          });
        }
        continue;
      }

      if (!visibleNodeIdSet.has(edge.source) || !visibleNodeIdSet.has(edge.target)) {
        continue;
      }

      const sourceNode = nodeById.get(edge.source);
      const targetNode = nodeById.get(edge.target);
      if (!sourceNode || !targetNode) continue;

      const sourceExpanded = expandedClusters.has(sourceNode.clusterId);
      const targetExpanded = expandedClusters.has(targetNode.clusterId);

      const resolvedFromId = sourceExpanded ? sourceNode.id : sourceNode.clusterId;
      const resolvedToId = targetExpanded ? targetNode.id : targetNode.clusterId;
      if (resolvedFromId === resolvedToId) continue;

      const fromPt = sourceExpanded
        ? layout.nodePositions.get(sourceNode.id)
        : layout.clusterPositions.get(sourceNode.clusterId);
      const toPt = targetExpanded
        ? layout.nodePositions.get(targetNode.id)
        : layout.clusterPositions.get(targetNode.clusterId);

      if (!fromPt || !toPt) continue;

      if (sourceExpanded && targetExpanded) {
        results.push({
          id: edge.id,
          fromId: resolvedFromId,
          toId: resolvedToId,
          from: fromPt,
          to: toPt,
          relation: edge.relation,
          weight: edge.weight,
          label: edge.label || RELATION_LABELS[edge.relation],
        });
      } else {
        const pairKey = [resolvedFromId, resolvedToId].sort().join('::');
        const existing = aggregatedMap.get(pairKey);
        if (existing) {
          existing.weight += 1;
        } else {
          aggregatedMap.set(pairKey, {
            fromId: resolvedFromId,
            toId: resolvedToId,
            from: fromPt,
            to: toPt,
            weight: 1,
          });
        }
      }
    }

    for (const [key, agg] of aggregatedMap.entries()) {
      results.push({
        id: `agg:${key}`,
        fromId: agg.fromId,
        toId: agg.toId,
        from: agg.from,
        to: agg.to,
        relation: 'cluster_link',
        weight: agg.weight,
        label: agg.weight === 1 ? '1 conexão' : `${agg.weight} conexões`,
      });
    }

    return results;
  }, [graph, layout, visibleNodeIdSet, nodeById, expandedClusters]);

  // Fit-to-view camera calculation
  const fitToView = useCallback(() => {
    const pts: Point[] = [];
    for (const p of layout.clusterPositions.values()) pts.push(p);
    for (const p of layout.nodePositions.values()) pts.push(p);

    if (pts.length === 0) {
      setCamera({ x: 0, y: 0, scale: 1 });
      return;
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }

    const pad = 110;
    const spanX = Math.max(240, maxX - minX + pad * 2);
    const spanY = Math.max(240, maxY - minY + pad * 2);
    const scaleX = canvasSize.width / spanX;
    const scaleY = canvasSize.height / spanY;
    const nextScale = Math.max(0.4, Math.min(1.25, Math.min(scaleX, scaleY)));
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;

    setCamera({
      x: -centerX * nextScale,
      y: -centerY * nextScale,
      scale: nextScale,
    });
  }, [layout, canvasSize]);

  // Auto-fit once initial graph loads
  const didInitialFitRef = useRef(false);
  useEffect(() => {
    if (!loading && graph && !didInitialFitRef.current) {
      didInitialFitRef.current = true;
      fitToView();
    }
  }, [loading, graph, fitToView]);

  const focusId = hoveredId ?? selectedNodeId ?? selectedClusterId;

  const connectedFocusSet = useMemo(() => {
    if (!focusId) return null;
    const set = new Set<string>([focusId]);
    for (const e of renderedEdges) {
      if (e.fromId === focusId) set.add(e.toId);
      if (e.toId === focusId) set.add(e.fromId);
    }
    return set;
  }, [focusId, renderedEdges]);

  const handleToggleCluster = (clusterId: string) => {
    setSelectedNodeId(null);
    setSelectedClusterId(clusterId);
    setExpandedClusters((prev) => {
      const next = new Set(prev);
      if (next.has(clusterId)) {
        next.delete(clusterId);
      } else {
        next.add(clusterId);
      }
      return next;
    });
  };

  const handleExpandAll = () => {
    if (!graph) return;
    setExpandedClusters(new Set(graph.clusters.map((c) => c.id)));
  };

  const handleCollapseAll = () => {
    setExpandedClusters(new Set());
    setSelectedNodeId(null);
  };

  const handleSelectNodeAndFocus = (nodeId: string) => {
    const node = nodeById.get(nodeId);
    if (!node) return;
    setSelectedClusterId(null);
    setSelectedNodeId(nodeId);
    setExpandedClusters((prev) => {
      if (prev.has(node.clusterId)) return prev;
      const next = new Set(prev);
      next.add(node.clusterId);
      return next;
    });
  };

  // Zoom controls
  const adjustZoom = (factor: number) => {
    setCamera((prev) => ({
      ...prev,
      scale: Math.max(0.35, Math.min(2.8, prev.scale * factor)),
    }));
  };

  const handleWheel = (e: ReactWheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    adjustZoom(factor);
  };

  const handlePointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    const target = e.target as Element;
    // Let clicks on nodes/clusters pass through cleanly while still allowing canvas drag
    const isInteractiveElement = Boolean(target.closest('[data-graph-interactive="true"]'));
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      pinchStartRef.current = { dist, scale: camera.scale };
      dragStartRef.current = null;
      setIsDragging(false);
      return;
    }

    if (!isInteractiveElement) {
      e.currentTarget.setPointerCapture(e.pointerId);
      dragStartRef.current = {
        pointerId: e.pointerId,
        startClient: { x: e.clientX, y: e.clientY },
        startCam: { x: camera.x, y: camera.y },
        moved: false,
      };
      setIsDragging(true);
    }
  };

  const handlePointerMove = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (pointersRef.current.has(e.pointerId)) {
      pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    if (pointersRef.current.size === 2 && pinchStartRef.current) {
      const pts = Array.from(pointersRef.current.values());
      const dist = Math.hypot(pts[0]!.x - pts[1]!.x, pts[0]!.y - pts[1]!.y);
      if (pinchStartRef.current.dist > 10) {
        const nextScale = Math.max(
          0.35,
          Math.min(2.8, pinchStartRef.current.scale * (dist / pinchStartRef.current.dist)),
        );
        setCamera((prev) => ({ ...prev, scale: nextScale }));
      }
      return;
    }

    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startClient.x;
    const dy = e.clientY - drag.startClient.y;
    if (Math.hypot(dx, dy) > 4) {
      drag.moved = true;
    }
    setCamera((prev) => ({
      ...prev,
      x: drag.startCam.x + dx,
      y: drag.startCam.y + dy,
    }));
  };

  const handlePointerUp = (e: ReactPointerEvent<SVGSVGElement>) => {
    pointersRef.current.delete(e.pointerId);
    if (pointersRef.current.size < 2) {
      pinchStartRef.current = null;
    }
    const drag = dragStartRef.current;
    if (drag && drag.pointerId === e.pointerId) {
      if (!drag.moved) {
        setSelectedNodeId(null);
        setSelectedClusterId(null);
      }
      dragStartRef.current = null;
      setIsDragging(false);
    }
  };

  // AI Graph Chat filter
  const handleRunFilter = async (instructionText?: string) => {
    const query = (instructionText ?? filterInput).trim();
    if (!query || filtering) return;

    if (!instructionText) {
      setFilterInput('');
    }
    setFiltering(true);
    setFilterError(null);
    try {
      const result = await apiFilterOkfGraph(query);
      setActiveFilter(result);
      setExpandedClusters(new Set(result.expandedClusterIds));
      if (result.highlightedNodeIds.length > 0) {
        setSelectedNodeId(result.highlightedNodeIds[0] ?? null);
        setSelectedClusterId(null);
      } else {
        setSelectedNodeId(null);
      }
      setFilterHistory((prev) => [
        {
          id: `${Date.now()}`,
          instruction: query,
          explanation: result.explanation,
          visibleCount: result.visibleNodeIds.length,
          highlightedCount: result.highlightedNodeIds.length,
        },
        ...prev.slice(0, 7),
      ]);
      setMobileFilterOpen(false);
    } catch (err) {
      setFilterError(
        err instanceof Error ? err.message : 'Não foi possível aplicar o recorte no mapa.',
      );
    } finally {
      setFiltering(false);
    }
  };

  const handleClearFilter = () => {
    setActiveFilter(null);
    setFilterError(null);
    setExpandedClusters(new Set());
    setSelectedNodeId(null);
    setSelectedClusterId(null);
  };

  // Inspector data
  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) ?? null : null;
  const selectedCluster =
    !selectedNode && selectedClusterId ? clusterById.get(selectedClusterId) ?? null : null;

  const selectedNodeNeighbors = useMemo(() => {
    if (!selectedNode || !graph) return [];
    const neighbors: Array<{ node: GraphNode; relation: string }> = [];
    const seen = new Set<string>();

    for (const edge of graph.edges) {
      if (edge.relation === 'contains') continue;
      let otherId: string | null = null;
      if (edge.source === selectedNode.id) otherId = edge.target;
      else if (edge.target === selectedNode.id) otherId = edge.source;
      if (!otherId || seen.has(otherId)) continue;
      const other = nodeById.get(otherId);
      if (!other) continue;
      seen.add(otherId);
      neighbors.push({
        node: other,
        relation: edge.label || RELATION_LABELS[edge.relation],
      });
    }
    return neighbors;
  }, [selectedNode, graph, nodeById]);

  const totalNodes = graph?.nodes.length ?? 0;
  const visibleNodesCount = activeFilter ? visibleNodeIdSet.size : totalNodes;
  const nonContainsEdgesCount = useMemo(
    () => (graph?.edges ?? []).filter((e) => e.relation !== 'contains').length,
    [graph],
  );
  const allExpanded =
    Boolean(graph && graph.clusters.length > 0) &&
    expandedClusters.size >= (graph?.clusters.length ?? 0);

  const filterPanelBody = (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between border-b border-zinc-200 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold tracking-tight text-zinc-900">
            Recorte com IA
          </h2>
          <p className="text-[11px] text-zinc-500">
            Filtre nós e conexões em linguagem natural
          </p>
        </div>
        {mobileFilterOpen && (
          <button
            type="button"
            onClick={() => setMobileFilterOpen(false)}
            aria-label="Fechar painel de filtro"
            className="inline-flex h-9 w-9 items-center justify-center rounded-md text-zinc-500 hover:bg-zinc-200/70 hover:text-zinc-900 md:hidden"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
        {/* Quick filter chips */}
        <div className="space-y-1.5">
          <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
            Atalhos rápidos
          </p>
          <div className="flex flex-wrap gap-1.5">
            {QUICK_FILTER_CHIPS.map((chip) => (
              <button
                key={chip.label}
                type="button"
                disabled={filtering}
                onClick={() => {
                  if (chip.action === 'reset') {
                    handleClearFilter();
                    setMobileFilterOpen(false);
                  } else {
                    void handleRunFilter(chip.label);
                  }
                }}
                className="min-h-[34px] rounded-md border border-zinc-200 bg-white px-2.5 py-1 text-xs font-medium text-zinc-700 transition-colors hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-950 disabled:opacity-50 sm:min-h-[28px]"
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>

        {/* Active filter card */}
        {activeFilter && (
          <div className="space-y-2.5 rounded-lg border border-blue-200 bg-white p-3 shadow-2xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-blue-700">
                <span className="h-1.5 w-1.5 rounded-full bg-blue-700" />
                Recorte ativo
              </span>
              <span className="font-mono text-[11px] tabular-nums text-zinc-500">
                {activeFilter.visibleNodeIds.length} nós
              </span>
            </div>
            <p className="text-xs leading-relaxed text-zinc-700">
              {activeFilter.explanation}
            </p>
            <button
              type="button"
              onClick={handleClearFilter}
              className="inline-flex min-h-[34px] w-full items-center justify-center gap-1.5 rounded-md border border-zinc-200 bg-zinc-50 px-2.5 text-xs font-medium text-zinc-700 transition-colors hover:bg-zinc-100 hover:text-zinc-950 sm:min-h-[30px]"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Limpar recorte</span>
            </button>
          </div>
        )}

        {filterError && (
          <div className="rounded-md border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {filterError}
          </div>
        )}

        {!activeKeyConfigured && (
          <div className="rounded-md border border-amber-200 bg-amber-50/70 p-2.5 text-xs text-zinc-700">
            <p className="leading-relaxed">
              Sem chave de IA ativa: filtros usam busca textual local.
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-1 font-medium text-blue-700 underline decoration-blue-300 underline-offset-2 hover:text-blue-800"
            >
              Configurar chave
            </button>
          </div>
        )}

        {/* Recent filters */}
        {filterHistory.length > 0 && (
          <div className="space-y-2">
            <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
              Recortes recentes
            </p>
            <div className="space-y-2">
              {filterHistory.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  disabled={filtering}
                  onClick={() => void handleRunFilter(item.instruction)}
                  className="w-full rounded-md border border-zinc-200 bg-white p-2.5 text-left transition-colors hover:border-zinc-300 hover:bg-zinc-50"
                >
                  <p className="text-xs font-medium text-zinc-900">{item.instruction}</p>
                  <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-zinc-500">
                    {item.explanation}
                  </p>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Filter form */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleRunFilter();
        }}
        className="shrink-0 border-t border-zinc-200 bg-white p-3"
      >
        <label htmlFor="graph-filter-input" className="sr-only">
          Filtrar mapa
        </label>
        <div className="space-y-2">
          <textarea
            id="graph-filter-input"
            rows={2}
            value={filterInput}
            onChange={(e) => setFilterInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleRunFilter();
              }
            }}
            placeholder="Filtre ou recorte o mapa... Ex.: Só projetos e pessoas de vendas"
            className="w-full resize-none rounded-md border border-zinc-300 bg-white px-2.5 py-2 text-xs leading-relaxed text-zinc-900 placeholder:text-zinc-400 focus:border-blue-700 focus:ring-2 focus:ring-blue-700/20 focus:outline-none"
          />
          <button
            type="submit"
            disabled={filtering || !filterInput.trim()}
            className="inline-flex min-h-[38px] w-full items-center justify-center gap-1.5 rounded-md bg-zinc-900 px-3 text-xs font-medium text-white transition-colors hover:bg-zinc-800 active:translate-y-[0.5px] disabled:opacity-45 sm:min-h-[34px]"
          >
            {filtering ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{filtering ? 'Aplicando recorte...' : 'Aplicar recorte'}</span>
          </button>
        </div>
      </form>
    </div>
  );

  return (
    <div className="flex h-[calc(100dvh-3.25rem)] flex-col overflow-hidden bg-white md:h-[100dvh]">
      {/* Top Toolbar */}
      <header className="flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-white px-4 py-2 sm:px-6">
        <div className="flex min-w-0 items-baseline gap-2.5">
          <h1 className="truncate text-base font-semibold tracking-tight text-zinc-900">
            Mapa da Memória
          </h1>
          <span className="hidden font-mono text-xs tabular-nums text-zinc-500 sm:inline">
            {activeFilter
              ? `${visibleNodesCount}/${totalNodes} nós`
              : `${totalNodes} nós`}{' '}
            · {nonContainsEdgesCount} conexões
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {/* Macro / Micro toggle */}
          <div className="inline-flex items-center rounded-md border border-zinc-200 bg-[#F4F4F5] p-0.5">
            <button
              type="button"
              onClick={handleCollapseAll}
              className={`inline-flex min-h-[32px] items-center gap-1 rounded px-2 text-xs font-medium transition-colors sm:min-h-[28px] ${
                !allExpanded && expandedClusters.size === 0
                  ? 'bg-white text-zinc-900 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
              title="Agrupar por pastas"
            >
              <Minimize2 className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Agrupar</span>
            </button>
            <button
              type="button"
              onClick={handleExpandAll}
              className={`inline-flex min-h-[32px] items-center gap-1 rounded px-2 text-xs font-medium transition-colors sm:min-h-[28px] ${
                allExpanded
                  ? 'bg-white text-zinc-900 shadow-2xs'
                  : 'text-zinc-600 hover:text-zinc-900'
              }`}
              title="Expandir todos os clusters"
            >
              <Expand className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">Expandir tudo</span>
            </button>
          </div>

          {/* Zoom controls */}
          <div className="inline-flex items-center rounded-md border border-zinc-200 bg-white">
            <button
              type="button"
              onClick={() => adjustZoom(0.84)}
              aria-label="Diminuir zoom"
              title="Diminuir zoom"
              className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center border-r border-zinc-200 text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-950 sm:min-h-[30px] sm:min-w-[30px]"
            >
              <ZoomOut className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => adjustZoom(1.18)}
              aria-label="Aumentar zoom"
              title="Aumentar zoom"
              className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center border-r border-zinc-200 text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-950 sm:min-h-[30px] sm:min-w-[30px]"
            >
              <ZoomIn className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={fitToView}
              title="Ajustar visão"
              className="inline-flex min-h-[34px] items-center gap-1 px-2 text-xs font-medium text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-950 sm:min-h-[30px]"
            >
              <Maximize2 className="h-3.5 w-3.5" />
              <span className="hidden lg:inline">Ajustar</span>
            </button>
          </div>

          <button
            type="button"
            onClick={() => void fetchGraph()}
            disabled={loading}
            title="Atualizar mapa"
            aria-label="Atualizar mapa"
            className="inline-flex min-h-[34px] min-w-[34px] items-center justify-center rounded-md border border-zinc-200 bg-white text-zinc-600 transition-colors hover:bg-zinc-50 hover:text-zinc-950 disabled:opacity-50 sm:min-h-[30px] sm:min-w-[30px]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin text-blue-700' : ''}`} />
          </button>

          {/* Mobile AI filter trigger */}
          <button
            type="button"
            onClick={() => setMobileFilterOpen(true)}
            className={`inline-flex min-h-[34px] items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors md:hidden ${
              activeFilter
                ? 'border-blue-200 bg-blue-50 text-blue-700'
                : 'border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50'
            }`}
          >
            <Filter className="h-3.5 w-3.5" />
            <span>Filtrar com IA</span>
          </button>
        </div>
      </header>

      {loadError && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-rose-200 bg-rose-50 px-4 py-2 text-xs text-rose-700 sm:px-6">
          <div className="flex items-center gap-2">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            <span>{loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => void fetchGraph()}
            className="font-medium underline underline-offset-2 hover:text-rose-900"
          >
            Recarregar
          </button>
        </div>
      )}

      {/* Main Split Area: Interactive SVG Canvas + Right AI Filter Sidebar */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* Interactive Graph Canvas */}
        <div
          ref={canvasRef}
          className="relative min-w-0 flex-1 overflow-hidden bg-[#FAFAFA] select-none"
        >
          {loading && !graph ? (
            <div className="flex h-full items-center justify-center">
              <div className="inline-flex items-center gap-2 rounded-md border border-zinc-200 bg-white px-4 py-2.5 text-xs text-zinc-600 shadow-2xs">
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-700" />
                <span>Montando grafo da memória...</span>
              </div>
            </div>
          ) : totalNodes === 0 ? (
            <div className="flex h-full items-center justify-center p-6">
              <div className="max-w-sm rounded-lg border border-dashed border-zinc-300 bg-white p-6 text-center shadow-2xs">
                <p className="text-sm font-semibold tracking-tight text-zinc-900">
                  Seu mapa ainda está vazio
                </p>
                <p className="mt-1.5 text-xs leading-relaxed text-zinc-500">
                  Importe conversas, conecte contas ou adicione notas em Privado para visualizar
                  os clusters e conexões da sua memória aqui.
                </p>
              </div>
            </div>
          ) : (
            <svg
              className={`h-full w-full touch-none ${
                isDragging ? 'cursor-grabbing' : 'cursor-grab'
              }`}
              onWheel={handleWheel}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              role="img"
              aria-label="Mapa interativo de conceitos e conexões da memória OKF"
            >
              <defs>
                <pattern
                  id="okf-graph-dots"
                  width="20"
                  height="20"
                  patternUnits="userSpaceOnUse"
                >
                  <circle cx="1" cy="1" r="1" fill="#E4E4E7" />
                </pattern>
              </defs>
              <rect width="100%" height="100%" fill="url(#okf-graph-dots)" />
              <g
                transform={`translate(${(canvasSize.width / 2 + camera.x).toFixed(1)}, ${(
                  canvasSize.height / 2 +
                  camera.y
                ).toFixed(1)}) scale(${camera.scale.toFixed(4)})`}
              >
                {/* Layer 1: Edges */}
                <g>
                  {renderedEdges.map((edge) => {
                    const isFocused =
                      focusId !== null &&
                      (edge.fromId === focusId || edge.toId === focusId);
                    const isDimmed = focusId !== null && !isFocused;

                    if (edge.relation === 'contains') {
                      return (
                        <line
                          key={edge.id}
                          x1={edge.from.x}
                          y1={edge.from.y}
                          x2={edge.to.x}
                          y2={edge.to.y}
                          stroke={isFocused ? '#1D4ED8' : '#D4D4D8'}
                          strokeWidth={isFocused ? 1.5 : 1}
                          strokeDasharray="3 3"
                          opacity={isDimmed ? 0.18 : 0.7}
                        />
                      );
                    }

                    const d = buildCurvedPath(edge.from, edge.to, edge.relation === 'cluster_link' ? 0.1 : 0.14);
                    const baseWidth =
                      edge.relation === 'cluster_link'
                        ? Math.min(3.5, 1.2 + Math.log2(edge.weight + 1) * 0.8)
                        : 1.3;

                    return (
                      <path
                        key={edge.id}
                        d={d}
                        fill="none"
                        stroke={isFocused ? '#1D4ED8' : '#A1A1AA'}
                        strokeWidth={isFocused ? Math.max(2, baseWidth) : baseWidth}
                        opacity={isDimmed ? 0.12 : isFocused ? 0.9 : 0.42}
                      />
                    );
                  })}
                </g>

                {/* Layer 2: Macro Cluster Nodes */}
                <g>
                  {visibleClusters.map((cluster) => {
                    const pos = layout.clusterPositions.get(cluster.id);
                    if (!pos) return null;
                    const theme = getTheme(cluster.folder);
                    const isExpanded = expandedClusters.has(cluster.id);
                    const isSelected = selectedClusterId === cluster.id;
                    const isDimmed =
                      connectedFocusSet !== null && !connectedFocusSet.has(cluster.id);
                    const visibleCount = visibleNodesByCluster.get(cluster.id)?.length ?? 0;

                    return (
                      <g
                        key={cluster.id}
                        data-graph-interactive="true"
                        transform={`translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleToggleCluster(cluster.id);
                        }}
                        onMouseEnter={() => setHoveredId(cluster.id)}
                        onMouseLeave={() =>
                          setHoveredId((prev) => (prev === cluster.id ? null : prev))
                        }
                        className="cursor-pointer transition-opacity duration-150"
                        opacity={isDimmed ? 0.32 : 1}
                      >
                        {/* Outer focus ring when selected or expanded */}
                        {(isSelected || isExpanded) && (
                          <circle
                            r={pos.radius + 5}
                            fill="none"
                            stroke={isSelected ? '#1D4ED8' : theme.stroke}
                            strokeWidth={isSelected ? 2 : 1.25}
                            strokeDasharray={isSelected ? undefined : '4 3'}
                            opacity={0.75}
                          />
                        )}

                        <circle
                          r={pos.radius}
                          fill={isExpanded ? theme.softFill : '#FFFFFF'}
                          stroke={isSelected ? '#1D4ED8' : theme.stroke}
                          strokeWidth={isExpanded || isSelected ? 2 : 1.5}
                        />

                        {/* Cluster label */}
                        <text
                          y={-3}
                          textAnchor="middle"
                          className="fill-zinc-900 text-[12px] font-semibold"
                          style={{ pointerEvents: 'none' }}
                        >
                          {cluster.label}
                        </text>

                        {/* Node count + expand hint */}
                        <text
                          y={13}
                          textAnchor="middle"
                          className="fill-zinc-500 font-mono text-[10px]"
                          style={{ pointerEvents: 'none' }}
                        >
                          {visibleCount} {isExpanded ? '−' : '+'}
                        </text>
                      </g>
                    );
                  })}
                </g>

                {/* Layer 3: Micro Concept & Skill Nodes */}
                <g>
                  {Array.from(layout.nodePositions.entries()).map(([nodeId, pos]) => {
                    const node = nodeById.get(nodeId);
                    if (!node) return null;
                    const theme = getTheme(node.folder);
                    const isSelected = selectedNodeId === node.id;
                    const isHighlighted = highlightedNodeIdSet.has(node.id);
                    const isDimmed =
                      connectedFocusSet !== null && !connectedFocusSet.has(node.id);
                    const hasPhone = Boolean(node.phoneDigits);

                    return (
                      <g
                        key={node.id}
                        data-graph-interactive="true"
                        transform={`translate(${pos.x.toFixed(1)}, ${pos.y.toFixed(1)})`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelectedClusterId(null);
                          setSelectedNodeId(node.id);
                        }}
                        onMouseEnter={() => setHoveredId(node.id)}
                        onMouseLeave={() =>
                          setHoveredId((prev) => (prev === node.id ? null : prev))
                        }
                        className="cursor-pointer transition-opacity duration-150"
                        opacity={isDimmed ? 0.28 : 1}
                      >
                        {(isSelected || isHighlighted) && (
                          <circle
                            r={16}
                            fill="#EFF6FF"
                            stroke="#1D4ED8"
                            strokeWidth={1.75}
                          />
                        )}

                        <circle
                          r={11}
                          fill="#FFFFFF"
                          stroke={isSelected || isHighlighted ? '#1D4ED8' : theme.stroke}
                          strokeWidth={isSelected || isHighlighted ? 2 : 1.5}
                        />

                        <circle r={4} fill={theme.dot} />

                        {hasPhone && (
                          <circle
                            cx={9}
                            cy={-8}
                            r={3.5}
                            fill="#047857"
                            stroke="#FFFFFF"
                            strokeWidth={1.2}
                          />
                        )}

                        <g transform="translate(0, 23)" style={{ pointerEvents: 'none' }}>
                          <rect
                            x={-58}
                            y={-9}
                            width={116}
                            height={16}
                            rx={3}
                            fill="#FFFFFF"
                            fillOpacity={0.9}
                          />
                          <text
                            textAnchor="middle"
                            y={2}
                            className={`text-[10.5px] ${
                              isSelected || isHighlighted
                                ? 'fill-blue-800 font-semibold'
                                : 'fill-zinc-800 font-medium'
                            }`}
                          >
                            {truncateLabel(node.title, 20)}
                          </text>
                        </g>
                      </g>
                    );
                  })}
                </g>
              </g>
            </svg>
          )}

          {/* Floating Active Filter Banner (top-left of canvas) */}
          {activeFilter && (
            <div className="pointer-events-auto absolute top-3 left-3 z-10 flex max-w-md items-center gap-2 rounded-lg border border-blue-200 bg-white/95 px-3 py-2 text-xs shadow-xs backdrop-blur-xs">
              <span className="h-2 w-2 shrink-0 rounded-full bg-blue-700" />
              <p className="min-w-0 flex-1 truncate text-zinc-700" title={activeFilter.explanation}>
                {activeFilter.explanation}
              </p>
              <button
                type="button"
                onClick={handleClearFilter}
                className="shrink-0 font-medium text-blue-700 hover:text-blue-900"
              >
                Limpar
              </button>
            </div>
          )}

          {/* Subtle Folder Legend (bottom-left on desktop) */}
          {totalNodes > 0 && (
            <div className="pointer-events-none absolute bottom-3 left-3 z-10 hidden items-center gap-3 rounded-md border border-zinc-200/90 bg-white/90 px-3 py-1.5 text-[11px] text-zinc-600 shadow-2xs backdrop-blur-xs sm:flex">
              {Object.entries(FOLDER_THEMES).map(([key, theme]) => (
                <span key={key} className="inline-flex items-center gap-1.5">
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: theme.dot }}
                  />
                  <span>{theme.label}</span>
                </span>
              ))}
              <span className="border-l border-zinc-200 pl-2.5 text-zinc-400">
                Clique em um cluster para expandir
              </span>
            </div>
          )}

          {/* Selected Node or Cluster Inspector Card */}
          {(selectedNode || selectedCluster) && (
            <aside
              aria-label="Detalhes do item selecionado"
              className="absolute right-3 bottom-3 left-3 z-20 max-h-[55%] overflow-y-auto rounded-lg border border-zinc-200 bg-white p-4 shadow-md sm:left-auto sm:w-96"
            >
              {selectedNode ? (
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                          {selectedNode.title}
                        </h3>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${
                            getTheme(selectedNode.folder).badgeClass
                          }`}
                        >
                          {getTheme(selectedNode.folder).label}
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-zinc-400">
                        {selectedNode.path}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedNodeId(null)}
                      aria-label="Fechar detalhes"
                      className="rounded-md p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  {selectedNode.summary && (
                    <p className="text-xs leading-relaxed text-zinc-600">
                      {selectedNode.summary}
                    </p>
                  )}

                  {selectedNode.phoneDigits && (
                    <a
                      href={`https://wa.me/${selectedNode.phoneDigits}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      title="Abrir conversa no WhatsApp"
                      className="inline-flex min-h-[36px] items-center gap-1.5 rounded-md border border-emerald-200 bg-emerald-50 px-3 text-xs font-medium text-emerald-800 transition-colors hover:bg-emerald-100 hover:text-emerald-900"
                    >
                      <MessageCircle className="h-3.5 w-3.5 shrink-0 text-emerald-700" />
                      <span>Abrir conversa no WhatsApp</span>
                    </a>
                  )}

                  {selectedNode.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {selectedNode.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded border border-zinc-200 bg-zinc-50 px-1.5 py-0.5 font-mono text-[11px] text-zinc-600"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* Connected nodes list (clickable) */}
                  <div className="space-y-1.5 border-t border-zinc-100 pt-2.5">
                    <div className="flex items-center justify-between">
                      <p className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                        Nós conectados
                      </p>
                      <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                        {selectedNodeNeighbors.length}
                      </span>
                    </div>

                    {selectedNodeNeighbors.length === 0 ? (
                      <p className="text-xs text-zinc-400">
                        Sem conexões diretas além do cluster.
                      </p>
                    ) : (
                      <div className="max-h-36 space-y-1 overflow-y-auto">
                        {selectedNodeNeighbors.map(({ node, relation }) => (
                          <button
                            key={node.id}
                            type="button"
                            onClick={() => handleSelectNodeAndFocus(node.id)}
                            className="flex w-full items-center justify-between gap-2 rounded-md border border-zinc-100 bg-zinc-50/70 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-zinc-200 hover:bg-zinc-100"
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <span
                                className="h-2 w-2 shrink-0 rounded-full"
                                style={{ backgroundColor: getTheme(node.folder).dot }}
                              />
                              <span className="truncate font-medium text-zinc-800">
                                {node.title}
                              </span>
                            </span>
                            <span className="flex shrink-0 items-center gap-1 text-[10px] text-zinc-400">
                              <span>{relation}</span>
                              <ArrowRight className="h-3 w-3" />
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              ) : selectedCluster ? (
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2">
                        <h3 className="text-sm font-semibold tracking-tight text-zinc-900">
                          {selectedCluster.label}
                        </h3>
                        <span className="font-mono text-[11px] tabular-nums text-zinc-500">
                          {visibleNodesByCluster.get(selectedCluster.id)?.length ?? 0} itens
                        </span>
                      </div>
                      <p className="truncate font-mono text-[11px] text-zinc-400">
                        {selectedCluster.indexPath}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedClusterId(null)}
                      aria-label="Fechar detalhes"
                      className="rounded-md p-1 text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-700"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <div className="max-h-40 space-y-1 overflow-y-auto border-t border-zinc-100 pt-2">
                    {(visibleNodesByCluster.get(selectedCluster.id) ?? []).length === 0 ? (
                      <p className="text-xs text-zinc-400">Nenhum item visível neste cluster.</p>
                    ) : (
                      (visibleNodesByCluster.get(selectedCluster.id) ?? []).map((node) => (
                        <button
                          key={node.id}
                          type="button"
                          onClick={() => handleSelectNodeAndFocus(node.id)}
                          className="flex w-full items-center justify-between gap-2 rounded-md border border-zinc-100 bg-zinc-50/70 px-2.5 py-1.5 text-left text-xs transition-colors hover:border-zinc-200 hover:bg-zinc-100"
                        >
                          <span className="truncate font-medium text-zinc-800">{node.title}</span>
                          <ArrowRight className="h-3 w-3 shrink-0 text-zinc-400" />
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ) : null}
            </aside>
          )}
        </div>

        {/* Right Panel: Chat Rápido do Grafo (Desktop) */}
        <aside className="hidden w-80 shrink-0 flex-col border-l border-zinc-200 bg-[#FAFAFA] md:flex">
          {filterPanelBody}
        </aside>

        {/* Mobile Drawer Overlay for Graph AI Filter */}
        {mobileFilterOpen && (
          <div className="fixed inset-0 z-40 flex justify-end bg-zinc-900/40 backdrop-blur-[1px] md:hidden">
            <div
              className="flex-1"
              onClick={() => setMobileFilterOpen(false)}
              aria-hidden="true"
            />
            <div className="h-[100dvh] w-[min(320px,88vw)] border-l border-zinc-200 bg-[#FAFAFA] shadow-xl">
              {filterPanelBody}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

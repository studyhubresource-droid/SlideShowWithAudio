import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, Loader2} from 'lucide-react';
import {instance as loadViz, type Viz} from '@viz-js/viz';
import {unwrapMarkdownFence} from '../utils/html';
import {transpilePythonDiagramsToDot} from '../utils/pythonDiagramsToDot';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

const pyDiagramsCache = new Map<string, {svg: string; warnings: string[]}>();
let vizInstancePromise: Promise<Viz> | null = null;

function getViz(): Promise<Viz> {
  if (!vizInstancePromise) {
    vizInstancePromise = loadViz().catch((err) => {
      vizInstancePromise = null;
      throw err;
    });
  }
  return vizInstancePromise;
}

interface PythonDiagramsFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function PythonDiagramsFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: PythonDiagramsFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isRendering, setIsRendering] = useState(false);

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);

  useEffect(() => {
    let cancelled = false;

    if (!cleanedSource) {
      setSvg(null);
      setWarnings([]);
      setError(null);
      setIsRendering(false);
      onSvgReady?.(null);
      return;
    }

    if (pyDiagramsCache.has(cleanedSource) && reloadKey === 0) {
      const cached = pyDiagramsCache.get(cleanedSource)!;
      setSvg(cached.svg);
      setWarnings(cached.warnings);
      setError(null);
      setIsRendering(false);
      onSvgReady?.(cached.svg);
      return;
    }

    setError(null);
    setIsRendering(true);

    let transpiled;
    try {
      transpiled = transpilePythonDiagramsToDot(cleanedSource);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Could not parse Python diagrams source.';
      setSvg(null);
      setWarnings([]);
      setError(message);
      setIsRendering(false);
      onSvgReady?.(null);
      return;
    }

    getViz()
      .then((viz) => viz.renderString(transpiled.dot, {format: 'svg'}))
      .then((renderedSvg) => {
        if (cancelled) return;
        pyDiagramsCache.set(cleanedSource, {svg: renderedSvg, warnings: transpiled.warnings});
        setSvg(renderedSvg);
        setWarnings(transpiled.warnings);
        setError(null);
        setIsRendering(false);
        onSvgReady?.(renderedSvg);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : 'Graphviz rendering failed for this diagram.';
        setSvg(null);
        setWarnings([]);
        setError(message);
        setIsRendering(false);
        onSvgReady?.(null);
      });

    return () => {
      cancelled = true;
    };
  }, [cleanedSource, reloadKey, onSvgReady]);

  if (error) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white p-6 overflow-auto">
        <div className="max-w-lg w-full border border-red-200 rounded-lg bg-red-50/70 p-5 text-slate-900">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-red-900">Python Diagrams parse error</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800 max-h-64 overflow-auto">
                {error}
              </pre>
              <p className="mt-3 text-xs text-slate-600">
                Paste code from the Python <code className="font-mono">diagrams</code> library (using <code className="font-mono">Diagram</code>, <code className="font-mono">Cluster</code>, <code className="font-mono">Edge</code>, and node classes).
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (isRendering && !svg) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 w-full h-full bg-white text-slate-500 p-6 text-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-700" aria-hidden="true" />
        <p className="text-xs font-medium text-slate-700">Rendering architecture diagram…</p>
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        Paste Python diagrams code to render architecture diagrams
      </div>
    );
  }

  return (
    <div className="relative w-full h-full">
      <SvgPanZoomCanvas
        svg={svg}
        title={title ? `${title} — Architecture diagram` : 'Live Python Diagrams view'}
        resetSignal={reloadKey}
        controlsHidden={controlsHidden}
        onStageClick={onStageClick}
      />
      {!controlsHidden && warnings.length > 0 && (
        <div className="absolute top-3 left-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-slate-700 bg-slate-50/95 border border-slate-200 rounded-md shadow-sm">
          {warnings.join(' · ')}
        </div>
      )}
    </div>
  );
}

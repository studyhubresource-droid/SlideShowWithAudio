import {useEffect, useMemo, useState} from 'react';
import {AlertCircle} from 'lucide-react';
import mermaid from 'mermaid';
import {unwrapMarkdownFence} from '../utils/html';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

let mermaidInitialized = false;
let renderCounter = 0;

function ensureMermaidInit() {
  if (mermaidInitialized) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'default',
    maxTextSize: 200000,
    fontFamily: '"Plus Jakarta Sans", ui-sans-serif, system-ui, -apple-system, sans-serif',
    flowchart: {
      curve: 'basis',
      padding: 16,
    },
  });
  mermaidInitialized = true;
}

interface MermaidFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function MermaidFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: MermaidFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);

  useEffect(() => {
    let cancelled = false;
    if (!cleanedSource) {
      setSvg(null);
      setError(null);
      setRendering(false);
      onSvgReady?.(null);
      return;
    }

    ensureMermaidInit();
    setRendering(true);
    setError(null);

    const uniqueId = `mermaid_diagram_${++renderCounter}`;

    mermaid
      .render(uniqueId, cleanedSource)
      .then((result) => {
        if (cancelled) return;
        setSvg(result.svg);
        setError(null);
        setRendering(false);
        onSvgReady?.(result.svg);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : 'Could not parse Mermaid syntax.';
        setSvg(null);
        setError(message.trim());
        setRendering(false);
        onSvgReady?.(null);
      })
      .finally(() => {
        const stray = document.getElementById(`d${uniqueId}`);
        if (stray) stray.remove();
      });

    return () => {
      cancelled = true;
    };
  }, [cleanedSource, reloadKey, onSvgReady]);

  if (error) {
    const isStaleChunk = /dynamically imported module|loading chunk|failed to fetch/i.test(error);
    return (
      <div className="flex items-center justify-center w-full h-full bg-white p-6 overflow-auto">
        <div className="max-w-lg w-full border border-red-200 rounded-lg bg-red-50/70 p-5 text-slate-900">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-red-900">
                {isStaleChunk ? 'Diagram module failed to load' : 'Mermaid syntax error'}
              </h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800">
                {error}
              </pre>
              {isStaleChunk ? (
                <div className="mt-3 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    className="px-3 py-1.5 text-xs font-semibold rounded-md bg-slate-900 text-white hover:bg-slate-800 transition-colors"
                  >
                    Reload page
                  </button>
                  <span className="text-xs text-slate-600">
                    A stale cached module hash caused this — reloading refreshes it.
                  </span>
                </div>
              ) : (
                <p className="mt-3 text-xs text-slate-600">
                  Switch to Split or Edit mode to fix the diagram syntax, or verify the page type is set to Mermaid.
                </p>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        {rendering ? 'Rendering diagram…' : 'Paste Mermaid code to render diagram'}
      </div>
    );
  }

  return (
    <SvgPanZoomCanvas
      svg={svg}
      title={title ? `${title} — Mermaid diagram` : 'Live Mermaid diagram'}
      resetSignal={reloadKey}
      controlsHidden={controlsHidden}
      onStageClick={onStageClick}
    />
  );
}

import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, Loader2} from 'lucide-react';
import {
  cacheCompiledTikz,
  compileTikzInBrowser,
  getCachedTikz,
  getMemoryCachedTikz,
} from '../utils/browserTikz';
import {
  looksLikeMermaid,
  looksLikePlantUml,
  looksLikePythonDiagrams,
  looksLikeTikz,
  unwrapMarkdownFence,
} from '../utils/html';
import {MermaidFrame} from './MermaidFrame';
import {PlantUmlFrame} from './PlantUmlFrame';
import {PythonDiagramsFrame} from './PythonDiagramsFrame';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

let apiTikzUnavailable =
  typeof window !== 'undefined' && /\.github\.io$/i.test(window.location.hostname);

interface TikzFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function TikzFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: TikzFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState('Compiling LaTeX / TikZ…');

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);
  const misTaggedKind = useMemo<'diagrams' | 'mermaid' | 'plantuml' | null>(() => {
    if (!cleanedSource || looksLikeTikz(cleanedSource)) return null;
    if (looksLikePythonDiagrams(cleanedSource)) return 'diagrams';
    if (looksLikePlantUml(cleanedSource)) return 'plantuml';
    if (looksLikeMermaid(cleanedSource)) return 'mermaid';
    return null;
  }, [cleanedSource]);
  const fontCssUrl = useMemo(() => {
    if (typeof window === 'undefined') return undefined;
    return new URL('vendor/tikz-fonts/fonts.css', document.baseURI).href;
  }, []);

  useEffect(() => {
    if (misTaggedKind) return;
    let cancelled = false;
    const controller = new AbortController();

    if (!cleanedSource) {
      setSvg(null);
      setWarnings([]);
      setError(null);
      setLoading(false);
      onSvgReady?.(null);
      return;
    }

    if (reloadKey === 0) {
      const memHit = getMemoryCachedTikz(cleanedSource);
      if (memHit) {
        setSvg(memHit.svg);
        setWarnings(memHit.warnings);
        setError(null);
        setLoading(false);
        onSvgReady?.(memHit.svg);
        return;
      }
    }

    // Clear previous diagram immediately when switching sources so stale SVGs never linger.
    setSvg(null);
    setWarnings([]);
    setError(null);
    setLoading(true);
    setStatusMessage('Checking offline diagram cache…');

    const runInBrowser = async () => {
      try {
        const result = await compileTikzInBrowser(cleanedSource, {
          signal: controller.signal,
          priority: 'high',
          onProgress: (msg) => {
            if (!cancelled) setStatusMessage(msg);
          },
        });
        if (cancelled) return;
        setSvg(result.svg);
        setWarnings(result.warnings);
        setError(null);
        setLoading(false);
        onSvgReady?.(result.svg);
      } catch (err: unknown) {
        if (cancelled || (err instanceof Error && err.name === 'AbortError')) return;
        setSvg(null);
        setWarnings([]);
        setError(
          err instanceof Error ? err.message : 'Could not compile LaTeX/TikZ diagram in browser.'
        );
        setLoading(false);
        onSvgReady?.(null);
      }
    };

    const run = async () => {
      if (reloadKey === 0) {
        const cached = await getCachedTikz(cleanedSource);
        if (cancelled) return;
        if (cached) {
          setSvg(cached.svg);
          setWarnings(cached.warnings);
          setError(null);
          setLoading(false);
          onSvgReady?.(cached.svg);
          return;
        }
      }

      if (apiTikzUnavailable) {
        setStatusMessage('Preparing browser TeX engine…');
        await runInBrowser();
        return;
      }

      setStatusMessage('Compiling LaTeX / TikZ…');
      try {
        const res = await fetch('/api/render/tikz', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({source: cleanedSource}),
          signal: controller.signal,
        });
        if (res.status === 405 || res.status === 404) {
          apiTikzUnavailable = true;
          if (!cancelled) await runInBrowser();
          return;
        }
        const data = (await res.json().catch(() => ({}))) as {
          svg?: string;
          warnings?: string[];
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok || !data.svg) {
          setSvg(null);
          setWarnings([]);
          setError(data.error || 'Could not compile LaTeX/TikZ diagram.');
          setLoading(false);
          onSvgReady?.(null);
          return;
        }
        const nextWarnings = Array.isArray(data.warnings) ? data.warnings : [];
        const compiled = {svg: data.svg, warnings: nextWarnings};
        cacheCompiledTikz(cleanedSource, compiled);
        setSvg(data.svg);
        setWarnings(nextWarnings);
        setError(null);
        setLoading(false);
        onSvgReady?.(data.svg);
      } catch (err: unknown) {
        if (cancelled) return;
        if (err instanceof DOMException && err.name === 'AbortError') return;
        apiTikzUnavailable = true;
        await runInBrowser();
      }
    };

    void run();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [cleanedSource, misTaggedKind, reloadKey, onSvgReady]);

  if (misTaggedKind === 'diagrams') {
    return (
      <PythonDiagramsFrame
        source={cleanedSource}
        reloadKey={reloadKey}
        title={title}
        controlsHidden={controlsHidden}
        onSvgReady={onSvgReady}
        onStageClick={onStageClick}
      />
    );
  }
  if (misTaggedKind === 'plantuml') {
    return (
      <PlantUmlFrame
        source={cleanedSource}
        reloadKey={reloadKey}
        title={title}
        controlsHidden={controlsHidden}
        onSvgReady={onSvgReady}
        onStageClick={onStageClick}
      />
    );
  }
  if (misTaggedKind === 'mermaid') {
    return (
      <MermaidFrame
        source={cleanedSource}
        reloadKey={reloadKey}
        title={title}
        controlsHidden={controlsHidden}
        onSvgReady={onSvgReady}
        onStageClick={onStageClick}
      />
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white p-6 overflow-auto">
        <div className="max-w-lg w-full border border-red-200 rounded-lg bg-red-50/70 p-5 text-slate-900">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-red-900">LaTeX / TikZ compile error</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800 max-h-64 overflow-auto">
                {error}
              </pre>
              <p className="mt-3 text-xs text-slate-600">
                Supports TikZ, CircuiTikZ, pgfplots, tikz-cd, chemfig, and amsmath/amssymb.
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (loading && !svg) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 w-full h-full bg-white text-slate-500 p-6 text-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-700" aria-hidden="true" />
        <p className="text-xs font-medium text-slate-700">{statusMessage}</p>
        <p className="text-[11px] text-slate-400">
          Runs locally via WebAssembly and saves results offline for instant repeat loads.
        </p>
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        Paste TikZ or CircuiTikZ LaTeX code to render
      </div>
    );
  }

  return (
    <div className="relative w-full h-full">
      <SvgPanZoomCanvas
        svg={svg}
        title={title ? `${title} — TikZ / CircuiTikZ diagram` : 'Live TikZ / CircuiTikZ diagram'}
        resetSignal={reloadKey}
        controlsHidden={controlsHidden}
        fontCssUrl={fontCssUrl}
        onStageClick={onStageClick}
      />
      {!controlsHidden && warnings.length > 0 && (
        <div className="absolute top-3 left-3 right-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-amber-900 bg-amber-50/95 border border-amber-200 rounded-md shadow-sm">
          {warnings.join(' · ')}
        </div>
      )}
    </div>
  );
}

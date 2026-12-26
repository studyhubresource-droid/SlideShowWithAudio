import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, Loader2} from 'lucide-react';
import {
  compileAsyInBrowser,
  getCachedAsy,
  getMemoryCachedAsy,
  isAsyEngineWarmed,
  isLikely3DAsy,
} from '../utils/browserAsy';
import {looksLikeMermaid, unwrapMarkdownFence} from '../utils/html';
import {MermaidFrame} from './MermaidFrame';
import {PreviewFrame} from './PreviewFrame';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

interface AsymptoteFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function AsymptoteFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: AsymptoteFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [webglHtml, setWebglHtml] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading-engine' | 'compiling'>('idle');

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);
  const isMisTaggedMermaid = useMemo(() => looksLikeMermaid(cleanedSource), [cleanedSource]);
  const wants3D = useMemo(() => isLikely3DAsy(cleanedSource), [cleanedSource]);
  const fontCssUrl = useMemo(
    () =>
      typeof window === 'undefined' ? undefined : new URL('vendor/tikz-fonts/fonts.css', document.baseURI).href,
    []
  );

  useEffect(() => {
    let cancelled = false;

    if (!cleanedSource || isMisTaggedMermaid) {
      setSvg(null);
      setWebglHtml(null);
      setWarnings([]);
      setError(null);
      setStatus('idle');
      if (!cleanedSource) onSvgReady?.(null);
      return;
    }

    if (reloadKey === 0) {
      const memHit = getMemoryCachedAsy(cleanedSource, wants3D);
      if (memHit) {
        if (memHit.wants3D) {
          setWebglHtml(memHit.output);
          setSvg(null);
          onSvgReady?.(null);
        } else {
          setSvg(memHit.output);
          setWebglHtml(null);
          onSvgReady?.(memHit.output);
        }
        setWarnings(memHit.warnings);
        setError(null);
        setStatus('idle');
        return;
      }
    }

    // Clear previous diagram immediately so stale graphics never linger when switching files.
    setSvg(null);
    setWebglHtml(null);
    setWarnings([]);
    setError(null);
    setStatus(isAsyEngineWarmed() ? 'compiling' : 'loading-engine');

    void (async () => {
      try {
        if (reloadKey === 0) {
          const cached = await getCachedAsy(cleanedSource, wants3D);
          if (cancelled) return;
          if (cached) {
            if (cached.wants3D) {
              setWebglHtml(cached.output);
              setSvg(null);
              onSvgReady?.(null);
            } else {
              setSvg(cached.output);
              setWebglHtml(null);
              onSvgReady?.(cached.output);
            }
            setWarnings(cached.warnings);
            setStatus('idle');
            return;
          }
        }

        const result = await compileAsyInBrowser(cleanedSource, {
          bypassCache: reloadKey !== 0,
          onPhase: (phase) => {
            if (!cancelled) setStatus(phase);
          },
        });
        if (cancelled) return;

        if (result.wants3D) {
          setWebglHtml(result.output);
          setSvg(null);
          onSvgReady?.(null);
        } else {
          setSvg(result.output);
          setWebglHtml(null);
          onSvgReady?.(result.output);
        }
        setWarnings(result.warnings);
        setStatus('idle');
      } catch (err: unknown) {
        if (cancelled) return;
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : 'Asymptote compilation failed.';
        setSvg(null);
        setWebglHtml(null);
        setWarnings([]);
        setError(message.trim());
        setStatus('idle');
        onSvgReady?.(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [cleanedSource, isMisTaggedMermaid, wants3D, reloadKey, onSvgReady]);

  if (isMisTaggedMermaid) {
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
              <h3 className="text-sm font-semibold text-red-900">Asymptote compile error</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800 max-h-64 overflow-auto">
                {error}
              </pre>
              <p className="mt-3 text-xs text-slate-600">
                Switch to Split or Edit mode to adjust your Asymptote code, or check the page type toggle.
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (status !== 'idle' && !svg && !webglHtml) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 w-full h-full bg-white text-slate-500 p-6 text-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-700" aria-hidden="true" />
        <p className="text-xs font-medium text-slate-700">
          {status === 'loading-engine'
            ? 'Loading local Asymptote engine…'
            : 'Compiling Asymptote vector diagram…'}
        </p>
        {status === 'loading-engine' && (
          <p className="text-[11px] text-slate-400">
            First load downloads & caches the WebAssembly runtime; rendered outputs persist offline.
          </p>
        )}
      </div>
    );
  }

  if (webglHtml) {
    return (
      <div className="relative w-full h-full">
        <PreviewFrame
          html={webglHtml}
          reloadKey={reloadKey}
          title={title ? `${title} — Asymptote 3D` : 'Asymptote 3D view'}
        />
        {!controlsHidden && warnings.length > 0 && (
          <div className="absolute top-3 left-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-amber-900 bg-amber-50/95 border border-amber-200 rounded-md shadow-sm">
            {warnings.join(' · ')}
          </div>
        )}
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        Paste Asymptote (.asy) code to render vector graphics
      </div>
    );
  }

  return (
    <div className="relative w-full h-full">
      <SvgPanZoomCanvas
        svg={svg}
        title={title ? `${title} — Asymptote graphic` : 'Live Asymptote vector graphic'}
        fontCssUrl={fontCssUrl}
        resetSignal={reloadKey}
        controlsHidden={controlsHidden}
        onStageClick={onStageClick}
      />
      {!controlsHidden && warnings.length > 0 && (
        <div className="absolute top-3 left-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-amber-900 bg-amber-50/95 border border-amber-200 rounded-md shadow-sm">
          {warnings.join(' · ')}
        </div>
      )}
    </div>
  );
}

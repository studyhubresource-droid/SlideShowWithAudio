import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, Loader2} from 'lucide-react';
import * as Viz from '@viz-js/viz';
import {unwrapMarkdownFence} from '../utils/html';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

interface PlantUmlModule {
  renderToString: (
    lines: string[],
    onSuccess: (svg: string) => void,
    onError: (message: string) => void,
    options?: {dark?: boolean; maxSvgSize?: number}
  ) => void;
}

const pumlCache = new Map<string, string>();
let cachedPlantUmlModule: PlantUmlModule | null = null;
let loadingPromise: Promise<PlantUmlModule> | null = null;

async function ensurePlantUml(): Promise<PlantUmlModule> {
  if (cachedPlantUmlModule) return cachedPlantUmlModule;
  if (!loadingPromise) {
    loadingPromise = (async () => {
      // Hand the bundled @viz-js/viz Graphviz layout engine directly to @plantuml/core.
      (globalThis as unknown as {PLANTUML_VIZ?: typeof Viz}).PLANTUML_VIZ = Viz;
      const url = new URL('vendor/plantuml/plantuml.js', document.baseURI).href;
      const mod = (await import(/* @vite-ignore */ url)) as PlantUmlModule;
      cachedPlantUmlModule = mod;
      return mod;
    })().catch((err) => {
      loadingPromise = null;
      throw err;
    });
  }
  return loadingPromise;
}

function normalizePlantUmlSource(raw: string): string[] {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return [];
  if (/^\s*@start\w+/i.test(trimmed)) {
    return trimmed.split(/\r?\n/);
  }
  return ['@startuml', ...trimmed.split(/\r?\n/), '@enduml'];
}

interface PlantUmlFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function PlantUmlFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: PlantUmlFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading' | 'rendering'>('idle');

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);

  useEffect(() => {
    let cancelled = false;

    if (!cleanedSource) {
      setSvg(null);
      setError(null);
      setStatus('idle');
      onSvgReady?.(null);
      return;
    }

    if (pumlCache.has(cleanedSource) && reloadKey === 0) {
      const cached = pumlCache.get(cleanedSource)!;
      setSvg(cached);
      setError(null);
      setStatus('idle');
      onSvgReady?.(cached);
      return;
    }

    setError(null);
    setStatus(cachedPlantUmlModule ? 'rendering' : 'loading');

    const lines = normalizePlantUmlSource(cleanedSource);

    ensurePlantUml()
      .then(
        (mod) =>
          new Promise<string>((resolve, reject) => {
            mod.renderToString(
              lines,
              (renderedSvg) => resolve(renderedSvg),
              (errMsg) => reject(new Error(errMsg || 'PlantUML rendering failed.')),
              {dark: false, maxSvgSize: 12000}
            );
          })
      )
      .then((renderedSvg) => {
        if (cancelled) return;
        pumlCache.set(cleanedSource, renderedSvg);
        setSvg(renderedSvg);
        setError(null);
        setStatus('idle');
        onSvgReady?.(renderedSvg);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error
            ? err.message
            : typeof err === 'string'
              ? err
              : 'PlantUML compilation failed.';
        setSvg(null);
        setError(message.trim());
        setStatus('idle');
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
              <h3 className="text-sm font-semibold text-red-900">PlantUML syntax error</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800 max-h-64 overflow-auto">
                {error}
              </pre>
              <p className="mt-3 text-xs text-slate-600">
                Supports @startuml, nwdiag networking diagrams, sequence, component, and deployment diagrams.
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (status !== 'idle' && !svg) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 w-full h-full bg-white text-slate-500 p-6 text-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-700" aria-hidden="true" />
        <p className="text-xs font-medium text-slate-700">
          {status === 'loading' ? 'Loading offline PlantUML engine…' : 'Rendering PlantUML diagram…'}
        </p>
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        Paste PlantUML or nwdiag code to render networking & UML diagrams
      </div>
    );
  }

  return (
    <SvgPanZoomCanvas
      svg={svg}
      title={title ? `${title} — PlantUML diagram` : 'Live PlantUML diagram'}
      resetSignal={reloadKey}
      controlsHidden={controlsHidden}
      onStageClick={onStageClick}
    />
  );
}

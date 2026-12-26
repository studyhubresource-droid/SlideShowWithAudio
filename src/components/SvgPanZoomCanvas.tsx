import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {Maximize, Minus, Plus, RotateCcw} from 'lucide-react';

function buildIsolatedSvgDocument(svg: string, fontCssUrl?: string): string {
  const needsExternalTexFonts =
    !/data:font\//i.test(svg) && /font-family\s*[:=]\s*["']?(?:cm|ms|eu)/i.test(svg);
  const safeFontLink =
    fontCssUrl && needsExternalTexFonts
      ? `<link rel="stylesheet" href="${fontCssUrl.replace(/"/g, '&quot;')}" />`
      : '';
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    ${safeFontLink}
    <style>
      html, body {
        margin: 0;
        padding: 0;
        width: 100%;
        height: 100%;
        overflow: hidden;
        background: #ffffff;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: system-ui, -apple-system, sans-serif;
      }
      .stage {
        width: 100%;
        height: 100%;
        padding: 20px 24px 64px 24px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .stage > svg {
        width: 100% !important;
        height: 100% !important;
        max-width: 100% !important;
        max-height: 100% !important;
      }
    </style>
  </head>
  <body>
    <div class="stage">${svg}</div>
  </body>
</html>`;
}

interface SvgPanZoomCanvasProps {
  svg: string;
  title: string;
  resetSignal: number;
  controlsHidden?: boolean;
  fontCssUrl?: string;
  onStageClick?: () => void;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;

export function SvgPanZoomCanvas({
  svg,
  title,
  resetSignal,
  controlsHidden = false,
  fontCssUrl,
  onStageClick,
}: SvgPanZoomCanvasProps) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{x: number; y: number}>({x: 0, y: 0});
  const [isPanning, setIsPanning] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const dragStartRef = useRef<{
    x: number;
    y: number;
    originX: number;
    originY: number;
    hasMoved: boolean;
    timestamp: number;
  } | null>(null);

  useEffect(() => {
    setZoom(1);
    setPan({x: 0, y: 0});
  }, [resetSignal]);

  const svgDoc = useMemo(() => buildIsolatedSvgDocument(svg, fontCssUrl), [svg, fontCssUrl]);

  const handleResetView = useCallback(() => {
    setZoom(1);
    setPan({x: 0, y: 0});
  }, []);

  const handleZoomStep = useCallback((factor: number) => {
    setZoom((current) => {
      const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number((current * factor).toFixed(2))));
      if (next <= 1) setPan({x: 0, y: 0});
      return next;
    });
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom((current) => {
        const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, current * factor));
        if (Math.abs(next - 1) < 0.04) {
          setPan({x: 0, y: 0});
          return 1;
        }
        return next;
      });
    };
    el.addEventListener('wheel', onWheel, {passive: false});
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      setIsPanning(true);
      dragStartRef.current = {
        x: event.clientX,
        y: event.clientY,
        originX: pan.x,
        originY: pan.y,
        hasMoved: false,
        timestamp: performance.now(),
      };
    },
    [pan.x, pan.y]
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragStartRef.current;
    if (!start) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (!start.hasMoved && (Math.abs(dx) > 4 || Math.abs(dy) > 4)) {
      start.hasMoved = true;
    }
    setPan({
      x: start.originX + dx,
      y: start.originY + dy,
    });
  }, []);

  const handlePointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const start = dragStartRef.current;
      if (start && !start.hasMoved && performance.now() - start.timestamp < 380) {
        onStageClick?.();
      }
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      dragStartRef.current = null;
      setIsPanning(false);
    },
    [onStageClick]
  );

  return (
    <div
      ref={containerRef}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onDoubleClick={handleResetView}
      className={`relative w-full h-full overflow-hidden bg-white select-none touch-none ${
        isPanning ? 'cursor-grabbing' : 'cursor-grab'
      }`}
    >
      <div
        style={{
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
          transformOrigin: 'center center',
        }}
        className="w-full h-full will-change-transform"
      >
        {/* Strict empty sandbox executes zero scripts while preserving full SVG & foreignObject rendering */}
        <iframe
          srcDoc={svgDoc}
          title={title}
          sandbox=""
          referrerPolicy="no-referrer"
          className="block w-full h-full border-0 bg-white pointer-events-none"
        />
      </div>

      {!controlsHidden && (
        <div
          onPointerDown={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
          className="absolute bottom-3 left-3 z-30 flex items-center gap-0.5 p-1 bg-slate-950/85 text-white rounded-lg shadow-lg backdrop-blur-sm border border-white/10"
        >
          <button
            type="button"
            onClick={() => handleZoomStep(1 / 1.2)}
            title="Zoom out"
            aria-label="Zoom out"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Minus className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={handleResetView}
            title="Reset zoom to fit screen"
            className="px-2 py-1 text-[11px] font-mono tabular-nums text-slate-200 hover:text-white hover:bg-white/15 rounded-md transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            type="button"
            onClick={() => handleZoomStep(1.2)}
            title="Zoom in"
            aria-label="Zoom in"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Plus className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <span className="w-px h-4 bg-white/15 mx-0.5 shrink-0" aria-hidden="true" />
          <button
            type="button"
            onClick={handleResetView}
            title="Fit to viewport (or double-click)"
            aria-label="Fit to viewport"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {zoom === 1 && pan.x === 0 && pan.y === 0 ? (
              <Maximize className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
        </div>
      )}
    </div>
  );
}

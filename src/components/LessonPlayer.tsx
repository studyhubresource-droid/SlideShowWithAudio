import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AlertCircle,
  Captions,
  ChevronLeft,
  ChevronRight,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {instance as loadViz, type Viz} from '@viz-js/viz';
import type {FolderSlideItem} from '../types/library';
import {
  estimateSpeechSeconds,
  getSpeechSliceForProgress,
  parseLesson,
  type LessonSlide,
} from '../utils/lessonParser';
import {AsymptoteFrame} from './AsymptoteFrame';
import {MermaidFrame} from './MermaidFrame';
import {PlantUmlFrame} from './PlantUmlFrame';
import {PreviewFrame} from './PreviewFrame';
import {PythonDiagramsFrame} from './PythonDiagramsFrame';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';
import {TikzFrame} from './TikzFrame';
import {prefetchAsyDiagrams} from '../utils/browserAsy';
import {prefetchTikzDiagrams} from '../utils/browserTikz';

type SyncMode = 'voice' | '2' | '3' | '4' | '5' | '6' | '10';
type StageStyle = 'focus' | 'build';

let vizPromise: Promise<Viz> | null = null;
function getViz(): Promise<Viz> {
  if (!vizPromise) {
    vizPromise = loadViz().catch((err) => {
      vizPromise = null;
      throw err;
    });
  }
  return vizPromise;
}

const dotSvgCache = new Map<string, string>();
const dotErrorCache = new Map<string, string>();

// Serialize Graphviz WASM calls so concurrent preload + active render never collide.
let renderQueue: Promise<void> = Promise.resolve();
function renderDotSerialized(dot: string): Promise<string> {
  const cached = dotSvgCache.get(dot);
  if (cached) return Promise.resolve(cached);
  const cachedErr = dotErrorCache.get(dot);
  if (cachedErr) return Promise.reject(new Error(cachedErr));

  return new Promise<string>((resolve, reject) => {
    renderQueue = renderQueue
      .catch(() => undefined)
      .then(async () => {
        const hit = dotSvgCache.get(dot);
        if (hit) {
          resolve(hit);
          return;
        }
        try {
          const viz = await getViz();
          const svg = viz.renderString(dot, {format: 'svg'});
          if (!svg || !svg.includes('<svg')) {
            throw new Error('Graphviz returned an empty SVG for this slide.');
          }
          dotSvgCache.set(dot, svg);
          resolve(svg);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Graphviz failed to render this slide.';
          dotErrorCache.set(dot, msg);
          reject(new Error(msg));
        }
      });
  });
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const m = Math.floor(safe / 60);
  const s = safe % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

interface LessonPlayerProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  folderSlides?: FolderSlideItem[];
}

export function LessonPlayer({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  folderSlides,
}: LessonPlayerProps) {
  const lesson = useMemo(() => parseLesson(source, folderSlides), [source, folderSlides]);
  const slides = lesson.slides;

  const [currentIndex, setCurrentIndex] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [progress, setProgress] = useState(0); // 0..1 within current segment
  const [stageStyle, setStageStyle] = useState<StageStyle>('focus');
  const [syncMode, setSyncMode] = useState<SyncMode>('voice');
  const [speed, setSpeed] = useState(1);
  const [muted, setMuted] = useState(false);
  const [showCaptions, setShowCaptions] = useState(true);
  const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceUri, setSelectedVoiceUri] = useState<string>('');

  const [activeSvg, setActiveSvg] = useState<string | null>(null);
  const [svgError, setSvgError] = useState<string | null>(null);
  const [svgLoading, setSvgLoading] = useState(false);
  const [readySlideKey, setReadySlideKey] = useState<string>('');

  // Intra-segment seeking & interaction state
  const startProgressRef = useRef<number>(0);
  const [seekSignal, setSeekSignal] = useState<number>(0);
  const [isScrubbing, setIsScrubbing] = useState<boolean>(false);
  const [flashBadge, setFlashBadge] = useState<'play' | 'pause' | null>(null);
  const flashTimerRef = useRef<number | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{
    index: number;
    progress: number;
    x: number;
    title: string;
    time: number;
  } | null>(null);

  const playTokenRef = useRef(0);
  const renderTokenRef = useRef(0);
  const activeUtteranceRef = useRef<SpeechSynthesisUtterance | null>(null);
  const speakDelayTimerRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const onSvgReadyRef = useRef(onSvgReady);
  const slideKeyRef = useRef<string>('');
  const readyFallbackRef = useRef<number | null>(null);

  voicesRef.current = voices;
  onSvgReadyRef.current = onSvgReady;

  const stopSpeechAndTimers = useCallback(() => {
    playTokenRef.current += 1;
    if (speakDelayTimerRef.current !== null) {
      window.clearTimeout(speakDelayTimerRef.current);
      speakDelayTimerRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    activeUtteranceRef.current = null;
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // Ignore restricted-context speech errors
      }
    }
  }, []);

  // Flash badge helper for play/pause user feedback
  const showFlashBadge = useCallback((type: 'play' | 'pause') => {
    setFlashBadge(type);
    if (flashTimerRef.current !== null) {
      window.clearTimeout(flashTimerRef.current);
    }
    flashTimerRef.current = window.setTimeout(() => {
      setFlashBadge(null);
      flashTimerRef.current = null;
    }, 650);
  }, []);

  // Keep index valid whenever parsed lesson changes
  useEffect(() => {
    setCurrentIndex((prev) => (slides.length === 0 ? 0 : Math.min(prev, slides.length - 1)));
    setProgress(0);
    startProgressRef.current = 0;
  }, [slides.length]);

  // Reset playback and caches only on explicit reload
  useEffect(() => {
    if (reloadKey === 0) return;
    stopSpeechAndTimers();
    setIsPlaying(false);
    setProgress(0);
    startProgressRef.current = 0;
    dotSvgCache.clear();
    dotErrorCache.clear();
  }, [reloadKey, stopSpeechAndTimers]);

  // Load browser SpeechSynthesis voices (never restarts active playback via ref)
  useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const loadVoices = () => {
      const list = window.speechSynthesis.getVoices();
      if (list.length === 0) return;
      const sorted = [...list].sort((a, b) => {
        const aEn = a.lang.toLowerCase().startsWith('en') ? 0 : 1;
        const bEn = b.lang.toLowerCase().startsWith('en') ? 0 : 1;
        if (aEn !== bEn) return aEn - bEn;
        return a.name.localeCompare(b.name);
      });
      setVoices(sorted);
      setSelectedVoiceUri((curr) => {
        if (curr && sorted.some((v) => v.voiceURI === curr)) return curr;
        const preferred =
          sorted.find(
            (v) =>
              /natural|neural|google.*english|samantha|aria|jenny|daniel/i.test(v.name) &&
              v.lang.toLowerCase().startsWith('en')
          ) ??
          sorted.find((v) => v.lang.toLowerCase().startsWith('en')) ??
          sorted[0];
        return preferred?.voiceURI ?? '';
      });
    };
    loadVoices();
    window.speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
    return () => {
      window.speechSynthesis.removeEventListener?.('voiceschanged', loadVoices);
    };
  }, []);

  // Stop speech cleanly on unmount
  useEffect(() => {
    return () => {
      stopSpeechAndTimers();
      if (flashTimerRef.current !== null) {
        window.clearTimeout(flashTimerRef.current);
      }
    };
  }, [stopSpeechAndTimers]);

  const currentSlide: LessonSlide | null = slides[currentIndex] ?? null;
  const currentSlideId = currentSlide?.id ?? '';
  const currentSlideNarration = currentSlide?.narration ?? '';
  const currentSlideKind = currentSlide?.source.kind ?? 'html';
  const slideKey = `${currentSlideId}:${stageStyle}`;
  slideKeyRef.current = slideKey;

  const makeChildSvgReadyHandler = useCallback((expectedKey: string) => {
    return (svg: string | null) => {
      if (slideKeyRef.current !== expectedKey) return;
      setReadySlideKey(expectedKey);
      onSvgReadyRef.current?.(svg);
    };
  }, []);

  const handleChildSvgReady = useMemo(
    () => makeChildSvgReadyHandler(slideKey),
    [makeChildSvgReadyHandler, slideKey]
  );

  const activeDot = useMemo(() => {
    if (!currentSlide) return null;
    if (currentSlide.source.kind === 'dot') {
      if (stageStyle === 'build' && currentSlide.buildDot) return currentSlide.buildDot;
      if (currentSlide.focusDot) return currentSlide.focusDot;
      return currentSlide.source.dot;
    }
    return null;
  }, [currentSlide, stageStyle]);

  // Render active DOT stage SVG first, then serialize-prewarm every remaining DOT slide so flips are instant.
  useEffect(() => {
    const token = ++renderTokenRef.current;

    if (!activeDot) {
      setActiveSvg(null);
      setSvgError(null);
      setSvgLoading(false);
      setReadySlideKey(slideKey);
      return;
    }

    const cached = dotSvgCache.get(activeDot);
    if (cached) {
      setActiveSvg(cached);
      setSvgError(null);
      setSvgLoading(false);
      setReadySlideKey(slideKey);
      onSvgReadyRef.current?.(cached);
    } else {
      setActiveSvg(null);
      setSvgError(null);
      setSvgLoading(true);
      renderDotSerialized(activeDot)
        .then((svg) => {
          if (renderTokenRef.current !== token) return;
          setActiveSvg(svg);
          setSvgError(null);
          setSvgLoading(false);
          setReadySlideKey(slideKey);
          onSvgReadyRef.current?.(svg);
        })
        .catch((err: unknown) => {
          if (renderTokenRef.current !== token) return;
          setActiveSvg(null);
          setSvgError(err instanceof Error ? err.message : 'Failed to render diagram stage.');
          setSvgLoading(false);
          setReadySlideKey(slideKey);
          onSvgReadyRef.current?.(null);
        });
    }

    const preloadTimer = window.setTimeout(() => {
      const tikzSources: string[] = [];
      const asySources: string[] = [];
      for (let i = 0; i < slides.length; i += 1) {
        if (renderTokenRef.current !== token) return;
        const slide = slides[i];
        if (!slide) continue;
        if (slide.source.kind === 'dot') {
          const dot =
            stageStyle === 'build' && slide.buildDot
              ? slide.buildDot
              : slide.focusDot || slide.source.dot;
          if (!dotSvgCache.has(dot) && !dotErrorCache.has(dot)) {
            void renderDotSerialized(dot).catch(() => undefined);
          }
        } else if (slide.source.kind === 'tikz') {
          tikzSources.push(slide.source.content);
        } else if (slide.source.kind === 'asy') {
          asySources.push(slide.source.content);
        }
      }
      if (tikzSources.length > 0) {
        prefetchTikzDiagrams(tikzSources);
      }
      if (asySources.length > 0) {
        prefetchAsyDiagrams(asySources);
      }
    }, 80);

    return () => {
      window.clearTimeout(preloadTimer);
    };
  }, [activeDot, slideKey, slides, stageStyle]);

  const slideDurations = useMemo(() => {
    return slides.map((slide) => {
      if (syncMode !== 'voice') return Number(syncMode);
      return estimateSpeechSeconds(slide.narration, speed);
    });
  }, [slides, syncMode, speed]);

  const totalDuration = useMemo(
    () => slideDurations.reduce((sum, d) => sum + d, 0),
    [slideDurations]
  );

  const elapsedDuration = useMemo(() => {
    let elapsed = 0;
    for (let i = 0; i < currentIndex; i += 1) {
      elapsed += slideDurations[i] ?? 0;
    }
    elapsed += (slideDurations[currentIndex] ?? 0) * progress;
    return elapsed;
  }, [slideDurations, currentIndex, progress]);

  const needsRenderReady = currentSlideKind !== 'html';
  const isVisualReady = !needsRenderReady || readySlideKey === slideKey;

  // Never let playback stall indefinitely if a slow/failed frame doesn't report ready within 6s
  useEffect(() => {
    if (readyFallbackRef.current !== null) {
      window.clearTimeout(readyFallbackRef.current);
      readyFallbackRef.current = null;
    }
    if (!isPlaying || !needsRenderReady || readySlideKey === slideKey) return;
    const expectedKey = slideKey;
    readyFallbackRef.current = window.setTimeout(() => {
      setReadySlideKey((curr) => (curr === expectedKey ? curr : expectedKey));
    }, 6000);
    return () => {
      if (readyFallbackRef.current !== null) {
        window.clearTimeout(readyFallbackRef.current);
        readyFallbackRef.current = null;
      }
    };
  }, [isPlaying, needsRenderReady, readySlideKey, slideKey]);

  /**
   * Universal seek function:
   * Jumps to target slide at targetProgress (0..1), sets isPlaying to autoPlay,
   * slices audio narration or fixed timers accordingly, and plays continuously till the end.
   */
  const seekTo = useCallback(
    (targetIndex: number, targetProgress: number, autoPlay = true) => {
      stopSpeechAndTimers();
      if (slides.length === 0) return;
      const clampedIdx = Math.max(0, Math.min(slides.length - 1, targetIndex));
      const clampedProgress = Math.max(0, Math.min(0.999, Math.max(0, targetProgress)));

      startProgressRef.current = clampedProgress;
      setProgress(clampedProgress);
      setCurrentIndex(clampedIdx);

      if (autoPlay) {
        setIsPlaying(true);
      }
      setSeekSignal((s) => s + 1);
    },
    [slides.length, stopSpeechAndTimers]
  );

  // Core playback runner: starts speech or timer from startProgressRef,
  // locks progress to word boundaries, and advances automatically when each slide completes.
  useEffect(() => {
    stopSpeechAndTimers();
    if (!isPlaying || !currentSlideId || !isVisualReady) {
      return;
    }

    const token = playTokenRef.current;
    const isLastSlide = currentIndex >= slides.length - 1;
    const text = currentSlideNarration.trim();

    // Read the requested intra-segment seek percentage and reset for subsequent slides
    const initialProgress = startProgressRef.current;
    startProgressRef.current = 0;

    const fixedSeconds = syncMode === 'voice' ? null : Number(syncMode);
    const fullEstMs = Math.max(1500, (fixedSeconds ?? estimateSpeechSeconds(text, speed)) * 1000);
    const remainingRatio = Math.max(0.01, 1 - initialProgress);
    const remainingMs = Math.max(250, fullEstMs * remainingRatio);

    const advance = () => {
      if (playTokenRef.current !== token) return;
      if (isLastSlide) {
        setProgress(1);
        setIsPlaying(false);
      } else {
        startProgressRef.current = 0;
        setProgress(0);
        setCurrentIndex((prev) => Math.min(slides.length - 1, prev + 1));
      }
    };

    let boundarySeen = false;
    let startedAt = performance.now();

    const stopProgressLoop = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };

    const startProgressLoop = (durationMs: number) => {
      stopProgressLoop();
      startedAt = performance.now();
      const tick = (now: number) => {
        if (playTokenRef.current !== token || boundarySeen) return;
        const elapsed = now - startedAt;
        const pct = Math.min(0.99, initialProgress + remainingRatio * (elapsed / durationMs));
        setProgress(pct);
        if (pct < 0.99 && elapsed < durationMs) {
          rafRef.current = window.requestAnimationFrame(tick);
        }
      };
      rafRef.current = window.requestAnimationFrame(tick);
    };

    const canSpeak =
      !muted &&
      Boolean(text) &&
      typeof window !== 'undefined' &&
      'speechSynthesis' in window &&
      typeof SpeechSynthesisUtterance !== 'undefined';

    if (!canSpeak) {
      startProgressLoop(remainingMs);
      timerRef.current = window.setTimeout(advance, remainingMs);
      return;
    }

    // Slice speech cleanly from the seek progress position
    const {remainingText, startCharIndex} = getSpeechSliceForProgress(text, initialProgress);

    // If remaining text is practically empty (seeked right at the very end), advance cleanly
    if (!remainingText || remainingText.length < 2) {
      setProgress(1);
      timerRef.current = window.setTimeout(advance, 220);
      return;
    }

    // Wait 120ms after cancel() so Chrome/Edge cleanly flushes prior utterance
    speakDelayTimerRef.current = window.setTimeout(() => {
      if (playTokenRef.current !== token) return;
      try {
        const utterance = new SpeechSynthesisUtterance(remainingText);
        activeUtteranceRef.current = utterance;
        utterance.rate = speed;
        const chosen = voicesRef.current.find((v) => v.voiceURI === selectedVoiceUri);
        if (chosen) utterance.voice = chosen;

        let settled = false;
        const finish = () => {
          if (settled || playTokenRef.current !== token) return;
          settled = true;
          activeUtteranceRef.current = null;
          stopProgressLoop();
          if (timerRef.current !== null) {
            window.clearTimeout(timerRef.current);
            timerRef.current = null;
          }
          setProgress(1);
          if (fixedSeconds !== null) {
            const elapsed = performance.now() - startedAt;
            const remaining = Math.max(250, remainingMs - elapsed);
            timerRef.current = window.setTimeout(advance, remaining);
          } else {
            timerRef.current = window.setTimeout(advance, 220);
          }
        };

        utterance.onstart = () => {
          if (playTokenRef.current !== token) return;
          if (!boundarySeen) startProgressLoop(remainingMs);
        };

        utterance.onboundary = (event) => {
          if (playTokenRef.current !== token || text.length === 0) return;
          if (typeof event.charIndex === 'number' && event.charIndex >= 0) {
            if (!boundarySeen) {
              boundarySeen = true;
              stopProgressLoop();
            }
            const absoluteChar = startCharIndex + event.charIndex;
            setProgress(Math.min(0.99, absoluteChar / text.length));
          }
        };

        utterance.onend = finish;
        utterance.onerror = (event) => {
          if (event.error === 'interrupted' || event.error === 'canceled') return;
          finish();
        };

        timerRef.current = window.setTimeout(finish, Math.max(remainingMs * 2.5, 25000));
        window.speechSynthesis.speak(utterance);
        startProgressLoop(remainingMs);
      } catch {
        activeUtteranceRef.current = null;
        startProgressLoop(remainingMs);
        timerRef.current = window.setTimeout(advance, remainingMs);
      }
    }, 120);

    return () => {
      stopSpeechAndTimers();
    };
  }, [
    isPlaying,
    currentIndex,
    currentSlideId,
    currentSlideNarration,
    isVisualReady,
    slides.length,
    syncMode,
    speed,
    muted,
    selectedVoiceUri,
    stopSpeechAndTimers,
    seekSignal,
  ]);

  // Stage click handler: toggles playback or starts auto-play from current frame
  const handleStageClick = useCallback(() => {
    if (slides.length === 0) return;
    if (isPlaying) {
      stopSpeechAndTimers();
      setIsPlaying(false);
      showFlashBadge('pause');
    } else {
      if (currentIndex >= slides.length - 1 && progress >= 0.99) {
        seekTo(0, 0, true);
      } else {
        seekTo(currentIndex, progress, true);
      }
      showFlashBadge('play');
    }
  }, [currentIndex, isPlaying, progress, seekTo, showFlashBadge, slides.length, stopSpeechAndTimers]);

  // Play / Pause toggle
  const handleTogglePlay = useCallback(() => {
    if (slides.length === 0) return;
    if (isPlaying) {
      stopSpeechAndTimers();
      setIsPlaying(false);
    } else {
      if (currentIndex === slides.length - 1 && progress >= 0.99) {
        seekTo(0, 0, true);
      } else {
        seekTo(currentIndex, progress, true);
      }
    }
  }, [currentIndex, isPlaying, progress, seekTo, slides.length, stopSpeechAndTimers]);

  const handleRestart = useCallback(() => {
    seekTo(0, 0, true);
  }, [seekTo]);

  const handleJumpSlide = useCallback(
    (targetIdx: number) => {
      seekTo(targetIdx, 0, isPlaying);
    },
    [isPlaying, seekTo]
  );

  // Timeline scrubbing target calculator
  const getTimelineTarget = useCallback(
    (clientX: number): {index: number; progress: number} | null => {
      const container = timelineRef.current;
      if (!container || slides.length === 0) return null;
      const children = Array.from(container.querySelectorAll<HTMLElement>('[data-segment-idx]'));
      if (children.length === 0) return null;

      for (let i = 0; i < children.length; i += 1) {
        const segEl = children[i];
        const segRect = segEl.getBoundingClientRect();
        if (clientX <= segRect.right || i === children.length - 1) {
          const clampedX = Math.max(segRect.left, Math.min(segRect.right, clientX));
          const segPct = segRect.width > 0 ? (clampedX - segRect.left) / segRect.width : 0;
          return {
            index: i,
            progress: Math.max(0, Math.min(0.99, segPct)),
          };
        }
      }
      return null;
    },
    [slides.length]
  );

  const handleTimelinePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      setIsScrubbing(true);
      const target = getTimelineTarget(event.clientX);
      if (target) {
        stopSpeechAndTimers();
        setCurrentIndex(target.index);
        setProgress(target.progress);
      }
    },
    [getTimelineTarget, stopSpeechAndTimers]
  );

  const handleTimelinePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const target = getTimelineTarget(event.clientX);
      if (!target) return;
      let cumTime = 0;
      for (let i = 0; i < target.index; i += 1) {
        cumTime += slideDurations[i] ?? 0;
      }
      cumTime += (slideDurations[target.index] ?? 0) * target.progress;

      const containerRect = timelineRef.current?.getBoundingClientRect();
      const tooltipX = containerRect ? event.clientX - containerRect.left : event.clientX;

      setHoverInfo({
        index: target.index,
        progress: target.progress,
        x: tooltipX,
        title: slides[target.index]?.title || `Slide ${target.index + 1}`,
        time: cumTime,
      });

      if (isScrubbing) {
        setCurrentIndex(target.index);
        setProgress(target.progress);
      }
    },
    [getTimelineTarget, isScrubbing, slideDurations, slides]
  );

  const handleTimelinePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      if (isScrubbing) {
        setIsScrubbing(false);
        const target = getTimelineTarget(event.clientX);
        if (target) {
          seekTo(target.index, target.progress, true);
        }
      }
    },
    [getTimelineTarget, isScrubbing, seekTo]
  );

  const handleTimelinePointerLeave = useCallback(() => {
    if (!isScrubbing) {
      setHoverInfo(null);
    }
  }, [isScrubbing]);

  // Keyboard shortcuts for video-like playback
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (event.code === 'Space') {
        event.preventDefault();
        handleTogglePlay();
      } else if (event.key === 'ArrowLeft') {
        event.preventDefault();
        if (progress > 0.15) {
          seekTo(currentIndex, Math.max(0, progress - 0.15), isPlaying);
        } else if (currentIndex > 0) {
          seekTo(currentIndex - 1, 0.85, isPlaying);
        } else {
          seekTo(0, 0, isPlaying);
        }
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        if (progress < 0.85) {
          seekTo(currentIndex, Math.min(0.99, progress + 0.15), isPlaying);
        } else if (currentIndex < slides.length - 1) {
          seekTo(currentIndex + 1, 0, isPlaying);
        } else {
          seekTo(currentIndex, 1, false);
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [currentIndex, handleTogglePlay, isPlaying, progress, seekTo, slides.length]);

  if (slides.length === 0) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-slate-950 text-slate-200 p-6">
        <div className="max-w-md w-full border border-white/10 rounded-lg bg-slate-900 p-5 text-center">
          <AlertCircle className="w-5 h-5 text-amber-400 mx-auto mb-2" aria-hidden="true" />
          <p className="text-sm font-medium">No lesson slides found</p>
          <p className="mt-1.5 text-xs text-slate-400">
            {lesson.warnings[0] ||
              'Paste a Python diagrams script (or --- / digraph slides) in the Slides tab, and narration in the Voiceover tab.'}
          </p>
        </div>
      </div>
    );
  }

  const renderSlideVisual = () => {
    if (!currentSlide) return null;
    if (currentSlide.source.kind === 'dot') {
      if (svgError) {
        return (
          <div className="flex items-center justify-center w-full h-full bg-white p-6">
            <div className="max-w-lg w-full border border-red-200 rounded-lg bg-red-50 p-4 text-slate-900">
              <div className="flex items-start gap-2">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-xs font-semibold text-red-900">
                    Slide {currentIndex + 1} diagram error
                  </p>
                  <pre className="mt-1.5 text-[11px] leading-4 text-red-800 font-mono whitespace-pre-wrap break-words max-h-48 overflow-auto">
                    {svgError}
                  </pre>
                </div>
              </div>
            </div>
          </div>
        );
      }
      if (!activeSvg || svgLoading) {
        return (
          <div className="flex items-center justify-center w-full h-full bg-white text-slate-500 gap-2 text-xs">
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
            <span>Rendering slide {currentIndex + 1}…</span>
          </div>
        );
      }
      return (
        <SvgPanZoomCanvas
          svg={activeSvg}
          title={currentSlide.title}
          resetSignal={reloadKey * 1000 + currentIndex}
          controlsHidden={controlsHidden}
          onStageClick={handleStageClick}
        />
      );
    }

    const slideContent = currentSlide.source.content;
    switch (currentSlide.source.kind) {
      case 'mermaid':
        return (
          <MermaidFrame
            key={slideKey}
            source={slideContent}
            reloadKey={reloadKey}
            title={currentSlide.title}
            controlsHidden={controlsHidden}
            onSvgReady={handleChildSvgReady}
            onStageClick={handleStageClick}
          />
        );
      case 'asy':
        return (
          <AsymptoteFrame
            key={slideKey}
            source={slideContent}
            reloadKey={reloadKey}
            title={currentSlide.title}
            controlsHidden={controlsHidden}
            onSvgReady={handleChildSvgReady}
            onStageClick={handleStageClick}
          />
        );
      case 'tikz':
        return (
          <TikzFrame
            key={slideKey}
            source={slideContent}
            reloadKey={reloadKey}
            title={currentSlide.title}
            controlsHidden={controlsHidden}
            onSvgReady={handleChildSvgReady}
            onStageClick={handleStageClick}
          />
        );
      case 'plantuml':
        return (
          <PlantUmlFrame
            key={slideKey}
            source={slideContent}
            reloadKey={reloadKey}
            title={currentSlide.title}
            controlsHidden={controlsHidden}
            onSvgReady={handleChildSvgReady}
            onStageClick={handleStageClick}
          />
        );
      case 'diagrams':
        return (
          <PythonDiagramsFrame
            key={slideKey}
            source={slideContent}
            reloadKey={reloadKey}
            title={currentSlide.title}
            controlsHidden={controlsHidden}
            onSvgReady={handleChildSvgReady}
            onStageClick={handleStageClick}
          />
        );
      default:
        return (
          <div onClick={handleStageClick} className="w-full h-full cursor-pointer">
            <PreviewFrame
              key={slideKey}
              html={slideContent}
              reloadKey={reloadKey}
              title={currentSlide.title}
            />
          </div>
        );
    }
  };

  return (
    <div className="flex flex-col w-full h-full bg-white overflow-hidden">
      {/* Main visual stage */}
      <div className="relative flex-1 min-h-0 w-full bg-white overflow-hidden">
        <div className="w-full h-full">{renderSlideVisual()}</div>

        {/* Floating Play button overlay when paused */}
        {!isPlaying && (
          <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none">
            <button
              type="button"
              onClick={handleStageClick}
              aria-label="Play lesson video"
              className="pointer-events-auto p-4 sm:p-5 rounded-full bg-slate-950/75 hover:bg-slate-950/90 text-white shadow-2xl backdrop-blur-sm border border-white/20 hover:scale-110 active:scale-95 transition-all group"
            >
              <Play className="w-8 h-8 sm:w-10 sm:h-10 fill-white translate-x-0.5 text-white" aria-hidden="true" />
            </button>
          </div>
        )}

        {/* Transient play/pause feedback badge */}
        {flashBadge && (
          <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center animate-out fade-out duration-500">
            <div className="p-4 rounded-full bg-slate-950/80 text-white backdrop-blur-md shadow-2xl border border-white/20 scale-110 transition-transform">
              {flashBadge === 'play' ? (
                <Play className="w-8 h-8 fill-white translate-x-0.5" aria-hidden="true" />
              ) : (
                <Pause className="w-8 h-8 fill-white" aria-hidden="true" />
              )}
            </div>
          </div>
        )}

        {/* Active chapter label (top-left) */}
        {!controlsHidden && currentSlide && (
          <div className="pointer-events-none absolute top-3 left-3 z-20 max-w-[60vw] px-3 py-1.5 rounded-md bg-slate-950/85 text-white shadow-md backdrop-blur-sm border border-white/10">
            <div className="flex items-center gap-2 text-xs">
              <span className="font-mono tabular-nums text-slate-300 shrink-0">
                {currentIndex + 1}/{slides.length}
              </span>
              <span className="text-white/30" aria-hidden="true">·</span>
              <span className="font-medium truncate">
                {currentSlide.title || title || `Slide ${currentIndex + 1}`}
              </span>
            </div>
          </div>
        )}

        {/* Subtitles / caption bar */}
        {showCaptions && currentSlide?.narration && (
          <div className="pointer-events-none absolute inset-x-0 bottom-14 sm:bottom-3 z-20 flex justify-center px-4 sm:px-40">
            <p className="max-w-3xl px-4 py-2 rounded-lg bg-slate-950/88 text-white text-xs sm:text-sm leading-relaxed text-center shadow-lg backdrop-blur-sm border border-white/10">
              {currentSlide.narration}
            </p>
          </div>
        )}
      </div>

      {/* Video-style playback control bar */}
      {!controlsHidden && (
        <div
          role="region"
          aria-label="Lesson playback controls"
          className="shrink-0 bg-slate-950 text-white border-t border-white/10 px-3 sm:px-4 pt-1.5 pb-2.5 select-none z-30"
        >
          {/* Segmented Scrubbing Timeline with precision seeking */}
          <div
            ref={timelineRef}
            role="slider"
            aria-label="Lesson segments scrubber timeline"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round((elapsedDuration / (totalDuration || 1)) * 100)}
            onPointerDown={handleTimelinePointerDown}
            onPointerMove={handleTimelinePointerMove}
            onPointerUp={handleTimelinePointerUp}
            onPointerLeave={handleTimelinePointerLeave}
            className="group/timeline relative flex items-center gap-1.5 mb-1.5 py-1.5 cursor-pointer touch-none select-none"
          >
            {/* Hover timestamp / segment preview tooltip */}
            {hoverInfo && (
              <div
                style={{
                  left: `${hoverInfo.x}px`,
                  transform: 'translateX(-50%)',
                }}
                className="pointer-events-none absolute bottom-full mb-2 z-40 px-2.5 py-1 rounded-md bg-slate-900/95 text-white text-[11px] shadow-lg border border-white/15 whitespace-nowrap backdrop-blur-sm transition-opacity"
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <span className="text-sky-400">#{hoverInfo.index + 1}</span>
                  <span className="max-w-[180px] truncate text-slate-200">{hoverInfo.title}</span>
                  <span className="text-white/40">·</span>
                  <span className="font-mono text-slate-300">{formatClock(hoverInfo.time)}</span>
                  <span className="text-slate-400 text-[10px]">({Math.round(hoverInfo.progress * 100)}%)</span>
                </div>
                <div className="absolute top-full left-1/2 -translate-x-1/2 -mt-0.5 border-4 border-transparent border-t-slate-900/95" />
              </div>
            )}

            {slides.map((slide, idx) => {
              const isCurrent = idx === currentIndex;
              const isPast = idx < currentIndex;
              const fillPct = isPast ? 100 : isCurrent ? Math.round(progress * 100) : 0;

              return (
                <button
                  key={slide.id}
                  data-segment-idx={idx}
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  title={`${idx + 1}. ${slide.title}`}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      seekTo(idx, 0, true);
                    }
                  }}
                  className="group/seg relative flex-1 h-7 flex items-center cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-sky-400 rounded-sm"
                >
                  <span className="relative block w-full h-1.5 sm:h-2 rounded-full bg-white/20 overflow-hidden group-hover/seg:h-2.5 transition-all">
                    <span
                      style={{width: `${fillPct}%`}}
                      className={`block h-full transition-[width] duration-75 ${
                        isCurrent
                          ? 'bg-gradient-to-r from-sky-400 to-cyan-300'
                          : 'bg-sky-400/90'
                      }`}
                    />
                  </span>

                  {/* Playhead thumb for active segment */}
                  {isCurrent && (
                    <span
                      style={{left: `${fillPct}%`}}
                      className="pointer-events-none absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-3.5 h-3.5 rounded-full bg-white shadow-[0_0_8px_rgba(56,189,248,0.9)] border-2 border-sky-400 group-hover/seg:scale-125 transition-transform"
                    />
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            {/* Left: Transport controls + clock */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={handleRestart}
                title="Restart from beginning"
                aria-label="Restart lesson"
                className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/10 transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => handleJumpSlide(currentIndex - 1)}
                disabled={currentIndex === 0}
                title="Previous slide (Left arrow)"
                aria-label="Previous slide"
                className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/10 disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronLeft className="w-4 h-4" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={handleTogglePlay}
                title={isPlaying ? 'Pause (Space)' : 'Play (Space)'}
                aria-label={isPlaying ? 'Pause lesson' : 'Play lesson'}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-white text-slate-950 text-xs font-semibold hover:bg-slate-200 transition-colors shadow-sm"
              >
                {isPlaying ? (
                  <>
                    <Pause className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Pause</span>
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Play</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={() => handleJumpSlide(currentIndex + 1)}
                disabled={currentIndex >= slides.length - 1}
                title="Next slide (Right arrow)"
                aria-label="Next slide"
                className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/10 disabled:opacity-35 disabled:cursor-not-allowed transition-colors"
              >
                <ChevronRight className="w-4 h-4" aria-hidden="true" />
              </button>
              <span className="ml-2 font-mono tabular-nums text-[11px] text-slate-300">
                {formatClock(elapsedDuration)} / {formatClock(totalDuration)}
              </span>
            </div>

            {/* Right: Mode, Timing, Speed, Voice, Mute, Captions */}
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {lesson.isProgressiveDiagrams && (
                <div
                  role="group"
                  aria-label="Diagram progression style"
                  className="inline-flex items-center p-0.5 rounded bg-white/10"
                >
                  <button
                    type="button"
                    onClick={() => setStageStyle('focus')}
                    aria-pressed={stageStyle === 'focus'}
                    className={`px-2 py-0.5 rounded font-medium transition-colors ${
                      stageStyle === 'focus'
                        ? 'bg-white text-slate-950'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    Focus
                  </button>
                  <button
                    type="button"
                    onClick={() => setStageStyle('build')}
                    aria-pressed={stageStyle === 'build'}
                    className={`px-2 py-0.5 rounded font-medium transition-colors ${
                      stageStyle === 'build'
                        ? 'bg-white text-slate-950'
                        : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    Build
                  </button>
                </div>
              )}

              <select
                aria-label="Slide timing mode"
                value={syncMode}
                onChange={(e) => setSyncMode(e.target.value as SyncMode)}
                className="bg-slate-900 border border-white/15 rounded px-2 py-1 text-[11px] text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-400"
              >
                <option value="voice">Sync: Voice</option>
                <option value="2">Hold: 2s</option>
                <option value="3">Hold: 3s</option>
                <option value="4">Hold: 4s</option>
                <option value="5">Hold: 5s</option>
                <option value="6">Hold: 6s</option>
                <option value="10">Hold: 10s</option>
              </select>

              <select
                aria-label="Playback speed"
                value={String(speed)}
                onChange={(e) => setSpeed(Number(e.target.value))}
                className="bg-slate-900 border border-white/15 rounded px-2 py-1 text-[11px] text-slate-100 font-mono focus:outline-none focus:ring-1 focus:ring-sky-400"
              >
                <option value="0.75">0.75x</option>
                <option value="1">1x</option>
                <option value="1.25">1.25x</option>
                <option value="1.5">1.5x</option>
                <option value="2">2x</option>
              </select>

              {voices.length > 0 && (
                <select
                  aria-label="Voiceover voice"
                  value={selectedVoiceUri}
                  onChange={(e) => setSelectedVoiceUri(e.target.value)}
                  className="hidden md:block max-w-[165px] truncate bg-slate-900 border border-white/15 rounded px-2 py-1 text-[11px] text-slate-100 focus:outline-none focus:ring-1 focus:ring-sky-400"
                >
                  {voices.map((v) => (
                    <option key={v.voiceURI} value={v.voiceURI}>
                      {v.name} ({v.lang})
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                onClick={() => setMuted((prev) => !prev)}
                title={muted ? 'Unmute voiceover' : 'Mute voiceover'}
                aria-label={muted ? 'Unmute voiceover' : 'Mute voiceover'}
                className={`p-1.5 rounded-md transition-colors ${
                  muted
                    ? 'bg-amber-500/20 text-amber-300'
                    : 'text-slate-300 hover:text-white hover:bg-white/10'
                }`}
              >
                {muted ? (
                  <VolumeX className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Volume2 className="w-3.5 h-3.5" aria-hidden="true" />
                )}
              </button>
              <button
                type="button"
                onClick={() => setShowCaptions((prev) => !prev)}
                title={showCaptions ? 'Hide captions' : 'Show captions'}
                aria-label={showCaptions ? 'Hide captions' : 'Show captions'}
                className={`p-1.5 rounded-md transition-colors ${
                  showCaptions
                    ? 'bg-white/15 text-white'
                    : 'text-slate-400 hover:text-white hover:bg-white/10'
                }`}
              >
                <Captions className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

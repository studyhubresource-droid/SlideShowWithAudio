import {
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ClipboardPaste,
  Compass,
  Cpu,
  ExternalLink,
  FileCode,
  Folder,
  FolderOpen,
  GitBranch,
  Mic,
  Network,
  Play,
  Presentation,
  RotateCcw,
  Trash2,
  Upload,
  Workflow,
} from 'lucide-react';
import type {FolderSlideItem, PageKind} from '../types/library';
import {
  detectPageKind,
  formatBytes,
  getByteSize,
  getKindLabel,
  getLineCount,
  looksLikeRenderableContent,
  unwrapMarkdownFence,
} from '../utils/html';
import {
  formatFolderSlideDirective,
  isPlaceholderNarration,
  normalizeMatchName,
  packLessonContent,
  parseFolderSlideSelection,
  parseLesson,
  splitVoiceoverSegments,
  stripPlaceholderVoiceoverSegments,
  unpackLessonContent,
} from '../utils/lessonParser';

interface EditorPaneProps {
  value: string;
  kind: PageKind;
  onChange: (next: string) => void;
  onKindChange: (kind: PageKind) => void;
  onRender: (content: string, kind: PageKind) => void;
  onClear: () => void;
  onOpenLibrary: () => void;
  pageCount: number;
  activePageName?: string | null;
  activeFolderPath?: string[];
  onRenameActivePage?: (name: string) => void;
  variant: 'full' | 'split';
  folderSlides?: FolderSlideItem[];
  folderName?: string;
  onOpenPage?: (pageId: string) => void;
}

const KIND_OPTIONS: Array<{id: PageKind; label: string}> = [
  {id: 'html', label: 'HTML'},
  {id: 'mermaid', label: 'Mermaid'},
  {id: 'asy', label: 'Asy'},
  {id: 'tikz', label: 'TikZ'},
  {id: 'plantuml', label: 'PlantUML'},
  {id: 'diagrams', label: 'Diagrams'},
  {id: 'lesson', label: 'Lesson'},
];

const PLACEHOLDERS: Record<PageKind, string> = {
  html:
    '<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>Physics: Wave Optics</title>\n  </head>\n  <body>\n    <!-- Paste HTML, Mermaid, Asymptote, TikZ, PlantUML, or Python diagrams -->\n  </body>\n</html>',
  mermaid:
    '---\ntitle: Auth Flow\n---\nflowchart TD\n  A[User] --> B[Login]\n  B --> C{Valid?}\n  C -->|Yes| D[Dashboard]\n  C -->|No| B',
  asy:
    '// Geometry: Unit Circle\nsize(240);\nimport geometry;\ndraw(unitcircle, deepblue + 1.2);\ndot((0,0), red);\ndraw((-1.2,0)--(1.2,0), Arrow);\ndraw((0,-1.2)--(0,1.2), Arrow);',
  tikz:
    '% Circuits: RC Low-Pass Filter\n\\begin{circuitikz}[american]\n  \\draw (0,0) to[sV, l=$V_{in}$] (0,2)\n    to[R, l=$R_1$] (3,2)\n    to[C, l=$C_1$] (3,0)\n    -- (0,0);\n\\end{circuitikz}',
  plantuml:
    '@startuml\ntitle Networking: DMZ Topology\nnwdiag {\n  network dmz {\n    address = "10.0.1.0/24"\n    firewall [address = "10.0.1.1"];\n    web01 [address = "10.0.1.10"];\n  }\n  network internal {\n    address = "10.0.2.0/24"\n    web01 [address = "10.0.2.10"];\n    db01 [address = "10.0.2.20"];\n  }\n}\n@enduml',
  diagrams:
    'from diagrams import Cluster, Diagram, Edge\nfrom diagrams.azure.compute import AKS\nfrom diagrams.azure.network import ApplicationGateway\nfrom diagrams.onprem.client import Users\n\nwith Diagram("Secure AKS", show=False, direction="LR"):\n    users = Users("Clients")\n    with Cluster("Azure VNet"):\n        gw = ApplicationGateway("WAF Gateway")\n        aks = AKS("Private AKS")\n    users >> Edge(label="HTTPS", color="steelblue") >> gw >> aks',
  lesson:
    'Reusing files from this folder automatically! Simply write your narration in the Voiceover Script tab, or choose which slides from this folder to include.',
};

const VOICEOVER_PLACEHOLDER =
  'Write your narration here (one paragraph per slide, or label them):\n\nSlide 1: First Slide Title\nExplain the first diagram here...\n\nSlide 2: Second Slide Title\nExplain the next diagram here...\n\nSlide 3: Third Slide Title\nSummarize the final concepts here.';

function renderKindIcon(kind: PageKind | undefined) {
  switch (kind) {
    case 'mermaid':
      return <GitBranch className="w-3.5 h-3.5 text-indigo-500 shrink-0" aria-hidden="true" />;
    case 'asy':
      return <Compass className="w-3.5 h-3.5 text-cyan-600 shrink-0" aria-hidden="true" />;
    case 'tikz':
      return <Cpu className="w-3.5 h-3.5 text-amber-600 shrink-0" aria-hidden="true" />;
    case 'plantuml':
      return <Network className="w-3.5 h-3.5 text-emerald-600 shrink-0" aria-hidden="true" />;
    case 'diagrams':
      return <Workflow className="w-3.5 h-3.5 text-sky-600 shrink-0" aria-hidden="true" />;
    case 'lesson':
      return <Presentation className="w-3.5 h-3.5 text-rose-500 shrink-0" aria-hidden="true" />;
    default:
      return <FileCode className="w-3.5 h-3.5 text-slate-500 shrink-0" aria-hidden="true" />;
  }
}

export function EditorPane({
  value,
  kind,
  onChange,
  onKindChange,
  onRender,
  onClear,
  onOpenLibrary,
  pageCount,
  activePageName,
  activeFolderPath = [],
  onRenameActivePage,
  variant,
  folderSlides = [],
  folderName,
  onOpenPage,
}: EditorPaneProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [lessonTab, setLessonTab] = useState<'slides' | 'voiceover'>('slides');
  const [customScriptMode, setCustomScriptMode] = useState<boolean>(false);

  const isLesson = kind === 'lesson';
  const lessonParts = isLesson ? unpackLessonContent(value) : null;
  const hasFolderSlides = Boolean(folderSlides && folderSlides.length > 0);

  const parsedCurrentLesson = useMemo(
    () => (isLesson ? parseLesson(value, folderSlides) : null),
    [isLesson, value, folderSlides]
  );

  const lessonSlideCount = parsedCurrentLesson?.slides.length ?? 0;
  const lessonVoiceCount =
    isLesson && lessonParts ? splitVoiceoverSegments(lessonParts.voiceover).length : 0;

  const folderSelection = useMemo(
    () =>
      isLesson && lessonParts
        ? parseFolderSlideSelection(lessonParts.visuals)
        : {mode: 'folder-all' as const, selectedTokens: []},
    [isLesson, lessonParts]
  );

  const isEffectiveCustomScript = customScriptMode || folderSelection.mode === 'custom';

  // Selected slide IDs in presentation order
  const currentSelectedIds = useMemo<string[]>(() => {
    if (!hasFolderSlides) return [];
    if (folderSelection.mode === 'folder-all') {
      return folderSlides.map((s) => s.id);
    }
    if (folderSelection.selectedTokens.some((t) => t.toLowerCase() === 'all' || t === '*')) {
      return folderSlides.map((s) => s.id);
    }
    const matched: string[] = [];
    for (const token of folderSelection.selectedTokens) {
      if (token.toLowerCase() === 'all' || token === '*') continue;
      const norm = normalizeMatchName(token);
      const item =
        folderSlides.find((s) => s.id === token) ??
        folderSlides.find((s) => normalizeMatchName(s.name) === norm);
      if (item && !matched.includes(item.id)) {
        matched.push(item.id);
      }
    }
    return matched;
  }, [hasFolderSlides, folderSlides, folderSelection]);

  // Voiceover segments for link badges & placeholder detection
  const voiceSegments = useMemo(
    () => (lessonParts ? splitVoiceoverSegments(lessonParts.voiceover) : []),
    [lessonParts]
  );

  const placeholderCount = useMemo(
    () => voiceSegments.filter((seg) => isPlaceholderNarration(seg.text)).length,
    [voiceSegments]
  );

  const handleRemovePlaceholders = () => {
    if (!lessonParts) return;
    const cleaned = stripPlaceholderVoiceoverSegments(lessonParts.voiceover);
    onChange(packLessonContent(lessonParts.visuals, cleaned));
    flashNotice(`Removed ${placeholderCount} placeholder line${placeholderCount === 1 ? '' : 's'}`);
  };

  const displayedValue =
    isLesson && lessonParts
      ? lessonTab === 'voiceover'
        ? lessonParts.voiceover
        : lessonParts.visuals
      : value;

  const lines = getLineCount(displayedValue);
  const bytes = getByteSize(value);
  const hasContent = value.trim().length > 0;

  const handleLessonPartChange = (nextPart: string) => {
    if (!lessonParts) {
      onChange(nextPart);
      return;
    }
    const packed =
      lessonTab === 'voiceover'
        ? packLessonContent(lessonParts.visuals, nextPart)
        : packLessonContent(nextPart, lessonParts.voiceover);
    onChange(packed);
  };

  const flashNotice = (message: string) => {
    setNotice(message);
    window.setTimeout(() => {
      setNotice((current) => (current === message ? null : current));
    }, 2600);
  };

  // Toggle inclusion of a folder slide
  const handleToggleSlide = (slideId: string) => {
    if (!hasFolderSlides) return;
    const allIds = folderSlides.map((s) => s.id);
    let nextList: string[];

    if (folderSelection.mode === 'folder-all') {
      nextList = allIds.filter((id) => id !== slideId);
    } else {
      if (currentSelectedIds.includes(slideId)) {
        nextList = currentSelectedIds.filter((id) => id !== slideId);
      } else {
        nextList = [...currentSelectedIds, slideId];
      }
    }

    if (nextList.length === 0) {
      handleLessonPartChange('@slides: none');
    } else if (
      nextList.length === allIds.length &&
      nextList.every((id, idx) => id === allIds[idx])
    ) {
      handleLessonPartChange('@slides: all');
    } else {
      handleLessonPartChange(formatFolderSlideDirective(nextList));
    }
  };

  // Reorder selected slides
  const handleMoveSlide = (slideId: string, direction: 'up' | 'down') => {
    const list =
      currentSelectedIds.length > 0 ? [...currentSelectedIds] : folderSlides.map((s) => s.id);
    const index = list.indexOf(slideId);
    if (index === -1) return;
    const targetIdx = direction === 'up' ? index - 1 : index + 1;
    if (targetIdx < 0 || targetIdx >= list.length) return;

    const temp = list[index];
    list[index] = list[targetIdx];
    list[targetIdx] = temp;

    handleLessonPartChange(formatFolderSlideDirective(list));
  };

  const handleSelectAll = () => {
    handleLessonPartChange('@slides: all');
    setCustomScriptMode(false);
    flashNotice('All folder slides selected');
  };

  const handleSelectNone = () => {
    handleLessonPartChange('@slides: none');
    flashNotice('Deselected all slides');
  };

  const applyPastedOrLoadedText = (raw: string, filename?: string, forceRender = false) => {
    if (isLesson && !raw.includes('<<<VOICEOVER>>>')) {
      handleLessonPartChange(unwrapMarkdownFence(raw));
      textareaRef.current?.focus();
      flashNotice(
        filename
          ? `Loaded ${filename} into ${lessonTab === 'voiceover' ? 'Voiceover' : 'Slides'}`
          : `Added to ${lessonTab === 'voiceover' ? 'Voiceover' : 'Slides'}`
      );
      return;
    }
    const detected = detectPageKind(raw, filename);
    const cleaned = unwrapMarkdownFence(raw);
    onKindChange(detected);
    onChange(cleaned);
    if (forceRender || (variant === 'full' && looksLikeRenderableContent(raw))) {
      onRender(cleaned, detected);
    } else {
      textareaRef.current?.focus();
      flashNotice(filename ? `Loaded ${filename}` : `Detected ${getKindLabel(detected)}`);
    }
  };

  const handlePasteFromClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        flashNotice('Clipboard is empty');
        return;
      }
      applyPastedOrLoadedText(text);
    } catch {
      textareaRef.current?.focus();
      flashNotice('Press Ctrl+V / Cmd+V to paste directly');
    }
  };

  const readSourceFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!result.trim()) {
        flashNotice('Selected file is empty');
        return;
      }
      applyPastedOrLoadedText(result, file.name, variant === 'full');
    };
    reader.readAsText(file);
  };

  const handleTextareaPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const text = event.clipboardData.getData('text/plain');
    if (!text.trim()) return;
    if (isLesson) return;
    const detected = detectPageKind(text);
    if (detected !== kind) {
      onKindChange(detected);
      flashNotice(`Auto-switched to ${getKindLabel(detected)}`);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      onRender(value, kind);
      return;
    }

    if (event.key === 'Tab') {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${displayedValue.slice(0, start)}  ${displayedValue.slice(end)}`;
      if (isLesson) {
        handleLessonPartChange(next);
      } else {
        onChange(next);
      }
      window.requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
      });
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      readSourceFile(file);
      return;
    }
    const text = event.dataTransfer.getData('text/plain');
    if (text.trim()) {
      applyPastedOrLoadedText(text);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setIsDragging(false);
  };

  const startTitleEdit = () => {
    if (!activePageName || !onRenameActivePage) return;
    setTitleDraft(activePageName);
    setIsEditingTitle(true);
  };

  const commitTitleEdit = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && onRenameActivePage) {
      onRenameActivePage(trimmed);
    }
    setIsEditingTitle(false);
  };

  const kindToggle = (
    <div
      role="group"
      aria-label="Content type"
      className={`inline-flex flex-wrap items-center p-0.5 rounded-md border border-slate-200 bg-slate-100 max-w-full ${
        variant === 'split' ? 'text-[11px]' : 'text-xs'
      }`}
    >
      {KIND_OPTIONS.map((option) => (
        <button
          key={option.id}
          type="button"
          onClick={() => onKindChange(option.id)}
          aria-pressed={kind === option.id}
          className={`px-2 py-1 rounded font-medium transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 ${
            kind === option.id
              ? 'bg-white text-slate-900 shadow-xs'
              : 'text-slate-500 hover:text-slate-900'
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );

  return (
    <div
      onDrop={handleDrop}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      className={`relative flex flex-col w-full h-full bg-white text-slate-900 ${
        isDragging ? 'ring-2 ring-inset ring-slate-900' : ''
      }`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".html,.htm,.svg,.mmd,.mermaid,.asy,.tex,.tikz,.latex,.puml,.plantuml,.pu,.iuml,.py,.lesson,.txt,text/html,text/plain"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file) readSourceFile(file);
          event.target.value = '';
        }}
      />

      {variant === 'full' && (
        <div className="flex flex-wrap items-end justify-between gap-4 px-5 pt-6 pb-4 sm:px-8 shrink-0">
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl font-semibold tracking-tight text-slate-900">
              HTML Canvas
            </h1>
            {activePageName ? (
              <div className="mt-1 flex items-center gap-1.5 text-sm text-slate-500 min-w-0">
                {activeFolderPath.length > 0 && (
                  <>
                    <span className="truncate max-w-[200px]">{activeFolderPath.join(' / ')}</span>
                    <span aria-hidden="true">/</span>
                  </>
                )}
                {isEditingTitle ? (
                  <input
                    type="text"
                    autoFocus
                    value={titleDraft}
                    onChange={(event) => setTitleDraft(event.target.value)}
                    onBlur={commitTitleEdit}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitTitleEdit();
                      if (event.key === 'Escape') setIsEditingTitle(false);
                    }}
                    className="px-1.5 py-0.5 text-sm text-slate-900 bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={startTitleEdit}
                    title="Click to rename this page"
                    className="font-medium text-slate-800 hover:underline truncate max-w-[280px]"
                  >
                    {activePageName}
                  </button>
                )}
              </div>
            ) : (
              <p className="mt-1 text-sm text-slate-500">
                Create interactive diagrams, vector graphics, and synchronized multi-slide audio lessons
              </p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {kindToggle}
            <button
              type="button"
              onClick={onOpenLibrary}
              title="Open library folders"
              aria-label="Open library"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md border border-slate-200 bg-white text-slate-800 hover:bg-slate-50 hover:border-slate-300 transition-colors shadow-xs"
            >
              <FolderOpen className="w-3.5 h-3.5 text-slate-600" aria-hidden="true" />
              <span>Library</span>
              <span className="px-1 py-0.2 rounded text-[10px] font-mono bg-slate-100 text-slate-600">
                {pageCount}
              </span>
            </button>
            <button
              type="button"
              onClick={() => onRender(value, kind)}
              disabled={!hasContent}
              title="Render canvas preview (Ctrl+Enter)"
              aria-label="Render preview"
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-md bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors shadow-xs"
            >
              <Play className="w-3.5 h-3.5 fill-current" aria-hidden="true" />
              <span>Preview</span>
            </button>
          </div>
        </div>
      )}

      {variant === 'split' && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-slate-200 bg-slate-50 text-xs shrink-0">
          <div className="flex items-center gap-1.5 text-slate-600 min-w-0">
            {renderKindIcon(kind)}
            {activePageName ? (
              <button
                type="button"
                onClick={startTitleEdit}
                title="Click to rename"
                className="truncate hover:underline text-left font-medium"
              >
                {activePageName}
              </button>
            ) : (
              <span className="truncate">{getKindLabel(kind)}</span>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0">
            {kindToggle}
            <button
              type="button"
              onClick={onOpenLibrary}
              title="Open library folders"
              aria-label="Open library"
              className="inline-flex items-center justify-center p-1 text-slate-700 rounded hover:bg-slate-200/70 hover:text-slate-900 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
            >
              <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handlePasteFromClipboard}
              title="Paste from clipboard"
              aria-label="Paste from clipboard"
              className="inline-flex items-center justify-center p-1 text-slate-600 rounded hover:bg-slate-200/70 hover:text-slate-900 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
            >
              <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              title="Open diagram or source file"
              aria-label="Open file"
              className="inline-flex items-center justify-center p-1 text-slate-600 rounded hover:bg-slate-200/70 hover:text-slate-900 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            {hasContent && (
              <button
                type="button"
                onClick={onClear}
                title="Start a new blank page"
                aria-label="New blank page"
                className="inline-flex items-center justify-center p-1 text-slate-500 rounded hover:bg-red-50 hover:text-red-700 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      )}

      <div
        className={`relative flex-1 min-h-0 flex flex-col ${
          variant === 'full' ? 'px-5 sm:px-8' : ''
        }`}
      >
        <div
          className={`relative flex-1 min-h-0 flex flex-col overflow-hidden ${
            variant === 'full'
              ? 'border border-slate-200 rounded-lg bg-slate-50 focus-within:border-slate-400 focus-within:bg-white transition-colors'
              : 'bg-white'
          }`}
        >
          {isLesson && (
            <div
              role="tablist"
              aria-label="Lesson editor tabs"
              className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200 bg-slate-100/90 shrink-0"
            >
              <div className="inline-flex items-center gap-1">
                <button
                  type="button"
                  role="tab"
                  aria-selected={lessonTab === 'slides'}
                  onClick={() => setLessonTab('slides')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                    lessonTab === 'slides'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <Presentation className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>
                    {hasFolderSlides && !isEffectiveCustomScript
                      ? `Folder Slides (${currentSelectedIds.length})`
                      : 'Slides / Diagrams'}
                  </span>
                  {lessonSlideCount > 0 && (
                    <span className="font-mono tabular-nums text-[10px] text-slate-500 bg-slate-200/70 px-1 py-0.2 rounded">
                      {lessonSlideCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={lessonTab === 'voiceover'}
                  onClick={() => setLessonTab('voiceover')}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium rounded transition-colors ${
                    lessonTab === 'voiceover'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-500 hover:text-slate-900'
                  }`}
                >
                  <Mic className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>Voiceover Script</span>
                  {lessonVoiceCount > 0 && (
                    <span className="font-mono tabular-nums text-[10px] text-slate-500 bg-slate-200/70 px-1 py-0.2 rounded">
                      {lessonVoiceCount}
                    </span>
                  )}
                </button>
              </div>

              <div className="flex items-center gap-2 text-[11px] text-slate-500 truncate">
                {hasFolderSlides && (
                  <span className="hidden sm:inline-flex items-center gap-1 text-sky-700 bg-sky-50 border border-sky-200 px-1.5 py-0.5 rounded text-[10px]">
                    <Folder className="w-3 h-3 text-sky-600" aria-hidden="true" />
                    <span>{folderName || 'Group Slides Pool'}</span>
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Slides View: Folder Slides Manager OR Custom Raw Code */}
          {isLesson && lessonTab === 'slides' && hasFolderSlides && !isEffectiveCustomScript ? (
            <div className="flex flex-col w-full h-full bg-slate-50 overflow-hidden">
              {/* Folder Pool Banner */}
              <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 bg-white border-b border-slate-200 shrink-0">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <Folder className="w-4 h-4 text-sky-600 shrink-0" aria-hidden="true" />
                    <span className="text-xs sm:text-sm font-semibold text-slate-900 truncate">
                      {folderName || 'Current Folder'}: {folderSlides.length} shared slide files
                    </span>
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-100 text-sky-800">
                      {currentSelectedIds.length} included
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] text-slate-500">
                    Check which slides to include in this lesson. No diagram code needs to be duplicated.
                  </p>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleSelectAll}
                    className="px-2 py-1 text-[11px] font-medium rounded text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors"
                  >
                    Select All
                  </button>
                  <button
                    type="button"
                    onClick={handleSelectNone}
                    className="px-2 py-1 text-[11px] font-medium rounded text-slate-700 bg-slate-100 hover:bg-slate-200 transition-colors"
                  >
                    None
                  </button>
                  <button
                    type="button"
                    onClick={() => setCustomScriptMode(true)}
                    title="Paste raw DOT or custom script instead"
                    className="px-2 py-1 text-[11px] font-medium rounded text-slate-500 hover:text-slate-800 hover:bg-slate-100 transition-colors"
                  >
                    Raw Script
                  </button>
                </div>
              </div>

              {/* Shared Slides Checklist */}
              {placeholderCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 shrink-0">
                  <span>
                    {placeholderCount === voiceSegments.length
                      ? `All ${placeholderCount} saved voiceover entries are leftover "Narration for ..." placeholders. Remove them and paste your real script.`
                      : `${placeholderCount} leftover "Narration for ..." placeholder line${placeholderCount === 1 ? '' : 's'} found in this lesson.`}
                  </span>
                  <button
                    type="button"
                    onClick={handleRemovePlaceholders}
                    className="px-2.5 py-1 text-[11px] font-semibold rounded bg-amber-900 text-white hover:bg-amber-800 transition-colors shrink-0"
                  >
                    Remove placeholders
                  </button>
                </div>
              )}

              <div className="flex-1 overflow-auto p-3 sm:p-4 space-y-2">
                {folderSlides.map((slide, idx) => {
                  const isChecked = currentSelectedIds.includes(slide.id);
                  const selectedOrder = isChecked ? currentSelectedIds.indexOf(slide.id) + 1 : null;
                  const parsedSlide = isChecked
                    ? parsedCurrentLesson?.slides.find((ps) => ps.id === slide.id)
                    : undefined;
                  const pairedNarration = parsedSlide?.narration?.trim() ?? '';
                  const isPlaceholderMatch =
                    Boolean(pairedNarration) && isPlaceholderNarration(pairedNarration);
                  const matchMode = parsedSlide?.matchMode ?? 'none';
                  const segNumber =
                    typeof parsedSlide?.voiceSegmentIndex === 'number'
                      ? parsedSlide.voiceSegmentIndex + 1
                      : null;
                  const segTitle = parsedSlide?.voiceSegmentTitle ?? null;
                  const previewText = segTitle
                    ? segTitle
                    : pairedNarration.length > 52
                      ? `${pairedNarration.slice(0, 52)}…`
                      : pairedNarration;

                  return (
                    <div
                      key={slide.id}
                      className={`flex items-center justify-between gap-3 p-2.5 rounded-lg border transition-all ${
                        isChecked
                          ? 'bg-white border-slate-300 shadow-xs'
                          : 'bg-slate-100/70 border-slate-200 opacity-60'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        {/* Checkbox */}
                        <input
                          type="checkbox"
                          id={`slide-chk-${slide.id}`}
                          checked={isChecked}
                          onChange={() => handleToggleSlide(slide.id)}
                          className="w-4 h-4 rounded text-sky-600 border-slate-300 focus:ring-sky-500 cursor-pointer"
                        />

                        {/* Order pill */}
                        <span
                          className={`font-mono text-[10px] w-5 h-5 flex items-center justify-center rounded-full font-semibold shrink-0 ${
                            isChecked
                              ? 'bg-sky-100 text-sky-800'
                              : 'bg-slate-200 text-slate-500'
                          }`}
                        >
                          {selectedOrder ?? '-'}
                        </span>

                        {/* Kind icon + badge */}
                        <div className="flex items-center gap-1 shrink-0">
                          {renderKindIcon(slide.kind)}
                          <span className="text-[10px] font-mono uppercase px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-medium border border-slate-200">
                            {slide.kind || 'html'}
                          </span>
                        </div>

                        {/* Title & narration matching badge */}
                        <div className="min-w-0">
                          <label
                            htmlFor={`slide-chk-${slide.id}`}
                            className="text-xs font-semibold text-slate-900 truncate block cursor-pointer"
                          >
                            {slide.name}
                          </label>
                          <div className="flex flex-wrap items-center gap-1.5 mt-0.5 min-w-0">
                            {!isChecked ? (
                              <span className="text-[10px] text-slate-400">Excluded from lesson</span>
                            ) : pairedNarration && !isPlaceholderMatch ? (
                              <>
                                <span
                                  className={`inline-flex items-center gap-1 text-[10px] px-1.5 py-0.2 rounded font-medium border shrink-0 ${
                                    matchMode === 'title'
                                      ? 'text-emerald-700 bg-emerald-50 border-emerald-200'
                                      : 'text-sky-700 bg-sky-50 border-sky-200'
                                  }`}
                                >
                                  <Check className="w-2.5 h-2.5 shrink-0" aria-hidden="true" />
                                  <span>
                                    {matchMode === 'title'
                                      ? 'Voiceover matched'
                                      : `Voiceover #${segNumber ?? selectedOrder}`}
                                  </span>
                                </span>
                                {previewText && (
                                  <span className="text-[10px] text-slate-500 truncate max-w-[260px]">
                                    {previewText}
                                  </span>
                                )}
                              </>
                            ) : isPlaceholderMatch ? (
                              <span className="inline-flex items-center gap-1 text-[10px] text-amber-800 bg-amber-50 border border-amber-200 px-1.5 py-0.2 rounded font-medium">
                                <span>Placeholder text only</span>
                              </span>
                            ) : (
                              <span className="text-[10px] text-slate-400">
                                No voiceover (3s hold)
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {/* Right controls: Up/Down reorder & Open file */}
                      <div className="flex items-center gap-1 shrink-0">
                        {isChecked && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleMoveSlide(slide.id, 'up')}
                              disabled={selectedOrder === 1}
                              title="Move slide earlier in presentation"
                              aria-label="Move slide up"
                              className="p-1 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-25 disabled:cursor-not-allowed"
                            >
                              <ArrowUp className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleMoveSlide(slide.id, 'down')}
                              disabled={selectedOrder === currentSelectedIds.length}
                              title="Move slide later in presentation"
                              aria-label="Move slide down"
                              className="p-1 rounded text-slate-500 hover:text-slate-900 hover:bg-slate-100 disabled:opacity-25 disabled:cursor-not-allowed"
                            >
                              <ArrowDown className="w-3.5 h-3.5" aria-hidden="true" />
                            </button>
                          </>
                        )}

                        {onOpenPage && (
                          <button
                            type="button"
                            onClick={() => onOpenPage(slide.id)}
                            title={`Open and edit "${slide.name}" diagram source`}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 hover:bg-slate-100 rounded transition-colors"
                          >
                            <ExternalLink className="w-3 h-3" aria-hidden="true" />
                            <span>Edit</span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="relative flex-1 min-h-0 flex flex-col">
              {isLesson && lessonTab === 'slides' && isEffectiveCustomScript && (
                <div className="flex items-center justify-between gap-2 px-3 py-1.5 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 shrink-0">
                  <span>Custom raw script mode active</span>
                  {hasFolderSlides && (
                    <button
                      type="button"
                      onClick={() => {
                        setCustomScriptMode(false);
                        handleLessonPartChange('@slides: all');
                      }}
                      className="inline-flex items-center gap-1 font-semibold text-sky-700 hover:underline"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                      <span>Revert to Folder Slides ({folderSlides.length})</span>
                    </button>
                  )}
                </div>
              )}

              {isLesson && lessonTab === 'voiceover' && placeholderCount > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900 shrink-0">
                  <span>
                    {placeholderCount === voiceSegments.length
                      ? `All ${placeholderCount} entries are leftover "Narration for ..." placeholders. Remove them and paste your real narration.`
                      : `${placeholderCount} leftover "Narration for ..." placeholder line${placeholderCount === 1 ? '' : 's'} found.`}
                  </span>
                  <button
                    type="button"
                    onClick={handleRemovePlaceholders}
                    className="px-2.5 py-1 text-[11px] font-semibold rounded bg-amber-900 text-white hover:bg-amber-800 transition-colors shrink-0"
                  >
                    Remove placeholders
                  </button>
                </div>
              )}

              <textarea
                ref={textareaRef}
                value={displayedValue}
                onChange={(event) => {
                  if (isLesson) {
                    handleLessonPartChange(event.target.value);
                  } else {
                    onChange(event.target.value);
                  }
                }}
                onPaste={handleTextareaPaste}
                onKeyDown={handleKeyDown}
                spellCheck={isLesson && lessonTab === 'voiceover'}
                autoCapitalize={isLesson && lessonTab === 'voiceover' ? 'sentences' : 'off'}
                autoCorrect={isLesson && lessonTab === 'voiceover' ? 'on' : 'off'}
                autoFocus={variant === 'full'}
                aria-label={
                  isLesson
                    ? lessonTab === 'voiceover'
                      ? 'Lesson voiceover script'
                      : 'Lesson slides and diagrams code'
                    : `${getKindLabel(kind)} source code`
                }
                placeholder={
                  isLesson && lessonTab === 'voiceover'
                    ? VOICEOVER_PLACEHOLDER
                    : PLACEHOLDERS[kind]
                }
                className={`w-full h-full flex-1 resize-none bg-transparent p-4 sm:p-5 text-[13px] leading-6 text-slate-900 placeholder:text-slate-400 focus:outline-none overflow-auto ${
                  isLesson && lessonTab === 'voiceover' ? 'font-sans' : 'font-mono'
                }`}
              />
            </div>
          )}

          {isDragging && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-900/5 backdrop-blur-[1px]">
              <p className="px-4 py-2 text-sm font-medium text-slate-900 bg-white border border-slate-300 rounded-md shadow-sm">
                Drop HTML, Mermaid, Asymptote, TeX, PlantUML, Python diagrams, or Lesson file
              </p>
            </div>
          )}
        </div>
      </div>

      <div
        className={`flex items-center justify-between gap-4 text-xs text-slate-500 shrink-0 ${
          variant === 'full'
            ? 'px-5 py-3.5 sm:px-8'
            : 'px-3 py-2 border-t border-slate-200 bg-slate-50'
        }`}
      >
        <div className="flex items-center gap-2 font-mono tabular-nums min-w-0 truncate">
          <span className="font-sans text-slate-600">{getKindLabel(kind)}</span>
          <span aria-hidden="true">·</span>
          <span>
            {lines} {lines === 1 ? 'line' : 'lines'}
          </span>
          <span aria-hidden="true">·</span>
          <span>{formatBytes(bytes)}</span>
          {isLesson && hasFolderSlides && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans text-sky-700 font-medium">
                {currentSelectedIds.length} slides linked
              </span>
            </>
          )}
          {notice && (
            <>
              <span aria-hidden="true">·</span>
              <span className="font-sans text-slate-700 truncate">{notice}</span>
            </>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {variant === 'full' && hasContent && (
            <button
              type="button"
              onClick={onClear}
              className="text-xs font-medium text-slate-500 hover:text-red-700 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900 rounded"
            >
              Clear
            </button>
          )}
          <span className="hidden sm:inline text-slate-400 whitespace-nowrap shrink-0">
            Ctrl+Enter to preview
          </span>
        </div>
      </div>
    </div>
  );
}

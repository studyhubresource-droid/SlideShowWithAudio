import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  Check,
  Code2,
  Columns2,
  Copy,
  Download,
  EyeOff,
  FilePlus2,
  FolderOpen,
  ImageDown,
  Maximize2,
  Minimize2,
  RotateCw,
  SlidersHorizontal,
} from 'lucide-react';
import {AsymptoteFrame} from './components/AsymptoteFrame';
import {EditorPane} from './components/EditorPane';
import {FolderExplorer} from './components/FolderExplorer';
import {LessonPlayer} from './components/LessonPlayer';
import {MermaidFrame} from './components/MermaidFrame';
import {PlantUmlFrame} from './components/PlantUmlFrame';
import {PreviewFrame} from './components/PreviewFrame';
import {PythonDiagramsFrame} from './components/PythonDiagramsFrame';
import {TikzFrame} from './components/TikzFrame';
import type {FolderNode, FolderSlideItem, LibraryData, PageKind, PageNode} from './types/library';
import {prefetchAsyDiagrams, warmAsymptoteEngine} from './utils/browserAsy';
import {prefetchTikzDiagrams} from './utils/browserTikz';
import {autoNameFromContent} from './utils/autoName';
import {
  detectPageKind,
  downloadPageFile,
  downloadSvgFile,
  extractTitle,
  getKindLabel,
  getKindShortTag,
  loadSavedHtml,
  loadSavedKind,
  loadSavedMode,
  loadSavedSplit,
  normalizePageKind,
  saveHtml,
  saveKind,
  saveMode,
  saveSplit,
  unwrapMarkdownFence,
  type ViewMode,
} from './utils/html';
import {
  createId,
  duplicateFolderSubtree,
  exportLibraryJson,
  getDescendantFolderIds,
  getFolderPath,
  loadActivePageId,
  loadExpandedFolders,
  loadLibrary,
  mergeImportedLibrary,
  sanitizeImportedLibrary,
  saveActivePageId,
  saveExpandedFolders,
  saveLibrary,
} from './utils/libraryDb';

export default function App() {
  const initialHtml = useMemo(() => loadSavedHtml(), []);
  const [library, setLibrary] = useState<LibraryData>({folders: [], pages: []});
  const [libraryReady, setLibraryReady] = useState(false);
  const [activePageId, setActivePageId] = useState<string | null>(() => loadActivePageId());
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => loadExpandedFolders());
  const [isLibraryOpen, setIsLibraryOpen] = useState(false);

  const [sourceHtml, setSourceHtml] = useState<string>(initialHtml);
  const [previewHtml, setPreviewHtml] = useState<string>(initialHtml);
  const [kind, setKind] = useState<PageKind>(() => loadSavedKind());
  const [renderedSvg, setRenderedSvg] = useState<string | null>(null);
  const [mode, setMode] = useState<ViewMode>(() => loadSavedMode(initialHtml.trim().length > 0));
  const [controlsCollapsed, setControlsCollapsed] = useState<boolean>(false);
  const [reloadKey, setReloadKey] = useState<number>(0);
  const [splitPercent, setSplitPercent] = useState<number>(() => loadSavedSplit());
  const [isResizing, setIsResizing] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);
  const [isFullscreen, setIsFullscreen] = useState<boolean>(false);

  const splitContainerRef = useRef<HTMLDivElement | null>(null);
  const activePage = useMemo(
    () => (activePageId ? library.pages.find((p) => p.id === activePageId) ?? null : null),
    [library.pages, activePageId]
  );
  const activeFolderPath = useMemo(
    () =>
      activePage
        ? getFolderPath(library.folders, activePage.folderId).map((f) => f.name)
        : [],
    [library.folders, activePage]
  );
  const folderSlides = useMemo<FolderSlideItem[]>(() => {
    const targetFolderId = activePage?.folderId ?? null;
    return library.pages
      .filter(
        (p) =>
          p.folderId === targetFolderId &&
          p.id !== activePageId &&
          p.kind !== 'lesson'
      )
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((p) => ({
        id: p.id,
        name: p.name,
        kind: p.kind,
        html: p.html,
      }));
  }, [library.pages, activePage?.folderId, activePageId]);
  const pageTitle = useMemo(
    () =>
      activePage?.name ??
      (kind === 'html'
        ? extractTitle(previewHtml)
        : autoNameFromContent(previewHtml, kind).pageName),
    [activePage?.name, kind, previewHtml]
  );
  const hasHtml = sourceHtml.trim().length > 0;
  const isSvgKind =
    kind === 'mermaid' ||
    kind === 'asy' ||
    kind === 'tikz' ||
    kind === 'plantuml' ||
    kind === 'diagrams' ||
    kind === 'lesson';
  const extTag = getKindShortTag(kind);

  // Boot: load offline IndexedDB library and sync active page.
  useEffect(() => {
    let cancelled = false;
    loadLibrary().then((loaded) => {
      if (cancelled) return;
      setLibrary(loaded);
      const savedId = loadActivePageId();
      const matched = savedId ? loaded.pages.find((p) => p.id === savedId) : undefined;
      if (matched) {
        setActivePageId(matched.id);
        setSourceHtml(matched.html);
        setPreviewHtml(matched.html);
        setKind(normalizePageKind(matched.kind));
      } else if (savedId) {
        setActivePageId(null);
        saveActivePageId(null);
      }
      setLibraryReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Persist library updates offline to IndexedDB.
  useEffect(() => {
    if (!libraryReady) return;
    const timer = window.setTimeout(() => {
      void saveLibrary(library);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [library, libraryReady]);

  // Persist expanded folder state.
  useEffect(() => {
    saveExpandedFolders(expandedIds);
  }, [expandedIds]);

  // Persist active page pointer.
  useEffect(() => {
    saveActivePageId(activePageId);
  }, [activePageId]);

  useEffect(() => {
    saveKind(kind);
  }, [kind]);

  useEffect(() => {
    document.title = pageTitle ? `${pageTitle} — HTML Canvas` : 'HTML Canvas';
  }, [pageTitle]);

  // Sync edits and kind back into the active library page AND legacy single-page slot.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      saveHtml(sourceHtml);
      if (libraryReady && activePageId && sourceHtml.trim().length > 0) {
        setLibrary((prev) => {
          const idx = prev.pages.findIndex((p) => p.id === activePageId);
          if (idx === -1) return prev;
          const existing = prev.pages[idx];
          const existingKind = normalizePageKind(existing.kind);
          if (existing.html === sourceHtml && existingKind === kind) return prev;
          const nextPages = [...prev.pages];
          nextPages[idx] = {
            ...existing,
            html: sourceHtml,
            kind,
            updatedAt: Date.now(),
          };
          return {...prev, pages: nextPages};
        });
      }
    }, 280);
    return () => window.clearTimeout(timer);
  }, [sourceHtml, kind, activePageId, libraryReady]);

  // Background precompile sibling TikZ and Asymptote diagrams in the active folder so switching slides feels instant.
  useEffect(() => {
    if (!libraryReady) return;
    const hasAsyInLibrary = kind === 'asy' || library.pages.some((p) => p.kind === 'asy');
    const warmTimer = hasAsyInLibrary
      ? window.setTimeout(() => {
          warmAsymptoteEngine();
        }, 1200)
      : undefined;

    if (folderSlides.length === 0) {
      return () => {
        if (warmTimer !== undefined) window.clearTimeout(warmTimer);
      };
    }

    const tikzSources = folderSlides.filter((s) => s.kind === 'tikz').map((s) => s.html);
    const asySources = folderSlides.filter((s) => s.kind === 'asy').map((s) => s.html);
    const timer =
      tikzSources.length > 0 || asySources.length > 0
        ? window.setTimeout(() => {
            if (tikzSources.length > 0) prefetchTikzDiagrams(tikzSources);
            if (asySources.length > 0) prefetchAsyDiagrams(asySources);
          }, 600)
        : undefined;

    return () => {
      if (warmTimer !== undefined) window.clearTimeout(warmTimer);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [libraryReady, library.pages, kind, folderSlides]);

  useEffect(() => {
    saveMode(mode);
  }, [mode]);

  useEffect(() => {
    if (mode !== 'split') return;
    // Slightly longer debounce for compiled WASM diagrams (Asymptote / TikZ / PlantUML / Graphviz).
    const delay =
      kind === 'asy' || kind === 'tikz'
        ? 650
        : kind === 'plantuml' || kind === 'diagrams' || kind === 'lesson'
          ? 360
          : 220;
    const timer = window.setTimeout(() => {
      setPreviewHtml(sourceHtml);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [sourceHtml, mode, kind]);

  useEffect(() => {
    if (kind === 'html') {
      setRenderedSvg(null);
    }
  }, [kind]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isLibraryOpen) return;

      if (event.key === 'Escape' && mode === 'preview' && controlsCollapsed) {
        setControlsCollapsed(false);
        return;
      }

      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'e') {
        event.preventDefault();
        setControlsCollapsed(false);
        setMode((current) => {
          if (!hasHtml) return 'edit';
          if (current === 'preview') {
            setPreviewHtml(sourceHtml);
            return 'split';
          }
          setPreviewHtml(sourceHtml);
          return 'preview';
        });
      }

      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        setControlsCollapsed(false);
        setIsLibraryOpen(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [controlsCollapsed, hasHtml, isLibraryOpen, mode, sourceHtml]);

  const handleToggleExpand = useCallback((folderId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(folderId)) {
        next.delete(folderId);
      } else {
        next.add(folderId);
      }
      return next;
    });
  }, []);

  const handleCreateFolder = useCallback((name: string, parentId: string | null): string => {
    const id = createId('fld');
    const now = Date.now();
    const folder: FolderNode = {id, name, parentId, createdAt: now, updatedAt: now};
    setLibrary((prev) => ({...prev, folders: [...prev.folders, folder]}));
    if (parentId) {
      setExpandedIds((prev) => {
        const next = new Set(prev);
        next.add(parentId);
        return next;
      });
    }
    return id;
  }, []);

  const handleRenameFolder = useCallback((folderId: string, name: string) => {
    setLibrary((prev) => ({
      ...prev,
      folders: prev.folders.map((f) =>
        f.id === folderId ? {...f, name, updatedAt: Date.now()} : f
      ),
    }));
  }, []);

  const handleDeleteFolder = useCallback(
    (folderId: string) => {
      setLibrary((prev) => {
        const scope = getDescendantFolderIds(prev.folders, folderId);
        const remainingFolders = prev.folders.filter((f) => !scope.has(f.id));
        const remainingPages = prev.pages.filter((p) => !p.folderId || !scope.has(p.folderId));
        if (activePageId && !remainingPages.some((p) => p.id === activePageId)) {
          setActivePageId(null);
          setSourceHtml('');
          setPreviewHtml('');
          setRenderedSvg(null);
          setMode('edit');
        }
        return {folders: remainingFolders, pages: remainingPages};
      });
    },
    [activePageId]
  );

  const handleDuplicateFolder = useCallback((folderId: string) => {
    setLibrary((prev) => {
      const {next, clonedIds} = duplicateFolderSubtree(prev, folderId);
      if (clonedIds.length > 0) {
        setExpandedIds((curr) => {
          const updated = new Set(curr);
          for (const id of clonedIds) updated.add(id);
          return updated;
        });
      }
      return next;
    });
  }, []);

  const handleMoveFolder = useCallback((folderId: string, targetParentId: string | null) => {
    setLibrary((prev) => {
      const descendants = getDescendantFolderIds(prev.folders, folderId);
      if (targetParentId && descendants.has(targetParentId)) return prev;
      return {
        ...prev,
        folders: prev.folders.map((f) =>
          f.id === folderId ? {...f, parentId: targetParentId, updatedAt: Date.now()} : f
        ),
      };
    });
    if (targetParentId) {
      setExpandedIds((prev) => new Set(prev).add(targetParentId));
    }
  }, []);

  const handleCreatePage = useCallback(
    (payload: {
      name: string;
      kind: PageKind;
      html: string;
      folderId: string | null;
      newGroupName?: string | null;
      openAfter?: boolean;
    }) => {
      const now = Date.now();
      const pageId = createId('pg');

      setLibrary((prev) => {
        let targetFolderId = payload.folderId;
        let nextFolders = prev.folders;

        if (payload.newGroupName && payload.newGroupName.trim()) {
          const desired = payload.newGroupName.trim();
          const existing = prev.folders.find(
            (f) => f.parentId === null && f.name.toLowerCase() === desired.toLowerCase()
          );
          if (existing) {
            targetFolderId = existing.id;
          } else {
            const newFolderId = createId('fld');
            nextFolders = [
              ...prev.folders,
              {id: newFolderId, name: desired, parentId: null, createdAt: now, updatedAt: now},
            ];
            targetFolderId = newFolderId;
          }
        }

        if (targetFolderId) {
          setExpandedIds((curr) => new Set(curr).add(targetFolderId!));
        }

        const page: PageNode = {
          id: pageId,
          name: payload.name.trim() || `${getKindLabel(payload.kind)} Page`,
          kind: payload.kind,
          folderId: targetFolderId,
          html: payload.html,
          createdAt: now,
          updatedAt: now,
        };

        return {folders: nextFolders, pages: [...prev.pages, page]};
      });

      if (payload.openAfter) {
        setActivePageId(pageId);
        setKind(payload.kind);
        setSourceHtml(payload.html);
        setPreviewHtml(payload.html);
        setRenderedSvg(null);
        setReloadKey((prev) => prev + 1);
        setControlsCollapsed(false);
        setMode('preview');
      }
    },
    []
  );

  const handleOpenPage = useCallback((page: PageNode) => {
    setActivePageId(page.id);
    setKind(normalizePageKind(page.kind));
    setSourceHtml(page.html);
    setPreviewHtml(page.html);
    setRenderedSvg(null);
    setReloadKey((prev) => prev + 1);
    setControlsCollapsed(false);
    setMode('preview');
  }, []);

  const handleOpenPageById = useCallback(
    (pageId: string) => {
      const target = library.pages.find((p) => p.id === pageId);
      if (target) handleOpenPage(target);
    },
    [library.pages, handleOpenPage]
  );

  const handleRenamePage = useCallback((pageId: string, name: string) => {
    setLibrary((prev) => ({
      ...prev,
      pages: prev.pages.map((p) =>
        p.id === pageId ? {...p, name, updatedAt: Date.now()} : p
      ),
    }));
  }, []);

  const handleDeletePage = useCallback(
    (pageId: string) => {
      setLibrary((prev) => ({
        ...prev,
        pages: prev.pages.filter((p) => p.id !== pageId),
      }));
      if (activePageId === pageId) {
        setActivePageId(null);
        setSourceHtml('');
        setPreviewHtml('');
        setRenderedSvg(null);
        setKind('html');
        setMode('edit');
        saveHtml('');
      }
    },
    [activePageId]
  );

  const handleDuplicatePage = useCallback((pageId: string) => {
    setLibrary((prev) => {
      const source = prev.pages.find((p) => p.id === pageId);
      if (!source) return prev;
      const now = Date.now();
      const copy: PageNode = {
        id: createId('pg'),
        name: `${source.name} Copy`,
        kind: normalizePageKind(source.kind),
        folderId: source.folderId,
        html: source.html,
        createdAt: now,
        updatedAt: now,
      };
      return {...prev, pages: [...prev.pages, copy]};
    });
  }, []);

  const handleMovePage = useCallback((pageId: string, targetFolderId: string | null) => {
    setLibrary((prev) => ({
      ...prev,
      pages: prev.pages.map((p) =>
        p.id === pageId ? {...p, folderId: targetFolderId, updatedAt: Date.now()} : p
      ),
    }));
    if (targetFolderId) {
      setExpandedIds((prev) => new Set(prev).add(targetFolderId));
    }
  }, []);

  const handleImportFiles = useCallback(
    async (files: FileList, targetFolderId: string | null): Promise<string> => {
      const fileArray = Array.from(files);
      let pageCountImported = 0;
      let backupPages = 0;
      let backupFolders = 0;

      const newPagesToAdd: Array<{
        name: string;
        kind: PageKind;
        html: string;
        groupName: string | null;
      }> = [];
      const jsonPayloads: LibraryData[] = [];

      for (const file of fileArray) {
        try {
          const text = await file.text();
          if (!text.trim()) continue;
          if (file.name.toLowerCase().endsWith('.json')) {
            const parsed = JSON.parse(text) as unknown;
            const sanitized = sanitizeImportedLibrary(parsed);
            if (sanitized) jsonPayloads.push(sanitized);
            continue;
          }
          const detectedKind = detectPageKind(text, file.name);
          const cleaned = unwrapMarkdownFence(text);
          const auto = autoNameFromContent(text, detectedKind, file.name);
          newPagesToAdd.push({
            name: auto.pageName,
            kind: detectedKind,
            html: cleaned,
            groupName: auto.groupName,
          });
          pageCountImported += 1;
        } catch {
          // Skip unreadable or malformed files cleanly
        }
      }

      if (newPagesToAdd.length === 0 && jsonPayloads.length === 0) {
        return 'No valid HTML, Mermaid, Asymptote, TeX, PlantUML, Python diagrams, or backup files found';
      }

      const now = Date.now();
      let firstCreatedPage: PageNode | null = null;

      setLibrary((prev) => {
        let working: LibraryData = {
          folders: [...prev.folders],
          pages: [...prev.pages],
        };

        for (const payload of jsonPayloads) {
          const merged = mergeImportedLibrary(working, payload);
          working = merged.next;
          backupFolders += merged.importedFolderCount;
          backupPages += merged.importedPageCount;
        }

        const findOrCreateGroup = (groupName: string): string => {
          const existing = working.folders.find(
            (f) => f.parentId === targetFolderId && f.name.toLowerCase() === groupName.toLowerCase()
          );
          if (existing) return existing.id;
          const id = createId('fld');
          working.folders.push({
            id,
            name: groupName,
            parentId: targetFolderId,
            createdAt: now,
            updatedAt: now,
          });
          setExpandedIds((curr) => new Set(curr).add(id));
          return id;
        };

        for (const item of newPagesToAdd) {
          const folderId =
            targetFolderId !== null
              ? targetFolderId
              : item.groupName
                ? findOrCreateGroup(item.groupName)
                : null;
          const page: PageNode = {
            id: createId('pg'),
            name: item.name,
            kind: item.kind,
            folderId,
            html: item.html,
            createdAt: now,
            updatedAt: now,
          };
          working.pages.push(page);
          if (!firstCreatedPage) firstCreatedPage = page;
        }

        if (targetFolderId) {
          setExpandedIds((curr) => new Set(curr).add(targetFolderId));
        }

        return working;
      });

      if (firstCreatedPage && !activePageId) {
        const page = firstCreatedPage as PageNode;
        setActivePageId(page.id);
        setKind(normalizePageKind(page.kind));
        setSourceHtml(page.html);
        setPreviewHtml(page.html);
      }

      const parts: string[] = [];
      if (pageCountImported > 0) {
        parts.push(`Imported ${pageCountImported} ${pageCountImported === 1 ? 'item' : 'items'}`);
      }
      if (backupPages > 0 || backupFolders > 0) {
        parts.push(`Restored ${backupFolders} groups, ${backupPages} pages`);
      }
      return parts.join(' · ');
    },
    [activePageId]
  );

  const handleRenderFull = useCallback(
    (rawContent: string, explicitKind: PageKind) => {
      const cleaned = unwrapMarkdownFence(rawContent);
      setKind(explicitKind);
      setSourceHtml(cleaned);
      setPreviewHtml(cleaned);
      setRenderedSvg(null);
      setReloadKey((prev) => prev + 1);
      setControlsCollapsed(false);
      setMode('preview');

      if (!activePageId && cleaned.trim().length > 0) {
        const suggestion = autoNameFromContent(rawContent, explicitKind);
        handleCreatePage({
          name: suggestion.pageName,
          kind: explicitKind,
          html: cleaned,
          folderId: null,
          newGroupName: suggestion.groupName,
          openAfter: true,
        });
      }
    },
    [activePageId, handleCreatePage]
  );

  const handleSwitchMode = useCallback(
    (next: ViewMode) => {
      if ((next === 'preview' || next === 'split') && !sourceHtml.trim()) {
        setMode('edit');
        return;
      }
      setPreviewHtml(sourceHtml);
      setControlsCollapsed(false);
      setMode(next);
    },
    [sourceHtml]
  );

  const handleClear = useCallback(() => {
    setActivePageId(null);
    setSourceHtml('');
    setPreviewHtml('');
    setRenderedSvg(null);
    setControlsCollapsed(false);
    setMode('edit');
    saveHtml('');
  }, []);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(sourceHtml);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setMode('edit');
    }
  }, [sourceHtml]);

  const handleToggleFullscreen = useCallback(async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      setControlsCollapsed((prev) => !prev);
    }
  }, []);

  const startResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsResizing(true);

    const handleMove = (moveEvent: PointerEvent) => {
      const container = splitContainerRef.current;
      if (!container) return;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0) return;
      const percent = ((moveEvent.clientX - rect.left) / rect.width) * 100;
      const clamped = Math.min(78, Math.max(22, percent));
      setSplitPercent(clamped);
    };

    const handleUp = () => {
      setIsResizing(false);
      setSplitPercent((current) => {
        saveSplit(current);
        return current;
      });
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
  }, []);

  const folderExplorer = (
    <FolderExplorer
      isOpen={isLibraryOpen}
      onClose={() => setIsLibraryOpen(false)}
      library={library}
      activePageId={activePageId}
      expandedIds={expandedIds}
      onToggleExpand={handleToggleExpand}
      onOpenPage={handleOpenPage}
      onCreateFolder={handleCreateFolder}
      onRenameFolder={handleRenameFolder}
      onDeleteFolder={handleDeleteFolder}
      onDuplicateFolder={handleDuplicateFolder}
      onMoveFolder={handleMoveFolder}
      onCreatePage={handleCreatePage}
      onRenamePage={handleRenamePage}
      onDeletePage={handleDeletePage}
      onDuplicatePage={handleDuplicatePage}
      onMovePage={handleMovePage}
      onImportFiles={handleImportFiles}
      onExportBackup={() => exportLibraryJson(library)}
    />
  );

  const controlsHidden = mode === 'preview' && controlsCollapsed;

  const liveCanvas = (() => {
    if (kind === 'mermaid') {
      return (
        <MermaidFrame
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
        />
      );
    }
    if (kind === 'asy') {
      return (
        <AsymptoteFrame
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
        />
      );
    }
    if (kind === 'tikz') {
      return (
        <TikzFrame
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
        />
      );
    }
    if (kind === 'plantuml') {
      return (
        <PlantUmlFrame
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
        />
      );
    }
    if (kind === 'diagrams') {
      return (
        <PythonDiagramsFrame
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
        />
      );
    }
    if (kind === 'lesson') {
      return (
        <LessonPlayer
          source={previewHtml}
          reloadKey={reloadKey}
          title={pageTitle}
          controlsHidden={controlsHidden}
          onSvgReady={setRenderedSvg}
          folderSlides={folderSlides}
        />
      );
    }
    return (
      <PreviewFrame
        html={previewHtml}
        reloadKey={reloadKey}
        title={pageTitle}
        pointerEventsDisabled={isResizing}
      />
    );
  })();

  if (mode === 'edit') {
    return (
      <main className="w-screen h-dvh overflow-hidden bg-white">
        <EditorPane
          variant="full"
          value={sourceHtml}
          kind={kind}
          onChange={setSourceHtml}
          onKindChange={setKind}
          onRender={handleRenderFull}
          onClear={handleClear}
          onOpenLibrary={() => setIsLibraryOpen(true)}
          pageCount={library.pages.length}
          activePageName={activePage?.name ?? null}
          activeFolderPath={activeFolderPath}
          folderSlides={folderSlides}
          folderName={activeFolderPath[activeFolderPath.length - 1]}
          onOpenPage={handleOpenPageById}
          onRenameActivePage={
            activePage ? (name) => handleRenamePage(activePage.id, name) : undefined
          }
        />
        {folderExplorer}
      </main>
    );
  }

  if (mode === 'split') {
    return (
      <main
        ref={splitContainerRef}
        className={`relative flex flex-col md:flex-row w-screen h-dvh overflow-hidden bg-white ${
          isResizing ? 'cursor-col-resize select-none' : ''
        }`}
      >
        <section
          aria-label={`${getKindLabel(kind)} source editor`}
          style={{'--split-width': `${splitPercent}%`} as CSSProperties}
          className="w-full h-1/2 md:h-full md:w-[var(--split-width)] min-w-0 min-h-0 flex flex-col shrink-0 border-b md:border-b-0 border-slate-200"
        >
          <EditorPane
            variant="split"
            value={sourceHtml}
            kind={kind}
            onChange={setSourceHtml}
            onKindChange={setKind}
            onRender={handleRenderFull}
            onClear={handleClear}
            onOpenLibrary={() => setIsLibraryOpen(true)}
            pageCount={library.pages.length}
            activePageName={activePage?.name ?? null}
            activeFolderPath={activeFolderPath}
            folderSlides={folderSlides}
            folderName={activeFolderPath[activeFolderPath.length - 1]}
            onOpenPage={handleOpenPageById}
            onRenameActivePage={
              activePage ? (name) => handleRenamePage(activePage.id, name) : undefined
            }
          />
        </section>

        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize editor and preview panes"
          onPointerDown={startResize}
          className="hidden md:flex items-center justify-center w-1.5 h-full bg-slate-200/80 hover:bg-slate-400 active:bg-slate-900 cursor-col-resize shrink-0 transition-colors"
        />

        <section
          aria-label={`Live ${getKindLabel(kind)} preview`}
          className="relative flex-1 min-w-0 min-h-0 w-full h-1/2 md:h-full bg-white"
        >
          {liveCanvas}

          <div className="absolute bottom-3 right-3 z-30 flex items-center gap-1 p-1 bg-slate-950/90 text-white rounded-lg shadow-lg backdrop-blur-sm border border-white/10">
            <button
              type="button"
              onClick={() => handleSwitchMode('preview')}
              title="Full viewport preview"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md hover:bg-white/15 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Full view</span>
            </button>
            <button
              type="button"
              onClick={() => setReloadKey((prev) => prev + 1)}
              title="Reload / recompile"
              aria-label="Reload preview"
              className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={handleCopy}
              title={`Copy ${getKindLabel(kind)} source`}
              aria-label="Copy source"
              className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              {copied ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
              ) : (
                <Copy className="w-3.5 h-3.5" aria-hidden="true" />
              )}
            </button>
            {isSvgKind && renderedSvg && (
              <button
                type="button"
                onClick={() => downloadSvgFile(renderedSvg, pageTitle)}
                title="Download rendered SVG"
                aria-label="Download SVG"
                className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <ImageDown className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => downloadPageFile(sourceHtml, pageTitle, kind)}
              title={`Download .${extTag} file`}
              aria-label={`Download .${extTag} file`}
              className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <Download className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          </div>
        </section>

        {folderExplorer}
      </main>
    );
  }

  // Full viewport preview mode: canvas occupies 100% of width and height with zero outer chrome.
  return (
    <main className="fixed inset-0 w-screen h-dvh overflow-hidden bg-white">
      {liveCanvas}

      {controlsCollapsed ? (
        <button
          type="button"
          onClick={() => setControlsCollapsed(false)}
          title="Show controls (Esc)"
          aria-label="Show controls"
          className={`fixed ${
            kind === 'lesson' ? 'top-3 right-3' : 'bottom-3 right-3'
          } z-30 inline-flex items-center justify-center w-9 h-9 rounded-full bg-slate-950/65 text-white border border-white/15 opacity-30 hover:opacity-100 hover:bg-slate-950 transition-all shadow-md backdrop-blur-sm focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900`}
        >
          <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
        </button>
      ) : (
        <div
          role="toolbar"
          aria-label="Preview controls"
          className={`fixed ${
            kind === 'lesson' ? 'top-3 right-3' : 'bottom-3 right-3'
          } z-30 flex items-center gap-0.5 p-1 bg-slate-950/90 text-white rounded-lg shadow-lg backdrop-blur-sm border border-white/10`}
        >
          <button
            type="button"
            onClick={() => setIsLibraryOpen(true)}
            title="Open groups & pages (Ctrl+Shift+O)"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md hover:bg-white/15 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Open</span>
          </button>
          <button
            type="button"
            onClick={() => handleSwitchMode('edit')}
            title={`Edit ${getKindLabel(kind)} code`}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md hover:bg-white/15 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Edit</span>
          </button>
          <button
            type="button"
            onClick={() => handleSwitchMode('split')}
            title="Side-by-side edit and preview"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md hover:bg-white/15 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Columns2 className="w-3.5 h-3.5" aria-hidden="true" />
            <span className="hidden sm:inline">Split</span>
          </button>

          <span className="w-px h-4 bg-white/15 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => setReloadKey((prev) => prev + 1)}
            title="Reload / recompile"
            aria-label="Reload preview"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={handleCopy}
            title={`Copy ${getKindLabel(kind)} source`}
            aria-label="Copy source"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
            ) : (
              <Copy className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
          {isSvgKind && renderedSvg && (
            <button
              type="button"
              onClick={() => downloadSvgFile(renderedSvg, pageTitle)}
              title="Download rendered SVG"
              aria-label="Download SVG"
              className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <ImageDown className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            onClick={() => downloadPageFile(sourceHtml, pageTitle, kind)}
            title={`Download .${extTag} file`}
            aria-label={`Download .${extTag} file`}
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <Download className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          <button
            type="button"
            onClick={handleToggleFullscreen}
            title={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen'}
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            {isFullscreen ? (
              <Minimize2 className="w-3.5 h-3.5" aria-hidden="true" />
            ) : (
              <Maximize2 className="w-3.5 h-3.5" aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            onClick={handleClear}
            title="Start a new blank page (keeps saved pages in Library)"
            aria-label="New blank page"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-200 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <FilePlus2 className="w-3.5 h-3.5" aria-hidden="true" />
          </button>

          <span className="w-px h-4 bg-white/15 mx-0.5 shrink-0" aria-hidden="true" />

          <button
            type="button"
            onClick={() => setControlsCollapsed(true)}
            title="Hide controls (press Esc to show)"
            aria-label="Hide controls"
            className="inline-flex items-center justify-center p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-white/15 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {folderExplorer}
    </main>
  );
}

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Compass,
  Copy,
  Cpu,
  Download,
  FileCode,
  FilePlus2,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Network,
  Pencil,
  Plus,
  Presentation,
  Search,
  Trash2,
  Upload,
  Workflow,
  X,
} from 'lucide-react';
import type {FolderNode, LibraryData, PageKind, PageNode} from '../types/library';
import {autoNameFromContent} from '../utils/autoName';
import {
  detectPageKind,
  formatBytes,
  getByteSize,
  getKindLabel,
  getKindShortTag,
  normalizePageKind,
  unwrapMarkdownFence,
} from '../utils/html';
import {
  countFolderItems,
  formatRelativeDate,
  getDescendantFolderIds,
} from '../utils/libraryDb';

interface FolderExplorerProps {
  isOpen: boolean;
  onClose: () => void;
  library: LibraryData;
  activePageId: string | null;
  expandedIds: Set<string>;
  onToggleExpand: (folderId: string) => void;
  onOpenPage: (page: PageNode) => void;
  onCreateFolder: (name: string, parentId: string | null) => string;
  onRenameFolder: (folderId: string, name: string) => void;
  onDeleteFolder: (folderId: string) => void;
  onDuplicateFolder: (folderId: string) => void;
  onMoveFolder: (folderId: string, targetParentId: string | null) => void;
  onCreatePage: (payload: {
    name: string;
    kind: PageKind;
    html: string;
    folderId: string | null;
    newGroupName?: string | null;
    openAfter?: boolean;
  }) => void;
  onRenamePage: (pageId: string, name: string) => void;
  onDeletePage: (pageId: string) => void;
  onDuplicatePage: (pageId: string) => void;
  onMovePage: (pageId: string, targetFolderId: string | null) => void;
  onImportFiles: (files: FileList, targetFolderId: string | null) => Promise<string>;
  onExportBackup: () => void;
}

type DragItem =
  | {type: 'page'; id: string}
  | {type: 'folder'; id: string};

const NEW_GROUP_SENTINEL = '__new_group__';

export function FolderExplorer({
  isOpen,
  onClose,
  library,
  activePageId,
  expandedIds,
  onToggleExpand,
  onOpenPage,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  onDuplicateFolder,
  onMoveFolder,
  onCreatePage,
  onRenamePage,
  onDeletePage,
  onDuplicatePage,
  onMovePage,
  onImportFiles,
  onExportBackup,
}: FolderExplorerProps) {
  const [search, setSearch] = useState('');
  const [selectedFolderId, setSelectedFolderId] = useState<string | null>(null);
  const [view, setView] = useState<'tree' | 'new-page'>('tree');

  // Inline folder creation
  const [creatingFolderParentId, setCreatingFolderParentId] = useState<string | null | undefined>(
    undefined
  );
  const [newFolderName, setNewFolderName] = useState('');

  // Inline rename
  const [renaming, setRenaming] = useState<{type: 'folder' | 'page'; id: string; value: string} | null>(
    null
  );

  // Move popover for pages
  const [movingPageId, setMovingPageId] = useState<string | null>(null);

  // Delete confirmation
  const [confirmDelete, setConfirmDelete] = useState<{type: 'folder' | 'page'; id: string} | null>(
    null
  );

  // New page composer
  const [draftHtml, setDraftHtml] = useState('');
  const [draftKind, setDraftKind] = useState<PageKind>('html');
  const [draftName, setDraftName] = useState('');
  const [draftNameTouched, setDraftNameTouched] = useState(false);
  const [draftFolderSelection, setDraftFolderSelection] = useState<string>('');
  const [draftNewGroup, setDraftNewGroup] = useState('');
  const [suggestedGroup, setSuggestedGroup] = useState<string | null>(null);

  // Drag & drop
  const [dragItem, setDragItem] = useState<DragItem | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null); // 'root' or folder.id

  // Transient status feedback
  const [notice, setNotice] = useState<string | null>(null);

  const importInputRef = useRef<HTMLInputElement | null>(null);
  const newFolderInputRef = useRef<HTMLInputElement | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const flashNotice = (message: string) => {
    setNotice(message);
    window.setTimeout(() => {
      setNotice((current) => (current === message ? null : current));
    }, 2600);
  };

  useEffect(() => {
    if (!isOpen) return;
    const handleKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (renaming) {
          setRenaming(null);
        } else if (creatingFolderParentId !== undefined) {
          setCreatingFolderParentId(undefined);
          setNewFolderName('');
        } else if (confirmDelete) {
          setConfirmDelete(null);
        } else if (movingPageId) {
          setMovingPageId(null);
        } else if (view === 'new-page') {
          setView('tree');
        } else {
          onClose();
        }
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [isOpen, onClose, renaming, creatingFolderParentId, confirmDelete, movingPageId, view]);

  useEffect(() => {
    if (creatingFolderParentId !== undefined) {
      window.requestAnimationFrame(() => newFolderInputRef.current?.focus());
    }
  }, [creatingFolderParentId]);

  useEffect(() => {
    if (renaming) {
      window.requestAnimationFrame(() => {
        renameInputRef.current?.focus();
        renameInputRef.current?.select();
      });
    }
  }, [renaming?.id, renaming?.type]);

  const sortedFolders = useMemo(
    () => [...library.folders].sort((a, b) => a.name.localeCompare(b.name)),
    [library.folders]
  );

  const sortedPages = useMemo(
    () => [...library.pages].sort((a, b) => a.name.localeCompare(b.name)),
    [library.pages]
  );

  const flatFolderOptions = useMemo(() => {
    const out: Array<{id: string; label: string}> = [];
    const walk = (parentId: string | null, depth: number) => {
      const children = sortedFolders.filter((f) => f.parentId === parentId);
      for (const child of children) {
        const prefix = depth > 0 ? `${'  '.repeat(depth)}↳ ` : '';
        out.push({id: child.id, label: `${prefix}${child.name}`});
        walk(child.id, depth + 1);
      }
    };
    walk(null, 0);
    return out;
  }, [sortedFolders]);

  const query = search.trim().toLowerCase();

  const matchingVisibility = useMemo(() => {
    if (!query) return null;
    const visibleFolderIds = new Set<string>();
    const visiblePageIds = new Set<string>();
    const folderById = new Map<string, FolderNode>(library.folders.map((f) => [f.id, f]));

    const markAncestors = (folderId: string | null) => {
      let current = folderId ? folderById.get(folderId) : undefined;
      while (current && !visibleFolderIds.has(current.id)) {
        visibleFolderIds.add(current.id);
        current = current.parentId ? folderById.get(current.parentId) : undefined;
      }
    };

    for (const folder of library.folders) {
      if (folder.name.toLowerCase().includes(query)) {
        visibleFolderIds.add(folder.id);
        markAncestors(folder.parentId);
        // Show descendants of matching group
        for (const id of getDescendantFolderIds(library.folders, folder.id)) {
          visibleFolderIds.add(id);
        }
        for (const page of library.pages) {
          if (page.folderId && getDescendantFolderIds(library.folders, folder.id).has(page.folderId)) {
            visiblePageIds.add(page.id);
          }
        }
      }
    }

    for (const page of library.pages) {
      if (page.name.toLowerCase().includes(query)) {
        visiblePageIds.add(page.id);
        markAncestors(page.folderId);
      }
    }

    return {visibleFolderIds, visiblePageIds};
  }, [library.folders, library.pages, query]);

  if (!isOpen) return null;

  const openNewPageComposer = (targetFolderId: string | null, initialKind: PageKind = 'html') => {
    setDraftHtml('');
    setDraftKind(initialKind);
    setDraftName('');
    setDraftNameTouched(false);
    setDraftNewGroup('');
    setSuggestedGroup(null);
    setDraftFolderSelection(targetFolderId ?? '');
    setSelectedFolderId(targetFolderId);
    setView('new-page');
  };

  const applyAutoName = (raw: string, explicitKind?: PageKind) => {
    if (!raw.trim()) {
      setSuggestedGroup(null);
      if (!draftNameTouched) setDraftName('');
      return;
    }
    const detected = explicitKind ?? detectPageKind(raw);
    if (!explicitKind) {
      setDraftKind(detected);
    }
    const suggestion = autoNameFromContent(raw, detected);
    if (!draftNameTouched) {
      setDraftName(suggestion.pageName);
    }
    setSuggestedGroup(suggestion.groupName);
  };

  const handleDraftHtmlChange = (next: string) => {
    setDraftHtml(next);
    applyAutoName(next);
  };

  const handleDraftPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = event.clipboardData.getData('text/plain');
    if (!pasted) return;
    const detected = detectPageKind(pasted);
    const cleaned = unwrapMarkdownFence(pasted);
    if (draftHtml.trim().length === 0) {
      event.preventDefault();
      setDraftKind(detected);
      setDraftHtml(cleaned);
      const suggestion = autoNameFromContent(pasted, detected);
      if (!draftNameTouched) setDraftName(suggestion.pageName);
      setSuggestedGroup(suggestion.groupName);
    }
  };

  const handleDraftClipboardBtn = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        flashNotice('Clipboard is empty');
        return;
      }
      const detected = detectPageKind(text);
      const cleaned = unwrapMarkdownFence(text);
      setDraftKind(detected);
      setDraftHtml(cleaned);
      const suggestion = autoNameFromContent(text, detected);
      if (!draftNameTouched) setDraftName(suggestion.pageName);
      setSuggestedGroup(suggestion.groupName);
    } catch {
      flashNotice('Press Ctrl+V / Cmd+V inside the box');
    }
  };

  const handleSubmitNewPage = () => {
    const cleanedHtml = unwrapMarkdownFence(draftHtml);
    if (!cleanedHtml.trim()) return;
    const auto = autoNameFromContent(cleanedHtml, draftKind);
    const finalName = draftName.trim() || auto.pageName;

    if (draftFolderSelection === NEW_GROUP_SENTINEL && draftNewGroup.trim()) {
      onCreatePage({
        name: finalName,
        kind: draftKind,
        html: cleanedHtml,
        folderId: null,
        newGroupName: draftNewGroup.trim(),
        openAfter: true,
      });
    } else {
      onCreatePage({
        name: finalName,
        kind: draftKind,
        html: cleanedHtml,
        folderId: draftFolderSelection || null,
        openAfter: true,
      });
    }
    setView('tree');
    onClose();
  };

  const startCreateFolder = (parentId: string | null) => {
    setView('tree');
    setCreatingFolderParentId(parentId);
    setNewFolderName('');
    setConfirmDelete(null);
    setRenaming(null);
  };

  const commitCreateFolder = () => {
    const trimmed = newFolderName.trim();
    if (!trimmed) {
      setCreatingFolderParentId(undefined);
      return;
    }
    const id = onCreateFolder(trimmed, creatingFolderParentId ?? null);
    setSelectedFolderId(id);
    setCreatingFolderParentId(undefined);
    setNewFolderName('');
    flashNotice(`Created group "${trimmed}"`);
  };

  const commitRename = () => {
    if (!renaming) return;
    const trimmed = renaming.value.trim();
    if (trimmed) {
      if (renaming.type === 'folder') {
        onRenameFolder(renaming.id, trimmed);
      } else {
        onRenamePage(renaming.id, trimmed);
      }
    }
    setRenaming(null);
  };

  const handleFolderKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitCreateFolder();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setCreatingFolderParentId(undefined);
      setNewFolderName('');
    }
  };

  const handleRenameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setRenaming(null);
    }
  };

  const handleDragOverTarget = (event: DragEvent, targetKey: string) => {
    if (!dragItem) return;
    if (dragItem.type === 'folder' && targetKey !== 'root') {
      const descendants = getDescendantFolderIds(library.folders, dragItem.id);
      if (descendants.has(targetKey)) return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (dropTargetId !== targetKey) {
      setDropTargetId(targetKey);
    }
  };

  const handleDropOnTarget = (event: DragEvent, targetFolderId: string | null) => {
    event.preventDefault();
    event.stopPropagation();
    if (!dragItem) return;

    if (dragItem.type === 'page') {
      onMovePage(dragItem.id, targetFolderId);
    } else {
      const descendants = getDescendantFolderIds(library.folders, dragItem.id);
      if (!targetFolderId || !descendants.has(targetFolderId)) {
        onMoveFolder(dragItem.id, targetFolderId);
      }
    }

    setDragItem(null);
    setDropTargetId(null);
  };

  const renderInlineCreateFolder = (parentId: string | null, depth: number) => {
    if (creatingFolderParentId !== parentId) return null;
    return (
      <div
        style={{paddingLeft: `${12 + depth * 18}px`}}
        className="flex items-center gap-1.5 pr-3 py-1.5"
      >
        <FolderPlus className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
        <input
          ref={newFolderInputRef}
          type="text"
          value={newFolderName}
          onChange={(event) => setNewFolderName(event.target.value)}
          onKeyDown={handleFolderKeyDown}
          placeholder="Group name (e.g. Physics)"
          className="flex-1 min-w-0 px-2 py-1 text-xs text-slate-900 bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-slate-900"
        />
        <button
          type="button"
          onClick={commitCreateFolder}
          aria-label="Save group"
          className="p-1 text-white bg-slate-900 rounded hover:bg-slate-800 shrink-0"
        >
          <Check className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={() => {
            setCreatingFolderParentId(undefined);
            setNewFolderName('');
          }}
          aria-label="Cancel"
          className="p-1 text-slate-500 rounded hover:bg-slate-100 shrink-0"
        >
          <X className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>
    );
  };

  const renderPageRow = (page: PageNode, depth: number) => {
    if (matchingVisibility && !matchingVisibility.visiblePageIds.has(page.id)) {
      return null;
    }

    const isActive = page.id === activePageId;
    const isRenamingThis = renaming?.type === 'page' && renaming.id === page.id;
    const isConfirming = confirmDelete?.type === 'page' && confirmDelete.id === page.id;
    const isMoving = movingPageId === page.id;
    const sizeLabel = formatBytes(getByteSize(page.html));
    const pageKind = normalizePageKind(page.kind);
    const shortTag = getKindShortTag(pageKind);
    const renderItemIcon = (dim: boolean) => {
      const cls = `w-3.5 h-3.5 shrink-0 ${
        isActive ? 'text-slate-300' : dim ? 'text-slate-500' : 'text-slate-400'
      }`;
      if (pageKind === 'mermaid') return <GitBranch className={cls} aria-hidden="true" />;
      if (pageKind === 'asy') return <Compass className={cls} aria-hidden="true" />;
      if (pageKind === 'tikz') return <Cpu className={cls} aria-hidden="true" />;
      if (pageKind === 'plantuml') return <Network className={cls} aria-hidden="true" />;
      if (pageKind === 'diagrams') return <Workflow className={cls} aria-hidden="true" />;
      if (pageKind === 'lesson') return <Presentation className={cls} aria-hidden="true" />;
      return <FileCode className={cls} aria-hidden="true" />;
    };

    return (
      <div key={page.id} className="group/item">
        <div
          draggable={!isRenamingThis}
          onDragStart={(event) => {
            event.stopPropagation();
            setDragItem({type: 'page', id: page.id});
          }}
          onDragEnd={() => {
            setDragItem(null);
            setDropTargetId(null);
          }}
          style={{paddingLeft: `${12 + depth * 18}px`}}
          className={`flex items-center justify-between gap-2 pr-2 py-1.5 text-sm transition-colors ${
            isActive
              ? 'bg-slate-900 text-white'
              : 'text-slate-800 hover:bg-slate-100'
          }`}
        >
          {isRenamingThis ? (
            <div className="flex items-center gap-1.5 flex-1 min-w-0">
              {renderItemIcon(true)}
              <input
                ref={renameInputRef}
                type="text"
                value={renaming.value}
                onChange={(event) => setRenaming({...renaming, value: event.target.value})}
                onKeyDown={handleRenameKeyDown}
                onBlur={commitRename}
                className="flex-1 min-w-0 px-2 py-0.5 text-xs text-slate-900 bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-slate-900"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                onOpenPage(page);
                onClose();
              }}
              onDoubleClick={() => setRenaming({type: 'page', id: page.id, value: page.name})}
              className="flex items-center gap-2 flex-1 min-w-0 text-left focus-visible:outline-none focus-visible:underline"
            >
              {renderItemIcon(pageKind !== 'html')}
              <span className="truncate font-medium text-[13px]">{page.name}</span>
              <span
                className={`hidden sm:inline text-[11px] font-mono tabular-nums shrink-0 ${
                  isActive ? 'text-slate-300' : 'text-slate-400'
                }`}
              >
                {pageKind !== 'html' ? `${shortTag} · ${sizeLabel}` : sizeLabel}
              </span>
            </button>
          )}

          {!isRenamingThis && isConfirming ? (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  onDeletePage(page.id);
                  setConfirmDelete(null);
                }}
                className="px-2 py-0.5 text-[11px] font-medium bg-red-600 text-white rounded hover:bg-red-700 whitespace-nowrap"
              >
                Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className={`px-1.5 py-0.5 text-[11px] rounded ${
                  isActive ? 'text-slate-200 hover:bg-white/15' : 'text-slate-500 hover:bg-slate-200'
                }`}
              >
                No
              </button>
            </div>
          ) : (
            !isRenamingThis && (
              <div
                className={`flex items-center gap-0.5 shrink-0 ${
                  isMoving ? 'opacity-100' : 'opacity-100 sm:opacity-0 sm:group-hover/item:opacity-100 sm:focus-within:opacity-100'
                } transition-opacity`}
              >
                <button
                  type="button"
                  onClick={() => setRenaming({type: 'page', id: page.id, value: page.name})}
                  title="Rename page"
                  aria-label={`Rename ${page.name}`}
                  className={`p-1 rounded ${
                    isActive
                      ? 'text-slate-300 hover:text-white hover:bg-white/15'
                      : 'text-slate-400 hover:text-slate-900 hover:bg-slate-200/80'
                  }`}
                >
                  <Pencil className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onDuplicatePage(page.id);
                    flashNotice(`Duplicated "${page.name}"`);
                  }}
                  title="Duplicate page"
                  aria-label={`Duplicate ${page.name}`}
                  className={`p-1 rounded ${
                    isActive
                      ? 'text-slate-300 hover:text-white hover:bg-white/15'
                      : 'text-slate-400 hover:text-slate-900 hover:bg-slate-200/80'
                  }`}
                >
                  <Copy className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setMovingPageId((prev) => (prev === page.id ? null : page.id))}
                  title="Move to group"
                  aria-label={`Move ${page.name}`}
                  className={`p-1 rounded ${
                    isActive
                      ? 'text-slate-300 hover:text-white hover:bg-white/15'
                      : 'text-slate-400 hover:text-slate-900 hover:bg-slate-200/80'
                  }`}
                >
                  <FolderInput className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete({type: 'page', id: page.id})}
                  title="Delete page"
                  aria-label={`Delete ${page.name}`}
                  className={`p-1 rounded ${
                    isActive
                      ? 'text-slate-300 hover:text-red-300 hover:bg-white/15'
                      : 'text-slate-400 hover:text-red-700 hover:bg-red-50'
                  }`}
                >
                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            )
          )}
        </div>

        {isMoving && (
          <div
            style={{paddingLeft: `${28 + depth * 18}px`}}
            className="flex items-center gap-2 pr-3 py-1.5 bg-slate-50 border-y border-slate-200/80"
          >
            <label htmlFor={`move-${page.id}`} className="text-[11px] text-slate-500 shrink-0">
              Move to
            </label>
            <select
              id={`move-${page.id}`}
              value={page.folderId ?? ''}
              onChange={(event) => {
                onMovePage(page.id, event.target.value || null);
                setMovingPageId(null);
              }}
              className="flex-1 min-w-0 px-2 py-1 text-xs text-slate-900 bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-slate-900"
            >
              <option value="">No group (Root)</option>
              {flatFolderOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setMovingPageId(null)}
              className="text-[11px] text-slate-500 hover:text-slate-900 px-1"
            >
              Done
            </button>
          </div>
        )}
      </div>
    );
  };

  const renderFolderBranch = (folder: FolderNode, depth: number) => {
    if (matchingVisibility && !matchingVisibility.visibleFolderIds.has(folder.id)) {
      return null;
    }

    const isExpanded = Boolean(query) || expandedIds.has(folder.id);
    const isRenamingThis = renaming?.type === 'folder' && renaming.id === folder.id;
    const isConfirming = confirmDelete?.type === 'folder' && confirmDelete.id === folder.id;
    const isDropTarget = dropTargetId === folder.id;
    const itemCount = countFolderItems(library.folders, library.pages, folder.id);
    const childFolders = sortedFolders.filter((f) => f.parentId === folder.id);
    const childPages = sortedPages.filter((p) => p.folderId === folder.id);

    return (
      <div
        key={folder.id}
        onDragOver={(event) => handleDragOverTarget(event, folder.id)}
        onDragLeave={() => {
          if (dropTargetId === folder.id) setDropTargetId(null);
        }}
        onDrop={(event) => handleDropOnTarget(event, folder.id)}
      >
        <div
          draggable={!isRenamingThis}
          onDragStart={(event) => {
            event.stopPropagation();
            setDragItem({type: 'folder', id: folder.id});
          }}
          onDragEnd={() => {
            setDragItem(null);
            setDropTargetId(null);
          }}
          style={{paddingLeft: `${8 + depth * 18}px`}}
          className={`group/folder flex items-center justify-between gap-2 pr-2 py-1.5 transition-colors ${
            isDropTarget
              ? 'bg-slate-200/80 ring-1 ring-inset ring-slate-900'
              : selectedFolderId === folder.id
                ? 'bg-slate-100/90 hover:bg-slate-100'
                : 'hover:bg-slate-50'
          }`}
        >
          {isRenamingThis ? (
            <div className="flex items-center gap-1.5 flex-1 min-w-0 pl-1">
              <Folder className="w-4 h-4 text-slate-500 shrink-0" aria-hidden="true" />
              <input
                ref={renameInputRef}
                type="text"
                value={renaming.value}
                onChange={(event) => setRenaming({...renaming, value: event.target.value})}
                onKeyDown={handleRenameKeyDown}
                onBlur={commitRename}
                className="flex-1 min-w-0 px-2 py-0.5 text-xs text-slate-900 bg-white border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-slate-900"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => {
                setSelectedFolderId(folder.id);
                onToggleExpand(folder.id);
              }}
              onDoubleClick={() => setRenaming({type: 'folder', id: folder.id, value: folder.name})}
              className="flex items-center gap-1.5 flex-1 min-w-0 text-left focus-visible:outline-none focus-visible:underline"
            >
              {isExpanded ? (
                <ChevronDown className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" aria-hidden="true" />
              )}
              {isExpanded ? (
                <FolderOpen className="w-4 h-4 text-slate-700 shrink-0" aria-hidden="true" />
              ) : (
                <Folder className="w-4 h-4 text-slate-600 shrink-0" aria-hidden="true" />
              )}
              <span className="truncate text-[13px] font-semibold text-slate-900">
                {folder.name}
              </span>
              <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                {itemCount}
              </span>
            </button>
          )}

          {!isRenamingThis && isConfirming ? (
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  onDeleteFolder(folder.id);
                  if (selectedFolderId === folder.id) setSelectedFolderId(null);
                  setConfirmDelete(null);
                }}
                className="px-2 py-0.5 text-[11px] font-medium bg-red-600 text-white rounded hover:bg-red-700 whitespace-nowrap"
              >
                {itemCount > 0 ? `Delete (${itemCount})` : 'Delete'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(null)}
                className="px-1.5 py-0.5 text-[11px] text-slate-500 rounded hover:bg-slate-200"
              >
                No
              </button>
            </div>
          ) : (
            !isRenamingThis && (
              <div className="flex items-center gap-0.5 shrink-0 opacity-100 sm:opacity-0 sm:group-hover/folder:opacity-100 sm:focus-within:opacity-100 transition-opacity">
                <button
                  type="button"
                  onClick={() => openNewPageComposer(folder.id)}
                  title="Add page inside group"
                  aria-label={`Add page in ${folder.name}`}
                  className="p-1 text-slate-500 rounded hover:text-slate-900 hover:bg-slate-200/80"
                >
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    if (!expandedIds.has(folder.id)) onToggleExpand(folder.id);
                    startCreateFolder(folder.id);
                  }}
                  title="New subfolder"
                  aria-label={`New subfolder in ${folder.name}`}
                  className="p-1 text-slate-500 rounded hover:text-slate-900 hover:bg-slate-200/80"
                >
                  <FolderPlus className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setRenaming({type: 'folder', id: folder.id, value: folder.name})}
                  title="Rename group"
                  aria-label={`Rename ${folder.name}`}
                  className="p-1 text-slate-500 rounded hover:text-slate-900 hover:bg-slate-200/80"
                >
                  <Pencil className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onDuplicateFolder(folder.id);
                    flashNotice(`Replicated "${folder.name}"`);
                  }}
                  title="Replicate group & all sub-items"
                  aria-label={`Duplicate ${folder.name}`}
                  className="p-1 text-slate-500 rounded hover:text-slate-900 hover:bg-slate-200/80"
                >
                  <Copy className="w-3 h-3" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete({type: 'folder', id: folder.id})}
                  title="Delete group"
                  aria-label={`Delete ${folder.name}`}
                  className="p-1 text-slate-500 rounded hover:text-red-700 hover:bg-red-50"
                >
                  <Trash2 className="w-3 h-3" aria-hidden="true" />
                </button>
              </div>
            )
          )}
        </div>

        {isExpanded && (
          <div>
            {renderInlineCreateFolder(folder.id, depth + 1)}
            {childFolders.map((child) => renderFolderBranch(child, depth + 1))}
            {childPages.map((page) => renderPageRow(page, depth + 1))}
            {childFolders.length === 0 &&
              childPages.length === 0 &&
              creatingFolderParentId !== folder.id && (
                <div
                  style={{paddingLeft: `${28 + depth * 18}px`}}
                  className="py-1.5 pr-3 text-xs text-slate-400 flex items-center justify-between"
                >
                  <span>Empty group</span>
                  <button
                    type="button"
                    onClick={() => openNewPageComposer(folder.id)}
                    className="text-slate-600 hover:text-slate-900 font-medium hover:underline"
                  >
                    Add page
                  </button>
                </div>
              )}
          </div>
        )}
      </div>
    );
  };

  const rootFolders = sortedFolders.filter((f) => f.parentId === null);
  const rootPages = sortedPages.filter((p) => p.folderId === null);
  const hasAnyItems = library.folders.length > 0 || library.pages.length > 0;
  const recentPages = [...library.pages].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 3);
  const existingGroupNames = new Set(library.folders.map((f) => f.name.toLowerCase()));
  const matchedExistingSuggested = suggestedGroup
    ? library.folders.find((f) => f.name.toLowerCase() === suggestedGroup.toLowerCase())
    : undefined;

  return (
    <div className="fixed inset-0 z-50 flex" role="dialog" aria-modal="true" aria-label="HTML Library">
      <div
        className="fixed inset-0 bg-slate-950/35 backdrop-blur-[1px]"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside className="relative z-10 flex flex-col w-full max-w-[460px] h-full bg-white text-slate-900 shadow-2xl border-r border-slate-200">
        <input
          ref={importInputRef}
          type="file"
          multiple
          accept=".html,.htm,.svg,.mmd,.mermaid,.asy,.tex,.tikz,.latex,.puml,.plantuml,.pu,.iuml,.py,.lesson,.txt,.json,text/html,text/plain,application/json"
          className="hidden"
          onChange={async (event) => {
            const files = event.target.files;
            if (files && files.length > 0) {
              const summary = await onImportFiles(files, selectedFolderId);
              flashNotice(summary);
            }
            event.target.value = '';
          }}
        />

        {/* Header */}
        <div className="flex items-center justify-between gap-3 px-4 py-3.5 border-b border-slate-200 shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-slate-900 tracking-tight truncate">
              {view === 'new-page' ? `Add ${getKindLabel(draftKind)}` : 'Library'}
            </h2>
            <p className="text-[11px] text-slate-500 font-mono tabular-nums">
              {library.folders.length} {library.folders.length === 1 ? 'group' : 'groups'}
              <span aria-hidden="true"> · </span>
              {library.pages.length} {library.pages.length === 1 ? 'page' : 'pages'}
              <span aria-hidden="true"> · </span>
              <span className="font-sans">Stored offline</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close library"
            className="inline-flex items-center justify-center p-1.5 text-slate-500 rounded-md hover:bg-slate-100 hover:text-slate-900 transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-slate-900"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {view === 'new-page' ? (
          <div className="flex flex-col flex-1 min-h-0">
            <div className="flex items-center justify-between px-4 py-2 border-b border-slate-200 bg-slate-50 shrink-0">
              <button
                type="button"
                onClick={() => setView('tree')}
                className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900"
              >
                <ArrowLeft className="w-3.5 h-3.5" aria-hidden="true" />
                Back to folders
              </button>
              <button
                type="button"
                onClick={handleDraftClipboardBtn}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100"
              >
                <ClipboardPaste className="w-3.5 h-3.5" aria-hidden="true" />
                Paste
              </button>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
              <div>
                <span className="block text-xs font-medium text-slate-700 mb-1.5">Type</span>
                <div
                  role="group"
                  aria-label="Page type"
                  className="inline-flex flex-wrap items-center p-0.5 rounded-md border border-slate-200 bg-slate-100"
                >
                  {(
                    [
                      {id: 'html', label: 'HTML'},
                      {id: 'mermaid', label: 'Mermaid'},
                      {id: 'asy', label: 'Asymptote'},
                      {id: 'tikz', label: 'TikZ / CircuiTikZ'},
                      {id: 'plantuml', label: 'PlantUML'},
                      {id: 'diagrams', label: 'Diagrams (Py)'},
                      {id: 'lesson', label: 'Lesson + Voice'},
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setDraftKind(opt.id);
                        if (draftHtml.trim() && !draftNameTouched) {
                          const auto = autoNameFromContent(draftHtml, opt.id);
                          setDraftName(auto.pageName);
                          setSuggestedGroup(auto.groupName);
                        }
                      }}
                      aria-pressed={draftKind === opt.id}
                      className={`px-2.5 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                        draftKind === opt.id
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-500 hover:text-slate-900'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label htmlFor="new-page-name" className="text-xs font-medium text-slate-700">
                    Page label
                  </label>
                  {draftHtml.trim() && (
                    <button
                      type="button"
                      onClick={() => {
                        const auto = autoNameFromContent(draftHtml, draftKind);
                        setDraftName(auto.pageName);
                        setDraftNameTouched(false);
                        setSuggestedGroup(auto.groupName);
                      }}
                      className="text-[11px] font-medium text-slate-500 hover:text-slate-900 hover:underline"
                    >
                      Auto-name from content
                    </button>
                  )}
                </div>
                <input
                  id="new-page-name"
                  type="text"
                  value={draftName}
                  onChange={(event) => {
                    setDraftName(event.target.value);
                    setDraftNameTouched(true);
                  }}
                  placeholder="Auto-assigned when you paste code"
                  className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                />
              </div>

              <div>
                <label htmlFor="new-page-group" className="block text-xs font-medium text-slate-700 mb-1">
                  Group (folder)
                </label>
                <select
                  id="new-page-group"
                  value={draftFolderSelection}
                  onChange={(event) => setDraftFolderSelection(event.target.value)}
                  className="w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                >
                  <option value="">No group (Root)</option>
                  {flatFolderOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                  <option value={NEW_GROUP_SENTINEL}>+ Create new group…</option>
                </select>

                {draftFolderSelection === NEW_GROUP_SENTINEL && (
                  <input
                    type="text"
                    value={draftNewGroup}
                    onChange={(event) => setDraftNewGroup(event.target.value)}
                    placeholder="Enter new group name"
                    className="mt-2 w-full px-3 py-2 text-sm text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                  />
                )}

                {suggestedGroup && (
                  <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-slate-500">
                    <span className="truncate">
                      Detected group: <strong className="font-medium text-slate-700">{suggestedGroup}</strong>
                    </span>
                    {matchedExistingSuggested ? (
                      <button
                        type="button"
                        onClick={() => setDraftFolderSelection(matchedExistingSuggested.id)}
                        className="text-slate-800 font-medium hover:underline whitespace-nowrap shrink-0"
                      >
                        Use existing
                      </button>
                    ) : !existingGroupNames.has(suggestedGroup.toLowerCase()) ? (
                      <button
                        type="button"
                        onClick={() => {
                          setDraftFolderSelection(NEW_GROUP_SENTINEL);
                          setDraftNewGroup(suggestedGroup);
                        }}
                        className="text-slate-800 font-medium hover:underline whitespace-nowrap shrink-0"
                      >
                        Create group
                      </button>
                    ) : null}
                  </div>
                )}
              </div>

              <div className="flex flex-col">
                <label htmlFor="new-page-html" className="text-xs font-medium text-slate-700 mb-1">
                  {getKindLabel(draftKind)} source
                </label>
                <textarea
                  id="new-page-html"
                  value={draftHtml}
                  onChange={(event) => handleDraftHtmlChange(event.target.value)}
                  onPaste={handleDraftPaste}
                  spellCheck={false}
                  rows={12}
                  placeholder="Paste HTML, Mermaid, Asymptote (.asy), TikZ/CircuiTikZ, PlantUML/nwdiag, or Python diagrams code…"
                  className="w-full min-h-[240px] resize-y p-3 font-mono text-xs leading-5 text-slate-900 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:bg-white focus:ring-2 focus:ring-slate-900"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 px-4 py-3 border-t border-slate-200 bg-slate-50 shrink-0">
              <button
                type="button"
                onClick={() => setView('tree')}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSubmitNewPage}
                disabled={!draftHtml.trim()}
                className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Save & open
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Search & Actions */}
            <div className="px-3 py-2.5 border-b border-slate-200 space-y-2 shrink-0 bg-slate-50/70">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-slate-400"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Filter groups and pages…"
                  aria-label="Filter groups and pages"
                  className="w-full pl-8 pr-3 py-1.5 text-xs text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:ring-2 focus:ring-slate-900"
                />
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => startCreateFolder(null)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap shrink-0"
                >
                  <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
                  New group
                </button>
                <button
                  type="button"
                  onClick={() => openNewPageComposer(selectedFolderId)}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap shrink-0"
                >
                  <FilePlus2 className="w-3.5 h-3.5" aria-hidden="true" />
                  New page
                </button>
                <button
                  type="button"
                  onClick={() => importInputRef.current?.click()}
                  title="Import one or more .html files (auto-named) or a .json backup"
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100 whitespace-nowrap shrink-0 ml-auto"
                >
                  <Upload className="w-3.5 h-3.5" aria-hidden="true" />
                  Import
                </button>
              </div>

              {notice && (
                <p className="text-[11px] text-slate-700 font-medium px-0.5">{notice}</p>
              )}
            </div>

            {/* Folder Tree */}
            <div
              onDragOver={(event) => handleDragOverTarget(event, 'root')}
              onDragLeave={() => {
                if (dropTargetId === 'root') setDropTargetId(null);
              }}
              onDrop={(event) => handleDropOnTarget(event, null)}
              className={`flex-1 min-h-0 overflow-y-auto py-1.5 ${
                dropTargetId === 'root' ? 'bg-slate-50 ring-1 ring-inset ring-slate-400' : ''
              }`}
            >
              {renderInlineCreateFolder(null, 0)}

              {!hasAnyItems && creatingFolderParentId === undefined ? (
                <div className="px-6 py-12 text-center">
                  <FolderOpen className="w-8 h-8 text-slate-300 mx-auto mb-3" aria-hidden="true" />
                  <h3 className="text-sm font-semibold text-slate-900">No groups or pages yet</h3>
                  <p className="mt-1 text-xs text-slate-500 max-w-[260px] mx-auto leading-relaxed">
                    Organize HTML pages into groups and subfolders. Pages are auto-named from their content and kept offline in this browser.
                  </p>
                  <div className="mt-4 flex items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => openNewPageComposer(null)}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800"
                    >
                      Add first page
                    </button>
                    <button
                      type="button"
                      onClick={() => startCreateFolder(null)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-100"
                    >
                      New group
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {rootFolders.map((folder) => renderFolderBranch(folder, 0))}
                  {rootPages.length > 0 && rootFolders.length > 0 && (
                    <div className="mt-2 pt-2 border-t border-slate-100">
                      <p className="px-3 pb-1 text-[11px] font-medium text-slate-400">
                        Ungrouped pages
                      </p>
                    </div>
                  )}
                  {rootPages.map((page) => renderPageRow(page, 0))}

                  {query &&
                    matchingVisibility &&
                    matchingVisibility.visibleFolderIds.size === 0 &&
                    matchingVisibility.visiblePageIds.size === 0 && (
                      <p className="px-4 py-8 text-center text-xs text-slate-500">
                        No matches for &ldquo;{search}&rdquo;.
                      </p>
                    )}

                  {!query && recentPages.length > 0 && library.pages.length > 3 && (
                    <div className="mt-4 pt-3 border-t border-slate-200/80">
                      <p className="px-3 pb-1 text-[11px] font-medium text-slate-400">
                        Recently edited
                      </p>
                      {recentPages.map((page) => (
                        <button
                          key={`recent-${page.id}`}
                          type="button"
                          onClick={() => {
                            onOpenPage(page);
                            onClose();
                          }}
                          className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-xs text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                        >
                          <span className="truncate">{page.name}</span>
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 shrink-0">
                            {formatRelativeDate(page.updatedAt)}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-t border-slate-200 bg-slate-50 shrink-0 text-xs">
              <span className="text-[11px] text-slate-500 truncate">
                Drag items onto groups to organize
              </span>
              <button
                type="button"
                onClick={onExportBackup}
                disabled={!hasAnyItems}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
              >
                <Download className="w-3.5 h-3.5" aria-hidden="true" />
                Export backup
              </button>
            </div>
          </>
        )}
      </aside>
    </div>
  );
}

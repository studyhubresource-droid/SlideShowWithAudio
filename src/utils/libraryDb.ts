import type {FolderNode, LibraryData, PageNode} from '../types/library';
import {autoNameFromHtml} from './autoName';
import {loadSavedHtml, normalizePageKind} from './html';

const DB_NAME = 'html-canvas-library';
const DB_VERSION = 1;
const STORE_FOLDERS = 'folders';
const STORE_PAGES = 'pages';

const FALLBACK_KEY = 'html-canvas:library-fallback';
const ACTIVE_PAGE_KEY = 'html-canvas:active-page-id';
const EXPANDED_FOLDERS_KEY = 'html-canvas:expanded-folders';
const MIGRATION_KEY = 'html-canvas:migrated-v1';

export function createId(prefix: 'fld' | 'pg'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_FOLDERS)) {
        db.createObjectStore(STORE_FOLDERS, {keyPath: 'id'});
      }
      if (!db.objectStoreNames.contains(STORE_PAGES)) {
        db.createObjectStore(STORE_PAGES, {keyPath: 'id'});
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

function readAllFromStore<T>(db: IDBDatabase, storeName: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const req = store.getAll();
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(req.error ?? new Error(`Failed reading ${storeName}`));
  });
}

function writeLibraryToDb(db: IDBDatabase, data: LibraryData): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_FOLDERS, STORE_PAGES], 'readwrite');
    const folderStore = tx.objectStore(STORE_FOLDERS);
    const pageStore = tx.objectStore(STORE_PAGES);

    folderStore.clear();
    pageStore.clear();

    for (const folder of data.folders) {
      folderStore.put(folder);
    }
    for (const page of data.pages) {
      pageStore.put(page);
    }

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed saving library'));
    tx.onabort = () => reject(tx.error ?? new Error('Transaction aborted'));
  });
}

function loadFallback(): LibraryData {
  try {
    const raw = window.localStorage.getItem(FALLBACK_KEY);
    if (!raw) return {folders: [], pages: []};
    const parsed = JSON.parse(raw) as unknown;
    return sanitizeImportedLibrary(parsed) ?? {folders: [], pages: []};
  } catch {
    return {folders: [], pages: []};
  }
}

function saveFallback(data: LibraryData): void {
  try {
    window.localStorage.setItem(FALLBACK_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage quota errors in fallback mode
  }
}

export async function loadLibrary(): Promise<LibraryData> {
  let data: LibraryData = {folders: [], pages: []};

  try {
    const db = await openDatabase();
    const [folders, pages] = await Promise.all([
      readAllFromStore<FolderNode>(db, STORE_FOLDERS),
      readAllFromStore<PageNode>(db, STORE_PAGES),
    ]);
    db.close();
    data = {folders, pages};
  } catch {
    data = loadFallback();
  }

  // One-time seamless migration of any legacy single-page HTML stored before folders existed.
  try {
    const alreadyMigrated = window.localStorage.getItem(MIGRATION_KEY) === '1';
    if (!alreadyMigrated) {
      const legacyHtml = loadSavedHtml();
      if (data.pages.length === 0 && legacyHtml.trim().length > 0) {
        const suggestion = autoNameFromHtml(legacyHtml);
        const now = Date.now();
        let folderId: string | null = null;
        if (suggestion.groupName) {
          const folder: FolderNode = {
            id: createId('fld'),
            name: suggestion.groupName,
            parentId: null,
            createdAt: now,
            updatedAt: now,
          };
          data.folders.push(folder);
          folderId = folder.id;
        }
        const page: PageNode = {
          id: createId('pg'),
          name: suggestion.pageName,
          folderId,
          html: legacyHtml,
          createdAt: now,
          updatedAt: now,
        };
        data.pages.push(page);
        await saveLibrary(data);
        saveActivePageId(page.id);
      }
      window.localStorage.setItem(MIGRATION_KEY, '1');
    }
  } catch {
    // Ignore localStorage access errors
  }

  return data;
}

export async function saveLibrary(data: LibraryData): Promise<void> {
  try {
    const db = await openDatabase();
    await writeLibraryToDb(db, data);
    db.close();
  } catch {
    saveFallback(data);
  }
}

export function loadActivePageId(): string | null {
  try {
    return window.localStorage.getItem(ACTIVE_PAGE_KEY);
  } catch {
    return null;
  }
}

export function saveActivePageId(id: string | null): void {
  try {
    if (!id) {
      window.localStorage.removeItem(ACTIVE_PAGE_KEY);
    } else {
      window.localStorage.setItem(ACTIVE_PAGE_KEY, id);
    }
  } catch {
    // Ignore
  }
}

export function loadExpandedFolders(): Set<string> {
  try {
    const raw = window.localStorage.getItem(EXPANDED_FOLDERS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((item): item is string => typeof item === 'string'));
    }
  } catch {
    // Ignore
  }
  return new Set();
}

export function saveExpandedFolders(ids: Set<string>): void {
  try {
    window.localStorage.setItem(EXPANDED_FOLDERS_KEY, JSON.stringify(Array.from(ids)));
  } catch {
    // Ignore
  }
}

export function getDescendantFolderIds(folders: FolderNode[], rootId: string): Set<string> {
  const result = new Set<string>([rootId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const folder of folders) {
      if (folder.parentId && result.has(folder.parentId) && !result.has(folder.id)) {
        result.add(folder.id);
        changed = true;
      }
    }
  }
  return result;
}

export function getFolderPath(folders: FolderNode[], folderId: string | null): FolderNode[] {
  if (!folderId) return [];
  const byId = new Map<string, FolderNode>(folders.map((f) => [f.id, f]));
  const chain: FolderNode[] = [];
  const visited = new Set<string>();
  let current: FolderNode | undefined = byId.get(folderId);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    chain.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return chain;
}

export function countFolderItems(
  folders: FolderNode[],
  pages: PageNode[],
  folderId: string
): number {
  const scope = getDescendantFolderIds(folders, folderId);
  let total = 0;
  for (const page of pages) {
    if (page.folderId && scope.has(page.folderId)) total += 1;
  }
  return total;
}

export function duplicateFolderSubtree(
  data: LibraryData,
  sourceFolderId: string
): {next: LibraryData; clonedFolderId: string | null; clonedIds: string[]} {
  const source = data.folders.find((f) => f.id === sourceFolderId);
  if (!source) return {next: data, clonedFolderId: null, clonedIds: []};

  const scope = getDescendantFolderIds(data.folders, sourceFolderId);
  const idMap = new Map<string, string>();
  const now = Date.now();
  const clonedIds: string[] = [];

  for (const oldId of scope) {
    const newId = createId('fld');
    idMap.set(oldId, newId);
    clonedIds.push(newId);
  }

  const existingSiblingNames = new Set(
    data.folders
      .filter((f) => f.parentId === source.parentId)
      .map((f) => f.name.toLowerCase())
  );
  let copyName = `${source.name} Copy`;
  let counter = 2;
  while (existingSiblingNames.has(copyName.toLowerCase())) {
    copyName = `${source.name} Copy ${counter}`;
    counter += 1;
  }

  const newFolders: FolderNode[] = data.folders
    .filter((f) => scope.has(f.id))
    .map((f) => ({
      id: idMap.get(f.id)!,
      name: f.id === sourceFolderId ? copyName : f.name,
      parentId: f.id === sourceFolderId ? source.parentId : idMap.get(f.parentId!) ?? null,
      createdAt: now,
      updatedAt: now,
    }));

  const newPages: PageNode[] = data.pages
    .filter((p) => p.folderId && scope.has(p.folderId))
    .map((p) => ({
      id: createId('pg'),
      name: p.name,
      kind: normalizePageKind(p.kind),
      folderId: p.folderId ? idMap.get(p.folderId) ?? null : null,
      html: p.html,
      createdAt: now,
      updatedAt: now,
    }));

  return {
    next: {
      folders: [...data.folders, ...newFolders],
      pages: [...data.pages, ...newPages],
    },
    clonedFolderId: idMap.get(sourceFolderId) ?? null,
    clonedIds,
  };
}

export function formatRelativeDate(timestamp: number): string {
  const diff = Date.now() - timestamp;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

export function exportLibraryJson(data: LibraryData): void {
  const payload = {
    version: 1,
    exportedAt: new Date().toISOString(),
    folders: data.folders,
    pages: data.pages,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8',
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `html-canvas-library-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function sanitizeImportedLibrary(raw: unknown): LibraryData | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (!Array.isArray(record.folders) || !Array.isArray(record.pages)) return null;

  const validFolderIds = new Set<string>();
  const folders: FolderNode[] = [];
  const now = Date.now();

  for (const item of record.folders) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    if (typeof f.id !== 'string' || typeof f.name !== 'string') continue;
    const name = f.name.trim().slice(0, 80);
    if (!name || validFolderIds.has(f.id)) continue;
    validFolderIds.add(f.id);
    folders.push({
      id: f.id,
      name,
      parentId: typeof f.parentId === 'string' ? f.parentId : null,
      createdAt: typeof f.createdAt === 'number' && Number.isFinite(f.createdAt) ? f.createdAt : now,
      updatedAt: typeof f.updatedAt === 'number' && Number.isFinite(f.updatedAt) ? f.updatedAt : now,
    });
  }

  // Ensure parent references exist and contain no cycles
  for (const folder of folders) {
    if (folder.parentId && (!validFolderIds.has(folder.parentId) || folder.parentId === folder.id)) {
      folder.parentId = null;
    }
  }

  const seenPages = new Set<string>();
  const pages: PageNode[] = [];
  for (const item of record.pages) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Record<string, unknown>;
    if (typeof p.id !== 'string' || typeof p.name !== 'string' || typeof p.html !== 'string') {
      continue;
    }
    const name = p.name.trim().slice(0, 100) || 'Untitled Page';
    if (seenPages.has(p.id)) continue;
    seenPages.add(p.id);
    const folderId =
      typeof p.folderId === 'string' && validFolderIds.has(p.folderId) ? p.folderId : null;
    pages.push({
      id: p.id,
      name,
      kind: normalizePageKind(p.kind),
      folderId,
      html: p.html,
      createdAt: typeof p.createdAt === 'number' && Number.isFinite(p.createdAt) ? p.createdAt : now,
      updatedAt: typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : now,
    });
  }

  return {folders, pages};
}

/**
 * Merges an imported backup into the existing library using freshly generated IDs
 * so existing folders and pages are never overwritten.
 */
export function mergeImportedLibrary(
  existing: LibraryData,
  imported: LibraryData
): {next: LibraryData; importedFolderCount: number; importedPageCount: number} {
  const folderIdMap = new Map<string, string>();
  for (const folder of imported.folders) {
    folderIdMap.set(folder.id, createId('fld'));
  }

  const newFolders: FolderNode[] = imported.folders.map((folder) => ({
    ...folder,
    id: folderIdMap.get(folder.id)!,
    parentId: folder.parentId ? folderIdMap.get(folder.parentId) ?? null : null,
  }));

  const pageIdMap = new Map<string, string>();
  for (const page of imported.pages) {
    pageIdMap.set(page.id, createId('pg'));
  }

  const rewriteSlideIds = (content: string): string =>
    content.replace(
      /^(@(?:folder-slides|slides|use|include)\s*[:=]\s*)([^\n]+)$/gim,
      (_, prefix: string, list: string) => {
        const remapped = list
          .split(/([,;]+)/)
          .map((part) => {
            const trimmed = part.trim();
            const mapped = pageIdMap.get(trimmed);
            return mapped ? part.replace(trimmed, mapped) : part;
          })
          .join('');
        return `${prefix}${remapped}`;
      }
    );

  const newPages: PageNode[] = imported.pages.map((page) => ({
    ...page,
    id: pageIdMap.get(page.id)!,
    folderId: page.folderId ? folderIdMap.get(page.folderId) ?? null : null,
    html:
      page.kind === 'lesson' || /<<<VOICEOVER>>>/i.test(page.html)
        ? rewriteSlideIds(page.html)
        : page.html,
  }));

  return {
    next: {
      folders: [...existing.folders, ...newFolders],
      pages: [...existing.pages, ...newPages],
    },
    importedFolderCount: newFolders.length,
    importedPageCount: newPages.length,
  };
}

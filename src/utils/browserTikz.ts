// Browser-native WebAssembly TikZ / CircuiTikZ compiler bridge with:
// - Parallel Worker Pool (1-2 dedicated workers, lazy 2nd worker on demand)
// - Priority queue ('high' interactive clicks jump ahead of 'low' background preloads)
// - AbortSignal cancellation for queued clicks (instant slide switching without queue clogs)
// - Persistent IndexedDB LRU cache so previously viewed or preloaded diagrams open in <5 ms
// - Dynamic timeout that starts when compilation begins and refreshes on progress heartbeats

const ALLOWED_PACKAGES = new Set([
  'circuitikz',
  'tikz-cd',
  'pgfplots',
  'chemfig',
  'array',
  'amsmath',
  'amstext',
  'amsfonts',
  'amssymb',
  'tikz-3dplot',
  'siunitx',
  'mathtools',
  'booktabs',
  'xcolor',
]);

const DISALLOWED_TEX_PATTERNS: Array<{pattern: RegExp; reason: string}> = [
  {pattern: /\\write\s*18\b/i, reason: 'Shell escape commands (\\write18) are not permitted.'},
  {pattern: /\\immediate\s*\\write\b/i, reason: 'File write commands are not permitted.'},
  {pattern: /\\open(?:in|out)\b/i, reason: 'File stream commands are not permitted.'},
  {
    pattern: /\\(?:input|include)\s*\{/i,
    reason: 'External file includes (\\input/\\include) are not supported.',
  },
  {pattern: /\\read\s*\d/i, reason: 'External file reads are not permitted.'},
  {
    pattern: /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bshellesc\b/i,
    reason: 'The shellesc package is not permitted.',
  },
];

export const MAX_TIKZ_SOURCE_LENGTH = 600_000;
const MAX_MEMORY_CACHE_ENTRIES = 80;
const MAX_IDB_CACHE_ENTRIES = 200;
const BASE_COMPILE_TIMEOUT_MS = 90_000;
const MAX_COMPILE_TIMEOUT_MS = 240_000;

const IDB_NAME = 'html-canvas-tikz-cache-v1';
const IDB_STORE = 'tikz_svgs';
const CACHE_SCHEMA_VERSION = 'v2-worker-outlined';

interface NormalizedTikzInput {
  body: string;
  texPackages: Record<string, string>;
  tikzLibraries: string;
  addToPreamble: string;
  warnings: string[];
}

type WorkerResponse =
  | {type: 'progress'; id: number; message: string}
  | {type: 'result'; id: number; svg: string}
  | {type: 'error'; id: number; error: string};

export interface BrowserTikzResult {
  svg: string;
  warnings: string[];
}

export interface BrowserTikzOptions {
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  priority?: 'high' | 'low';
  fontBaseUrl?: string;
  texBaseUrl?: string;
}

interface StoredCacheRecord {
  key: string;
  svg: string;
  warnings: string[];
  updatedAt: number;
}

interface PoolTask {
  id: number;
  cacheKey: string;
  fullInput: string;
  warnings: string[];
  texBaseUrl: string;
  fontBaseUrl: string;
  priority: 'high' | 'low';
  timeoutMs: number;
  listeners: Set<{
    resolve: (res: BrowserTikzResult) => void;
    reject: (err: Error) => void;
    onProgress?: (message: string) => void;
    signal?: AbortSignal;
    abortHandler?: () => void;
  }>;
  lastProgressMessage?: string;
  running: boolean;
}

interface WorkerSlot {
  index: number;
  worker: Worker | null;
  busyTask: PoolTask | null;
  timeoutId: number | null;
}

const memorySvgCache = new Map<string, BrowserTikzResult>();
const inFlightByKey = new Map<string, PoolTask>();
const pendingQueue: PoolTask[] = [];
const maxWorkers =
  typeof navigator !== 'undefined' && (navigator.hardwareConcurrency ?? 2) >= 4 ? 2 : 1;
const workerSlots: WorkerSlot[] = Array.from({length: maxWorkers}, (_, index) => ({
  index,
  worker: null,
  busyTask: null,
  timeoutId: null,
}));

let nextJobId = 1;
let idbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;

// Warm prefetch TeX assets in background immediately so first render is instant.
if (typeof window !== 'undefined') {
  window.setTimeout(() => {
    try {
      const base = new URL('vendor/tikz-tex/', document.baseURI).href;
      void fetch(`${base}core.dump.gz`).catch(() => {});
      void fetch(`${base}tex_files.tar.gz`).catch(() => {});
    } catch {
      // Ignore prefetch network errors
    }
  }, 1000);
}

function fastHashHex(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function unwrapCodeFence(raw: string): string {
  const match = raw.match(/^\s*```[a-z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (match && match[1] !== undefined) {
    return match[1];
  }
  return raw;
}

function normalizeTikzSource(rawSource: string): NormalizedTikzInput {
  const source = unwrapCodeFence(rawSource).replace(/^\uFEFF/, '').trim();
  const warnings: string[] = [];
  const texPackages: Record<string, string> = {};
  const tikzLibs = new Set<string>();
  const preambleLines: string[] = [];

  source.replace(
    /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/gi,
    (_full, opts: string | undefined, pkgList: string) => {
      const optionStr = (opts ?? '').trim();
      for (const rawPkg of pkgList.split(',')) {
        const pkg = rawPkg.trim();
        if (!pkg || pkg === 'tikz' || pkg === 'pgf') continue;
        if (ALLOWED_PACKAGES.has(pkg)) {
          if (!(pkg in texPackages)) {
            texPackages[pkg] = optionStr;
          }
        } else {
          warnings.push(`Skipped unavailable package: ${pkg}`);
        }
      }
      return '';
    }
  );

  source.replace(/\\usetikzlibrary\s*\{([^}]*)\}/gi, (_full, list: string) => {
    for (const lib of list.split(',')) {
      const cleaned = lib.trim();
      if (cleaned) tikzLibs.add(cleaned);
    }
    return '';
  });

  const bodyLines = source.split(/\r?\n/).filter((line) => {
    const trimmed = line.trim();
    if (/^\\documentclass\b/i.test(trimmed)) return false;
    if (/^\\begin\s*\{document\}/i.test(trimmed)) return false;
    if (/^\\end\s*\{document\}/i.test(trimmed)) return false;
    if (/^\\usepackage\b/i.test(trimmed)) return false;
    if (/^\\usetikzlibrary\b/i.test(trimmed)) return false;
    return true;
  });

  let rawBody = bodyLines.join('\n').trim();

  if (/\\begin\s*\{circuitikz\}/i.test(rawBody) || /\\ctikzset\b/i.test(rawBody)) {
    if (!('circuitikz' in texPackages)) {
      texPackages.circuitikz = '';
    }
  }
  if (/\\begin\s*\{(?:axis|semilogxaxis|semilogyaxis|loglogaxis|polaraxis)\}/i.test(rawBody)) {
    if (!('pgfplots' in texPackages)) {
      texPackages.pgfplots = '';
    }
  }
  if (/\\begin\s*\{tikzcd\}/i.test(rawBody)) {
    if (!('tikz-cd' in texPackages)) {
      texPackages['tikz-cd'] = '';
    }
  }
  if (/\\chemfig\b/i.test(rawBody)) {
    if (!('chemfig' in texPackages)) {
      texPackages.chemfig = '';
    }
  }
  if (/\\(?:mathbb|mathcal|mathfrak|mathscr|operatorname|text|dfrac|tfrac|align)\b/.test(rawBody)) {
    if (!('amsmath' in texPackages)) texPackages.amsmath = '';
    if (!('amssymb' in texPackages)) texPackages.amssymb = '';
  }

  rawBody = rawBody.replace(/\\pagestyle\s*\{[^}]*\}/gi, '');

  const hasPictureEnv = /\\begin\s*\{(?:tikzpicture|circuitikz|tikzcd|chemfig|pgfpicture)\}/i.test(
    rawBody
  );
  if (!hasPictureEnv && /\\(?:draw|fill|filldraw|path|node|coordinate|plot|shade)\b/.test(rawBody)) {
    rawBody = `\\begin{tikzpicture}\n${rawBody}\n\\end{tikzpicture}`;
  }

  const body = `\\begin{document}\n${rawBody}\n\\end{document}`;

  return {
    body,
    texPackages,
    tikzLibraries: Array.from(tikzLibs).join(','),
    addToPreamble: preambleLines.join('\n'),
    warnings,
  };
}

function getTexPreamble(normalized: NormalizedTikzInput): string {
  const packagesStr = Object.entries(normalized.texPackages).reduce(
    (acc, [pkg, opts]) => `${acc}\\usepackage${opts ? `[${opts}]` : ''}{${pkg}}`,
    ''
  );
  const libsStr = normalized.tikzLibraries ? `\\usetikzlibrary{${normalized.tikzLibraries}}` : '';
  const extraStr = normalized.addToPreamble || '';
  return `${packagesStr}${libsStr}${extraStr}\n`;
}

function buildCanonicalCompileData(rawSource: string): {
  fullInput: string;
  cacheKey: string;
  warnings: string[];
} {
  const normalized = normalizeTikzSource(rawSource);
  const fullInput = getTexPreamble(normalized) + normalized.body;
  const cacheKey = `${CACHE_SCHEMA_VERSION}:${fastHashHex(fullInput)}:${fullInput.length}`;
  return {fullInput, cacheKey, warnings: normalized.warnings};
}

function getDefaultTexBaseUrl(): string {
  return new URL('vendor/tikz-tex/', document.baseURI).href;
}

function getDefaultFontBaseUrl(): string {
  return new URL('vendor/tikz-fonts/bakoma/ttf/', document.baseURI).href;
}

function openTikzCacheDb(): Promise<IDBDatabase | null> {
  if (idbDisabled || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (idbPromise) return idbPromise;

  idbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = indexedDB.open(IDB_NAME, 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          const store = db.createObjectStore(IDB_STORE, {keyPath: 'key'});
          store.createIndex('updatedAt', 'updatedAt', {unique: false});
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => {
        idbDisabled = true;
        resolve(null);
      };
    } catch {
      idbDisabled = true;
      resolve(null);
    }
  });

  return idbPromise;
}

function setMemoryCachedResult(key: string, value: BrowserTikzResult): void {
  if (memorySvgCache.has(key)) {
    memorySvgCache.delete(key);
  }
  memorySvgCache.set(key, value);
  if (memorySvgCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memorySvgCache.keys().next().value;
    if (oldestKey) memorySvgCache.delete(oldestKey);
  }
}

async function readFromIdb(key: string): Promise<BrowserTikzResult | null> {
  const db = await openTikzCacheDb();
  if (!db) return null;
  return new Promise<BrowserTikzResult | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const record = req.result as StoredCacheRecord | undefined;
        if (record && typeof record.svg === 'string' && record.svg.includes('<svg')) {
          resolve({
            svg: record.svg,
            warnings: Array.isArray(record.warnings) ? record.warnings : [],
          });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeToIdb(key: string, value: BrowserTikzResult): Promise<void> {
  const db = await openTikzCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    const record: StoredCacheRecord = {
      key,
      svg: value.svg,
      warnings: value.warnings,
      updatedAt: Date.now(),
    };
    store.put(record);
    const countReq = store.count();
    countReq.onsuccess = () => {
      const excess = countReq.result - MAX_IDB_CACHE_ENTRIES;
      if (excess <= 0) return;
      const idx = store.index('updatedAt');
      let deleted = 0;
      idx.openCursor().onsuccess = (evt) => {
        const cursor = (evt.target as IDBRequest<IDBCursorWithValue | null>).result;
        if (!cursor || deleted >= excess) return;
        cursor.delete();
        deleted += 1;
        cursor.continue();
      };
    };
  } catch {
    // Ignore IDB quota/write errors silently
  }
}

function getCacheKeyForRawSource(rawSource: string): string {
  return buildCanonicalCompileData(rawSource).cacheKey;
}

export function getMemoryCachedTikz(rawSource: string): BrowserTikzResult | null {
  if (!rawSource.trim()) return null;
  return memorySvgCache.get(getCacheKeyForRawSource(rawSource)) ?? null;
}

export async function getCachedTikz(rawSource: string): Promise<BrowserTikzResult | null> {
  if (!rawSource.trim()) return null;
  const key = getCacheKeyForRawSource(rawSource);
  const memHit = memorySvgCache.get(key);
  if (memHit) return memHit;
  const idbHit = await readFromIdb(key);
  if (idbHit) {
    setMemoryCachedResult(key, idbHit);
  }
  return idbHit;
}

export function cacheCompiledTikz(rawSource: string, result: BrowserTikzResult): void {
  if (!rawSource.trim() || !result.svg) return;
  const key = getCacheKeyForRawSource(rawSource);
  setMemoryCachedResult(key, result);
  void writeToIdb(key, result);
}

function cleanupTaskListeners(task: PoolTask): void {
  for (const listener of task.listeners) {
    if (listener.signal && listener.abortHandler) {
      listener.signal.removeEventListener('abort', listener.abortHandler);
    }
  }
}

function clearSlotTimer(slot: WorkerSlot): void {
  if (slot.timeoutId !== null) {
    window.clearTimeout(slot.timeoutId);
    slot.timeoutId = null;
  }
}

function armSlotTimer(slot: WorkerSlot, task: PoolTask): void {
  clearSlotTimer(slot);
  slot.timeoutId = window.setTimeout(() => {
    if (slot.busyTask !== task) return;
    terminateSlot(
      slot,
      `TikZ compilation timed out after ${Math.round(task.timeoutMs / 1000)} seconds. Check for syntax errors or infinite LaTeX loops.`
    );
    pumpQueue();
  }, task.timeoutMs);
}

function terminateSlot(slot: WorkerSlot, reason: string): void {
  clearSlotTimer(slot);
  if (slot.worker) {
    try {
      slot.worker.terminate();
    } catch {
      // Ignore terminate errors
    }
    slot.worker = null;
  }
  const activeTask = slot.busyTask;
  slot.busyTask = null;
  if (activeTask) {
    inFlightByKey.delete(activeTask.cacheKey);
    cleanupTaskListeners(activeTask);
    const err = new Error(reason);
    for (const listener of activeTask.listeners) {
      listener.reject(err);
    }
  }
}

function ensureSlotWorker(slot: WorkerSlot): Worker {
  if (slot.worker) return slot.worker;
  if (typeof Worker === 'undefined') {
    throw new Error('This browser does not support Web Workers for in-browser TeX compilation.');
  }
  const worker = new Worker(new URL('./tikz.worker.ts', import.meta.url), {type: 'module'});
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const task = slot.busyTask;
    if (!task || task.id !== msg.id) return;

    if (msg.type === 'progress') {
      task.lastProgressMessage = msg.message;
      // Heartbeat keeps watchdog alive on legitimate huge 100 KB–500 KB compiles.
      armSlotTimer(slot, task);
      for (const listener of task.listeners) {
        listener.onProgress?.(msg.message);
      }
      return;
    }

    clearSlotTimer(slot);
    slot.busyTask = null;
    inFlightByKey.delete(task.cacheKey);
    cleanupTaskListeners(task);

    if (msg.type === 'result') {
      const result: BrowserTikzResult = {svg: msg.svg, warnings: task.warnings};
      setMemoryCachedResult(task.cacheKey, result);
      void writeToIdb(task.cacheKey, result);
      for (const listener of task.listeners) {
        listener.resolve(result);
      }
    } else {
      const err = new Error(msg.error);
      for (const listener of task.listeners) {
        listener.reject(err);
      }
    }

    pumpQueue();
  };

  worker.onerror = (event) => {
    terminateSlot(slot, event.message || 'TeX Web Worker encountered an unexpected error.');
    pumpQueue();
  };

  slot.worker = worker;
  return worker;
}

function startTaskOnSlot(slot: WorkerSlot, task: PoolTask): void {
  let worker: Worker;
  try {
    worker = ensureSlotWorker(slot);
  } catch (err) {
    inFlightByKey.delete(task.cacheKey);
    cleanupTaskListeners(task);
    const errorObj = err instanceof Error ? err : new Error('Failed to start TeX Web Worker.');
    for (const listener of task.listeners) {
      listener.reject(errorObj);
    }
    return;
  }

  task.running = true;
  slot.busyTask = task;
  armSlotTimer(slot, task);
  for (const listener of task.listeners) {
    listener.onProgress?.('Compiling LaTeX / TikZ diagram…');
  }
  worker.postMessage({
    id: task.id,
    fullInput: task.fullInput,
    texBaseUrl: task.texBaseUrl,
    fontBaseUrl: task.fontBaseUrl,
  });
}

function pumpQueue(): void {
  if (pendingQueue.length === 0) return;

  // First try any slot that already has an initialized WASM worker to reuse its compiled memory.
  const idleWarm = workerSlots.find((s) => s.busyTask === null && s.worker !== null);
  const idleCold = workerSlots.find((s) => s.busyTask === null && s.worker === null);
  const slot = idleWarm ?? idleCold;
  if (!slot) return;

  // Pick highest priority queued task ('high' runs before 'low'; newer 'high' runs before stale 'high').
  let nextIdx = -1;
  for (let i = 0; i < pendingQueue.length; i++) {
    if (pendingQueue[i].priority === 'high') {
      nextIdx = i;
      break;
    }
  }
  if (nextIdx === -1) nextIdx = 0;

  const [task] = pendingQueue.splice(nextIdx, 1);
  if (!task || task.listeners.size === 0) {
    pumpQueue();
    return;
  }

  startTaskOnSlot(slot, task);

  // If another task is waiting and we have a 2nd core slot available, pump it in parallel.
  if (pendingQueue.length > 0 && workerSlots.some((s) => s.busyTask === null)) {
    pumpQueue();
  }
}

function makeAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function computeTimeoutMs(fullInputLength: number): number {
  const extraMs = Math.floor(fullInputLength / 2500) * 1000;
  return Math.min(MAX_COMPILE_TIMEOUT_MS, BASE_COMPILE_TIMEOUT_MS + extraMs);
}

export async function compileTikzInBrowser(
  rawSource: string,
  options: BrowserTikzOptions = {}
): Promise<BrowserTikzResult> {
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  if (!rawSource.trim()) {
    throw new Error('Please provide non-empty LaTeX/TikZ source code.');
  }
  if (rawSource.length > MAX_TIKZ_SOURCE_LENGTH) {
    throw new Error(
      `LaTeX/TikZ source exceeds the ${Math.round(MAX_TIKZ_SOURCE_LENGTH / 1000)} KB limit.`
    );
  }

  for (const rule of DISALLOWED_TEX_PATTERNS) {
    if (rule.pattern.test(rawSource)) {
      throw new Error(rule.reason);
    }
  }

  const {fullInput, cacheKey, warnings} = buildCanonicalCompileData(rawSource);

  const memHit = memorySvgCache.get(cacheKey);
  if (memHit) {
    return memHit;
  }

  const idbHit = await readFromIdb(cacheKey);
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  if (idbHit) {
    setMemoryCachedResult(cacheKey, idbHit);
    return idbHit;
  }

  const texBaseUrl = options.texBaseUrl ?? getDefaultTexBaseUrl();
  const fontBaseUrl = options.fontBaseUrl ?? getDefaultFontBaseUrl();
  const priority = options.priority ?? 'high';

  return new Promise<BrowserTikzResult>((resolve, reject) => {
    let task = inFlightByKey.get(cacheKey);

    const listener: PoolTask['listeners'] extends Set<infer T> ? T : never = {
      resolve,
      reject,
      onProgress: options.onProgress,
      signal: options.signal,
    };

    if (options.signal) {
      listener.abortHandler = () => {
        if (!task) return;
        task.listeners.delete(listener);
        // Evict queued (not yet running) tasks immediately when no listeners remain.
        if (!task.running && task.listeners.size === 0) {
          const qIdx = pendingQueue.indexOf(task);
          if (qIdx >= 0) pendingQueue.splice(qIdx, 1);
          inFlightByKey.delete(task.cacheKey);
        }
        reject(makeAbortError());
      };
      options.signal.addEventListener('abort', listener.abortHandler, {once: true});
    }

    if (task) {
      task.listeners.add(listener);
      if (priority === 'high' && task.priority !== 'high') {
        task.priority = 'high';
      }
      if (task.lastProgressMessage) {
        options.onProgress?.(task.lastProgressMessage);
      }
      pumpQueue();
      return;
    }

    task = {
      id: nextJobId++,
      cacheKey,
      fullInput,
      warnings,
      texBaseUrl,
      fontBaseUrl,
      priority,
      timeoutMs: computeTimeoutMs(fullInput.length),
      listeners: new Set([listener]),
      running: false,
    };
    inFlightByKey.set(cacheKey, task);
    if (priority === 'high') {
      // Place newest high-priority click right at the front of the queue.
      pendingQueue.unshift(task);
    } else {
      pendingQueue.push(task);
    }

    options.onProgress?.(
      pendingQueue.includes(task) ? 'Queued for browser TeX compilation…' : 'Compiling LaTeX / TikZ diagram…'
    );
    pumpQueue();
  });
}

let prefetchRunId = 0;

export function prefetchTikzDiagrams(sources: string[]): void {
  if (typeof window === 'undefined' || typeof Worker === 'undefined' || sources.length === 0) {
    return;
  }

  const runId = ++prefetchRunId;
  const uniqueSources: string[] = [];
  const seenKeys = new Set<string>();

  for (const raw of sources) {
    const cleaned = unwrapCodeFence(raw).trim();
    if (!cleaned || cleaned.length > MAX_TIKZ_SOURCE_LENGTH) continue;
    if (DISALLOWED_TEX_PATTERNS.some((r) => r.pattern.test(cleaned))) continue;
    const key = getCacheKeyForRawSource(cleaned);
    if (seenKeys.has(key) || memorySvgCache.has(key) || inFlightByKey.has(key)) continue;
    seenKeys.add(key);
    uniqueSources.push(cleaned);
    if (uniqueSources.length >= 16) break;
  }

  if (uniqueSources.length === 0) return;

  // Sequentially trickle low-priority cache checks and pre-compilations so we never starve UI clicks.
  void (async () => {
    for (const src of uniqueSources) {
      if (runId !== prefetchRunId) return;
      const hit = await getCachedTikz(src);
      if (runId !== prefetchRunId) return;
      if (hit) continue;
      await compileTikzInBrowser(src, {priority: 'low'}).catch(() => undefined);
    }
  })();
}

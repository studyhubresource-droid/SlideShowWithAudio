import {epsToSvg} from 'asymptote-web';

interface EmscriptenFs {
  writeFile(path: string, data: string | Uint8Array): void;
  readFile(path: string, opts: {encoding: 'utf8'}): string;
  readdir(path: string): string[];
  mkdir(path: string): void;
  rmdir(path: string): void;
  unlink(path: string): void;
  analyzePath(path: string): {exists: boolean};
}

interface AsymptoteWasmModule {
  FS: EmscriptenFs;
  callMain: (args: string[]) => number;
}

type ModuleFactory = (options: {
  print?: (text: string) => void;
  printErr?: (text: string) => void;
  locateFile?: (path: string) => string;
  instantiateWasm?: (
    imports: WebAssembly.Imports,
    successCallback: (instance: WebAssembly.Instance, module: WebAssembly.Module) => void
  ) => WebAssembly.Exports;
}) => Promise<AsymptoteWasmModule>;

interface CapturedAsyLabel {
  s: string;
  x: number;
  y: number;
  alignX: number;
  alignY: number;
  mxx: number;
  mxy: number;
  myx: number;
  myy: number;
  r: number;
  g: number;
  b: number;
  fs: number;
  opacity: number;
  hasFill: boolean;
}

export interface BrowserAsyResult {
  output: string;
  wants3D: boolean;
  warnings: string[];
  usedLatexLabels: boolean;
}

interface StoredAsyRecord {
  key: string;
  output: string;
  wants3D: boolean;
  warnings: string[];
  usedLatexLabels: boolean;
  updatedAt: number;
}

const IDB_NAME = 'html-canvas-asy-cache-v1';
const IDB_STORE = 'asy_outputs';
const CACHE_SCHEMA_VERSION = 'v1-asy-cache';
const MAX_MEMORY_CACHE_ENTRIES = 80;
const MAX_IDB_CACHE_ENTRIES = 200;

const LABEL_LOG_NAME = 'asy-canvas-labels.txt';
const FIELD_SEP = '<<<F>>>';
const ROW_SEP = '<<<R>>>';
const BP_PER_PT = 72 / 72.27;

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ',
  sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ',
  psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  circ: '°', degree: '°', pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈',
  equiv: '≡', infty: '∞', partial: '∂', nabla: '∇', sum: '∑', int: '∫',
  sqrt: '√', cdotp: '·', ldots: '…', dots: '…',
  rightarrow: '→', to: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', uparrow: '↑', downarrow: '↓',
  circlearrowleft: '↺', circlearrowright: '↻',
  sin: 'sin', cos: 'cos', tan: 'tan', cot: 'cot', sec: 'sec', csc: 'csc',
  log: 'log', ln: 'ln', exp: 'exp', lim: 'lim', max: 'max', min: 'min',
};

const memoryCache = new Map<string, BrowserAsyResult>();
const inFlightByKey = new Map<string, Promise<BrowserAsyResult>>();

let idbPromise: Promise<IDBDatabase | null> | null = null;
let idbDisabled = false;

let factoryPromise: Promise<ModuleFactory> | null = null;
let wasmModulePromise: Promise<WebAssembly.Module> | null = null;
let compiledWasmReady = false;
let dataPrefetchPromise: Promise<void> | null = null;

let activeModule: AsymptoteWasmModule | null = null;
let activeModuleDirty = false;
let activeStdout: ((text: string) => void) | null = null;
let activeStderr: ((text: string) => void) | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let jobCounter = 0;

let apiAsyLabelsUnavailable =
  typeof window !== 'undefined' && /\.github\.io$/i.test(window.location.hostname);

function getAsyBaseUrl(): string {
  return new URL('vendor/asymptote/', document.baseURI).href;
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

export function isLikely3DAsy(source: string): boolean {
  return (
    /\bimport\s+(?:three|solids|graph3)\b/.test(source) || /\bcurrentprojection\s*=/.test(source)
  );
}

export function isAsyEngineWarmed(): boolean {
  return compiledWasmReady && activeModule !== null && !activeModuleDirty;
}

function getCacheKey(cleanedSource: string, wants3D: boolean): string {
  return `${CACHE_SCHEMA_VERSION}:${wants3D ? 'webgl' : 'svg'}:${fastHashHex(cleanedSource)}:${cleanedSource.length}`;
}

function setMemoryCachedAsy(key: string, value: BrowserAsyResult): void {
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  }
  memoryCache.set(key, value);
  if (memoryCache.size > MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey) memoryCache.delete(oldestKey);
  }
}

function openAsyCacheDb(): Promise<IDBDatabase | null> {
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

async function readAsyFromIdb(key: string): Promise<BrowserAsyResult | null> {
  const db = await openAsyCacheDb();
  if (!db) return null;
  return new Promise<BrowserAsyResult | null>((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => {
        const record = req.result as StoredAsyRecord | undefined;
        if (record && typeof record.output === 'string' && record.output.length > 0) {
          resolve({
            output: record.output,
            wants3D: Boolean(record.wants3D),
            warnings: Array.isArray(record.warnings) ? record.warnings : [],
            usedLatexLabels: Boolean(record.usedLatexLabels),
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

async function writeAsyToIdb(key: string, value: BrowserAsyResult): Promise<void> {
  const db = await openAsyCacheDb();
  if (!db) return;
  try {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    const store = tx.objectStore(IDB_STORE);
    const record: StoredAsyRecord = {
      key,
      output: value.output,
      wants3D: value.wants3D,
      warnings: value.warnings,
      usedLatexLabels: value.usedLatexLabels,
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
    // Ignore IDB quota errors
  }
}

export function getMemoryCachedAsy(cleanedSource: string, wants3D: boolean): BrowserAsyResult | null {
  if (!cleanedSource) return null;
  return memoryCache.get(getCacheKey(cleanedSource, wants3D)) ?? null;
}

export async function getCachedAsy(
  cleanedSource: string,
  wants3D: boolean
): Promise<BrowserAsyResult | null> {
  if (!cleanedSource) return null;
  const key = getCacheKey(cleanedSource, wants3D);
  const memHit = memoryCache.get(key);
  if (memHit) return memHit;
  const idbHit = await readAsyFromIdb(key);
  if (idbHit) {
    setMemoryCachedAsy(key, idbHit);
  }
  return idbHit;
}

function enqueueAsyRender<T>(task: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(task, task);
  renderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function ensureFactoryPromise(): Promise<ModuleFactory> {
  if (factoryPromise) return factoryPromise;
  const absBase = getAsyBaseUrl();
  factoryPromise = import(/* @vite-ignore */ `${absBase}asymptote.js`)
    .then((mod) => (mod as {default: ModuleFactory}).default)
    .catch((err) => {
      factoryPromise = null;
      throw err;
    });
  return factoryPromise;
}

function ensureWasmModulePromise(): Promise<WebAssembly.Module> {
  if (wasmModulePromise) return wasmModulePromise;
  const wasmUrl = `${getAsyBaseUrl()}asymptote.wasm`;

  wasmModulePromise = (async () => {
    const responsePromise = fetch(wasmUrl);
    if (typeof WebAssembly.compileStreaming === 'function') {
      try {
        const mod = await WebAssembly.compileStreaming(responsePromise);
        compiledWasmReady = true;
        return mod;
      } catch {
        // Fallback if server MIME headers prevent streaming compilation
      }
    }
    const res = await fetch(wasmUrl);
    if (!res.ok) {
      throw new Error(`Could not load local Asymptote WebAssembly runtime (HTTP ${res.status}).`);
    }
    const bytes = await res.arrayBuffer();
    const mod = await WebAssembly.compile(bytes);
    compiledWasmReady = true;
    return mod;
  })().catch((err) => {
    wasmModulePromise = null;
    compiledWasmReady = false;
    throw err;
  });

  return wasmModulePromise;
}

function warmAsyDataAsset(): Promise<void> {
  if (dataPrefetchPromise) return dataPrefetchPromise;
  const dataUrl = `${getAsyBaseUrl()}asy.data`;
  dataPrefetchPromise = fetch(dataUrl)
    .then(() => undefined)
    .catch(() => {
      dataPrefetchPromise = null;
    });
  return dataPrefetchPromise;
}

async function ensureFactoryAndWasm(): Promise<{
  factory: ModuleFactory;
  wasmModule: WebAssembly.Module;
}> {
  void warmAsyDataAsset();
  const [factory, wasmModule] = await Promise.all([
    ensureFactoryPromise(),
    ensureWasmModulePromise(),
  ]);
  return {factory, wasmModule};
}

function patchPlainLabelAsy(fs: EmscriptenFs): boolean {
  const labelPath = '/usr/local/share/asymptote/plain_Label.asy';
  try {
    const orig = fs.readFile(labelPath, {encoding: 'utf8'});
    if (orig.includes('_asyCanvasCaptureLabels')) return true;

    const target = `  void out(frame f, transform t=identity(), pair position=position.position,
           pair align=align.dir) {
    if(filltype == NoFill)
      label(f,t,position,align);
    else {
      frame d;
      label(d,t,position,align);
      add(f,d,filltype);
    }
  }`;
    if (!orig.includes(target)) return false;

    const hookHeader = `
bool _asyCanvasCaptureLabels=false;
string _asyCanvasLogPath="${LABEL_LOG_NAME}";
void _asyCanvasRecordLabel(string s, transform M, pair S, pair al, pen p0, bool hasFill) {
  if(!_asyCanvasCaptureLabels || s == "" || invisible(p0)) return;
  real[] c=colors(rgb(p0));
  real r=c.length >= 1 ? c[0] : 0;
  real g=c.length >= 3 ? c[1] : r;
  real b=c.length >= 3 ? c[2] : r;
  real fs=fontsize(p0);
  real op=opacity(p0);
  file fout=output(_asyCanvasLogPath, update=true);
  write(fout, s+"${FIELD_SEP}"+string(S.x)+"${FIELD_SEP}"+string(S.y)+"${FIELD_SEP}"+string(al.x)+"${FIELD_SEP}"+string(al.y)+"${FIELD_SEP}"+string(M.xx)+"${FIELD_SEP}"+string(M.xy)+"${FIELD_SEP}"+string(M.yx)+"${FIELD_SEP}"+string(M.yy)+"${FIELD_SEP}"+string(r)+"${FIELD_SEP}"+string(g)+"${FIELD_SEP}"+string(b)+"${FIELD_SEP}"+string(fs)+"${FIELD_SEP}"+string(op)+"${FIELD_SEP}"+(hasFill ? "1" : "0")+"${ROW_SEP}");
  close(fout);
}
`;
    const replacement = `  void out(frame f, transform t=identity(), pair position=position.position,
           pair align=align.dir) {
    if(_asyCanvasCaptureLabels) {
      pen p0=p == nullpen ? currentpen : p;
      pair al=length(align)*unit(rotation(t)*align);
      pair S=t*position+al*labelmargin(p0)+shift(T)*0;
      _asyCanvasRecordLabel(s, embed(t)*shiftless(T), S, al, p0, filltype != NoFill);
      return;
    }
    if(filltype == NoFill)
      label(f,t,position,align);
    else {
      frame d;
      label(d,t,position,align);
      add(f,d,filltype);
    }
  }`;
    fs.writeFile(labelPath, hookHeader + orig.replace(target, replacement));
    return true;
  } catch {
    return false;
  }
}

async function acquireCleanModule(): Promise<{mod: AsymptoteWasmModule; labelHookReady: boolean}> {
  if (activeModule && !activeModuleDirty) {
    const ready = patchPlainLabelAsy(activeModule.FS);
    return {mod: activeModule, labelHookReady: ready};
  }
  const {factory, wasmModule} = await ensureFactoryAndWasm();
  const absBase = getAsyBaseUrl();
  const fresh = await factory({
    print: (text: string) => activeStdout?.(text),
    printErr: (text: string) => activeStderr?.(text),
    instantiateWasm: (imports, successCallback) => {
      void WebAssembly.instantiate(wasmModule, imports).then((instance) => {
        successCallback(instance, wasmModule);
      });
      return {};
    },
    locateFile: (file: string) => {
      if (file.endsWith('.wasm')) return `${absBase}asymptote.wasm`;
      if (file.endsWith('.data')) return `${absBase}asy.data`;
      return `${absBase}${file}`;
    },
  });
  const labelHookReady = patchPlainLabelAsy(fresh.FS);
  activeModule = fresh;
  activeModuleDirty = false;
  return {mod: fresh, labelHookReady};
}

let warmupStarted = false;

export function warmAsymptoteEngine(): void {
  if (typeof window === 'undefined' || warmupStarted) return;
  warmupStarted = true;
  void enqueueAsyRender(async () => {
    await acquireCleanModule();
  }).catch(() => {
    warmupStarted = false;
  });
}

function removeDirRecursive(fs: EmscriptenFs, dirPath: string): void {
  try {
    for (const entry of fs.readdir(dirPath)) {
      if (entry === '.' || entry === '..') continue;
      removeDirRecursive(fs, `${dirPath}/${entry}`);
    }
    fs.rmdir(dirPath);
  } catch {
    try {
      if (fs.analyzePath(dirPath).exists) fs.unlink(dirPath);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function sanitizeAsyForBrowser(raw: string): {code: string; warnings: string[]} {
  const warnings: string[] = [];
  let code = raw.replace(/^\uFEFF/, '');

  const outformatPattern = /\bsettings\.outformat\s*=\s*["'][^"']+["']\s*;/g;
  if (outformatPattern.test(code)) {
    code = code.replace(outformatPattern, '/* [outformat overridden for browser preview] */');
  }

  code = code.replace(/\bsettings\.render\s*=\s*[^;]+;/g, '/* [render overridden] */');
  code = code.replace(/\bsettings\.prc\s*=\s*[^;]+;/g, '/* [prc ignored] */');
  code = code.replace(
    /\bsettings\.(?:interactiveView|batchView|pdfviewer|gs)\s*=\s*[^;]+;/g,
    '/* [desktop viewer setting ignored] */'
  );

  code = code.replace(/\bsettings\.tex\s*=\s*["'][^"']+["']\s*;/g, '/* [TeX handled externally] */');
  code = code.replace(
    /\b(?:usepackage|texpreamble)\s*\([^)]*\)\s*;/g,
    '/* [TeX package provided by server LaTeX engine] */'
  );

  return {code, warnings};
}

function findProducedOutput(fs: EmscriptenFs, workDir: string, expectedExt: string): string | null {
  const exact = `${workDir}/output.${expectedExt}`;
  if (fs.analyzePath(exact).exists) return exact;
  try {
    const entries = fs.readdir(workDir);
    const match = entries.find((name) => name.toLowerCase().endsWith(`.${expectedExt}`));
    if (match) return `${workDir}/${match}`;
  } catch {
    // Ignore
  }
  return null;
}

interface EpsMetrics {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  tx: number;
  ty: number;
}

function parseEpsMetrics(eps: string): EpsMetrics | null {
  const bbMatch =
    eps.match(/%%HiResBoundingBox:\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/) ??
    eps.match(/%%BoundingBox:\s*([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+([-\d.eE+]+)/);
  if (!bbMatch) return null;
  const minX = Number(bbMatch[1]);
  const minY = Number(bbMatch[2]);
  const maxX = Number(bbMatch[3]);
  const maxY = Number(bbMatch[4]);
  if (![minX, minY, maxX, maxY].every(Number.isFinite) || maxX <= minX || maxY <= minY) {
    return null;
  }

  const pageIdx = eps.indexOf('%%Page:');
  const afterPage = pageIdx >= 0 ? eps.slice(pageIdx, pageIdx + 600) : eps.slice(0, 600);
  const trMatch = afterPage.match(/gsave\s+([-\d.eE+]+)\s+([-\d.eE+]+)\s+translate/);
  const tx = trMatch ? Number(trMatch[1]) : 0;
  const ty = trMatch ? Number(trMatch[2]) : 0;

  return {
    minX,
    minY,
    maxX,
    maxY,
    tx: Number.isFinite(tx) ? tx : 0,
    ty: Number.isFinite(ty) ? ty : 0,
  };
}

function parseCapturedLabels(rawLog: string, metrics: EpsMetrics): CapturedAsyLabel[] {
  if (!rawLog.trim()) return [];
  const seen = new Set<string>();
  const labels: CapturedAsyLabel[] = [];

  for (const row of rawLog.split(ROW_SEP)) {
    const trimmed = row.replace(/^\r?\n+/, '');
    if (!trimmed) continue;
    const parts = trimmed.split(FIELD_SEP);
    if (parts.length < 15) continue;

    const s = parts[0];
    const sx = Number(parts[1]);
    const sy = Number(parts[2]);
    const alignX = Number(parts[3]);
    const alignY = Number(parts[4]);
    const mxx = Number(parts[5]);
    const mxy = Number(parts[6]);
    const myx = Number(parts[7]);
    const myy = Number(parts[8]);
    const r = Number(parts[9]);
    const g = Number(parts[10]);
    const b = Number(parts[11]);
    const fs = Number(parts[12]);
    const opacity = Number(parts[13]);
    const hasFill = parts[14].trim() === '1';

    if (!s || ![sx, sy, alignX, alignY, mxx, mxy, myx, myy, r, g, b, fs, opacity].every(Number.isFinite)) {
      continue;
    }

    const svgX = sx + metrics.tx - metrics.minX;
    const svgY = metrics.maxY - (sy + metrics.ty);

    const dedupeKey = [
      s,
      svgX.toFixed(2),
      svgY.toFixed(2),
      alignX.toFixed(2),
      alignY.toFixed(2),
      mxx.toFixed(3),
      mxy.toFixed(3),
      myx.toFixed(3),
      myy.toFixed(3),
      r.toFixed(2),
      g.toFixed(2),
      b.toFixed(2),
      fs.toFixed(2),
      opacity.toFixed(2),
      hasFill ? '1' : '0',
    ].join('|');
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    labels.push({
      s,
      x: svgX,
      y: svgY,
      alignX,
      alignY,
      mxx,
      mxy,
      myx,
      myy,
      r,
      g,
      b,
      fs,
      opacity,
      hasFill,
    });
  }

  return labels;
}

function extractSvgInner(svg: string): {
  inner: string;
  viewBox: [number, number, number, number];
} | null {
  const openMatch = svg.match(/<svg\b[^>]*>/i);
  const closeIdx = svg.lastIndexOf('</svg>');
  if (!openMatch || openMatch.index === undefined || closeIdx <= openMatch.index) return null;

  const openTag = openMatch[0];
  const vbMatch = openTag.match(/viewBox="([^"]+)"/i);
  if (!vbMatch) return null;
  const vbNums = vbMatch[1].trim().split(/[\s,]+/).map(Number);
  if (vbNums.length !== 4 || !vbNums.every(Number.isFinite)) return null;

  const inner = svg.slice(openMatch.index + openTag.length, closeIdx);
  return {
    inner,
    viewBox: [vbNums[0], vbNums[1], vbNums[2], vbNums[3]],
  };
}

function composeAsyAndLatexSvg(asySvg: string, tikzSvg: string): string | null {
  const asy = extractSvgInner(asySvg);
  const tikz = extractSvgInner(tikzSvg);
  if (!asy || !tikz) return null;

  const rootMatch = tikz.inner.match(
    /transform="translate\(\s*([-\d.eE+]+)\s*,\s*([-\d.eE+]+)\s*\)\s*scale\(\s*1\s*,\s*-1\s*\)"/
  );
  if (!rootMatch) return null;
  const gx = Number(rootMatch[1]);
  const gy = Number(rootMatch[2]);
  if (!Number.isFinite(gx) || !Number.isFinite(gy)) return null;

  const [asyX, asyY, asyW, asyH] = asy.viewBox;
  const [vbX, vbY, vbW, vbH] = tikz.viewBox;

  const lMinX = (vbX - gx) * BP_PER_PT;
  const lMaxX = (vbX + vbW - gx) * BP_PER_PT;
  const lMinY = (vbY - gy) * BP_PER_PT;
  const lMaxY = (vbY + vbH - gy) * BP_PER_PT;

  const pad = 6;
  const uMinX = Math.min(asyX, lMinX) - pad;
  const uMinY = Math.min(asyY, lMinY) - pad;
  const uMaxX = Math.max(asyX + asyW, lMaxX) + pad;
  const uMaxY = Math.max(asyY + asyH, lMaxY) + pad;
  const uW = uMaxX - uMinX;
  const uH = uMaxY - uMinY;

  const styleTags: string[] = [];
  const tikzWithoutStyles = tikz.inner.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (match) => {
    styleTags.push(match);
    return '';
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${uW.toFixed(3)}" height="${uH.toFixed(3)}" viewBox="${uMinX.toFixed(3)} ${uMinY.toFixed(3)} ${uW.toFixed(3)} ${uH.toFixed(3)}">`,
    ...styleTags,
    `<rect x="${uMinX.toFixed(3)}" y="${uMinY.toFixed(3)}" width="${uW.toFixed(3)}" height="${uH.toFixed(3)}" fill="white"/>`,
    asy.inner,
    `<g transform="scale(${BP_PER_PT.toFixed(6)}) translate(${(-gx).toFixed(4)},${(-gy).toFixed(4)})">${tikzWithoutStyles}</g>`,
    '</svg>',
  ].join('');
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function latexToReadableParts(raw: string): {svgContent: string; bold: boolean; italic: boolean; scale: number} {
  let s = raw.trim();
  let bold = false;
  let italic = false;
  let scale = 1;

  if (s.startsWith('$') && s.endsWith('$') && s.length >= 2) {
    s = s.slice(1, -1).trim();
    italic = true;
  }
  s = s.replace(/\$/g, '');

  if (/\\(?:tiny|scriptsize|footnotesize|small)\b/.test(s)) scale = 0.85;
  s = s.replace(/\\(?:tiny|scriptsize|footnotesize|small|normalsize|large|Large|LARGE)\b\s*/g, '');
  if (/\\textbf\s*\{/.test(s) || /\\mathbf\s*\{/.test(s) || /\\bf\b/.test(s)) {
    bold = true;
  }
  s = s.replace(/\\(?:textbf|mathbf|text|mathrm|textrm|textit|mathit)\s*\{([^{}]*)\}/g, '$1');
  s = s.replace(/\\vec\s*\{([^{}]*)\}/g, '$1\u20d7');
  s = s.replace(/\\hat\s*\{([^{}]*)\}/g, '$1\u0302');
  s = s.replace(/\\bar\s*\{([^{}]*)\}/g, '$1\u0304');
  s = s.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)');
  s = s.replace(/\\(?:quad|qquad|,|;|!)/g, ' ');
  s = s.replace(/\\([a-zA-Z]+)/g, (_, cmd: string) => LATEX_SYMBOLS[cmd] ?? cmd);
  s = s.replace(/\\([{}%])/g, '$1');

  const parts: string[] = [];
  let i = 0;
  let buf = '';
  const flush = () => {
    if (buf) {
      parts.push(escapeXml(buf));
      buf = '';
    }
  };
  while (i < s.length) {
    const ch = s[i];
    if ((ch === '_' || ch === '^') && i + 1 < s.length) {
      flush();
      const isSub = ch === '_';
      let token = '';
      if (s[i + 1] === '{') {
        const end = s.indexOf('}', i + 2);
        if (end !== -1) {
          token = s.slice(i + 2, end);
          i = end + 1;
        } else {
          token = s.slice(i + 2);
          i = s.length;
        }
      } else {
        token = s[i + 1];
        i += 2;
      }
      if (token === '°') {
        parts.push('°');
      } else {
        const dy = isSub ? '0.26em' : '-0.36em';
        const resetDy = isSub ? '-0.26em' : '0.36em';
        parts.push(
          `<tspan font-size="72%" dy="${dy}">${escapeXml(token)}</tspan><tspan dy="${resetDy}">&#8203;</tspan>`
        );
      }
      continue;
    }
    if (ch !== '{' && ch !== '}') {
      buf += ch;
    }
    i += 1;
  }
  flush();

  return {svgContent: parts.join(''), bold, italic, scale};
}

function composeAsyWithBrowserLabels(baseSvg: string, labels: CapturedAsyLabel[]): string {
  const asy = extractSvgInner(baseSvg);
  if (!asy) return baseSvg;

  const [asyX, asyY, asyW, asyH] = asy.viewBox;
  const pad = 18;
  const uMinX = asyX - pad;
  const uMinY = asyY - pad;
  const uW = asyW + pad * 2;
  const uH = asyH + pad * 2;

  const textEls = labels.map((lbl) => {
    const {svgContent, bold, italic, scale} = latexToReadableParts(lbl.s);
    const fontSize = Math.max(7, (lbl.fs > 0 ? lbl.fs : 11) * scale);
    const fill = `rgb(${Math.round(lbl.r * 255)},${Math.round(lbl.g * 255)},${Math.round(lbl.b * 255)})`;
    const textAnchor = lbl.alignX > 0.25 ? 'start' : lbl.alignX < -0.25 ? 'end' : 'middle';
    const dominantBaseline =
      lbl.alignY > 0.25 ? 'text-after-edge' : lbl.alignY < -0.25 ? 'text-before-edge' : 'central';
    const dx = lbl.alignX > 0.25 ? 2 : lbl.alignX < -0.25 ? -2 : 0;
    const dy = lbl.alignY > 0.25 ? -2 : lbl.alignY < -0.25 ? 2 : 0;
    const opacityAttr = lbl.opacity < 0.99 ? ` opacity="${lbl.opacity.toFixed(2)}"` : '';
    const weightAttr = bold ? ' font-weight="700"' : ' font-weight="500"';
    const styleAttr = italic && !bold ? ' font-style="italic"' : '';

    return `<text x="${(lbl.x + dx).toFixed(2)}" y="${(lbl.y + dy).toFixed(2)}" font-family="'Cambria Math', 'STIX Two Math', 'Segoe UI Symbol', 'DejaVu Sans', ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="${fontSize.toFixed(2)}" fill="${fill}" text-anchor="${textAnchor}" dominant-baseline="${dominantBaseline}" stroke="white" stroke-width="2.4" stroke-linejoin="round" paint-order="stroke"${weightAttr}${styleAttr}${opacityAttr}>${svgContent}</text>`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${uW.toFixed(3)}" height="${uH.toFixed(3)}" viewBox="${uMinX.toFixed(3)} ${uMinY.toFixed(3)} ${uW.toFixed(3)} ${uH.toFixed(3)}">`,
    `<rect x="${uMinX.toFixed(3)}" y="${uMinY.toFixed(3)}" width="${uW.toFixed(3)}" height="${uH.toFixed(3)}" fill="white"/>`,
    asy.inner,
    ...textEls,
    '</svg>',
  ].join('');
}

async function compileAsymptotePass(
  code: string,
  wants3D: boolean,
  captureLabels: boolean,
  onPhase?: (phase: 'compiling') => void
): Promise<{rawOutput: string; labels: CapturedAsyLabel[]; metrics: EpsMetrics | null}> {
  const absBase = getAsyBaseUrl();
  const {mod, labelHookReady} = await acquireCleanModule();
  onPhase?.('compiling');

  const useCapture = !wants3D && captureLabels && labelHookReady;
  const rootDir = '/tmp/asy-canvas';
  const workDir = `${rootDir}/job-${++jobCounter}`;
  const inputPath = `${workDir}/input.asy`;
  const targetFormat = wants3D ? 'html' : 'eps';

  const stderrLines: string[] = [];
  const stdoutLines: string[] = [];
  activeStdout = (text) => stdoutLines.push(text);
  activeStderr = (text) => stderrLines.push(text);

  try {
    if (!mod.FS.analyzePath('/tmp').exists) mod.FS.mkdir('/tmp');
    if (!mod.FS.analyzePath(rootDir).exists) mod.FS.mkdir(rootDir);
    mod.FS.mkdir(workDir);
    const jobLogPath = `${workDir}/${LABEL_LOG_NAME}`;
    mod.FS.writeFile(jobLogPath, '');

    const preamble = labelHookReady
      ? `_asyCanvasCaptureLabels = ${useCapture ? 'true' : 'false'};\n`
      : '';
    mod.FS.writeFile(inputPath, preamble + code);

    const args = [
      '-cd',
      workDir,
      '-f',
      targetFormat,
      '-tex',
      'none',
      '-noV',
      ...(wants3D ? ['-asygl', `${absBase}asygl.js`, '-offline'] : []),
      '-o',
      'output',
      'input.asy',
    ];

    let exitCode = 0;
    try {
      exitCode = mod.callMain(args);
    } catch (err: unknown) {
      activeModuleDirty = true;
      activeModule = null;
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Asymptote runtime crashed: ${msg}`);
    }

    const producedPath = findProducedOutput(mod.FS, workDir, targetFormat);

    if (exitCode !== 0) {
      activeModuleDirty = true;
      activeModule = null;
      const details = [...stderrLines, ...stdoutLines].join('\n').trim();
      throw new Error(
        details ||
          `Asymptote exited with code ${exitCode}. Verify the pasted code is valid Asymptote (.asy) syntax.`
      );
    }

    if (!producedPath) {
      const details = [...stderrLines, ...stdoutLines].join('\n').trim();
      throw new Error(
        details ||
          'Asymptote finished without emitting any vector output. Add a draw/fill/dot statement.'
      );
    }

    const rawOutput = mod.FS.readFile(producedPath, {encoding: 'utf8'});
    if (wants3D) {
      return {rawOutput, labels: [], metrics: null};
    }

    const metrics = parseEpsMetrics(rawOutput);
    let labels: CapturedAsyLabel[] = [];
    if (useCapture && metrics && mod.FS.analyzePath(jobLogPath).exists) {
      const rawLog = mod.FS.readFile(jobLogPath, {encoding: 'utf8'});
      labels = parseCapturedLabels(rawLog, metrics);
    }

    return {rawOutput, labels, metrics};
  } finally {
    activeStdout = null;
    activeStderr = null;
    removeDirRecursive(mod.FS, workDir);
  }
}

export async function compileAsyInBrowser(
  cleanedSource: string,
  options: {bypassCache?: boolean; onPhase?: (phase: 'compiling') => void} = {}
): Promise<BrowserAsyResult> {
  const wants3D = isLikely3DAsy(cleanedSource);
  const cacheKey = getCacheKey(cleanedSource, wants3D);

  if (!options.bypassCache) {
    const cached = await getCachedAsy(cleanedSource, wants3D);
    if (cached) return cached;
  }

  const existing = inFlightByKey.get(cacheKey);
  if (existing) {
    return existing;
  }

  const jobPromise = enqueueAsyRender(async () => {
    if (!options.bypassCache) {
      const hit = await getCachedAsy(cleanedSource, wants3D);
      if (hit) return hit;
    }

    const {code, warnings} = sanitizeAsyForBrowser(cleanedSource);
    const pass = await compileAsymptotePass(code, wants3D, true, options.onPhase);

    let result: BrowserAsyResult;
    if (wants3D) {
      result = {output: pass.rawOutput, wants3D: true, warnings, usedLatexLabels: false};
    } else {
      const baseSvg = epsToSvg(pass.rawOutput);
      if (pass.labels.length === 0 || !pass.metrics) {
        result = {output: baseSvg, wants3D: false, warnings, usedLatexLabels: false};
      } else {
        let composedSvg: string | null = null;
        if (!apiAsyLabelsUnavailable) {
          const labelCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
          const timer = labelCtrl
            ? window.setTimeout(() => labelCtrl.abort(), 12_000)
            : undefined;
          try {
            const res = await fetch('/api/render/asy-labels', {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                labels: pass.labels,
                widthBp: pass.metrics.maxX - pass.metrics.minX,
                heightBp: pass.metrics.maxY - pass.metrics.minY,
              }),
              signal: labelCtrl?.signal,
            });
            if (res.status === 405 || res.status === 404) {
              apiAsyLabelsUnavailable = true;
            } else if (res.ok) {
              const data = (await res.json()) as {svg?: string | null};
              if (data.svg) {
                composedSvg = composeAsyAndLatexSvg(baseSvg, data.svg);
              }
            }
          } catch (err) {
            if (!(err instanceof DOMException && err.name === 'AbortError')) {
              apiAsyLabelsUnavailable = true;
            }
          } finally {
            if (timer !== undefined) window.clearTimeout(timer);
          }
        }

        if (composedSvg) {
          result = {output: composedSvg, wants3D: false, warnings, usedLatexLabels: true};
        } else {
          result = {
            output: composeAsyWithBrowserLabels(baseSvg, pass.labels),
            wants3D: false,
            warnings,
            usedLatexLabels: false,
          };
        }
      }
    }

    setMemoryCachedAsy(cacheKey, result);
    void writeAsyToIdb(cacheKey, result);
    return result;
  }).finally(() => {
    inFlightByKey.delete(cacheKey);
  });

  inFlightByKey.set(cacheKey, jobPromise);
  return jobPromise;
}

let asyPrefetchRunId = 0;

export function prefetchAsyDiagrams(sources: string[]): void {
  if (typeof window === 'undefined' || sources.length === 0) return;

  const runId = ++asyPrefetchRunId;
  const uniqueSources: Array<{source: string; wants3D: boolean}> = [];
  const seenKeys = new Set<string>();

  for (const raw of sources) {
    const cleaned = raw.replace(/^\s*```[a-z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/i, '$1').trim();
    if (!cleaned) continue;
    const wants3D = isLikely3DAsy(cleaned);
    const key = getCacheKey(cleaned, wants3D);
    if (seenKeys.has(key) || memoryCache.has(key) || inFlightByKey.has(key)) continue;
    seenKeys.add(key);
    uniqueSources.push({source: cleaned, wants3D});
    if (uniqueSources.length >= 16) break;
  }

  if (uniqueSources.length === 0) return;

  void (async () => {
    for (const item of uniqueSources) {
      if (runId !== asyPrefetchRunId) return;
      const hit = await getCachedAsy(item.source, item.wants3D);
      if (runId !== asyPrefetchRunId) return;
      if (hit) continue;
      await compileAsyInBrowser(item.source).catch(() => undefined);
    }
  })();
}

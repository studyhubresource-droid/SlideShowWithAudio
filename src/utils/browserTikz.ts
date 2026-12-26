import opentype from 'opentype.js';

// Browser-native WebAssembly TikZ / CircuiTikZ compiler bridge.
// Delegates the 69 MB TeX WASM engine to a dedicated Web Worker (tikz.worker.ts)
// with a hard timeout so the UI, scrolling, and audio playback NEVER freeze.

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

const MAX_SOURCE_LENGTH = 200_000;
const MAX_CACHE_ENTRIES = 40;
const COMPILE_TIMEOUT_MS = 60_000;

interface NormalizedTikzInput {
  body: string;
  texPackages: Record<string, string>;
  tikzLibraries: string;
  addToPreamble: string;
  warnings: string[];
}

type WorkerResponse =
  | {type: 'progress'; id: number; message: string}
  | {type: 'result'; id: number; html: string}
  | {type: 'error'; id: number; error: string};

interface PendingJob {
  resolve: (html: string) => void;
  reject: (err: Error) => void;
  onProgress?: (message: string) => void;
  timeoutId: number;
}

export interface BrowserTikzResult {
  svg: string;
  warnings: string[];
}

export interface BrowserTikzOptions {
  onProgress?: (message: string) => void;
  fontBaseUrl?: string;
  texBaseUrl?: string;
}

const browserSvgCache = new Map<string, BrowserTikzResult>();
const parsedFontCache = new Map<string, opentype.Font | null>();
let renderQueue: Promise<unknown> = Promise.resolve();

let tikzWorker: Worker | null = null;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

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

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(task, task);
  renderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function resetWorker(reason: string): void {
  if (tikzWorker) {
    try {
      tikzWorker.terminate();
    } catch {
      // Ignore terminate errors
    }
    tikzWorker = null;
  }
  for (const [, job] of pendingJobs) {
    window.clearTimeout(job.timeoutId);
    job.reject(new Error(reason));
  }
  pendingJobs.clear();
}

function getTikzWorker(): Worker {
  if (tikzWorker) return tikzWorker;
  if (typeof Worker === 'undefined') {
    throw new Error('This browser does not support Web Workers for in-browser TeX compilation.');
  }
  const worker = new Worker(new URL('./tikz.worker.ts', import.meta.url), {type: 'module'});
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    const job = pendingJobs.get(msg.id);
    if (!job) return;
    if (msg.type === 'progress') {
      job.onProgress?.(msg.message);
      return;
    }
    window.clearTimeout(job.timeoutId);
    pendingJobs.delete(msg.id);
    if (msg.type === 'result') {
      job.resolve(msg.html);
    } else {
      job.reject(new Error(msg.error));
    }
  };
  worker.onerror = (event) => {
    resetWorker(event.message || 'TeX Web Worker encountered an unexpected error.');
  };
  tikzWorker = worker;
  return worker;
}

function compileInWorker(
  fullInput: string,
  texBaseUrl: string,
  onProgress?: (message: string) => void
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let worker: Worker;
    try {
      worker = getTikzWorker();
    } catch (err) {
      reject(err instanceof Error ? err : new Error('Failed to start TeX Web Worker.'));
      return;
    }

    const id = nextJobId++;
    const timeoutId = window.setTimeout(() => {
      if (!pendingJobs.has(id)) return;
      resetWorker(
        'TikZ compilation timed out after 60 seconds. Check for syntax errors or infinite LaTeX loops.'
      );
    }, COMPILE_TIMEOUT_MS);

    pendingJobs.set(id, {resolve, reject, onProgress, timeoutId});
    worker.postMessage({id, fullInput, texBaseUrl});
  });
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

  const docBeginMatch = source.match(/\\begin\s*\{document\}/i);
  const docEndMatch = source.match(/\\end\s*\{document\}/i);

  let rawPreamble = '';
  let rawBody = source;

  if (docBeginMatch && docBeginMatch.index !== undefined) {
    rawPreamble = source.slice(0, docBeginMatch.index);
    const bodyStart = docBeginMatch.index + docBeginMatch[0].length;
    const bodyEnd =
      docEndMatch && docEndMatch.index !== undefined && docEndMatch.index > bodyStart
        ? docEndMatch.index
        : source.length;
    rawBody = source.slice(bodyStart, bodyEnd).trim();
  }

  rawPreamble = rawPreamble.replace(/\\documentclass\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/gi, '');

  rawPreamble = rawPreamble.replace(
    /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/gi,
    (_full, opts: string | undefined, pkgList: string) => {
      const optionStr = (opts ?? '').trim();
      for (const rawPkg of pkgList.split(',')) {
        const pkg = rawPkg.trim();
        if (!pkg || pkg === 'tikz' || pkg === 'pgf') continue;
        if (ALLOWED_PACKAGES.has(pkg)) {
          if (pkg === 'xcolor' && !texPackages[pkg]) {
            continue;
          }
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

  rawPreamble = rawPreamble.replace(/\\usetikzlibrary\s*\{([^}]*)\}/gi, (_full, list: string) => {
    for (const lib of list.split(',')) {
      const cleaned = lib.trim();
      if (cleaned) tikzLibs.add(cleaned);
    }
    return '';
  });

  if (!docBeginMatch) {
    rawBody = rawBody.replace(
      /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/gi,
      (_full, opts: string | undefined, pkgList: string) => {
        const optionStr = (opts ?? '').trim();
        for (const rawPkg of pkgList.split(',')) {
          const pkg = rawPkg.trim();
          if (!pkg || pkg === 'tikz' || pkg === 'pgf' || pkg === 'xcolor') continue;
          if (ALLOWED_PACKAGES.has(pkg) && !(pkg in texPackages)) {
            texPackages[pkg] = optionStr;
          }
        }
        return '';
      }
    );
    rawBody = rawBody.replace(/\\usetikzlibrary\s*\{([^}]*)\}/gi, (_full, list: string) => {
      for (const lib of list.split(',')) {
        const cleaned = lib.trim();
        if (cleaned) tikzLibs.add(cleaned);
      }
      return '';
    });
    rawBody = rawBody.replace(/\\documentclass\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/gi, '');
  }

  const cleanedPreamble = rawPreamble
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('%'))
    .join('\n');
  if (cleanedPreamble) {
    preambleLines.push(cleanedPreamble);
  }

  if (/\\begin\s*\{circuitikz\}/i.test(rawBody) || /\\ctikzset\b/i.test(rawBody + cleanedPreamble)) {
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

  const body = `\\begin{document}\n${rawBody.trim()}\n\\end{document}`;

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

function getDefaultTexBaseUrl(): string {
  return new URL('vendor/tikz-tex/', document.baseURI).href;
}

function getDefaultFontBaseUrl(): string {
  return new URL('vendor/tikz-fonts/bakoma/ttf/', document.baseURI).href;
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

function extractSvgElement(html: string): string {
  const fragment = document.createRange().createContextualFragment(html);
  const svg = fragment.querySelector('svg');
  if (!svg) {
    throw new Error('TikZ compilation produced no SVG element.');
  }
  return svg.outerHTML;
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : _m;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function getAttr(attrs: string, name: string): string | undefined {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const m = attrs.match(re);
  return m ? (m[1] ?? m[2]) : undefined;
}

function escapeAttr(val: string): string {
  return val.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

async function loadBrowserFont(
  fontName: string,
  fontBaseUrl: string
): Promise<opentype.Font | null> {
  if (!/^[a-z0-9_-]+$/i.test(fontName)) return null;
  if (parsedFontCache.has(fontName)) {
    return parsedFontCache.get(fontName) ?? null;
  }
  try {
    const base = fontBaseUrl.endsWith('/') ? fontBaseUrl : `${fontBaseUrl}/`;
    const res = await fetch(`${base}${fontName}.ttf`);
    if (!res.ok) {
      parsedFontCache.set(fontName, null);
      return null;
    }
    const ab = await res.arrayBuffer();
    const font = opentype.parse(ab);
    parsedFontCache.set(fontName, font);
    return font;
  } catch {
    parsedFontCache.set(fontName, null);
    return null;
  }
}

async function convertTikzTextToPathsInBrowser(
  svg: string,
  fontBaseUrl: string
): Promise<string> {
  const fontNames = new Set<string>();
  const textTagRe = /<text\b([^>]*)>([\s\S]*?)<\/text>/gi;
  let match: RegExpExecArray | null;
  while ((match = textTagRe.exec(svg)) !== null) {
    const attrs = match[1];
    const styleAttr = getAttr(attrs, 'style') ?? '';
    const rawFamily =
      getAttr(attrs, 'font-family') ??
      styleAttr.match(/font-family\s*:\s*([^;]+)/i)?.[1];
    if (!rawFamily) continue;
    const name = rawFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
    if (name && /^[a-z0-9_-]+$/i.test(name)) {
      fontNames.add(name);
    }
  }

  if (fontNames.size === 0) return svg;

  await Promise.all(Array.from(fontNames, (name) => loadBrowserFont(name, fontBaseUrl)));

  return svg.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (fullMatch, attrs: string, body: string) => {
    const styleAttr = getAttr(attrs, 'style') ?? '';
    const rawFamily =
      getAttr(attrs, 'font-family') ??
      styleAttr.match(/font-family\s*:\s*([^;]+)/i)?.[1];
    if (!rawFamily) return fullMatch;

    const fontName = rawFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
    const font = parsedFontCache.get(fontName);
    if (!font) return fullMatch;

    const rawSize =
      getAttr(attrs, 'font-size') ??
      styleAttr.match(/font-size\s*:\s*([^;]+)/i)?.[1] ??
      '10';
    const fontSize = Number.parseFloat(rawSize);
    if (!Number.isFinite(fontSize) || fontSize <= 0) return fullMatch;

    const x = Number.parseFloat(getAttr(attrs, 'x') ?? '0');
    const y = Number.parseFloat(getAttr(attrs, 'y') ?? '0');
    const dx = Number.parseFloat(getAttr(attrs, 'dx') ?? '0');
    const dy = Number.parseFloat(getAttr(attrs, 'dy') ?? '0');
    const startX = (Number.isFinite(x) ? x : 0) + (Number.isFinite(dx) ? dx : 0);
    const startY = (Number.isFinite(y) ? y : 0) + (Number.isFinite(dy) ? dy : 0);

    const text = decodeXmlEntities(body.replace(/<[^>]+>/g, ''));
    if (!text) return '';

    const pathData = font.getPath(text, startX, startY, fontSize, {kerning: false}).toPathData(3);
    if (!pathData) return '';

    const outAttrs: string[] = [`d="${pathData}"`];
    const fill = getAttr(attrs, 'fill') ?? styleAttr.match(/\bfill\s*:\s*([^;]+)/i)?.[1]?.trim();
    if (fill) outAttrs.push(`fill="${escapeAttr(fill)}"`);
    const fillOpacity =
      getAttr(attrs, 'fill-opacity') ??
      styleAttr.match(/fill-opacity\s*:\s*([^;]+)/i)?.[1]?.trim();
    if (fillOpacity) outAttrs.push(`fill-opacity="${escapeAttr(fillOpacity)}"`);
    const opacity =
      getAttr(attrs, 'opacity') ?? styleAttr.match(/\bopacity\s*:\s*([^;]+)/i)?.[1]?.trim();
    if (opacity) outAttrs.push(`opacity="${escapeAttr(opacity)}"`);
    const stroke =
      getAttr(attrs, 'stroke') ?? styleAttr.match(/\bstroke\s*:\s*([^;]+)/i)?.[1]?.trim();
    outAttrs.push(`stroke="${escapeAttr(stroke || 'none')}"`);
    const strokeWidth =
      getAttr(attrs, 'stroke-width') ??
      styleAttr.match(/stroke-width\s*:\s*([^;]+)/i)?.[1]?.trim();
    if (strokeWidth) outAttrs.push(`stroke-width="${escapeAttr(strokeWidth)}"`);
    const transform = getAttr(attrs, 'transform');
    if (transform) outAttrs.push(`transform="${escapeAttr(transform)}"`);

    return `<path ${outAttrs.join(' ')}/>`;
  });
}

function setCachedResult(key: string, value: BrowserTikzResult): void {
  if (browserSvgCache.has(key)) {
    browserSvgCache.delete(key);
  }
  browserSvgCache.set(key, value);
  if (browserSvgCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = browserSvgCache.keys().next().value;
    if (oldestKey) browserSvgCache.delete(oldestKey);
  }
}

export async function compileTikzInBrowser(
  rawSource: string,
  options: BrowserTikzOptions = {}
): Promise<BrowserTikzResult> {
  if (!rawSource.trim()) {
    throw new Error('Please provide non-empty LaTeX/TikZ source code.');
  }
  if (rawSource.length > MAX_SOURCE_LENGTH) {
    throw new Error('LaTeX/TikZ source exceeds the 200 KB limit.');
  }

  for (const rule of DISALLOWED_TEX_PATTERNS) {
    if (rule.pattern.test(rawSource)) {
      throw new Error(rule.reason);
    }
  }

  const normalized = normalizeTikzSource(rawSource);
  const fullInput = getTexPreamble(normalized) + normalized.body;
  const cacheKey = fastHashHex(fullInput);

  const cached = browserSvgCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const texBaseUrl = options.texBaseUrl ?? getDefaultTexBaseUrl();
  const fontBaseUrl = options.fontBaseUrl ?? getDefaultFontBaseUrl();

  return enqueueRender(async () => {
    const hit = browserSvgCache.get(cacheKey);
    if (hit) return hit;

    options.onProgress?.('Preparing browser TeX worker…');
    const html = await compileInWorker(fullInput, texBaseUrl, options.onProgress);
    const rawSvg = extractSvgElement(html);
    const outlinedSvg = await convertTikzTextToPathsInBrowser(rawSvg, fontBaseUrl);
    const result: BrowserTikzResult = {svg: outlinedSvg, warnings: normalized.warnings};
    setCachedResult(cacheKey, result);
    return result;
  });
}

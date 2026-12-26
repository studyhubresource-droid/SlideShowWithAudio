import {useEffect, useMemo, useState} from 'react';
import {AlertCircle, Loader2} from 'lucide-react';
import {epsToSvg} from 'asymptote-web';
import {looksLikeMermaid, unwrapMarkdownFence} from '../utils/html';
import {MermaidFrame} from './MermaidFrame';
import {PreviewFrame} from './PreviewFrame';
import {SvgPanZoomCanvas} from './SvgPanZoomCanvas';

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

function getAsyBaseUrl(): string {
  return new URL('vendor/asymptote/', document.baseURI).href;
}
const LABEL_LOG_NAME = 'asy-canvas-labels.txt';
const FIELD_SEP = '<<<F>>>';
const ROW_SEP = '<<<R>>>';
const BP_PER_PT = 72 / 72.27;

const asySvgCache = new Map<string, string>();
const asyWebglCache = new Map<string, string>();

let cachedFactory: ModuleFactory | null = null;
let cachedWasmModule: WebAssembly.Module | null = null;
let activeModule: AsymptoteWasmModule | null = null;
let activeModuleDirty = false;
let activeStdout: ((text: string) => void) | null = null;
let activeStderr: ((text: string) => void) | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let jobCounter = 0;

function enqueueAsyRender<T>(task: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(task, task);
  renderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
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

async function ensureFactoryAndWasm(): Promise<{
  factory: ModuleFactory;
  wasmModule: WebAssembly.Module;
}> {
  const absBase = getAsyBaseUrl();
  if (!cachedFactory) {
    const glueUrl = `${absBase}asymptote.js`;
    const mod = (await import(/* @vite-ignore */ glueUrl)) as {default: ModuleFactory};
    cachedFactory = mod.default;
  }
  if (!cachedWasmModule) {
    const res = await fetch(`${absBase}asymptote.wasm`);
    if (!res.ok) {
      throw new Error(`Could not load local Asymptote WebAssembly runtime (HTTP ${res.status}).`);
    }
    const bytes = await res.arrayBuffer();
    cachedWasmModule = await WebAssembly.compile(bytes);
  }
  return {factory: cachedFactory, wasmModule: cachedWasmModule};
}

async function acquireCleanModule(): Promise<{mod: AsymptoteWasmModule; labelHookReady: boolean}> {
  if (activeModule && !activeModuleDirty) {
    const ready = patchPlainLabelAsy(activeModule.FS);
    return {mod: activeModule, labelHookReady: ready};
  }
  const {factory, wasmModule} = await ensureFactoryAndWasm();
  const absBase = getAsyBaseUrl();
  // Wire print/printErr at creation time because Emscripten closes over them inside createAsymptoteModule.
  // Use instantiateWasm with the once-compiled WebAssembly.Module because this glue ignores Module.wasmBinary
  // and requests "asy.wasm" instead of "asymptote.wasm".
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

function isLikely3DAsy(source: string): boolean {
  return (
    /\bimport\s+(?:three|solids|graph3)\b/.test(source) || /\bcurrentprojection\s*=/.test(source)
  );
}

/**
 * Strip Asymptote settings and LaTeX preamble calls that cannot run inside browser WebAssembly
 * (such as `settings.outformat = "pdf"|"svg"|"png"`, external Ghostscript renderers, or
 * `usepackage(...)` under `-tex none`). Computer Modern LaTeX labels are typeset via the local
 * TeX service, which already loads `amsmath`, `amssymb`, and `amstext`.
 */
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

  // Asymptote emits a top-level page-centering `gsave tx ty translate` right after `%%Page: 1 1`.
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

    // Convert Asymptote frame coordinates -> EPS page coordinates -> SVG coordinates (y-down).
    const svgX = sx + metrics.tx - metrics.minX;
    const svgY = metrics.maxY - (sy + metrics.ty);

    // Deduplicate Asymptote's fit() + shipout() double invocation of out().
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

  // Locate the root TikZ coordinate mapping `<g ... transform="translate(GX, GY) scale(1,-1)">`.
  const rootMatch = tikz.inner.match(
    /transform="translate\(\s*([-\d.eE+]+)\s*,\s*([-\d.eE+]+)\s*\)\s*scale\(\s*1\s*,\s*-1\s*\)"/
  );
  if (!rootMatch) return null;
  const gx = Number(rootMatch[1]);
  const gy = Number(rootMatch[2]);
  if (!Number.isFinite(gx) || !Number.isFinite(gy)) return null;

  const [asyX, asyY, asyW, asyH] = asy.viewBox;
  const [vbX, vbY, vbW, vbH] = tikz.viewBox;

  // Map TikZ label bounds (TeX pt) into Asymptote SVG space (bp) to prevent clipping any label.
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

async function compileAsymptotePass(
  code: string,
  wants3D: boolean,
  captureLabels: boolean
): Promise<{rawOutput: string; labels: CapturedAsyLabel[]; metrics: EpsMetrics | null}> {
  const absBase = getAsyBaseUrl();
  const {mod, labelHookReady} = await acquireCleanModule();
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

    // Toggle label interception cleanly per compilation.
    const preamble = labelHookReady
      ? `_asyCanvasCaptureLabels = ${useCapture ? 'true' : 'false'};\n`
      : '';
    mod.FS.writeFile(inputPath, preamble + code);

    // Run with -cd workDir so relative output and label log stay confined inside this job folder
    // without loosening Asymptote's write-directory restriction (-globalwrite).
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
      // Discard poisoned Emscripten module so subsequent renders start clean.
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

let apiAsyLabelsUnavailable =
  typeof window !== 'undefined' && /\.github\.io$/i.test(window.location.hostname);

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

  // Strip wrapping $...$ math delimiters
  if (s.startsWith('$') && s.endsWith('$') && s.length >= 2) {
    s = s.slice(1, -1).trim();
    italic = true;
  }
  s = s.replace(/\$/g, '');

  // Handle sizing & font commands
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

  // Render simple subscripts (_x or _{xy}) and superscripts (^x or ^{xy}) as SVG <tspan>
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
        parts.push(`<tspan font-size="72%" dy="${dy}">${escapeXml(token)}</tspan><tspan dy="${resetDy}">&#8203;</tspan>`);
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
    // Asymptote align: alignX in [-1..1] (-1 = right of point, 1 = left of point), alignY similar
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

async function compileAsymptote(
  source: string,
  wants3D: boolean
): Promise<{output: string; warnings: string[]; usedLatexLabels: boolean}> {
  const {code, warnings} = sanitizeAsyForBrowser(source);
  const pass = await compileAsymptotePass(code, wants3D, true);

  if (wants3D) {
    return {output: pass.rawOutput, warnings, usedLatexLabels: false};
  }

  const baseSvg = epsToSvg(pass.rawOutput);
  if (pass.labels.length === 0 || !pass.metrics) {
    return {output: baseSvg, warnings, usedLatexLabels: false};
  }

  // Typeset captured Asymptote labels with genuine Computer Modern LaTeX when Node backend is available.
  if (!apiAsyLabelsUnavailable) {
    try {
      const res = await fetch('/api/render/asy-labels', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          labels: pass.labels,
          widthBp: pass.metrics.maxX - pass.metrics.minX,
          heightBp: pass.metrics.maxY - pass.metrics.minY,
        }),
      });

      if (res.status === 405 || res.status === 404) {
        apiAsyLabelsUnavailable = true;
      } else if (res.ok) {
        const data = (await res.json()) as {svg?: string | null};
        if (data.svg) {
          const composed = composeAsyAndLatexSvg(baseSvg, data.svg);
          if (composed) {
            return {output: composed, warnings, usedLatexLabels: true};
          }
        }
      }
    } catch {
      apiAsyLabelsUnavailable = true;
    }
  }

  // Clean browser-native math label overlay (zero server required, readable Unicode Greek/subscripts/vectors).
  return {
    output: composeAsyWithBrowserLabels(baseSvg, pass.labels),
    warnings,
    usedLatexLabels: false,
  };
}

interface AsymptoteFrameProps {
  source: string;
  reloadKey: number;
  title?: string | null;
  controlsHidden?: boolean;
  onSvgReady?: (svg: string | null) => void;
  onStageClick?: () => void;
}

export function AsymptoteFrame({
  source,
  reloadKey,
  title,
  controlsHidden = false,
  onSvgReady,
  onStageClick,
}: AsymptoteFrameProps) {
  const [svg, setSvg] = useState<string | null>(null);
  const [webglHtml, setWebglHtml] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'loading-engine' | 'compiling'>('idle');

  const cleanedSource = useMemo(() => unwrapMarkdownFence(source).trim(), [source]);
  const isMisTaggedMermaid = useMemo(() => looksLikeMermaid(cleanedSource), [cleanedSource]);
  const wants3D = useMemo(() => isLikely3DAsy(cleanedSource), [cleanedSource]);
  const fontCssUrl = useMemo(
    () => (typeof window === 'undefined' ? undefined : new URL('vendor/tikz-fonts/fonts.css', document.baseURI).href),
    []
  );

  useEffect(() => {
    let cancelled = false;

    if (!cleanedSource || isMisTaggedMermaid) {
      setSvg(null);
      setWebglHtml(null);
      setWarnings([]);
      setError(null);
      setStatus('idle');
      if (!cleanedSource) onSvgReady?.(null);
      return;
    }

    const cacheKey = `${wants3D ? 'webgl' : 'svg'}:${cleanedSource}`;
    if (wants3D && asyWebglCache.has(cacheKey) && reloadKey === 0) {
      setWebglHtml(asyWebglCache.get(cacheKey)!);
      setSvg(null);
      setError(null);
      setStatus('idle');
      onSvgReady?.(null);
      return;
    }
    if (!wants3D && asySvgCache.has(cacheKey) && reloadKey === 0) {
      const cached = asySvgCache.get(cacheKey)!;
      setSvg(cached);
      setWebglHtml(null);
      setError(null);
      setStatus('idle');
      onSvgReady?.(cached);
      return;
    }

    setError(null);
    setStatus(cachedWasmModule ? 'compiling' : 'loading-engine');

    enqueueAsyRender(async () => {
      if (cancelled) return;
      const result = await compileAsymptote(cleanedSource, wants3D);
      if (cancelled) return;
      if (wants3D) {
        asyWebglCache.set(cacheKey, result.output);
        setWebglHtml(result.output);
        setSvg(null);
        onSvgReady?.(null);
      } else {
        asySvgCache.set(cacheKey, result.output);
        setSvg(result.output);
        setWebglHtml(null);
        onSvgReady?.(result.output);
      }
      setWarnings(result.warnings);
      setStatus('idle');
    }).catch((err: unknown) => {
      if (cancelled) return;
      const message =
        err instanceof Error
          ? err.message
          : typeof err === 'string'
            ? err
            : 'Asymptote compilation failed.';
      setSvg(null);
      setWebglHtml(null);
      setWarnings([]);
      setError(message.trim());
      setStatus('idle');
      onSvgReady?.(null);
    });

    return () => {
      cancelled = true;
    };
  }, [cleanedSource, isMisTaggedMermaid, wants3D, reloadKey, onSvgReady]);

  if (isMisTaggedMermaid) {
    return (
      <MermaidFrame
        source={cleanedSource}
        reloadKey={reloadKey}
        title={title}
        controlsHidden={controlsHidden}
        onSvgReady={onSvgReady}
        onStageClick={onStageClick}
      />
    );
  }

  if (error) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white p-6 overflow-auto">
        <div className="max-w-lg w-full border border-red-200 rounded-lg bg-red-50/70 p-5 text-slate-900">
          <div className="flex items-start gap-2.5">
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-red-900">Asymptote compile error</h3>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-5 text-red-800 max-h-64 overflow-auto">
                {error}
              </pre>
              <p className="mt-3 text-xs text-slate-600">
                Switch to Split or Edit mode to adjust your Asymptote code, or check the page type toggle.
              </p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (status !== 'idle' && !svg && !webglHtml) {
    return (
      <div className="flex flex-col items-center justify-center gap-2.5 w-full h-full bg-white text-slate-500 p-6 text-center">
        <Loader2 className="w-5 h-5 animate-spin text-slate-700" aria-hidden="true" />
        <p className="text-xs font-medium text-slate-700">
          {status === 'loading-engine'
            ? 'Loading local Asymptote engine…'
            : 'Compiling Asymptote with LaTeX labels…'}
        </p>
        {status === 'loading-engine' && (
          <p className="text-[11px] text-slate-400">
            First load caches the bundled WebAssembly runtime in memory.
          </p>
        )}
      </div>
    );
  }

  if (webglHtml) {
    return (
      <div className="relative w-full h-full">
        <PreviewFrame
          html={webglHtml}
          reloadKey={reloadKey}
          title={title ? `${title} — Asymptote 3D` : 'Asymptote 3D view'}
        />
        {!controlsHidden && warnings.length > 0 && (
          <div className="absolute top-3 left-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-amber-900 bg-amber-50/95 border border-amber-200 rounded-md shadow-sm">
            {warnings.join(' · ')}
          </div>
        )}
      </div>
    );
  }

  if (!svg) {
    return (
      <div className="flex items-center justify-center w-full h-full bg-white text-xs text-slate-400">
        Paste Asymptote (.asy) code to render vector graphics
      </div>
    );
  }

  return (
    <div className="relative w-full h-full">
      <SvgPanZoomCanvas
        svg={svg}
        title={title ? `${title} — Asymptote graphic` : 'Live Asymptote vector graphic'}
        fontCssUrl={fontCssUrl}
        resetSignal={reloadKey}
        controlsHidden={controlsHidden}
        onStageClick={onStageClick}
      />
      {!controlsHidden && warnings.length > 0 && (
        <div className="absolute top-3 left-3 max-w-md z-30 px-3 py-1.5 text-[11px] text-amber-900 bg-amber-50/95 border border-amber-200 rounded-md shadow-sm">
          {warnings.join(' · ')}
        </div>
      )}
    </div>
  );
}

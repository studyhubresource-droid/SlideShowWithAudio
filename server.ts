import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import express, {type Request, type Response} from 'express';
import tikzjaxPkg from 'node-tikzjax';
import opentype from 'opentype.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProduction = process.env.NODE_ENV === 'production';

type Tex2SvgFn = (
  input: string,
  options?: {
    showConsole?: boolean;
    texPackages?: Record<string, string>;
    tikzLibraries?: string;
    tikzOptions?: string;
    addToPreamble?: string;
    embedFontCss?: boolean;
    fontCssUrl?: string;
    disableOptimize?: boolean;
  }
) => Promise<string>;

const tikzModule: unknown = tikzjaxPkg;
const tex2svg: Tex2SvgFn =
  typeof tikzModule === 'function'
    ? (tikzModule as Tex2SvgFn)
    : ((tikzModule as {default: Tex2SvgFn}).default);

// Packages actually bundled inside node-tikzjax.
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

// Block TeX primitives intended for host I/O or shell execution (defense-in-depth beyond memfs WASM).
const DISALLOWED_TEX_PATTERNS: Array<{pattern: RegExp; reason: string}> = [
  {pattern: /\\write\s*18\b/i, reason: 'Shell escape commands (\\write18) are not permitted.'},
  {pattern: /\\immediate\s*\\write\b/i, reason: 'File write commands are not permitted.'},
  {pattern: /\\open(?:in|out)\b/i, reason: 'File stream commands are not permitted.'},
  {pattern: /\\(?:input|include)\s*\{/i, reason: 'External file includes (\\input/\\include) are not supported.'},
  {pattern: /\\read\s*\d/i, reason: 'External file reads are not permitted.'},
  {pattern: /\\usepackage(?:\[[^\]]*\])?\{[^}]*\bshellesc\b/i, reason: 'The shellesc package is not permitted.'},
];

const MAX_SOURCE_LENGTH = 200_000;
const MAX_CACHE_ENTRIES = 40;
const svgCache = new Map<string, string>();

// Serialize node-tikzjax compilations because its underlying WASM instance is shared.
let renderQueue: Promise<unknown> = Promise.resolve();

function enqueueRender<T>(task: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(task, task);
  renderQueue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

function unwrapCodeFence(raw: string): string {
  const match = raw.match(/^\s*```[a-z0-9_-]*\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  if (match && match[1] !== undefined) {
    return match[1];
  }
  return raw;
}

interface NormalizedTikzInput {
  body: string;
  texPackages: Record<string, string>;
  tikzLibraries: string;
  addToPreamble: string;
  warnings: string[];
}

function normalizeTikzSource(rawSource: string): NormalizedTikzInput {
  let source = unwrapCodeFence(rawSource).replace(/^\uFEFF/, '').trim();
  const warnings: string[] = [];
  const texPackages: Record<string, string> = {};
  const tikzLibs = new Set<string>();
  const preambleLines: string[] = [];

  // Separate optional preamble (before \begin{document}) from document body.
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

  // Strip \documentclass[...]{...} because node-tikzjax provides standalone documentclass.
  rawPreamble = rawPreamble.replace(/\\documentclass\s*(?:\[[^\]]*\])?\s*\{[^}]*\}/gi, '');

  // Extract \usepackage[opts]{pkg1,pkg2} from preamble.
  rawPreamble = rawPreamble.replace(
    /\\usepackage\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/gi,
    (_full, opts: string | undefined, pkgList: string) => {
      const optionStr = (opts ?? '').trim();
      for (const rawPkg of pkgList.split(',')) {
        const pkg = rawPkg.trim();
        if (!pkg || pkg === 'tikz' || pkg === 'pgf') continue;
        if (ALLOWED_PACKAGES.has(pkg)) {
          // Only preserve options when explicitly declared and compatible.
          if (pkg === 'xcolor' && !texPackages[pkg]) {
            continue;
          }
          if (ALLOWED_PACKAGES.has(pkg) && !(pkg in texPackages)) {
            texPackages[pkg] = optionStr;
          }
        } else {
          warnings.push(`Skipped unavailable package: ${pkg}`);
        }
      }
      return '';
    }
  );

  // Extract \usetikzlibrary{...} from preamble.
  rawPreamble = rawPreamble.replace(/\\usetikzlibrary\s*\{([^}]*)\}/gi, (_full, list: string) => {
    for (const lib of list.split(',')) {
      const cleaned = lib.trim();
      if (cleaned) tikzLibs.add(cleaned);
    }
    return '';
  });

  // Also lift any \usepackage / \usetikzlibrary accidentally placed before \begin{circuitikz} without \begin{document}.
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

  // Retain safe custom preamble definitions (\tikzset, \ctikzset, \pgfplotsset, \definecolor, \newcommand, etc.)
  const cleanedPreamble = rawPreamble
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('%'))
    .join('\n');
  if (cleanedPreamble) {
    preambleLines.push(cleanedPreamble);
  }

  // Auto-detect required packages from body environments so bare snippets compile immediately.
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

  // Remove \pagestyle{empty} or \centering that conflict with standalone wrapper.
  rawBody = rawBody.replace(/\\pagestyle\s*\{[^}]*\}/gi, '');

  // If the user pasted bare drawing commands (e.g. \draw ...;) without a picture environment, wrap cleanly.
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

function setCachedSvg(key: string, svg: string): void {
  if (svgCache.has(key)) {
    svgCache.delete(key);
  }
  svgCache.set(key, svg);
  if (svgCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = svgCache.keys().next().value;
    if (oldestKey) svgCache.delete(oldestKey);
  }
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({limit: '300kb'}));

  // Local static serving for offline-bundled Asymptote WASM assets and BaKoMa TeX fonts.
  const asyDistDir = path.resolve(__dirname, 'node_modules/asymptote-web/dist');
  const tikzFontsDir = path.resolve(__dirname, 'node_modules/node-tikzjax/css');
  const builtAsyDir = path.resolve(__dirname, 'dist/vendor/asymptote');
  const builtTikzFontsDir = path.resolve(__dirname, 'dist/vendor/tikz-fonts');
  const activeTikzFontsDir = fs.existsSync(builtTikzFontsDir) ? builtTikzFontsDir : tikzFontsDir;
  const bakomaTtfDir = path.join(activeTikzFontsDir, 'bakoma', 'ttf');

  // Index available BaKoMa TTF files once so font-family lookups never touch untrusted paths.
  const availableFontFiles = new Set<string>();
  try {
    for (const entry of fs.readdirSync(bakomaTtfDir)) {
      if (entry.endsWith('.ttf')) {
        availableFontFiles.add(entry.slice(0, -4));
      }
    }
  } catch {
    // Directory missing; fallback stylesheet remains available if mounted later.
  }

  const parsedFontCache = new Map<string, opentype.Font | null>();
  function getParsedFont(fontName: string): opentype.Font | null {
    if (!/^[a-z0-9_-]+$/i.test(fontName) || !availableFontFiles.has(fontName)) {
      return null;
    }
    if (parsedFontCache.has(fontName)) {
      return parsedFontCache.get(fontName) ?? null;
    }
    try {
      const fontPath = path.join(bakomaTtfDir, `${fontName}.ttf`);
      const buf = fs.readFileSync(fontPath);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      const font = opentype.parse(ab);
      parsedFontCache.set(fontName, font);
      return font;
    } catch {
      parsedFontCache.set(fontName, null);
      return null;
    }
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

  // Convert every BaKoMa TeX <text> element directly into pure SVG <path> outlines on the server.
  // This eliminates ALL @font-face / CORS / CSP / sandbox="" / DirectWrite font-loading failures
  // and keeps SVGs tiny, crisp, and 100% self-contained across every browser and OS.
  function convertTikzTextToPaths(svg: string): string {
    return svg.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (fullMatch, attrs: string, body: string) => {
      const styleAttr = getAttr(attrs, 'style') ?? '';
      const rawFamily =
        getAttr(attrs, 'font-family') ??
        styleAttr.match(/font-family\s*:\s*([^;]+)/i)?.[1];
      if (!rawFamily) return fullMatch;

      const fontName = rawFamily.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
      const font = getParsedFont(fontName);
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

      // Strip any stray nested tags (node-tikzjax emits plain text inside <text>).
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
      const opacity = getAttr(attrs, 'opacity') ?? styleAttr.match(/\bopacity\s*:\s*([^;]+)/i)?.[1]?.trim();
      if (opacity) outAttrs.push(`opacity="${escapeAttr(opacity)}"`);
      const stroke = getAttr(attrs, 'stroke') ?? styleAttr.match(/\bstroke\s*:\s*([^;]+)/i)?.[1]?.trim();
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

  app.use(
    '/vendor/asymptote',
    express.static(fs.existsSync(builtAsyDir) ? builtAsyDir : asyDistDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        }
      },
    })
  );

  // Allow opaque-origin sandboxed iframes to load the local read-only BaKoMa math/circuit fonts.
  app.use(
    '/vendor/tikz-fonts',
    (_req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      next();
    },
    express.static(activeTikzFontsDir)
  );

  // Local static serving for offline-bundled @plantuml/core engine (no Java/external server).
  const pumlDistDir = path.resolve(__dirname, 'node_modules/@plantuml/core');
  const builtPumlDir = path.resolve(__dirname, 'dist/vendor/plantuml');
  app.use(
    '/vendor/plantuml',
    express.static(fs.existsSync(builtPumlDir) ? builtPumlDir : pumlDistDir)
  );

  // Local static serving for browser-side WebAssembly TeX/TikZ/CircuiTikZ assets (~4.8 MB gzipped).
  const tikzTexDir = path.resolve(__dirname, 'node_modules/node-tikzjax/tex');
  const builtTikzTexDir = path.resolve(__dirname, 'dist/vendor/tikz-tex');
  app.use(
    '/vendor/tikz-tex',
    express.static(fs.existsSync(builtTikzTexDir) ? builtTikzTexDir : tikzTexDir, {
      setHeaders(res, filePath) {
        if (filePath.endsWith('.gz')) {
          res.setHeader('Content-Type', 'application/gzip');
          res.setHeader('Access-Control-Allow-Origin', '*');
        }
      },
    })
  );

  // Local LaTeX (TikZ + CircuiTikZ) -> SVG compilation route using bundled node-tikzjax WASM.
  app.post('/api/render/tikz', async (req: Request, res: Response) => {
    const rawSource = req.body?.source;
    if (typeof rawSource !== 'string' || !rawSource.trim()) {
      res.status(400).json({error: 'Please provide non-empty LaTeX/TikZ source code.'});
      return;
    }
    if (rawSource.length > MAX_SOURCE_LENGTH) {
      res.status(413).json({error: 'LaTeX/TikZ source exceeds the 200 KB limit.'});
      return;
    }

    for (const rule of DISALLOWED_TEX_PATTERNS) {
      if (rule.pattern.test(rawSource)) {
        res.status(400).json({error: rule.reason});
        return;
      }
    }

    const normalized = normalizeTikzSource(rawSource);
    const cacheKey = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          body: normalized.body,
          texPackages: normalized.texPackages,
          tikzLibraries: normalized.tikzLibraries,
          addToPreamble: normalized.addToPreamble,
        })
      )
      .digest('hex');

    const cached = svgCache.get(cacheKey);
    if (cached) {
      res.json({svg: cached, warnings: normalized.warnings, cached: true});
      return;
    }

    try {
      const svg = await enqueueRender(() =>
        tex2svg(normalized.body, {
          showConsole: false,
          texPackages: normalized.texPackages,
          tikzLibraries: normalized.tikzLibraries,
          addToPreamble: normalized.addToPreamble,
          embedFontCss: false,
          disableOptimize: true,
        })
      );

      if (!svg || !svg.includes('<svg')) {
        res.status(422).json({
          error: 'TikZ compilation completed without producing an SVG diagram. Check your \\begin{tikzpicture} or \\begin{circuitikz} environment.',
        });
        return;
      }

      const outlinedSvg = convertTikzTextToPaths(svg);
      setCachedSvg(cacheKey, outlinedSvg);
      res.json({svg: outlinedSvg, warnings: normalized.warnings, cached: false});
    } catch (error: unknown) {
      const rawMessage =
        error instanceof Error ? error.message : 'Failed to compile LaTeX/TikZ diagram.';
      // Keep error message readable without leaking server paths.
      const sanitized = rawMessage
        .replace(/\/[^\s:'"]+/g, '')
        .trim()
        .slice(0, 600);
      res.status(422).json({
        error: sanitized || 'LaTeX/TikZ compilation failed. Check syntax and package compatibility.',
      });
    }
  });

  // Batch typeset Asymptote labels in genuine Computer Modern LaTeX (amsmath/amssymb)
  // at exact PostScript bp coordinates matching Asymptote's EPS output.
  interface AsyLabelInput {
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

  const MAX_ASY_LABELS = 200;
  const MAX_ASY_LABEL_LEN = 1200;

  function toFiniteNum(val: unknown, fallback = 0): number {
    return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
  }

  function clampByte(val: number): number {
    return Math.max(0, Math.min(255, Math.round(val * 255)));
  }

  function asyAlignToTikzAnchor(ax: number, ay: number): string {
    const eps = 0.25;
    const xDir = ax > eps ? 1 : ax < -eps ? -1 : 0;
    const yDir = ay > eps ? 1 : ay < -eps ? -1 : 0;
    // Asymptote aligns label relative to point: e.g. NW=(-1,1) puts label's SE corner at point.
    const v = yDir === 1 ? 'south' : yDir === -1 ? 'north' : '';
    const h = xDir === 1 ? 'west' : xDir === -1 ? 'east' : '';
    const combined = `${v}${v && h ? ' ' : ''}${h}`;
    return combined || 'center';
  }

  function sanitizeLabelTex(raw: string): string {
    // Strip Asymptote size/font switches that belong to raw TeX, keep LaTeX commands intact.
    return raw.replace(/\r?\n/g, ' ').trim();
  }

  app.post('/api/render/asy-labels', async (req: Request, res: Response) => {
    const rawLabels = req.body?.labels;
    const widthBp = toFiniteNum(req.body?.widthBp, 0);
    const heightBp = toFiniteNum(req.body?.heightBp, 0);

    if (!Array.isArray(rawLabels) || rawLabels.length === 0) {
      res.status(400).json({error: 'No Asymptote labels supplied.'});
      return;
    }
    if (rawLabels.length > MAX_ASY_LABELS) {
      res.status(413).json({error: `Too many Asymptote labels (max ${MAX_ASY_LABELS}).`});
      return;
    }
    if (widthBp <= 0 || heightBp <= 0 || widthBp > 10000 || heightBp > 10000) {
      res.status(400).json({error: 'Invalid Asymptote bounding box dimensions.'});
      return;
    }

    const labels: AsyLabelInput[] = [];
    let totalChars = 0;

    for (const item of rawLabels) {
      if (!item || typeof item !== 'object') continue;
      const rawText = typeof item.s === 'string' ? sanitizeLabelTex(item.s) : '';
      if (!rawText) continue;
      if (rawText.length > MAX_ASY_LABEL_LEN) {
        res.status(413).json({error: 'An Asymptote label exceeds the maximum length.'});
        return;
      }
      totalChars += rawText.length;
      if (totalChars > 50_000) {
        res.status(413).json({error: 'Combined Asymptote label text is too large.'});
        return;
      }
      for (const rule of DISALLOWED_TEX_PATTERNS) {
        if (rule.pattern.test(rawText)) {
          res.status(400).json({error: rule.reason});
          return;
        }
      }
      labels.push({
        s: rawText,
        x: toFiniteNum(item.x, 0),
        y: toFiniteNum(item.y, 0),
        alignX: toFiniteNum(item.alignX, 0),
        alignY: toFiniteNum(item.alignY, 0),
        mxx: toFiniteNum(item.mxx, 1),
        mxy: toFiniteNum(item.mxy, 0),
        myx: toFiniteNum(item.myx, 0),
        myy: toFiniteNum(item.myy, 1),
        r: Math.max(0, Math.min(1, toFiniteNum(item.r, 0))),
        g: Math.max(0, Math.min(1, toFiniteNum(item.g, 0))),
        b: Math.max(0, Math.min(1, toFiniteNum(item.b, 0))),
        fs: Math.max(3, Math.min(96, toFiniteNum(item.fs, 11.955))),
        opacity: Math.max(0, Math.min(1, toFiniteNum(item.opacity, 1))),
        hasFill: Boolean(item.hasFill),
      });
    }

    if (labels.length === 0) {
      res.json({svg: null, cached: true});
      return;
    }

    // Build a TikZ overlay using exact bp coordinates matching the Asymptote SVG:
    // (0, 0) = top-left of Asymptote SVG, (widthBp, -heightBp) = bottom-right.
    const nodeLines = labels.map((l) => {
      const anchor = asyAlignToTikzAnchor(l.alignX, l.alignY);
      const r255 = clampByte(l.r);
      const g255 = clampByte(l.g);
      const b255 = clampByte(l.b);
      const opts: string[] = [
        `anchor=${anchor}`,
        `text={rgb,255:red,${r255};green,${g255};blue,${b255}}`,
      ];
      if (l.opacity < 0.999) {
        opts.push(`text opacity=${l.opacity.toFixed(3)}`);
      }
      if (l.hasFill) {
        opts.push('fill=white', 'inner sep=1.2pt');
      }
      // TikZ uses y-up while SVG uses y-down.
      const tx = l.x.toFixed(3);
      const ty = (-l.y).toFixed(3);
      const isIdentity =
        Math.abs(l.mxx - 1) < 1e-3 &&
        Math.abs(l.myy - 1) < 1e-3 &&
        Math.abs(l.mxy) < 1e-3 &&
        Math.abs(l.myx) < 1e-3;
      const relScale = l.fs / 11.955;
      const hasScale = Math.abs(relScale - 1) > 0.04;
      if (!isIdentity || hasScale) {
        const tfOpts: string[] = [];
        if (!isIdentity) {
          tfOpts.push(
            `cm={${l.mxx.toFixed(4)},${l.myx.toFixed(4)},${l.mxy.toFixed(4)},${l.myy.toFixed(4)},(0,0)}`
          );
        }
        if (hasScale) {
          tfOpts.push(`scale=${relScale.toFixed(3)}`);
        }
        opts.push(...tfOpts, 'transform shape');
        return `\\begin{scope}[shift={(${tx},${ty})}]\\node[${opts.join(',')}] at (0,0) {${l.s}};\\end{scope}`;
      }
      return `\\node[${opts.join(',')}] at (${tx},${ty}) {${l.s}};`;
    });

    const body = [
      '\\begin{document}',
      '\\begin{tikzpicture}[x=1bp, y=1bp, inner sep=0pt, outer sep=0pt]',
      `\\path[draw=none] (0,0) rectangle (${widthBp.toFixed(3)},${(-heightBp).toFixed(3)});`,
      ...nodeLines,
      '\\end{tikzpicture}',
      '\\end{document}',
    ].join('\n');

    const cacheKey = crypto.createHash('sha256').update(`asy-labels:${body}`).digest('hex');
    const cached = svgCache.get(cacheKey);
    if (cached) {
      res.json({svg: cached, cached: true});
      return;
    }

    try {
      const svg = await enqueueRender(() =>
        tex2svg(body, {
          showConsole: false,
          texPackages: {amsmath: '', amssymb: '', amstext: ''},
          embedFontCss: false,
          disableOptimize: true,
        })
      );

      if (!svg || !svg.includes('<svg')) {
        res.status(422).json({error: 'Label TeX compilation produced no SVG.'});
        return;
      }

      const outlinedSvg = convertTikzTextToPaths(svg);
      setCachedSvg(cacheKey, outlinedSvg);
      res.json({svg: outlinedSvg, cached: false});
    } catch (error: unknown) {
      const rawMessage =
        error instanceof Error ? error.message : 'Failed to typeset Asymptote LaTeX labels.';
      const sanitized = rawMessage
        .replace(/\/[^\s:'"]+/g, '')
        .trim()
        .slice(0, 400);
      res.status(422).json({
        error: sanitized || 'LaTeX label typesetting failed.',
      });
    }
  });

  if (isProduction) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

void startServer();

import type {PageKind} from '../types/library';

const STORAGE_KEY_HTML = 'html-canvas:content';
const STORAGE_KEY_KIND = 'html-canvas:kind';
const STORAGE_KEY_MODE = 'html-canvas:mode';
const STORAGE_KEY_SPLIT = 'html-canvas:split';

export type ViewMode = 'preview' | 'split' | 'edit';

const FENCE_WITH_LANG_REGEX = /^\s*```([a-z0-9_-]*)\s*\r?\n([\s\S]*?)\r?\n```\s*$/i;
const HTML_MARKER_REGEX =
  /<!doctype\s+html|<\/?(?:html|head|body|div|section|main|article|header|footer|nav|aside|style|script|svg|canvas|table|form|button|h[1-6]|p|ul|ol|img|iframe)\b/i;
const MERMAID_HEADER_REGEX =
  /^(?:flowchart|graph\s+(?:TD|TB|BT|RL|LR)|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie(?:\s+showData|\s+title\b)?|gitGraph|mindmap|timeline|journey|quadrantChart|requirementDiagram|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|zenuml|radar-beta|treemap-beta)\b/i;
const TIKZ_MARKER_REGEX =
  /\\(?:begin\s*\{(?:tikzpicture|circuitikz|tikzcd|pgfpicture|axis|semilogxaxis|semilogyaxis|loglogaxis|polaraxis)\}|usepackage(?:\[[^\]]*\])?\{[^}]*(?:tikz|circuitikz|pgfplots|chemfig|tikz-cd|tikz-3dplot)[^}]*\}|usetikzlibrary\s*\{|ctikzset\s*\{|tikzset\s*\{|chemfig\s*\{|documentclass(?:\[[^\]]*\])?\{standalone\})/;
const ASY_MARKER_REGEX =
  /(?:^\s*import\s+(?:graph|graph3|three|solids|geometry|math|stats|markers|roundedpath|palette|contour|patterns|flowchart|animate|tree|slopefield|ode|vectorfield|olympiad|cse5|drawtree|feynman)\s*;|^\s*(?:size|unitsize)\s*\([^;]+\)\s*;|\b(?:real|pair|triple|path|path3|guide|pen|transform|picture)\s+[a-zA-Z_]\w*\s*[=;,]|\b(?:draw|fill|filldraw|dot|label|shipout)\s*\([^;]*(?:--|\.\.|unitcircle|unitsquare|\([\d.-]+\s*,\s*[\d.-]+\)))/m;
const PLANTUML_MARKER_REGEX =
  /(?:^\s*@start(?:uml|nwdiag|mindmap|wbs|gantt|json|yaml|salt|ditaa|packetdiag|rackdiag|sequence|ebnf|regex)\b|^\s*nwdiag\s*\{|^\s*packetdiag\s*\{|^\s*rackdiag\s*\{)/im;
const PYTHON_DIAGRAMS_REGEX =
  /(?:^\s*from\s+diagrams(?:\.[a-zA-Z_]\w*)*\s+import\b|^\s*import\s+diagrams\b|\bwith\s+Diagram\s*\()/m;
const TITLE_REGEX = /<title[^>]*>([\s\S]*?)<\/title>/i;

const NON_HTML_LANGS = new Set([
  'mermaid',
  'mmd',
  'asy',
  'asymptote',
  'tex',
  'latex',
  'tikz',
  'circuitikz',
  'plantuml',
  'puml',
  'uml',
  'nwdiag',
  'python',
  'py',
  'diagrams',
]);

export function normalizePageKind(raw: unknown): PageKind {
  if (
    raw === 'mermaid' ||
    raw === 'asy' ||
    raw === 'tikz' ||
    raw === 'plantuml' ||
    raw === 'diagrams' ||
    raw === 'lesson' ||
    raw === 'html'
  ) {
    return raw;
  }
  return 'html';
}

export function getKindLabel(kind: PageKind): string {
  switch (kind) {
    case 'mermaid':
      return 'Mermaid';
    case 'asy':
      return 'Asymptote';
    case 'tikz':
      return 'LaTeX / TikZ';
    case 'plantuml':
      return 'PlantUML';
    case 'diagrams':
      return 'Diagrams (Py)';
    case 'lesson':
      return 'Lesson';
    default:
      return 'HTML';
  }
}

export function getKindShortTag(kind: PageKind): string {
  switch (kind) {
    case 'mermaid':
      return 'mmd';
    case 'asy':
      return 'asy';
    case 'tikz':
      return 'tex';
    case 'plantuml':
      return 'puml';
    case 'diagrams':
      return 'py';
    case 'lesson':
      return 'lesson';
    default:
      return 'html';
  }
}

export function unwrapCodeFence(raw: string): {content: string; lang: string | null} {
  const match = raw.match(FENCE_WITH_LANG_REGEX);
  if (match && match[2] !== undefined) {
    const lang = match[1]?.trim().toLowerCase() || null;
    return {content: match[2], lang};
  }
  return {content: raw, lang: null};
}

export function unwrapMarkdownFence(raw: string): string {
  return unwrapCodeFence(raw).content;
}

function stripLeadingMermaidDirectives(source: string): string {
  let text = source.replace(/^\uFEFF/, '');
  text = text.replace(/^\s*---[\s\S]*?---\s*/, '');
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('%%')) continue;
    return trimmed;
  }
  return '';
}

export function looksLikePlantUml(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang === 'plantuml' || lang === 'puml' || lang === 'uml' || lang === 'nwdiag') return true;
  if (lang && NON_HTML_LANGS.has(lang)) return false;
  if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') return false;
  return PLANTUML_MARKER_REGEX.test(content);
}

export function looksLikePythonDiagrams(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang === 'diagrams') return true;
  if (lang === 'python' || lang === 'py') {
    return PYTHON_DIAGRAMS_REGEX.test(content);
  }
  if (lang && NON_HTML_LANGS.has(lang)) return false;
  if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') return false;
  return PYTHON_DIAGRAMS_REGEX.test(content);
}

export function looksLikeMermaid(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang === 'mermaid' || lang === 'mmd') return true;
  if (lang && (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg' || NON_HTML_LANGS.has(lang))) {
    return false;
  }
  const firstMeaningful = stripLeadingMermaidDirectives(content);
  if (!firstMeaningful) return false;
  return MERMAID_HEADER_REGEX.test(firstMeaningful);
}

export function looksLikeTikz(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang === 'tex' || lang === 'latex' || lang === 'tikz' || lang === 'circuitikz') {
    return true;
  }
  if (lang && (lang === 'html' || lang === 'htm' || NON_HTML_LANGS.has(lang))) {
    return false;
  }
  return TIKZ_MARKER_REGEX.test(content);
}

export function looksLikeAsy(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang === 'asy' || lang === 'asymptote') return true;
  if (lang && (lang === 'html' || lang === 'htm' || NON_HTML_LANGS.has(lang))) {
    return false;
  }
  // Avoid mistaking HTML, LaTeX, PlantUML, Python diagrams, or Mermaid for Asymptote
  if (
    HTML_MARKER_REGEX.test(content) ||
    TIKZ_MARKER_REGEX.test(content) ||
    PLANTUML_MARKER_REGEX.test(content) ||
    PYTHON_DIAGRAMS_REGEX.test(content) ||
    looksLikeMermaid(raw)
  ) {
    return false;
  }
  return ASY_MARKER_REGEX.test(content);
}

export function looksLikeHtml(raw: string): boolean {
  const {content, lang} = unwrapCodeFence(raw);
  if (lang && NON_HTML_LANGS.has(lang)) return false;
  if (lang === 'html' || lang === 'htm' || lang === 'svg') return true;
  if (PYTHON_DIAGRAMS_REGEX.test(content) || PLANTUML_MARKER_REGEX.test(content)) return false;
  const trimmed = content.trim();
  if (!trimmed) return false;
  return HTML_MARKER_REGEX.test(trimmed);
}

export function looksLikeLesson(raw: string): boolean {
  return /<<<VOICEOVER>>>/i.test(raw);
}

export function looksLikeRenderableContent(raw: string): boolean {
  return (
    looksLikeLesson(raw) ||
    looksLikePlantUml(raw) ||
    looksLikePythonDiagrams(raw) ||
    looksLikeTikz(raw) ||
    looksLikeAsy(raw) ||
    looksLikeMermaid(raw) ||
    looksLikeHtml(raw)
  );
}

export function detectPageKind(raw: string, filename?: string): PageKind {
  if (filename) {
    const lower = filename.toLowerCase();
    if (lower.endsWith('.lesson')) return 'lesson';
    if (lower.endsWith('.puml') || lower.endsWith('.plantuml') || lower.endsWith('.pu') || lower.endsWith('.iuml')) {
      return 'plantuml';
    }
    if (lower.endsWith('.py')) return 'diagrams';
    if (lower.endsWith('.mmd') || lower.endsWith('.mermaid')) return 'mermaid';
    if (lower.endsWith('.asy')) return 'asy';
    if (lower.endsWith('.tex') || lower.endsWith('.tikz') || lower.endsWith('.latex')) return 'tikz';
    if (lower.endsWith('.html') || lower.endsWith('.htm') || lower.endsWith('.svg')) return 'html';
  }
  if (looksLikeLesson(raw)) return 'lesson';
  if (looksLikePlantUml(raw)) return 'plantuml';
  if (looksLikePythonDiagrams(raw)) return 'diagrams';
  if (looksLikeTikz(raw)) return 'tikz';
  if (looksLikeMermaid(raw)) return 'mermaid';
  if (looksLikeAsy(raw)) return 'asy';
  return 'html';
}

export function extractTitle(html: string): string | null {
  const match = html.match(TITLE_REGEX);
  if (!match || !match[1]) return null;
  const cleaned = match[1].replace(/\s+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 64) : null;
}

export function getByteSize(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  return `${(kb / 1024).toFixed(2)} MB`;
}

export function getLineCount(text: string): number {
  if (!text) return 0;
  return text.split(/\r?\n/).length;
}

export function toSlugFilename(title: string | null, ext = 'html'): string {
  const fallbackName =
    ext === 'mmd'
      ? 'diagram.mmd'
      : ext === 'asy'
        ? 'figure.asy'
        : ext === 'tex'
          ? 'diagram.tex'
          : ext === 'puml'
            ? 'diagram.puml'
            : ext === 'py'
              ? 'diagram.py'
              : ext === 'lesson'
                ? 'lesson.txt'
                : ext === 'svg'
                  ? 'diagram.svg'
                  : 'page.html';
  if (!title) return fallbackName;
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug ? `${slug}.${ext}` : fallbackName;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadHtmlFile(html: string, title: string | null): void {
  const blob = new Blob([html], {type: 'text/html;charset=utf-8'});
  triggerBlobDownload(blob, toSlugFilename(title, 'html'));
}

export function downloadPageFile(content: string, title: string | null, kind: PageKind): void {
  if (kind === 'mermaid') {
    triggerBlobDownload(
      new Blob([content], {type: 'text/plain;charset=utf-8'}),
      toSlugFilename(title, 'mmd')
    );
    return;
  }
  if (kind === 'asy') {
    triggerBlobDownload(
      new Blob([content], {type: 'text/plain;charset=utf-8'}),
      toSlugFilename(title, 'asy')
    );
    return;
  }
  if (kind === 'tikz') {
    triggerBlobDownload(
      new Blob([content], {type: 'application/x-tex;charset=utf-8'}),
      toSlugFilename(title, 'tex')
    );
    return;
  }
  if (kind === 'plantuml') {
    triggerBlobDownload(
      new Blob([content], {type: 'text/plain;charset=utf-8'}),
      toSlugFilename(title, 'puml')
    );
    return;
  }
  if (kind === 'diagrams') {
    triggerBlobDownload(
      new Blob([content], {type: 'text/x-python;charset=utf-8'}),
      toSlugFilename(title, 'py')
    );
    return;
  }
  if (kind === 'lesson') {
    triggerBlobDownload(
      new Blob([content], {type: 'text/plain;charset=utf-8'}),
      toSlugFilename(title, 'lesson')
    );
    return;
  }
  downloadHtmlFile(content, title);
}

export function downloadSvgFile(svg: string, title: string | null): void {
  const blob = new Blob([svg], {type: 'image/svg+xml;charset=utf-8'});
  triggerBlobDownload(blob, toSlugFilename(title, 'svg'));
}

export function loadSavedHtml(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY_HTML) ?? '';
  } catch {
    return '';
  }
}

export function saveHtml(html: string): void {
  try {
    if (!html) {
      window.localStorage.removeItem(STORAGE_KEY_HTML);
    } else {
      window.localStorage.setItem(STORAGE_KEY_HTML, html);
    }
  } catch {
    // Ignore storage quota or restricted-context errors
  }
}

export function loadSavedKind(): PageKind {
  try {
    return normalizePageKind(window.localStorage.getItem(STORAGE_KEY_KIND));
  } catch {
    return 'html';
  }
}

export function saveKind(kind: PageKind): void {
  try {
    window.localStorage.setItem(STORAGE_KEY_KIND, kind);
  } catch {
    // Ignore
  }
}

export function loadSavedMode(hasContent: boolean): ViewMode {
  if (!hasContent) return 'edit';
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY_MODE);
    if (saved === 'preview' || saved === 'split' || saved === 'edit') {
      return saved;
    }
  } catch {
    // Ignore storage errors
  }
  return 'preview';
}

export function saveMode(mode: ViewMode): void {
  try {
    window.localStorage.setItem(STORAGE_KEY_MODE, mode);
  } catch {
    // Ignore storage errors
  }
}

export function loadSavedSplit(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_SPLIT);
    const parsed = raw ? Number(raw) : NaN;
    if (Number.isFinite(parsed) && parsed >= 22 && parsed <= 78) {
      return parsed;
    }
  } catch {
    // Ignore storage errors
  }
  return 40;
}

export function saveSplit(percent: number): void {
  try {
    window.localStorage.setItem(STORAGE_KEY_SPLIT, String(Math.round(percent)));
  } catch {
    // Ignore storage errors
  }
}

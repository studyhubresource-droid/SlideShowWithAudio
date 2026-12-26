import type {AutoNameSuggestion, PageKind} from '../types/library';
import {detectPageKind, unwrapMarkdownFence} from './html';

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  rarr: '→',
  larr: '←',
  times: '×',
  divide: '÷',
};

const MERMAID_TYPE_LABELS: Array<[RegExp, string]> = [
  [/^flowchart\b|^graph\b/i, 'Flowchart Diagram'],
  [/^sequenceDiagram\b/i, 'Sequence Diagram'],
  [/^classDiagram\b/i, 'Class Diagram'],
  [/^stateDiagram/i, 'State Diagram'],
  [/^erDiagram\b/i, 'ER Diagram'],
  [/^gantt\b/i, 'Gantt Chart'],
  [/^pie\b/i, 'Pie Chart'],
  [/^gitGraph\b/i, 'Git Graph'],
  [/^mindmap\b/i, 'Mindmap'],
  [/^timeline\b/i, 'Timeline'],
  [/^journey\b/i, 'User Journey'],
  [/^quadrantChart\b/i, 'Quadrant Chart'],
  [/^requirementDiagram\b/i, 'Requirement Diagram'],
  [/^C4/i, 'C4 Architecture'],
  [/^sankey-beta\b/i, 'Sankey Diagram'],
  [/^xychart-beta\b/i, 'XY Chart'],
  [/^block-beta\b/i, 'Block Diagram'],
  [/^kanban\b/i, 'Kanban Board'],
  [/^architecture-beta\b/i, 'Architecture Diagram'],
];

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        return String.fromCodePoint(code);
      }
      return full;
    }
    return NAMED_ENTITIES[lower] ?? full;
  });
}

function stripTagsAndClean(raw: string): string {
  const withoutTags = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(withoutTags).replace(/\s+/g, ' ').trim();
}

function extractFirstMatch(html: string, regex: RegExp): string | null {
  const match = html.match(regex);
  if (!match || !match[1]) return null;
  const cleaned = stripTagsAndClean(match[1]);
  return cleaned.length > 0 ? cleaned : null;
}

function extractMetaContent(html: string, names: string[]): string | null {
  for (const name of names) {
    const patternA = new RegExp(
      `<meta[^>]+(?:name|property)=["']${name}["'][^>]+content=["']([^"']+)["'][^>]*>`,
      'i'
    );
    const patternB = new RegExp(
      `<meta[^>]+content=["']([^"']+)["'][^>]+(?:name|property)=["']${name}["'][^>]*>`,
      'i'
    );
    const hit = html.match(patternA)?.[1] ?? html.match(patternB)?.[1];
    if (hit) {
      const cleaned = decodeEntities(hit).replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function cleanFileLabel(filename?: string): string | null {
  if (!filename) return null;
  const base = filename
    .replace(/\.(html?|svg|mmd|mermaid|asy|tex|tikz|latex|puml|plantuml|pu|iuml|py|txt)$/i, '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!base) return null;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function truncateLabel(text: string, maxLength = 56): string {
  if (text.length <= maxLength) return text;
  const sliced = text.slice(0, maxLength).trimEnd();
  const lastSpace = sliced.lastIndexOf(' ');
  if (lastSpace > 24) {
    return `${sliced.slice(0, lastSpace)}…`;
  }
  return `${sliced}…`;
}

function splitGroupAndTitle(rawTitle: string): {group: string | null; title: string} {
  const separators = [/\s+[:|]\s+/, /\s+[—–-]\s+/, /:\s+/];
  for (const sep of separators) {
    const parts = rawTitle.split(sep).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      const first = parts[0];
      const rest = parts.slice(1).join(' — ');
      if (first.length >= 2 && first.length <= 28 && rest.length >= 2) {
        return {
          group: truncateLabel(first, 32),
          title: truncateLabel(rest, 56),
        };
      }
    }
  }
  return {group: null, title: truncateLabel(rawTitle, 56)};
}

function extractBodySnippet(html: string): string | null {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  const source = bodyMatch?.[1] ?? html;
  const cleaned = stripTagsAndClean(source);
  if (!cleaned) return null;
  const words = cleaned.split(' ').slice(0, 6).join(' ');
  return truncateLabel(words, 48);
}

function extractGroupFromMeta(html: string): string | null {
  const metaGroup = extractMetaContent(html, ['category', 'subject', 'topic', 'section', 'group']);
  if (metaGroup) return truncateLabel(metaGroup, 32);

  const keywords = extractMetaContent(html, ['keywords']);
  if (keywords) {
    const first = keywords.split(',')[0]?.trim();
    if (first && first.length >= 2 && first.length <= 28) {
      return first.charAt(0).toUpperCase() + first.slice(1);
    }
  }
  return null;
}

function autoNameFromMermaid(rawSource: string, fallbackFilename?: string): AutoNameSuggestion {
  const source = unwrapMarkdownFence(rawSource).replace(/^\uFEFF/, '');

  const frontmatterMatch = source.match(/^\s*---([\s\S]*?)---/);
  const frontmatterTitle = frontmatterMatch?.[1]
    ?.match(/^\s*title\s*:\s*["']?(.+?)["']?\s*$/im)?.[1]
    ?.trim();

  const accTitle = source.match(/^\s*accTitle\s*:\s*(.+)$/im)?.[1]?.trim();

  const inlineTitle =
    source.match(/^\s*title\s+(.+)$/im)?.[1]?.trim() ??
    source.match(/^\s*pie\s+(?:showData\s+)?title\s+(.+)$/im)?.[1]?.trim();

  let commentTitle: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('%%{')) continue;
    if (trimmed.startsWith('%%')) {
      const candidate = trimmed.replace(/^%+\s*/, '').trim();
      if (candidate.length >= 2 && candidate.length <= 72) {
        commentTitle = candidate;
        break;
      }
    }
    break;
  }

  let mindmapRoot: string | null = null;
  if (/^\s*mindmap\b/im.test(source)) {
    const rootLine = source
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => /^root\s*[(\[{]/.test(l));
    if (rootLine) {
      const extracted = rootLine
        .replace(/^root\s*[([{"]+/, '')
        .replace(/[)\]}"]+$/, '')
        .trim();
      if (extracted) mindmapRoot = extracted;
    }
  }

  const rawTitle =
    frontmatterTitle ||
    accTitle ||
    inlineTitle ||
    commentTitle ||
    mindmapRoot ||
    cleanFileLabel(fallbackFilename);

  if (rawTitle) {
    const {group, title} = splitGroupAndTitle(rawTitle);
    return {
      pageName: title || truncateLabel(rawTitle, 56),
      groupName: group,
      kind: 'mermaid',
    };
  }

  const withoutHeaderNoise = source
    .replace(/^\s*---[\s\S]*?---\s*/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('%%'));

  if (withoutHeaderNoise) {
    for (const [pattern, label] of MERMAID_TYPE_LABELS) {
      if (pattern.test(withoutHeaderNoise)) {
        return {pageName: label, groupName: null, kind: 'mermaid'};
      }
    }
  }

  return {pageName: 'Mermaid Diagram', groupName: null, kind: 'mermaid'};
}

function autoNameFromAsy(rawSource: string, fallbackFilename?: string): AutoNameSuggestion {
  const source = unwrapMarkdownFence(rawSource).replace(/^\uFEFF/, '');

  // Leading // or /* */ comment
  const lineComment = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('//'));
  const cleanedLineComment = lineComment ? lineComment.replace(/^\/+\s*/, '').trim() : null;

  const blockCommentMatch = source.match(/^\s*\/\*+([\s\S]*?)\*\//);
  const cleanedBlockComment = blockCommentMatch?.[1]
    ? blockCommentMatch[1].replace(/\*/g, '').replace(/\s+/g, ' ').trim()
    : null;

  const rawTitle =
    (cleanedLineComment && cleanedLineComment.length >= 2 && cleanedLineComment.length <= 72
      ? cleanedLineComment
      : null) ||
    (cleanedBlockComment && cleanedBlockComment.length >= 2 && cleanedBlockComment.length <= 72
      ? cleanedBlockComment
      : null) ||
    cleanFileLabel(fallbackFilename);

  if (rawTitle) {
    const {group, title} = splitGroupAndTitle(rawTitle);
    return {
      pageName: title || truncateLabel(rawTitle, 56),
      groupName: group,
      kind: 'asy',
    };
  }

  if (/\bimport\s+(?:three|solids|graph3)\b/.test(source)) {
    return {pageName: 'Asymptote 3D Figure', groupName: null, kind: 'asy'};
  }
  if (/\bimport\s+graph\b/.test(source)) {
    return {pageName: 'Asymptote Graph', groupName: null, kind: 'asy'};
  }
  if (/\bimport\s+geometry\b/.test(source)) {
    return {pageName: 'Geometry Figure', groupName: null, kind: 'asy'};
  }
  return {pageName: 'Asymptote Figure', groupName: null, kind: 'asy'};
}

function autoNameFromTikz(rawSource: string, fallbackFilename?: string): AutoNameSuggestion {
  const source = unwrapMarkdownFence(rawSource).replace(/^\uFEFF/, '');

  const latexTitle = source.match(/\\(?:title|caption)\s*\{([^}]+)\}/)?.[1]?.trim();
  const plotTitle = source.match(/title\s*=\s*\{([^}]+)\}/)?.[1]?.trim();

  let commentTitle: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('%')) {
      const candidate = trimmed.replace(/^%+\s*/, '').trim();
      if (candidate.length >= 2 && candidate.length <= 72) {
        commentTitle = candidate;
        break;
      }
    }
    break;
  }

  const rawTitle =
    latexTitle || plotTitle || commentTitle || cleanFileLabel(fallbackFilename);

  if (rawTitle) {
    const cleaned = rawTitle.replace(/\$+/g, '').replace(/\\[a-zA-Z]+\s*/g, '').trim();
    if (cleaned.length >= 2) {
      const {group, title} = splitGroupAndTitle(cleaned);
      return {
        pageName: title || truncateLabel(cleaned, 56),
        groupName: group,
        kind: 'tikz',
      };
    }
  }

  if (/\\begin\s*\{circuitikz\}/i.test(source)) {
    return {pageName: 'CircuiTikZ Circuit', groupName: null, kind: 'tikz'};
  }
  if (/\\begin\s*\{(?:axis|semilogxaxis|semilogyaxis|loglogaxis)\}/i.test(source)) {
    return {pageName: 'PGFPlots Graph', groupName: null, kind: 'tikz'};
  }
  if (/\\begin\s*\{tikzcd\}/i.test(source)) {
    return {pageName: 'Commutative Diagram', groupName: null, kind: 'tikz'};
  }
  if (/\\chemfig\b/i.test(source)) {
    return {pageName: 'Chemical Structure', groupName: null, kind: 'tikz'};
  }
  return {pageName: 'TikZ Diagram', groupName: null, kind: 'tikz'};
}

export function autoNameFromHtml(rawHtml: string, fallbackFilename?: string): AutoNameSuggestion {
  const html = unwrapMarkdownFence(rawHtml);
  const metaGroup = extractGroupFromMeta(html);

  const rawTitle =
    extractFirstMatch(html, /<title[^>]*>([\s\S]*?)<\/title>/i) ??
    extractMetaContent(html, ['og:title', 'twitter:title', 'title']) ??
    extractFirstMatch(html, /<h1[^>]*>([\s\S]*?)<\/h1>/i) ??
    extractFirstMatch(html, /<h2[^>]*>([\s\S]*?)<\/h2>/i) ??
    extractFirstMatch(html, /<h3[^>]*>([\s\S]*?)<\/h3>/i);

  if (rawTitle) {
    const {group, title} = splitGroupAndTitle(rawTitle);
    return {
      pageName: title || truncateLabel(rawTitle, 56),
      groupName: metaGroup ?? group,
      kind: 'html',
    };
  }

  const fileLabel = cleanFileLabel(fallbackFilename);
  if (fileLabel) {
    const {group, title} = splitGroupAndTitle(fileLabel);
    return {
      pageName: title || truncateLabel(fileLabel, 56),
      groupName: metaGroup ?? group,
      kind: 'html',
    };
  }

  const snippet = extractBodySnippet(html);
  if (snippet) {
    return {
      pageName: snippet,
      groupName: metaGroup,
      kind: 'html',
    };
  }

  return {
    pageName: 'Untitled Page',
    groupName: metaGroup,
    kind: 'html',
  };
}

function autoNameFromPlantUml(rawSource: string, fallbackFilename?: string): AutoNameSuggestion {
  const source = unwrapMarkdownFence(rawSource).replace(/^\uFEFF/, '');
  const titleLine = source.match(/^\s*title\s+(.+)$/im)?.[1]?.trim();
  const startTitle = source.match(/^\s*@start\w+\s+(.+)$/im)?.[1]?.trim();
  const commentTitle = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith("'"))
    ?.replace(/^'+\s*/, '')
    .trim();

  const rawTitle =
    titleLine ||
    startTitle ||
    (commentTitle && commentTitle.length >= 2 && commentTitle.length <= 72 ? commentTitle : null) ||
    cleanFileLabel(fallbackFilename);

  if (rawTitle) {
    const cleaned = rawTitle.replace(/^["']|["']$/g, '').trim();
    const {group, title} = splitGroupAndTitle(cleaned);
    return {
      pageName: title || truncateLabel(cleaned, 56),
      groupName: group,
      kind: 'plantuml',
    };
  }

  if (/\bnwdiag\s*\{/i.test(source) || /@startnwdiag/i.test(source)) {
    return {pageName: 'Network Topology Diagram', groupName: 'Networking', kind: 'plantuml'};
  }
  if (/\bpacketdiag\s*\{/i.test(source) || /@startpacketdiag/i.test(source)) {
    return {pageName: 'Packet Header Diagram', groupName: 'Networking', kind: 'plantuml'};
  }
  if (/\b(?:->|-->|->>)\b/.test(source)) {
    return {pageName: 'Sequence Diagram', groupName: null, kind: 'plantuml'};
  }
  return {pageName: 'PlantUML Diagram', groupName: null, kind: 'plantuml'};
}

function autoNameFromPythonDiagrams(
  rawSource: string,
  fallbackFilename?: string
): AutoNameSuggestion {
  const source = unwrapMarkdownFence(rawSource).replace(/^\uFEFF/, '');
  const diagMatch = source.match(
    /with\s+Diagram\s*\(\s*(?:name\s*=\s*)?("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/
  );
  const diagTitle = diagMatch ? diagMatch[1].slice(1, -1).replace(/\\n/g, ' ').trim() : null;
  const fileArg = source.match(/\bfilename\s*=\s*["']([^"']+)["']/)?.[1]?.trim();
  const commentTitle = source
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.startsWith('#') && !l.startsWith('#!'))
    ?.replace(/^#+\s*/, '')
    .trim();

  const rawTitle =
    diagTitle ||
    (fileArg ? cleanFileLabel(fileArg) : null) ||
    (commentTitle && commentTitle.length >= 2 && commentTitle.length <= 72 ? commentTitle : null) ||
    cleanFileLabel(fallbackFilename);

  if (rawTitle) {
    const {group, title} = splitGroupAndTitle(rawTitle);
    return {
      pageName: title || truncateLabel(rawTitle, 56),
      groupName: group ?? 'Architecture',
      kind: 'diagrams',
    };
  }

  return {pageName: 'Architecture Diagram', groupName: 'Architecture', kind: 'diagrams'};
}

/**
 * Fully offline heuristic naming for HTML, Mermaid, Asymptote, LaTeX (TikZ/CircuiTikZ),
 * PlantUML, and Python diagrams-as-code.
 */
export function autoNameFromContent(
  raw: string,
  explicitKind?: PageKind,
  fallbackFilename?: string
): AutoNameSuggestion {
  const kind = explicitKind ?? detectPageKind(raw, fallbackFilename);
  if (kind === 'lesson') {
    const visualsPart = raw.split(/\n?\s*<<<VOICEOVER>>>\s*\n?/i)[0]?.trim() ?? '';
    if (visualsPart) {
      const inner = autoNameFromContent(visualsPart, undefined, fallbackFilename);
      return {
        pageName: inner.pageName === 'Untitled Page' ? 'Voiceover Lesson' : inner.pageName,
        groupName: inner.groupName ?? 'Lessons',
        kind: 'lesson',
      };
    }
    return {pageName: 'Voiceover Lesson', groupName: 'Lessons', kind: 'lesson'};
  }
  if (kind === 'mermaid') return autoNameFromMermaid(raw, fallbackFilename);
  if (kind === 'asy') return autoNameFromAsy(raw, fallbackFilename);
  if (kind === 'tikz') return autoNameFromTikz(raw, fallbackFilename);
  if (kind === 'plantuml') return autoNameFromPlantUml(raw, fallbackFilename);
  if (kind === 'diagrams') return autoNameFromPythonDiagrams(raw, fallbackFilename);
  return autoNameFromHtml(raw, fallbackFilename);
}

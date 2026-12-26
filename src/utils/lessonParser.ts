import type {FolderSlideItem, PageKind} from '../types/library';
import {detectPageKind, looksLikeMermaid, unwrapMarkdownFence} from './html';
import {
  buildProgressiveDiagramStages,
  type ProgressiveDiagramStage,
} from './pythonDiagramsToDot';

export const LESSON_VOICEOVER_MARKER = '\n<<<VOICEOVER>>>\n';

export type LessonSlideSource =
  | {
      kind: 'dot';
      dot: string;
      mode: 'focus' | 'build' | 'static';
    }
  | {
      kind: PageKind;
      content: string;
    };

export interface LessonSlide {
  id: string;
  index: number;
  title: string;
  narration: string;
  source: LessonSlideSource;
  /** Optional alternate DOT for progressive Python `diagrams` Build vs Focus switching. */
  focusDot?: string;
  buildDot?: string;
  /** How this slide was paired with a voiceover segment (used by Folder Slides checklist). */
  matchMode?: 'title' | 'order' | 'none';
  voiceSegmentIndex?: number;
  voiceSegmentTitle?: string | null;
}

export interface ParsedLesson {
  title: string | null;
  slides: LessonSlide[];
  isProgressiveDiagrams: boolean;
  voiceoverCount: number;
  warnings: string[];
  isFolderSlides?: boolean;
}

export function packLessonContent(visuals: string, voiceover: string): string {
  const cleanVisuals = visuals.replace(/\r\n/g, '\n');
  const cleanVoice = voiceover.replace(/\r\n/g, '\n');
  if (!cleanVoice.trim()) return cleanVisuals;
  return `${cleanVisuals}${LESSON_VOICEOVER_MARKER}${cleanVoice}`;
}

export function unpackLessonContent(raw: string): {visuals: string; voiceover: string} {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const markerRegex = /\n?\s*<<<VOICEOVER>>>\s*\n?/;
  const match = markerRegex.exec(normalized);
  if (!match) {
    return {visuals: normalized, voiceover: ''};
  }
  const visuals = normalized.slice(0, match.index).trimEnd();
  const voiceover = normalized.slice(match.index + match[0].length).trimStart();
  return {visuals, voiceover};
}

function cleanSpokenText(raw: string): string {
  return raw
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*(?:[-*•]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface VoiceoverSegment {
  title: string | null;
  text: string;
}

/**
 * Detects leftover placeholder lines created by the old removed "Create Voiceover" button
 * (e.g. "Narration for Currentmirror...").
 */
export function isPlaceholderNarration(text: string): boolean {
  const trimmed = text.trim();
  return /^narration for\s+.{1,160}\.{3}$/i.test(trimmed);
}

/**
 * Removes leftover "Narration for ......" placeholder blocks from a raw voiceover script
 * while keeping any real narration blocks intact.
 */
export function stripPlaceholderVoiceoverSegments(rawVoiceover: string): string {
  const normalized = rawVoiceover.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const trimmed = normalized.trim();
  if (!trimmed) return '';

  const isDashDelimited = /^\s*(?:---+|===+)\s*$/m.test(trimmed);
  if (isDashDelimited) {
    const blocks = trimmed.split(/^\s*(?:---+|===+)\s*$/m);
    const kept: string[] = [];
    for (const block of blocks) {
      const parsed = parseVoiceoverBlock(block);
      if (parsed && !isPlaceholderNarration(parsed.text)) {
        kept.push(block.trim());
      }
    }
    return kept.join('\n\n---\n\n');
  }

  const allSegments = splitVoiceoverSegments(trimmed);
  const blocks = trimmed.split(/\n{2,}/);
  // If blank-line blocks align cleanly with parsed segments, preserve exact original formatting
  if (blocks.length === allSegments.length) {
    const kept: string[] = [];
    for (let i = 0; i < blocks.length; i += 1) {
      if (!isPlaceholderNarration(allSegments[i].text)) {
        kept.push(blocks[i].trim());
      }
    }
    return kept.join('\n\n');
  }

  // Otherwise reconstruct from header-parsed segments excluding placeholders
  return allSegments
    .filter((seg) => !isPlaceholderNarration(seg.text))
    .map((seg, idx) => (seg.title ? `Slide ${idx + 1}: ${seg.title}\n${seg.text}` : seg.text))
    .join('\n\n');
}

/**
 * Splits a pasted voiceover script into ordered segments using:
 *  - Explicit headers (`Slide 1:`, `[1]`, `[Overview]`, `===`, `---`), OR
 *  - Blank-line-separated paragraphs.
 */
export function splitVoiceoverSegments(rawVoiceover: string): VoiceoverSegment[] {
  const trimmed = rawVoiceover.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
  if (!trimmed) return [];

  // Check for explicit horizontal delimiters (`---` or `===`)
  if (/^\s*(?:---+|===+)\s*$/m.test(trimmed)) {
    const blocks = trimmed.split(/^\s*(?:---+|===+)\s*$/m);
    return blocks
      .map((block) => parseVoiceoverBlock(block))
      .filter((seg): seg is VoiceoverSegment => seg !== null);
  }

  // Check for labeled segment headers (`Slide 1: ...`, `[1] ...`, `[Edge] ...`, `## ...`)
  const headerPattern = /^(?:\[\s*([^\]]{1,48})\s*\]|(?:slide|part|step|segment)\s+\d+\s*(?:[:.\-–—]\s*([^\n]*))?|#{1,3}\s+([^\n]+))/i;
  const lines = trimmed.split('\n');
  const headerCount = lines.filter((line) => headerPattern.test(line.trim())).length;

  if (headerCount >= 2) {
    const segments: VoiceoverSegment[] = [];
    let currentTitle: string | null = null;
    let buffer: string[] = [];

    const flush = () => {
      const joined = cleanSpokenText(buffer.join(' '));
      if (joined) {
        segments.push({title: currentTitle, text: joined});
      }
      buffer = [];
    };

    for (const line of lines) {
      const lineTrim = line.trim();
      const match = lineTrim.match(headerPattern);
      if (match) {
        flush();
        const bracketLabel = match[1]?.trim() ?? '';
        const slideRemainder = match[2]?.trim() ?? '';
        const mdLabel = match[3]?.trim() ?? '';
        const restAfterMatch = lineTrim.slice(match[0].length).replace(/^[:.\-–—]\s*/, '').trim();

        if (bracketLabel && !/^\d+$/.test(bracketLabel)) {
          currentTitle = bracketLabel;
        } else if (mdLabel) {
          currentTitle = mdLabel;
        } else if (slideRemainder && slideRemainder.length <= 42 && !/[.!?]/.test(slideRemainder)) {
          currentTitle = slideRemainder;
        } else {
          currentTitle = null;
        }

        if (slideRemainder && (slideRemainder.length > 42 || /[.!?]/.test(slideRemainder))) {
          buffer.push(slideRemainder);
        }
        if (restAfterMatch) {
          buffer.push(restAfterMatch);
        }
      } else if (lineTrim) {
        buffer.push(lineTrim);
      }
    }
    flush();
    if (segments.length > 0) return segments;
  }

  // Default: blank-line-separated paragraphs
  return trimmed
    .split(/\n{2,}/)
    .map((block) => parseVoiceoverBlock(block))
    .filter((seg): seg is VoiceoverSegment => seg !== null);
}

function parseVoiceoverBlock(block: string): VoiceoverSegment | null {
  const cleanedBlock = block.trim();
  if (!cleanedBlock) return null;

  const lines = cleanedBlock.split('\n').map((l) => l.trim()).filter(Boolean);
  let title: string | null = null;

  if (lines.length >= 2) {
    const first = lines[0];
    if (/^(?:#{1,3}\s+|\[[^\]]+\]$|(?:slide|part|step|segment)\s+\d+)/i.test(first)) {
      title = first
        .replace(/^#{1,3}\s+/, '')
        .replace(/^\[|\]$/g, '')
        .replace(/^(?:slide|part|step|segment)\s+\d+\s*[:.\-–—]?\s*/i, '')
        .trim() || null;
      lines.shift();
    }
  }

  const text = cleanSpokenText(
    lines
      .join(' ')
      .replace(/^(?:narration|voiceover|script)\s*:\s*/i, '')
  );
  if (!text) return null;
  return {title, text};
}

const GRAPHVIZ_DOT_HEADER_REGEX =
  /^\s*(?:strict\s+)?(?:di)?graph\s+(?:[a-zA-Z_]\w*|"[^"]*")?\s*\{/i;

function stripLeadingDotComments(raw: string): string {
  return raw
    .replace(/^\uFEFF/, '')
    .replace(/^\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*|#[^\n]*\n\s*)*/, '');
}

export function looksLikeGraphvizDot(raw: string): boolean {
  const cleaned = unwrapMarkdownFence(raw);
  const withoutComments = stripLeadingDotComments(cleaned);
  return GRAPHVIZ_DOT_HEADER_REGEX.test(withoutComments);
}

function extractDotTitle(dot: string): string | null {
  const match = dot.match(/\blabel\s*=\s*"((?:\\.|[^"\\])+)"/);
  if (!match) return null;
  const cleaned = match[1].replace(/\\n/g, ' ').replace(/\\"/g, '"').trim();
  return cleaned.length > 0 && cleaned.length <= 80 ? cleaned : null;
}

function extractSlideHeading(rawSlide: string): {heading: string | null; body: string} {
  const lines = rawSlide.replace(/^\uFEFF/, '').split('\n');
  const firstNonEmpty = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonEmpty === -1) return {heading: null, body: rawSlide};

  const first = lines[firstNonEmpty].trim();
  const directiveMatch = first.match(/^(?:title|heading|(?:slide|part|step)(?:\s+\d+)?)\s*[:.\-–—]\s*(.+)$/i);
  if (directiveMatch) {
    const rest = lines.slice(firstNonEmpty + 1).join('\n').trim();
    if (rest) {
      return {heading: directiveMatch[1].trim(), body: rest};
    }
  }

  const mdHeading = first.match(/^#{1,3}\s+(.+)$/);
  if (mdHeading) {
    const rest = lines.slice(firstNonEmpty + 1).join('\n').trim();
    if (rest) {
      return {heading: mdHeading[1].trim(), body: rest};
    }
  }

  if (looksLikeGraphvizDot(rawSlide)) {
    return {heading: extractDotTitle(rawSlide), body: rawSlide.trim()};
  }

  return {heading: null, body: rawSlide.trim()};
}

function splitConsecutiveDotBlocks(text: string): string[] {
  const blocks: string[] = [];
  const lines = text.split('\n');
  let buffer: string[] = [];
  let braceDepth = 0;
  let seenOpenBrace = false;
  let inQuote = false;
  let escaped = false;

  const flush = () => {
    const candidate = buffer.join('\n').trim();
    if (candidate && looksLikeGraphvizDot(candidate)) {
      blocks.push(candidate);
    } else if (candidate && blocks.length > 0) {
      // Ignore stray text between blocks
    } else if (candidate) {
      blocks.push(candidate);
    }
    buffer = [];
    braceDepth = 0;
    seenOpenBrace = false;
  };

  for (const line of lines) {
    if (!seenOpenBrace && !line.trim() && buffer.length === 0) continue;
    buffer.push(line);
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inQuote = false;
        continue;
      }
      if (ch === '"') inQuote = true;
      else if (ch === '{') {
        braceDepth += 1;
        seenOpenBrace = true;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
      }
    }
    if (seenOpenBrace && braceDepth === 0) {
      flush();
    }
  }
  if (buffer.some((l) => l.trim())) flush();
  return blocks;
}

function splitMultiSlideVisuals(visuals: string): string[] {
  const trimmed = visuals.trim();
  if (!trimmed) return [];

  // Explicit slide divider: `=== SLIDE ===` or `===` on its own line
  if (/^\s*===+(?:\s*SLIDE(?:\s+\d+)?)?\s*===*\s*$/im.test(trimmed)) {
    return trimmed
      .split(/^\s*===+(?:\s*SLIDE(?:\s+\d+)?)?\s*===*\s*$/im)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  // Standalone `---` divider (only treat as slide separator when it's NOT Mermaid frontmatter at the top)
  const lines = trimmed.split('\n');
  const dividerIndices: number[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^---+$/.test(t)) {
      dividerIndices.push(i);
    }
  }

  const isMermaidFrontmatter =
    dividerIndices.length >= 2 &&
    lines.slice(0, dividerIndices[0]).every((l) => !l.trim()) &&
    lines.slice(dividerIndices[0] + 1, dividerIndices[1]).some((l) => /^\s*title\s*:/i.test(l));

  const effectiveDividers = isMermaidFrontmatter ? dividerIndices.slice(2) : dividerIndices;
  if (effectiveDividers.length === 0) {
    // Auto-split consecutive Graphviz DOT blocks (`digraph Slide1 { ... } digraph Slide2 { ... }`)
    const dotHeaderMatches = trimmed.match(/^\s*(?:strict\s+)?(?:di)?graph\s+(?:[a-zA-Z_]\w*|"[^"]*")?\s*\{/gim);
    if (dotHeaderMatches && dotHeaderMatches.length >= 2) {
      const dotBlocks = splitConsecutiveDotBlocks(trimmed);
      if (dotBlocks.length >= 2) return dotBlocks;
    }
    return [trimmed];
  }

  const slides: string[] = [];
  let start = 0;
  for (const idx of effectiveDividers) {
    const chunk = lines.slice(start, idx).join('\n').trim();
    if (chunk) slides.push(chunk);
    start = idx + 1;
  }
  const tail = lines.slice(start).join('\n').trim();
  if (tail) slides.push(tail);
  return slides.length > 0 ? slides : [trimmed];
}

export function estimateSpeechSeconds(text: string, rate = 1): number {
  const words = text.trim() ? text.trim().split(/\s+/).length : 0;
  if (words === 0) return 3;
  // Average natural speaking speed ~145 words/min
  const baseSeconds = Math.max(2, (words / 145) * 60);
  return baseSeconds / Math.max(0.5, rate);
}

/**
 * Calculates the remaining narration text and character offset for an intra-segment seek (0..1).
 * Snaps cleanly to the nearest word boundary so SpeechSynthesis speaks from that exact point.
 */
export function getSpeechSliceForProgress(
  text: string,
  progress: number
): { remainingText: string; startCharIndex: number } {
  const clean = text.trim();
  if (!clean || progress <= 0.015) {
    return { remainingText: clean, startCharIndex: 0 };
  }
  if (progress >= 0.985) {
    return { remainingText: '', startCharIndex: clean.length };
  }

  const targetChar = Math.min(clean.length - 1, Math.floor(clean.length * progress));

  const prevSpace = clean.lastIndexOf(' ', targetChar);
  const nextSpace = clean.indexOf(' ', targetChar);

  let sliceIndex = targetChar;
  if (prevSpace !== -1 && targetChar - prevSpace <= 14) {
    sliceIndex = prevSpace + 1;
  } else if (nextSpace !== -1) {
    sliceIndex = nextSpace + 1;
  }

  sliceIndex = Math.max(0, Math.min(clean.length, sliceIndex));
  const remainingText = clean.slice(sliceIndex).trim();

  return {
    remainingText: remainingText || clean,
    startCharIndex: remainingText ? sliceIndex : 0,
  };
}

/**
 * Normalizes title or filename for case-insensitive, punctuation-insensitive matching.
 */
export function normalizeMatchName(str: string): string {
  return str
    .toLowerCase()
    .replace(/^\s*(?:slide|part|step|item|ch|chapter)?\s*\d+\s*[:.\-–—]\s*/i, '') // strip "Slide 1: ", "1. "
    .replace(/^\s*\[?\s*\d+\s*\]?\s*[:.\-–—]?\s*/i, '')
    .replace(/\.[a-z0-9]{2,5}$/i, '') // strip file extensions (.mmd, .asy, .tikz, etc.)
    .replace(/[^a-z0-9]/g, '')
    .trim();
}

/**
 * Extracts chosen folder slide IDs from the visuals text if configured (e.g. `@slides: id1, id2` or `@use: Name1`),
 * or indicates if the user pasted raw custom code.
 */
export function parseFolderSlideSelection(visuals: string): {
  mode: 'folder-all' | 'folder-subset' | 'custom';
  selectedTokens: string[];
} {
  const trimmed = visuals.trim();
  if (!trimmed || trimmed.startsWith('Reusing files from this folder') || /^@(?:all|folder-all)\b/i.test(trimmed)) {
    return {mode: 'folder-all', selectedTokens: []};
  }

  // Check for explicit folder directives: `@folder`, `@slides:`, `@use:`, `@include:`
  const directiveMatch = trimmed.match(/^@(?:folder-slides|slides|use|include)\s*[:=]?\s*(.*)$/im);
  if (directiveMatch) {
    const rawList = (directiveMatch[1] ?? '').trim();
    const lower = rawList.toLowerCase();
    if (!lower || lower === 'all' || lower === '*' || lower === 'true') {
      return {mode: 'folder-all', selectedTokens: []};
    }
    if (lower === 'none' || lower === 'false' || lower === 'empty') {
      return {mode: 'folder-subset', selectedTokens: []};
    }
    const tokens = rawList
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter((s) => s && s.toLowerCase() !== 'all' && s !== '*');
    return {mode: 'folder-subset', selectedTokens: tokens};
  }

  // Multi-line directives like "@slide: Name"
  const lines = trimmed.split('\n');
  const slideDirectives = lines
    .filter((l) => /^@(?:slide|use|file)\s*[:=]?\s*(.+)$/i.test(l.trim()))
    .map((l) => l.replace(/^@(?:slide|use|file)\s*[:=]?\s*/i, '').trim())
    .filter(Boolean);

  if (slideDirectives.length > 0) {
    return {mode: 'folder-subset', selectedTokens: slideDirectives};
  }

  // Otherwise, if it has content and is not a directive, it's custom script
  return {mode: 'custom', selectedTokens: []};
}

export function formatFolderSlideDirective(selectedIds: string[]): string {
  if (selectedIds.length === 0) return '@slides: none';
  return `@slides: ${selectedIds.join(', ')}`;
}

export function parseLesson(
  rawPackedContent: string,
  folderSlides?: FolderSlideItem[]
): ParsedLesson {
  const {visuals, voiceover} = unpackLessonContent(rawPackedContent);
  const warnings: string[] = [];
  const voiceSegments = splitVoiceoverSegments(voiceover);

  const folderSelection = parseFolderSlideSelection(visuals);
  const hasFolderSlides = Boolean(folderSlides && folderSlides.length > 0);

  // If folder slides exist and user did not paste raw custom code, automatically use folder slides
  if (hasFolderSlides && folderSelection.mode !== 'custom') {
    const pool = folderSlides!;
    let chosen: FolderSlideItem[] = [];

    if (folderSelection.mode === 'folder-all') {
      // Explicitly all slides in the folder
      chosen = pool;
    } else if (folderSelection.mode === 'folder-subset') {
      if (folderSelection.selectedTokens.length > 0) {
        for (const token of folderSelection.selectedTokens) {
          const normToken = normalizeMatchName(token);
          const match =
            pool.find((p) => p.id === token) ??
            pool.find((p) => normalizeMatchName(p.name) === normToken) ??
            pool.find((p) => {
              const pNorm = normalizeMatchName(p.name);
              return pNorm.length >= 3 && (pNorm.includes(normToken) || normToken.includes(pNorm));
            });
          if (match && !chosen.some((c) => c.id === match.id)) {
            chosen.push(match);
          }
        }
        // Stale IDs from an earlier backup import: fall back to the folder's slides
        // instead of rendering the raw "@slides: pg_..." text on screen.
        if (chosen.length === 0 && pool.length > 0) {
          chosen = pool;
          warnings.push('Saved slide IDs did not match this folder after import; showing all folder slides.');
        }
      } else {
        // Explicitly none selected
        chosen = [];
      }
    } else {
      // Automatic recognition: check if voiceover segment titles explicitly name a subset of folder slides
      const matchedByTitle: FolderSlideItem[] = [];
      const titleMatches: Array<{seg: VoiceoverSegment; slide: FolderSlideItem}> = [];

      for (const seg of voiceSegments) {
        if (!seg.title) continue;
        const normTitle = normalizeMatchName(seg.title);
        if (!normTitle) continue;
        const match =
          pool.find((p) => normalizeMatchName(p.name) === normTitle) ??
          pool.find((p) => {
            const pNorm = normalizeMatchName(p.name);
            return pNorm.length >= 3 && (pNorm.includes(normTitle) || normTitle.includes(pNorm));
          });
        if (match) {
          titleMatches.push({seg, slide: match});
          if (!matchedByTitle.some((m) => m.id === match.id)) {
            matchedByTitle.push(match);
          }
        }
      }

      // If voiceover uniquely referenced 2 or more slides, or matched all titled segments, use that subset!
      const titledCount = voiceSegments.filter((s) => s.title).length;
      if (
        matchedByTitle.length >= 2 ||
        (titleMatches.length > 0 && titleMatches.length === titledCount)
      ) {
        chosen = matchedByTitle;
      } else {
        // Default to all slides in the folder
        chosen = pool;
      }
    }

    if (chosen.length > 0) {
      const slides: LessonSlide[] = [];
      const claimedSegmentIndices = new Set<number>();
      const matchedVoiceIndex = new Array<number>(chosen.length).fill(-1);
      const matchModes = new Array<'title' | 'order' | 'none'>(chosen.length).fill('none');

      // First pass: exact normalized title matches (prefer real narration over placeholder text)
      for (let i = 0; i < chosen.length; i += 1) {
        const normSlideName = normalizeMatchName(chosen[i].name);
        if (!normSlideName) continue;
        const exactRealIdx = voiceSegments.findIndex(
          (s, segIdx) =>
            !claimedSegmentIndices.has(segIdx) &&
            s.title &&
            normalizeMatchName(s.title) === normSlideName &&
            !isPlaceholderNarration(s.text)
        );
        const exactIdx =
          exactRealIdx !== -1
            ? exactRealIdx
            : voiceSegments.findIndex(
                (s, segIdx) =>
                  !claimedSegmentIndices.has(segIdx) &&
                  s.title &&
                  normalizeMatchName(s.title) === normSlideName
              );
        if (exactIdx !== -1) {
          matchedVoiceIndex[i] = exactIdx;
          matchModes[i] = 'title';
          claimedSegmentIndices.add(exactIdx);
        }
      }

      // Second pass: substring title matches for unmatched slides (prefer real narration over placeholder text)
      for (let i = 0; i < chosen.length; i += 1) {
        if (matchedVoiceIndex[i] !== -1) continue;
        const normSlideName = normalizeMatchName(chosen[i].name);
        if (normSlideName.length < 3) continue;
        const matchesFuzzy = (s: VoiceoverSegment, segIdx: number) => {
          if (claimedSegmentIndices.has(segIdx) || !s.title) return false;
          const normSeg = normalizeMatchName(s.title);
          return (
            normSeg.length >= 3 &&
            (normSeg.includes(normSlideName) || normSlideName.includes(normSeg))
          );
        };
        const fuzzyRealIdx = voiceSegments.findIndex(
          (s, segIdx) => matchesFuzzy(s, segIdx) && !isPlaceholderNarration(s.text)
        );
        const fuzzyIdx =
          fuzzyRealIdx !== -1 ? fuzzyRealIdx : voiceSegments.findIndex(matchesFuzzy);
        if (fuzzyIdx !== -1) {
          matchedVoiceIndex[i] = fuzzyIdx;
          matchModes[i] = 'title';
          claimedSegmentIndices.add(fuzzyIdx);
        }
      }

      // Third pass: pair any remaining unmatched slides in order with unclaimed real narration segments
      // (fixes scripts like "Slide 1: Clients & API Gateway" paired with generic filenames like "Flowchart Diagram")
      const unclaimedRealIndices: number[] = [];
      for (let segIdx = 0; segIdx < voiceSegments.length; segIdx += 1) {
        if (!claimedSegmentIndices.has(segIdx) && !isPlaceholderNarration(voiceSegments[segIdx].text)) {
          unclaimedRealIndices.push(segIdx);
        }
      }
      let nextRealCursor = 0;
      for (let i = 0; i < chosen.length && nextRealCursor < unclaimedRealIndices.length; i += 1) {
        if (matchedVoiceIndex[i] !== -1) continue;
        const segIdx = unclaimedRealIndices[nextRealCursor++];
        matchedVoiceIndex[i] = segIdx;
        matchModes[i] = 'order';
        claimedSegmentIndices.add(segIdx);
      }

      for (let i = 0; i < chosen.length; i += 1) {
        const slide = chosen[i];
        const segIdx = matchedVoiceIndex[i];
        const seg = segIdx !== -1 ? voiceSegments[segIdx] : undefined;
        const narration = seg?.text ?? '';

        const unwrapped = unwrapMarkdownFence(slide.html).trim();
        const isDot = looksLikeGraphvizDot(unwrapped);
        const detectedKind = detectPageKind(unwrapped);
        const slideKind =
          detectedKind === 'diagrams' ||
          detectedKind === 'plantuml' ||
          detectedKind === 'mermaid'
            ? detectedKind
            : slide.kind === 'asy' && looksLikeMermaid(unwrapped)
              ? 'mermaid'
              : slide.kind || detectedKind;

        slides.push({
          id: slide.id || `folder-${i}`,
          index: i,
          title: slide.name,
          narration,
          source: isDot
            ? {kind: 'dot', dot: unwrapped, mode: 'static'}
            : {kind: slideKind, content: unwrapped},
          matchMode: segIdx !== -1 ? matchModes[i] : 'none',
          voiceSegmentIndex: segIdx !== -1 ? segIdx : undefined,
          voiceSegmentTitle: seg?.title ?? null,
        });
      }

      return {
        title: slides[0]?.title ?? 'Folder Slideshow',
        slides,
        isProgressiveDiagrams: false,
        voiceoverCount: voiceSegments.length,
        warnings,
        isFolderSlides: true,
      };
    }
  }

  if (!visuals.trim() || folderSelection.mode !== 'custom') {
    return {
      title: null,
      slides: [],
      isProgressiveDiagrams: false,
      voiceoverCount: voiceSegments.length,
      warnings: hasFolderSlides
        ? ['No slides selected from folder. Check slides in the Folder Slides tab.']
        : ['Paste your diagram/slides in the Slides tab and narration in the Voiceover tab, or add files to this folder.'],
    };
  }

  const rawVisualSlides = splitMultiSlideVisuals(visuals);

  // Case 1: Single Python `diagrams` script -> auto-split into progressive cluster stages + Overview!
  if (rawVisualSlides.length === 1) {
    const single = unwrapMarkdownFence(rawVisualSlides[0]).trim();
    const detected = detectPageKind(single);

    if (detected === 'diagrams') {
      try {
        const progressive = buildProgressiveDiagramStages(single);
        const stages: ProgressiveDiagramStage[] = progressive.stages;
        const slides: LessonSlide[] = [];

        if (voiceSegments.length === 0) {
          stages.forEach((stage, i) => {
            slides.push({
              id: `stage-${i}`,
              index: i,
              title: stage.title,
              narration: '',
              source: {kind: 'dot', dot: stage.focusDot, mode: 'focus'},
              focusDot: stage.focusDot,
              buildDot: stage.buildDot,
            });
          });
        } else if (voiceSegments.length === stages.length) {
          stages.forEach((stage, i) => {
            slides.push({
              id: `stage-${i}`,
              index: i,
              title: voiceSegments[i].title || stage.title,
              narration: voiceSegments[i].text,
              source: {kind: 'dot', dot: stage.focusDot, mode: 'focus'},
              focusDot: stage.focusDot,
              buildDot: stage.buildDot,
            });
          });
        } else if (voiceSegments.length === stages.length - 1) {
          // Omit trailing overview if voiceover matches exact cluster count
          for (let i = 0; i < voiceSegments.length; i += 1) {
            const stage = stages[i];
            slides.push({
              id: `stage-${i}`,
              index: i,
              title: voiceSegments[i].title || stage.title,
              narration: voiceSegments[i].text,
              source: {kind: 'dot', dot: stage.focusDot, mode: 'focus'},
              focusDot: stage.focusDot,
              buildDot: stage.buildDot,
            });
          }
        } else {
          // Keep EVERY voiceover segment in order and map smoothly across the diagram stages
          const maxStageIdx = Math.max(0, stages.length - 1);
          for (let i = 0; i < voiceSegments.length; i += 1) {
            const stageIdx =
              voiceSegments.length === 1
                ? maxStageIdx
                : Math.min(
                    maxStageIdx,
                    Math.round((i / (voiceSegments.length - 1)) * maxStageIdx)
                  );
            const stage = stages[stageIdx];
            slides.push({
              id: `voice-${i}`,
              index: i,
              title: voiceSegments[i].title || stage.title,
              narration: voiceSegments[i].text,
              source: {kind: 'dot', dot: stage.focusDot, mode: 'focus'},
              focusDot: stage.focusDot,
              buildDot: stage.buildDot,
            });
          }
        }

        return {
          title: progressive.title,
          slides,
          isProgressiveDiagrams: true,
          voiceoverCount: voiceSegments.length,
          warnings,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Could not parse Python diagrams script.';
        warnings.push(message);
      }
    }

    // Single non-diagrams slide (Graphviz DOT, Mermaid, PlantUML, TikZ, Asy, HTML) paired with 1+ narration segments
    const {heading, body} = extractSlideHeading(single);
    const cleanedBody = unwrapMarkdownFence(body).trim();
    const isDot = looksLikeGraphvizDot(cleanedBody);
    const slideKind = detectPageKind(cleanedBody);
    const count = Math.max(1, voiceSegments.length);
    const slides: LessonSlide[] = [];
    for (let i = 0; i < count; i += 1) {
      const seg = voiceSegments[i];
      slides.push({
        id: `single-${i}`,
        index: i,
        title: seg?.title || heading || `Part ${i + 1}`,
        narration: seg?.text ?? '',
        source: isDot
          ? {kind: 'dot', dot: cleanedBody, mode: 'static'}
          : {kind: slideKind, content: cleanedBody},
      });
    }

    return {
      title: heading,
      slides,
      isProgressiveDiagrams: false,
      voiceoverCount: voiceSegments.length,
      warnings,
    };
  }

  // Case 2: Multi-slide deck (`---`, `=== SLIDE ===`, or consecutive Graphviz DOT blocks)
  const slideCount = Math.max(rawVisualSlides.length, voiceSegments.length);
  const slides: LessonSlide[] = [];

  for (let i = 0; i < slideCount; i += 1) {
    const rawSlide = rawVisualSlides[Math.min(i, rawVisualSlides.length - 1)];
    const {heading, body} = extractSlideHeading(rawSlide);
    const unwrapped = unwrapMarkdownFence(body).trim();
    const isDot = looksLikeGraphvizDot(unwrapped);
    const slideKind = detectPageKind(unwrapped);
    const seg = voiceSegments[i];

    slides.push({
      id: `slide-${i}`,
      index: i,
      title: seg?.title || heading || `Slide ${i + 1}`,
      narration: seg?.text ?? '',
      source: isDot
        ? {kind: 'dot', dot: unwrapped, mode: 'static'}
        : {kind: slideKind, content: unwrapped},
    });
  }

  return {
    title: slides[0]?.title ?? null,
    slides,
    isProgressiveDiagrams: false,
    voiceoverCount: voiceSegments.length,
    warnings,
  };
}

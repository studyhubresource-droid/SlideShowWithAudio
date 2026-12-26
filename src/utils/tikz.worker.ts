import {Buffer} from 'buffer';
import {dvi2html, tfmData} from '@prinsss/dvi2html';
import opentype from 'opentype.js';

// High-performance Web Worker for WebAssembly TeX + DVI-to-SVG + OpenType glyph outlining.
// Runs 100% synchronously against pre-unpacked in-memory TeX files (zero Asyncify sleeps),
// zero per-byte Buffer/TypedArray allocations, O(N) SVG ID rewriting, and off-thread font outlining
// so even massive 100 KB–500 KB diagrams never block the browser's main UI thread.

const WASM_PAGES = 1100;

interface EngineAssets {
  coredump: Uint8Array;
  wasmModule: WebAssembly.Module;
  texFiles: Map<string, Uint8Array>;
}

interface OpenFile {
  filename: string;
  stdin?: boolean;
  stdout?: boolean;
  eof?: boolean;
  eoln: boolean;
  erstat: number;
  position: number;
  position2: number;
  content: Uint8Array;
  descriptor?: number;
}

interface TikzWasmExports extends WebAssembly.Exports {
  main: () => void;
}

interface CompileRequest {
  id: number;
  fullInput: string;
  texBaseUrl: string;
  fontBaseUrl: string;
}

type WorkerResponse =
  | {type: 'progress'; id: number; message: string}
  | {type: 'result'; id: number; svg: string}
  | {type: 'error'; id: number; error: string};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const tfmCache = new Map<string, Uint8Array>();
const parsedFontCache = new Map<string, opentype.Font | null>();

let engineAssetsPromise: Promise<EngineAssets> | null = null;
let loadedBaseUrl: string | null = null;

function post(msg: WorkerResponse): void {
  self.postMessage(msg);
}

function normalizeTexPath(rawPath: string): string {
  let cleaned = rawPath.replace(/\\/g, '/').trim();
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  if (cleaned.startsWith('tex_files/')) cleaned = cleaned.slice('tex_files/'.length);
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  return cleaned;
}

function decodeAsciiNullTerminated(bytes: Uint8Array): string {
  const zeroIdx = bytes.indexOf(0);
  return textDecoder.decode(zeroIdx >= 0 ? bytes.subarray(0, zeroIdx) : bytes);
}

function parseTar(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let offset = 0;
  let longNameOverride: string | null = null;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    let isZeroBlock = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        isZeroBlock = false;
        break;
      }
    }
    if (isZeroBlock) break;

    const rawName = decodeAsciiNullTerminated(header.subarray(0, 100));
    const sizeText = decodeAsciiNullTerminated(header.subarray(124, 136)).trim();
    const size = sizeText ? parseInt(sizeText, 8) || 0 : 0;
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const prefix = decodeAsciiNullTerminated(header.subarray(345, 500));

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (dataEnd > bytes.length) break;

    if (typeFlag === 'L') {
      longNameOverride = decodeAsciiNullTerminated(bytes.subarray(dataStart, dataEnd));
      continue;
    }

    const combinedName = longNameOverride ?? (prefix ? `${prefix}/${rawName}` : rawName);
    longNameOverride = null;

    if (typeFlag === '0' && combinedName) {
      const key = normalizeTexPath(combinedName);
      if (key) {
        files.set(key, bytes.subarray(dataStart, dataEnd));
      }
    }
  }

  return files;
}

async function fetchGunzip(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to fetch TeX asset (${res.status}): ${url}`);
  }
  const rawBytes = new Uint8Array(await res.arrayBuffer());
  const isGzip = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
  if (!isGzip) {
    return rawBytes;
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error(
      'This browser does not support DecompressionStream for in-browser TeX compilation. Please use a modern version of Chrome, Edge, Firefox, or Safari.'
    );
  }
  const stream = new Blob([rawBytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const decompressed = await new Response(stream).arrayBuffer();
  return new Uint8Array(decompressed);
}

function loadEngineAssets(texBaseUrl: string, id: number): Promise<EngineAssets> {
  const base = texBaseUrl.endsWith('/') ? texBaseUrl : `${texBaseUrl}/`;
  if (!engineAssetsPromise || loadedBaseUrl !== base) {
    loadedBaseUrl = base;
    post({
      type: 'progress',
      id,
      message: 'Downloading browser TeX engine (~5 MB, cached after first load)…',
    });
    engineAssetsPromise = (async () => {
      const [coredump, bytecode, tarBytes] = await Promise.all([
        fetchGunzip(`${base}core.dump.gz`),
        fetchGunzip(`${base}tex.wasm.gz`),
        fetchGunzip(`${base}tex_files.tar.gz`),
      ]);
      post({type: 'progress', id, message: 'Initializing WebAssembly TeX engine…'});
      const wasmBuffer = bytecode.buffer.slice(
        bytecode.byteOffset,
        bytecode.byteOffset + bytecode.byteLength
      ) as ArrayBuffer;
      const [wasmModule, texFiles] = await Promise.all([
        WebAssembly.compile(wasmBuffer),
        Promise.resolve(parseTar(tarBytes)),
      ]);
      return {coredump, wasmModule, texFiles};
    })().catch((err) => {
      engineAssetsPromise = null;
      loadedBaseUrl = null;
      throw err;
    });
  }
  return engineAssetsPromise;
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

function extractTexErrorSummary(consoleLines: string[]): string | null {
  const errIdx = consoleLines.findIndex((line) => line.trimStart().startsWith('!'));
  if (errIdx >= 0) {
    return consoleLines.slice(errIdx, errIdx + 6).join('\n').trim();
  }
  const tail = consoleLines
    .filter((line) => line.trim().length > 0)
    .slice(-6)
    .join('\n')
    .trim();
  return tail || null;
}

function getTfmBytes(fontName: string): Uint8Array {
  let cached = tfmCache.get(fontName);
  if (!cached) {
    cached = Uint8Array.from(tfmData(fontName));
    tfmCache.set(fontName, cached);
  }
  return cached;
}

async function runTexWasm(
  fullInput: string,
  assets: EngineAssets,
  jobId: number
): Promise<Uint8Array> {
  const filesystem = new Map<string, Uint8Array>();
  filesystem.set('input.tex', textEncoder.encode(fullInput));
  const inputBytes = textEncoder.encode(' input.tex \n\\end\n');

  let files: OpenFile[] = [];
  let consoleBuffer = '';
  const consoleLines: string[] = [];
  let lastHeartbeatAt = Date.now();

  const wasmMemory = new WebAssembly.Memory({initial: WASM_PAGES, maximum: WASM_PAGES});
  const memU8 = new Uint8Array(wasmMemory.buffer);
  const memU32 = new Uint32Array(wasmMemory.buffer);
  memU8.set(assets.coredump);

  let finishedResolved = false;
  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });

  const texFinalEnd = () => {
    if (consoleBuffer.length) pushConsole('\n');
    if (!finishedResolved) {
      finishedResolved = true;
      resolveFinished();
    }
  };

  const pushConsole = (chunk: string) => {
    consoleBuffer += chunk;
    if (consoleBuffer.includes('\n')) {
      const lines = consoleBuffer.split('\n');
      consoleBuffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.length > 0) {
          consoleLines.push(line);
          if (consoleLines.length > 120) consoleLines.shift();
        }
      }
    }
  };

  const ensureCapacity = (file: OpenFile, extraBytes: number) => {
    const needed = file.position + extraBytes;
    if (needed <= file.content.length) return;
    let nextCap = Math.max(4096, file.content.length * 2);
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(file.content.subarray(0, file.position));
    file.content = grown;
  };

  const writeByte = (descriptor: number, byte: number) => {
    if (descriptor < 0 || files[descriptor]?.stdout) {
      pushConsole(String.fromCharCode(byte));
      return;
    }
    const file = files[descriptor];
    if (file.position >= file.content.length) {
      ensureCapacity(file, 1);
    }
    file.content[file.position++] = byte;
  };

  const writeAsciiString = (descriptor: number, str: string) => {
    if (descriptor < 0 || files[descriptor]?.stdout) {
      pushConsole(str);
      return;
    }
    const file = files[descriptor];
    ensureCapacity(file, str.length);
    for (let i = 0; i < str.length; i++) {
      file.content[file.position++] = str.charCodeAt(i);
    }
  };

  const readMemString = (pointer: number, length: number): string => {
    let out = '';
    for (let i = 0; i < length; i++) {
      out += String.fromCharCode(memU8[pointer + i]);
    }
    return out;
  };

  // Pure synchronous file open against pre-unpacked in-memory texFiles (zero Asyncify sleeps).
  const openSync = (filename: string, mode: 'r' | 'w'): number => {
    const now = Date.now();
    if (now - lastHeartbeatAt > 4000) {
      lastHeartbeatAt = now;
      post({type: 'progress', id: jobId, message: 'Compiling LaTeX / TikZ diagram…'});
    }

    let buffer: Uint8Array = new Uint8Array(0);
    const fsHit = filesystem.get(filename);
    if (fsHit) {
      buffer = fsHit;
    } else if (/\.tfm$/i.test(filename)) {
      buffer = getTfmBytes(filename.replace(/\.tfm$/i, ''));
    } else if (mode === 'r') {
      const descriptor = files.findIndex(
        (element) => element.filename === filename && !element.erstat
      );
      if (descriptor === -1) {
        const found = /\.(aux|log|dvi)$/i.test(filename)
          ? undefined
          : assets.texFiles.get(normalizeTexPath(filename));
        if (found) {
          filesystem.set(filename, found);
          buffer = found;
        } else {
          files.push({
            filename,
            erstat: 1,
            eoln: false,
            position: 0,
            position2: 0,
            content: buffer,
          });
          return files.length - 1;
        }
      }
    }

    const fd = files.length;
    files.push({
      filename,
      position: 0,
      position2: 0,
      erstat: 0,
      eoln: false,
      content: buffer,
      descriptor: fd,
    });
    return fd;
  };

  const libraryImports: WebAssembly.ModuleImports = {
    getCurrentMinutes() {
      const d = new Date();
      return 60 * d.getHours() + d.getMinutes();
    },
    getCurrentDay() {
      return new Date().getDate();
    },
    getCurrentMonth() {
      return new Date().getMonth() + 1;
    },
    getCurrentYear() {
      return new Date().getFullYear();
    },
    printString(descriptor: number, x: number) {
      const len = memU8[x];
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(readMemString(x + 1, len));
        return;
      }
      const file = files[descriptor];
      ensureCapacity(file, len);
      file.content.set(memU8.subarray(x + 1, x + 1 + len), file.position);
      file.position += len;
    },
    printBoolean(descriptor: number, x: number) {
      writeAsciiString(descriptor, x ? 'TRUE' : 'FALSE');
    },
    printChar(descriptor: number, x: number) {
      writeByte(descriptor, x);
    },
    printInteger(descriptor: number, x: number) {
      writeAsciiString(descriptor, x.toString());
    },
    printFloat(descriptor: number, x: number) {
      writeAsciiString(descriptor, x.toString());
    },
    printNewline(descriptor: number) {
      writeByte(descriptor, 10);
    },
    reset(length: number, pointer: number) {
      let filename = readMemString(pointer, length).replace(/\0+$/g, '');
      if (filename.startsWith('{')) {
        filename = filename.replace(/^\{/, '').replace(/}.*/, '');
      }
      if (filename.startsWith('"')) {
        filename = filename.replace(/^"/, '').replace(/".*/, '');
      }
      filename = filename
        .replace(/ +$/, '')
        .replace(/^\*/, '')
        .replace(/^TeXfonts:/, '');
      if (filename === 'TeXformats:TEX.POOL') filename = 'tex.pool';
      if (filename === 'TTY:') {
        files.push({
          filename: 'stdin',
          stdin: true,
          position: 0,
          position2: 0,
          erstat: 0,
          eoln: false,
          content: inputBytes,
        });
        return files.length - 1;
      }
      return openSync(filename, 'r');
    },
    rewrite(length: number, pointer: number) {
      let filename = readMemString(pointer, length).replace(/ +$/, '');
      if (filename.startsWith('"')) {
        filename = filename.replace(/^"/, '').replace(/".*/, '');
      }
      if (filename === 'TTY:') {
        files.push({
          filename: 'stdout',
          stdout: true,
          erstat: 0,
          eoln: false,
          position: 0,
          position2: 0,
          content: new Uint8Array(0),
        });
        return files.length - 1;
      }
      return openSync(filename, 'w');
    },
    close() {
      // No-op in memory filesystem.
    },
    eof(descriptor: number) {
      return files[descriptor]?.eof ? 1 : 0;
    },
    erstat(descriptor: number) {
      return files[descriptor]?.erstat ?? 1;
    },
    eoln(descriptor: number) {
      return files[descriptor]?.eoln ? 1 : 0;
    },
    inputln(
      descriptor: number,
      bypassEoln: number,
      bufferp: number,
      firstp: number,
      lastp: number
    ) {
      const file = files[descriptor];
      const firstVal = memU32[firstp >> 2];
      let lastVal = firstVal;

      if (bypassEoln && !file.eof && file.eoln) {
        file.position2 += 1;
      }

      const content = file.content;
      let endOfLine = content.indexOf(10, file.position2);
      if (endOfLine < 0) endOfLine = content.length;

      if (file.position2 >= content.length) {
        memU32[lastp >> 2] = lastVal;
        if (file.stdin) {
          texFinalEnd();
        }
        file.eof = true;
        return false;
      }

      memU8.set(content.subarray(file.position2, endOfLine), bufferp + firstVal);
      lastVal = firstVal + endOfLine - file.position2;
      while (lastVal > firstVal && memU8[bufferp + lastVal - 1] === 32) {
        lastVal -= 1;
      }
      memU32[lastp >> 2] = lastVal;
      file.position2 = endOfLine;
      file.eoln = true;
      return true;
    },
    get(descriptor: number, pointer: number, length: number) {
      const file = files[descriptor];
      if (file.stdin) {
        if (file.position >= inputBytes.length) {
          memU8[pointer] = 13;
          file.eof = true;
          texFinalEnd();
        } else {
          memU8[pointer] = inputBytes[file.position];
        }
      } else if (file.descriptor !== undefined) {
        const avail = file.content.length - file.position;
        const copyLen = avail < length ? avail : length;
        if (copyLen <= 0) {
          memU8[pointer] = 0;
          file.eof = true;
          file.eoln = true;
          return;
        }
        memU8.set(file.content.subarray(file.position, file.position + copyLen), pointer);
      } else {
        file.eof = true;
        file.eoln = true;
        return;
      }
      const ch = memU8[pointer];
      file.eoln = ch === 10 || ch === 13;
      file.position += length;
    },
    put(descriptor: number, pointer: number, length: number) {
      const file = files[descriptor];
      ensureCapacity(file, length);
      file.content.set(memU8.subarray(pointer, pointer + length), file.position);
      file.position += length;
    },
    tex_final_end: texFinalEnd,
  };

  const instance = await WebAssembly.instantiate(assets.wasmModule, {
    library: libraryImports,
    env: {memory: wasmMemory},
  });
  const wasmExports = instance.exports as TikzWasmExports;

  try {
    wasmExports.main();
    await finished;
  } catch (err) {
    const summary = extractTexErrorSummary(consoleLines);
    throw new Error(
      summary || (err instanceof Error ? err.message : 'TeX WASM execution failed.')
    );
  }

  const dviFile = files.find((f) => f.filename === 'input.dvi' && !f.erstat && f.position > 0);
  if (!dviFile) {
    const summary = extractTexErrorSummary(consoleLines);
    throw new Error(
      summary ||
        'TikZ compilation failed without producing output. Check your LaTeX syntax and environments.'
    );
  }

  const dviBytes = dviFile.content.slice(0, dviFile.position);
  files = [];
  filesystem.clear();
  return dviBytes;
}

async function dviToSvgString(dvi: Uint8Array): Promise<string> {
  const chunks: string[] = [];

  async function* streamBuffer() {
    yield Buffer.from(dvi);
  }

  await dvi2html(streamBuffer(), {
    write(chunk: Buffer | Uint8Array | string) {
      if (typeof chunk === 'string') {
        chunks.push(chunk);
      } else if (Buffer.isBuffer(chunk)) {
        chunks.push(chunk.toString('utf8'));
      } else {
        chunks.push(textDecoder.decode(chunk));
      }
    },
  });

  let html = chunks.join('');

  // Rewrite pgf IDs in one O(N) pass to prevent inline SVG ID collisions without quadratic loops.
  const idSet = new Set<string>();
  const idMatchRe = /\bid="pgf([^"]*)"/g;
  let idMatch: RegExpExecArray | null;
  while ((idMatch = idMatchRe.exec(html)) !== null) {
    if (idMatch[1]) idSet.add(idMatch[1]);
  }
  if (idSet.size > 0) {
    const hash = fastHashHex(html);
    const escaped = Array.from(idSet)
      .sort((a, b) => b.length - a.length)
      .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const multiRe = new RegExp(`pgf(${escaped.join('|')})`, 'g');
    html = html.replace(multiRe, (_full, suffix: string) => `pgf${hash}${suffix}`);
  }

  // Fixes symbols mapped to soft hyphen (e.g. \Omega, \otimes) not rendering.
  html = html.replaceAll('&#173;', '&#172;');

  const svgStart = html.indexOf('<svg');
  if (svgStart < 0) {
    throw new Error('TikZ compilation produced no SVG element.');
  }
  const svgEnd = html.lastIndexOf('</svg>');
  return svgEnd > svgStart
    ? html.slice(svgStart, svgEnd + '</svg>'.length)
    : `${html.slice(svgStart)}</svg>`;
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

async function loadWorkerFont(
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

async function convertTikzTextToPathsInWorker(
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

  await Promise.all(Array.from(fontNames, (name) => loadWorkerFont(name, fontBaseUrl)));

  return svg.replace(
    /<text\b([^>]*)>([\s\S]*?)<\/text>/gi,
    (fullMatch, attrs: string, body: string) => {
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
      const fill =
        getAttr(attrs, 'fill') ?? styleAttr.match(/\bfill\s*:\s*([^;]+)/i)?.[1]?.trim();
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
    }
  );
}

let workerQueue: Promise<unknown> = Promise.resolve();

self.onmessage = (event: MessageEvent<CompileRequest>) => {
  const {id, fullInput, texBaseUrl, fontBaseUrl} = event.data;
  workerQueue = workerQueue
    .then(async () => {
      try {
        const assets = await loadEngineAssets(texBaseUrl, id);
        post({type: 'progress', id, message: 'Compiling LaTeX / TikZ diagram…'});
        const dvi = await runTexWasm(fullInput, assets, id);
        post({type: 'progress', id, message: 'Generating vector SVG…'});
        const rawSvg = await dviToSvgString(dvi);
        const svg = await convertTikzTextToPathsInWorker(rawSvg, fontBaseUrl);
        post({type: 'result', id, svg});
      } catch (err) {
        post({
          type: 'error',
          id,
          error: err instanceof Error ? err.message : 'TeX compilation failed in browser worker.',
        });
      }
    })
    .catch(() => undefined);
};

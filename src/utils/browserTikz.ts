import {Buffer} from 'buffer';
import {dvi2html, tfmData} from '@prinsss/dvi2html';
import opentype from 'opentype.js';

// Browser-native WebAssembly port of node-tikzjax (TikZ / CircuiTikZ / pgfplots / tikz-cd / chemfig).
// Zero Node.js backend required — loads gzipped TeX core (~4.8 MB total) lazily on first compile.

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
const MAX_CACHE_ENTRIES = 30;
const WASM_PAGES = 1100;
const DATA_ADDR = (WASM_PAGES - 100) * 1024 * 64;
const END_ADDR = WASM_PAGES * 1024 * 64;

interface NormalizedTikzInput {
  body: string;
  texPackages: Record<string, string>;
  tikzLibraries: string;
  addToPreamble: string;
  warnings: string[];
}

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
  asyncify_start_unwind: (addr: number) => void;
  asyncify_stop_unwind: () => void;
  asyncify_start_rewind: (addr: number) => void;
  asyncify_stop_rewind: () => void;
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
let engineAssetsPromise: Promise<EngineAssets> | null = null;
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

function normalizeTexPath(rawPath: string): string {
  let cleaned = rawPath.replace(/\\/g, '/').trim();
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  if (cleaned.startsWith('tex_files/')) cleaned = cleaned.slice('tex_files/'.length);
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  while (cleaned.startsWith('/')) cleaned = cleaned.slice(1);
  return cleaned;
}

function decodeAsciiNullTerminated(bytes: Uint8Array): string {
  let end = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) {
      end = i;
      break;
    }
  }
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end));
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

    const combinedName =
      longNameOverride ?? (prefix ? `${prefix}/${rawName}` : rawName);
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
  // Handle hosts/CDNs that transparently decompress .gz via Content-Encoding: gzip.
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

function getDefaultTexBaseUrl(): string {
  return new URL('vendor/tikz-tex/', document.baseURI).href;
}

function getDefaultFontBaseUrl(): string {
  return new URL('vendor/tikz-fonts/bakoma/ttf/', document.baseURI).href;
}

function loadEngineAssets(
  texBaseUrl: string,
  onProgress?: (message: string) => void
): Promise<EngineAssets> {
  if (!engineAssetsPromise) {
    onProgress?.('Downloading browser TeX engine (~5 MB, cached after first load)…');
    engineAssetsPromise = (async () => {
      const base = texBaseUrl.endsWith('/') ? texBaseUrl : `${texBaseUrl}/`;
      const [coredump, bytecode, tarBytes] = await Promise.all([
        fetchGunzip(`${base}core.dump.gz`),
        fetchGunzip(`${base}tex.wasm.gz`),
        fetchGunzip(`${base}tex_files.tar.gz`),
      ]);
      onProgress?.('Initializing WebAssembly TeX engine…');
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

async function runTexWasm(fullInput: string, assets: EngineAssets): Promise<Uint8Array> {
  let filesystem: Record<string, Uint8Array> = {};
  let files: OpenFile[] = [];
  let consoleBuffer = '';
  const consoleLines: string[] = [];
  let memory: ArrayBuffer | null = null;
  let view: Int32Array | null = null;
  let inputBuffer = ' input.tex \n\\end\n';
  let wasmExports: TikzWasmExports | null = null;
  let sleeping = false;
  let aborted = false;

  let resolveFinished!: () => void;
  let rejectFinished!: (err: unknown) => void;
  const finished = new Promise<void>((resolve, reject) => {
    resolveFinished = resolve;
    rejectFinished = reject;
  });

  const startUnwind = () => {
    if (view) {
      view[DATA_ADDR >> 2] = DATA_ADDR + 8;
      view[(DATA_ADDR + 4) >> 2] = END_ADDR;
    }
    wasmExports!.asyncify_start_unwind(DATA_ADDR);
  };

  const startRewind = () => {
    wasmExports!.asyncify_start_rewind(DATA_ADDR);
    wasmExports!.main();
  };

  const stopRewind = () => {
    wasmExports!.asyncify_stop_rewind();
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

  const writeSync = (file: OpenFile, buf: Uint8Array, pointer = 0, length?: number) => {
    const len = length ?? buf.length - pointer;
    while (len > file.content.length - file.position) {
      const grown = new Uint8Array(1 + file.content.length * 2);
      grown.set(file.content);
      file.content = grown;
    }
    file.content.subarray(file.position).set(buf.subarray(pointer, pointer + len));
    file.position += len;
  };

  const readSync = (
    file: OpenFile,
    buf: Uint8Array,
    pointer = 0,
    length?: number,
    seek = 0
  ): number => {
    let len = length ?? buf.length - pointer;
    if (len > file.content.length - seek) {
      len = file.content.length - seek;
    }
    if (len <= 0) return 0;
    buf.subarray(pointer).set(file.content.subarray(seek, seek + len));
    return len;
  };

  const openSync = (filename: string, mode: 'r' | 'w'): number => {
    const initialSleepState = sleeping;
    if (sleeping) {
      stopRewind();
      sleeping = false;
    }

    let buffer: Uint8Array = new Uint8Array();
    if (filesystem[filename]) {
      buffer = filesystem[filename];
    } else if (/\.tfm$/i.test(filename)) {
      buffer = Uint8Array.from(tfmData(filename.replace(/\.tfm$/i, '')));
    } else if (mode === 'r') {
      const descriptor = files.findIndex(
        (element) => element.filename === filename && !element.erstat
      );
      if (descriptor === -1) {
        if (initialSleepState || /\.(aux|log|dvi)$/i.test(filename)) {
          files.push({
            filename,
            erstat: 1,
            eoln: false,
            position: 0,
            position2: 0,
            content: new Uint8Array(),
          });
          return files.length - 1;
        }

        startUnwind();
        sleeping = true;
        setTimeout(() => {
          if (aborted) return;
          const normalizedKey = normalizeTexPath(filename);
          const found = assets.texFiles.get(normalizedKey);
          if (found) {
            filesystem[filename] = found;
          }
          try {
            startRewind();
          } catch (err) {
            aborted = true;
            rejectFinished(err);
          }
        }, 0);
        return -1;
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

  const readMemString = (pointer: number, length: number): string => {
    const bytes = new Uint8Array(memory!, pointer, length);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      out += String.fromCharCode(bytes[i]);
    }
    return out;
  };

  const texFinalEnd = () => {
    if (consoleBuffer.length) pushConsole('\n');
    resolveFinished();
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
      const len = new Uint8Array(memory!, x, 1)[0];
      const str = readMemString(x + 1, len);
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(str);
        return;
      }
      writeSync(files[descriptor], Buffer.from(str));
    },
    printBoolean(descriptor: number, x: number) {
      const str = x ? 'TRUE' : 'FALSE';
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(str);
        return;
      }
      writeSync(files[descriptor], Buffer.from(str));
    },
    printChar(descriptor: number, x: number) {
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(String.fromCharCode(x));
        return;
      }
      writeSync(files[descriptor], new Uint8Array([x]));
    },
    printInteger(descriptor: number, x: number) {
      const str = x.toString();
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(str);
        return;
      }
      writeSync(files[descriptor], Buffer.from(str));
    },
    printFloat(descriptor: number, x: number) {
      const str = x.toString();
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole(str);
        return;
      }
      writeSync(files[descriptor], Buffer.from(str));
    },
    printNewline(descriptor: number) {
      if (descriptor < 0 || files[descriptor]?.stdout) {
        pushConsole('\n');
        return;
      }
      writeSync(files[descriptor], new Uint8Array([10]));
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
          content: Buffer.from(inputBuffer),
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
          content: new Uint8Array(),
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
      lastp: number,
      _maxBufStackp: number,
      bufSize: number
    ) {
      const file = files[descriptor];
      const buffer = new Uint8Array(memory!, bufferp, bufSize);
      const first = new Uint32Array(memory!, firstp, 4);
      const last = new Uint32Array(memory!, lastp, 4);
      last[0] = first[0];

      if (bypassEoln && !file.eof && file.eoln) {
        file.position2 += 1;
      }

      let endOfLine = file.content.indexOf(10, file.position2);
      if (endOfLine < 0) endOfLine = file.content.length;

      if (file.position2 >= file.content.length) {
        if (file.stdin) {
          texFinalEnd();
        }
        file.eof = true;
        return false;
      }

      buffer.subarray(first[0]).set(file.content.subarray(file.position2, endOfLine));
      last[0] = first[0] + endOfLine - file.position2;
      while (last[0] > first[0] && buffer[last[0] - 1] === 32) {
        last[0] -= 1;
      }
      file.position2 = endOfLine;
      file.eoln = true;
      return true;
    },
    get(descriptor: number, pointer: number, length: number) {
      const file = files[descriptor];
      const buffer = new Uint8Array(memory!);
      if (file.stdin) {
        if (file.position >= inputBuffer.length) {
          buffer[pointer] = 13;
          file.eof = true;
          texFinalEnd();
        } else {
          buffer[pointer] = inputBuffer.charCodeAt(file.position);
        }
      } else if (file.descriptor !== undefined) {
        if (readSync(file, buffer, pointer, length, file.position) === 0) {
          buffer[pointer] = 0;
          file.eof = true;
          file.eoln = true;
          return;
        }
      } else {
        file.eof = true;
        file.eoln = true;
        return;
      }
      file.eoln = buffer[pointer] === 10 || buffer[pointer] === 13;
      file.position += length;
    },
    put(descriptor: number, pointer: number, length: number) {
      const buffer = new Uint8Array(memory!);
      writeSync(files[descriptor], buffer, pointer, length);
    },
    tex_final_end: texFinalEnd,
  };

  filesystem['input.tex'] = Buffer.from(fullInput);

  const wasmMemory = new WebAssembly.Memory({initial: WASM_PAGES, maximum: WASM_PAGES});
  const memView = new Uint8Array(wasmMemory.buffer, 0, WASM_PAGES * 65536);
  memView.set(assets.coredump);
  memory = wasmMemory.buffer;
  view = new Int32Array(memory);
  inputBuffer = ' input.tex \n\\end\n';

  const instance = await WebAssembly.instantiate(assets.wasmModule, {
    library: libraryImports,
    env: {memory: wasmMemory},
  });
  wasmExports = instance.exports as TikzWasmExports;

  try {
    wasmExports.main();
    wasmExports.asyncify_stop_unwind();
    await finished;
  } catch (err) {
    aborted = true;
    const summary = extractTexErrorSummary(consoleLines);
    throw new Error(
      summary || (err instanceof Error ? err.message : 'TeX WASM execution failed.')
    );
  } finally {
    aborted = true;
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
  filesystem = {};
  memory = null;
  view = null;
  wasmExports = null;
  return dviBytes;
}

async function dviToBrowserSvg(dvi: Uint8Array): Promise<string> {
  let html = '';

  async function* streamBuffer() {
    yield Buffer.from(dvi);
  }

  await dvi2html(streamBuffer(), {
    write(chunk: Buffer | Uint8Array | string) {
      html += typeof chunk === 'string' ? chunk : chunk.toString();
    },
  });

  // Assign unique IDs to SVG elements so multiple inline diagrams never collide.
  const ids = html.match(/\bid="pgf[^"]*"/g);
  if (ids) {
    ids.sort((a, b) => b.length - a.length);
    const hash = fastHashHex(html);
    for (const id of ids) {
      const pgfIdString = id.replace(/id="pgf(.*)"/, '$1');
      html = html.replaceAll(`pgf${pgfIdString}`, `pgf${hash}${pgfIdString}`);
    }
  }

  // Fixes symbols mapped to soft hyphen (e.g. \Omega, \otimes) not rendering.
  html = html.replaceAll('&#173;', '&#172;');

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

// Convert referenced BaKoMa <text> elements into crisp inline <path> outlines directly in the browser.
// Eliminates @font-face CORS/opaque-origin failures inside sandbox="" iframes and makes exported SVGs self-contained.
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

  const assets = await loadEngineAssets(texBaseUrl, options.onProgress);

  return enqueueRender(async () => {
    const hit = browserSvgCache.get(cacheKey);
    if (hit) return hit;

    options.onProgress?.('Compiling LaTeX / TikZ in browser…');
    const dvi = await runTexWasm(fullInput, assets);
    const rawSvg = await dviToBrowserSvg(dvi);
    const outlinedSvg = await convertTikzTextToPathsInBrowser(rawSvg, fontBaseUrl);
    const result: BrowserTikzResult = {svg: outlinedSvg, warnings: normalized.warnings};
    setCachedResult(cacheKey, result);
    return result;
  });
}

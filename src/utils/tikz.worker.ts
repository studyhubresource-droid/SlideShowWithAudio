import {Buffer} from 'buffer';
import {dvi2html, tfmData} from '@prinsss/dvi2html';

// Dedicated Web Worker for WebAssembly TeX compilation (TikZ / CircuiTikZ / pgfplots / tikz-cd / chemfig).
// Keeps the 69 MB TeX core decompression and WASM execution completely off the browser's main UI thread
// so clicking, scrolling, and audio lesson playback never freeze.

const WASM_PAGES = 1100;
const DATA_ADDR = (WASM_PAGES - 100) * 1024 * 64;
const END_ADDR = WASM_PAGES * 1024 * 64;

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

interface CompileRequest {
  id: number;
  fullInput: string;
  texBaseUrl: string;
}

type WorkerResponse =
  | {type: 'progress'; id: number; message: string}
  | {type: 'result'; id: number; html: string}
  | {type: 'error'; id: number; error: string};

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

async function dviToSvgHtml(dvi: Uint8Array): Promise<string> {
  let html = '';

  async function* streamBuffer() {
    yield Buffer.from(dvi);
  }

  await dvi2html(streamBuffer(), {
    write(chunk: Buffer | Uint8Array | string) {
      html += typeof chunk === 'string' ? chunk : chunk.toString();
    },
  });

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
  return html;
}

let workerQueue: Promise<unknown> = Promise.resolve();

self.onmessage = (event: MessageEvent<CompileRequest>) => {
  const {id, fullInput, texBaseUrl} = event.data;
  workerQueue = workerQueue
    .then(async () => {
      try {
        const assets = await loadEngineAssets(texBaseUrl, id);
        post({type: 'progress', id, message: 'Compiling LaTeX / TikZ in browser…'});
        const dvi = await runTexWasm(fullInput, assets);
        const html = await dviToSvgHtml(dvi);
        post({type: 'result', id, html});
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

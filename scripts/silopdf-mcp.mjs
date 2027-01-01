#!/usr/bin/env node
/**
 * SiloPDF Local MCP Server v1.2.0 (100% Offline, Zero External npm Install)
 * Communicates via newline-delimited JSON-RPC 2.0 over stdio.
 * Zero network imports, zero subprocess imports, zero external packages required.
 */

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline";
import { format as utilFormat } from "node:util";

// CRITICAL stdout hygiene: keep stdout strictly reserved for JSON-RPC messages.
const writeErr = (...args) => {
  process.stderr.write(`${utilFormat(...args)}\n`);
};
console.log = writeErr;
console.info = writeErr;
console.warn = writeErr;
console.debug = writeErr;
console.error = writeErr;

const SERVER_NAME = "silopdf-local";
const SERVER_VERSION = "1.2.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_INPUT_BYTES = 100 * 1024 * 1024; // 100 MB (guards V8 heap during pdf-lib parsing)
const MAX_MERGE_TOTAL_BYTES = 150 * 1024 * 1024; // 150 MB combined merge cap
const MAX_RENDER_PAGES_PER_CALL = 20;
const PT_TO_MM = 25.4 / 72;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LIB_DIR = path.resolve(__dirname, "..", "lib");

let cachedPdfLib = null;
let cachedPdfJs = null;
let cachedFontkit = null;
let cachedUnicodeFontBytes = null;
let cachedJpegJs = null;
let cachedQpdf = null;
let cachedPdfium = null;
let qpdfSeq = 0;
let qpdfLastErr = "";

const require = createRequire(import.meta.url);

// ---------------------------------------------------------------------------
// Lazy Loaders (100% Offline from ./lib)
// ---------------------------------------------------------------------------

function loadPdfLib() {
  if (cachedPdfLib) return cachedPdfLib;
  const mod = require(path.join(LIB_DIR, "pdf-lib.min.js"));
  if (!mod || !mod.PDFDocument) {
    throw new Error("Failed to initialize bundled pdf-lib.");
  }
  cachedPdfLib = mod;
  return cachedPdfLib;
}

function loadFontkit() {
  if (cachedFontkit) return cachedFontkit;
  cachedFontkit = require(path.join(LIB_DIR, "fontkit.umd.min.js"));
  return cachedFontkit;
}

function loadUnicodeFontBytes() {
  if (cachedUnicodeFontBytes) return cachedUnicodeFontBytes;
  cachedUnicodeFontBytes = fs.readFileSync(path.join(LIB_DIR, "fonts", "DejaVuSans.ttf"));
  return cachedUnicodeFontBytes;
}

function loadJpegJs() {
  if (cachedJpegJs) return cachedJpegJs;
  cachedJpegJs = require(path.join(LIB_DIR, "jpeg-js"));
  return cachedJpegJs;
}

async function loadQpdf() {
  if (cachedQpdf) return cachedQpdf;
  const createQpdf = require(path.join(LIB_DIR, "qpdf", "qpdf.js"));
  const wasmBinary = fs.readFileSync(path.join(LIB_DIR, "qpdf", "qpdf.wasm"));
  cachedQpdf = await createQpdf({
    wasmBinary,
    noInitialRun: true,
    print: (line) => writeErr("[qpdf]", line),
    printErr: (line) => {
      qpdfLastErr = `${qpdfLastErr ? `${qpdfLastErr}\n` : ""}${line}`;
      writeErr("[qpdf]", line);
    },
  });
  return cachedQpdf;
}

async function loadPdfium() {
  if (cachedPdfium) return cachedPdfium;
  const pdfiumMod = await import(pathToFileURL(path.join(LIB_DIR, "pdfium", "index.esm.js")).href);
  const wasmBinary = fs.readFileSync(path.join(LIB_DIR, "pdfium", "pdfium.wasm"));
  cachedPdfium = await pdfiumMod.PDFiumLibrary.init({ wasmBinary });
  return cachedPdfium;
}

function ensurePdfJsPolyfills() {
  // Minimal ES2025 polyfills so bundled PDF.js works on Node.js 20/22 (no-ops on Node 24+).
  if (typeof Promise.try !== "function") {
    Promise.try = function (fn, ...args) {
      return new Promise((resolve) => resolve(fn(...args)));
    };
  }
  if (typeof Uint8Array.prototype.toHex !== "function") {
    Uint8Array.prototype.toHex = function () {
      return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("hex");
    };
  }
  if (typeof Uint8Array.prototype.toBase64 !== "function") {
    Uint8Array.prototype.toBase64 = function () {
      return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString("base64");
    };
  }
  if (typeof Uint8Array.fromBase64 !== "function") {
    Uint8Array.fromBase64 = function (b64) {
      return new Uint8Array(Buffer.from(String(b64), "base64"));
    };
  }
  if (typeof Math.sumPrecise !== "function") {
    Math.sumPrecise = function (iterable) {
      let sum = 0;
      for (const v of iterable) sum += Number(v);
      return sum;
    };
  }
  if (typeof Map.prototype.getOrInsert !== "function") {
    Map.prototype.getOrInsert = function (key, defaultValue) {
      if (this.has(key)) return this.get(key);
      this.set(key, defaultValue);
      return defaultValue;
    };
  }
  if (typeof Map.prototype.getOrInsertComputed !== "function") {
    Map.prototype.getOrInsertComputed = function (key, callbackFn) {
      if (this.has(key)) return this.get(key);
      const value = callbackFn(key);
      this.set(key, value);
      return value;
    };
  }
  if (typeof WeakMap.prototype.getOrInsertComputed !== "function") {
    WeakMap.prototype.getOrInsertComputed = function (key, callbackFn) {
      if (this.has(key)) return this.get(key);
      const value = callbackFn(key);
      this.set(key, value);
      return value;
    };
  }
  if (typeof Set.prototype.intersection !== "function") {
    Set.prototype.intersection = function (other) {
      const out = new Set();
      for (const v of this) {
        if (other.has(v)) out.add(v);
      }
      return out;
    };
  }
}

async function loadPdfJs() {
  if (cachedPdfJs) return cachedPdfJs;
  ensurePdfJsPolyfills();
  const pdfJsPath = path.join(LIB_DIR, "pdf.min.mjs");
  const workerPath = path.join(LIB_DIR, "pdf.worker.min.mjs");
  const workerMod = await import(pathToFileURL(workerPath).href);
  if (workerMod?.WorkerMessageHandler) {
    globalThis.pdfjsWorker = workerMod;
  }
  const pdfjs = await import(pathToFileURL(pdfJsPath).href);
  if (pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;
  }
  cachedPdfJs = pdfjs;
  return cachedPdfJs;
}

// ---------------------------------------------------------------------------
// File, Math, Color, PNG Helpers
// ---------------------------------------------------------------------------

function resolveUserPath(filePath) {
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error("Path must be a non-empty string.");
  }
  return path.resolve(filePath.trim());
}

function readPdfBytes(filePath) {
  const absPath = resolveUserPath(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${absPath}`);
  }
  if (stat.size > MAX_INPUT_BYTES) {
    throw new Error(
      `File exceeds maximum allowed size (${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MB) to protect local memory: ${absPath}. Split the PDF into smaller parts first.`
    );
  }
  const raw = fs.readFileSync(absPath);
  return {
    absPath,
    size: stat.size,
    bytes: new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)),
  };
}

function readImageBytes(filePath) {
  const absPath = resolveUserPath(filePath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`Image file not found: ${absPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`Path is not a regular file: ${absPath}`);
  }
  if (stat.size > MAX_INPUT_BYTES) {
    throw new Error(
      `Image exceeds maximum allowed size (${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MB): ${absPath}`
    );
  }
  const raw = fs.readFileSync(absPath);
  return {
    absPath,
    size: stat.size,
    bytes: new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)),
  };
}

function defaultSiblingPath(inputAbsPath, suffix) {
  const dir = path.dirname(inputAbsPath);
  const ext = path.extname(inputAbsPath);
  const stem = path.basename(inputAbsPath, ext || undefined);
  return path.join(dir, `${stem}.${suffix}.pdf`);
}

function prepareOutputPath(outputPath, fallbackPath, overwrite = false) {
  const absOut = resolveUserPath(outputPath ?? fallbackPath);
  if (fs.existsSync(absOut) && !overwrite) {
    throw new Error(
      `Output file already exists: ${absOut}. Choose a different output_path or pass overwrite: true explicitly.`
    );
  }
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  return absOut;
}

function writePdfFile(outputAbsPath, bytes) {
  fs.writeFileSync(outputAbsPath, Buffer.from(bytes));
  return bytes.byteLength ?? bytes.length;
}

function parsePageRanges(rangeStr, totalPages) {
  if (typeof rangeStr !== "string" || rangeStr.trim() === "") {
    throw new Error("Page range must be a non-empty string (e.g. '1-3,5').");
  }
  const result = [];
  const parts = rangeStr.split(",");
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const m = /^(\d+)\s*-\s*(\d+)$/.exec(part);
    if (m) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start < 1 || end < 1 || start > totalPages || end > totalPages) {
        throw new Error(
          `Page range '${part}' is out of bounds (document has ${totalPages} page(s)).`
        );
      }
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        result.push(p - 1);
      }
    } else if (/^\d+$/.test(part)) {
      const pageNum = Number(part);
      if (pageNum < 1 || pageNum > totalPages) {
        throw new Error(
          `Page ${pageNum} is out of bounds (document has ${totalPages} page(s)).`
        );
      }
      result.push(pageNum - 1);
    } else {
      throw new Error(`Invalid page range token: '${part}'. Use formats like '1-3,5,8-10'.`);
    }
  }
  if (result.length === 0) {
    throw new Error("Page range did not select any pages.");
  }
  return result;
}

function safeDateString(getter) {
  try {
    const d = getter();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
  } catch {
    return null;
  }
}

function safeMetaString(getter) {
  try {
    const v = getter();
    if (v === undefined || v === null) return null;
    const s = String(v);
    return s.length > 0 ? s : null;
  } catch {
    return null;
  }
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function normalizeRotation(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid rotation angle: ${deg}`);
  }
  const mod = ((Math.round(n) % 360) + 360) % 360;
  if (mod !== 0 && mod !== 90 && mod !== 180 && mod !== 270) {
    throw new Error(`Rotation must be a multiple of 90 degrees (got ${deg}).`);
  }
  return mod;
}

function parseHexColor(hex) {
  if (typeof hex !== "string") return { r: 0.45, g: 0.45, b: 0.45 };
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(cleaned)) {
    throw new Error(`Invalid hex color '${hex}'. Expected '#RRGGBB'.`);
  }
  return {
    r: parseInt(cleaned.slice(0, 2), 16) / 255,
    g: parseInt(cleaned.slice(2, 4), 16) / 255,
    b: parseInt(cleaned.slice(4, 6), 16) / 255,
  };
}

function detectImageFormat(bytes) {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  return null;
}

// Pure-JS RGBA -> PNG encoder using node:zlib (zero extra deps)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodeRgbaToPng(rgba, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstRow = y * (stride + 1);
    raw[dstRow] = 0; // filter type None
    const srcStart = y * stride;
    raw.set(rgba.subarray(srcStart, srcStart + stride), dstRow + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// JPEG Metadata Scrubber, EXIF Orientation Fixer & Bilinear Downscaler
// ---------------------------------------------------------------------------

function inspectJpegMetadataSegments(jpegBytes) {
  const found = new Set();
  if (jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return [];
  }
  let pos = 2;
  while (pos + 1 < jpegBytes.length) {
    if (jpegBytes[pos] !== 0xff) break;
    while (pos < jpegBytes.length && jpegBytes[pos] === 0xff) pos++;
    if (pos >= jpegBytes.length) break;
    const marker = jpegBytes[pos++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue; // standalone
    if (pos + 1 >= jpegBytes.length) break;
    const segLen = (jpegBytes[pos] << 8) | jpegBytes[pos + 1];
    if (segLen < 2 || pos + segLen > jpegBytes.length) break;

    if (marker === 0xe1) found.add("EXIF/XMP (APP1)");
    else if (marker === 0xed) found.add("IPTC (APP13)");
    else if (marker === 0xfe) found.add("Comment (COM)");
    pos += segLen;
  }
  return Array.from(found);
}

function stripJpegMetadataSegments(jpegBytes) {
  if (jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return { bytes: jpegBytes, stripped: false, removedSegments: [] };
  }
  const chunks = [jpegBytes.subarray(0, 2)]; // SOI
  const removed = new Set();
  let pos = 2;

  while (pos + 1 < jpegBytes.length) {
    const markerStart = pos;
    if (jpegBytes[pos] !== 0xff) {
      chunks.push(jpegBytes.subarray(pos));
      break;
    }
    while (pos < jpegBytes.length && jpegBytes[pos] === 0xff) pos++;
    if (pos >= jpegBytes.length) {
      chunks.push(jpegBytes.subarray(markerStart));
      break;
    }
    const marker = jpegBytes[pos++];
    if (marker === 0xda || marker === 0xd9) {
      // SOS or EOI: copy rest of stream untouched
      chunks.push(jpegBytes.subarray(markerStart));
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(jpegBytes.subarray(markerStart, pos));
      continue;
    }
    if (pos + 1 >= jpegBytes.length) {
      chunks.push(jpegBytes.subarray(markerStart));
      break;
    }
    const segLen = (jpegBytes[pos] << 8) | jpegBytes[pos + 1];
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > jpegBytes.length) {
      chunks.push(jpegBytes.subarray(markerStart));
      break;
    }

    if (marker === 0xe1 || marker === 0xed || marker === 0xfe) {
      if (marker === 0xe1) removed.add("EXIF/XMP (APP1)");
      else if (marker === 0xed) removed.add("IPTC (APP13)");
      else removed.add("Comment (COM)");
    } else {
      chunks.push(jpegBytes.subarray(markerStart, segEnd));
    }
    pos = segEnd;
  }

  if (removed.size === 0) {
    return { bytes: jpegBytes, stripped: false, removedSegments: [] };
  }
  const totalLen = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return { bytes: out, stripped: true, removedSegments: Array.from(removed) };
}

function parseJpegExifOrientation(jpegBytes) {
  if (jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return 1;
  }
  let pos = 2;
  while (pos + 1 < jpegBytes.length) {
    if (jpegBytes[pos] !== 0xff) break;
    while (pos < jpegBytes.length && jpegBytes[pos] === 0xff) pos++;
    if (pos >= jpegBytes.length) break;
    const marker = jpegBytes[pos++];
    if (marker === 0xda || marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 1 >= jpegBytes.length) break;
    const segLen = (jpegBytes[pos] << 8) | jpegBytes[pos + 1];
    if (segLen < 2 || pos + segLen > jpegBytes.length) break;

    if (marker === 0xe1 && segLen >= 16) {
      const start = pos + 2;
      // Check "Exif\0\0"
      if (
        jpegBytes[start] === 0x45 &&
        jpegBytes[start + 1] === 0x78 &&
        jpegBytes[start + 2] === 0x69 &&
        jpegBytes[start + 3] === 0x66 &&
        jpegBytes[start + 4] === 0x00 &&
        jpegBytes[start + 5] === 0x00
      ) {
        const tiff = start + 6;
        const view = new DataView(jpegBytes.buffer, jpegBytes.byteOffset + tiff, segLen - 8);
        if (view.byteLength < 8) return 1;
        const byteOrder = view.getUint16(0, false);
        const littleEndian = byteOrder === 0x4949;
        if (!littleEndian && byteOrder !== 0x4d4d) return 1;
        if (view.getUint16(2, littleEndian) !== 42) return 1;
        const ifdOffset = view.getUint32(4, littleEndian);
        if (ifdOffset + 2 > view.byteLength) return 1;
        const entries = view.getUint16(ifdOffset, littleEndian);
        for (let i = 0; i < entries; i++) {
          const entryOff = ifdOffset + 2 + i * 12;
          if (entryOff + 12 > view.byteLength) break;
          const tag = view.getUint16(entryOff, littleEndian);
          if (tag === 0x0112) {
            const val = view.getUint16(entryOff + 8, littleEndian);
            return val >= 1 && val <= 8 ? val : 1;
          }
        }
      }
    }
    pos += segLen;
  }
  return 1;
}

function applyExifOrientationRgba(src, w, h, orientation) {
  const swap = orientation >= 5 && orientation <= 8;
  const dw = swap ? h : w;
  const dh = swap ? w : h;
  const dst = new Uint8Array(dw * dh * 4);

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let nx = x;
      let ny = y;
      switch (orientation) {
        case 2: nx = w - 1 - x; ny = y; break;
        case 3: nx = w - 1 - x; ny = h - 1 - y; break;
        case 4: nx = x; ny = h - 1 - y; break;
        case 5: nx = y; ny = x; break;
        case 6: nx = h - 1 - y; ny = x; break;
        case 7: nx = h - 1 - y; ny = w - 1 - x; break;
        case 8: nx = y; ny = w - 1 - x; break;
        default: break;
      }
      const si = (y * w + x) * 4;
      const di = (ny * dw + nx) * 4;
      dst[di] = src[si];
      dst[di + 1] = src[si + 1];
      dst[di + 2] = src[si + 2];
      dst[di + 3] = src[si + 3];
    }
  }
  return { data: dst, width: dw, height: dh };
}

function normalizeJpegOrientation(jpegBytes, stripExif = false) {
  const orientation = parseJpegExifOrientation(jpegBytes);
  if (orientation >= 2 && orientation <= 8) {
    const jpeg = loadJpegJs();
    const decoded = jpeg.decode(jpegBytes, { useTArray: true, maxMemoryUsageInMB: 256 });
    const oriented = applyExifOrientationRgba(decoded.data, decoded.width, decoded.height, orientation);
    const reencoded = jpeg.encode(
      { data: oriented.data, width: oriented.width, height: oriented.height },
      92
    );
    return {
      bytes: new Uint8Array(reencoded.data),
      orientation,
      orientationFixed: true,
      metadataStripped: true,
    };
  }
  if (stripExif) {
    const scrubbed = stripJpegMetadataSegments(jpegBytes);
    return {
      bytes: scrubbed.bytes,
      orientation,
      orientationFixed: false,
      metadataStripped: scrubbed.stripped,
    };
  }
  return { bytes: jpegBytes, orientation, orientationFixed: false, metadataStripped: false };
}

function resizeRgbaBilinear(src, srcW, srcH, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, (y + 0.5) * yRatio - 0.5);
    const y0 = Math.max(0, Math.floor(sy));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, sy - y0);
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, (x + 0.5) * xRatio - 0.5);
      const x0 = Math.max(0, Math.floor(sx));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, sx - x0);
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const di = (y * dstW + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const bot = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        dst[di + c] = Math.round(top * (1 - fy) + bot * fy);
      }
      dst[di + 3] = 255;
    }
  }
  return dst;
}

// ---------------------------------------------------------------------------
// QPDF-WASM Decrypt / Encrypt Helpers
// ---------------------------------------------------------------------------

async function runQpdf(inputBytes, buildArgs) {
  const qpdf = await loadQpdf();
  const id = ++qpdfSeq;
  const inFile = `/in_${id}.pdf`;
  const outFile = `/out_${id}.pdf`;
  qpdfLastErr = "";
  try {
    qpdf.FS.writeFile(inFile, inputBytes);
    const args = buildArgs(inFile, outFile);
    const rc = qpdf.callMain(args);
    let outExists = false;
    try {
      qpdf.FS.stat(outFile);
      outExists = true;
    } catch {
      outExists = false;
    }
    if ((rc === 0 || rc === 3) && outExists) {
      const rawOut = qpdf.FS.readFile(outFile);
      return new Uint8Array(rawOut.slice());
    }
    const detail = qpdfLastErr.trim() || `qpdf exited with code ${rc}`;
    throw new Error(detail);
  } finally {
    try { qpdf.FS.unlink(inFile); } catch {}
    try { qpdf.FS.unlink(outFile); } catch {}
  }
}

async function decryptPdfBytesWithQpdf(bytes, password = "") {
  try {
    return await runQpdf(bytes, (inFile, outFile) => [
      `--password=${password ?? ""}`,
      "--decrypt",
      inFile,
      outFile,
    ]);
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/invalid password/i.test(msg)) {
      throw new Error(
        password
          ? "Invalid password for encrypted PDF."
          : "This PDF is password-protected. Provide the 'password' argument to unlock it locally."
      );
    }
    throw new Error(`Failed to unlock encrypted PDF offline: ${msg}`);
  }
}

async function loadPdfDocument(bytes, options = {}) {
  const { password = "", allowEncryptedFallback = false } = options;
  const { PDFDocument } = loadPdfLib();
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    return { doc, bytes, encrypted: false, unlockedWithQpdf: false };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (!/encrypt/i.test(msg)) {
      throw err;
    }
    // Attempt automatic offline decryption (handles owner-locked PDFs with empty password,
    // and user-password-protected PDFs when password is supplied)
    try {
      const decryptedBytes = await decryptPdfBytesWithQpdf(bytes, password ?? "");
      const doc = await PDFDocument.load(decryptedBytes, { updateMetadata: false });
      return { doc, bytes: decryptedBytes, encrypted: true, unlockedWithQpdf: true };
    } catch (unlockErr) {
      if (allowEncryptedFallback) {
        const doc = await PDFDocument.load(bytes, {
          ignoreEncryption: true,
          updateMetadata: false,
        });
        return { doc, bytes, encrypted: true, unlockedWithQpdf: false, unlockError: unlockErr.message };
      }
      throw unlockErr;
    }
  }
}

async function prepareReadablePdfBytes(bytes, password = "") {
  const { PDFDocument } = loadPdfLib();
  try {
    await PDFDocument.load(bytes, { updateMetadata: false });
    return { bytes, wasEncrypted: false };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/encrypt/i.test(msg)) {
      const dec = await decryptPdfBytesWithQpdf(bytes, password ?? "");
      return { bytes: dec, wasEncrypted: true };
    }
    // Non-encryption error: let downstream PDF.js / PDFium handle or report cleanly
    return { bytes, wasEncrypted: false };
  }
}

// ---------------------------------------------------------------------------
// Unicode Font Helper
// ---------------------------------------------------------------------------

function needsUnicodeFont(pdfLibFont, text) {
  for (const ch of text) {
    if (ch === "\n" || ch === "\r" || ch === "\t") continue;
    try {
      pdfLibFont.encodeText(ch);
    } catch {
      return true;
    }
  }
  return false;
}

async function embedUnicodeFont(doc) {
  doc.registerFontkit(loadFontkit());
  return doc.embedFont(loadUnicodeFontBytes(), { subset: true });
}

// ---------------------------------------------------------------------------
// Deep Privacy Inspection & In-Place Scrubbing
// ---------------------------------------------------------------------------

const ANNOTATION_PRIVACY_KEYS = ["T", "Subj", "CreationDate", "M"];

function isRawJpegImageStream(obj, pdfLib) {
  const { PDFRawStream, PDFName, PDFArray } = pdfLib;
  if (!(obj instanceof PDFRawStream)) return false;
  const subtype = obj.dict.get(PDFName.of("Subtype"));
  if (subtype !== PDFName.of("Image")) return false;
  const filter = obj.dict.get(PDFName.of("Filter"));
  if (filter === PDFName.of("DCTDecode")) return true;
  if (filter instanceof PDFArray && filter.size() === 1 && filter.get(0) === PDFName.of("DCTDecode")) {
    return true;
  }
  return false;
}

function getStructureSummary(pdfDoc, pdfLib) {
  const { PDFName, PDFArray } = pdfLib;
  let hasOutlines = false;
  try {
    const outlines = pdfDoc.catalog.lookup(PDFName.of("Outlines"));
    if (outlines) hasOutlines = true;
  } catch {}

  let formFieldCount = 0;
  try {
    formFieldCount = pdfDoc.getForm().getFields().length;
  } catch {}

  let hasAttachments = false;
  try {
    const names = pdfDoc.catalog.lookup(PDFName.of("Names"));
    if (names && typeof names.has === "function" && names.has(PDFName.of("EmbeddedFiles"))) {
      hasAttachments = true;
    }
    const af = pdfDoc.catalog.lookup(PDFName.of("AF"));
    if (af instanceof PDFArray && af.size() > 0) hasAttachments = true;
  } catch {}

  let hasStructTree = false;
  try {
    if (pdfDoc.catalog.has(PDFName.of("StructTreeRoot"))) hasStructTree = true;
  } catch {}

  return { hasOutlines, formFieldCount, hasAttachments, hasStructTree };
}

function scanDeepPrivacy(pdfDoc, pdfLib) {
  const { PDFName, PDFDict, PDFArray } = pdfLib;
  let pageMetadataCount = 0;
  let pieceInfoCount = 0;
  let annotationMetadataCount = 0;
  let imageMetadataCount = 0;
  const imageMetadataTypes = new Set();
  const annotationKeysFound = new Set();

  if (pdfDoc.catalog.has(PDFName.of("PieceInfo"))) {
    pieceInfoCount++;
  }

  for (const page of pdfDoc.getPages()) {
    if (page.node.has(PDFName.of("Metadata"))) pageMetadataCount++;
    if (page.node.has(PDFName.of("PieceInfo"))) pieceInfoCount++;

    const annots = page.node.lookup(PDFName.of("Annots"));
    if (annots instanceof PDFArray) {
      for (let i = 0; i < annots.size(); i++) {
        const annot = pdfDoc.context.lookup(annots.get(i));
        if (!(annot instanceof PDFDict)) continue;
        const subtype = annot.get(PDFName.of("Subtype"));
        if (subtype === PDFName.of("Widget")) continue; // Preserve AcroForm widgets
        let hit = false;
        for (const k of ANNOTATION_PRIVACY_KEYS) {
          if (annot.has(PDFName.of(k))) {
            hit = true;
            annotationKeysFound.add(k);
          }
        }
        if (hit) annotationMetadataCount++;
      }
    }
  }

  // Check indirect objects for additional PieceInfo or embedded JPEG EXIF/XMP/IPTC/COM
  for (const [, obj] of pdfDoc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      if (obj.has(PDFName.of("PieceInfo"))) {
        // Avoid double-counting catalog/pages if already counted? Keep exact distinct check via Set?
      }
    }
    if (isRawJpegImageStream(obj, pdfLib)) {
      const segs = inspectJpegMetadataSegments(obj.contents);
      if (segs.length > 0) {
        imageMetadataCount++;
        for (const s of segs) imageMetadataTypes.add(s);
      }
    }
  }

  // Accurate unique PieceInfo count across indirect dicts + catalog
  const pieceInfoDicts = new Set();
  if (pdfDoc.catalog.has(PDFName.of("PieceInfo"))) pieceInfoDicts.add(pdfDoc.catalog);
  for (const [, obj] of pdfDoc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.has(PDFName.of("PieceInfo"))) {
      pieceInfoDicts.add(obj);
    }
  }
  pieceInfoCount = pieceInfoDicts.size;

  return {
    pageMetadataCount,
    pieceInfoCount,
    annotationMetadataCount,
    annotationKeysFound: Array.from(annotationKeysFound),
    imageMetadataCount,
    imageMetadataTypes: Array.from(imageMetadataTypes),
  };
}

function inspectLoadedDoc(pdfDoc, absPath, fileSize, isEncrypted = false, unlockError = null) {
  if (isEncrypted && unlockError) {
    let pageCount = null;
    try { pageCount = pdfDoc.getPageCount(); } catch {}
    return {
      path: absPath,
      sizeBytes: fileSize,
      pageCount,
      encrypted: true,
      locked: true,
      privacyStatus: "unknown_encrypted",
      unlockNote: unlockError,
      exposedFields: [],
      pages: [],
    };
  }
  const pdfLib = loadPdfLib();
  const { PDFName } = pdfLib;
  const pages = pdfDoc.getPages().map((page, idx) => {
    const { width, height } = page.getSize();
    const rotation = ((page.getRotation().angle % 360) + 360) % 360;
    return {
      page: idx + 1,
      widthPt: round2(width),
      heightPt: round2(height),
      widthMm: round2(width * PT_TO_MM),
      heightMm: round2(height * PT_TO_MM),
      rotationDeg: rotation,
    };
  });

  const infoDict = pdfDoc.context.trailerInfo?.Info;
  const infoKeys = [];
  if (infoDict) {
    const resolvedInfo = pdfDoc.context.lookup(infoDict);
    if (resolvedInfo && typeof resolvedInfo.keys === "function") {
      for (const k of resolvedInfo.keys()) {
        infoKeys.push(k.decodeText ? k.decodeText() : String(k));
      }
    }
  }

  const metadata = {
    title: safeMetaString(() => pdfDoc.getTitle()),
    author: safeMetaString(() => pdfDoc.getAuthor()),
    subject: safeMetaString(() => pdfDoc.getSubject()),
    keywords: safeMetaString(() => pdfDoc.getKeywords()),
    creator: safeMetaString(() => pdfDoc.getCreator()),
    producer: safeMetaString(() => pdfDoc.getProducer()),
    creationDate: safeDateString(() => pdfDoc.getCreationDate()),
    modificationDate: safeDateString(() => pdfDoc.getModificationDate()),
  };

  const hasXmpMetadata = pdfDoc.catalog.has(PDFName.of("Metadata"));
  const deepPrivacyFindings = scanDeepPrivacy(pdfDoc, pdfLib);
  const structure = getStructureSummary(pdfDoc, pdfLib);

  const exposedFields = Object.entries(metadata)
    .filter(([, v]) => v !== null)
    .map(([k]) => k);
  if (infoKeys.length > 0 && exposedFields.length === 0) {
    exposedFields.push(...infoKeys);
  }
  if (hasXmpMetadata) exposedFields.push("xmpMetadata");
  if (deepPrivacyFindings.pageMetadataCount > 0) exposedFields.push("pageXmpMetadata");
  if (deepPrivacyFindings.pieceInfoCount > 0) exposedFields.push("pieceInfo");
  if (deepPrivacyFindings.annotationMetadataCount > 0) exposedFields.push("annotationAuthors");
  if (deepPrivacyFindings.imageMetadataCount > 0) exposedFields.push("embeddedImageExifXmp");

  const result = {
    path: absPath,
    sizeBytes: fileSize,
    pageCount: pages.length,
    encrypted: isEncrypted,
    metadata,
    infoDictionaryKeys: infoKeys,
    hasXmpMetadata,
    deepPrivacyFindings,
    structure,
    exposedFields,
    privacyStatus: exposedFields.length === 0 ? "clean" : "metadata_exposed",
    pages,
  };
  if (unlockError) {
    result.unlockNote = unlockError;
  }
  return result;
}

function scrubDocMetadataInPlace(pdfDoc, options = {}) {
  const {
    stripAnnotationAuthors = true,
    stripImageMetadata = true,
  } = options;
  const pdfLib = loadPdfLib();
  const { PDFName, PDFDict, PDFArray } = pdfLib;
  let removedPageMetadata = 0;
  let removedPieceInfo = 0;
  let removedAnnotationMeta = 0;
  let scrubbedImages = 0;

  // 1. Catalog XMP /Metadata
  if (pdfDoc.catalog.has(PDFName.of("Metadata"))) {
    const ref = pdfDoc.catalog.get(PDFName.of("Metadata"));
    pdfDoc.catalog.delete(PDFName.of("Metadata"));
    try {
      if (ref && typeof ref === "object" && "objectNumber" in ref) {
        pdfDoc.context.delete(ref);
      }
    } catch {}
  }

  // 2. Trailer /Info
  const infoRef = pdfDoc.context.trailerInfo?.Info;
  if (infoRef) {
    try {
      if (typeof infoRef === "object" && "objectNumber" in infoRef) {
        pdfDoc.context.delete(infoRef);
      }
    } catch {}
    delete pdfDoc.context.trailerInfo.Info;
  }

  // 3. Catalog /PieceInfo
  if (pdfDoc.catalog.has(PDFName.of("PieceInfo"))) {
    pdfDoc.catalog.delete(PDFName.of("PieceInfo"));
    removedPieceInfo++;
  }

  // 4. Pages: /Metadata, /PieceInfo, and non-Widget annotation author/timestamp keys
  for (const page of pdfDoc.getPages()) {
    if (page.node.has(PDFName.of("Metadata"))) {
      page.node.delete(PDFName.of("Metadata"));
      removedPageMetadata++;
    }
    if (page.node.has(PDFName.of("PieceInfo"))) {
      page.node.delete(PDFName.of("PieceInfo"));
      removedPieceInfo++;
    }
    if (stripAnnotationAuthors) {
      const annots = page.node.lookup(PDFName.of("Annots"));
      if (annots instanceof PDFArray) {
        for (let i = 0; i < annots.size(); i++) {
          const annot = pdfDoc.context.lookup(annots.get(i));
          if (!(annot instanceof PDFDict)) continue;
          if (annot.get(PDFName.of("Subtype")) === PDFName.of("Widget")) continue;
          let changed = false;
          for (const k of ANNOTATION_PRIVACY_KEYS) {
            if (annot.has(PDFName.of(k))) {
              annot.delete(PDFName.of(k));
              changed = true;
            }
          }
          if (changed) removedAnnotationMeta++;
        }
      }
    }
  }

  // 5. Indirect objects: any remaining /PieceInfo and embedded JPEG EXIF/XMP/IPTC/COM
  for (const [, obj] of pdfDoc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict && obj.has(PDFName.of("PieceInfo"))) {
      obj.delete(PDFName.of("PieceInfo"));
      removedPieceInfo++;
    }
    if (stripImageMetadata && isRawJpegImageStream(obj, pdfLib)) {
      const scrubbed = stripJpegMetadataSegments(obj.contents);
      if (scrubbed.stripped) {
        obj.contents = scrubbed.bytes;
        obj.dict.set(PDFName.of("Length"), pdfDoc.context.obj(scrubbed.bytes.length));
        scrubbedImages++;
      }
    }
  }

  return {
    removedPageMetadata,
    removedPieceInfo,
    removedAnnotationMeta,
    scrubbedImages,
  };
}

// ---------------------------------------------------------------------------
// Text Extraction Helpers (Layout-Aware)
// ---------------------------------------------------------------------------

function extractPageTextFromItems(items, layoutMode = "layout") {
  if (layoutMode === "raw") {
    return items
      .map((item) => {
        if (typeof item.str !== "string") return "";
        return item.hasEOL ? `${item.str}\n` : `${item.str} `;
      })
      .join("")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  // Layout-aware reconstruction using PDF.js transform coordinates [a, b, c, d, x, y]
  const positioned = [];
  for (const item of items) {
    if (typeof item.str !== "string" || item.str.length === 0) continue;
    const tr = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
    const x = Number(tr[4]) || 0;
    const y = Number(tr[5]) || 0;
    const h = Math.max(Math.abs(Number(item.height) || 0), Math.abs(Number(tr[3]) || 0), 8);
    const w = Math.max(Number(item.width) || 0, 0);
    positioned.push({ str: item.str, x, y, w, h });
  }

  if (positioned.length === 0) return "";
  // Sort top-to-bottom (higher Y first in PDF coords), then left-to-right
  positioned.sort((a, b) => (Math.abs(b.y - a.y) > 2 ? b.y - a.y : a.x - b.x));

  const lines = [];
  for (const item of positioned) {
    let targetLine = null;
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 4; i--) {
      const tol = Math.max(2.5, Math.min(lines[i].avgH, item.h) * 0.45);
      if (Math.abs(lines[i].y - item.y) <= tol) {
        targetLine = lines[i];
        break;
      }
    }
    if (!targetLine) {
      targetLine = { y: item.y, avgH: item.h, items: [] };
      lines.push(targetLine);
    }
    targetLine.items.push(item);
  }

  lines.sort((a, b) => b.y - a.y);
  const outLines = [];
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x);
    let buf = "";
    let prevEnd = null;
    for (const it of line.items) {
      if (prevEnd !== null) {
        const gap = it.x - prevEnd;
        const spaceThresh = Math.max(1.5, it.h * 0.18);
        const colThresh = Math.max(18, it.h * 1.8);
        if (gap > colThresh && !buf.endsWith("\t")) {
          buf += "  \t  ";
        } else if (gap > spaceThresh && !buf.endsWith(" ") && !it.str.startsWith(" ")) {
          buf += " ";
        }
      }
      buf += it.str;
      prevEnd = it.x + it.w;
    }
    const trimmed = buf.trimEnd();
    if (trimmed.length > 0) outLines.push(trimmed);
  }

  return outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function withPdfJsDoc(bytes, fn) {
  const pdfjs = await loadPdfJs();
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    verbosity: 0,
    useSystemFonts: false,
    disableFontFace: true,
    isEvalSupported: false,
  });
  const pdfDoc = await loadingTask.promise;
  try {
    return await fn(pdfDoc);
  } finally {
    if (typeof pdfDoc.cleanup === "function") await pdfDoc.cleanup();
    if (typeof loadingTask.destroy === "function") await loadingTask.destroy();
  }
}

// ---------------------------------------------------------------------------
// PII Detection Validators (Low False Positives, Masked Previews Only)
// ---------------------------------------------------------------------------

function isValidLuhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isValidIban(raw) {
  const clean = raw.replace(/\s+/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(clean)) return false;
  const rearranged = clean.slice(4) + clean.slice(0, 4);
  let remainder = 0;
  for (let i = 0; i < rearranged.length; i++) {
    const ch = rearranged.charCodeAt(i);
    const chunk = ch >= 65 && ch <= 90 ? String(ch - 55) : rearranged[i];
    for (let j = 0; j < chunk.length; j++) {
      remainder = (remainder * 10 + (chunk.charCodeAt(j) - 48)) % 97;
    }
  }
  return remainder === 1;
}

function isValidTurkishTckn(raw) {
  if (!/^[1-9]\d{10}$/.test(raw)) return false;
  const d = Array.from(raw, (c) => c.charCodeAt(0) - 48);
  const oddSum = d[0] + d[2] + d[4] + d[6] + d[8];
  const evenSum = d[1] + d[3] + d[5] + d[7];
  const check10 = (((oddSum * 7 - evenSum) % 10) + 10) % 10;
  if (check10 !== d[9]) return false;
  const sum10 = d.slice(0, 10).reduce((a, b) => a + b, 0);
  return sum10 % 10 === d[10];
}

function maskValue(category, raw) {
  const s = raw.trim();
  if (category === "email") {
    const [local, domain] = s.split("@");
    return `${local.slice(0, 1)}***@${domain}`;
  }
  if (s.length <= 6) return "****";
  return `${s.slice(0, 3)}****${s.slice(-4)}`;
}

// ---------------------------------------------------------------------------
// Tool Handlers (16 Offline Tools)
// ---------------------------------------------------------------------------

async function handleInspect(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, {
    password: args.password ?? "",
    allowEncryptedFallback: true,
  });
  return inspectLoadedDoc(
    loaded.doc,
    absPath,
    size,
    loaded.encrypted,
    loaded.unlockError ?? null
  );
}

async function handleStripMetadata(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const before = inspectLoadedDoc(loaded.doc, absPath, size, loaded.encrypted);
  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "clean"),
    Boolean(args.overwrite)
  );

  // In-place scrubbing preserves bookmarks/outlines, AcroForms, links, tags & attachments!
  const scrubStats = scrubDocMetadataInPlace(loaded.doc, {
    stripAnnotationAuthors: args.strip_annotation_authors !== false,
    stripImageMetadata: args.strip_image_metadata !== false,
  });

  const outBytes = await loaded.doc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);

  const verifyLoaded = await loadPdfDocument(outBytes);
  const after = inspectLoadedDoc(verifyLoaded.doc, outPath, outSize, verifyLoaded.encrypted);

  return {
    outputPath: outPath,
    beforeBytes: size,
    afterBytes: outSize,
    savedBytes: size - outSize,
    removedFields: before.exposedFields,
    scrubStats,
    preservedOutlines: after.structure.hasOutlines,
    preservedFormFields: after.structure.formFieldCount,
    preservedAttachments: after.structure.hasAttachments,
    preservedStructTree: after.structure.hasStructTree,
    before: {
      privacyStatus: before.privacyStatus,
      metadata: before.metadata,
      hasXmpMetadata: before.hasXmpMetadata,
      deepPrivacyFindings: before.deepPrivacyFindings,
    },
    after: {
      privacyStatus: after.privacyStatus,
      metadata: after.metadata,
      hasXmpMetadata: after.hasXmpMetadata,
      deepPrivacyFindings: after.deepPrivacyFindings,
      pageCount: after.pageCount,
    },
  };
}

async function handleMerge(args) {
  if (!Array.isArray(args.paths) || args.paths.length < 2) {
    throw new Error("pdf_merge requires 'paths' with at least 2 PDF file paths.");
  }
  if (
    args.page_ranges !== undefined &&
    (!Array.isArray(args.page_ranges) || args.page_ranges.length !== args.paths.length)
  ) {
    throw new Error("If provided, 'page_ranges' must be an array with the same length as 'paths'.");
  }
  const outPath = prepareOutputPath(args.output_path, null, Boolean(args.overwrite));

  const { PDFDocument } = loadPdfLib();
  const merged = await PDFDocument.create({ updateMetadata: false });
  const sources = [];
  let totalInputBytes = 0;

  for (let i = 0; i < args.paths.length; i++) {
    const { absPath, size, bytes } = readPdfBytes(args.paths[i]);
    totalInputBytes += size;
    if (totalInputBytes > MAX_MERGE_TOTAL_BYTES) {
      throw new Error(
        `Combined merge input exceeds maximum allowed size (${Math.round(MAX_MERGE_TOTAL_BYTES / (1024 * 1024))} MB).`
      );
    }
    const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
    const pageCount = loaded.doc.getPageCount();
    const rangeSpec = args.page_ranges?.[i];
    const indices =
      rangeSpec && String(rangeSpec).trim() !== ""
        ? parsePageRanges(String(rangeSpec), pageCount)
        : loaded.doc.getPageIndices();
    const copied = await merged.copyPages(loaded.doc, indices);
    for (const p of copied) merged.addPage(p);
    sources.push({
      path: absPath,
      sourcePages: pageCount,
      includedPages: indices.length,
    });
  }

  if (args.strip_metadata) {
    scrubDocMetadataInPlace(merged, { stripAnnotationAuthors: true, stripImageMetadata: true });
  }

  const outBytes = await merged.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    pageCount: merged.getPageCount(),
    totalInputBytes,
    outputBytes: outSize,
    metadataStripped: Boolean(args.strip_metadata),
    sources,
  };
}

async function handleSplitExtract(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const totalPages = loaded.doc.getPageCount();
  const hasPages = typeof args.pages === "string" && args.pages.trim() !== "";
  const hasChunk = args.chunk_size !== undefined && args.chunk_size !== null;

  if (hasPages === hasChunk) {
    throw new Error("Specify exactly one of 'pages' (e.g. '1-3,5') or 'chunk_size' (e.g. 2).");
  }

  const { PDFDocument } = loadPdfLib();

  if (hasPages) {
    const indices = parsePageRanges(args.pages, totalPages);
    const outPath = prepareOutputPath(
      args.output_path,
      defaultSiblingPath(absPath, "extracted"),
      Boolean(args.overwrite)
    );
    const outDoc = await PDFDocument.create({ updateMetadata: false });
    const copied = await outDoc.copyPages(loaded.doc, indices);
    for (const p of copied) outDoc.addPage(p);
    const outBytes = await outDoc.save({ useObjectStreams: true, updateMetadata: false });
    const outSize = writePdfFile(outPath, outBytes);
    return {
      mode: "extract",
      sourcePath: absPath,
      sourcePageCount: totalPages,
      extractedPages: indices.map((i) => i + 1),
      outputPath: outPath,
      outputBytes: outSize,
    };
  }

  const chunkSize = Number(args.chunk_size);
  if (!Number.isInteger(chunkSize) || chunkSize < 1) {
    throw new Error("'chunk_size' must be a positive integer.");
  }
  const ext = path.extname(absPath);
  const stem = path.basename(absPath, ext || undefined);
  const outDir = resolveUserPath(args.output_dir ?? path.dirname(absPath));
  fs.mkdirSync(outDir, { recursive: true });

  const chunkPlans = [];
  for (let start = 0, part = 1; start < totalPages; start += chunkSize, part++) {
    const end = Math.min(start + chunkSize, totalPages);
    const chunkPath = path.join(outDir, `${stem}_part_${String(part).padStart(3, "0")}.pdf`);
    if (fs.existsSync(chunkPath) && !args.overwrite) {
      throw new Error(
        `Chunk output already exists: ${chunkPath}. Choose another output_dir or pass overwrite: true explicitly.`
      );
    }
    chunkPlans.push({ start, end, chunkPath });
  }

  const outputs = [];
  for (const plan of chunkPlans) {
    const indices = [];
    for (let i = plan.start; i < plan.end; i++) indices.push(i);
    const chunkDoc = await PDFDocument.create({ updateMetadata: false });
    const copied = await chunkDoc.copyPages(loaded.doc, indices);
    for (const p of copied) chunkDoc.addPage(p);
    const outBytes = await chunkDoc.save({ useObjectStreams: true, updateMetadata: false });
    const outSize = writePdfFile(plan.chunkPath, outBytes);
    outputs.push({
      path: plan.chunkPath,
      pages: `${plan.start + 1}-${plan.end}`,
      pageCount: indices.length,
      sizeBytes: outSize,
    });
  }

  return {
    mode: "split",
    sourcePath: absPath,
    sourcePageCount: totalPages,
    chunkSize,
    chunkCount: outputs.length,
    outputDir: outDir,
    outputs,
  };
}

async function handleReorderRotate(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const totalPages = loaded.doc.getPageCount();
  const hasOrder = Array.isArray(args.page_order) && args.page_order.length > 0;
  const hasRot =
    args.rotations && typeof args.rotations === "object" && Object.keys(args.rotations).length > 0;
  if (!hasOrder && !hasRot) {
    throw new Error("Provide 'page_order' and/or 'rotations'.");
  }

  let indices;
  if (hasOrder) {
    indices = args.page_order.map((p) => {
      const n = Number(p);
      if (!Number.isInteger(n) || n < 1 || n > totalPages) {
        throw new Error(`Invalid page number ${p} in 'page_order' (document has ${totalPages} page(s)).`);
      }
      return n - 1;
    });
  } else {
    indices = loaded.doc.getPageIndices();
  }

  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "reordered"),
    Boolean(args.overwrite)
  );

  const { PDFDocument, degrees } = loadPdfLib();
  const targetDoc = hasOrder
    ? await PDFDocument.create({ updateMetadata: false })
    : loaded.doc;

  if (hasOrder) {
    const copied = await targetDoc.copyPages(loaded.doc, indices);
    for (const p of copied) targetDoc.addPage(p);
  }

  const rotMap = args.rotations ?? {};
  const appliedRotations = {};
  const allRotRaw = rotMap.all;
  const outPages = targetDoc.getPages();

  for (let i = 0; i < outPages.length; i++) {
    const outPageNum = i + 1;
    const delta =
      rotMap[String(outPageNum)] !== undefined
        ? normalizeRotation(rotMap[String(outPageNum)])
        : allRotRaw !== undefined
        ? normalizeRotation(allRotRaw)
        : 0;
    if (delta !== 0) {
      const currentAngle = ((outPages[i].getRotation().angle % 360) + 360) % 360;
      const newAngle = (currentAngle + delta) % 360;
      outPages[i].setRotation(degrees(newAngle));
      appliedRotations[String(outPageNum)] = newAngle;
    }
  }

  const outBytes = await targetDoc.save({ useObjectStreams: true, updateMetadata: false });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    pageCount: targetDoc.getPageCount(),
    pageOrder: indices.map((i) => i + 1),
    appliedRotations,
    outputBytes: outSize,
  };
}

async function handleCompressOptimize(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const mode = args.mode ?? "lossless";
  if (mode !== "lossless" && mode !== "balanced" && mode !== "aggressive") {
    throw new Error("'mode' must be 'lossless', 'balanced', or 'aggressive'.");
  }
  const defaultMaxDim = mode === "aggressive" ? 1200 : 1600;
  const defaultQuality = mode === "aggressive" ? 55 : 75;
  const maxImageDim =
    args.max_image_dim !== undefined ? Number(args.max_image_dim) : defaultMaxDim;
  const jpegQuality =
    args.jpeg_quality !== undefined ? Number(args.jpeg_quality) : defaultQuality;

  if (!Number.isInteger(maxImageDim) || maxImageDim < 100 || maxImageDim > 8000) {
    throw new Error("'max_image_dim' must be an integer between 100 and 8000.");
  }
  if (!Number.isInteger(jpegQuality) || jpegQuality < 15 || jpegQuality > 98) {
    throw new Error("'jpeg_quality' must be an integer between 15 and 98.");
  }

  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "optimized"),
    Boolean(args.overwrite)
  );

  const pdfLib = loadPdfLib();
  const { PDFName } = pdfLib;
  const doc = loaded.doc;

  let imagesInspected = 0;
  let imagesCompressed = 0;
  let imageBytesSaved = 0;

  if (mode === "balanced" || mode === "aggressive") {
    const jpeg = loadJpegJs();
    for (const [, obj] of doc.context.enumerateIndirectObjects()) {
      if (!isRawJpegImageStream(obj, pdfLib)) continue;
      // Skip masked or custom-decoded images to avoid visual glitches
      if (obj.dict.has(PDFName.of("SMask")) || obj.dict.has(PDFName.of("ImageMask")) || obj.dict.has(PDFName.of("Decode"))) {
        continue;
      }
      const cs = obj.dict.get(PDFName.of("ColorSpace"));
      if (cs && cs !== PDFName.of("DeviceRGB") && cs !== PDFName.of("DeviceGray")) {
        continue;
      }
      imagesInspected++;
      try {
        const origBytes = obj.contents;
        const decoded = jpeg.decode(origBytes, { useTArray: true, maxMemoryUsageInMB: 256 });
        let targetW = decoded.width;
        let targetH = decoded.height;
        let rgba = decoded.data;
        if (Math.max(targetW, targetH) > maxImageDim) {
          const scale = maxImageDim / Math.max(targetW, targetH);
          targetW = Math.max(1, Math.round(targetW * scale));
          targetH = Math.max(1, Math.round(targetH * scale));
          rgba = resizeRgbaBilinear(decoded.data, decoded.width, decoded.height, targetW, targetH);
        }
        const reencoded = jpeg.encode({ data: rgba, width: targetW, height: targetH }, jpegQuality);
        const candidate = new Uint8Array(reencoded.data);
        if (candidate.byteLength < origBytes.byteLength) {
          imageBytesSaved += origBytes.byteLength - candidate.byteLength;
          obj.contents = candidate;
          obj.dict.set(PDFName.of("Width"), doc.context.obj(targetW));
          obj.dict.set(PDFName.of("Height"), doc.context.obj(targetH));
          obj.dict.set(PDFName.of("Length"), doc.context.obj(candidate.byteLength));
          obj.dict.set(PDFName.of("ColorSpace"), PDFName.of("DeviceRGB"));
          obj.dict.set(PDFName.of("BitsPerComponent"), doc.context.obj(8));
          imagesCompressed++;
        }
      } catch (imgErr) {
        writeErr("Skipping embedded JPEG during optimization:", imgErr?.message ?? imgErr);
      }
    }
  }

  if (args.strip_metadata) {
    scrubDocMetadataInPlace(doc, { stripAnnotationAuthors: true, stripImageMetadata: true });
  }

  const outBytes = await doc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);
  const savedBytes = size - outSize;
  const savedPercent = size > 0 ? round2((savedBytes / size) * 100) : 0;
  const structure = getStructureSummary(doc, pdfLib);

  let note;
  if (mode === "lossless") {
    note =
      savedPercent < 5
        ? "Small lossless reduction (<5%). Embedded raster images/scans likely dominate file size; lossless mode does not downsample images — try mode: 'balanced' or 'aggressive' for real image compression."
        : "Lossless in-place optimization completed using PDF object streams (bookmarks, forms, links, and embedded images preserved).";
  } else {
    note = `In-place '${mode}' compression completed (max_image_dim=${maxImageDim}, jpeg_quality=${jpegQuality}; compressed ${imagesCompressed}/${imagesInspected} JPEG image(s)). Bookmarks, forms, and links preserved.`;
  }

  return {
    outputPath: outPath,
    mode,
    pageCount: doc.getPageCount(),
    beforeBytes: size,
    afterBytes: outSize,
    savedBytes,
    savedPercent,
    imagesInspected,
    imagesCompressed,
    imageBytesSaved,
    metadataStripped: Boolean(args.strip_metadata),
    preservedOutlines: structure.hasOutlines,
    preservedFormFields: structure.formFieldCount,
    note,
  };
}

async function handleWatermark(args) {
  if (typeof args.text !== "string" || args.text.trim() === "") {
    throw new Error("'text' must be a non-empty string.");
  }
  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const doc = loaded.doc;

  const position = args.position ?? "diagonal";
  if (position !== "diagonal" && position !== "footer") {
    throw new Error("'position' must be 'diagonal' or 'footer'.");
  }
  const opacity = args.opacity ?? (position === "footer" ? 0.6 : 0.22);
  if (typeof opacity !== "number" || opacity < 0.01 || opacity > 1) {
    throw new Error("'opacity' must be a number between 0.01 and 1.0.");
  }
  const color = parseHexColor(args.color_hex ?? "#64748B");
  if (args.font_size !== undefined) {
    const fsVal = Number(args.font_size);
    if (!Number.isFinite(fsVal) || fsVal < 6 || fsVal > 200) {
      throw new Error("'font_size' must be a finite number between 6 and 200.");
    }
  }
  if (args.rotation_deg !== undefined && !Number.isFinite(Number(args.rotation_deg))) {
    throw new Error("'rotation_deg' must be a finite number.");
  }
  const totalPages = doc.getPageCount();
  const targetIndices =
    typeof args.pages === "string" && args.pages.trim() !== ""
      ? new Set(parsePageRanges(args.pages, totalPages))
      : null;

  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "watermarked"),
    Boolean(args.overwrite)
  );

  const { StandardFonts, rgb, degrees } = loadPdfLib();
  const text = args.text.trim();
  const stdFont = await doc.embedFont(StandardFonts.HelveticaBold);
  const useUnicode = needsUnicodeFont(stdFont, text);
  const font = useUnicode ? await embedUnicodeFont(doc) : stdFont;

  const allPages = doc.getPages();
  const stampedPages = [];

  for (let i = 0; i < allPages.length; i++) {
    if (targetIndices && !targetIndices.has(i)) continue;
    const page = allPages[i];
    const { width, height } = page.getSize();
    const fontSize =
      args.font_size !== undefined
        ? Number(args.font_size)
        : position === "footer"
        ? Math.max(9, Math.min(14, Math.round(width * 0.02)))
        : Math.max(24, Math.min(64, Math.round(Math.min(width, height) * 0.08)));

    const textWidth = font.widthOfTextAtSize(text, fontSize);
    const textHeight = font.heightAtSize(fontSize);

    if (position === "footer") {
      page.drawText(text, {
        x: (width - textWidth) / 2,
        y: 24,
        size: fontSize,
        font,
        color: rgb(color.r, color.g, color.b),
        opacity,
      });
    } else {
      const rotDeg = args.rotation_deg !== undefined ? Number(args.rotation_deg) : 45;
      const rad = (rotDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const cx = width / 2;
      const cy = height / 2;
      const dx = textWidth / 2;
      const dy = textHeight / 2;
      page.drawText(text, {
        x: cx - dx * cos + dy * sin,
        y: cy - dx * sin - dy * cos,
        size: fontSize,
        font,
        color: rgb(color.r, color.g, color.b),
        opacity,
        rotate: degrees(rotDeg),
      });
    }
    stampedPages.push(i + 1);
  }

  const outBytes = await doc.save({ useObjectStreams: true, updateMetadata: false });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    text,
    position,
    unicodeFontUsed: useUnicode,
    stampedPages,
    pageCount: totalPages,
    outputBytes: outSize,
  };
}

async function handlePageNumbers(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const doc = loaded.doc;
  const totalPages = doc.getPageCount();
  const format = typeof args.format === "string" && args.format.trim() ? args.format : "{n} / {total}";
  const position = args.position ?? "bottom-center";
  const validPos = ["bottom-center", "bottom-right", "bottom-left", "top-right"];
  if (!validPos.includes(position)) {
    throw new Error(`'position' must be one of: ${validPos.join(", ")}.`);
  }
  const startNumber = args.start_number !== undefined ? Number(args.start_number) : 1;
  if (!Number.isInteger(startNumber) || startNumber < 0) {
    throw new Error("'start_number' must be a non-negative integer.");
  }
  const fontSize = args.font_size !== undefined ? Number(args.font_size) : 10;
  if (!Number.isFinite(fontSize) || fontSize < 6 || fontSize > 48) {
    throw new Error("'font_size' must be between 6 and 48.");
  }
  const marginPt = args.margin_pt !== undefined ? Number(args.margin_pt) : 24;
  if (!Number.isFinite(marginPt) || marginPt < 4 || marginPt > 144) {
    throw new Error("'margin_pt' must be between 4 and 144.");
  }
  const color = parseHexColor(args.color_hex ?? "#475569");
  const targetIndices =
    typeof args.pages === "string" && args.pages.trim() !== ""
      ? new Set(parsePageRanges(args.pages, totalPages))
      : null;

  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "numbered"),
    Boolean(args.overwrite)
  );

  const { StandardFonts, rgb } = loadPdfLib();
  const stdFont = await doc.embedFont(StandardFonts.Helvetica);
  const sampleLabel = format.replace(/\{n\}/g, String(startNumber + totalPages)).replace(/\{total\}/g, String(totalPages));
  const useUnicode = needsUnicodeFont(stdFont, sampleLabel);
  const font = useUnicode ? await embedUnicodeFont(doc) : stdFont;

  const pages = doc.getPages();
  const stampedPages = [];
  for (let i = 0; i < pages.length; i++) {
    if (targetIndices && !targetIndices.has(i)) continue;
    const label = format
      .replace(/\{n\}/g, String(startNumber + i))
      .replace(/\{total\}/g, String(startNumber + totalPages - 1));
    const page = pages[i];
    const { width, height } = page.getSize();
    const tw = font.widthOfTextAtSize(label, fontSize);

    let x = (width - tw) / 2;
    let y = marginPt;
    if (position === "bottom-right") x = width - tw - marginPt;
    else if (position === "bottom-left") x = marginPt;
    else if (position === "top-right") {
      x = width - tw - marginPt;
      y = height - marginPt - fontSize;
    }

    page.drawText(label, {
      x,
      y,
      size: fontSize,
      font,
      color: rgb(color.r, color.g, color.b),
    });
    stampedPages.push(i + 1);
  }

  const outBytes = await doc.save({ useObjectStreams: true, updateMetadata: false });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    format,
    position,
    unicodeFontUsed: useUnicode,
    stampedPages,
    pageCount: totalPages,
    outputBytes: outSize,
  };
}

async function handleExtractText(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const maxChars = args.max_chars !== undefined ? Number(args.max_chars) : 50000;
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error("'max_chars' must be a positive integer.");
  }
  const layoutMode = args.layout_mode ?? "layout";
  if (layoutMode !== "layout" && layoutMode !== "raw") {
    throw new Error("'layout_mode' must be 'layout' or 'raw'.");
  }

  const readable = await prepareReadablePdfBytes(bytes, args.password ?? "");
  return withPdfJsDoc(readable.bytes, async (pdfDoc) => {
    const totalPages = pdfDoc.numPages;
    const indices =
      typeof args.pages === "string" && args.pages.trim() !== ""
        ? parsePageRanges(args.pages, totalPages)
        : Array.from({ length: totalPages }, (_, i) => i);

    const pages = [];
    let totalChars = 0;
    let truncated = false;

    for (const idx of indices) {
      const page = await pdfDoc.getPage(idx + 1);
      const textContent = await page.getTextContent();
      let pageText = extractPageTextFromItems(textContent.items, layoutMode);

      const remaining = maxChars - totalChars;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      if (pageText.length > remaining) {
        pageText = pageText.slice(0, remaining);
        truncated = true;
      }
      totalChars += pageText.length;
      pages.push({ page: idx + 1, charCount: pageText.length, text: pageText });
      if (truncated) break;
    }

    const nonWhitespaceChars = pages.reduce(
      (sum, p) => sum + p.text.replace(/\s+/g, "").length,
      0
    );
    const likelyScanned =
      pages.length > 0 && !truncated && nonWhitespaceChars < Math.max(20, pages.length * 10);

    return {
      path: absPath,
      pageCount: totalPages,
      extractedPageCount: pages.length,
      layoutMode,
      totalChars,
      truncated,
      likelyScanned,
      hint: likelyScanned
        ? "Very little selectable text was extracted. This PDF is likely a scanned or image-only document — call pdf_render_pages to render target pages to PNG and inspect them visually with read_file."
        : null,
      pages,
    };
  });
}

async function handleSearch(args) {
  if (typeof args.query !== "string" || args.query.length === 0) {
    throw new Error("'query' must be a non-empty string.");
  }
  const { absPath, bytes } = readPdfBytes(args.path);
  const isRegex = Boolean(args.is_regex);
  const caseSensitive = Boolean(args.case_sensitive);
  const maxMatches = args.max_matches !== undefined ? Number(args.max_matches) : 50;
  const contextChars = args.context_chars !== undefined ? Number(args.context_chars) : 80;

  if (!Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > 500) {
    throw new Error("'max_matches' must be an integer between 1 and 500.");
  }
  if (!Number.isInteger(contextChars) || contextChars < 10 || contextChars > 300) {
    throw new Error("'context_chars' must be an integer between 10 and 300.");
  }

  const flags = caseSensitive ? "g" : "gi";
  let regex;
  try {
    const pattern = isRegex
      ? args.query
      : args.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    regex = new RegExp(pattern, flags);
  } catch (err) {
    throw new Error(`Invalid search pattern: ${err?.message ?? err}`);
  }

  const readable = await prepareReadablePdfBytes(bytes, args.password ?? "");
  return withPdfJsDoc(readable.bytes, async (pdfDoc) => {
    const totalPages = pdfDoc.numPages;
    const matches = [];
    const matchedPagesSet = new Set();

    for (let i = 0; i < totalPages && matches.length < maxMatches; i++) {
      const page = await pdfDoc.getPage(i + 1);
      const tc = await page.getTextContent();
      const text = extractPageTextFromItems(tc.items, "layout");
      regex.lastIndex = 0;
      let m;
      while ((m = regex.exec(text)) !== null && matches.length < maxMatches) {
        if (m[0].length === 0) {
          regex.lastIndex++;
          continue;
        }
        const start = Math.max(0, m.index - contextChars);
        const end = Math.min(text.length, m.index + m[0].length + contextChars);
        const snippet = text.slice(start, end).replace(/\s+/g, " ").trim();
        matches.push({ page: i + 1, match: m[0], snippet });
        matchedPagesSet.add(i + 1);
      }
    }

    return {
      path: absPath,
      query: args.query,
      pageCount: totalPages,
      matchCount: matches.length,
      truncated: matches.length >= maxMatches,
      matchedPages: Array.from(matchedPagesSet),
      matches,
    };
  });
}

async function handlePiiScan(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const readable = await prepareReadablePdfBytes(bytes, args.password ?? "");

  const patterns = [
    { category: "email", regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, validate: () => true },
    { category: "iban", regex: /\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]){11,30}\b/g, validate: isValidIban },
    { category: "credit_card", regex: /\b(?:\d[ -]*?){13,19}\b/g, validate: (s) => isValidLuhn(s.replace(/[ -]/g, "")) },
    { category: "us_ssn", regex: /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g, validate: () => true },
    { category: "tr_tckn", regex: /\b[1-9]\d{10}\b/g, validate: isValidTurkishTckn },
    { category: "api_key", regex: /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xoxb-[A-Za-z0-9-]{16,})\b/g, validate: () => true },
  ];

  return withPdfJsDoc(readable.bytes, async (pdfDoc) => {
    const totalPages = pdfDoc.numPages;
    const indices =
      typeof args.pages === "string" && args.pages.trim() !== ""
        ? parsePageRanges(args.pages, totalPages)
        : Array.from({ length: totalPages }, (_, i) => i);

    const counts = {};
    const findings = [];
    const seen = new Set();

    for (const idx of indices) {
      const page = await pdfDoc.getPage(idx + 1);
      const tc = await page.getTextContent();
      const text = extractPageTextFromItems(tc.items, "layout");
      for (const pat of patterns) {
        pat.regex.lastIndex = 0;
        let m;
        while ((m = pat.regex.exec(text)) !== null) {
          const raw = m[0].trim();
          if (!pat.validate(raw)) continue;
          const dedupKey = `${idx + 1}|${pat.category}|${raw}`;
          if (seen.has(dedupKey)) continue;
          seen.add(dedupKey);
          counts[pat.category] = (counts[pat.category] ?? 0) + 1;
          findings.push({
            page: idx + 1,
            category: pat.category,
            maskedPreview: maskValue(pat.category, raw),
          });
        }
      }
    }

    return {
      path: absPath,
      pageCount: totalPages,
      scannedPages: indices.length,
      totalFindings: findings.length,
      status: findings.length === 0 ? "no_pii_detected" : "pii_detected",
      countsByCategory: counts,
      findings,
    };
  });
}

async function handleRenderPages(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const dpi = args.dpi !== undefined ? Number(args.dpi) : 150;
  if (!Number.isFinite(dpi) || dpi < 72 || dpi > 300) {
    throw new Error("'dpi' must be between 72 and 300.");
  }
  const scale = dpi / 72;
  const readable = await prepareReadablePdfBytes(bytes, args.password ?? "");

  const lib = await loadPdfium();
  const pdfDoc = await lib.loadDocument(readable.bytes);
  try {
    const totalPages = pdfDoc.getPageCount();
    const indices =
      typeof args.pages === "string" && args.pages.trim() !== ""
        ? parsePageRanges(args.pages, totalPages)
        : [0];
    if (indices.length > MAX_RENDER_PAGES_PER_CALL) {
      throw new Error(
        `Requested ${indices.length} pages; maximum per pdf_render_pages call is ${MAX_RENDER_PAGES_PER_CALL}.`
      );
    }

    const ext = path.extname(absPath);
    const stem = path.basename(absPath, ext || undefined);
    const outDir = resolveUserPath(args.output_dir ?? path.dirname(absPath));
    fs.mkdirSync(outDir, { recursive: true });

    const planned = indices.map((idx) => {
      const outPath = path.join(outDir, `${stem}_page_${String(idx + 1).padStart(3, "0")}.png`);
      if (fs.existsSync(outPath) && !args.overwrite) {
        throw new Error(
          `Output image already exists: ${outPath}. Choose another output_dir or pass overwrite: true explicitly.`
        );
      }
      return { idx, outPath };
    });

    const pages = [];
    for (const item of planned) {
      const page = pdfDoc.getPage(item.idx);
      const rendered = await page.render({ scale });
      const pngBuf = encodeRgbaToPng(rendered.data, rendered.width, rendered.height);
      fs.writeFileSync(item.outPath, pngBuf);
      pages.push({
        page: item.idx + 1,
        path: item.outPath,
        widthPx: rendered.width,
        heightPx: rendered.height,
        sizeBytes: pngBuf.length,
      });
    }

    return {
      sourcePath: absPath,
      outputDir: outDir,
      dpi,
      totalPages,
      renderedCount: pages.length,
      pages,
    };
  } finally {
    pdfDoc.destroy();
  }
}

async function handleUnlockProtect(args) {
  const action = args.action;
  if (action !== "unlock" && action !== "protect") {
    throw new Error("'action' must be 'unlock' or 'protect'.");
  }
  const { absPath, size, bytes } = readPdfBytes(args.path);

  if (action === "unlock") {
    const outPath = prepareOutputPath(
      args.output_path,
      defaultSiblingPath(absPath, "unlocked"),
      Boolean(args.overwrite)
    );
    const decBytes = await decryptPdfBytesWithQpdf(bytes, args.password ?? "");
    const outSize = writePdfFile(outPath, decBytes);
    return {
      action: "unlock",
      outputPath: outPath,
      beforeBytes: size,
      afterBytes: outSize,
      encrypted: false,
    };
  }

  const userPwd = typeof args.user_password === "string" ? args.user_password : "";
  const ownerPwd = typeof args.owner_password === "string" && args.owner_password.length > 0
    ? args.owner_password
    : userPwd;
  if (!userPwd && !ownerPwd) {
    throw new Error("'protect' requires at least 'user_password' or 'owner_password'.");
  }
  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "protected"),
    Boolean(args.overwrite)
  );
  const encBytes = await runQpdf(bytes, (inFile, outFile) => [
    "--encrypt",
    userPwd,
    ownerPwd,
    "256",
    "--",
    inFile,
    outFile,
  ]);
  const outSize = writePdfFile(outPath, encBytes);
  return {
    action: "protect",
    encryption: "AES-256",
    outputPath: outPath,
    beforeBytes: size,
    afterBytes: outSize,
    encrypted: true,
  };
}

function describeFormField(field, pdfLib) {
  const {
    PDFTextField,
    PDFCheckBox,
    PDFDropdown,
    PDFOptionList,
    PDFRadioGroup,
    PDFButton,
    PDFSignature,
  } = pdfLib;
  const info = {
    name: field.getName(),
    type: "unknown",
    readOnly: Boolean(field.isReadOnly?.()),
    required: Boolean(field.isRequired?.()),
    value: null,
  };
  if (PDFTextField && field instanceof PDFTextField) {
    info.type = "text";
    info.value = field.getText() ?? null;
    info.maxLength = field.getMaxLength() ?? null;
    info.multiline = Boolean(field.isMultiline?.());
  } else if (PDFCheckBox && field instanceof PDFCheckBox) {
    info.type = "checkbox";
    info.value = Boolean(field.isChecked());
  } else if (PDFDropdown && field instanceof PDFDropdown) {
    info.type = "dropdown";
    info.options = field.getOptions();
    const sel = field.getSelected();
    info.selected = sel;
    info.value = sel.length === 1 ? sel[0] : sel;
  } else if (PDFOptionList && field instanceof PDFOptionList) {
    info.type = "option_list";
    info.options = field.getOptions();
    const sel = field.getSelected();
    info.selected = sel;
    info.value = sel;
  } else if (PDFRadioGroup && field instanceof PDFRadioGroup) {
    info.type = "radio_group";
    info.options = field.getOptions();
    info.value = field.getSelected() ?? null;
  } else if (PDFButton && field instanceof PDFButton) {
    info.type = "button";
  } else if (PDFSignature && field instanceof PDFSignature) {
    info.type = "signature";
  }
  return info;
}

async function handleFormInspect(args) {
  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, {
    password: args.password ?? "",
    allowEncryptedFallback: true,
  });
  const pdfLib = loadPdfLib();

  let rawFields = [];
  try {
    rawFields = loaded.doc.getForm().getFields();
  } catch {
    rawFields = [];
  }

  const fields = rawFields.map((f) => describeFormField(f, pdfLib));
  return {
    path: absPath,
    pageCount: loaded.doc.getPageCount(),
    encrypted: loaded.encrypted,
    hasForm: fields.length > 0,
    fieldCount: fields.length,
    fields,
  };
}

async function handleFormFill(args) {
  if (!args.values || typeof args.values !== "object" || Array.isArray(args.values)) {
    throw new Error("'values' must be a non-empty JSON object mapping field names to values.");
  }
  const entries = Object.entries(args.values);
  if (entries.length === 0) {
    throw new Error("'values' must include at least one field to fill.");
  }

  const { absPath, bytes } = readPdfBytes(args.path);
  const loaded = await loadPdfDocument(bytes, { password: args.password ?? "" });
  const doc = loaded.doc;

  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "filled"),
    Boolean(args.overwrite)
  );

  const pdfLib = loadPdfLib();
  const {
    PDFTextField,
    PDFCheckBox,
    PDFDropdown,
    PDFOptionList,
    PDFRadioGroup,
    PDFButton,
    PDFSignature,
    StandardFonts,
  } = pdfLib;

  const form = doc.getForm();
  const allFields = form.getFields();
  if (allFields.length === 0) {
    throw new Error("This PDF does not contain any fillable AcroForm fields.");
  }
  const fieldMap = new Map(allFields.map((f) => [f.getName(), f]));
  const availableNames = Array.from(fieldMap.keys());

  const helvetica = await doc.embedFont(StandardFonts.Helvetica);
  let requireUnicode = false;
  for (const [name, val] of entries) {
    const field = fieldMap.get(name);
    if (field && PDFTextField && field instanceof PDFTextField && val !== null && val !== undefined) {
      if (needsUnicodeFont(helvetica, String(val))) {
        requireUnicode = true;
        break;
      }
    }
  }
  const appearanceFont = requireUnicode ? await embedUnicodeFont(doc) : helvetica;

  const filledFields = [];

  for (const [name, val] of entries) {
    const field = fieldMap.get(name);
    if (!field) {
      throw new Error(
        `Unknown form field '${name}'. Available fields: ${availableNames.join(", ")}.`
      );
    }

    if (PDFTextField && field instanceof PDFTextField) {
      const strVal = val === null || val === undefined ? "" : String(val);
      field.setText(strVal);
      if (requireUnicode) {
        try { field.updateAppearances(appearanceFont); } catch {}
      }
      filledFields.push({ name, type: "text", value: strVal });
    } else if (PDFCheckBox && field instanceof PDFCheckBox) {
      if (typeof val !== "boolean") {
        throw new Error(`Checkbox field '${name}' requires a boolean value (true or false).`);
      }
      if (val) field.check();
      else field.uncheck();
      filledFields.push({ name, type: "checkbox", value: val });
    } else if (PDFDropdown && field instanceof PDFDropdown) {
      const opts = field.getOptions();
      const target = Array.isArray(val) ? val.map(String) : [String(val)];
      for (const t of target) {
        if (opts.length > 0 && !opts.includes(t)) {
          throw new Error(
            `Invalid option '${t}' for dropdown '${name}'. Allowed options: ${opts.join(", ")}.`
          );
        }
      }
      field.select(target);
      filledFields.push({ name, type: "dropdown", value: Array.isArray(val) ? target : target[0] });
    } else if (PDFOptionList && field instanceof PDFOptionList) {
      const opts = field.getOptions();
      const target = Array.isArray(val) ? val.map(String) : [String(val)];
      for (const t of target) {
        if (opts.length > 0 && !opts.includes(t)) {
          throw new Error(
            `Invalid option '${t}' for option list '${name}'. Allowed options: ${opts.join(", ")}.`
          );
        }
      }
      field.select(target);
      filledFields.push({ name, type: "option_list", value: target });
    } else if (PDFRadioGroup && field instanceof PDFRadioGroup) {
      const opts = field.getOptions();
      const choice = String(val);
      if (opts.length > 0 && !opts.includes(choice)) {
        throw new Error(
          `Invalid option '${choice}' for radio group '${name}'. Allowed options: ${opts.join(", ")}.`
        );
      }
      field.select(choice);
      filledFields.push({ name, type: "radio_group", value: choice });
    } else if (PDFButton && field instanceof PDFButton) {
      throw new Error(`Field '${name}' is a button and cannot be filled with a value.`);
    } else if (PDFSignature && field instanceof PDFSignature) {
      throw new Error(
        `Field '${name}' is a cryptographic signature field and cannot be populated with plain form filling.`
      );
    } else {
      throw new Error(`Field '${name}' has an unsupported AcroForm field type.`);
    }
  }

  try {
    form.updateFieldAppearances(appearanceFont);
  } catch {
    try { form.updateFieldAppearances(); } catch {}
  }

  const flattened = Boolean(args.flatten);
  if (flattened) {
    form.flatten();
  }
  const metadataStripped = Boolean(args.strip_metadata);
  if (metadataStripped) {
    scrubDocMetadataInPlace(doc, { stripAnnotationAuthors: true, stripImageMetadata: true });
  }

  const outBytes = await doc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    filledCount: filledFields.length,
    filledFields,
    unicodeFontUsed: requireUnicode,
    flattened,
    metadataStripped,
    outputBytes: outSize,
  };
}

async function handleImagesToPdf(args) {
  if (!Array.isArray(args.image_paths) || args.image_paths.length === 0) {
    throw new Error("'image_paths' must be a non-empty array of local PNG/JPEG file paths.");
  }
  const pageSize = args.page_size ?? "fit";
  if (pageSize !== "fit" && pageSize !== "a4" && pageSize !== "letter") {
    throw new Error("'page_size' must be 'fit', 'a4', or 'letter'.");
  }
  const marginPt =
    args.margin_pt !== undefined ? Number(args.margin_pt) : pageSize === "fit" ? 0 : 24;
  if (!Number.isFinite(marginPt) || marginPt < 0 || marginPt > 144) {
    throw new Error("'margin_pt' must be a finite number between 0 and 144.");
  }

  const outPath = prepareOutputPath(args.output_path, null, Boolean(args.overwrite));

  const { PDFDocument } = loadPdfLib();
  const pdfDoc = await PDFDocument.create({ updateMetadata: false });
  const images = [];
  let totalInputBytes = 0;

  const PAGE_SIZES = {
    a4: { width: 595.28, height: 841.89 },
    letter: { width: 612, height: 792 },
  };

  for (const rawPath of args.image_paths) {
    const { absPath, size, bytes } = readImageBytes(rawPath);
    totalInputBytes += size;
    if (totalInputBytes > MAX_MERGE_TOTAL_BYTES) {
      throw new Error(
        `Combined image input exceeds maximum allowed size (${Math.round(MAX_MERGE_TOTAL_BYTES / (1024 * 1024))} MB).`
      );
    }
    const fmt = detectImageFormat(bytes);
    if (!fmt) {
      throw new Error(
        `Unsupported image format (only PNG and JPEG are supported offline): ${absPath}`
      );
    }

    let embedBytes = bytes;
    let orientationFixed = false;
    let imageMetadataStripped = false;
    if (fmt === "jpeg") {
      const norm = normalizeJpegOrientation(bytes, Boolean(args.strip_metadata));
      embedBytes = norm.bytes;
      orientationFixed = norm.orientationFixed;
      imageMetadataStripped = norm.metadataStripped;
    }

    const embedded =
      fmt === "png" ? await pdfDoc.embedPng(embedBytes) : await pdfDoc.embedJpg(embedBytes);

    let pw, ph, drawX, drawY, drawW, drawH;
    if (pageSize === "fit") {
      pw = embedded.width + marginPt * 2;
      ph = embedded.height + marginPt * 2;
      drawX = marginPt;
      drawY = marginPt;
      drawW = embedded.width;
      drawH = embedded.height;
    } else {
      const base = PAGE_SIZES[pageSize];
      const landscape = embedded.width > embedded.height;
      pw = landscape ? base.height : base.width;
      ph = landscape ? base.width : base.height;
      const availW = Math.max(1, pw - marginPt * 2);
      const availH = Math.max(1, ph - marginPt * 2);
      const scale = Math.min(availW / embedded.width, availH / embedded.height);
      drawW = embedded.width * scale;
      drawH = embedded.height * scale;
      drawX = (pw - drawW) / 2;
      drawY = (ph - drawH) / 2;
    }

    const page = pdfDoc.addPage([pw, ph]);
    page.drawImage(embedded, {
      x: drawX,
      y: drawY,
      width: drawW,
      height: drawH,
    });

    images.push({
      path: absPath,
      format: fmt,
      widthPx: embedded.width,
      heightPx: embedded.height,
      pageWidthPt: round2(pw),
      pageHeightPt: round2(ph),
      orientationFixed,
      imageMetadataStripped,
      sizeBytes: size,
    });
  }

  const metadataStripped = Boolean(args.strip_metadata);
  if (metadataStripped) {
    scrubDocMetadataInPlace(pdfDoc, { stripAnnotationAuthors: true, stripImageMetadata: true });
  }

  const outBytes = await pdfDoc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    pageCount: pdfDoc.getPageCount(),
    pageSize,
    marginPt,
    totalInputBytes,
    outputBytes: outSize,
    metadataStripped,
    images,
  };
}

// ---------------------------------------------------------------------------
// MCP Tool Definitions (16 Tools with MCP Annotations)
// ---------------------------------------------------------------------------

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const TOOLS = [
  {
    name: "pdf_inspect",
    description:
      "Deeply inspect a local PDF offline: file size, pages, dimensions, rotation, encryption, Info/XMP metadata, page-level XMP, PieceInfo, annotation authors, embedded JPEG EXIF/XMP, structure (outlines/forms/attachments/tags), and honest privacyStatus.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
      },
    },
  },
  {
    name: "pdf_strip_metadata",
    description:
      "Deeply scrub PDF metadata IN-PLACE (preserving bookmarks/outlines, AcroForms, links, tags, and attachments): removes trailer /Info, catalog & page XMP, /PieceInfo, non-Widget annotation authors/dates, and embedded JPEG EXIF/XMP/IPTC/COM segments.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        output_path: { type: "string", description: "Optional output PDF path. Defaults to '<name>.clean.pdf'." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        strip_annotation_authors: { type: "boolean", description: "Remove author/subject/date fields from non-Widget annotations (default: true)." },
        strip_image_metadata: { type: "boolean", description: "Losslessly strip EXIF/XMP/IPTC/COM from embedded JPEG images (default: true)." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_merge",
    description:
      "Merge 2 or more local PDF files in order into a single PDF, with optional per-file 1-based page ranges, password unlock, and deep metadata stripping.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["paths", "output_path"],
      additionalProperties: false,
      properties: {
        paths: { type: "array", items: { type: "string" }, minItems: 2, description: "Ordered array of local PDF paths to merge." },
        output_path: { type: "string", description: "Destination path for the merged PDF." },
        page_ranges: { type: "array", items: { type: "string" }, description: "Optional per-file 1-based page ranges." },
        password: { type: "string", description: "Optional shared password for encrypted input PDFs." },
        strip_metadata: { type: "boolean", description: "Deeply strip metadata from the merged output (default: false)." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_split_extract",
    description:
      "Extract selected pages into one PDF ('pages') or split a PDF into fixed-size chunk files ('chunk_size'). Specify exactly one of 'pages' or 'chunk_size'.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        pages: { type: "string", description: "1-based page range to extract (e.g. '1-3,7,10-12')." },
        chunk_size: { type: "integer", minimum: 1, description: "Number of pages per split chunk PDF." },
        output_path: { type: "string", description: "Optional output path for 'pages' extract mode." },
        output_dir: { type: "string", description: "Optional output directory for 'chunk_size' split mode." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting existing output files (default: false)." },
      },
    },
  },
  {
    name: "pdf_reorder_rotate",
    description:
      "Reorder or filter pages (1-based indices) and/or rotate specific pages (or 'all') by multiples of 90 degrees locally. Preserves bookmarks/forms when only rotating.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        page_order: { type: "array", items: { type: "integer", minimum: 1 }, description: "New 1-based page order." },
        rotations: { type: "object", description: "Map of 1-based page numbers (or 'all') to clockwise degrees (90, 180, 270).", additionalProperties: { type: "integer" } },
        output_path: { type: "string", description: "Optional output PDF path." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_compress_optimize",
    description:
      "Optimize a local PDF IN-PLACE (preserving bookmarks, AcroForms, links, tags, attachments). Supports 'lossless' (object streams only), 'balanced' (JPEG downsample <=1600px, q=75), and 'aggressive' (JPEG <=1200px, q=55).",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        output_path: { type: "string", description: "Optional output PDF path." },
        mode: { type: "string", enum: ["lossless", "balanced", "aggressive"], description: "Optimization mode (default: 'lossless')." },
        max_image_dim: { type: "integer", minimum: 100, maximum: 8000, description: "Optional max JPEG pixel dimension for balanced/aggressive modes." },
        jpeg_quality: { type: "integer", minimum: 15, maximum: 98, description: "Optional JPEG quality (15-98) for balanced/aggressive modes." },
        strip_metadata: { type: "boolean", description: "Also deeply strip all metadata (default: false)." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_watermark",
    description:
      "Stamp a diagonal center or bottom-center footer text watermark onto all or selected pages. Automatically embeds bundled Unicode font (DejaVu Sans subset) for Turkish, Cyrillic, Greek, Latin-Ext, and symbols.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path", "text"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        text: { type: "string", description: "Watermark text (full Unicode supported via bundled DejaVu Sans)." },
        output_path: { type: "string", description: "Optional output PDF path." },
        opacity: { type: "number", minimum: 0.01, maximum: 1, description: "Opacity from 0.01 to 1.0." },
        font_size: { type: "number", minimum: 6, maximum: 200, description: "Optional font size in points." },
        rotation_deg: { type: "number", description: "Angle for diagonal watermarks (default: 45)." },
        color_hex: { type: "string", description: "Hex color '#RRGGBB' (default: '#64748B')." },
        position: { type: "string", enum: ["diagonal", "footer"], description: "Placement (default: 'diagonal')." },
        pages: { type: "string", description: "Optional 1-based page range." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_page_numbers",
    description:
      "Stamp customizable page numbers (full Unicode supported) onto all or selected pages of a local PDF.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        format: { type: "string", description: "Label template using {n} and {total} (default: '{n} / {total}')." },
        position: { type: "string", enum: ["bottom-center", "bottom-right", "bottom-left", "top-right"], description: "Placement (default: 'bottom-center')." },
        start_number: { type: "integer", minimum: 0, description: "Starting page number (default: 1)." },
        font_size: { type: "number", minimum: 6, maximum: 48, description: "Font size in points (default: 10)." },
        margin_pt: { type: "number", minimum: 4, maximum: 144, description: "Edge margin in points (default: 24)." },
        color_hex: { type: "string", description: "Hex color '#RRGGBB' (default: '#475569')." },
        pages: { type: "string", description: "Optional 1-based page range." },
        output_path: { type: "string", description: "Optional output PDF path." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_extract_text",
    description:
      "Extract page-by-page text offline using bundled PDF.js. Uses coordinate-sorted 'layout' mode by default to preserve multi-column text and tables cleanly. Returns likelyScanned: true with a hint to call pdf_render_pages for scanned PDFs.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        pages: { type: "string", description: "Optional 1-based page range (e.g. '1-5')." },
        layout_mode: { type: "string", enum: ["layout", "raw"], description: "Text reconstruction mode (default: 'layout')." },
        max_chars: { type: "integer", minimum: 1, description: "Maximum total characters returned (default: 50000)." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
      },
    },
  },
  {
    name: "pdf_search",
    description:
      "Search a local PDF offline for keywords or regex patterns and return exact page numbers and context snippets — ideal for locating relevant pages before extracting text to save context tokens.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path", "query"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        query: { type: "string", description: "Keyword or regex pattern to search for." },
        is_regex: { type: "boolean", description: "Treat query as a regular expression (default: false)." },
        case_sensitive: { type: "boolean", description: "Case-sensitive search (default: false)." },
        max_matches: { type: "integer", minimum: 1, maximum: 500, description: "Maximum matches returned (default: 50)." },
        context_chars: { type: "integer", minimum: 10, maximum: 300, description: "Context characters around each match (default: 80)." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
      },
    },
  },
  {
    name: "pdf_pii_scan",
    description:
      "Scan PDF body text offline for sensitive PII/secret leaks (emails, MOD-97 IBANs, Luhn credit cards, US SSNs, checksum-validated Turkish TCKN IDs, and API keys). Returns page numbers and masked previews only.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        pages: { type: "string", description: "Optional 1-based page range to scan." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
      },
    },
  },
  {
    name: "pdf_render_pages",
    description:
      "Render selected PDF pages to local PNG images completely offline using bundled PDFium WASM (max 20 pages per call, 72-300 DPI). Pair with read_file to visually inspect scanned PDFs, charts, or complex layouts.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        pages: { type: "string", description: "1-based page range to render (default: '1', max 20 pages)." },
        dpi: { type: "number", minimum: 72, maximum: 300, description: "Render DPI (default: 150)." },
        output_dir: { type: "string", description: "Directory for rendered PNG files (default: source directory)." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting existing PNG files (default: false)." },
      },
    },
  },
  {
    name: "pdf_unlock_protect",
    description:
      "Unlock (decrypt owner-locked or password-protected PDFs) or protect (encrypt with AES-256) a local PDF completely offline using bundled QPDF WASM.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path", "action"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        action: { type: "string", enum: ["unlock", "protect"], description: "Operation to perform." },
        password: { type: "string", description: "Password for 'unlock' (leave empty for owner-locked PDFs)." },
        user_password: { type: "string", description: "Open password for 'protect'." },
        owner_password: { type: "string", description: "Permissions password for 'protect' (defaults to user_password)." },
        output_path: { type: "string", description: "Optional output PDF path." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_form_inspect",
    description:
      "Inspect interactive AcroForm fields in a local PDF offline: names, types, current values, options, and required/readOnly flags.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
      },
    },
  },
  {
    name: "pdf_form_fill",
    description:
      "Fill interactive AcroForm fields offline with automatic Unicode font embedding (Turkish/international text supported), optional flattening, and optional deep metadata stripping.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["path", "values"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF form file." },
        values: { type: "object", description: "Object mapping exact field names to values." },
        output_path: { type: "string", description: "Optional output PDF path." },
        flatten: { type: "boolean", description: "Flatten form fields into static content (default: false)." },
        strip_metadata: { type: "boolean", description: "Deeply strip all metadata (default: false)." },
        password: { type: "string", description: "Optional password for encrypted PDFs." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
  {
    name: "pdf_images_to_pdf",
    description:
      "Combine local PNG or JPEG images into a PDF offline. Automatically fixes phone JPEG EXIF orientation (orientations 2-8) and optionally strips EXIF/XMP/IPTC metadata.",
    annotations: WRITE_ANNOTATIONS,
    inputSchema: {
      type: "object",
      required: ["image_paths", "output_path"],
      additionalProperties: false,
      properties: {
        image_paths: { type: "array", items: { type: "string" }, minItems: 1, description: "Ordered array of local PNG or JPEG paths." },
        output_path: { type: "string", description: "Destination path for the generated PDF." },
        page_size: { type: "string", enum: ["fit", "a4", "letter"], description: "Page sizing mode (default: 'fit')." },
        margin_pt: { type: "number", minimum: 0, maximum: 144, description: "Margin in points." },
        strip_metadata: { type: "boolean", description: "Strip EXIF/XMP/IPTC and PDF metadata (default: false)." },
        overwrite: { type: "boolean", description: "Allow overwriting an existing output file (default: false)." },
      },
    },
  },
];

const TOOL_HANDLERS = {
  pdf_inspect: handleInspect,
  pdf_strip_metadata: handleStripMetadata,
  pdf_merge: handleMerge,
  pdf_split_extract: handleSplitExtract,
  pdf_reorder_rotate: handleReorderRotate,
  pdf_compress_optimize: handleCompressOptimize,
  pdf_watermark: handleWatermark,
  pdf_page_numbers: handlePageNumbers,
  pdf_extract_text: handleExtractText,
  pdf_search: handleSearch,
  pdf_pii_scan: handlePiiScan,
  pdf_render_pages: handleRenderPages,
  pdf_unlock_protect: handleUnlockProtect,
  pdf_form_inspect: handleFormInspect,
  pdf_form_fill: handleFormFill,
  pdf_images_to_pdf: handleImagesToPdf,
};

function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message) {
  sendJson({ jsonrpc: "2.0", id, error: { code, message } });
}

async function handleMessage(msg) {
  const { id, method, params } = msg;
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      const protocolVersion =
        typeof params?.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });
      return;
    }

    if (method === "ping") {
      sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      const handler = TOOL_HANDLERS[toolName];
      if (!handler) {
        sendError(id, -32601, `Unknown tool: ${toolName}`);
        return;
      }
      try {
        const result = await handler(toolArgs);
        sendResult(id, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (toolErr) {
        sendResult(id, {
          content: [{ type: "text", text: `Error: ${toolErr?.message ?? String(toolErr)}` }],
          isError: true,
        });
      }
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    sendError(id, -32603, err?.message ?? String(err));
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let queue = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  queue = queue.then(() => handleMessage(parsed)).catch((err) => {
    writeErr("Unhandled message error:", err);
  });
});

rl.on("close", () => {
  queue.finally(() => process.exit(0));
});

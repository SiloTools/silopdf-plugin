#!/usr/bin/env node
/**
 * SiloPDF Local MCP Server (100% Offline, Zero Dependencies)
 * Communicates via newline-delimited JSON-RPC 2.0 over stdio.
 * Zero network imports, zero subprocess imports, zero external npm packages.
 */

import fs from "node:fs";
import path from "node:path";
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
const SERVER_VERSION = "1.1.0";
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_INPUT_BYTES = 200 * 1024 * 1024; // 200 MB
const MAX_MERGE_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MB combined merge cap
const PT_TO_MM = 25.4 / 72;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const LIB_DIR = path.resolve(__dirname, "..", "lib");

let cachedPdfLib = null;
let cachedPdfJs = null;

const require = createRequire(import.meta.url);

function loadPdfLib() {
  if (cachedPdfLib) return cachedPdfLib;
  const bundlePath = path.join(LIB_DIR, "pdf-lib.min.js");
  const mod = require(bundlePath);
  if (!mod || !mod.PDFDocument) {
    throw new Error("Failed to initialize bundled pdf-lib.");
  }
  cachedPdfLib = mod;
  return cachedPdfLib;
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
      `File exceeds maximum allowed size (${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MB): ${absPath}`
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

function inspectLoadedDoc(pdfDoc, absPath, fileSize, isEncrypted = false) {
  const { PDFName } = loadPdfLib();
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
  const exposedFields = Object.entries(metadata)
    .filter(([, v]) => v !== null)
    .map(([k]) => k);
  if (infoKeys.length > 0 && exposedFields.length === 0) {
    exposedFields.push(...infoKeys);
  }
  if (hasXmpMetadata) {
    exposedFields.push("xmpMetadata");
  }

  return {
    path: absPath,
    sizeBytes: fileSize,
    pageCount: pages.length,
    encrypted: isEncrypted,
    metadata,
    infoDictionaryKeys: infoKeys,
    hasXmpMetadata,
    exposedFields,
    privacyStatus: exposedFields.length === 0 ? "clean" : "metadata_exposed",
    pages,
  };
}

function clearAllMetadata(pdfDoc) {
  const { PDFName } = loadPdfLib();
  // Remove catalog XMP metadata stream
  if (pdfDoc.catalog.has(PDFName.of("Metadata"))) {
    pdfDoc.catalog.delete(PDFName.of("Metadata"));
  }
  // Remove trailer /Info reference and delete the underlying indirect object if present
  const infoRef = pdfDoc.context.trailerInfo?.Info;
  if (infoRef) {
    try {
      if (typeof infoRef === "object" && "objectNumber" in infoRef) {
        pdfDoc.context.delete(infoRef);
      }
    } catch {
      // Ignore if already removed or direct object
    }
    delete pdfDoc.context.trailerInfo.Info;
  }
}

async function loadPdfDocument(bytes) {
  const { PDFDocument } = loadPdfLib();
  try {
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    return { doc, encrypted: false };
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/encrypt/i.test(msg)) {
      const doc = await PDFDocument.load(bytes, {
        ignoreEncryption: true,
        updateMetadata: false,
      });
      return { doc, encrypted: true };
    }
    throw err;
  }
}

async function handleInspect(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const { doc, encrypted } = await loadPdfDocument(bytes);
  return inspectLoadedDoc(doc, absPath, size, encrypted);
}

async function handleStripMetadata(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot strip metadata from an encrypted PDF without unlocking it first.");
  }
  const before = inspectLoadedDoc(doc, absPath, size, false);
  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "clean"),
    Boolean(args.overwrite)
  );

  const { PDFDocument } = loadPdfLib();
  const cleanDoc = await PDFDocument.create({ updateMetadata: false });
  const indices = doc.getPageIndices();
  const copiedPages = await cleanDoc.copyPages(doc, indices);
  for (const p of copiedPages) {
    cleanDoc.addPage(p);
  }
  clearAllMetadata(cleanDoc);

  const outBytes = await cleanDoc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);

  // Re-inspect output to verify privacy status
  const verifyLoaded = await loadPdfDocument(outBytes);
  const after = inspectLoadedDoc(verifyLoaded.doc, outPath, outSize, verifyLoaded.encrypted);

  return {
    outputPath: outPath,
    beforeBytes: size,
    afterBytes: outSize,
    savedBytes: size - outSize,
    removedFields: before.exposedFields,
    before: {
      privacyStatus: before.privacyStatus,
      metadata: before.metadata,
      hasXmpMetadata: before.hasXmpMetadata,
      infoDictionaryKeys: before.infoDictionaryKeys,
    },
    after: {
      privacyStatus: after.privacyStatus,
      metadata: after.metadata,
      hasXmpMetadata: after.hasXmpMetadata,
      infoDictionaryKeys: after.infoDictionaryKeys,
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
    const { doc, encrypted } = await loadPdfDocument(bytes);
    if (encrypted) {
      throw new Error(`Cannot merge encrypted PDF: ${absPath}`);
    }
    const pageCount = doc.getPageCount();
    const rangeSpec = args.page_ranges?.[i];
    const indices =
      rangeSpec && String(rangeSpec).trim() !== ""
        ? parsePageRanges(String(rangeSpec), pageCount)
        : doc.getPageIndices();
    const copied = await merged.copyPages(doc, indices);
    for (const p of copied) merged.addPage(p);
    sources.push({
      path: absPath,
      sourcePages: pageCount,
      includedPages: indices.length,
    });
  }

  if (args.strip_metadata) {
    clearAllMetadata(merged);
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
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot split or extract from an encrypted PDF.");
  }
  const totalPages = doc.getPageCount();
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
    const copied = await outDoc.copyPages(doc, indices);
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

  // Pre-check all chunk paths before writing anything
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
    const copied = await chunkDoc.copyPages(doc, indices);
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
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot reorder or rotate an encrypted PDF.");
  }
  const totalPages = doc.getPageCount();
  const hasOrder = Array.isArray(args.page_order) && args.page_order.length > 0;
  const hasRot = args.rotations && typeof args.rotations === "object" && Object.keys(args.rotations).length > 0;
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
    indices = doc.getPageIndices();
  }

  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "reordered"),
    Boolean(args.overwrite)
  );

  const { PDFDocument, degrees } = loadPdfLib();
  const outDoc = await PDFDocument.create({ updateMetadata: false });
  const copied = await outDoc.copyPages(doc, indices);
  for (const p of copied) outDoc.addPage(p);

  const rotMap = args.rotations ?? {};
  const appliedRotations = {};
  const allRotRaw = rotMap.all;
  const outPages = outDoc.getPages();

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

  const outBytes = await outDoc.save({ useObjectStreams: true, updateMetadata: false });
  const outSize = writePdfFile(outPath, outBytes);

  return {
    outputPath: outPath,
    pageCount: outDoc.getPageCount(),
    pageOrder: indices.map((i) => i + 1),
    appliedRotations,
    outputBytes: outSize,
  };
}

async function handleCompressOptimize(args) {
  const { absPath, size, bytes } = readPdfBytes(args.path);
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot optimize an encrypted PDF.");
  }
  const outPath = prepareOutputPath(
    args.output_path,
    defaultSiblingPath(absPath, "optimized"),
    Boolean(args.overwrite)
  );

  const { PDFDocument } = loadPdfLib();
  const cleanDoc = await PDFDocument.create({ updateMetadata: false });
  const copied = await cleanDoc.copyPages(doc, doc.getPageIndices());
  for (const p of copied) cleanDoc.addPage(p);

  if (args.strip_metadata) {
    clearAllMetadata(cleanDoc);
  } else {
    // Preserve core Info fields when metadata stripping is not requested
    const copyIf = (getter, setter) => {
      try {
        const val = getter();
        if (val !== undefined && val !== null && val !== "") setter(val);
      } catch {
        // Ignore malformed field
      }
    };
    copyIf(() => doc.getTitle(), (v) => cleanDoc.setTitle(v));
    copyIf(() => doc.getAuthor(), (v) => cleanDoc.setAuthor(v));
    copyIf(() => doc.getSubject(), (v) => cleanDoc.setSubject(v));
    copyIf(() => doc.getKeywords(), (v) => cleanDoc.setKeywords(v.split(/,\s*/)));
    copyIf(() => doc.getCreator(), (v) => cleanDoc.setCreator(v));
  }

  const outBytes = await cleanDoc.save({
    useObjectStreams: true,
    updateMetadata: false,
  });
  const outSize = writePdfFile(outPath, outBytes);
  const savedBytes = size - outSize;
  const savedPercent = size > 0 ? round2((savedBytes / size) * 100) : 0;

  let note = "Lossless structural rebuild completed using PDF object streams (does not downsample embedded images).";
  if (savedBytes <= 0) {
    note =
      "File is already compact or dominated by already-compressed raster images/scans; lossless structural optimization (which does not downsample images) yielded no additional reduction.";
  } else if (savedPercent < 5) {
    note =
      "Small lossless reduction (<5%). Embedded raster images/scans likely dominate file size; lossless structural optimization does not downsample images.";
  }

  return {
    outputPath: outPath,
    pageCount: cleanDoc.getPageCount(),
    beforeBytes: size,
    afterBytes: outSize,
    savedBytes,
    savedPercent,
    metadataStripped: Boolean(args.strip_metadata),
    mode: "lossless_structural",
    note,
  };
}

async function handleWatermark(args) {
  if (typeof args.text !== "string" || args.text.trim() === "") {
    throw new Error("'text' must be a non-empty string.");
  }
  const { absPath, bytes } = readPdfBytes(args.path);
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot watermark an encrypted PDF.");
  }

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
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const text = args.text.trim();
  const unsupportedChars = [];
  for (const ch of text) {
    try {
      font.encodeText(ch);
    } catch {
      if (!unsupportedChars.includes(ch)) unsupportedChars.push(ch);
    }
  }
  if (unsupportedChars.length > 0) {
    throw new Error(
      `Watermark text contains character(s) unsupported by standard Helvetica WinAnsi encoding: ${unsupportedChars
        .map((c) => `'${c}'`)
        .join(", ")}. Use ASCII / Latin-1 characters (for example replace Turkish ğ/ş/ı/İ with g/s/i/I, or remove emojis/CJK/Cyrillic).`
    );
  }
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
      let pageText = textContent.items
        .map((item) => {
          if (typeof item.str !== "string") return "";
          return item.hasEOL ? `${item.str}\n` : `${item.str} `;
        })
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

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
      pages.push({
        page: idx + 1,
        charCount: pageText.length,
        text: pageText,
      });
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
      totalChars,
      truncated,
      likelyScanned,
      hint: likelyScanned
        ? "Very little selectable text was extracted. This PDF is likely a scanned or image-only document — fall back to Antigravity's built-in read_file tool (page images) for visual reading/OCR."
        : null,
      pages,
    };
  } finally {
    if (typeof pdfDoc.cleanup === "function") await pdfDoc.cleanup();
    if (typeof loadingTask.destroy === "function") await loadingTask.destroy();
  }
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
  const { doc, encrypted } = await loadPdfDocument(bytes);
  const pageCount = doc.getPageCount();
  const pdfLib = loadPdfLib();

  let rawFields = [];
  try {
    rawFields = doc.getForm().getFields();
  } catch {
    rawFields = [];
  }

  const fields = rawFields.map((f) => describeFormField(f, pdfLib));
  return {
    path: absPath,
    pageCount,
    encrypted,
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
  const { doc, encrypted } = await loadPdfDocument(bytes);
  if (encrypted) {
    throw new Error("Cannot fill form fields in an encrypted PDF without unlocking it first.");
  }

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
      for (const ch of strVal) {
        if (ch === "\n" || ch === "\r" || ch === "\t") continue;
        try {
          helvetica.encodeText(ch);
        } catch {
          throw new Error(
            `Value for text field '${name}' contains character '${ch}' unsupported by standard Helvetica WinAnsi encoding. Use ASCII / Latin-1 characters.`
          );
        }
      }
      field.setText(strVal);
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
    form.updateFieldAppearances(helvetica);
  } catch {
    try {
      form.updateFieldAppearances();
    } catch {
      // Proceed even if an unrelated pre-existing field has a custom appearance stream
    }
  }

  const flattened = Boolean(args.flatten);
  if (flattened) {
    form.flatten();
  }
  const metadataStripped = Boolean(args.strip_metadata);
  if (metadataStripped) {
    clearAllMetadata(doc);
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
    const embedded = fmt === "png" ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);

    let pw;
    let ph;
    let drawX;
    let drawY;
    let drawW;
    let drawH;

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
      sizeBytes: size,
    });
  }

  const metadataStripped = Boolean(args.strip_metadata);
  if (metadataStripped) {
    clearAllMetadata(pdfDoc);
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

const TOOLS = [
  {
    name: "pdf_inspect",
    description:
      "Inspect a local PDF file offline: file size, page count, dimensions (pt & mm), rotation, encryption status, Info metadata fields, XMP /Metadata stream presence, and privacyStatus.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
      },
    },
  },
  {
    name: "pdf_strip_metadata",
    description:
      "Strip all Info dictionary metadata (Title, Author, Subject, Keywords, Creator, Producer, dates), trailer /Info, and catalog XMP /Metadata stream locally, then re-inspect to verify clean privacy status.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        output_path: {
          type: "string",
          description: "Optional output PDF path. Defaults to '<name>.clean.pdf'.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_merge",
    description:
      "Merge 2 or more local PDF files in order into a single PDF, with optional per-file 1-based page ranges and optional metadata stripping.",
    inputSchema: {
      type: "object",
      required: ["paths", "output_path"],
      additionalProperties: false,
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          description: "Ordered array of local PDF file paths to merge.",
        },
        output_path: { type: "string", description: "Destination path for the merged PDF." },
        page_ranges: {
          type: "array",
          items: { type: "string" },
          description: "Optional per-file 1-based page ranges matching 'paths' length (e.g. ['1-3', '2,4']).",
        },
        strip_metadata: {
          type: "boolean",
          description: "Strip all metadata from the merged output PDF (default: false).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_split_extract",
    description:
      "Extract selected pages into one PDF ('pages') or split a PDF into fixed-size chunk files ('chunk_size'). Specify exactly one of 'pages' or 'chunk_size'.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        pages: {
          type: "string",
          description: "1-based page range to extract (e.g. '1-3,7,10-12').",
        },
        chunk_size: {
          type: "integer",
          minimum: 1,
          description: "Number of pages per split chunk PDF.",
        },
        output_path: {
          type: "string",
          description: "Optional output path for 'pages' extract mode. Defaults to '<name>.extracted.pdf'.",
        },
        output_dir: {
          type: "string",
          description: "Optional output directory for 'chunk_size' split mode. Defaults to source directory.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting existing output files (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_reorder_rotate",
    description:
      "Reorder or filter pages (1-based indices) and/or rotate specific pages (or 'all') by multiples of 90 degrees locally.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        page_order: {
          type: "array",
          items: { type: "integer", minimum: 1 },
          description: "New 1-based page order (e.g. [3, 1, 2]). Pages omitted are dropped.",
        },
        rotations: {
          type: "object",
          description: "Map of output 1-based page numbers (or 'all') to clockwise rotation delta (90, 180, 270).",
          additionalProperties: { type: "integer" },
        },
        output_path: {
          type: "string",
          description: "Optional output PDF path. Defaults to '<name>.reordered.pdf'.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_compress_optimize",
    description:
      "Lossless structural optimization only (rebuilds the document and uses PDF object streams to remove orphaned objects and incremental-save bloat; does NOT lossily downsample embedded raster images). Reports exact byte savings honestly.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        output_path: {
          type: "string",
          description: "Optional output PDF path. Defaults to '<name>.optimized.pdf'.",
        },
        strip_metadata: {
          type: "boolean",
          description: "Also strip all metadata while optimizing (default: false).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_watermark",
    description:
      "Stamp a diagonal center or bottom-center footer text watermark onto all or selected pages of a local PDF. Supports standard WinAnsi (ASCII/Latin-1) characters.",
    inputSchema: {
      type: "object",
      required: ["path", "text"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF file." },
        text: { type: "string", description: "Watermark text to stamp." },
        output_path: {
          type: "string",
          description: "Optional output PDF path. Defaults to '<name>.watermarked.pdf'.",
        },
        opacity: {
          type: "number",
          minimum: 0.01,
          maximum: 1,
          description: "Opacity from 0.01 to 1.0 (default: 0.22 diagonal, 0.6 footer).",
        },
        font_size: {
          type: "number",
          minimum: 6,
          maximum: 200,
          description: "Optional font size in points.",
        },
        rotation_deg: {
          type: "number",
          description: "Angle in degrees for diagonal watermarks (default: 45).",
        },
        color_hex: {
          type: "string",
          description: "Hex color '#RRGGBB' (default: '#64748B').",
        },
        position: {
          type: "string",
          enum: ["diagonal", "footer"],
          description: "Watermark placement (default: 'diagonal').",
        },
        pages: {
          type: "string",
          description: "Optional 1-based page range to watermark (e.g. '1,3-5'). Defaults to all pages.",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_extract_text",
    description:
      "Extract page-by-page text from a local PDF completely offline using bundled PDF.js (isEvalSupported: false, no system font fetching). Returns likelyScanned: true if the PDF appears image-only/scanned.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
        pages: {
          type: "string",
          description: "Optional 1-based page range to extract (e.g. '1-5'). Defaults to all pages.",
        },
        max_chars: {
          type: "integer",
          minimum: 1,
          description: "Maximum total characters returned (default: 50000).",
        },
      },
    },
  },
  {
    name: "pdf_form_inspect",
    description:
      "Inspect interactive AcroForm fields in a local PDF offline: field names, types (text, checkbox, dropdown, option_list, radio_group, button, signature), current values, options, and required/readOnly flags.",
    inputSchema: {
      type: "object",
      required: ["path"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the local PDF file." },
      },
    },
  },
  {
    name: "pdf_form_fill",
    description:
      "Fill interactive AcroForm fields (text, checkbox, dropdown, option_list, radio_group) in a local PDF offline, with optional flattening and metadata stripping.",
    inputSchema: {
      type: "object",
      required: ["path", "values"],
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Path to the source PDF form file." },
        values: {
          type: "object",
          description: "Object mapping exact field names to values (string for text/radio, boolean for checkbox, string or string[] for dropdown/option_list).",
        },
        output_path: {
          type: "string",
          description: "Optional output PDF path. Defaults to '<name>.filled.pdf'.",
        },
        flatten: {
          type: "boolean",
          description: "Flatten form fields into static page content so they become read-only/uneditable (default: false).",
        },
        strip_metadata: {
          type: "boolean",
          description: "Also strip all metadata from the output PDF (default: false).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
      },
    },
  },
  {
    name: "pdf_images_to_pdf",
    description:
      "Combine one or more local PNG or JPEG images into a PDF document completely offline. Supports 'fit' (native image dimensions), 'a4', and 'letter' pages with auto-orientation and optional margins.",
    inputSchema: {
      type: "object",
      required: ["image_paths", "output_path"],
      additionalProperties: false,
      properties: {
        image_paths: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Ordered array of local PNG or JPEG image file paths.",
        },
        output_path: { type: "string", description: "Destination path for the generated PDF." },
        page_size: {
          type: "string",
          enum: ["fit", "a4", "letter"],
          description: "Page sizing mode: 'fit' (default), 'a4', or 'letter' (auto-orients landscape).",
        },
        margin_pt: {
          type: "number",
          minimum: 0,
          maximum: 144,
          description: "Margin around each image in points (default: 0 for 'fit', 24 for 'a4'/'letter').",
        },
        strip_metadata: {
          type: "boolean",
          description: "Strip all metadata from the output PDF (default: false).",
        },
        overwrite: {
          type: "boolean",
          description: "Allow overwriting an existing output file (default: false).",
        },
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
  pdf_extract_text: handleExtractText,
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

  // Notifications have no id and expect no response
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return;
  }
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === "initialize") {
      const protocolVersion =
        typeof params?.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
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

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize message handling so replies stay deterministic and ordered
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

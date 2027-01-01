/**
 * Comprehensive end-to-end validation & stdio MCP test suite for silopdf-plugin v1.2.0.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const ALLOWED_MANIFEST_KEYS = new Set([
  "$schema",
  "name",
  "displayName",
  "description",
  "version",
  "disabled",
  "logo",
  "suggestedPrompts",
  "skills",
  "author",
  "homepage",
  "repository",
  "license",
  "keywords",
  "extensions",
]);

function injectJpegApp1Exif(jpegBytes, orientation = 6, extraText = "CameraMaker=SecretPhone") {
  // Build minimal TIFF header + IFD0 with Orientation tag (0x0112) + ASCII note
  const exifSig = Buffer.from("Exif\0\0", "ascii");
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write("II", 0, "ascii"); // little-endian
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4); // IFD0 offset
  tiff.writeUInt16LE(1, 8); // 1 entry
  tiff.writeUInt16LE(0x0112, 10); // Orientation tag
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count
  tiff.writeUInt16LE(orientation, 18);
  tiff.writeUInt32LE(0, 22); // next IFD
  const note = Buffer.from(`\0${extraText}\0`, "ascii");
  const payload = Buffer.concat([exifSig, tiff, note]);
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);

  assert.equal(jpegBytes[0], 0xff);
  assert.equal(jpegBytes[1], 0xd8);
  return Buffer.concat([jpegBytes.subarray(0, 2), app1, jpegBytes.subarray(2)]);
}

function makeTinyPng(width = 2, height = 2) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const pngChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 3 + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const off = y * (width * 3 + 1) + 1 + x * 3;
      raw[off] = 220; raw[off + 1] = 38; raw[off + 2] = 38;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function validatePluginStructure() {
  console.log("[1/3] Validating plugin.json, mcp_config.json, SKILL.md, bundled libs, and static safety...");

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `Unknown top-level field in plugin.json: ${key}`);
  }
  assert.equal(manifest.version, "1.2.0", "Expected version 1.2.0");
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "name must be lowercase kebab-case");
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3);

  const logoPath = path.join(ROOT, manifest.logo);
  assert.ok(fs.existsSync(logoPath), `Missing logo file: ${logoPath}`);
  assert.ok(fs.readFileSync(logoPath, "utf8").includes('viewBox="0 0 128 128"'));

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  assert.equal(mcpCfg.mcpServers?.local?.command, "node");
  assert.ok(!mcpCfg.mcpServers.local.variables);

  const skillText = fs.readFileSync(path.join(ROOT, "skills", "silopdf", "SKILL.md"), "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(skillText);
  assert.ok(fm && /^name:\s*silopdf\s*$/m.test(fm[1]));

  const serverPath = path.join(ROOT, "scripts", "silopdf-mcp.mjs");
  assert.ok((fs.statSync(serverPath).mode & 0o111) !== 0, "silopdf-mcp.mjs must be executable");

  const serverSrc = fs.readFileSync(serverPath, "utf8");
  const forbiddenTokens = [
    "node:http",
    "node:https",
    "node:net",
    "node:tls",
    "node:dgram",
    "node:dns",
    "node:child_process",
    "fetch(",
  ];
  for (const tok of forbiddenTokens) {
    assert.ok(!serverSrc.includes(tok), `Forbidden network/subprocess token found: ${tok}`);
  }

  for (const f of ["README.md", "LICENSE", "THIRD-PARTY-LICENSES.txt"]) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `Missing doc/license file: ${f}`);
  }
  const requiredLibs = [
    "pdf-lib.min.js",
    "pdf.min.mjs",
    "pdf.worker.min.mjs",
    "fontkit.umd.min.js",
    "fonts/DejaVuSans.ttf",
    "jpeg-js/index.js",
    "qpdf/qpdf.js",
    "qpdf/qpdf.wasm",
    "pdfium/index.esm.js",
    "pdfium/pdfium.wasm",
  ];
  for (const f of requiredLibs) {
    assert.ok(fs.existsSync(path.join(ROOT, "lib", f)), `Missing bundled lib: lib/${f}`);
  }
  console.log("  PASS: manifest v1.2.0, skill, 10 bundled lib assets, and zero-network static check.");
}

async function createSamplePdfs(tmpDir) {
  const { PDFDocument, StandardFonts, PDFName, PDFString } = require(path.join(ROOT, "lib", "pdf-lib.min.js"));
  const jpeg = require(path.join(ROOT, "lib", "jpeg-js"));

  // Build small EXIF-tagged JPEG to embed inside docA
  const smallRgba = Buffer.alloc(16 * 16 * 4, 180);
  for (let i = 3; i < smallRgba.length; i += 4) smallRgba[i] = 255;
  const smallJpgRaw = jpeg.encode({ data: smallRgba, width: 16, height: 16 }, 90).data;
  const smallExifJpg = injectJpegApp1Exif(smallJpgRaw, 1, "GPS_Secret_Location");

  // PDF A: 3 pages + Info + XMP + page XMP + PieceInfo + non-Widget annot author + Outlines + AcroForm + EXIF JPEG
  const docA = await PDFDocument.create();
  docA.setTitle("Confidential Q4 Report");
  docA.setAuthor("Alice Example");
  docA.setSubject("Internal Audit");
  docA.setKeywords(["finance", "secret"]);
  docA.setCreator("Word Processor X");
  docA.setProducer("Producer Y");
  docA.setCreationDate(new Date("2026-01-15T10:00:00Z"));
  docA.setModificationDate(new Date("2026-02-20T12:00:00Z"));

  const xmpStream = docA.context.stream("<x:xmpmeta>SecretXMP</x:xmpmeta>", {
    Type: "Metadata",
    Subtype: "XML",
  });
  docA.catalog.set(PDFName.of("Metadata"), docA.context.register(xmpStream));
  docA.catalog.set(PDFName.of("PieceInfo"), docA.context.obj({ InDesign: { LastModified: "2026" } }));

  const outlineItemRef = docA.context.nextRef();
  const outlineRef = docA.context.nextRef();
  docA.context.assign(outlineRef, docA.context.obj({
    Type: "Outlines",
    First: outlineItemRef,
    Last: outlineItemRef,
    Count: 1,
  }));
  docA.catalog.set(PDFName.of("Outlines"), outlineRef);

  const font = await docA.embedFont(StandardFonts.Helvetica);
  const embeddedExif = await docA.embedJpg(new Uint8Array(smallExifJpg));

  for (let i = 1; i <= 3; i++) {
    const page = docA.addPage([595.28, 841.89]);
    page.drawText(`SiloPDF Test Document A - Page ${i}`, { x: 60, y: 760, size: 18, font });
    page.drawText(`Body marker ALPHA_${i} keyword_target_${i}`, { x: 60, y: 700, size: 12, font });
    if (i === 1) {
      page.drawImage(embeddedExif, { x: 60, y: 600, width: 64, height: 64 });
      const pageXmp = docA.context.stream("<x:xmpmeta>PageXMP</x:xmpmeta>", { Type: "Metadata", Subtype: "XML" });
      page.node.set(PDFName.of("Metadata"), docA.context.register(pageXmp));
      // Add non-Widget text annotation with author /T and /CreationDate
      const annotRef = docA.context.register(docA.context.obj({
        Type: "Annot",
        Subtype: "Text",
        Rect: [100, 500, 120, 520],
        Contents: PDFString.of("Review comment"),
        T: PDFString.of("SecretReviewer"),
        Subj: PDFString.of("Private Note"),
        CreationDate: PDFString.of("D:20260115100000Z"),
      }));
      page.node.set(PDFName.of("Annots"), docA.context.obj([annotRef]));
    }
  }
  const firstPageRef = docA.getPage(0).ref;
  docA.context.assign(outlineItemRef, docA.context.obj({
    Title: PDFString.of("Chapter 1"),
    Parent: outlineRef,
    Dest: [firstPageRef, PDFName.of("Fit")],
  }));
  const formA = docA.getForm();
  const tfA = formA.createTextField("doc_code");
  tfA.setText("Q4-2026");
  tfA.addToPage(docA.getPage(0), { x: 60, y: 540, width: 140, height: 24 });

  const pdfA = path.join(tmpDir, "docA.pdf");
  fs.writeFileSync(pdfA, Buffer.from(await docA.save()));

  // PDF B: 2 pages
  const docB = await PDFDocument.create();
  const fontB = await docB.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) {
    const page = docB.addPage([612, 792]);
    page.drawText(`SiloPDF Test Document B - Page ${i}`, { x: 60, y: 720, size: 18, font: fontB });
    page.drawText(`Body marker BETA_${i}`, { x: 60, y: 660, size: 12, font: fontB });
  }
  const pdfB = path.join(tmpDir, "docB.pdf");
  fs.writeFileSync(pdfB, Buffer.from(await docB.save()));

  // Large raster PDF (for real compression test)
  const bigW = 1800, bigH = 1200;
  const bigRgba = Buffer.alloc(bigW * bigH * 4);
  let seed = 42;
  for (let y = 0; y < bigH; y++) {
    for (let x = 0; x < bigW; x++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      const noise = (seed >>> 24) & 0x3f;
      const off = (y * bigW + x) * 4;
      bigRgba[off] = Math.min(255, ((x * 255) / bigW) | 0 + noise);
      bigRgba[off + 1] = Math.min(255, ((y * 255) / bigH) | 0 + noise);
      bigRgba[off + 2] = Math.min(255, ((noise * 3) + (x % 97)) & 0xff);
      bigRgba[off + 3] = 255;
    }
  }
  const bigJpg = jpeg.encode({ data: bigRgba, width: bigW, height: bigH }, 95).data;
  const bigDoc = await PDFDocument.create();
  const bigImg = await bigDoc.embedJpg(new Uint8Array(bigJpg));
  const bigPage = bigDoc.addPage([595.28, 841.89]);
  bigPage.drawImage(bigImg, { x: 20, y: 200, width: 555, height: 370 });
  const bigPdf = path.join(tmpDir, "big-image.pdf");
  fs.writeFileSync(bigPdf, Buffer.from(await bigDoc.save()));

  // PII PDF (synthetic valid-checksum test records)
  const piiDoc = await PDFDocument.create();
  const piiFont = await piiDoc.embedFont(StandardFonts.Helvetica);
  const piiPage = piiDoc.addPage([595.28, 841.89]);
  const lines = [
    "Contact: alice.tester@example.com",
    "IBAN: TR330006100519786457841326",
    "Card: 4532-0151-1283-0366",
    "SSN: 123-45-6789",
    "TCKN: 10000000146",
    "Key: sk-TESTFAKE1234567890abcdef",
  ];
  lines.forEach((ln, idx) => piiPage.drawText(ln, { x: 50, y: 760 - idx * 28, size: 12, font: piiFont }));
  const piiPdf = path.join(tmpDir, "pii.pdf");
  fs.writeFileSync(piiPdf, Buffer.from(await piiDoc.save()));

  return { pdfA, pdfB, bigPdf, piiPdf };
}

class McpClient {
  constructor(scriptPath) {
    this.proc = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = "";
    this.badStdoutLines = [];

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let idx;
      while ((idx = this.stdoutBuf.indexOf("\n")) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { this.badStdoutLines.push(line); continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", () => {});
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
  notify(method, params = {}) {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }
  async callTool(name, args) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.equal(res.isError, false, `Tool ${name} failed: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }
  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => this.proc.on("close", resolve));
  }
}

async function runMcpTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "silopdf-v12-test-"));
  const client = new McpClient(path.join(ROOT, "scripts", "silopdf-mcp.mjs"));

  try {
    console.log(`[2/3] Testing MCP handshake, 16 tools & annotations (Node ${process.version})...`);
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-harness", version: "1.2.0" },
    });
    assert.equal(init.serverInfo.name, "silopdf-local");
    assert.equal(init.serverInfo.version, "1.2.0");
    client.notify("notifications/initialized");
    assert.deepEqual(await client.request("ping"), {});

    const toolList = await client.request("tools/list");
    assert.equal(toolList.tools.length, 16, `Expected 16 tools, got ${toolList.tools.length}`);
    const expectedReadOnly = new Set(["pdf_inspect", "pdf_extract_text", "pdf_search", "pdf_form_inspect", "pdf_pii_scan"]);
    for (const t of toolList.tools) {
      assert.ok(t.annotations, `Missing annotations on tool ${t.name}`);
      assert.equal(t.annotations.openWorldHint, false, `${t.name} must have openWorldHint: false`);
      assert.equal(t.annotations.readOnlyHint, expectedReadOnly.has(t.name), `Wrong readOnlyHint on ${t.name}`);
    }
    console.log("  PASS: handshake OK, 16 tools listed, all MCP annotations verified.");

    console.log("[3/3] Testing all 16 offline PDF tools & v1.2.0 regression fixes...");
    const { pdfA, pdfB, bigPdf, piiPdf } = await createSamplePdfs(tmpDir);

    // 1. pdf_inspect (deep privacy detection!)
    const ins = await client.callTool("pdf_inspect", { path: pdfA });
    assert.equal(ins.pageCount, 3);
    assert.equal(ins.hasXmpMetadata, true);
    assert.equal(ins.deepPrivacyFindings.pageMetadataCount, 1);
    assert.ok(ins.deepPrivacyFindings.pieceInfoCount >= 1);
    assert.equal(ins.deepPrivacyFindings.annotationMetadataCount, 1);
    assert.equal(ins.deepPrivacyFindings.imageMetadataCount, 1);
    assert.equal(ins.structure.hasOutlines, true);
    assert.equal(ins.structure.formFieldCount, 1);
    assert.equal(ins.privacyStatus, "metadata_exposed");
    console.log("  PASS 1/16: pdf_inspect caught Info, XMP, page XMP, PieceInfo, annot author & JPEG EXIF.");

    // 2. pdf_strip_metadata (in-place deep scrub + preserves outlines & AcroForm!)
    const cleanPath = path.join(tmpDir, "docA.clean.pdf");
    const stripped = await client.callTool("pdf_strip_metadata", { path: pdfA, output_path: cleanPath });
    assert.equal(stripped.after.privacyStatus, "clean");
    assert.equal(stripped.after.deepPrivacyFindings.pageMetadataCount, 0);
    assert.equal(stripped.after.deepPrivacyFindings.pieceInfoCount, 0);
    assert.equal(stripped.after.deepPrivacyFindings.annotationMetadataCount, 0);
    assert.equal(stripped.after.deepPrivacyFindings.imageMetadataCount, 0);
    assert.equal(stripped.preservedOutlines, true, "Bookmarks/outlines were lost!");
    assert.equal(stripped.preservedFormFields, 1, "AcroForm fields were lost!");
    console.log("  PASS 2/16: pdf_strip_metadata scrubbed deeply in-place & preserved outlines + AcroForm.");

    // 3. pdf_merge
    const mergedPath = path.join(tmpDir, "merged.pdf");
    const merged = await client.callTool("pdf_merge", {
      paths: [pdfA, pdfB],
      page_ranges: ["1-2", "2"],
      output_path: mergedPath,
      strip_metadata: true,
    });
    assert.equal(merged.pageCount, 3);
    assert.equal((await client.callTool("pdf_inspect", { path: mergedPath })).privacyStatus, "clean");
    console.log("  PASS 3/16: pdf_merge combined PDFs + deep metadata scrub.");

    // 4. pdf_split_extract
    const extracted = await client.callTool("pdf_split_extract", {
      path: pdfA,
      pages: "1,3",
      output_path: path.join(tmpDir, "extracted.pdf"),
    });
    assert.deepEqual(extracted.extractedPages, [1, 3]);
    const split = await client.callTool("pdf_split_extract", {
      path: pdfA,
      chunk_size: 2,
      output_dir: path.join(tmpDir, "chunks"),
    });
    assert.equal(split.chunkCount, 2);
    console.log("  PASS 4/16: pdf_split_extract passed extract & chunk modes.");

    // 5. pdf_reorder_rotate
    const rotatedPath = path.join(tmpDir, "rotated.pdf");
    await client.callTool("pdf_reorder_rotate", {
      path: pdfA,
      page_order: [3, 1, 2],
      rotations: { all: 90, 2: 180 },
      output_path: rotatedPath,
    });
    const rotIns = await client.callTool("pdf_inspect", { path: rotatedPath });
    assert.equal(rotIns.pages[0].rotationDeg, 90);
    assert.equal(rotIns.pages[1].rotationDeg, 180);
    console.log("  PASS 5/16: pdf_reorder_rotate passed.");

    // 6. pdf_compress_optimize (real raster JPEG downsampling + preserves outlines/forms!)
    const optLossless = await client.callTool("pdf_compress_optimize", {
      path: pdfA,
      mode: "lossless",
      output_path: path.join(tmpDir, "docA.opt.pdf"),
    });
    assert.equal(optLossless.preservedOutlines, true);
    assert.equal(optLossless.preservedFormFields, 1);

    const optAgg = await client.callTool("pdf_compress_optimize", {
      path: bigPdf,
      mode: "aggressive",
      output_path: path.join(tmpDir, "big.agg.pdf"),
    });
    assert.ok(optAgg.imagesCompressed >= 1, "Expected at least 1 compressed JPEG");
    assert.ok(optAgg.savedPercent > 15, `Expected >15% reduction, got ${optAgg.savedPercent}%`);
    console.log(`  PASS 6/16: pdf_compress_optimize lossless + aggressive (${optAgg.beforeBytes} -> ${optAgg.afterBytes} B, ${optAgg.savedPercent}% saved).`);

    // 7. pdf_watermark (Unicode Turkish + Euro!)
    const wmPath = path.join(tmpDir, "wm-unicode.pdf");
    const wm = await client.callTool("pdf_watermark", {
      path: cleanPath,
      text: "GİZLİ ŞİRKET — ğşıİöüç €100",
      output_path: wmPath,
    });
    assert.equal(wm.unicodeFontUsed, true);
    assert.deepEqual(wm.stampedPages, [1, 2, 3]);
    console.log("  PASS 7/16: pdf_watermark stamped Turkish Unicode + € cleanly.");

    // 8. pdf_page_numbers (Unicode label!)
    const numPath = path.join(tmpDir, "numbered.pdf");
    const num = await client.callTool("pdf_page_numbers", {
      path: wmPath,
      format: "Sayfa {n} / {total}",
      position: "bottom-right",
      output_path: numPath,
    });
    assert.deepEqual(num.stampedPages, [1, 2, 3]);
    const numTxt = await client.callTool("pdf_extract_text", { path: numPath, pages: "2" });
    assert.ok(numTxt.pages[0].text.includes("Sayfa 2 / 3"), `Page number missing in: ${numTxt.pages[0].text}`);
    console.log("  PASS 8/16: pdf_page_numbers stamped & verified.");

    // 9. pdf_extract_text (layout mode!)
    const txt = await client.callTool("pdf_extract_text", { path: cleanPath, layout_mode: "layout" });
    assert.equal(txt.pageCount, 3);
    assert.equal(txt.layoutMode, "layout");
    assert.ok(txt.pages[0].text.includes("ALPHA_1"));
    console.log("  PASS 9/16: pdf_extract_text layout mode verified.");

    // 10. pdf_search
    const srch = await client.callTool("pdf_search", { path: cleanPath, query: "keyword_target_2" });
    assert.equal(srch.matchCount, 1);
    assert.deepEqual(srch.matchedPages, [2]);
    assert.ok(srch.matches[0].snippet.includes("ALPHA_2"));
    console.log("  PASS 10/16: pdf_search located exact page & snippet.");

    // 11. pdf_pii_scan
    const pii = await client.callTool("pdf_pii_scan", { path: piiPdf });
    assert.equal(pii.status, "pii_detected");
    for (const cat of ["email", "iban", "credit_card", "us_ssn", "tr_tckn", "api_key"]) {
      assert.ok(pii.countsByCategory[cat] >= 1, `Missing PII category: ${cat} (got ${JSON.stringify(pii.countsByCategory)})`);
    }
    for (const f of pii.findings) {
      assert.ok(f.maskedPreview.includes("*"), `Unmasked preview for ${f.category}: ${f.maskedPreview}`);
    }
    console.log(`  PASS 11/16: pdf_pii_scan caught all 6 PII categories with masked previews.`);

    // 12. pdf_render_pages (PDFium WASM -> valid PNG!)
    const renderDir = path.join(tmpDir, "rendered");
    const rendered = await client.callTool("pdf_render_pages", {
      path: cleanPath,
      pages: "1-2",
      dpi: 96,
      output_dir: renderDir,
    });
    assert.equal(rendered.renderedCount, 2);
    const pngBytes = fs.readFileSync(rendered.pages[0].path);
    assert.deepEqual(Array.from(pngBytes.subarray(0, 8)), [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.ok(rendered.pages[0].widthPx > 100 && rendered.pages[0].heightPx > 100);
    console.log(`  PASS 12/16: pdf_render_pages generated valid PNGs (${rendered.pages[0].widthPx}x${rendered.pages[0].heightPx}).`);

    // 13. pdf_unlock_protect (AES-256 protect -> inspect encrypted -> read w/ password -> unlock!)
    const protPath = path.join(tmpDir, "docA.protected.pdf");
    const prot = await client.callTool("pdf_unlock_protect", {
      path: cleanPath,
      action: "protect",
      user_password: "secret",
      owner_password: "owner",
      output_path: protPath,
    });
    assert.equal(prot.encryption, "AES-256");
    const encIns = await client.callTool("pdf_inspect", { path: protPath });
    assert.equal(encIns.encrypted, true);
    const encText = await client.callTool("pdf_extract_text", { path: protPath, password: "secret", pages: "1" });
    assert.ok(encText.pages[0].text.includes("ALPHA_1"));
    const unlockedPath = path.join(tmpDir, "docA.unlocked.pdf");
    const unlocked = await client.callTool("pdf_unlock_protect", {
      path: protPath,
      action: "unlock",
      password: "secret",
      output_path: unlockedPath,
    });
    assert.equal(unlocked.encrypted, false);
    assert.equal((await client.callTool("pdf_inspect", { path: unlockedPath })).encrypted, false);
    console.log("  PASS 13/16: pdf_unlock_protect AES-256 roundtrip + password read verified.");

    // 14 & 15. pdf_form_inspect & pdf_form_fill (Unicode Turkish!)
    const formIns = await client.callTool("pdf_form_inspect", { path: cleanPath });
    assert.equal(formIns.fieldCount, 1);
    const filledPath = path.join(tmpDir, "form.unicode.pdf");
    const filled = await client.callTool("pdf_form_fill", {
      path: cleanPath,
      values: { doc_code: "Çağrı Şahin — İstanbul" },
      output_path: filledPath,
    });
    assert.equal(filled.unicodeFontUsed, true);
    const reForm = await client.callTool("pdf_form_inspect", { path: filledPath });
    assert.equal(reForm.fields[0].value, "Çağrı Şahin — İstanbul");
    console.log("  PASS 14-15/16: pdf_form_inspect & Unicode pdf_form_fill verified.");

    // 16. pdf_images_to_pdf (EXIF Orientation 6 swaps 4x2 -> 2x4!)
    const jpeg = require(path.join(ROOT, "lib", "jpeg-js"));
    const raw4x2 = Buffer.alloc(4 * 2 * 4, 120);
    for (let i = 3; i < raw4x2.length; i += 4) raw4x2[i] = 255;
    const baseJpg = jpeg.encode({ data: raw4x2, width: 4, height: 2 }, 90).data;
    const exif6Path = path.join(tmpDir, "rotated-phone.jpg");
    fs.writeFileSync(exif6Path, injectJpegApp1Exif(baseJpg, 6));
    const pngPath = path.join(tmpDir, "tiny.png");
    fs.writeFileSync(pngPath, makeTinyPng(3, 3));

    const imgPdfPath = path.join(tmpDir, "imgs.pdf");
    const imgRes = await client.callTool("pdf_images_to_pdf", {
      image_paths: [exif6Path, pngPath],
      output_path: imgPdfPath,
      page_size: "fit",
      strip_metadata: true,
    });
    assert.equal(imgRes.images[0].orientationFixed, true);
    assert.equal(imgRes.images[0].widthPx, 2, "EXIF orientation 6 should swap width 4 -> 2");
    assert.equal(imgRes.images[0].heightPx, 4, "EXIF orientation 6 should swap height 2 -> 4");
    assert.equal((await client.callTool("pdf_inspect", { path: imgPdfPath })).privacyStatus, "clean");
    console.log("  PASS 16/16: pdf_images_to_pdf EXIF orientation 6 auto-fix + metadata scrub verified.");

    // Overwrite protection check
    const owErr = await client.request("tools/call", {
      name: "pdf_strip_metadata",
      arguments: { path: pdfA, output_path: cleanPath },
    });
    assert.equal(owErr.isError, true);
    assert.match(owErr.content[0].text, /already exists/i);
    console.log("  PASS extra: overwrite protection verified.");

    await client.close();
    assert.equal(
      client.badStdoutLines.length,
      0,
      `Non-JSON lines polluted MCP stdout: ${JSON.stringify(client.badStdoutLines)}`
    );
    console.log(`\nALL 16 TOOLS + ALL v1.2.0 REGRESSION TESTS PASSED on Node ${process.version}! Zero stdout pollution.`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

validatePluginStructure();
await runMcpTests();

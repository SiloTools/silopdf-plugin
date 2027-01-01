/**
 * End-to-end validation & stdio MCP test suite for silopdf-plugin.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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

function validatePluginStructure() {
  console.log("[1/3] Validating plugin.json, mcp_config.json, SKILL.md, logo, and static safety...");

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "plugin.json"), "utf8"));
  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_MANIFEST_KEYS.has(key), `Unknown top-level field in plugin.json: ${key}`);
  }
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "name must be lowercase kebab-case");
  assert.ok(
    !/^(antigravity|gemini|claude|cursor)/i.test(manifest.name),
    "name must not start with restricted platform name"
  );
  assert.ok(manifest.version && /^\d+\.\d+\.\d+$/.test(manifest.version), "valid semver version required");
  assert.ok(manifest.displayName && manifest.description, "displayName and description required");
  assert.ok(
    Array.isArray(manifest.suggestedPrompts) &&
      manifest.suggestedPrompts.length >= 1 &&
      manifest.suggestedPrompts.length <= 3,
    "suggestedPrompts must contain 1-3 items"
  );
  for (const p of manifest.suggestedPrompts) {
    assert.ok(typeof p === "string" && p.trim().length > 0, "empty suggestedPrompt");
  }

  const logoPath = path.join(ROOT, manifest.logo);
  assert.ok(fs.existsSync(logoPath), `Missing logo file: ${logoPath}`);
  assert.match(manifest.logo, /\.(svg|png|jpg|jpeg|webp)$/i, "logo must use supported image extension");
  const logoSvg = fs.readFileSync(logoPath, "utf8");
  assert.ok(logoSvg.includes('viewBox="0 0 128 128"'), "SVG logo should be square 128x128");

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "mcp_config.json"), "utf8"));
  assert.ok(mcpCfg.mcpServers?.local?.command === "node", "mcp_config.json must launch node");
  assert.ok(!mcpCfg.mcpServers.local.variables, "local offline plugin should have no required variables");

  const skillPath = path.join(ROOT, "skills", "silopdf", "SKILL.md");
  const skillText = fs.readFileSync(skillPath, "utf8");
  const fm = /^---\n([\s\S]*?)\n---/.exec(skillText);
  assert.ok(fm, "SKILL.md must have YAML frontmatter");
  assert.match(fm[1], /^name:\s*silopdf\s*$/m, "SKILL.md frontmatter name must match folder name 'silopdf'");
  assert.match(fm[1], /^description:/m, "SKILL.md frontmatter must have description");

  const serverPath = path.join(ROOT, "scripts", "silopdf-mcp.mjs");
  const stat = fs.statSync(serverPath);
  assert.ok((stat.mode & 0o111) !== 0, "scripts/silopdf-mcp.mjs must be executable (chmod 755)");

  const serverSrc = fs.readFileSync(serverPath, "utf8");
  const forbiddenImports = [
    "node:http",
    "node:https",
    "node:net",
    "node:tls",
    "node:dgram",
    "node:dns",
    "node:child_process",
    "fetch(",
  ];
  for (const token of forbiddenImports) {
    assert.ok(!serverSrc.includes(token), `Forbidden network/subprocess token found: ${token}`);
  }

  for (const f of ["README.md", "LICENSE", "THIRD-PARTY-LICENSES.txt"]) {
    assert.ok(fs.existsSync(path.join(ROOT, f)), `Missing required doc/license file: ${f}`);
  }
  for (const f of ["pdf-lib.min.js", "pdf.min.mjs", "pdf.worker.min.mjs"]) {
    assert.ok(fs.existsSync(path.join(ROOT, "lib", f)), `Missing bundled lib: ${f}`);
  }

  console.log("  PASS: plugin structure, manifest schema, SKILL.md, logo, and zero-network check.");
}

async function createSamplePdfs(tmpDir) {
  const { PDFDocument, StandardFonts, PDFName } = require(path.join(ROOT, "lib", "pdf-lib.min.js"));

  // PDF A: 3 pages + full Info metadata + fake XMP stream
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
  const font = await docA.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 3; i++) {
    const page = docA.addPage([595.28, 841.89]);
    page.drawText(`SiloPDF Test Document A - Page ${i}`, { x: 60, y: 760, size: 18, font });
    page.drawText(`Body marker ALPHA_${i}`, { x: 60, y: 700, size: 12, font });
  }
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

  return { pdfA, pdfB };
}

class McpClient {
  constructor(scriptPath) {
    this.proc = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = "";
    this.badStdoutLines = [];
    this.stderrText = "";

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let idx;
      while ((idx = this.stdoutBuf.indexOf("\n")) !== -1) {
        const line = this.stdoutBuf.slice(0, idx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          this.badStdoutLines.push(line);
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });

    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      this.stderrText += chunk;
    });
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
    assert.equal(res.isError, false, `Tool ${name} returned error: ${res.content?.[0]?.text}`);
    return JSON.parse(res.content[0].text);
  }

  async close() {
    this.proc.stdin.end();
    await new Promise((resolve) => this.proc.on("close", resolve));
  }
}

async function runMcpTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "silopdf-plugin-test-"));
  const serverPath = path.join(ROOT, "scripts", "silopdf-mcp.mjs");
  const client = new McpClient(serverPath);

  try {
    console.log("[2/3] Testing MCP stdio handshake & tool list...");
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-harness", version: "1.0.0" },
    });
    assert.equal(init.serverInfo.name, "silopdf-local");
    client.notify("notifications/initialized");

    const ping = await client.request("ping");
    assert.deepEqual(ping, {});

    const toolList = await client.request("tools/list");
    assert.equal(toolList.tools.length, 11, `Expected 11 tools, got ${toolList.tools.length}`);
    console.log(`  PASS: initialized (${init.protocolVersion}), ping OK, ${toolList.tools.length} tools listed.`);

    console.log("[3/3] Testing all 11 offline PDF tools end-to-end...");
    const { pdfA, pdfB } = await createSamplePdfs(tmpDir);

    // 1. pdf_inspect
    const inspected = await client.callTool("pdf_inspect", { path: pdfA });
    assert.equal(inspected.pageCount, 3);
    assert.equal(inspected.metadata.author, "Alice Example");
    assert.equal(inspected.metadata.title, "Confidential Q4 Report");
    assert.equal(inspected.hasXmpMetadata, true);
    assert.equal(inspected.privacyStatus, "metadata_exposed");
    console.log("  PASS 1/11: pdf_inspect detected exposed metadata + XMP.");

    // 2. pdf_strip_metadata
    const cleanPath = path.join(tmpDir, "docA.clean.pdf");
    const stripped = await client.callTool("pdf_strip_metadata", { path: pdfA, output_path: cleanPath });
    assert.equal(stripped.after.privacyStatus, "clean");
    assert.equal(stripped.after.hasXmpMetadata, false);
    assert.equal(stripped.after.metadata.author, null);
    assert.equal(stripped.after.metadata.producer, null);
    assert.equal(stripped.after.pageCount, 3);
    const reInspect = await client.callTool("pdf_inspect", { path: cleanPath });
    assert.equal(reInspect.privacyStatus, "clean");
    console.log("  PASS 2/11: pdf_strip_metadata cleared Info + XMP + Producer (verified clean).");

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
    console.log("  PASS 3/11: pdf_merge combined 2 PDFs with page_ranges + strip_metadata.");

    // 4. pdf_split_extract (both extract and chunk modes)
    const extractedPath = path.join(tmpDir, "extracted.pdf");
    const extracted = await client.callTool("pdf_split_extract", {
      path: pdfA,
      pages: "1,3",
      output_path: extractedPath,
    });
    assert.deepEqual(extracted.extractedPages, [1, 3]);
    const splitDir = path.join(tmpDir, "chunks");
    const split = await client.callTool("pdf_split_extract", {
      path: pdfA,
      chunk_size: 2,
      output_dir: splitDir,
    });
    assert.equal(split.chunkCount, 2);
    assert.equal(split.outputs[0].pageCount, 2);
    assert.equal(split.outputs[1].pageCount, 1);
    console.log("  PASS 4/11: pdf_split_extract passed both extract and chunk split modes.");

    // 5. pdf_reorder_rotate
    const rotatedPath = path.join(tmpDir, "rotated.pdf");
    const rotated = await client.callTool("pdf_reorder_rotate", {
      path: pdfA,
      page_order: [3, 1, 2],
      rotations: { all: 90, 2: 180 },
      output_path: rotatedPath,
    });
    assert.deepEqual(rotated.pageOrder, [3, 1, 2]);
    const rotInspect = await client.callTool("pdf_inspect", { path: rotatedPath });
    assert.equal(rotInspect.pages[0].rotationDeg, 90);
    assert.equal(rotInspect.pages[1].rotationDeg, 180);
    assert.equal(rotInspect.pages[2].rotationDeg, 90);
    console.log("  PASS 5/11: pdf_reorder_rotate reordered and rotated pages accurately.");

    // 6. pdf_compress_optimize
    const optPath = path.join(tmpDir, "optimized.pdf");
    const opt = await client.callTool("pdf_compress_optimize", {
      path: pdfA,
      output_path: optPath,
      strip_metadata: true,
    });
    assert.ok(opt.afterBytes > 0);
    assert.equal(opt.pageCount, 3);
    console.log(`  PASS 6/11: pdf_compress_optimize (${opt.beforeBytes} -> ${opt.afterBytes} bytes, ${opt.savedPercent}%).`);

    // 7. pdf_watermark
    const wmPath = path.join(tmpDir, "watermarked.pdf");
    const wm = await client.callTool("pdf_watermark", {
      path: cleanPath,
      text: "CONFIDENTIAL SILO",
      position: "diagonal",
      opacity: 0.25,
      color_hex: "#DC2626",
      output_path: wmPath,
    });
    assert.deepEqual(wm.stampedPages, [1, 2, 3]);
    console.log("  PASS 7/11: pdf_watermark stamped all 3 pages.");

    // 8. pdf_extract_text (verify original text + watermark text)
    const textRes = await client.callTool("pdf_extract_text", { path: wmPath });
    assert.equal(textRes.pageCount, 3);
    assert.ok(textRes.pages[0].text.includes("ALPHA_1"), "Missing original body marker ALPHA_1");
    assert.ok(
      textRes.pages[0].text.includes("CONFIDENTIAL SILO"),
      `Missing watermark text in extracted text: ${textRes.pages[0].text}`
    );
    console.log("  PASS 8/11: pdf_extract_text extracted body + watermark cleanly.");

    // 9. pdf_form_inspect (both non-form and multi-field AcroForm)
    const noForm = await client.callTool("pdf_form_inspect", { path: pdfA });
    assert.equal(noForm.hasForm, false);
    assert.equal(noForm.fieldCount, 0);

    const { PDFDocument: FormPDFDoc } = require(path.join(ROOT, "lib", "pdf-lib.min.js"));
    const formDoc = await FormPDFDoc.create();
    const fPage = formDoc.addPage([595.28, 841.89]);
    const form = formDoc.getForm();
    const tf = form.createTextField("full_name");
    tf.setText("Initial");
    tf.addToPage(fPage, { x: 50, y: 720, width: 220, height: 28 });
    const cb = form.createCheckBox("agree_terms");
    cb.addToPage(fPage, { x: 50, y: 670, width: 18, height: 18 });
    const dd = form.createDropdown("plan");
    dd.addOptions(["Free", "Pro", "Team"]);
    dd.select("Free");
    dd.addToPage(fPage, { x: 50, y: 610, width: 180, height: 28 });
    const rg = form.createRadioGroup("format");
    rg.addOptionToPage("A4", fPage, { x: 50, y: 560, width: 18, height: 18 });
    rg.addOptionToPage("Letter", fPage, { x: 110, y: 560, width: 18, height: 18 });
    rg.select("A4");
    const formPath = path.join(tmpDir, "form.pdf");
    fs.writeFileSync(formPath, Buffer.from(await formDoc.save()));

    const formInfo = await client.callTool("pdf_form_inspect", { path: formPath });
    assert.equal(formInfo.hasForm, true);
    assert.equal(formInfo.fieldCount, 4);
    assert.equal(formInfo.fields.find((f) => f.name === "full_name").type, "text");
    assert.equal(formInfo.fields.find((f) => f.name === "agree_terms").value, false);
    assert.deepEqual(formInfo.fields.find((f) => f.name === "plan").options, ["Free", "Pro", "Team"]);
    assert.equal(formInfo.fields.find((f) => f.name === "format").value, "A4");
    console.log("  PASS 9/11: pdf_form_inspect detected non-form and 4 AcroForm field types.");

    // 10. pdf_form_fill (unflattened verify + flattened verify + unknown field guard)
    const filledPath = path.join(tmpDir, "form.filled.pdf");
    const fillRes = await client.callTool("pdf_form_fill", {
      path: formPath,
      values: {
        full_name: "Ada Lovelace",
        agree_terms: true,
        plan: "Pro",
        format: "Letter",
      },
      output_path: filledPath,
      strip_metadata: true,
    });
    assert.equal(fillRes.filledCount, 4);
    assert.equal(fillRes.flattened, false);
    const filledInfo = await client.callTool("pdf_form_inspect", { path: filledPath });
    assert.equal(filledInfo.fields.find((f) => f.name === "full_name").value, "Ada Lovelace");
    assert.equal(filledInfo.fields.find((f) => f.name === "agree_terms").value, true);
    assert.equal(filledInfo.fields.find((f) => f.name === "plan").value, "Pro");
    assert.equal(filledInfo.fields.find((f) => f.name === "format").value, "Letter");
    assert.equal((await client.callTool("pdf_inspect", { path: filledPath })).privacyStatus, "clean");

    const flatPath = path.join(tmpDir, "form.flat.pdf");
    const flatRes = await client.callTool("pdf_form_fill", {
      path: formPath,
      values: { full_name: "Locked User" },
      flatten: true,
      output_path: flatPath,
    });
    assert.equal(flatRes.flattened, true);
    const flatInfo = await client.callTool("pdf_form_inspect", { path: flatPath });
    assert.equal(flatInfo.fieldCount, 0);

    const badFieldErr = await client.request("tools/call", {
      name: "pdf_form_fill",
      arguments: { path: formPath, values: { nonexistent_field: "x" }, output_path: path.join(tmpDir, "badf.pdf") },
    });
    assert.equal(badFieldErr.isError, true);
    assert.match(badFieldErr.content[0].text, /Unknown form field/i);
    console.log("  PASS 10/11: pdf_form_fill verified editable, flattened, strip_metadata & unknown field guard.");

    // 11. pdf_images_to_pdf (real PNG + JPEG + fit & a4 + bad magic guard)
    const zlib = await import("node:zlib");
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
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
    // 2x2 solid red PNG
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(2, 0);
    ihdr.writeUInt32BE(2, 4);
    ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    const rawScan = Buffer.from([0, 220, 38, 38, 220, 38, 38, 0, 59, 130, 246, 59, 130, 246]);
    const tinyPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk("IHDR", ihdr),
      pngChunk("IDAT", zlib.deflateSync(rawScan)),
      pngChunk("IEND", Buffer.alloc(0)),
    ]);
    const pngPath = path.join(tmpDir, "sample.png");
    fs.writeFileSync(pngPath, tinyPng);

    // Generate a 100% genuine baseline JPEG from tinyPng (or valid minimal JPEG fallback)
    const jpgPath = path.join(tmpDir, "sample.jpg");
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("sips", ["-s", "format", "jpeg", pngPath, "--out", jpgPath], { stdio: "ignore" });
    } catch {
      // Genuine 1x1 white JPEG (SOI + APP0 + DQT + SOF0 + DHT + SOS + data + EOI)
      fs.writeFileSync(
        jpgPath,
        Buffer.from(
          "ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc40014000100000000000000000000000000000009ffc40014100100000000000000000000000000000000ffda0008010100003f00d2cf20ffd9",
          "hex"
        )
      );
    }

    const imgFitPath = path.join(tmpDir, "images-fit.pdf");
    const imgFit = await client.callTool("pdf_images_to_pdf", {
      image_paths: [pngPath, jpgPath],
      output_path: imgFitPath,
      page_size: "fit",
      strip_metadata: true,
    });
    assert.equal(imgFit.pageCount, 2);
    assert.equal(imgFit.images[0].format, "png");
    assert.equal(imgFit.images[1].format, "jpeg");
    const fitInspect = await client.callTool("pdf_inspect", { path: imgFitPath });
    assert.equal(fitInspect.pages[0].widthPt, 2);
    assert.equal(fitInspect.pages[0].heightPt, 2);
    assert.equal(fitInspect.privacyStatus, "clean");

    const imgA4Path = path.join(tmpDir, "images-a4.pdf");
    const imgA4 = await client.callTool("pdf_images_to_pdf", {
      image_paths: [pngPath],
      output_path: imgA4Path,
      page_size: "a4",
      margin_pt: 24,
    });
    assert.equal(imgA4.pageCount, 1);
    const a4Inspect = await client.callTool("pdf_inspect", { path: imgA4Path });
    assert.equal(Math.round(a4Inspect.pages[0].widthPt), 595);
    assert.equal(Math.round(a4Inspect.pages[0].heightPt), 842);

    const badImgPath = path.join(tmpDir, "not-image.txt");
    fs.writeFileSync(badImgPath, "hello world");
    const badImgErr = await client.request("tools/call", {
      name: "pdf_images_to_pdf",
      arguments: { image_paths: [badImgPath], output_path: path.join(tmpDir, "bad-img.pdf") },
    });
    assert.equal(badImgErr.isError, true);
    assert.match(badImgErr.content[0].text, /Unsupported image format/i);
    console.log("  PASS 11/11: pdf_images_to_pdf verified PNG+JPEG fit, A4, strip_metadata & bad-format guard.");

    // Also verify overwrite safeguard works
    const errRes = await client.request("tools/call", {
      name: "pdf_strip_metadata",
      arguments: { path: pdfA, output_path: cleanPath },
    });
    assert.equal(errRes.isError, true, "Should refuse overwrite when overwrite is not true");
    assert.match(errRes.content[0].text, /already exists/i);
    console.log("  PASS extra 1/5: overwrite protection rejected existing output path.");

    // Polish test 1: compression honesty note on already-optimized PDF
    const optPath2 = path.join(tmpDir, "optimized2.pdf");
    const opt2 = await client.callTool("pdf_compress_optimize", {
      path: optPath,
      output_path: optPath2,
    });
    assert.ok(opt2.savedPercent < 5, `Expected <5% savings on second optimize pass, got ${opt2.savedPercent}%`);
    assert.match(opt2.note, /does not downsample images/i);
    console.log("  PASS extra 2/5: pdf_compress_optimize diagnostic note verified.");

    // Polish test 2: likelyScanned detection on blank/vector-only PDF vs text PDF
    const { PDFDocument } = require(path.join(ROOT, "lib", "pdf-lib.min.js"));
    const scanDoc = await PDFDocument.create();
    scanDoc.addPage([595.28, 841.89]);
    const scanPath = path.join(tmpDir, "scan.pdf");
    fs.writeFileSync(scanPath, Buffer.from(await scanDoc.save()));
    const scanText = await client.callTool("pdf_extract_text", { path: scanPath });
    assert.equal(scanText.likelyScanned, true);
    assert.match(scanText.hint, /read_file/i);
    assert.equal(textRes.likelyScanned, false);
    console.log("  PASS extra 3/5: pdf_extract_text likelyScanned detection verified.");

    // Polish test 3: watermark WinAnsi guard rejects unsupported Unicode cleanly
    const wmErr = await client.request("tools/call", {
      name: "pdf_watermark",
      arguments: { path: cleanPath, text: "GİZLİ ŞİRKET 🔒", output_path: path.join(tmpDir, "wm-bad.pdf") },
    });
    assert.equal(wmErr.isError, true, "Should reject non-WinAnsi watermark characters cleanly");
    assert.match(wmErr.content[0].text, /WinAnsi/i);
    console.log("  PASS extra 4/5: pdf_watermark WinAnsi Unicode guard verified.");

    // Hardening test: watermark rejects invalid numeric font_size cleanly
    const wmSizeErr = await client.request("tools/call", {
      name: "pdf_watermark",
      arguments: { path: cleanPath, text: "DRAFT", font_size: -5, output_path: path.join(tmpDir, "wm-size-bad.pdf") },
    });
    assert.equal(wmSizeErr.isError, true, "Should reject negative font_size");
    assert.match(wmSizeErr.content[0].text, /font_size/i);
    console.log("  PASS extra 5/5: pdf_watermark font_size validation verified.");

    await client.close();
    assert.equal(
      client.badStdoutLines.length,
      0,
      `Non-JSON lines polluted MCP stdout: ${JSON.stringify(client.badStdoutLines)}`
    );
    console.log("\nALL TESTS PASSED! Zero non-JSON stdout pollution.");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

validatePluginStructure();
await runMcpTests();

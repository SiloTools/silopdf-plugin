# SiloPDF for Antigravity

![SiloPDF for Antigravity](assets/cover.png)

**100% offline local PDF toolkit (v1.2.0 · 16 MCP tools)** — deep metadata & EXIF scrubbing (preserving bookmarks and AcroForms), real raster compression, offline PDF-to-PNG rendering, keyword search, PII leak scanning, Unicode watermarks/forms/page numbers, AES-256 unlock/protect, merge, split, and EXIF-aware images-to-PDF. **Zero cloud uploads. Zero API keys. Zero external `npm install` dependencies.**

Built by [SiloTools](https://silotools.github.io/).

---

## Install

### From GitHub (via Antigravity CLI)

```bash
agy plugin install https://github.com/SiloTools/silopdf-plugin
```

### Local checkout

```bash
agy plugin validate --strict ./silopdf-plugin
agy plugin install ./silopdf-plugin
```

---

## What's New in v1.2.0

- **Deep Privacy Scrubbing & Zero Silent Data Loss:** `pdf_strip_metadata` and `pdf_compress_optimize` now modify PDFs **in-place** (preserving bookmarks/outlines, AcroForms, internal links, accessibility tags, and attachments) and deeply inspect/remove catalog XMP, page-level XMP, `/PieceInfo`, non-Widget annotation authors/dates, and **embedded JPEG EXIF/XMP/IPTC/COM** segments for an honest `privacyStatus`.
- **Offline PDF → PNG (`pdf_render_pages`):** Powered by bundled **PDFium WASM** (max 20 pages/call, 72–300 DPI) so multimodal agents can actually read scanned PDFs, charts, and diagrams.
- **Real Raster Compression:** `pdf_compress_optimize` adds `balanced` (`<=1600px, q=75`) and `aggressive` (`<=1200px, q=55`) JPEG downsampling alongside `lossless`.
- **Offline Unlock & AES-256 Protect (`pdf_unlock_protect`):** Powered by bundled **QPDF WASM** — handles owner-password-locked PDFs automatically and password-protected PDFs when `password` is provided.
- **Full Unicode Support:** Bundled `@pdf-lib/fontkit` + `DejaVu Sans` subset supports Turkish (`ğşüöçıİ`), Cyrillic, Greek, Latin-Ext, and symbols (`€`) in watermarks, page numbers, and AcroForm fills.
- **Token-Saving Search & PII Scan:** `pdf_search` finds exact pages/snippets before full extraction; `pdf_pii_scan` detects emails, MOD-97 IBANs, Luhn credit cards, US SSNs, checksum-validated Turkish TCKNs, and API keys (masked previews only).
- **Layout-Aware Text & EXIF Photo Fix:** `pdf_extract_text` reconstructs multi-column/table lines by X/Y coordinates; `pdf_images_to_pdf` auto-rotates sideways phone JPEGs (EXIF orientations 2–8).
- **MCP Tool Annotations & Memory Guards:** All 16 tools declare `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint: false`. Input caps lowered to 100 MB (150 MB merge) to prevent local V8 OOM spikes.

---

## Bundled Local MCP Tools (`silopdf_local` — 16 Tools)

| Tool | Access | What it does |
| --- | --- | --- |
| `pdf_inspect` | Read-only | Deep metadata, page XMP, `/PieceInfo`, annotation authors, embedded JPEG EXIF, structure summary, and honest `privacyStatus`. |
| `pdf_strip_metadata` | Write | In-place deep scrub preserving bookmarks, AcroForms, links, tags & attachments; re-inspects to verify `clean`. |
| `pdf_pii_scan` | Read-only | Scans body text for emails, IBANs, cards, SSNs, Turkish TCKNs & API keys (returns masked previews only). |
| `pdf_search` | Read-only | Keyword or regex search across pages returning exact page numbers and context snippets. |
| `pdf_extract_text` | Read-only | Coordinate-sorted layout-aware text extraction (`layout` or `raw`) with `likelyScanned` hint. |
| `pdf_render_pages` | Write | Renders target PDF pages to PNG offline via bundled PDFium WASM (72–300 DPI, max 20 pages/call). |
| `pdf_unlock_protect` | Write | Decrypts owner-locked or password-protected PDFs, or encrypts with AES-256 via bundled QPDF WASM. |
| `pdf_merge` | Write | Merges 2+ PDFs with optional per-file page ranges, password unlock & deep metadata scrub. |
| `pdf_split_extract` | Write | Extracts selected pages (`"1-3,7"`) or splits into fixed-size chunk PDFs. |
| `pdf_reorder_rotate` | Write | Reorders/drops pages and rotates by `90`, `180`, or `270` degrees. |
| `pdf_compress_optimize` | Write | In-place optimization: `lossless`, `balanced` (`<=1600px, q=75`), or `aggressive` (`<=1200px, q=55`). |
| `pdf_watermark` | Write | Diagonal or footer text watermark with automatic Unicode font embedding. |
| `pdf_page_numbers` | Write | Customizable page numbering (`"{n} / {total}"`) with full Unicode support. |
| `pdf_form_inspect` | Read-only | Lists AcroForm fields, types, current values, allowed options, and flags. |
| `pdf_form_fill` | Write | Fills AcroForm fields with Unicode font support, optional flattening & deep metadata scrub. |
| `pdf_images_to_pdf` | Write | Combines PNG/JPEG images into PDF with automatic EXIF orientation fix (2–8) and optional metadata scrub. |

---

## Privacy & Safety Guarantees

- **100% Local:** Zero HTTP/HTTPS requests, zero telemetry, zero API keys, zero subprocesses.
- **No Silent Overwrites:** Existing files are never overwritten unless `overwrite: true` is explicitly passed.
- **Safe Memory Bounds:** 100 MB per-file cap (150 MB combined merge cap).
- **Open-Source Licenses:** MIT licensed. All bundled libraries (`pdf-lib`, `PDF.js`, `@pdf-lib/fontkit`, `DejaVu Sans`, `jpeg-js`, `qpdf-wasm`, `@hyzyla/pdfium`) are documented in `THIRD-PARTY-LICENSES.txt`.

---

## More from SiloTools

- Hub: https://silotools.github.io/
- Source & Issues: https://github.com/SiloTools/silopdf-plugin

# SiloPDF for Antigravity

![SiloPDF for Antigravity](assets/cover.png)

**100% offline local PDF toolkit** — inspect, strip hidden metadata, merge, split, fill AcroForm PDFs, convert PNG/JPEG images to PDF, reorder, rotate, watermark, optimize, and extract text from PDF files directly on your machine. **Zero cloud uploads. Zero API keys. Zero external `npm install` dependencies.**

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

## Bundled Local MCP Tools (`silopdf_local`)

All processing runs in a self-contained Node.js `stdio` MCP server using bundled `pdf-lib` and `PDF.js` libraries — no network calls, no shell subprocesses, and no third-party servers.

| Tool | What it does |
| --- | --- |
| `pdf_inspect` | Reports file size, page count, dimensions (pt & mm), rotation, encryption status, Info metadata fields, XMP `/Metadata` presence, and `privacyStatus` (`clean` vs `metadata_exposed`). |
| `pdf_strip_metadata` | Removes Title, Author, Subject, Keywords, Creator, Producer, dates, trailer `/Info`, and catalog XMP `/Metadata` stream; re-inspects output to confirm clean. |
| `pdf_merge` | Combines 2 or more PDFs in order with optional per-file 1-based page ranges (`"1-3,5"`) and optional metadata stripping. |
| `pdf_split_extract` | Extracts selected pages into one PDF (`pages: "1-3,7"`) or splits into equal-size chunks (`chunk_size: 2`). |
| `pdf_reorder_rotate` | Reorders/filters pages (1-based indices) and rotates individual pages or `"all"` by `90`, `180`, or `270` degrees. |
| `pdf_compress_optimize` | Lossless structural optimization only (rebuilds the PDF to remove orphaned objects & incremental-save bloat using object streams; does **not** lossily downsample embedded raster images). Reports exact byte savings honestly with diagnostics when `<5%`. |
| `pdf_watermark` | Stamps a diagonal center or bottom-center footer text watermark across all or selected pages with configurable opacity, size, angle, and hex color. Supports standard WinAnsi (ASCII/Latin-1) characters with clear validation. |
| `pdf_extract_text` | Extracts page-by-page text locally using bundled `PDF.js` (with `isEvalSupported: false`, no system font fetching, and configurable `max_chars`). Returns `likelyScanned: true` with a hint to fall back to `read_file` page images for scanned PDFs. |
| `pdf_form_inspect` | Inspects interactive AcroForm fields (text, checkbox, dropdown, option list, radio group, button, signature), returning names, current values, allowed options, and required/readOnly flags. |
| `pdf_form_fill` | Fills interactive AcroForm fields offline with validation (WinAnsi checks, allowed-option checks), optional `flatten: true`, and optional metadata stripping. |
| `pdf_images_to_pdf` | Converts one or more local PNG/JPEG images (magic-byte validated) into a PDF offline with `fit`, `a4`, or `letter` page sizing, auto-orientation, and optional margins. |

---

## Privacy & Safety Guarantees

- **100% Local:** No HTTP/HTTPS requests, no telemetry, no API keys, no external accounts.
- **No Silent Overwrites:** Existing files are never overwritten unless `overwrite: true` is explicitly passed. Output defaults to safe sibling names (e.g. `report.clean.pdf`, `report.optimized.pdf`).
- **Max Input Guard:** Refuses inputs over 200 MB to protect local memory.
- **Open-Source Licenses:** MIT licensed. Bundled libraries (`pdf-lib`, `tslib`, `PDF.js`) are documented in `THIRD-PARTY-LICENSES.txt`.

---

## Suggested Prompts

- *"Inspect metadata and hidden properties of a local PDF file"*
- *"Fill out a local PDF form and save a flattened copy offline"*
- *"Combine local PNG or JPEG images into a single PDF without cloud uploads"*

---

## More from SiloTools

- Hub: https://silotools.github.io/
- Source & Issues: https://github.com/SiloTools/silopdf-plugin

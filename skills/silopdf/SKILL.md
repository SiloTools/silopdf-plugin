---
name: silopdf
description: >-
  100% offline local PDF processing via the bundled silopdf_local MCP server
  (16 tools). Use whenever the user wants to deeply inspect or scrub hidden
  metadata/EXIF/annotations, scan PDF text for PII leaks, search keywords,
  extract layout-aware text, render PDF pages to PNG, compress PDFs (lossless
  or raster JPEG downsampling), unlock/protect encrypted PDFs, merge, split,
  reorder, rotate, watermark, add page numbers, fill Unicode AcroForm PDFs, or
  convert PNG/JPEG images to PDF without uploading anything to the cloud.
---

# SiloPDF v1.2.0 (100% Offline Local PDF Toolkit)

Use the bundled `silopdf_local` MCP tools for all local PDF tasks. Everything runs locally on the user's machine with zero cloud uploads, zero API keys, and zero external `npm install` dependencies.

## Tool Routing (16 Tools)

| User task | MCP tool |
| --- | --- |
| Deep audit of pages, structure, Info/XMP, page XMP, PieceInfo, annotation authors & JPEG EXIF | `pdf_inspect` |
| Deep in-place metadata & EXIF scrub (preserves bookmarks, forms, links, tags, attachments) | `pdf_strip_metadata` |
| Scan PDF body text for emails, IBANs, cards, SSNs, Turkish TCKN & API keys (masked previews) | `pdf_pii_scan` |
| Search keywords/regex and locate exact pages before extracting text | `pdf_search` |
| Extract text page by page (coordinate-sorted `layout` mode or `raw`) | `pdf_extract_text` |
| Render PDF pages to PNG offline via bundled PDFium WASM (max 20/call) | `pdf_render_pages` |
| Unlock owner-locked / password-protected PDFs or encrypt with AES-256 (QPDF WASM) | `pdf_unlock_protect` |
| Combine 2+ PDFs (with optional per-file page ranges & deep metadata scrub) | `pdf_merge` |
| Extract specific pages (`"1-3,7"`) or split into fixed chunks (`chunk_size`) | `pdf_split_extract` |
| Reorder, drop, or rotate pages (`90`, `180`, `270`) | `pdf_reorder_rotate` |
| Compress in-place: `lossless`, `balanced` (<=1600px, q=75), or `aggressive` (<=1200px, q=55) | `pdf_compress_optimize` |
| Add diagonal or footer watermark (full Unicode via DejaVu Sans subset) | `pdf_watermark` |
| Add customizable page numbers (`"{n} / {total}"`, full Unicode) | `pdf_page_numbers` |
| Inspect interactive AcroForm fields, types, values & options | `pdf_form_inspect` |
| Fill AcroForm fields (full Unicode, optional flatten & deep metadata scrub) | `pdf_form_fill` |
| Convert PNG/JPEG images to PDF (auto-fixes phone EXIF orientation 2-8) | `pdf_images_to_pdf` |

## Workflow & Safety Rules

1. **Never overwrite originals silently.** Leave `overwrite` omitted or `false` unless the user explicitly asks to replace an existing file.
2. **Save context tokens on long PDFs.** Call `pdf_search` first to locate exact pages, then call `pdf_extract_text` with `pages` instead of dumping 50k chars of irrelevant pages.
3. **Handle scanned/visual PDFs directly.** If `pdf_extract_text` returns `likelyScanned: true`, call `pdf_render_pages` (e.g., `dpi: 150`, target pages) and visually inspect the output PNGs with `read_file`.
4. **Verify deep privacy claims.** After `pdf_strip_metadata`, confirm `after.privacyStatus === "clean"` and report `scrubStats` plus preserved structure (`preservedOutlines`, `preservedFormFields`). If sharing sensitive docs, suggest running `pdf_pii_scan` as well to catch body-text leaks.
5. **Be honest about compression modes.** `lossless` preserves embedded images untouched; use `balanced` or `aggressive` when the user wants genuine size reduction on image-heavy/scanned PDFs, and report exact byte/percent savings.
6. **Password-protected PDFs.** Owner-password-locked PDFs unlock automatically via bundled QPDF WASM. For user-password-protected PDFs, pass the user's `password` argument (never attempt brute-force guessing).
7. **Zero network guarantee.** Never upload the user's PDF to an external service or web API when fulfilling a SiloPDF request.
8. **Input & memory guardrails.** Single files are capped at 100 MB (150 MB combined merge cap) to prevent local V8 memory exhaustion; advise splitting larger PDFs first.
9. **Form filling & images-to-PDF.** Always inspect unknown forms with `pdf_form_inspect` before calling `pdf_form_fill`. Full Unicode (Turkish, Cyrillic, Greek, Latin-Ext, symbols) is supported automatically via bundled DejaVu Sans subset. `pdf_images_to_pdf` fixes sideways phone JPEG EXIF orientations (2–8) automatically.

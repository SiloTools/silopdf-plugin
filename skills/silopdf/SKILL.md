---
name: silopdf
description: >-
  100% offline local PDF processing via the bundled silopdf_local MCP server.
  Use whenever the user wants to inspect PDF metadata, strip hidden Info/XMP
  metadata for privacy, merge, split, extract pages or text, fill AcroForm PDF
  forms, convert PNG/JPEG images to PDF, reorder, rotate, watermark, or
  losslessly optimize local PDF files without uploading anything to the cloud.
---

# SiloPDF (100% Offline Local PDF Toolkit)

Use the bundled `silopdf_local` MCP tools for all local PDF tasks. Everything runs locally on the user's machine with zero cloud uploads and zero API keys.

## Tool Routing

| User task | MCP tool |
| --- | --- |
| Check pages, dimensions, hidden metadata, XMP, or privacy status | `pdf_inspect` |
| Remove Author/Title/Creator/Producer/dates and XMP `/Metadata` | `pdf_strip_metadata` |
| Combine 2+ PDFs (optionally with per-file page ranges) | `pdf_merge` |
| Extract specific pages (`"1-3,7"`) or split into fixed chunks (`chunk_size`) | `pdf_split_extract` |
| Reorder, drop, or rotate pages (`90`, `180`, `270`) | `pdf_reorder_rotate` |
| Losslessly shrink/clean incremental bloat & orphaned objects | `pdf_compress_optimize` |
| Add diagonal or footer text watermark | `pdf_watermark` |
| Extract text page by page from a local PDF | `pdf_extract_text` |
| Inspect interactive AcroForm fields, types, values & options | `pdf_form_inspect` |
| Fill AcroForm fields (text, checkbox, dropdown, option list, radio) | `pdf_form_fill` |
| Convert one or more local PNG/JPEG images into a PDF | `pdf_images_to_pdf` |

## Workflow & Safety Rules

1. **Never overwrite originals silently.** Leave `overwrite` omitted or `false` unless the user explicitly asks to replace an existing file. Default output paths automatically write safe siblings such as `name.clean.pdf`, `name.optimized.pdf`, or `name.watermarked.pdf`.
2. **Verify privacy claims.** After running `pdf_strip_metadata`, confirm `after.privacyStatus === "clean"` in the returned result (the tool re-inspects the saved PDF automatically) and report which fields were removed.
3. **Be honest about compression.** `pdf_compress_optimize` performs **lossless** structural rebuild + object-stream compression (removing orphaned objects and incremental edits; it does **not** lossily downsample embedded raster images). If `savedPercent` is small (`<5%`) because the PDF is dominated by already-compressed raster images/scans, state that clearly instead of exaggerating savings.
4. **Confirm destructive/large batches.** When splitting a large PDF into many chunk files or merging many documents, report the exact output paths and total page count when finished.
5. **Respect encrypted PDFs.** If `pdf_inspect` reports `encrypted: true` or a tool errors because a file is password-protected, tell the user clearly rather than attempting brute-force workarounds.
6. **Zero network guarantee.** Never upload the user's PDF to an external service or web API when fulfilling a SiloPDF request.
7. **Handle scanned/image-only PDFs gracefully.** If `pdf_extract_text` returns `likelyScanned: true`, tell the user the PDF appears to be a scanned/image-only document and fall back to Antigravity's built-in `read_file` tool (page images) for visual reading instead of claiming the PDF is empty.
8. **Form filling & images-to-PDF.** Always inspect unknown PDF forms with `pdf_form_inspect` before calling `pdf_form_fill` so exact field names and allowed options are verified. Keep `flatten: false` by default unless the user specifically requests a locked/read-only printable copy (flattening permanently removes editability). `pdf_images_to_pdf` accepts local PNG and JPEG files only (verified via magic bytes).

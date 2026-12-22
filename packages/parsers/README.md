# `@mocaos/cortex-parsers`

Zero-native-dependency document parsers for Cortex v2. Institutional files —
HTML exports, CSV/TSV, DOCX, PPTX, XLSX, XML, EPUB, PDF, JSON/JSONL,
YAML/OpenAPI — become clean structured Markdown in milliseconds, ready for the
structural chunker, `recordEvidence()` and Auto-KG extraction.

```ts
import { parseDocument } from "@mocaos/cortex-parsers";

const parsed = await parseDocument(bytes, "quartalsbericht.docx");
// parsed.title, parsed.markdown, parsed.format, parsed.metadata,
// parsed.warnings, parsed.byteLength, parsed.sha256
```

`input` is a `string` for text formats and a `Uint8Array` for binary formats.
`parseDocument()` returns a promise because the optional Docling OCR fallback
performs HTTP.

## Supported formats

| Format | Extension | Notes |
| --- | --- | --- |
| Markdown / plain text | `.md`, `.markdown`, `.mdx`, `.txt`, `.text`, `.log` | passthrough / title extraction |
| HTML | `.html`, `.htm`, `.xhtml` | strips `script`, `style`, `nav`, `footer`; headings, lists, links, code, GFM tables; full entity decoding incl. German umlauts |
| XML | `.xml` | element hierarchy plus **every attribute** (`- **Field** (id="F01", required="true")`), qualified tag names kept, CDATA verbatim, DOCTYPE/DTD never processed (XXE + billion-laughs safe), `maxDepth`/`maxNodes` bounds |
| CSV / TSV | `.csv`, `.tsv`, `.tab` | RFC-4180: quoted fields, `""` escapes, embedded newlines; chunked tables |
| DOCX | `.docx` | headings, paragraphs, list items, tables via `word/document.xml` |
| PPTX | `.pptx` | one section per slide in numeric slide order |
| XLSX | `.xlsx` | one section per sheet, sparse cell references decoded to exact columns, shared strings, Excel 1900/1904 dates as ISO strings, chunked tables with repeated headers; `maxXlsxCells` budget |
| EPUB | `.epub` | OPF spine reading order |
| PDF | `.pdf` | exact order: `Docling → pdftotext -layout (with page-aware OCR rescue for scanned/unusable pages in mixed PDFs) → pure-JS (FlateDecode + ToUnicode CMap) → opt-in OCR (external endpoint, then local pdftoppm + tesseract, then fail-closed)`; every layer quality-gated and fail-closed |
| JSON / JSONL | `.json`, `.jsonl`, `.ndjson` | structured, searchable sections |
| YAML / OpenAPI | `.yaml`, `.yml` | block maps/sequences, `\|`/`>` scalars |
| Images | `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif` | raster metadata stripped before hashing |

Magic-byte detection covers `.pdf`, ZIP-based Office/EPUB files, XML, HTML and
JSON when the filename has no useful extension. ZIP-based formats are
classified from the **central directory at the end of the archive** (ZIP64
included), so a 100 MB DOCX whose `word/document.xml` sits past the first
megabyte is still recognised. XML is decided by `looksLikeXml()` *before* HTML,
so an `.xml` config export keeps its tags and attributes instead of being
stripped.

## Options

```ts
await parseDocument(bytes, filename, {
  maxBytes: 100_000_000,                // 100 MB default (DEFAULT_MAX_BYTES)
  maxRowsPerTable: 500,                 // data rows per GFM table
  maxZipEntryBytes: 32 * 1024 * 1024,   // ZIP-bomb guard per entry
  maxZipTotalBytes: 128 * 1024 * 1024,  // ZIP-bomb guard per archive
  maxXlsxCells: 250_000,                // spreadsheet grid-cell budget
  maxXmlDepth: 64,                      // XML nesting ceiling
  maxXmlNodes: 50_000,                  // XML element ceiling
  doclingUrl: "http://localhost:5001",  // or DOCLING_SERVICE_URL
  doclingTimeoutMs: 300_000,            // 5 minutes
  allowLocalPdfToText: true,            // poppler-first `pdftotext -layout`
  allowLocalOcr: false,                 // opt-in `pdftoppm` + `tesseract`
  signal: abortController.signal,
});
```

`DEFAULT_MAX_BYTES` (100 MB) is the default **document** ingest ceiling for
`parseDocument()`, the CLI and the server ingest routes; feeders and connectors
import it instead of hard-coding their own copies. It is deliberately not a
blanket limit for every byte in the system:

- raster image media keeps its own, tighter ceiling — the CLI ingest route
  caps images at 10 MiB, and `parseImageMedia()` / `stripImageMetadata()` accept
  their own `maxBytes`;
- individual connectors may apply tighter per-connector caps (for example
  `web-crawl`'s 8 MiB page ceiling or WebDAV's 10 MiB default file ceiling).

The extension allow-lists are authoritative too:

- `SUPPORTED_DOCUMENT_EXTENSIONS` — every routed extension (sorted).
- `SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS` — the same minus rasters.
- `SUPPORTED_IMAGE_EXTENSIONS` — `png`, `jpg`, `jpeg`, `webp`, `gif`.

### Oversize inputs

Text formats (`markdown`, `text`, `html`, `xml`, `csv`, `tsv`, `json`, `jsonl`,
`yaml`) are cut to `maxBytes` and the cut is reported in `warnings`.

Binary containers (`pdf`, `docx`, `pptx`, `xlsx`, `epub`, images) are **refused**
with `PayloadTooLargeError` instead of being sliced: truncating a ZIP destroys
its end-of-central-directory record and truncating a PDF destroys its xref
trailer, so the parser could only return garbage.

## Errors and cancellation

```ts
import {
  parseDocument,
  PayloadTooLargeError,
  UnsupportedFormatError,
} from "@mocaos/cortex-parsers";

try {
  await parseDocument(bytes, filename);
} catch (error) {
  if (error instanceof UnsupportedFormatError) {
    // error.code === "unsupported_format" → HTTP 415
    // error.filename / error.reason explain what was refused
  }
  if (error instanceof PayloadTooLargeError) {
    // error.code === "payload_too_large" → HTTP 413
    // error.maxBytes / error.actualBytes / error.format
  }
  throw error;
}
```

Both classes extend `ParserError` (which extends `Error`) and carry a stable
`code` (`"unsupported_format"` / `"payload_too_large"`), so a server or CLI can
map them to `415 Unsupported Media Type` / `413 Payload Too Large` without
string-matching messages.

`UnsupportedFormatError` is thrown for plain `.zip` archives, legacy binary
`.doc`/`.xls`/`.ppt` (OLE2), executables, gzip/bzip2/7-Zip/RAR archives, SQLite
databases, WASM modules and any extensionless binary whose first 8 KiB contain
NUL bytes or more than 30 % non-UTF-8 control bytes — including binary data
misnamed `.txt` or `.md`. The 8 KiB sample validates as **streaming** UTF-8, so a
multi-byte sequence cut at the sample boundary never turns valid Japanese,
Thai, emoji or dense German prose into a false binary verdict. Valid UTF-8
prose stays text.

A PDF that yields no readable text is **not** a thrown error: it comes back with
an empty `markdown` and `metadata.errorCode` (`pdf.no_extractable_text` /
`pdf.pdftotext_failed`, see below), so a bulk ingest can fail that one file
without aborting the batch.

`options.signal` (an `AbortSignal`) cancels an in-flight parse and rejects with
an **`AbortError`** (`error.name === "AbortError"`), never a generic `Error`: a
Docling upload is aborted and a running `pdftotext` child is killed. An aborted
`parseDocument()` therefore stops an ingest job immediately instead of silently
degrading to the pure-JS extractor.

## PDF extraction: Poppler-first, quality-gated, fail-closed

Hand-written content-stream readers are the *last* resort for real-world
CID/Identity-H fonts, so PDF text is extracted in four steps and every layer is
judged by the same multi-signal oracle:

1. **Docling first** — when `doclingUrl` or `DOCLING_SERVICE_URL` is set, the
   original bytes are POSTed as `multipart/form-data` *before* any inflation or
   latin1 conversion (field `files` for official `docling-serve`
   `POST /v1/convert/file`, `file` for custom sidecars). This is the highest
   fidelity path, and the server-side OCR a scan needs when it is configured. A
   Docling result that the oracle would call garbled is discarded instead of
   indexed.
2. **`pdftotext -layout` (poppler-first)** — poppler-utils is consulted *before*
   any pure-JS stream inflation, because it is both faster and more faithful on
   real CID fonts: a 1 MB CID-font PDF yields ~52 KB of clean text instead of
   hundreds of chunks of `a\n\na\n\nÞÞ\n\na7ÞÞ` noise. Missing poppler
   (`ENOENT`) is silent; `allowLocalPdfToText: false` disables the step. In a
   mixed PDF that carries embedded images, scanned or otherwise unusable pages
   are rescued by page-aware OCR rescue while readable native-text pages keep
   their extracted text — a native-text PDF with readable pages triggers zero
   OCR calls.
3. **Pure-JS `FlateDecode` + `ToUnicode` CMap fallback** — for environments
   without poppler: content streams are inflated (bounded to 32 MiB per stream /
   128 MiB per document) and CID-encoded fonts (Office, LaTeX, German umlauts)
   are decoded through the PDF's own `ToUnicode` tables, bounded to 65,536
   entries and 65,536 `bfchar`/`bfrange` iterations per document.
4. **Opt-in OCR** — when the external OCR role is configured
   (`CORTEX_OCR_MODEL` + `CORTEX_OCR_BASE_URL`), page images go to that
   dedicated OpenAI-compatible endpoint; otherwise `allowLocalOcr: true`
   (default `false`) renders at most 200 pages with `pdftoppm -png -r 200` and
   reads each with `tesseract -l deu+eng`. The external role falls back
   deterministically to local `pdftoppm` + `tesseract` when the endpoint fails,
   then fails closed. The whole local run shares one deadline, so a long scan
   can never exceed it; missing binaries return `null` instead of an error.

### `assessPdfTextQuality()` — the multi-signal oracle

One ratio is not enough: `a\n\na\n\nÞÞ\n\na7ÞÞ` is 85 % `\p{L}` letters (`a` and
`Þ` are both letters), so a letter-ratio test alone calls live CID garbage
"clean". `assessPdfTextQuality(text)` therefore returns
`{ readable, garbled, reasons, letterRatio, wordCharRatio, shortLineRatio,
suspiciousGlyphRatio, entropyBits }` and fires a signal only when it really
holds:

| Signal (`reasons[]`) | What it catches |
| --- | --- |
| `low_letter_ratio` | glyph soup that is not prose (suppressed for numeric tables) |
| `suspicious_glyphs` | `ÞþÐð`, soft hyphens, replacement characters, C0 controls, Latin-1 symbol noise above 8 % |
| `mixed_glyph_tokens` | ASCII letters/digits tangled with a hard CID glyph (`a7ÞÞ`, `a*ÞÞ`) |
| `fragmented_short_lines` | one- or two-character lines repeated down the page |
| `low_word_ratio` | enough letters but almost no clean words |
| `low_char_entropy` | a handful of glyphs repeated across 100+ characters |
| `short_cid_garbage` | the exact short rattles (`a a ÞÞ a7ÞÞ`) with no real word |

It is deliberately conservative in the other direction: German
(`Bürodrehstühle`, `äöüßÄÖÜ`), Polish (`krzeseł`, `ąćęłńóśźż`), Nordic
(`Ændringerne`, `Þórður`, `Guðrún`), CJK prose (`文章です。`) and numeric
invoice/spec tables (`Artikel Menge … 1001 12 19,90`) all stay readable, because
`Æ æ Ø ø` are never suspicious and a letters+digits table is not punctuation
soup. `looksGarbledPdfText()` is the thin boolean wrapper every caller shares.

### Fail-closed empty output

A PDF with nothing readable returns an empty `markdown` — never a
`_No extractable text._` placeholder — plus machine-readable metadata:

```ts
{
  markdown: "",
  metadata: {
    noExtractableText: true,
    errorCode: "pdf.no_extractable_text", // or "pdf.pdftotext_failed"
    scanned: true,
    garbled: true,
    qualityReasons: ["suspicious_glyphs", "mixed_glyph_tokens"],
  },
}
```

| `metadata.errorCode` | Meaning | Ingest maps it to |
| --- | --- | --- |
| `pdf.no_extractable_text` | no layer produced readable text (a scan, or a text layer that is pure CID noise) | `422` per file — `pdf.no_extractable_text` in the job's `errors` |
| `pdf.pdftotext_failed` | poppler is installed but *failed* on this file (crash, non-zero exit, timeout) | `502` per file — `pdf.pdftotext_failed`: the tool, not the document, failed |

Timeouts and non-2xx Docling responses surface as `warnings`; a missing OCR
service never turns a text PDF into an error. Glyph gibberish is never indexed.

### Optional external OCR role

External OCR is an optional, env-only role: unset `CORTEX_OCR_MODEL` means
OFF — zero sockets and zero fallback to the builder or LLM role. Naming a model
also requires a dedicated `CORTEX_OCR_BASE_URL` (the shared `CORTEX_LLM_*`
pair is never inherited), so document page images are never accidentally sent
to a general-purpose LLM provider.

| Variable | Default | Range / meaning |
| --- | --- | --- |
| `CORTEX_OCR_MODEL` | unset | Enables external OpenAI-compatible OCR (`POST {base}/chat/completions`) |
| `CORTEX_OCR_BASE_URL` | unset | Dedicated endpoint base URL; required when `CORTEX_OCR_MODEL` is set |
| `CORTEX_OCR_API_KEY` | unset | Optional Bearer token, never logged, stored or echoed; omitted if blank |
| `CORTEX_OCR_PROFILE` | auto | `nemotron-parse` for models matching `/nemotron.*parse/i`, else `generic-markdown` |
| `CORTEX_OCR_CONCURRENCY` | `4` | `1..32`; instance-wide concurrent page request cap |
| `CORTEX_OCR_DPI` | `150` | `72..400`; `pdftoppm` render DPI for external OCR |
| `CORTEX_OCR_MAX_PAGES` | `200` | `1..1000`; max PDF pages sent to external OCR per document |
| `CORTEX_OCR_TIMEOUT_MS` | `60000` | `1000..600000`; per-page HTTP request timeout |
| `CORTEX_OCR_PROMPT` | profile prompt | Optional prompt override for custom OpenAI-compatible OCR models |

The `nemotron-parse` profile sends the image data URI first and the exact
Nemotron prompt second (`</s><s><predict_bbox><predict_classes><output_markdown><predict_no_text_in_pic>`)
with `max_tokens: 4096` and `temperature: 0.01`. It strips layout tags
(`<x_...>`, `<y_...>`, `<class_...>`) into clean Markdown headings and text
while preserving LaTeX tables (`\begin{tabular}...`) and `## Page N` markers
for `EvidenceLocator` citations.

OCR provenance metadata is origin- or model-only — never URLs or keys:
`ocr: true`, `ocrSource: "endpoint" | "local" | "mixed"`, `ocrModel`,
`ocrProfile`, `ocrDpi`, `pages`, `ocrPages` and `nativeTextPages`.

Standalone PNG/JPEG OCR runs **only** on an explicit `ocr: true` in raw ingest,
after EXIF/metadata stripping (`cleanBytes`). It preserves media identity and
bytes, and fails soft with a warning if OCR fails.

## Guarantees

- Pure TypeScript + Node `node:zlib` / `node:crypto`: no native modules or
  external binaries. Docling, the external `CORTEX_OCR_*` endpoint,
  `pdftotext`, `pdftoppm` and `tesseract` are strictly optional; when they are
  absent the parsers still work and only the fidelity of scanned PDFs changes.
- ZIP entries are normalized, so `../` path traversal cannot escape the
  archive; oversized entries and archives are skipped with warnings.
- Every result carries a SHA-256 of the original bytes and the original
  `byteLength`, so feeders can detect changes without re-reading content.
- Non-fatal problems are reported in `warnings`, never silently dropped.

## License

Apache-2.0.

# `@mocaos/cortex-parsers`

Zero-native-dependency document parsers for Cortex v2. Institutional files —
HTML exports, CSV/TSV, DOCX, PPTX, EPUB, PDF, JSON/JSONL, YAML/OpenAPI — become
clean structured Markdown in milliseconds, ready for the structural chunker,
`recordEvidence()` and Auto-KG extraction.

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
| Markdown / plain text | `.md`, `.markdown`, `.txt` | passthrough / title extraction |
| HTML | `.html`, `.htm` | strips `script`, `style`, `nav`, `footer`; headings, lists, links, code, GFM tables; full entity decoding incl. German umlauts |
| CSV / TSV | `.csv`, `.tsv` | RFC-4180: quoted fields, `""` escapes, embedded newlines; chunked tables |
| DOCX | `.docx` | headings, paragraphs, list items, tables via `word/document.xml` |
| PPTX | `.pptx` | one section per slide in numeric slide order |
| EPUB | `.epub` | OPF spine reading order |
| PDF | `.pdf` | `FlateDecode` content streams, `Tj`/`TJ` text operators |
| JSON / JSONL | `.json`, `.jsonl`, `.ndjson` | structured, searchable sections |
| YAML / OpenAPI | `.yaml`, `.yml` | block maps/sequences, `|`/`>` scalars |

Magic-byte detection covers `.pdf`, ZIP-based Office/EPUB files, HTML and JSON
when the filename has no useful extension.

## Options

```ts
await parseDocument(bytes, filename, {
  maxBytes: 64 * 1024 * 1024,          // input ceiling, larger inputs are cut
  maxRowsPerTable: 500,                // data rows per GFM table
  maxZipEntryBytes: 32 * 1024 * 1024,  // ZIP-bomb guard per entry
  maxZipTotalBytes: 128 * 1024 * 1024, // ZIP-bomb guard per archive
  doclingUrl: "http://localhost:5001/parse",
  doclingTimeoutMs: 30_000,
});
```

## Scanned PDFs and Docling

Text-based PDFs are parsed in-process. When a PDF is image-only, set
`doclingUrl` or the `DOCLING_SERVICE_URL` environment variable and the original
bytes are POSTed as `multipart/form-data` (`file` field). The sidecar may answer
with `{ "markdown": "..." }` (also accepted: `md`, `text`, `content`) or plain
text. Timeouts and non-2xx responses surface as `warnings`; parsing never throws
because OCR is unavailable.

## Guarantees

- Pure TypeScript + Node `node:zlib` / `node:crypto`: no native modules or
  external binaries.
- ZIP entries are normalized, so `../` path traversal cannot escape the
  archive; oversized entries and archives are skipped with warnings.
- Every result carries a SHA-256 of the original bytes and the original
  `byteLength`, so feeders can detect changes without re-reading content.
- Non-fatal problems are reported in `warnings`, never silently dropped.

## License

Apache-2.0.

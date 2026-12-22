# OCR Benchmark — synthetic 36-document corpus

Deterministic corpus, judge-free metrics, and offline/live runners for the
Cortex OCR pipeline (`parseDocument()` → OCR role / local Tesseract → Markdown →
`chunkMarkdown()` → `CortexEngine`).

## Corpus

36 documents across 8 categories (`buildCorpusMetadata()` is instant; bytes are
materialized lazily by `materializeOcrCorpus()` and cached per document):

| Category | Docs | What it exercises |
| --- | ---: | --- |
| `german_invoice` | 6 | German invoices with umlauts, EUR totals, IBAN, dates, line-item tables; includes 2- and 3-page invoices |
| `bilingual_contract` | 6 | EN + DE clauses, effective dates, notice periods, penalties; includes multi-page contracts |
| `technical_tables` | 6 | DIN/ISO standards, hardware/compliance numeric tables, units |
| `multi_column` | 4 | Two-column memos testing left-then-right reading order |
| `degraded_scan` | 4 | Rotated ±2–4° scans with noise and/or blur (ImageMagick) |
| `mixed_pdf` | 4 | Real 2–3 page PDFs mixing clean native text pages with image-only scanned pages |
| `native_control` | 4 | Clean native-text PDFs with **no embedded images** (must trigger 0 OCR calls) |
| `dark_graphic_card` | 2 | Standalone PNG dark-background cards with colored text (Nemotron weakness probe) |

Rendering is real:

- Native pages use pure-TS `BT ... ET` PDF text streams assembled by
  `assemblePdf()`.
- Scanned pages are rendered with ImageMagick (`magick`) at 1240×1754 and
  embedded as JPEG `/DCTDecode` image XObjects; scanned PDFs have no text layer.
- Dark graphic cards are standalone PNG bytes.
- ImageMagick writes straight to stdout (`jpg:-` / `png:-`), so no temp files are
  left behind.

Every page carries exact `groundTruthText`, `criticalFields`, optional
`tableCells`, and 1–2 downstream retrieval `queries` with expected tokens and
page numbers.

## Metrics (`src/metrics.ts`)

All metrics are pure and deterministic:

- `normalizeForErrorRate(text)` — collapses whitespace and strips Markdown
  heading/table markup and LaTeX tabular boilerplate so plain and LaTeX tables
  score fairly on text fidelity.
- `characterErrorRate(reference, hypothesis)` — edit distance over normalized
  characters / normalized reference length (chunked edit distance for large
  inputs).
- `wordErrorRate(reference, hypothesis)` — Levenshtein WER over normalized words.
- `criticalFieldAccuracy(fields, hypothesis)` — case-insensitive,
  whitespace-normalized substring match for totals, dates, IDs, clause numbers.
- `tableCellRecall(cells, hypothesis)` — same match over table cells.
- `countLayoutTagContamination(text)` — counts surviving `<x_...>`, `<y_...>`,
  `<class_...>`, `<s>`, `</s>`, `<predict_bbox>`, `<predict_classes>`,
  `<output_markdown>`, `<predict_no_text_in_pic>` tags on RAW output.
- `checkPageOrder(markdown, expectedPages)` — verifies `## Page N` order.
- `percentile(values, p)` — p50/p95 (accepts `0..1` or `0..100`).
- `evaluateDownstreamRetrieval({doc, markdown}[])` — ingests parsed Markdown
  into an in-memory `CortexEngine` (`chunkMarkdown` +
  `recordEvidenceBatch` + `recall(k=8)` + `extractEvidenceLocator`) and reports
  `recallAt5`, `ndcgAt10`, `pageCitationAccuracy`, `completeGroundedContext`.

## Usage

```bash
# Hermetic offline run (default): deterministic mock OCR, zero network
bun run evals/ocr-benchmark/src/runner.ts --offline

# JSON / Markdown outputs written to a directory
bun run evals/ocr-benchmark/src/runner.ts --offline --json --out /tmp/ocr-report

# Subset by category
bun run evals/ocr-benchmark/src/runner.ts --offline --categories german_invoice,mixed_pdf

# Hero tests
bun test evals/ocr-benchmark/test
```

The offline run verifies all 36 fixtures (or the selected subset), all metrics,
negative controls (0 OCR calls on `native_control`), mixed PDFs, page order,
zero layout-tag contamination, and downstream retrieval.

### Live paired run (opt-in)

```bash
export CORTEX_OCR_MODEL=your-model
export CORTEX_OCR_BASE_URL=http://localhost:8000/v1
export CORTEX_OCR_API_KEY=...
export CORTEX_OCR_PROFILE=nemotron-parse   # optional: nemotron-parse | generic-markdown

# Optional secondary LiteLLM route (Arm D) and Docling sidecar (Arm E)
export CORTEX_OCR_BENCH_LITELLM_BASE_URL=http://localhost:4000/v1
export CORTEX_OCR_BENCH_LITELLM_MODEL=your-litellm-model
export CORTEX_OCR_BENCH_LITELLM_API_KEY=...
export DOCLING_SERVICE_URL=http://localhost:5001/v1/convert/file

bun run evals/ocr-benchmark/src/runner.ts --live --out /tmp/ocr-live
# concurrency sweep override (default 1,2,4)
bun run evals/ocr-benchmark/src/runner.ts --live --concurrency 1,2,4
```

Live arms:

- **A** — local Tesseract (`pdftoppm` + `tesseract`).
- **B** — external OCR role at 150 DPI.
- **C** — external OCR role at 200 DPI.
- **B sweep** — external OCR role at 150 DPI × each concurrency in `--concurrency`.
- **D** — optional LiteLLM route.
- **E** — optional Docling sidecar.

Endpoints in live reports are anonymized: reports carry only a mode label
(`local_tesseract` | `direct` | `litellm` | `docling`) and
`origin: "redacted"` — never hostnames, private IPs, or API keys.

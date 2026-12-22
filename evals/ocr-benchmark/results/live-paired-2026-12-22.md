# Cortex External OCR Benchmark Receipt (2026-12-22)

- **Suite:** `@mocaos/cortex-eval-ocr-benchmark` (36 synthetic bilingual DE/EN documents across 8 categories; rung 1 deterministic quality + downstream Cortex retrieval + paired bootstrap `evals/cli.py paired-scores`)
- **Hardware / endpoints:** Self-hosted OpenAI-compatible `Nemotron-3.5-Parse` (FLARE BF16, direct & LiteLLM proxy routes; endpoints anonymized, concurrency capped at `<= 4`) vs local CPU `pdftoppm` + `tesseract`
- **Hard gates:** **PASS** (`nativeControlZeroOcrCalls=true`, `zeroTagContamination=true`, 100% page-order preservation)

## Paired comparison (36 documents)

| Arm | Mode | Model | DPI | Concurrency | Mean CER | Mean WER | Critical fields | Table cells | Layout tags | p50 ms | p95 ms | Pages/min | s/page | Input tokens | Output tokens | Local fallback |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `A_local_tesseract` | `local_tesseract` | local CPU | 200 | — | 0.1338 | 0.1850 | 89.2% | 75.0% | 0 | 588.2 | 4683.3 | 46.7 | 1.29 | 0 | 0 | 2 |
| `B_external_150dpi` | `direct` | `Nemotron-3.5-Parse` | 150 | 4 (seq docs) | **0.0412** | **0.0475** | **100.0%** | **100.0%** | 0 | 332.6 | 1982.7 | 108.1 | 0.55 | 86,073 | 6,436 | 0 |
| `C_external_200dpi` | `direct` | `Nemotron-3.5-Parse` | 200 | 4 (seq docs) | 0.0427 | 0.0670 | 100.0% | 100.0% | 0 | 1294.2 | 6924.3 | 31.2 | 1.92 | 113,601 | 6,408 | 0 |
| `B_150dpi_c1` | `direct` | `Nemotron-3.5-Parse` | 150 | 1 (pool) | 0.0412 | 0.0475 | 100.0% | 100.0% | 0 | 508.6 | 3358.1 | 77.3 | 0.78 | 86,073 | 6,436 | 0 |
| `B_150dpi_c2` | `direct` | `Nemotron-3.5-Parse` | 150 | 2 (pool) | 0.0412 | 0.0475 | 100.0% | 100.0% | 0 | 341.6 | 1730.0 | 221.4 | 0.27 | 86,073 | 6,436 | 0 |
| `B_150dpi_c4` | `direct` | `Nemotron-3.5-Parse` | 150 | 4 (pool) | **0.0412** | **0.0475** | **100.0%** | **100.0%** | 0 | 410.1 | 2961.0 | **261.0** | **0.23** | 86,073 | 6,436 | 0 |
| `D_litellm` | `litellm` | `local-ocr` | 150 | 4 (seq docs) | **0.0412** | **0.0475** | **100.0%** | **100.0%** | 0 | 506.3 | 1935.1 | 91.5 | 0.66 | 86,073 | 6,436 | 0 |

## Per-category transcription quality (Arm A vs Arm B @ 150 DPI)

| Category | Docs | Tesseract CER | Nemotron 150 DPI CER | Tesseract WER | Nemotron 150 DPI WER | Tesseract Fields | Nemotron Fields | Tesseract Tables | Nemotron Tables |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `german_invoice` | 6 | 0.2249 | **0.0000** | 0.3669 | **0.0000** | 72.3% | **100.0%** | 54.3% | **100.0%** |
| `bilingual_contract` | 6 | 0.0055 | **0.0000** | 0.0294 | **0.0000** | 87.8% | **100.0%** | 100.0% | 100.0% |
| `technical_tables` | 6 | 0.1282 | **0.0000** | 0.1975 | **0.0000** | 86.1% | **100.0%** | 91.7% | **100.0%** |
| `multi_column` | 4 | 0.2561 | **0.0000** | 0.3113 | **0.0000** | 100.0% | 100.0% | 100.0% | 100.0% |
| `degraded_scan` | 4 | 0.0091 | **0.0000** | 0.0561 | **0.0000** | 90.0% | **100.0%** | 100.0% | 100.0% |
| `mixed_pdf` | 4 | 0.1444 | **0.1142** | 0.1349 | 0.1559 | 97.6% | **100.0%** | 100.0% | 100.0% |
| `dark_graphic_card` | 2 | 0.0000 | 0.0000 | 0.0000 | 0.0000 | 100.0% | 100.0% | 100.0% | 100.0% |
| `native_control` (0 OCR calls) | 4 | 0.2568 | 0.2568 | 0.2720 | 0.2720 | 100.0% | 100.0% | 100.0% | 100.0% |

## Paired statistical verdict & downstream Cortex retrieval

- **`evals/cli.py paired-scores` (`1 - CER` across the 32 OCR-exercised documents, seed 42, 2,000 bootstrap resamples):**
  - `before_mean = 0.8816` (Tesseract) → `after_mean = 0.9857` (Nemotron 150 DPI)
  - `mean_delta = +0.1042` (`95% CI [+0.0536, +0.1632]`)
  - **23 wins / 1 loss / 8 ties**, two-sided sign test **`p = 3e-06`**, verdict: **`improved`**
- **Downstream Cortex retrieval (`CortexEngine.recall`, k = 8):**
  - `Recall@5`: `90.3%` (Tesseract) → **`91.0%`** (Nemotron)
  - `Complete grounded context`: `83.3%` (Tesseract) → **`87.5%` (+4.2 pp)** (Nemotron)
- **Live HTTP daemon acceptance probe (`POST /v1/ingest/batch` with `ocr: "true"`):**
  - 2-page scanned invoice + 2-page mixed PDF + standalone PNG ingested in **1,256 ms** (`4` OCR pages, `8,828` input tokens, `749` output tokens, `0` failures, `0` fallbacks, `0` layout tags, exact `EvidenceLocator` page range `[1, 2]`, zero URL/key leakage on `/health`).

## Key engineering conclusions & limits

- **150 DPI beats 200 DPI on every axis:** lower WER (`0.0475` vs `0.0670`), 24% fewer prompt tokens (`86k` vs `114k`), and 3.5× higher sequential throughput (`108.1` vs `31.2` pages/min), justifying `CORTEX_OCR_DPI=150` as the default.
- **Direct vs LiteLLM:** identical transcription quality (`0.0412` CER, `100%` fields & table cells); LiteLLM adds modest proxy overhead (~110 ms/page sequentially) in exchange for centralized governance/routing, making LiteLLM a strong operational default and direct LAN ideal for maximum bulk ingest throughput.
- **Prior failed run preserved in engineering record:** the initial live run caught a real bug where multi-page all-scanned PDFs (`pdftotext` returning `"\f\f"`) tripped `mixedOcrAttempted` before verifying native pages existed, skipping Step 4 OCR on 4 multi-page fixtures. Fixed in `packages/parsers/src/pdf.ts` with a dedicated regression test before this rerun.
- **Limits:** synthetic ImageMagick fixtures (crisp vector-rendered fonts, mild rotation/noise, clean high-contrast dark cards) rather than real-world phone photographs or degraded fax scans; Docling sidecar arm (`E_docling`) was not configured in this run.

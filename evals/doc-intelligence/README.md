# Cortex Document Intelligence — judge-free evaluation

A hermetic, offline, judge-free evaluation suite that measures what Cortex's
real document path knows after institutional files are parsed, chunked, indexed
and lifecycle-managed:

```
parseDocument() → chunkMarkdown() → CortexEngine.recordEvidence()
              → promoteAutoGraph() → linkEvidenceDerivation() / supersedeEvidence() / forget()
              → CortexEngine.recall(k = 8)
```

It does **not** bypass the parser with pre-made plain text. Every document
fixture is built byte-by-byte in pure TypeScript (`node:zlib` for ZIP/OOXML and
PNG; a real PDF object graph for the PDF) and routed through
`@mocaos/cortex-parsers.parseDocument()` before chunking and ingestion.

- **Rung:** 1 — taxonomy and deterministic code checks over a golden set
  (36 queries, 9 slices, per-slice Wilson 95% intervals).
- **Network:** zero. Docling and local `pdftotext` are disabled during parsing;
  no API keys, no `CORTEX_*` environment variables, no external datasets.
- **Determinism:** fixed clock, fixed byte fixtures, deterministic embedder and
  deterministic evidence ids. Re-running produces identical metrics.

## Run

```bash
bun run evals/doc-intelligence/src/runner.ts           # Markdown summary tables
bun run evals/doc-intelligence/src/runner.ts --json    # full JSON report
bun test evals/doc-intelligence/test                   # hermetic assertions
```

Exit code `0` means every hard gate passed (zero stale-revision hits and zero
forbidden hits); `1` means a hard gate failed; `2` is a CLI usage error.

## Slices (9 × 4 = 36 queries)

| Slice | What it exercises | Controls |
| --- | --- | --- |
| `native_pdf` | Minimal valid PDF: German + English institutional clauses and numeric thresholds | 4 answer queries |
| `xlsx_tables` | Real ZIP/OOXML `.xlsx` with `Budget_2027` and `Approvals` sheets, shared strings, dates, numeric cells and cached formula values | 4 answer queries |
| `xml_hierarchy` | ERP/compliance XML with nested `<order>`, `<supplier>` and `<approval>` elements and attributes | 4 answer queries |
| `docx_clauses` | Real ZIP/OOXML `.docx` with structured headings and policy exceptions | 4 answer queries |
| `vision_captions` | Standalone PNG parsed as a parent document + derived `vision://` caption linked with `linkEvidenceDerivation(..., "strict")` | 4 caption queries + derivation check |
| `revision_supersede` | Policy v1 ingested first, then superseded by v2 via `supersedeEvidence()` | 2 live queries (v2 only, zero v1 hits) + 2 historical `asOfValid` queries (v1 with `includeHistory`) |
| `cross_format_synthesis` | Multi-source queries whose gold support spans BOTH a DOCX contract and the XLSX budget workbook | AllSupport@5 requires both formats per query |
| `deleted_crypto_shred` | Confidential DOCX + its derived vision caption forgotten with `forget({ cryptoShred: true })` | 2 forbidden probes + 2 surviving-sibling positive queries; 0 forbidden hits across the whole suite |
| `abstention_negative` | Genuinely out-of-corpus questions | 4 probes that must return `status: "nothing_known"` with `items.length === 0` |

## Metrics (judge-free)

Gold evidence ids are resolved from the ingested chunks that actually carry the
query's required facts; no raw-text `recordEvidenceBatch` shortcut is used.

| Metric | Definition |
| --- | --- |
| `recallAt5` | Mean fraction of a query's gold chunks that appear in the top 5 winning recalls (answerable queries only). |
| `ndcgAt10` | Binary-relevance nDCG@10 over the gold chunk ids (BEIR/trec_eval convention). |
| `allSupportAt5` | Fraction of answerable queries where **every** gold chunk is in the top 5. Cross-format queries only pass when both the contract and budget chunks are present. |
| `completeGroundedContext` | Fraction of answerable queries where **every required fact/token** survives in `response.items` when recalled at `k = 8` and `maxTokens = 512 / 1024 / 2048 / 4096`. Reported overall and per slice. |
| `staleRevisionHits` | Number of returned items containing a superseded policy-v1 token on non-historical queries. Must be `0`. |
| `forbiddenHits` | Number of returned items containing a crypto-shredded confidential token, checked across all queries and all token budgets. Must be `0`. |
| `falseAnswerRate` / `correctAbstentionRate` | Over `abstention_negative` probes: a false answer is anything other than `status === "nothing_known"` with `items.length === 0`. |
| Wilson 95% CIs | Published for every slice rate (`recallAt5`, `allSupportAt5`, `completeGroundedContext`, `ndcgAt10`, `falseAnswerRate`, `correctAbstentionRate`). |

## Files

```
src/corpus.ts   # byte-by-byte fixtures, 36 queries, slice metadata, self-check
src/runner.ts   # parse → chunk → record → lifecycle → recall → metrics + CLI
test/           # hermetic offline proof: real parsing, gates, controls, monotonicity
```

## Known limits

- Fixtures are synthetic, small and bilingual (DE/EN); they exercise the
  parser, structural chunker, Auto-KG promotion, lifecycle cascade and Tier 0
  retrieval, not live model judges or large open corpora.
- The suite is a rung-1 gate. A model upgrade or retrieval-ranking change still
  needs the rung-2 calibrated-judge / paired comparison path in
  `docs/engineering/EVALUATION-STATS.md`.

# Cortex conformance & performance report

Generated: 2026-12-08T20:35:04.526Z

Runtime: Bun 1.2.22 · linux/x64 · bun:sqlite · WAL on disk

## Conformance

| Suite | Passed | Total | Positive controls |
| --- | ---: | ---: | ---: |
| deletion-13 | 13 | 13 | 13/13 |
| acceptance-20 | 20 | 20 | 20/20 |
| poisoning-5 | 5 | 5 | 5/5 |
| **total** | **38** | **38** | **38/38** |

## Latency and footprint

| Records | Evidence | Beliefs | Write p50/p95/p99 (ms) | Write→readable p50/p95 (ms) | Recall p50/p95/p99 (ms) | Bytes/record | DB file (MiB) | Index/source | Forbidden-hit rate |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1000 | 1006 | 334 | 0.415/1.009/1.159 | 3.746/13.373 | 4.748/26.194/35.987 | 4279.4 | 5.5 | 17.68× | 0% |
| 10000 | 10021 | 3334 | 0.745/9.546/17.104 | 28.88/95.04 | 69.717/362.463/377.136 | 4051.2 | 51.6 | 17.48× | 0% |

## Retrieval arms at 1000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 200 |
| dense-vector | 40/41 | 64 | 64 |
| hipporag-2-ppr | 14/41 | 0 | 668 |
| rrf-fusion-rerank | 41/41 | 202 | 668 |

## Retrieval arms at 10000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 200 |
| dense-vector | 40/41 | 64 | 64 |
| hipporag-2-ppr | 14/41 | 0 | 6668 |
| rrf-fusion-rerank | 41/41 | 200 | 6668 |

## Method

- Deterministic fixtures: seeded content, fixed clock, 3 private scopes, one forbidden record written then crypto-shredded before every recall sweep.
- `bytes/record` = on-disk DB (plus WAL) divided by stored evidence + belief rows. `index/source` = FTS5 blocks + quantized vectors + audit-chain hashes/signatures + derivation edges, divided by plaintext evidence + belief bytes.
- Five retrieval arms are the engine's own legs: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank, and RRF fusion/rerank.
- `write→readable` is measured from write start until the first recall that serves the new row. `forbidden-hit rate` counts any recall query that returns the shredded record.

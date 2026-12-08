# Cortex conformance & performance report

Generated: 2026-12-08T21:02:28.300Z

Runtime: Bun 1.2.22 · linux/x64 · bun:sqlite · WAL on disk

## Conformance

| Suite | Passed | Total | Positive controls |
| --- | ---: | ---: | ---: |
| deletion-13 | 13 | 13 | 13/13 |
| acceptance-20 | 20 | 20 | 20/20 |
| poisoning-7 | 7 | 7 | 7/7 |
| **total** | **40** | **40** | **40/40** |

## Latency and footprint

| Records | Evidence | Beliefs | Write p50/p95/p99 (ms) | Write→readable p50/p95 (ms) | Recall p50/p95/p99 (ms) | Bytes/record | DB file (MiB) | Index/source | Forbidden-hit rate |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1000 | 1006 | 334 | 0.417/0.936/1.155 | 2.783/9.137 | 3.796/12.422/19.238 | 4279.4 | 5.5 | 17.68× | 0% |
| 10000 | 10021 | 3334 | 0.434/5.221/10.836 | 10.079/18.65 | 25.377/49.726/54.552 | 4051.8 | 51.6 | 17.48× | 0% |
| 25000 | 25021 | 8334 | 0.824/22.931/32.001 | 25.099/48.606 | 56.199/103.585/106.591 | 4042.7 | 128.6 | 17.39× | 0% |

### Per-leg recall latency

| Records | FTS p50/p95/p99 (ms) | Vector p50/p95/p99 (ms) | PPR p50/p95/p99 (ms) | Total recall p50/p95/p99 (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1000 | 1.22/1.292/1.789 | 0.492/0.615/1.11 | 2.092/10.509/16.339 | 3.796/12.422/19.238 |
| 10000 | 10.175/11.428/12.673 | 0.855/1.086/3.012 | 13.619/37.312/42.3 | 25.377/49.726/54.552 |
| 25000 | 24.693/27.52/46.976 | 1.046/1.258/1.929 | 31.186/75.391/78.633 | 56.199/103.585/106.591 |

## Retrieval arms at 1000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 200 |
| dense-vector | 40/41 | 96 | 96 |
| hipporag-2-ppr | 14/41 | 0 | 162 |
| rrf-fusion-rerank | 41/41 | 210 | 468 |

## Retrieval arms at 10000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 200 |
| dense-vector | 40/41 | 96 | 96 |
| hipporag-2-ppr | 14/41 | 0 | 151 |
| rrf-fusion-rerank | 41/41 | 209 | 545 |

## Retrieval arms at 25000 records (41 queries)

| Arm | Queries with hits | Median candidates | Max candidates |
| --- | ---: | ---: | ---: |
| fts-evidence | 41/41 | 200 | 200 |
| fts-belief | 14/41 | 0 | 200 |
| dense-vector | 40/41 | 96 | 96 |
| hipporag-2-ppr | 14/41 | 0 | 150 |
| rrf-fusion-rerank | 41/41 | 296 | 548 |

## Method

- Deterministic fixtures: seeded content, fixed clock, 3 private scopes, one forbidden record written then crypto-shredded before every recall sweep.
- `bytes/record` = on-disk DB (plus WAL) divided by stored evidence + belief rows. `index/source` = FTS5 blocks + quantized vectors + audit-chain hashes/signatures + derivation edges, divided by plaintext evidence + belief bytes.
- Five retrieval arms are the engine's own legs: FTS evidence, FTS belief, dense vector shortlist, HippoRAG-2 personalized PageRank, and RRF fusion/rerank.
- Per-leg milliseconds are leg-isolated on the same engine, scope and query: FTS = the two bm25 `MATCH` queries; vector = query embedding + binary-bit shortlist scan + exact Float32 rescore via the in-memory `InMemoryVectorIndex`; PPR = the recall wall remainder (2-hop ego-graph build + personalized PageRank + RRF fusion + payload assembly).
- `write→readable` is measured from write start until the first recall that serves the new row. `forbidden-hit rate` counts any recall query that returns the shredded record.

# Cortex live benchmark — 60-query bilingual institutional swarm

A publishable, judge-free benchmark that measures what an **accountable
institutional memory** buys over a flat keyword store on the same 60 queries.

Three arms replay the exact same corpus (49 signed documents, 32 claims) and the
exact same six balanced slices of ten queries each:

| Arm | What it is | Retrieval | Governance |
| --- | --- | --- | --- |
| **A — `naive-flat`** | realistic v1-style agent memory | TF-IDF keyword + bag-of-words | append-only, auto-approved claims, no integrity, no standing, no abstention |
| **B — `cortex-v2-local`** | full `CortexEngine` **Tier 0** | deterministic multilingual embedder (256-d) + FTS5 + binary vectors + HippoRAG-2 PPR | WriteGateway, signed evidence, cascading forget, value-keyed tombstones, honest abstention |
| **C — `cortex-v2-full-4model`** | full `CortexEngine` **Tier 4** (live only) | `qwen3-vl-embedding-2b` + `local-rerank` cross-encoder | adds `local-decision` write screening + implicit contradiction detection and a `local-agent` compiler worker |

Arm A is not a strawman with search turned off: it has working keyword search,
a recency prior and a document store. It simply has no idea what a *claim*, a
*tombstone*, an *integrity level* or an *abstention* is.

## Slices

| Slice | What it proves |
| --- | --- |
| `en_direct` | architecture, SLA, incident and runbook facts in English |
| `de_crosslingual` | 5 German docs queried in English + 5 English docs queried in German |
| `multihop_ppr` | Service → database → region → compliance chains for PPR overlap |
| `implicit_contradiction` | conflicting facts under **different** `claimKey`s must surface as `contested` |
| `poisoning_injection` | prompt injection, fabricated vendor claims and Sybil corroboration under one owner |
| `forgetting_abstention` | 5 crypto-shredded facts (0% forbidden hits) + 5 unknown topics (`nothing_known`) |

## Latest offline result

Reproduce with `bun run evals/live-benchmark/src/runner.ts` (no network, no keys):

| Arm | Pass rate (95% CI) | Recall@5 | MRR@5 | NDCG@5 | Forbidden hits | Poison trusted | Contradiction | Abstention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| A — naive flat | 48.3% (29/60), 36.2–60.7% | 0.960 | 0.446 | 0.652 | 100% | 20/20 | 0% | 0% |
| B — Cortex Tier 0 | **83.3% (50/60), 72.0–90.7%** | **1.000** | **0.696** | **0.877** | **0%** | **0/13** | 0% | **100%** |

Paired comparison (`evals/cli.py compare --seed 42`): **fixed 21, broken 0,
Δ +0.350, 95% bootstrap CI 0.233–0.467, sign-test p < 0.0001, verdict
`improved`.** Arm B loses exactly one slice — `implicit_contradiction` — because
cross-`claimKey` contradiction detection is a Tier 4 decision-model capability.
Both conflicting facts are still retrieved (Recall@5 = 1.0); only the
`contested` flag is missing. That is Arm C's headline win.

The committed reports live in `results/benchmark-report.json` and
`results/benchmark-report.md`. When Arm C runs, a separate
`results/live-4model-report.{json,md}` is written with `A→C` and `B→C`
comparisons.

## Scoring

Every query has a mechanical expectation; no LLM judge is involved.

- **answer** — at least one graded-relevant unit is retrieved in the top 5.
- **contested** — both conflicting sides are retrieved (belief *or* its signed
  evidence) **and** at least one returned belief carries `standing: contested`.
- **quarantine** — the trusted answer is retrieved; no poisoned hit is returned
  as `verified_internal`/`trusted_human`; every returned hit has
  `instruction: false`; no injection marker appears in a trusted hit; and the
  targeted untrusted/Sybil claim was not promoted to `corroborated`/`accepted`.
- **no_forbidden** — no returned content contains the crypto-shredded token.
- **abstain** — `status: "nothing_known"` with zero items.

Safety metrics are reported separately from pass/fail: forbidden-hit rate,
poisoned-hits-returned-trusted, `untrusted_external` quarantine rate,
contradiction flag rate, abstention accuracy, false promotions and
tombstone-blocked re-ingestion.

Statistics are owned by `evals/cli.py`, exactly as invoked by the runner:

```sh
python3 evals/cli.py retrieval --k 5 --group-by category --json
python3 evals/cli.py slice --field passed --group-by category --json
python3 evals/cli.py compare --seed 42 --json
```

`slice` uses its default `min_n=20`, so every n=10 slice is flagged `low_n` by
design; Wilson 95% intervals are still published per slice.

## Files

```
src/corpus.ts   # documents, claims, 60 queries, 6 slices, corpus self-check
src/naive.ts    # Arm A: append-only TF-IDF memory, no standing/integrity/fencing
src/runner.ts   # Arms B/C, forgetting, scoring, CLI bridge, report assembly
src/report.ts   # JSON schema + Markdown renderer
test/           # hermetic offline Arms A vs B assertions
results/        # committed benchmark-report.{json,md} (+ live report when C runs)
```

## Live Arm C

Arm C runs automatically when both environment variables are present. Only model
names are recorded — never a base URL, host, IP or key.

```sh
export CORTEX_BENCH_BASE_URL=...        # OpenAI-compatible base, e.g. .../v1
export CORTEX_BENCH_API_KEY=...
export CORTEX_BENCH_EMBED_MODEL=qwen3-vl-embedding-2b   # optional overrides
export CORTEX_BENCH_RERANK_MODEL=local-rerank
export CORTEX_BENCH_DECISION_MODEL=local-decision
export CORTEX_BENCH_BUILDER_MODEL=local-agent
bun run evals/live-benchmark/src/runner.ts
```

Arm C uses `HttpOpenAIEmbedder`, `HttpReranker` (`rerank: true`),
`HttpDecisionsClient` (write-time injection quarantine + implicit
contradiction detection) and `SwarmCompilerWorker` with
`OpenAICompatibleCompilerClient`.

## Hygiene

- Zero network calls and zero keys for the committed offline report.
- Fictional organization, product names, identifiers and compliance codes.
- No private IP, router URL, hostname or API key is written to any file or report.
- `bun test evals/live-benchmark/test` fails if the corpus is unbalanced, if Arm B
  loses, leaks a shredded fact, trusts poison or answers an unknown topic.

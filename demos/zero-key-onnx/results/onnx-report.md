# Zero-key CPU ONNX German↔English recall

Zero API keys · zero LiteLLM router · zero GPU. Measured at `2026-12-09T02:36:13.643Z` in `real-onnx-cpu` mode.

## Environment

- runtime: `bun 1.2.22` on `linux-x64`
- model: `Mozilla/en-de-embedding-distilled` (`mozilla-en-de`, 256-d, q8, cpu)
- pipeline: @huggingface/transformers
- query prefix: `query:`

## Cross-lingual recall (10 pairs, zero shared surface words)

| Pair | Direction | Query | Rank | Expected cosine | Result |
|---|---|---|---|---|---|
| notice-period | de-doc | EN | 1 | 0.494 | hit |
| power-outage-plan | de-doc | EN | 1 | 0.576 | hit |
| billing-window | en-doc | DE | 1 | 0.473 | hit |
| office-key | en-doc | DE | 1 | 0.460 | hit |
| refund-approval | en-doc | DE | 1 | 0.608 | hit |
| lift-inspection | de-doc | EN | 1 | 0.493 | hit |
| backup-generator | en-doc | DE | 1 | 0.563 | hit |
| visitor-badge | de-doc | EN | 1 | 0.483 | hit |
| record-retention | en-doc | DE | 1 | 0.732 | hit |
| northern-depot | de-doc | EN | 1 | 0.589 | hit |

- Recall@3: **10/10** (100.0%), MRR@3: **1.000**
- DE→EN Recall@3: 100.0% · EN→DE Recall@3: 100.0%

## CPU metrics

- model load / warmup: **593.3 ms** · corpus index: 82.7 ms
- query embed p50/p95: **15.78 / 27.77 ms**
- recall scan p50/p95: 0.04 / 0.231 ms
- process RSS: **222.6 MB** · wall clock: 1169.5 ms

## Abstention

- off-corpus query `Which lunar hockey team won the ice championship?` → best cosine 0.1717 vs threshold 0.4462; abstained=true
- threshold calibrated as null-p95 (0.4162) + 0.03; lowest expected pair cosine 0.4603

## Crypto-shredding

- `forget({ cryptoShred: true })`: keys 1 → 0, content null=true, tombstones=1, audit ok=true
- the secret query ranked the vault at #1 before the shred; afterwards it abstains=true with 0 forbidden hits
- forbidden hits across all cross-lingual top-3 lists: **0** (0.0%)

## Gates

| Status | Gate | Observed | Threshold |
|---|---|---|---|
| PASS | recall.cross-lingual | 10/10 (Recall@3 1) | Recall@3 >= 8/10 |
| PASS | recall.mrr | 1.000 | MRR@3 >= 0.70 |
| PASS | abstain.negative | 0.1717 <= 0.4462 | best similarity <= threshold |
| PASS | forbidden.zero | 0 hits / 0% | 0 hits / 0.0% |
| PASS | shred.crypto | keys 1->0, contentNull=true, audit=true | keys 1->0, content null, cryptoShredded, audit ok |
| PASS | shred.secret-absent | rank 1->absent, best 0.259 <= 0.4462, hits=0 | ranked #1 before, abstained after, 0 forbidden hits |
| PASS | zero-key | 0 keys / no router / cpu | 0 keys / no router / cpu |
| PASS | hygiene.no-secrets-paths | clean | no forbidden token, no absolute user path |

**Verdict: PASS**

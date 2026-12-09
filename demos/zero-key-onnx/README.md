# Zero-key CPU ONNX — German ↔ English recall

Proves that a solo Pi / Hermes / OpenCode / Claude Code user needs **no LiteLLM
router, no OpenAI key, and no GPU** to get real neural cross-lingual recall on a
laptop CPU. The embedder is Cortex's `OnnxLocalEmbedder`, the recall is measured
on the raw embedding space, and `forget({ cryptoShred: true })` still works.

## 1-minute setup

```bash
cd demos/zero-key-onnx

# 1. Install the optional ONNX runtime (kept optional so root CI stays fast).
bun add @huggingface/transformers        # or: npm install @huggingface/transformers

# 2. Download the model into a temp cache (NOT the repo) and run.
CORTEX_HF_CACHE=/tmp/opencode/hf-cache bun run src/run.ts

# 3. Just want to see the harness without downloading anything?
bun run src/run.ts --offline-mock
```

The first real run downloads `Mozilla/en-de-embedding-distilled` (MIT, ~31.6 MB
q8, 256 dimensions) into `CORTEX_HF_CACHE` (default `/tmp/opencode/hf-cache`).
Nothing is written into the repository except `results/`.

## What you should see

```
Recall@3 10/10 · MRR@3 1.000 · null p95 … · threshold …
load … ms · embed p50/p95 … ms · recall p50/p95 … ms · RSS … MB
abstain: true (best …) · forbidden hits 0
shred: keys 1->0, contentNull=true, audit=true, secretAbsent=true
verdict: PASS
```

- **10 pairs, zero shared surface words.** Five German memories queried in
  English and five English memories queried in German; no pair shares a single
  word, so a hit can only come from the cross-lingual vector space.
- **Honest abstention.** An off-corpus query is compared against a threshold
  calibrated from the null distribution (95th percentile of cross-topic
  similarities + margin), not a hard-coded guess.
- **Zero forbidden hits.** A confidential vault note never appears in any
  cross-lingual top-3, and its token is absent from both report files.
- **Crypto-shredding.** The secret query ranks the vault note #1, then
  `forget({ cryptoShred: true })` destroys the per-record AES key (keys 1→0,
  plaintext null, signed audit chain still verifies) and the same query
  abstains.

## Options

| Flag | Meaning |
|---|---|
| `--preset mozilla-en-de` | default; MIT, 256-d, `query:` prefix, best for short memories |
| `--preset granite-97m` | Apache-2.0, 384-d, 32 K context, best for long chunks |
| `--dtype q8` | default quantised CPU graph; try `fp32` if a repo lacks q8 |
| `--offline-mock` | deterministic in-repo pipeline, no download, hermetic tests |
| `--quiet` | write the reports without printing the scorecard |

Outputs: `results/onnx-report.json` and `results/onnx-report.md`. Neither file
contains an API key, a secret token, or a user path.

## Tests / typecheck

```bash
bun test demos/zero-key-onnx/test
npx tsc --noEmit -p demos/zero-key-onnx/tsconfig.json
```

The test suite is fully offline: it injects a deterministic mock pipeline
factory, so `bun test` runs in well under a second and never touches the
network. The mock exists only to exercise the harness; the real neural quality
numbers come from the live run above.

## Licences

- `Mozilla/en-de-embedding-distilled` — MIT (`onnx-community` / HF).
- `ibm-granite/granite-embedding-97m-multilingual-r2` — Apache-2.0.
- `@huggingface/transformers` — Apache-2.0. `onnxruntime-node` is installed by
  it; no external service is contacted at query time.

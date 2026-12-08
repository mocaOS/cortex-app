# Multimodal image/diagram recall + crypto-shredding

A runnable Cortex v2 showcase for **first-class multimodal evidence**: real PNG
diagrams are ingested, recalled from English *and* German natural-language
queries, then one confidential diagram is cryptographically shredded while the
other two keep working.

```bash
bun run demos/multimodal-vl-recall/src/run.ts
bun test demos/multimodal-vl-recall/test
npx tsc --noEmit -p demos/multimodal-vl-recall/tsconfig.json
```

The offline path is hermetic: no network, no API key, no fixture database, no
image library. One run renders the PNGs, indexes the media, runs six bilingual
recall probes and the erasure proof in **under 200 ms** of recall time.

## What it demonstrates

1. **Real images, not placeholders.** `src/png.ts` is a zero-dependency PNG
   encoder built on Node's `zlib.deflateSync` plus an in-house CRC32. It emits
   spec-compliant signature/IHDR/`tEXt`/IDAT/IEND chunks, so each diagram is a
   genuine PNG file in memory (three distinct colour-block architecture cards:
   Aurora payments, Frankfurt failover, Confidential Legacy topology).
2. **Evidence carries the media.** Each `recordEvidence` call passes
   `media: { mimeType: "image/png", dataBase64, caption, sha256 }`. Recall
   returns the evidence id; `getEvidence(id)` returns the decrypted attachment
   and the exact `sha256` for both query languages.
3. **Audio-free crypto-shredding proof.** `forget({ cryptoShred: true })` on the
   confidential diagram:
   - destroys the per-record AES-256-GCM key and the media payload,
   - wipes `content` and `media_json`, deletes FTS + vector rows,
   - cascades the derived belief to `retracted`,
   - leaves the tombstone (value hash only) as a re-ingestion guard.
4. **Zero-leak recall.** After the shred the confidential diagram and its
   derived belief are absent from recall, the embedded credential and the PNG
   base64 never appear, and `verifyAuditChain()` still validates the signed
   `forget` receipt offline.

## Live mode (optional)

Offline defaults to `DeterministicMultilingualEmbedder` (char 3–5 gram hashing,
English + German). To drive the same store against any OpenAI-compatible
multimodal embedding server:

```bash
export CORTEX_LIVE_BASE_URL=http://127.0.0.1:8000/v1
export CORTEX_LIVE_API_KEY=...
export CORTEX_LIVE_EMBED_MODEL=your-vl-embedding-model
export CORTEX_LIVE_RERANK_MODEL=your-cross-encoder   # optional
bun run demos/multimodal-vl-recall/src/run.ts
```

Everything is env-driven — no endpoint, IP or key is baked into the demo. The
run probes the live embedder once; if the probe fails it falls back to the
deterministic embedder and records the reason instead of failing CI. With a
reranker configured, recall probes exercise the opt-in `rerank: true` path.

## What a run prints

```
Cortex v2 - multimodal image/diagram recall + crypto-shredding
  embedder: cortex-ngram-hash-v2@256 (dim 256)
  media:    3 PNG diagrams ingested
  Recall (before shred)          # each probe: status, returned, sha256=ok
  Recall (after crypto-shred)    # confidential probes: expected=false
  Shred: Confidential Legacy API Key Topology Diagram
    retracted evidence=1 beliefs=1 tombstones=1 cryptoShredded=true
    raw sqlite: secret 1->0, ciphertext 1->0, png base64 0->0, keys=0
    audit: ok=true entries=11 failures=0
  [PASS] png.valid / recall.en / recall.de / shred.zero-forbidden
  [PASS] shred.other-diagrams / shred.raw-bytes / audit.chain
  verdict: PASS
```

The machine-readable scorecard is written to
`demos/multimodal-vl-recall/results/latest-report.json` (`--keep` retains the
SQLite file for inspection).

## Design notes

- **Media is encrypted at rest.** `cryptoShred: true` evidence stores the PNG
  only inside the AES-GCM payload (`media_json` stays `NULL`), so the
  pre-shred raw-bytes probe finds the ciphertext and the plaintext credential
  in FTS; after `forget` both are gone.
- **Digest-only integrity receipt.** After the payload is wiped the demo keeps
  `media_json = { mimeType, sha256 }`. The original evidence signature covers
  exactly those two fields, so `verifyAuditChain()` continues to pass without
  resurrecting a single image byte.
- **Independent evidence survives.** Each diagram has a linked text note. The
  confidential claim is derived from the image alone, so erasing the image
  retracts the claim; the note is independent evidence about gateway nodes and
  deliberately survives (it contains none of the forbidden tokens).
- **Raw-bytes proof.** After `VACUUM` + `wal_checkpoint(TRUNCATE)` the demo
  reads the SQLite file directly and counts occurrences of the credential, the
  PNG base64 sample and the captured ciphertext: `>0` before, `0` after.
- **Hygiene.** Only `demos/multimodal-vl-recall/**` is touched; the demo depends
  on `@mocaos/cortex-core` and Node/Bun built-ins only.

## Files

```
src/png.ts         zero-dep PNG encoder (deflate + CRC32 + tEXt metadata)
src/scenario.ts    three diagram fixtures, bilingual probes, forbidden tokens
src/run.ts         ingest → recall (en/de) → crypto-shred → raw-bytes audit
test/             PNG structure + end-to-end demo assertions
results/          latest-report.json (regenerated on every run)
```

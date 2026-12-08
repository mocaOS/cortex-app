---
name: migrate-v1
version: "2.0.0"
description: Use this skill to move a Cortex v1 corpus into v2 — prepare the Neo4j/FastAPI ZIP export, run cortex import-v1, resolve embedding and dimension mismatches, re-provision credentials, and verify the result.
category: features
status: active
license: Apache-2.0
---

# Migrate v1 → v2

Cortex v1 was a Neo4j + FastAPI stack with documents, chunks, entities, communities, and
API keys. v2 has evidence, beliefs, entities, relations, scopes, and principals. The
importer maps the first into the second losslessly where the data exists, and names what
it cannot carry.

```bash
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --dry-run
cortex import-v1 ./cortex-v1-export.zip --scope team_archive
```

## What you probably got wrong

1. **The v1 ZIP is NDJSON, not a Neo4j dump.** Expect `manifest.json`, document records,
   chunk records, entity records, retired entities, relationship records with claim sets,
   community records, collection records, and file blobs. A raw `neo4j-admin dump` is not
   importable.
2. **Chunks do not survive as chunks.** Chunk text becomes evidence; chunk embeddings are
   re-derived with the v2 embedder, because the v1 vector dimension and model are frozen
   in the ZIP and usually differ from yours.
3. **Embedding mismatch is a hard stop, not a warning.** If `manifest.embedding.dim` does
   not match the target, the importer refuses to fabricate similarity and queues a
   re-embed instead.
4. **API keys, webhooks, and git connectors are not in the export.** v1 did not export
   instance state. You re-provision them.
5. **Retired v1 entities become tombstones, not rows.** That is what preserves the v1
   deletion semantics — an entity an operator retired must not reappear because a chunk
   still mentions it.

## Step 0 — Before you touch anything

```bash
# On the v1 instance
npx @mocaos/cortex@1 export --out ./cortex-v1-export.zip
unzip -l ./cortex-v1-export.zip | head -40
jq '.version, .embedding, .counts' <(unzip -p ./cortex-v1-export.zip manifest.json)
```

Record: v1 app version, embedding model + dimension, document/chunk/entity/relationship/
community/collection counts, export date. These are your acceptance numbers.

```bash
# On the v2 target
npx @mocaos/cortex init
npx @mocaos/cortex status
npx @mocaos/cortex doctor
```

Create the target scope first. Import never creates scopes implicitly — a typo would
otherwise spray a corpus into the wrong place:

```bash
cortex scopes create team_archive --kind team
```

## Step 1 — Dry run

```bash
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --dry-run
```

The dry run parses every record type, validates signatures where present, resolves the
embedding plan, and prints:

```
records:  documents=412 chunks=18_331 entities=2_904 relationships=6_120
          communities=37 collections=6 retired_entities=58 files=398
plan:     evidence=18_331 beliefs=6_157 (relationships) + 37 (communities)
          entities=2_904 tombstones=58
embedding: v1=text-embedding-3-small/1536  v2=cortex-ngram-hash-v2@256
           action=reembed (queued, ~18k vectors)
warnings: 3 chunks without document_id (orphaned, will be recorded as unattached evidence)
          webhooks=7 not exported by v1 — re-provision
```

Do not skip this step. It is where you discover the corpus is twice the size you assumed.

## Step 2 — Mapping

| v1 record | v2 result |
|---|---|
| Collection | Scope (kind copied; `private` for uncategorised) |
| Document | Evidence per chunk, `source_uri` set to the v1 file path, `source_class` from the export |
| Chunk | Evidence row with full chunk text (not a pointer), `valid_at` from the document date |
| Entity | Entity node + a `entity` belief per type/description claim |
| Retired entity | Tombstone on the normalized name, reason `v1_retired` |
| Relationship (with claim set) | `relation` belief, `derived_from` the supporting chunk evidence, quotes from claims |
| Community | `community` belief summarizing member entities; members linked by `about` edges |
| File blob | Stored alongside evidence, hashed, retrievable by `source_uri` |
| API key / webhook / git connector | Not imported; re-provision |

`recorded_by` is the importing principal; `asserted_by` preserves the v1 author when the
export carries it. Integrity maps as: v1 LLM-extracted relationships → `agent_derived`;
human-entered → `verified_internal`; crawled web → `untrusted_external`.

## Step 3 — Import

```bash
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --reembed
```

Phases, each resumable by rerunning the same command:

1. **evidence** — insert chunks as signed evidence, batch-signed under the importing
   principal key.
2. **entities** — resolve names deterministically (confusable-folded), record aliases.
3. **beliefs** — relationships and communities; each assert goes through the verifier, so
   a v1 relationship whose quote is not in the chunk fails visibly rather than silently
   becoming a fact.
4. **tombstones** — retired entities, before any belief pass that could re-create them.
5. **reembed** — derive v2 vectors; progress is printed and resumable.
6. **verify** — counts, audit chain, recall smoke tests.

## Step 4 — Embedding verification

```bash
cortex embed status
cortex recall "a phrase you know exists in the corpus" --scope team_archive --k 3
```

- `embedder_id` and `dim` must match the target config. If you imported with
  `--reembed`, confirm the job finished (`pending=0`).
- Dense-only recall quality will differ from v1. Hybrid recall with BM25 + PPR usually
  recovers the difference; measure before changing embedders.
- If you must keep v1 embeddings (for comparison), import with `--keep-v1-vectors`; those
  rows are marked with the v1 `embedder_id` and are never compared against v2 vectors.
  They are useful for an A/B audit, not for production recall.

## Step 5 — Credentials and instance state

Re-provision:

| v1 | v2 |
|---|---|
| `ADMIN_API_KEY` env | Ed25519 principal + curator principal (`/auth/SKILL.md`) |
| API keys (`cortex_ro_`, `cortex_rw_`, `cortex_pub_`) | Scoped keys bound to principals and scopes |
| Webhooks | `cortex_watch` consumers or replica sync; run a poller if a receiver must be pushed |
| Git connectors | Re-create as ingestion scripts using `cortex record` |
| x402 monetised keys | Archived with the `x402` skill; mint a read-only key for the same surface |

Never copy v1 API key strings into v2 and expect them to work. Prefixes and permission
models changed.

## Step 6 — Verify

```bash
cortex status                        # counts should match the dry-run plan
cortex audit verify                  # hash chain intact end to end
cortex recall "known fact A" --scope team_archive
cortex recall "known fact B" --scope team_archive
cortex graph --seed ent_<known> --depth 2
```

Acceptance checklist:

- [ ] Evidence count equals v1 chunks minus declared orphans
- [ ] Relation belief count equals v1 relationships that passed quote verification, and
      every rejection has a reason in the import log
- [ ] Retired entities never appear in recall results
- [ ] `cortex audit verify` exits 0
- [ ] Three known facts are retrievable with `cited: true`
- [ ] A known-deleted fact returns `nothing_known`

## Rollback

Import writes only into the named scope. To roll back, forget the scope's claims and
restore from the pre-import backup:

```bash
cortex backup --out ~/backups/pre-import.db   # take this before step 3
cortex restore --from ~/backups/pre-import.db --yes
```

Deleting the scope is not enough if you imported into an existing one — restore the
backup.

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `manifest_not_found` | Raw Neo4j dump, not a v1 export | Re-export with the v1 CLI |
| `embedding_dim_mismatch` | v1 dim ≠ target dim | `--reembed`, or `--keep-v1-vectors` for audit |
| Thousands of `quote_not_found` | v1 relationships cite text not in the chunk | Inspect the import log; those relations are skippable |
| Retired entity reappears | Tombstones imported after beliefs | Rerun; tombstone phase runs first |
| Import slow | Single-threaded batch signing | Expected; batches of 500, resumable |
| `scope_not_found` | Forgot `cortex scopes create` | Create the scope, rerun |
| Recall weak after import | Re-embed not finished | `cortex embed status`, wait for `pending=0` |

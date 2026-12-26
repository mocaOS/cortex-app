---
name: migrate-v1
version: "2.0.0"
description: Use this skill to move a Cortex v1 corpus into v2 — prepare the Neo4j/FastAPI ZIP export, stop the daemon for a single-writer import, pass --env-file with the daemon's embedding configuration, run the streaming batched checkpointed cortex import-v1, resolve the fail-closed embedder mismatch, re-provision credentials, and verify the result.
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
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --env-file ~/.config/cortex/cortex.env
```

## What you probably got wrong

1. **The v1 ZIP is NDJSON, not a Neo4j dump.** Expect `manifest.json`, document records,
   chunk records, entity records, retired entities, relationship records with claim sets,
   community records, collection records, and file blobs. A raw `neo4j-admin dump` is not
   importable.
2. **Chunks do not survive as chunks.** Chunk text becomes evidence; chunk embeddings are
   re-derived with the v2 embedder, because the v1 vector dimension and model are frozen
   in the ZIP and usually differ from yours.
3. **Embedding mismatch is a hard stop, not a warning.** If `manifest.embedding_model`
   and `manifest.embedding_dimension` — or the vectors already in the target scope — name a
   real embedding space and the active embedder is the default hash fallback
   (`cortex-ngram-hash-v2@256`), the importer fails closed with
   `v1_import.embedder_mismatch`. Pass `--env-file <path>` with the daemon's
   `CORTEX_EMBEDDING_*` configuration, or opt in explicitly with
   `--allow-default-embedder`. Never fabricate similarity.
4. **API keys, webhooks, and git connectors are not in the export.** v1 did not export
   instance state. You re-provision them.
5. **Retired v1 entities become tombstones, not rows.** That is what preserves the v1
   deletion semantics — an entity an operator retired must not reappear because a chunk
   still mentions it.
6. **The daemon must be stopped before an offline import.** One SQLite file has exactly one
   writer. A running `cortex serve` and an `import-v1` against the same `cortex.db` either
   block each other on the write lock or interleave batches with live writes.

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
curl -sS http://127.0.0.1:8787/health | jq '{status, version, capabilities, embedder: .models.embedder}'
```

`GET /health` is a pure read-only probe: it records no usage, takes no WAL write lock, and
returns the model-space ids the daemon actually uses. That is how you confirm the target
before importing. Where available, `cortex doctor --offline --json` checks local
target configuration; it doesn't establish the remote daemon's model identity.

Create the target scope first. Import never creates scopes implicitly — a typo would
otherwise spray a corpus into the wrong place:

```bash
cortex scopes create team_archive --kind team
```

Stop any running daemon that holds the same database open, so the import is the only
writer:

```bash
systemctl --user stop cortex.service     # or: pkill -f "cortex serve"
```

## Step 1 — Dry run

```bash
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --dry-run --json
```

The dry run parses every record type by **streaming** the archive (it never materializes
the whole NDJSON in heap), validates signatures where present, resolves the embedding
plan, and prints:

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
cortex import-v1 ./cortex-v1-export.zip --scope team_archive \
  --env-file ~/.config/cortex/cortex.env
```

`--env-file <path>` loads the daemon's embedding environment (`CORTEX_EMBEDDING_*` and
the shared `CORTEX_LLM_*` pair) from a file before writing, so the offline import embeds in
the same space the daemon will search. It is a CLI flag, not a new `CORTEX_*` variable.

The import is streaming, batched and checkpointed:

1. **Streaming reader.** `manifest.json` and every NDJSON section are inflated one ZIP
   entry at a time, line by line; unused v1 `embedding` float arrays are dropped on parse
   unless the run keeps them. Each stream records a compact provenance entry
   (`sha256`, `bytes`, `records`, `fileName`) instead of storing megabytes of raw NDJSON
   as evidence plaintext.
2. **Batched phases.** Phases run in order — documents, chunks, entities, relationships,
   communities, retired — in bounded 500-row transactions, with scope-degree recomputation
   deferred once to the end of the relations phase.
3. **Checkpointed resume.** Progress is written per batch to `import_checkpoints`
   (`import_id`, `scope_id`, `phase`, `cursor`, `rows_done`, `updated_at`). Re-running the
   exact same command after a crash resumes from the last completed cursor; re-running a
   finished archive is idempotent (`already_imported: true`, no writes).

What each phase does:

- **evidence** — insert chunks as signed evidence, batch-signed under the importing
  principal key.
- **entities** — resolve names deterministically (confusable-folded), record aliases.
- **beliefs** — relationships and communities; each assert goes through the verifier, so
  a v1 relationship whose quote is not in the chunk fails visibly rather than silently
  becoming a fact.
- **tombstones** — retired entities, before any belief pass that could re-create them.
- **vectors** — derive v2 vectors under the configured embedder; progress is printed and
  resumable.
- **verify** — counts, audit chain, recall smoke tests.

### Fail-closed embedder guard

Before the first write, the importer reads `manifest.embedding_model` and
`manifest.embedding_dimension` **and** inspects the vectors already in the target scope.
If either declares a non-hash space while the active embedder is the zero-config hash
fallback (`cortex-ngram-hash-v2@256`), it stops with `v1_import.embedder_mismatch` and
prints the remedy:

```bash
# correct: the same embedding configuration the daemon uses
cortex import-v1 ./cortex-v1-export.zip --scope team_archive \
  --env-file ~/.config/cortex/cortex.env

# deliberate opt-in to the hash fallback (scratch / comparison imports)
cortex import-v1 ./cortex-v1-export.zip --scope team_archive --allow-default-embedder
```

`--dry-run` reports the same mismatch without writing. Do not "fix" it by importing the
hash space and hoping dense recall recovers — it does not, and hybrid recall only masks
part of it.

## Step 4 — Embedding verification

The offline import is finished, so restart the daemon before the HTTP probes below:

```bash
systemctl --user start cortex.service

# what space the daemon will search
curl -sS http://127.0.0.1:8787/health | jq '.models.embedder'

# backfill or confirm vectors in place (non-destructive, resumable)
curl -sS -X POST http://127.0.0.1:8787/v1/reembed \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"team_archive"}'
curl -sS http://127.0.0.1:8787/v1/reembed/status?scope=team_archive

cortex recall "a phrase you know exists in the corpus" --scope team_archive --k 3
```

- The embedder id and dimension the import used must equal the daemon's `models.embedder`.
  If they differ, `POST /v1/reembed` rebuilds the scope in place; it never re-uploads and
  never compares the two spaces.
- Dense-only recall quality will differ from v1. Hybrid recall with BM25 + PPR usually
  recovers the difference; measure before changing embedders.
- If you kept the v1 vectors for an A/B audit, they stay stamped with the v1 `embedder_id`
  and are never compared against v2 vectors. They are useful for a comparison, not for
  production recall.

## Step 5 — Credentials and instance state

Re-provision:

| v1 | v2 |
|---|---|
| `ADMIN_API_KEY` env | Ed25519 principal + curator principal (`/auth/SKILL.md`) |
| API keys (`cortex_ro_`, `cortex_rw_`, `cortex_pub_`) | Scoped keys bound to principals and scopes |
| Webhooks | `cortex_watch` consumers or replica sync; run a poller if a receiver must be pushed |
| Git connectors | Re-create as ingestion scripts using `cortex record` |
| x402 monetised keys | Dropped in v2; mint a scoped read-only key for the same surface |

Never copy v1 API key strings into v2 and expect them to work. Prefixes and permission
models changed.

## Step 6 — Verify

```bash
curl -sS http://127.0.0.1:8787/health | jq '{scopes, evidenceCount, beliefCount}'
cortex health --json                 # counts should match the dry-run plan
cortex verify --scope team_archive   # Ed25519 audit hash chain intact end to end
cortex recall "known fact A" --scope team_archive
cortex recall "known fact B" --scope team_archive
cortex graph --entity ent_<known> --depth 2 --scope team_archive
```

Acceptance checklist:

- [ ] Evidence count equals v1 chunks minus declared orphans
- [ ] Relation belief count equals v1 relationships that passed quote verification, and
      every rejection has a reason in the import log
- [ ] Retired entities never appear in recall results
- [ ] `cortex verify` exits 0
- [ ] Three known facts are retrievable with `cited: true`
- [ ] A known-deleted fact returns `nothing_known`
- [ ] The daemon was restarted after the offline import and serves the imported scope
      (`systemctl --user start cortex.service`)

## Rollback

Import writes only into the named scope. To roll back, forget the scope's claims and
restore from the pre-import backup. Take the backup with the **daemon stopped**, so the
copy is not an unrecovered WAL:

```bash
# before step 3, with cortex serve stopped
systemctl --user stop cortex.service
cp -a ~/.cortex ~/backups/pre-import-$(date +%F)

# rollback: stop the daemon, restore the whole directory, restart
systemctl --user stop cortex.service
rm -rf ~/.cortex && cp -a ~/backups/pre-import-2026-12-11 ~/.cortex
systemctl --user start cortex.service
```

Copying the directory (`cortex.db`, its `-wal`/`-shm` siblings and `identity.json`) is the
backup — there is no dedicated backup or restore verb. Deleting the scope is not
enough if you imported into an existing one; restore the backup.

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `manifest_not_found` | Raw Neo4j dump, not a v1 export | Re-export with the v1 CLI |
| `v1_import.embedder_mismatch` | Archive or scope declares a real embedding model; active embedder is the hash fallback | `--env-file <path>` with the daemon's `CORTEX_EMBEDDING_*`, or `--allow-default-embedder` deliberately |
| `embedding_dim_mismatch` | v1 dim ≠ target dim | Configure the matching embedder, or keep the archive vectors and re-embed with `POST /v1/reembed` |
| `database is locked` | A `cortex serve` daemon still holds the same SQLite file | Stop the daemon, then rerun the import |
| Import interrupted | Process killed or host rebooted | Rerun the same command; it resumes from the last `import_checkpoints` cursor |
| Thousands of `quote_not_found` | v1 relationships cite text not in the chunk | Inspect the import log; those relations are skippable |
| Retired entity reappears | Tombstones imported after beliefs | Rerun; tombstone phase runs first |
| Import slow | Single-threaded batch signing | Expected; batches of 500, resumable |
| `scope_not_found` | Forgot `cortex scopes create` | Create the scope, rerun |
| Recall weak after import | Re-embed not finished, or the wrong embedder space | Check `/health` `models.embedder` and `GET /v1/reembed/status`, wait for completion |

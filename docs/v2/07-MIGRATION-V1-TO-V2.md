# 07 — Migration: v1 to v2

**Status:** normative. The importer is `cortex import-v1`; the exporter is `cortex export`.
**Depends on:** `02-RECORD-AND-DERIVATION-MODEL.md` (records, gateway, tombstones), `03-RETRIEVAL-AND-GRAPH-ENGINE.md` (vectors, FTS), `05-SWARM-ACCOUNTABILITY-AND-SECURITY.md` (cascade, crypto-shredding).

Two jobs, one document:

1. **`v1-import`** — read a Cortex v1.0 library ZIP and produce v2 Evidence, Beliefs, Entities, Relations, Scopes, with no silent loss and an explicit report of what could not come across.
2. **v2 export** — a full-fidelity, portable, signed export that a v2 instance can ingest and that a third party can verify without Cortex.

The honest framing up front: **v1's ZIP is a knowledge snapshot, not an instance snapshot.** It carries documents, chunks + embeddings, entities, retired entities, relationships with claim sets, communities, collections, merge history, system meta, skills and original files. It does **not** carry API keys, sessions, git connections, webhooks, apps/app storage/tasks/grants, x402 config/earnings, usage/analytics, or admin config. A migration is therefore *knowledge import plus credential re-provisioning*, and §6 is as load-bearing as §3.

---

## 1. The v1 export, exactly

`EXPORT_VERSION = "1.0"`, admin-only, `ZIP_DEFLATED`/Zip64. Every data section is **NDJSON**, streamed record by record (batch 500), so embeddings never buffer.

```
manifest.json           {version, export_date, embedding_model, embedding_dimension,
                         stats:{document,chunk,entity,relationship,community,collection,skill_count}}
documents.ndjson        Document{.*}
chunks.ndjson           {"chunk": Chunk{.*}, "document_id": id}
entities.ndjson         Entity{.*}
retired_entities.ndjson RetiredEntity{.*}
relationships.ndjson    Relationship{.*}
communities.ndjson      Community{.*}
community_members.ndjson{community_id, entity_name}
collections.ndjson      Collection{.*}
collection_members.ndjson{collection_id, document_id}
chunk_mentions.ndjson   {chunk_id, entity_name}
merge_history.ndjson    MergeHistory{.*}
system_meta.ndjson      {key, value}
skills.ndjson           Skill{.*}
skills/<id>/…           SKILL.md, tools.json, config.json (secret-typed fields stripped)
files/<doc_id><ext>     original upload bytes
```

Facts the importer must reproduce (not "improve"):

| v1 behaviour | Consequence for import |
|---|---|
| `version != "1.0"` → **warning only** | v2 warns and proceeds if the sections parse; refuses only on schema failure |
| missing `manifest.json` or non-ZIP → fail | v2 fails before any write |
| guards count NDJSON lines **before** any destructive step | v2 plans counts before mutating |
| `mode=clean` refuses a non-empty target; `mode=replace` resets | v2 maps to `--mode clean\|merge\|replace`, scoped |
| embedding model **and** dimension compared → warn, `embedding_compatible=false`, vectors imported as-is | v2 re-embeds by default (§4); never imports a vector it cannot compare |
| documents forced `processing_status="completed"`, `file_path` remapped | v2 preserves the original path in metadata; the authoritative payload is the file bytes |
| nodes `CREATE … SET n = $props` (no MERGE), relationships replayed one by one incl. claim lists | v2 preserves claim sets in `derived_from` and records parallel-edge multiplicity |
| missing sections skip silently | v2 skips with a warning row in the report |
| skills restored under slug-validated dirs, secrets blank | v2 stores them as evidence + `requires_reentry[]` |

---

## 2. Record mapping (normative)

IDs: v1 ids are preserved in `metadata.v1_id`; v2 generates its own `ev_`/`bl_`/`ent_`/`rel_` ids so content addressing is uniform. A lookup index `v1_id → v2_id` is built first and used for every reference.

### 2.1 Collections → scopes

v2 has three scope kinds (`private`, `team`, `org`) and no collection table. Two modes:

- **`--scope sc_target` (default):** everything lands in one scope. Each record keeps `metadata.v1_collection_ids[]` and `metadata.v1_collection_names[]`.
- **`--split-collections`:** one scope per v1 collection, `kind: "private"` by default (or `--collection-kind team --collection-policy …`). A document that belonged to several collections lands in the **first** (by `created_at`, then id) and is cross-listed in `metadata.v1_collection_ids[]`; it is **not** copied, because a copy would be a second scope the deletion cascade cannot reach. Orphan documents (no collection) go to `--orphan-scope` (default: the target scope).

Scope policy for imported team/org scopes is chosen at import, not inferred:

```bash
cortex import-v1 export.zip --mode merge --scope sc_team --scope-kind team \
  --policy min_distinct_principals=1,min_distinct_evidence_roots=1
```

`min_* = 1` is the honest default for migrated libraries: v1 had no acceptance policy, so imported content is `accepted` as it was in v1. Setting 2 would silently demote every migrated belief to `proposed` and change recall results. The report states which policy was used and what it implies.

### 2.2 Documents → evidence (document root)

| v1 field | v2 |
|---|---|
| id | `metadata.v1_id`, and the id of the document evidence root |
| `files/<doc_id><ext>` bytes | evidence payload, `media_type` from extension, `content_hash = sha256(bytes)` |
| `completed_file_sha256` | cross-check; mismatch → warning, imported anyway with `metadata.hash_mismatch: true` |
| filename | `title`, `metadata.filename` |
| file_type, file_size | `metadata.*` |
| source, source_key | `source_uri` (normalized) or `metadata.source` |
| upload_date | `retrieved_at`, `recorded_at` |
| valid_at / invalid_at (absent in v1) | `valid_at = upload_date`, `invalid_at = null` |
| processing_status, progress_*, content_status/note | `metadata.v1_processing_*` |
| git_* fields | `metadata.git_*`; also emitted as `source_class: "repo_file"` evidence provenance if `git_blob_sha` present |
| claims_version, completed_config_hash, delta_in_progress, delta_orphan_candidates | `metadata.v1_*` (informational; v2 recomputes) |
| — | `source_class: "human_document"` if file bytes exist, else `"import_v1"` |
| — | `integrity_level: "verified_internal"` (human upload; see §2.11 for the raise rule) |
| — | `channel: "import"`, `machine_id` of the importing host |

If a document has no `files/` entry (text-only or lost blob):

- payload = ordered chunks joined with `\n\n` (UTF-8), `media_type: "text/plain"`, `metadata.reconstructed: true`, `metadata.reconstructed_from_chunks: n`.
- The document root is still created, so chunk derivation and deletion cascade work.

### 2.3 Chunks → evidence + derivation + vectors

A chunk is *derived* evidence: verbatim text extracted from a document. It must be recallable and citable, and it must die when the document dies.

```json
// evidence record for chunk h_9f2…
{ "evidence_id": "ev_…",
  "content": "<chunk text verbatim>",
  "source_class": "human_document",
  "source_uri": "cortexv1:document:<doc_id>#chunk=<chunk_index>",
  "asserted_by": null, "recorded_by": "pr_import",
  "retrieved_at": "<manifest.export_date>",
  "valid_at": "<document.upload_date>", "invalid_at": null,
  "scope_id": "sc_target",
  "integrity_level": "verified_internal",
  "metadata": { "v1_id": "<chunk id>", "v1_document_id": "<doc id>",
                "chunk_index": 12, "content_hash": "<v1 content_hash>",
                "needs_reembed": false, "v1_embedding_model": "…", "v1_embedding_dimension": 768 },
  "channel": "import" }
```

and a **derivation row** `child = chunk evidence, parent_type = "evidence", parent = document evidence, edge_strength = "strict"`. This is the only way chunk death follows document deletion; the importer writes it through `WriteGateway.import_record` (which is allowed to create evidence-to-evidence derivations; `assertBelief` is not).

Content-addressed v1 chunk ids (`{doc}_chunk_h{sha256[:16]}`) map 1:1 and make re-import idempotent: the same chunk text under the same document yields the same evidence id.

`chunk.embedding`:

- if `null`/absent → no vector; `metadata.needs_reembed: true`.
- if present → **re-embedded by default** (§4). v1 vector kept in `metadata.v1_embedding` only when `--keep-vectors` (compressed base64), never in the searchable `vectors` table.

### 2.4 Entities → entity node + entity belief

| v1 | v2 |
|---|---|
| name | `entities.name`, belief `content` = `"<name> — <description>"` |
| type | `entities.type`, `metadata.entity_type` |
| description | belief text + `metadata.description` |
| aliases | `entities.aliases[]` |
| mention_count | `entities.mention_count` (recomputed from imported mentions; v1 value kept in `metadata.v1_mention_count`) |
| curated_at | `metadata.curated_at`; curated entities are `integrity_level: "verified_internal"` |
| embedding | re-embedded from name+description (or kept as legacy, §4) |
| created_at/updated_at | `recorded_at` / `metadata.v1_updated_at` |
| — | belief `kind: "entity"`, `claim_key: "entity:<normalized name>"`, `derived_from` = evidence of mentioning chunks (§2.7) |
| — | standing per scope policy; `accepted` when policy thresholds are 1 |

An entity with **no surviving mention** (orphan after v1 cleanup) is still anchored: it derives from the import's **manifest evidence** — one evidence record per archive holding the `entities.ndjson` rows (`source_class: "import_v1"`, `channel: "import"`) — so it has a citation, but no chunk supports its claim. It is marked `metadata.mentionless: true` and stands `proposed` in team/org (there is nothing to verify it against). `cortex_graph why` shows the manifest parent. This is honest: v1 kept it, v2 keeps it but labels it.

### 2.5 Retired entities → retracted, revivable

- belief `kind: "entity"`, `standing: "retracted"`, `expired_at = retired_at` (ISO text parsed; unparseable → `recorded_at` + warning), `invalid_at = retired_at`.
- `metadata.retired_from_document`, `metadata.v1_curated_state`.
- **No tombstone.** v1 revives a retired entity when its name or alias is re-extracted; a tombstone would block that forever. This distinction is tested (`tombstone.reextraction_stays_inactive` for rejected values; retire-revive for retired entities).

### 2.6 Relationships → relation beliefs with claim sets

A v1 edge carries claim sets (`source_document_ids`, `source_chunk_ids`) and is written with `CREATE`, so parallel edges with different claims exist. v2 has one belief per claim-keyed relation.

Grouping rule (default): group by `(normalized source, rel_type, normalized target, normalized description)`. Union the claim sets into one belief:

```json
{ "kind": "relation",
  "claim_key": "rel:<src>:<rel_type>:<tgt>",
  "content": "<description or '<src> <rel_type> <tgt>'>",
  "relations": [{ "source": "<src>", "target": "<tgt>", "rel_type": "<rel_type>",
                  "description": "<desc>", "confidence": 0.82 }],
  "derived_from": ["ev_chunk_a", "ev_chunk_b", "ev_doc_1"],   // union of claim sets
  "integrity_level": "verified_internal",
  "metadata": { "v1_relationship_ids": ["…","…"], "parallel_edge_count": 2,
                "extraction_method": "llm", "weight": 1.0, "extracted_at": "…" } }
```

- `--keep-parallel-edges` instead creates one belief per v1 edge with `metadata.parallel_edge_index` and the same `claim_key`; they then corroborate each other and recall shows one relation with `distinct_evidence_roots` ≥ 2. Both modes are lossless; the default is cheaper.
- A relationship whose `source_chunk_ids` are all missing becomes `derived_from: [document evidence]` from `source_document_id`, or derives from the archive's manifest evidence if neither exists (never unanchored — a belief with no parent is not admitted).
- `confidence` maps to `metadata.confidence`; v2 standing is independent (§2.11). Do not translate confidence into standing.

### 2.7 Chunk mentions → mention edges

`{chunk_id, entity_name}` becomes an `entity_links` row plus a **weak** derivation edge `entity belief ← chunk evidence`. Weak because a mention is not an assertion: retracting one chunk must not retract an entity that forty other chunks mention (StateGraph counterfactual survival). The importer writes mentions *before* relationship grouping so mention-derived support is available.

### 2.8 Communities → community beliefs + weak member edges

| v1 | v2 |
|---|---|
| id | `metadata.v1_id` |
| name | `content` prefix, `metadata.name` |
| summary | belief `content` (the summary text) |
| entity_count | `metadata.entity_count` (recomputed) |
| collection_id | `metadata.v1_collection_id` |
| community_members | `metadata.members[]` + **weak** derivation edges member entity beliefs → community belief |

Weak edges mean: if the only support for a community came from a retracted chunk, the community is withdrawn and a `rebuild_summary` work order is enqueued citing the surviving evidence. If other support survives, the community survives and the report lists it in `surviving_independent_ids`.

Communities are `kind: "community"`, `claim_key: "community:<v1 id>"`, `integrity_level` = min(parents). A community built from `untrusted_external` pages stays untrusted, however good the summary reads.

### 2.9 Merge history → superseded + audited

`MergeHistory` (entity A merged into B):

- B gets `metadata.merged_from[]` += A, and an entity alias for A's name.
- A's belief becomes `standing: "superseded"`, `superseded_by: B`, `metadata.merge_locked: true`.
- Audit entry `action: "merge"`, `subject_ids: [A, B]`, through the gateway.
- No tombstone: a merge is not a rejection, and a later curated split must be possible.

### 2.10 System meta, skills, files

- `system_meta` → scope `metadata.v1_system_meta` (pass-through, never executed) + `metadata.v1_export_date`.
- `skills.ndjson` + `skills/<id>/` → evidence records (`source_class: "import_v1"`, `media_type` per file) plus `metadata.skills[]` with `skill_id`, `directory_path`, `config_schema`. Secret-typed fields are blank; every blank secret is listed in `requires_reentry[]`. `--install-skills <dir>` optionally copies `SKILL.md` dirs into `$CORTEX_HOME/skills/` (slug-validated); the default is store-only, because v1 skills target the v1 API.
- `files/<doc_id>` → the document evidence payload; the bytes are also written to the content-addressed blob store (`blobs/<sha256>`), so two documents with identical bytes share one blob.

### 2.11 Standing and integrity on import

| Source | integrity_level | standing (default policy) | standing (policy `min_*=1`) |
|---|---|---|---|
| document / chunk evidence | `verified_internal` | n/a | n/a |
| entity/relation/community from chunks | min(parents) = `verified_internal` | `proposed` | `accepted` |
| entity with no mention | `verified_internal` (manifest evidence), `mentionless` | `proposed` | `proposed` |
| retired entity | `verified_internal` | `retracted` | `retracted` |
| merged-away entity | `verified_internal` | `superseded` | `superseded` |

Rationale: v1 had no standing, so importing everything as `proposed` would change every recall answer. `accepted` is the faithful translation *when the operator chooses the v1-equivalent policy*; the report prints the choice. Integrity is `verified_internal` because a human uploaded the document — **not** `trusted_human`, which is reserved for a human asserting the content itself.

---

## 3. Import algorithm

### 3.1 CLI

```bash
cortex import-v1 <export.zip|ndjson-dir> \
  [--scope sc_target] [--scope-kind private|team|org] \
  [--mode merge|clean|replace]          # default merge
  [--split-collections] [--orphan-scope sc_x] [--collection-kind …] \
  [--policy k=v,…] \
  [--reembed always|keep|none]          # default always
  [--keep-parallel-edges] [--keep-vectors] \
  [--include-files|--no-files] \
  [--install-skills <dir>] \
  [--max-records N] [--max-bytes N] [--max-entities N] \
  [--dry-run] [--force] [--json]
```

Exit codes: `0` success (warnings allowed), `1` import error, `2` usage, `3` refused by a guard or embedding policy, `4` partial (records imported, verify failed).

### 3.2 Phases (nothing destructive before phase 5)

```
1 validate    zip readable, manifest present & parseable, version warning if != 1.0
2 plan        count every NDJSON line, sum file bytes, list sections present/missing,
              detect duplicate v1 ids, build v1→v2 id map, estimate re-embed time
3 guards      counts/bytes/entities under limits; target empty (clean) or exists (merge/replace);
              scope existence/policy; embedder configured if reembed != none;
              zip-slip / traversal / decompression-bomb checks
4 dry-run     (--dry-run stops here) full report: counts, mapping, warnings, requires_reentry,
              policy chosen, re-embed estimate, sample 5 mapped records per section
5 scope       create/verify scope + policy (replace: reset ONLY this scope)
6 principals  register the importing principal if absent
7 documents   evidence roots (+ one archive manifest evidence) (+ blobs)
8 files       attach bytes, verify completed_file_sha256 where present
9 chunks      evidence + strict derivations + vectors (re-embed/keep/none)
10 entities   nodes + beliefs (+ aliases, curated metadata)
11 retired    retracted beliefs, no tombstone
12 mentions   weak entity←chunk derivations, entity_links
13 relations  group/parallel, claim sets, weak/strict derivations
14 communities+ weak member edges
15 merge      supersede + alias + audit
16 meta       system_meta, collections metadata, skills evidence
17 verify     counts vs v1 stats, spot-check 50 quotes verbatim, tombstone scan,
              FTS/vector rebuild, audit chain verify
18 summary    V1ImportSummary
```

`--mode`:

| Mode | Behaviour |
|---|---|
| `merge` (default) | additive; exact-duplicate evidence is idempotent; conflicting claim keys become `contested`; safe to re-run |
| `clean` | target scope must be empty, else exit 3 |
| `replace` | reset **the target scope only** (evidence, beliefs, derivations, vectors, FTS, tombstones, work orders; not other scopes, not keys) |

Idempotency: `import_id = sha256(zip)` stored in scope metadata. Re-running the same archive with `merge` is a no-op except the report (`already_imported: true`); `--force` re-runs and relies on content addressing.

### 3.3 `V1ImportSummary`

```json
{
  "import_id": "sha256:…",
  "source": { "version": "1.0", "export_date": "2026-11-02T…", "embedding_model": "…", "embedding_dimension": 768 },
  "mode": "merge", "scope_id": "sc_team", "policy": { "min_distinct_principals": 1, "min_distinct_evidence_roots": 1 },
  "counts": {
    "collections": {"in": 4, "out": "4 metadata / 0 scopes"},
    "documents": {"in": 312, "documents_as_evidence": 312, "reconstructed": 2},
    "chunks": {"in": 18244, "evidence": 18244, "vectors_reembedded": 18200, "vectors_none": 44},
    "entities": {"in": 5210, "beliefs": 5210, "mentionless": 37},
    "retired_entities": {"in": 118, "retracted": 118},
    "relationships": {"in": 9012, "beliefs": 7114, "parallel_edges_merged": 1898},
    "communities": {"in": 42, "beliefs": 42},
    "chunk_mentions": {"in": 40122, "edges": 40122},
    "merge_history": {"in": 9, "superseded": 9},
    "skills": {"in": 3, "files": 11},
    "files": {"in": 310, "bytes": 812334455, "deduped": 2}
  },
  "embedding": { "strategy": "reembed", "embedder_id": "cortex-ngram-hash-v2@256", "dimension": 256,
                 "source_model": "…", "source_dimension": 768, "compatible": false },
  "warnings": ["version is '1.0.1', expected '1.0'", "2 documents reconstructed from chunks",
               "37 entities have no surviving mention"],
  "requires_reentry": ["skills/research/tools.json:api_key", "webhook signing secret"],
  "not_exported_by_v1": ["api_keys", "api_sessions", "git_connections", "webhook_endpoints",
                          "apps", "app_storage", "app_tasks", "app_grants", "x402_config",
                          "usage_analytics", "admin_config"],
  "verification": { "count_reconciliation": "ok", "quotes_spot_checked": 50, "quotes_failed": 0,
                    "tombstone_scan": "ok", "fts_rebuilt": true, "audit_chain": "ok" },
  "already_imported": false
}
```

`--json` prints exactly this; the human renderer is derived from it.

### 3.4 Guards and hostile archives

- **Zip-slip / traversal:** every entry name normalized, rejected if absolute, containing `..`, a backslash, a drive letter, or a NUL; extracted paths re-checked after resolution (containment) — v1's `_safe_import_basename` and doc-scoped filenames are inherited as behaviour, not as code.
- **Decompression bomb:** max uncompressed = `--max-bytes` (default 20 GiB) and max compression ratio 200:1; exceed → exit 3 before extraction.
- **Duplicate v1 ids:** first wins, later duplicates become `metadata.duplicate_of`; warning per duplicate.
- **Invalid dates:** unparseable `retired_at`/`upload_date` → fall back to `manifest.export_date` with a warning; never silently drop the record.
- **Missing sections:** skip + warning; never fail.
- **Non-UTF-8 chunk text:** decode with replacement, `metadata.encoding_lossy: true`, warning.

---

## 4. Embeddings: re-embed by default, never mix spaces

The v1 vectors are the irreplaceable payload *and* the most fragile thing in the archive. v1's import keeps wrong-dimension vectors and warns; the result is vectors that exist and can never be compared. v2 refuses to reproduce that.

| Strategy | Behaviour | When |
|---|---|---|
| **`always` (default)** | embed every chunk/entity text with the configured v2 embedder at import; store `embedder_id` + `dim`; v1 vector optionally kept in metadata | always possible, because chunk text is in the archive |
| `keep` | store v1 vector in a `vectors_legacy` table stamped `v1/<model>@<dim>`; searchable only when the query is embedded in the same space (`--allow-legacy-vectors`); `needs_reembed: true` | operator wants fidelity to v1 ranking before re-embedding |
| `none` | no vectors at all; `needs_reembed: true` on every chunk; a `reembed` work order is enqueued | fastest import, worst recall until the order completes |

Rules:

- **Never compare across embedder spaces.** The recall vector leg filters `embedder_id = ?`; a query embedded by the v2 default cannot score a v1 vector.
- **Dimension/model mismatch is reported, not fatal.** `manifest.embedding_model`/`embedding_dimension` are recorded; if they differ from the target embedder, `embedding.compatible: false` and the strategy is explained. Since `always` re-embeds, a mismatch has no effect on recall quality.
- **Refusal case:** `--reembed none --no-vectors` on a 1M-chunk archive with no v2 embedder configured → exit 3 with the exact remedy.
- **Cost is stated before the write:** the plan estimates `chunks × ms_per_chunk` for the configured embedder and prints it in `--dry-run`.
- **Stamping is mandatory:** every stored vector has `embedder_id` and `dim`; a rebuild never compares two spaces. This is what makes a later model upgrade (`--reembed` work orders) safe and findable.

---

## 5. What v1 did not export (and what v2 does instead)

| Not exported by v1 | v2 equivalent | Migration action |
|---|---|---|
| `APIKey` (hashes, scopes, collections) | v2 principals + scoped keys | **re-provision**: `cortex key create --principal pr_x --scope sc_y --role read\|write\|manage`; keys are never portable (hash-only in v1) |
| `ApiSession` | client-side sessions/threads; `threadKey` | nothing to import; re-create in the harness |
| `GitConnection` (tokens, repo, branch) | `cortex connect git --url … --scope …` (token in `~/.cortex/credentials`) | **re-enter credentials**; `metadata.git_*` on documents preserves history |
| `WebhookEndpoint` | `cortex webhook add --event belief.accepted,forget --url …` | **re-create**; v2 emits belief/forget/delta events, not v1 pipeline events |
| Apps + app storage + app tasks + grants | dropped from core; apps are vibecoded around the SDK | **replace**: rebuild the 1–3 apps that mattered against `@mocaos/cortex-client`; export app storage as files if reachable |
| x402 config + earnings | dropped from core | **archive**: CSV export for accounting; not imported into beliefs |
| Usage/analytics | `cortex_graph stats` (measured) | **ignore**; optionally import as `metadata.v1_usage` |
| Admin config / env | `~/.cortex/config.toml` + env | **re-enter**; §5.1 maps the common keys |
| Neo4j constraints/indexes | SQLite schema + migrations | **recreate** automatically on first open |
| Ingest resume state, delta-orphan candidates | v2 re-derives | **ignore**; `metadata.v1_*` preserves the numbers |

### 5.1 Environment/config mapping (the ones that matter)

| v1 | v2 | Note |
|---|---|---|
| `NEO4J_URI`/`NEO4J_USER`/`NEO4J_PASSWORD` | — | dropped; embedded SQLite |
| `ENABLE_REMOTE_MCP` | always on (`cortex serve`) | MCP is the product |
| `ENABLE_APPS`, `/apps/*` | — | dropped |
| `EMBEDDING_MODEL`, `EMBEDDING_DIMENSION` | `CORTEX_EMBEDDER` (`cortex-ngram-hash-v2@256` default; `granite-embedding-97m-multilingual-r2` / `Mozilla/en-de-embedding-distilled` optional) | re-embed on import |
| `RERANKER_SERVICE_URL` | off by default; `CORTEX_RERANK=on` | cross-encoder is an optional arm |
| `ASK_DEADLINE_SECONDS` | `CORTEX_RECALL_DEADLINE_MS` (default 2000) | recall is local and fast |
| `API_KEY` / admin key | `~/.cortex/keys` + scoped keys | no shared admin secret |
| `COLLECTION_*` | scopes + policies | see §2.1 |
| `CHUNKING_STRATEGY` | `CORTEX_CHUNKING=structural\|legacy` | v2 default is structural after a retrieval-quality gate |

### 5.2 Migration runbook (operator)

```bash
# 0. freeze v1 writes, back up
docker compose -f cortex-v1.yml stop backend
cp cortex-v1-export.zip /backups/

# 1. plan (no writes)
cortex import-v1 /backups/cortex-v1-export.zip --scope sc_team --scope-kind team \
  --policy min_distinct_principals=1,min_distinct_evidence_roots=1 --dry-run --json > plan.json

# 2. import into a scratch scope first
cortex import-v1 … --scope sc_scratch --mode clean

# 3. acceptance on the scratch scope
cortex graph stats --scope sc_scratch
cortex recall "exact phrase from a known chunk" --scope sc_scratch --k 5   # must return that chunk id
cortex forget <ev_doc> --scope sc_scratch --dry-run                        # must list chunk + beliefs
cortex audit verify --scope sc_scratch

# 4. promote: re-import into the real scope (idempotent) or rename the scope
cortex import-v1 … --scope sc_team --mode merge
cortex key create --principal pr_ci --scope sc_team --role read
cortex connect git --url https://gitlab.com/acme/docs --scope sc_team
cortex webhook add --event belief.accepted,forget --url https://ops.example/hook

# 5. verify and cut over
cortex audit verify --scope sc_team
cortex export --out cortex-export-v2-$(date -u +%F).zip
```

---

## 6. v2 portable export (`cortex/export@2`)

### 6.1 Guarantees

1. **Lossless** for everything in §6.2: export → import into an empty instance → export again is byte-identical except `manifest.export_id` and `manifest.created_at`.
2. **Verifiable without Cortex**: every record is signed; the manifest lists a SHA-256 per file and the audit head; a third party can verify signatures and the hash chain with a 200-line script and our published JSON Schemas.
3. **Open**: NDJSON + JSON + original blobs; no proprietary container, no database file required, no fee.
4. **Erasable after export**: a `--plaintext` export is a new copy and must be listed in the deletion inventory; `--ciphertext` (default) keeps shredded payloads unreadable.
5. **Portable provenance**: `derivations.ndjson` carries the full DAG, so the importer can rebuild the cascade, not just the rows.

### 6.2 Layout

```
manifest.json
scopes.ndjson
principals.ndjson            # public keys only; private keys never exported
evidence.ndjson              # ciphertext (default) or plaintext (--plaintext)
encryption_keys.ndjson       # only with --include-keys (wrapped by a passphrase)
beliefs.ndjson
derivations.ndjson
entities.ndjson
relations.ndjson
tombstones.ndjson
audit_log.ndjson
work_orders.ndjson
watches.ndjson
intents.ndjson
handoffs.ndjson
replica_heads.ndjson
blobs/<sha256>               # original bytes, content-addressed, deduped
okf/                         # optional OKF v0.2 Markdown projection (--okf)
receipts/                    # optional erasure receipts (--receipts)
```

`manifest.json`:

```json
{
  "format": "cortex/export@2",
  "export_id": "sha256:…",
  "created_at": "2026-12-08T10:00:00.000Z",
  "engine_version": "2.0.0-alpha.1",
  "protocol_version": "2026-07-28",
  "scopes": [{ "id": "sc_team", "kind": "team", "policy": { "…": "…" }, "counts": { "evidence": 18244, "beliefs": 7114 } }],
  "embedders": [{ "id": "cortex-ngram-hash-v2@256", "dim": 256 }],
  "counts": { "evidence": 18244, "beliefs": 7114, "tombstones": 12, "derivations": 29310, "entities": 5210 },
  "max_seq": { "tombstones": 12, "audit": 91822, "evidence": 18244 },
  "audit_head": { "seq": 91822, "entry_hash": "ab…" },
  "files": [{ "path": "evidence.ndjson", "sha256": "…", "bytes": 8123344 },
            { "path": "blobs/9f2…", "sha256": "9f2…", "bytes": 182234 }],
  "options": { "ciphertext": true, "include_keys": false, "okf": true, "receipts": true }
}
```

### 6.3 Export/import rules

- `cortex export --scope sc_team --out x.zip [--plaintext] [--include-keys --passphrase …] [--okf] [--receipts] [--since-seq N]`.
- Import verifies every file hash against the manifest **before** writing, then replays records through `WriteGateway.import_record` in the same order as the replica sync protocol: tombstones first, then evidence, beliefs, derivations, entities, relations, audit, work orders, watches.
- A tombstone with a higher `seq` than the local one retracts locally; content whose hash is on the denylist is rejected (anti-resurrection, `deletion.absent_from_shared_copies`).
- Ciphertext without keys imports fine (payload remains unreadable; hash + signature verify); `--include-keys` is for a full instance move.
- Private keys are **never** in an export. A restore generates new keys for the importing principals and records `metadata.key_reissued: true`; signatures on old records remain verifiable with the exported public keys.
- `--since-seq` produces an incremental bundle (replica sync), not a full export; the manifest marks `incremental: true`.

### 6.4 Round-trip acceptance

| Check | Pass condition |
|---|---|
| `export.reimport_identical` | export → import into empty → export → JSON-normalized corpus identical except `export_id`/`created_at` |
| `export.hash_manifest` | every file hash matches; tampering any byte fails before write |
| `export.signatures_offline` | a standalone verifier validates all records with only `principals.ndjson` |
| `export.audit_chain` | `verifyAuditChain()` on the imported instance equals `audit_head` |
| `export.tombstones_survive` | deleted values are absent after import **and** after a reindex |
| `export.cascade_intact` | forgetting an imported document retracts its chunks and dependent beliefs (derivations came across) |
| `export.no_private_keys` | a scan finds no `privateKeyPem`/`PRIVATE KEY` in the archive |
| `export.okf_roundtrip` | OKF vault edits re-enter as evidence without mutating beliefs |

---

## 7. Failure modes and their exact message

| Situation | Exit | Message / behaviour |
|---|---|---|
| not a ZIP / no manifest | 1 | `not a cortex export: manifest.json missing` |
| version `1.1`/unknown | 0 + warning | `version is '1.1', expected '1.0'; importing with best effort` |
| duplicate v1 ids | 0 + warning | `duplicate document id doc_12; first wins` |
| guard exceeded | 3 | `max_entities exceeded: 5,210 > 5,000 (raise --max-entities)` |
| clean into non-empty scope | 3 | `scope sc_team is not empty (mode=clean)` |
| dimension mismatch, `--reembed always` | 0 | recorded in report; no effect |
| dimension mismatch, `--reembed none` | 3 | `no vector strategy: v1 dim 768 != embedder 256 and --reembed none` |
| zip-slip entry | 3 | `unsafe archive entry: ../../etc/passwd` |
| quote spot-check failure | 4 | `quote mismatch on chunk h_9f2 (v1 content_hash …)` |
| FTS rebuild failure | 4 | `FTS rebuild failed; evidence imported, recall degraded to BM25-only` |
| re-run same archive | 0 | `already_imported: true` (no writes) |

---

## 8. Conformance for migration

| Test | Asserts |
|---|---|
| `v1.import_all_sections` | a synthetic 1.0 archive with every section imports with the reported counts |
| `v1.unknown_version_warns` | `1.0.1` imports; `manifest` absent fails |
| `v1.no_write_before_guards` | a guard failure leaves the target scope byte-identical |
| `v1.claims_preserved` | a v1 edge with two source documents imports with both evidence ids and survives retraction of one |
| `v1.retired_revives` | a retired entity revives on re-extraction; a tombstoned value does not |
| `v1.merge_supersedes` | merge history produces `superseded` + alias + audit, no tombstone |
| `v1.embedding_reembed` | default import produces v2-space vectors; no cross-space comparison occurs |
| `v1.embedding_refusal` | `--reembed none` with incompatible dims exits 3 and writes nothing |
| `v1.deletion_cascade` | forgetting an imported document retracts its chunks and dependent beliefs (`evidence.source_delete_reaches_derived`) |
| `v1.idempotent_reimport` | the same archive twice = one copy, `already_imported: true` |
| `v1.counts_reconcile` | every v1 `stats` number maps to a reported v2 count or a named exclusion |
| `export.roundtrip` | §6.4 all pass on a 100-document fixture |
| `export.incremental` | `--since-seq` bundle applies without duplicating records |

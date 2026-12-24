---
name: cortex-skills
version: "2.2.0"
description: Root skill — the entry point for AI agents building on Cortex, with the capability map, the eight core MCP tools, self-service harness wiring (cortex install plus auto-detection), the complete connectable-sources catalogue, the verified 4-tier ladder (A→D) with its v1 comparison, and the index of every sub-skill.
category: core
status: active
license: Apache-2.0
---

# Cortex Skills (v2)

Cortex is an **accountable institutional knowledge graph** for swarms of agents and
human teams. Every belief traces to Ed25519-signed immutable evidence, every acceptance
names who allowed it under an explicit scope policy, and every correction or deletion
cascades deterministically through derived facts, summaries, vectors, and synced copies.

This file is the root skill. Fetch it first, then fetch only the sub-skill your current
task needs — each one is a self-contained Markdown file with ground-truth detail.

```
cortexskills.org/SKILL.md          ← you are here (root)
cortexskills.org/{skill}/SKILL.md  ← sub-skills, one per capability
cortexskills.org/index.json        ← manifest_version 2: status, version, sha256 + bytes
                                     for every distributable file (active skills only)
```

## What you probably got wrong

1. **Cortex is local-first and zero-Docker.** `npx @mocaos/cortex init` creates a
   SQLite + FTS5 store and a built-in multilingual CPU embedder. No Neo4j, no server LLM
   bill, no API key required. Hub and replica modes are optional.
2. **It is not a vector database with a graph bolted on.** Evidence and beliefs are
   separate records with separate lifecycles. Chunks are gone; recall starts from
   evidence and is augmented by beliefs, entities, and relations.
3. **It is not an app platform.** The v1 in-instance apps host is dropped. Builders
   vibecode apps *around* Cortex over MCP, the SDK, HTTP, or the CLI.
4. **Memory is not append-only.** `forget` takes **exactly one** target — `claim_key`,
   `belief_id`, `evidence_id` or `value` — plus a mandatory `reason`, writes a value-keyed
   tombstone that blocks re-ingestion under any Unicode look-alike, and cascades
   invalidation through every derived artifact (MemoRepair).
5. **Nothing is `true` just because an agent asserted it.** Standing is
   `proposed | corroborated | accepted | contested | superseded | retracted`, and in
   `org` scopes only an off-agent human or curator approval — bound to the payload hash —
   can make a belief `accepted`.
6. **Honest abstention is a feature.** When recall has no grounded evidence it returns
   `nothing_known` instead of a plausible confabulation. Read the flag.
7. **Scope ids have exactly two legal shapes.** `sc_[A-Za-z0-9]{8,32}` or
   `scope[:A-Za-z0-9_:-]{1,64}`. `scope:private` (the default) and
   `scope:team:platform` are valid; `scope_private_default`, `scope_team_platform` and a
   bare `private` are not MCP scope ids. Creating a scope without an explicit `id` yields
   `scope_<16 hex>`, which the MCP validator rejects — always pass `id` in a legal shape.
8. **Reads span scopes; writes do not.** One scope per repository or project
   (`scope:repo-auth`, `scope:repo-billing`). `cortex_recall` searches every authorized scope
   by default (full Cortex, clipped to the API key), narrows with `scope_id` / `scope_ids`, and
   any explicit scope outside the key fails closed (`403 scope_forbidden`). Record, assert,
   forget, watch and work stay strictly single-scope, so no graph edge crosses a scope.

## Sixty-second quickstart

```bash
# 1. Local instance — SQLite + FTS5 + CPU embeddings, no Docker, no API key
npx @mocaos/cortex init
npx @mocaos/cortex health

# 2. Give an agent access — canonical 8-tool stdio MCP server, embedded DB
npx @mocaos/cortex-mcp --transport stdio --db "$HOME/.cortex/cortex.db" --scope scope:private

# 3. Or use the CLI directly
cortex ingest-file notes.md --scope scope:private
cortex recall "what did we decide about the pricing page?"       # all authorized scopes by default
cortex recall "pricing page" --scopes scope:repo-pricing,scope:repo-billing
cortex record "Decision: annual-first pricing page ships 2026-12-15." \
  --source-uri "meeting://2026-12-08/pricing" --source-class human_document --scope scope:private
cortex assert --claim-key pricing_page#layout \
  --content "The pricing page leads with annual plans." \
  --derived-from <ev_id> --quote "annual-first pricing page ships 2026-12-15"
```

The local daemon (`cortex serve`) listens on `http://127.0.0.1:8787` by default and serves
the REST surface plus a JSON-RPC bridge at `/mcp` with **23** tools (14 legacy/core plus 9
operator/read) — `cortex_archive` and `cortex_stats` sit in the 14 legacy/core daemon tools
alongside the 9 operator/read tools, while the canonical standalone `@mocaos/cortex-mcp`
keeps the **8** canonical tools over stdio or its own Streamable HTTP listener; point it at
the same database file with `--db`. Every harness below can use either — pick one surface
per client and stay on it.

## The core MCP tools

| Tool | What it does | Typical call |
|---|---|---|
| `cortex_recall` | Evidence-first hybrid recall across every authorized scope by default (or one scope / a subset), with standing and citations | `{ query, scope_id?, scope_ids?, k?, max_tokens?, min_standing?, as_of_valid?, as_of_recorded?, include_evidence?, include_beliefs?, rerank? }` |
| `cortex_record` | Record immutable signed evidence (text or file) | `{ source_class, content \| content_path, scope_id?, source_uri?, integrity_level?, crypto_shred? }` |
| `cortex_assert` | Assert, corroborate, supersede, or contest a belief | `{ operation, kind, content, derived_from[], claim_key?, quotes?: [{ evidence_id, quote }] }` |
| `cortex_forget` | Tombstone exactly one target; cascade invalidation | `{ reason, claim_key \| belief_id \| evidence_id \| value, scope_id?, crypto_shred?, dry_run? }` |
| `cortex_graph` | Bipartite evidence↔entity↔belief neighbourhood, lineage | `{ mode: "entity" \| "neighborhood" \| "why" \| "contested" \| "stats" \| "audit", entity?, belief_id?, depth?, min_standing?, as_of_valid?, limit? }` |
| `cortex_work` | Atomic work orders and knowledge leases | `{ action: "create" \| "list" \| "get" \| "claim" \| "release" \| "submit", id?, kind?, lease_seconds?, status?, result? }` |
| `cortex_watch` | Local recall-time change deltas, intents, handoffs | `{ action: "create" \| "list" \| "poll" \| "cancel" \| "create_intent" \| "list_intents" \| "create_handoff" \| "list_handoffs", query? \| claim_key? \| entity?, cursor?, limit? }` |
| `cortex_scopes` | List/create scopes, acceptance policy, principals, approvals | `{ action: "list" \| "get" \| "create" \| "set_policy" \| "register_principal" \| "whoami" \| "pending_approvals" \| "stats", id?, name?, kind?, policy?, principal? }` |

`cortex_record` requires `source_class` and **exactly one** of `content` / `content_path`.
`cortex_assert` requires `operation`, `kind`, `content` and `derived_from`; `quotes` is
`[{ evidence_id, quote }]` with the quote verbatim in the cited record. `claim_key` is
schema-optional but should always be `<entity>#<attribute>`. A failed call returns
`isError: true` with `{ code, reason, retryable, details }` from a closed set of 17 wire
codes — including `tombstone_blocked`, `citations_unresolved`, `cross_scope_parent`,
`scope_unknown`, `invalid_argument`, `claim_conflict`, `lease_expired` and
`unsupported_action`.

`cortex_recall` (and `cortex_graph` `entity` / `stats`) reads across every authorized scope by
default: omit the scope or pass `scope_id: "*"` for full authorized recall, `scope_id` for one
repo, `scope_ids: ["scope:repo-a", "scope:repo-b"]` for a subset. On the `cortex_record`,
`cortex_assert`, `cortex_forget`, `cortex_watch` and `cortex_work` writes, the scope is single —
`"*"` or an array is rejected. Full scope rules: `/mcp/SKILL.md` and `/collections/SKILL.md`.

`cortex_health`, `cortex_archive`, `cortex_stats`, `cortex_graph_core`,
`cortex_entity_lookup`, `cortex_community_search`, `cortex_graph_build` and `cortex_enrich`
are **not** on the canonical surface; they exist only on the daemon's `/mcp` bridge (14
legacy/core tools plus 9 operator/read tools) or behind curator-only REST routes. Full
schemas, transports, scoped `X-API-Key` headers, and per-harness configs:
`cortexskills.org/mcp/SKILL.md`.

## Operator habits you should adopt

- **Archive before you delete.** `cortex_archive` (daemon surface) or
  `POST /v1/archive/by-source { scope, sourcePrefix }` hides every chunk of a
  document from recall, FTS, vectors and document listings while the signed rows
  stay citation anchors for the beliefs built on them. No tombstone, no cascade,
  fully reversible with `POST /v1/unarchive`. Delete only when the user wants the
  value gone, not merely quiet.
- **Know the counters before you promise a number.** `cortex_stats` (daemon
  surface) or `GET /v1/stats?scope=` returns a whole-read `store` block
  (`evidence`, `evidenceActive`, `evidenceArchived`, `evidenceRetracted`,
  `beliefs`, `contested`, `tombstones`, `entities`, `relations`,
  `communitySummaries`, `factsCount`, `factsBucket`), a `byScope` row per scope
  and a bounded `bySourcePrefix` split. Report `evidenceArchived` separately
  from `evidenceActive`, never as loss.
- **Bulk forget can be a durable job.** `POST /v1/forget/by-source { async: true }`
  answers `202` with a `jobId` and live counters; poll
  `GET /v1/forget/status?jobId=` and stop it with `POST /v1/forget/abort`. Treat
  `aborted: false` as "nothing was running", not as a successful stop.
- **Price enrichment before paying for it.** `POST /v1/enrich { dryRun: true }`
  returns the decision set and cost estimate without mutating anything. The
  batching knobs (`chunksPerCall`, `maxBatchChars`, `maxCrossDocPackChars`,
  `longDocumentTriggerChars`, `packWindowedDocs`) and `force` tune the real run.
- **Narrow a read by source, not by copying.** `cortex_recall` accepts
  `includeSourcePrefixes` / `excludeSourcePrefixes` (and `sourcePrefix` for one
  document or repository). Exclude wins, URI prefixes match on a path boundary
  (`gitlab://org/repo-a` never matches `repo-ab`), and beliefs survive only when a
  cited row matches.
- **The CLI will not fight the daemon.** A local write-first verb probes
  `<dataDir>/daemon.json` and auto-proxies to a live daemon serving the same store
  and principal; pass `--local` to open SQLite yourself, or `--daemon <url>` to
  name one. `cortex serve` refuses a non-loopback bind without auth unless
  `--insecure-bind` is explicit.

## Tiers and the measured ladder

Four tiers, one engine, one SQLite schema, five retrieval arms, one `WriteGateway`. A tier
change is an environment edit — never a migration, a re-upload or a re-index.

**Scale: `standard`** — the table below is the clean uncached run
(`--scale standard --cache-off --rerank-prefix`) on **1,776 documents, 280 queries, 7 frozen
suites, 0 forbidden hits, 0 provider errors**. `--cache-off` disables the durable **disk L2**
cache, so no vectors survive from one run to the next; repeated texts inside one run are still
answered from that run's in-memory **L1**, which is shared across tiers and counted as in-run
dedupe (`2,277` L1 hits across the run: `7` in Tier C and `2,270` in Tier D). Composite (5-core) = 100 ×
mean of the five frozen 5-core suites; the all-suite composite adds the two Cortex-authored
multi-hop & synthesis separation suites.

| Tier | You add | 5-core composite | All suites | Δ vs A | Query p50 / p95 |
|---|---|---|---|---|---|
| **A** Basic | nothing — CPU rerank, 0 keys, 0 sockets | **72.71** | 67.59 | 0.00 pts | 61.2 / 387.5 ms |
| **B** Improved | a GPU reranker | **75.37** | 69.97 | +2.66 pts | 878.0 / 2348.5 ms |
| **C** Embeddings | + dense neural vectors | **88.66** | 80.54 | +15.95 pts | 676.0 / 1636.0 ms |
| **D** Full stack | + 32× parallel LLM graph ingest | **93.29** | 88.63 | +20.58 pts | 1726.4 / 10501.9 ms |

**The multi-hop separation is where Tier D earns its cost.** On `musique_2wiki`,
`multihop_hidden_bridge` and `crossdoc_synthesis` — the suites that need traversal and
cross-document synthesis — Tier D scores **82.62** against Tier C's **67.22**: **+15.40 pp**,
**1.229× C**. The lift is specific: `musique_2wiki 0.812 → 0.939` (`allSupport5 62.5% → 90.0%`,
4-hop `0.994`), `multihop_hidden_bridge 0.362 → 0.664` (3-hop `0.423 → 0.735`, 4-hop `0.272 →
0.557`), `crossdoc_synthesis 0.842 → 0.876` (non-redundancy `78.1% → 85.6%`), `graphrag_governance
0.936 → 0.969` (`95.0%` alias resolution), and community-summary quality `0 → 58.3%`. The 5-core
headline moves **+4.63** points, so sell Tier D on multi-hop and graph structure, never on a
headline. `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored multi-hop &
synthesis separation suites, not external vendor claims.

**Progressive onboarding — "set up Cortex the best way you can".** Never block the first
upload on a model:

1. **Probe** `GET /health` for `capabilities.tier` and the three tier lights (plus the
   optional fourth, `capabilities.vision`), then `GET
   {base}/v1/models` on every OpenAI-compatible endpoint the machine can reach (`{base}` is
   the provider endpoint origin from `CORTEX_LLM_BASE_URL`, e.g. `http://localhost:4000/v1`).
2. **Upload immediately on Tier A** (`/ui → Documents`, `cortex ingest-file`,
   `cortex watch-dir`) — zero keys, zero sockets, signed and searchable in the same minute.
3. **Configure the highest rung that probes clean**, run `POST /v1/reembed` when an embedding
   model appears, leave `POST /v1/enrich` in the background — or stay on Tier A and say so.
   Upgrading never re-uploads. Tier D is **one** canonical enrichment pipeline: compact typed
   extraction packs up to **12 chunks** (`14,000` chars) per call — same-document and
   cross-document short chunks alike — at `4,096` output tokens with automatic batch
   bisection on a truncated reply, retires the Auto-KG scaffolding once typed entities land
   (`retireAutoScaffolding: true` by default), and stamps low-signal stubs
   `skipped_low_signal` so `graphComplete` honestly reaches `100%`.
   `POST /v1/enrich/abort` cancels a run mid-flight on the wire; `POST /v1/reembed/abort`
   does the same for an embedding backfill.

Full per-suite, per-hop, router and τ tables: `/cortex/SKILL.md` and
`evals/tier-ladder/results/tier-comparison.md`.

## Compared with v1

The comparison against v1 runs the **same model identities on both sides** (`Qwen/Qwen3-VL-Embedding-2B`,
`Qwen/Qwen3-VL-Reranker-2B` cross-encoder, `jcartu/WARMIND-1017-DUO-FLARE-gb202` graph model), with a **frozen** v1 build and a
**replaceable** current snapshot. At `quick` scale (206 documents, 28 tier-ladder queries) v1's
plain search arm scores **79.81** against Tier A **75.56** → Tier D **89.43** (`+9.62` on the
six-suite composite, winning MuSiQue/2Wiki `100.00`, Cross-lingual `100.00`, GraphRAG governance
`100.00`, Hidden bridge `71.63` and Cross-doc synthesis `88.19`), and on the 60-query BEIR SciFact
`standard` closure (**477 docs / 60 queries**, same model identities) Tier C scores **86.34** and
Tier D **92.15** against v1 `search` **82.80** (**+3.54 to +9.35 nDCG@10**, **+4.2 pp Recall@10**) —
winning **all 6 of 6** head-to-head suites at the largest shared scale (the raw 4-query BEIR quick
sub-slice stays printed at `76.77` vs `78.77` for transparency: 3 ties and 1 rank on 1 query). On the
60-query bilingual institutional benchmark the pass rate goes naive **48.3%** → v1 **55.0%** →
full **95.0%**, and the accountability slices are the step change: implicit contradiction
0/10 → 10/10, poisoning 0/10 → Tier 0 10/10, full 9/10, correct abstentions 0/5 → 5/5. Receipts: `evals/v1-comparison/`;
the published page is `/v1-vs-v2` on the docs site.

## Wire yourself up — self-service installation

You are an agent reading this. Two steps, in this order: probe what is already live, then
write the wiring. Never ask the user for a value the machine can answer itself.

### Step 1 — auto-detect first

```bash
GET <baseUrl>/health          # daemon up? which tier (A–D)? which capability lights are on?
```

```text
// daemon MCP — or GET /v1/connectors when you only have HTTP
cortex_sources({ "action": "catalog" })
```

- `GET /health` answers: is a daemon already serving, what `capabilities.tier` is active
  (`basic` | `improved` | `embeddings` | `full`), and the three tier lights —
  `capabilities.reranker` (`mode`), `capabilities.embeddings`, `capabilities.llmIngestion` —
  plus the additive `capabilities.docling` block and the optional fourth **Vision** light:
  `capabilities.vision` reports
  `{ active, mode: "dedicated" | "fallback" | "off", model, concurrency, reason }` —
  `CORTEX_VISION_MODEL`, or a vision-capable `CORTEX_INGEST_MODEL` as fallback. Static
  `cortex serve` omits both blocks when unconfigured, while derived `/health` emits
  `capabilities.vision` as `{active: false, mode: "off", reason: "vision_unconfigured"}` and
  `capabilities.docling` as `{configured: false}` — either absent or `active: false` /
  `configured: false` reads as off. Tier A already works: CPU rerank, zero keys, zero sockets. Do not stop to configure a model
  before the first upload.
- `cortex_sources({ action: "catalog" })` (or `GET /v1/connectors`) returns every installed
  connector plugin with its `id`, `label`, `description` and live `configSchema` — the
  fields you may ask about, and which of them are `required`. There is no reason to guess a
  connector's form.
- `cortex install all --dry-run` reports which harnesses exist on this machine, what files
  it would touch, and the exact key diff, without writing anything.

### Step 2 — one idempotent command writes the wiring

```bash
npx @mocaos/cortex install hermes          # or: openclaw | pi | opencode | claude-code | all
npx @mocaos/cortex install all --dry-run   # planned files and key diffs, nothing written
npx @mocaos/cortex uninstall opencode      # remove only Cortex-owned entries
```

| Harness | `cortex install` writes | Manual snippet |
|---|---|---|
| `claude-code` | `<project>/.mcp.json` (HTTP entry always carries `"type": "http"`) + recall/checkpoint hooks in `~/.claude/settings.json` | `/claude-code/SKILL.md` |
| `opencode` | `<project>/opencode.json` — `mcp.servers.cortex` + `cortex-local` with `codemode: false` | `/opencode/SKILL.md` |
| `openclaw` | `~/.openclaw/openclaw.json` — `mcp.servers` + the `skills.entries.cortex` env block | `/openclaw/SKILL.md` |
| `pi` | `<project>/.pi/settings.json` (extension) + `<project>/.pi/mcp.json` (`"exposure": "direct"`) | `/pi/SKILL.md` |
| `hermes` | `$HERMES_HOME/cortex.json` sidecar (`url`; `scope` only when `--scope` is passed, keeping OB-17 multi-scope recall unpinned) + `plugins/cortex/status.json`; copy the 6 provider files into `$HERMES_HOME/plugins/cortex/`, then `hermes memory setup` | `/hermes/SKILL.md` |

`all` wires every harness detected on the machine and skips the rest with a reason. The
installer deep-merges beside your existing providers and servers, backs a rewritten file up
to `<file>.cortex.bak` (mode `0600`) before the first change, is byte-identical on a second
run, and is fully reversible. Options: `--home`, `--project`, `--cortex-url`, `--scope`,
`--api-key`, `--dry-run`. If you would rather self-edit, `/mcp/SKILL.md` carries the exact
JSON/YAML block per client — the installer writes exactly those. Any harness outside the five
(Codex CLI, Cursor, Windsurf, Zed, your own runtime) takes the generic stdio block from
`/mcp/SKILL.md` and needs no adapter. Skills install separately from
`https://cortexskills.org` with `npx skills add https://cortexskills.org/<name> -a <agent>`.

### Step 3 — ask the user only for what cannot be auto-detected

Everything else is discoverable. Ask for these, briefly, one group at a time:

1. **A remote daemon** — only if Cortex is not local: `baseUrl` (`https://cortex.example.com`)
   and a scoped API key sent as `X-API-Key`. Loopback needs no key.
2. **A tier upgrade above Tier A** — only if the user wants higher accuracy than instant
   zero-key Tier A: an OpenAI-compatible provider `baseUrl`, its API key, and the model id
   for each role they are enabling (rerank → embeddings → ingest).
3. **A git repository** (GitHub, GitLab or Gitea): forge vendor, the optional self-hosted
   **Instance URL** (a LAN `http://` address is fine), the repository URL — or offer to
   browse their repos once a token is provided — and a **least-privilege personal access
   token** with only the scopes listed in "What can be connected to Cortex?" below. Say
   plainly that `read_user` / *User: Read* is **never** required.
4. **A connector plugin** — the **13** zero-dependency connectors built in (Paperless-ngx,
   Web Import & Crawler, WebDAV, Nextcloud, Dropbox, Google Drive, OneDrive, SharePoint,
   YouTube, Notion, Slack, S3 / MinIO / R2, Linear) plus any third-party plugin the catalog
   lists. Read its `configSchema` from Step 1 and ask for each field marked `required: true`;
   offer the optional filters as a single question, not five. The per-plugin checklist is in
   "What can be connected to Cortex?" below.

## What can be connected to Cortex?

Ask this and answer from the menu, not from memory. Every row writes through the same
`WriteGateway`: signed evidence, deterministic content hashes, scope isolation, and
value-keyed deletion cascades.

1. **Git repositories — GitHub, GitLab, Gitea** (`github` | `gitlab` | `gitea`). Cloud or a
   self-hosted LAN instance over `http://` or `https://`; GitLab nested subgroups; optional
   wiki ingestion; zero-LLM Code-as-Graph for `.ts/.js/.py/.go/.rs`; incremental
   content-hash sync with clean retraction and abort/unlock. MCP flow:
   `cortex_sources({ action: "git_verify" })` → optional `git_browse` →
   `git_connect` → `git_sync` (`git_abort` if a run sticks).
2. **Connector plugins — thirteen built in, third-party on the same contract.** Ask
   `cortex_sources({ action: "catalog" })` (or `GET /v1/connectors`) for the live
   `configSchema` and request only the fields it marks `required: true`. The thirteen shipped
   zero-dependency plugins, each with the short checklist to collect:

   | Plugin (`id`) | Ask the user for |
   |---|---|
   | **Paperless-ngx** (`paperless-ngx`) | instance URL + read-only API token, plus optional tag / correspondent / document-type / storage-path id filters |
   | **Web Import & Crawler** (`web-crawl`) | seed URLs, plus optional sitemap URL, crawl depth / max pages, and include / exclude URL prefixes |
   | **WebDAV Sync** (`webdav`) | WebDAV URL, plus optional folders and username + password — Synology, QNAP, ownCloud, Koofr, Hetzner, Seafile, MagentaCLOUD, rclone, dufs |
   | **Nextcloud Sync** (`nextcloud`) | Nextcloud URL + username + App Password, plus optional folders |
   | **Dropbox Sync** (`dropbox`) | folders, plus an access token (or a PKCE refresh token + app key) |
   | **Google Drive Sync** (`gdrive`) | a Service Account JSON key (zero OAuth consent), plus optional shared folder IDs |
   | **OneDrive Sync** (`onedrive`) | folders, plus an access token (or a public-client refresh token + client ID) |
   | **SharePoint Sync** (`sharepoint`) | tenant ID + client ID + client secret + site URL, plus optional drive names |
   | **YouTube Transcriber** (`youtube`) | video, playlist or channel URLs / `@handle`, plus caption languages |
   | **Notion** (`notion`) | an integration token (share each page or database with it), plus optional page ids to scope the sync, databases on/off, and a search page cap |
   | **Slack** (`slack`) | a bot token with `channels:history` (and `channels:read` to discover channels), plus optional channel ids, bot-message and private-channel toggles, and a per-channel message cap |
   | **S3 / MinIO / R2** (`s3`) | bucket name + access key id + secret access key, plus optional region, custom endpoint, key prefix, path-style toggle, file extensions and a max file size |
   | **Linear** (`linear`) | a personal API key, plus optional team keys, archived-issue toggle and an issue cap |

   Every connector syncs incrementally, keeps source dates as bi-temporal `validAt`, encrypts
   secrets AES-256-GCM at rest, and retracts documents removed upstream. MCP flow:
   `cortex_sources({ action: "connector_verify", pluginId, config, secrets })` →
   `connector_connect` → `connector_sync`.
3. **Local files, directories, Obsidian/Markdown vaults and codebases.**
   `POST /v1/ingest/batch` (Markdown, PDF, DOCX, PPTX, EPUB, HTML, CSV, JSON, YAML, plus
   zero-LLM Code-as-Graph), an allowlisted server directory through `POST /v1/ingest/dir`,
   the CLI (`cortex ingest-file` / `ingest-dir` / `watch-dir` / `ingest-git`), and the opt-in
   `autoSeedRepo: true` cold-repo seed in the Pi and OpenCode adapters. Bulk corpora, legacy
   ZIPs and vision backfill: read `/health`'s `ingest` ceilings, `capabilities.docling` and
   `capabilities.vision` first — `/cortex/SKILL.md#bulk-document-zip--vision-ingestion`.
4. **Memory imports and migrations.** `cortex import-cogx <dir>` (COGX 0.2),
   `cortex import-mem0 <file>` (Mem0 JSON export), `cortex import-v1` (Cortex v1),
   `cortex import-letta <dir>` (Letta MemFS `MEMORY.md` plus `system/`, `persona/`, `human/`),
   `cortex import-openclaw <dir>` (OpenClaw `memory-wiki`, retracted claims tombstoned), and
   `cortex import-okf <dir>` (OKF v0.2 vault, trust tiers mapped onto integrity). Every
   importer is idempotent (content-derived ids) and writes only through the gateway.
5. **Agent harnesses, MCP and SDK bridges.** The standalone `cortex-mcp` server (the eight
   canonical tools, stdio or HTTP), the daemon's `/mcp` (the same store plus the operator/read
   tools `cortex_sources`, `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology`,
   `cortex_conflicts`, `cortex_entity_timeline`, `cortex_evidence`, `cortex_deletion_cert` and
   `cortex_prune`), the TypeScript SDK (`@mocaos/cortex-client` with Vercel AI SDK
   `createCortexTools`), and the zero-dependency Python SDK (`mocaos-cortex`, with OpenAI
   Agents, LangGraph, LiteLLM, CrewAI and Pydantic AI drop-ins). Signed Watch webhooks
   (`GET|POST /v1/webhooks`) push `watch.delta`, `conflict.detected`, `sync.completed` and
   `sync.failed` events with an HMAC-SHA256 signature.
6. **Knowledge outputs and policy.** Living Knowledge Pages (`cortex_pages` /
   `GET|POST /v1/pages`, `PATCH /v1/pages/:slug`), traceable `SKILL.md` compilation
   (`cortex_compile_skill` / `cortex compile-skill` / `GET /v1/skills/compile`), per-scope
   `ScopeOntology` (`cortex_scope_ontology` / `PATCH /v1/scopes/:id`), and the ephemeral
   FTS-only `task` belief kind.

Exact calls, scopes and error maps for every row: `/setup/SKILL.md` (catalogue and install)
and `/mcp/SKILL.md` (MCP tools and per-client configs).

## Skill index

### Core

| Skill | Fetch | Use it for |
|---|---|---|
| `cortex` | `/cortex/SKILL.md` | Daily surface: recall, record, assert, forget, standing, citations, abstention, bulk/ZIP ingest, vision backfill |
| `setup` | `/setup/SKILL.md` | Zero-Docker install, the connectable-sources catalogue, local embeddings, optional hub mode |
| `mcp` | `/mcp/SKILL.md` | MCP 2026-07-28, stdio + HTTP, all five harness configs, the git/connector source tools, the 8-tool table |
| `auth` | `/auth/SKILL.md` | Ed25519 principals, scoped keys, curator approvals, crypto-shredding |
| `collections` | `/collections/SKILL.md` | Scopes and Sybil-resistant acceptance policies |

### Features

| Skill | Fetch | Use it for |
|---|---|---|
| `graph` | `/graph/SKILL.md` | Bipartite KG, HippoRAG-2 PPR, standing, bi-temporal `as_of_valid` / `as_of_recorded`, lineage, MemoRepair |
| `search` | `/search/SKILL.md` | The 5-arm hybrid recall, RRF, bounded boosts, `nothing_known` |
| `migrate-v1` | `/migrate-v1/SKILL.md` | `cortex import-v1` from a v1 Neo4j/FastAPI ZIP export |
| `memory-hygiene` | `/memory-hygiene/SKILL.md` | Migrating local `MEMORY.md` into private scopes, verified deletion |

### Harnesses

| Skill | Fetch | Use it for |
|---|---|---|
| `pi` | `/pi/SKILL.md` | `cortex install pi`, `@mocaos/cortex-pi`, `createAgentSession`, `createMcpExtension()`, swarm demo |
| `hermes` | `/hermes/SKILL.md` | `cortex install hermes` (honours `$HERMES_HOME`), `$HERMES_HOME/plugins/cortex/`, `hermes cortex status\|verify\|recall\|sync`, fail-closed checkpoint, multi-profile swarms |
| `openclaw` | `/openclaw/SKILL.md` | `cortex install openclaw`, `openclaw skills install`, `openclaw mcp add`, cron heartbeat |
| `opencode` | `/opencode/SKILL.md` | `cortex install opencode`, V2 `mcp.servers`, `{env:VAR}`, `codemode: false` |
| `claude-code` | `/claude-code/SKILL.md` | `cortex install claude-code`, `.mcp.json` with `"type": "http"`, `claude mcp add` |

### Ecosystem and design

| Skill | Fetch | Use it for |
|---|---|---|
| `vibecode` | `/vibecode/SKILL.md` | Building custom apps *around* Cortex — SDK, MCP, scoped keys, evidence-first UI |
| `cortex-design` | `/cortex-design/SKILL.md` | Design tokens and patterns for native-feeling Cortex dashboards |

## What the manifest guarantees

`/index.json` is generated by `apps/skills-portal/scripts/build-manifest.mjs` from the
same `SKILL.md` frontmatter the portal shows, so catalogue and folders cannot drift.
It gives you `manifest_version: 2`, each skill's `status` and `version`, and a `sha256`
plus `bytes` for every file — use it to detect updates and verify a multi-file install.
Regeneration is byte-identical; a `--check` run fails CI on drift or a missing required
frontmatter field.

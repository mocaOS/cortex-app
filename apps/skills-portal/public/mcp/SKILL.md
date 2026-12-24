---
name: mcp
version: "2.2.0"
description: Use this skill when connecting any MCP client to Cortex v2 — the canonical eight-tool server over stdio or stateless Streamable HTTP (protocol 2026-07-28), the daemon's convenience /mcp endpoint with its 23 tools (14 legacy/core plus 9 operator/read: source, page, compiled-skill, ontology, conflict, timeline, evidence, deletion-certificate and prune), exact input/output schemas, scoped X-API-Key headers, the full connectable-sources catalogue (git forges, thirteen zero-dependency built-in connectors, files, imports, knowledge outputs, signed webhooks), and verified configs for Pi, Hermes, OpenClaw, OpenCode, Claude Code and generic clients.
category: core
status: active
license: Apache-2.0
---

# MCP — Cortex v2 as a Model Context Protocol Server

Agents meet Cortex over MCP in **three** places: the canonical eight-tool server (stdio or
Streamable HTTP), the hub's `/mcp` mount of that same server, and the daemon's legacy
`/mcp` bridge. They are not the same surface, and mixing them up is the most common
cold-start failure:

| Surface | How you reach it | Tools | Protocol |
|---|---|---|---|
| **Canonical** `@mocaos/cortex-mcp` | `cortex-mcp --transport stdio --db <path>` (or `--transport http --port <port>`) | the **8** tools below, alphabetical | `2026-07-28` primary; `2025-11-25` / `2025-06-18` handshake fallback |
| **Hub** `@mocaos/cortex-hub` | `POST https://<hub>/mcp` with `X-API-Key` | the same **8** tools | same `2026-07-28` contract |
| **Daemon convenience** `cortex serve` | `POST http://127.0.0.1:8787/mcp` | **23** tools: the **14** legacy/core tools (including `cortex_archive` and `cortex_stats`) plus **9** operator/read tools — `cortex_sources`, `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology`, `cortex_conflicts`, `cortex_entity_timeline`, `cortex_evidence`, `cortex_deletion_cert`, `cortex_prune` | legacy JSON-RPC `initialize` → `tools/list` → `tools/call`, text content only |

The canonical server embeds the engine: it opens the SQLite database itself, so there is no
HTTP hop, no `CORTEX_URL` and no API key. The daemon endpoint is the zero-install bridge in
front of the same database when you already run `cortex serve`.

## What you probably got wrong

1. **The package is `@mocaos/cortex-mcp`; the binary is `cortex-mcp`.** There is no
   `@cortex/mcp-server`.
2. **The canonical server is not a bridge to a URL.** It reads `--db <path>` (or `CORTEX_DB`,
   default `./cortex.db`) and `--scope <scopeId>` (or `CORTEX_SCOPE`, default `scope:private`);
   that flag is the write/connection default — reads still default to every authorized scope
   unless the tool call pins one. Flags win over environment. It does **not** read `CORTEX_URL`
   or `CORTEX_API_KEY`. Point it at the same database file the daemon uses, or use the hub
   `/mcp` for a shared remote instance.
3. **MCP `2026-07-28` is stateless.** No `initialize` handshake, no `Mcp-Session-Id`.
   Clients may probe with `server/discover`, and list/read responses carry `ttlMs` and
   `cacheScope`. `subscriptions/listen` streams change notifications. Older clients get the
   `2025-11-25` / `2025-06-18` handshake instead of an error.
4. **Eight tools, in this exact alphabetical order** (the order is part of the prompt-cache
   contract): `cortex_assert`, `cortex_forget`, `cortex_graph`, `cortex_recall`,
   `cortex_record`, `cortex_scopes`, `cortex_watch`, `cortex_work`. There is no
   `cortex_health`, `cortex_graph_build`, `cortex_entity_lookup`, `cortex_community_search`,
   `cortex_enrich` or `approveBelief` on the canonical surface — those live on the daemon
   endpoint or behind curator-only REST routes.
5. **Every tool declares `outputSchema` and returns `structuredContent`.** Clients with typed
   tool results validate; text content is still returned for clients that only render text.
   Do not regex prose to read a result.
6. **`cortex_recall` can abstain.** `status: "nothing_known"` is a correct answer. Do not loop
   the same query hoping for a different result.
7. **Scope ids are validated:** `sc_[A-Za-z0-9]{8,32}` or `scope[:A-Za-z0-9_:-]{1,64}`.
   Concrete ids must match that regex; `"*"` and the `scope_ids` array are **read-only
   exceptions**, accepted on `cortex_recall` / `cortex_graph` `entity`/`stats` and rejected on
   writes. On a read, omit `scope_id` / `scope_ids` (or pass `"*"`) to search every authorized
   scope; on a write, omitting `scope_id` uses the connection's bound default. Creating a scope
   without an explicit id yields `scope_<16 hex>`, which this validator rejects — pass `id` in
   a legal shape.
8. **`cortex_forget` takes one target, not a `target` object.** Set exactly one of
   `claim_key`, `evidence_id`, `belief_id` or `value`, plus a mandatory `reason`.
9. **Connecting sources is a daemon operation, not a canonical tool.** Git forges, connector
   plugins and knowledge outputs live on the daemon's operator/read tools (`cortex_sources`,
   `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology`, `cortex_conflicts`,
   `cortex_entity_timeline`, `cortex_evidence`, `cortex_deletion_cert`, `cortex_prune`) and on
   `/v1/*` routes. The canonical eight stay the memory verbs; do not look for `cortex_sources` on
   `@mocaos/cortex-mcp`.

## The eight tools — exact contract

`Required in` is the JSON Schema `required` array. `Required out` is the `required` array of
the tool's `outputSchema`; the full schema adds `$defs` for the shared enums and item shapes.
Annotations are the MCP behavioural hints.

| Tool | Required in | Optional in | Required out | Annotations |
|---|---|---|---|---|
| `cortex_assert` | `operation`, `kind`, `content`, `derived_from` | `claim_key`, `quotes[]`, `entities[]`, `relations[]`, `valid_at`, `invalid_at`, `builder_model`, `builder_endpoint`, `scope_id`, `supersedes`, `standing`, `approved_by_human`, `idempotency_key` | `belief_id`, `standing`, `integrity_level`, `payload_hash`, `verifier`, `signature` | mutating · additive · non-idempotent |
| `cortex_forget` | `reason` | `evidence_id`, `belief_id`, `value`, `claim_key`, `scope_id`, `crypto_shred`, `dry_run`, `idempotency_key` | `tombstone_id`, `retracted_evidence_ids`, `retracted_belief_ids`, `surviving_independent_ids`, `audit_hash`, `signature` | mutating · destructive · idempotent |
| `cortex_graph` | `mode` | `scope_id`, `scope_ids`, `entity`, `belief_id`, `depth`, `kind`, `min_standing`, `as_of_valid`, `limit` | `mode`, `scope`, `truncated` | read-only · additive · idempotent |
| `cortex_recall` | `query` | `scope_id`, `scope_ids`, `k`, `max_tokens`, `kinds[]`, `entity`, `min_standing`, `include_history`, `as_of_valid`, `as_of_recorded`, `include_evidence`, `include_beliefs`, `watch_cursor`, `explain`, `rerank` | `status`, `items`, `stats`, `fenced_context`, `recall_id`, `k` (plus `scopes_queried` / `scope_facets` on multi-scope reads) | read-only · additive · idempotent |
| `cortex_record` | `source_class` (+ exactly one of `content` / `content_path`) | `content`, `content_path`, `title`, `source_uri`, `asserted_by`, `retrieved_at`, `valid_at`, `invalid_at`, `scope_id`, `integrity_level`, `crypto_shred`, `media_type`, `media`, `tags[]`, `metadata`, `idempotency_key` | `evidence_id`, `content_hash`, `signature`, `recorded_at`, `seq`, `inserted` | mutating · additive · idempotent |
| `cortex_scopes` | `action` | `id`, `name`, `kind`, `policy`, `principal` | `scopes` | mutating · additive · idempotent |
| `cortex_watch` | `action` | `scope_id`, `id`, `query`, `claim_key`, `entity`, `cursor`, `limit`, `subject`, `content`, `ttl_seconds`, `to_principal`, `belief_ids[]`, `note` | `watches`, `deltas`, `cursor` | mutating · additive · non-idempotent |
| `cortex_work` | `action` | `scope_id`, `id`, `kind`, `title`, `operation`, `cites[]`, `lease_seconds`, `status`, `result`, `limit`, `idempotency_key` | `work_orders` | mutating · additive · non-idempotent |

Enumerations (identical on every tool that uses them):

| Field | Values |
|---|---|
| `operation` | `add`, `corroborate`, `supersede`, `contest` |
| `kind` | `fact`, `entity`, `relation`, `procedure`, `summary`, `community` |
| `standing` (request) | `proposed`, `corroborated`, `accepted` |
| `source_class` | `human_document`, `human_message`, `agent_artifact`, `tool_result`, `web_page`, `repo_file`, `api_response`, `import_v1`, `operator_note` |
| `integrity_level` | `trusted_human`, `verified_internal`, `agent_derived`, `untrusted_external` |
| `cortex_graph.mode` | `entity`, `neighborhood`, `why`, `contested`, `stats`, `audit` |
| `cortex_scopes.action` | `list`, `get`, `create`, `set_policy`, `register_principal`, `whoami`, `pending_approvals`, `stats` |
| `cortex_watch.action` | `create`, `list`, `poll`, `cancel`, `create_intent`, `list_intents`, `create_handoff`, `list_handoffs` |
| `cortex_work.action` | `create`, `list`, `get`, `claim`, `release`, `submit` |
| `cortex_work.kind` | `compile`, `repair`, `rebuild_summary`, `verify`, `review`, `review_poison`, `handoff` |
| `cortex_work.status` (filter) | `open`, `claimed`, `submitted`, `accepted`, `rejected`, `expired` |

### Scopes on the eight tools: read-wide, write-narrow

The 8-tool contract is unchanged; scope handling is additive. Organize each repository or
project as its own scope (`scope:repo-auth`, `scope:repo-billing`) so each keeps its own
policy, audit chain and key grant.

- **Reads span scopes.** On `cortex_recall` — and on `cortex_graph` for `mode: "entity"` and
  `mode: "stats"` — `scope_id` accepts `"*"` and `scope_ids` accepts `string[] | "*"`.
  Omitting both defaults to **every authorized scope** (full Cortex, clipped to the API key's
  allowlist). One concrete `scope_id` stays byte-identical to single-scope recall; a
  `scope_ids` subset narrows to those scopes with a globally comparable ranking. A read
  returns `scopes_queried`, and `cortex_recall` adds `scope_facets`
  (`[{ scopeId, count }]`, count desc then `scopeId` asc).
- **Writes stay single-scope.** `cortex_record`, `cortex_assert`, `cortex_forget`,
  `cortex_watch`, `cortex_work` and `cortex_scopes` target exactly one scope; passing `"*"` or
  an array is `invalid_argument` (wire `400 invalid_request`). `cortex_graph` `why`,
  `neighborhood`, `contested` and `audit` stay single-scope too, so no graph edge ever crosses
  a scope boundary.
- **Explicit scopes fail closed.** A scope outside the key's allowlist — alone or inside
  `scope_ids` — returns `scope_forbidden`; a missing one is `scope_unknown`. `scope_id` and
  `scope_ids` are mutually exclusive, and an empty `scope_ids` array is `invalid_argument`.

### Quirks that cost a first attempt

- **`quotes` is an array of objects**: `[{ "evidence_id": "ev_…", "quote": "verbatim substring" }]`.
  A bare `string[]` is accepted only by the daemon endpoint and the Hermes provider.
- **`claim_key` is schema-optional but behaviourally load-bearing.** Omitted, the server
  derives `claim:<sha256(content)[0:16]>`, so the same subject asserted twice lands on two
  claims. Always send `<entity>#<attribute>`.
- **`derived_from` accepts ids or `{ id, edge_strength }`** with `edge_strength` `strict`
  (default) or `weak`; 1–64 entries, all live and in the same scope.
- **`cortex_record` needs exactly one of `content` / `content_path`.** Both or neither is
  `invalid_argument`.
- **`cortex_forget` takes exactly one target:** `claim_key`, `belief_id`, `evidence_id` or
  `value`, plus a mandatory `reason`. `claim_key` retracts the whole topic group in one call
  and merges the accounting; zero or two targets is `invalid_argument`, and a `claim_key` with
  no matching belief is `not_found`.
- **`idempotency_key` is the replay switch** on `cortex_record`, `cortex_assert`,
  `cortex_forget` and `cortex_work`: the same key with identical arguments returns the prior
  result instead of appending a duplicate row. Reusing a key with different arguments is
  `invalid_argument`.
- **`cortex_watch` `create` needs `query`, `claim_key` or `entity`.** `poll` needs nothing
  beyond the scope and returns `{ deltas, cursor }`; `cortex_recall`'s `watch_cursor` argument
  is accepted but the handler recomputes deltas from the scope, so use `cortex_watch` for
  cursor-based polling.
- **`cortex_work` `claim` takes `lease_seconds`** (30–86400, default 900). A second claimant
  gets `claim_conflict`.
- **`standing` is a request, not a verdict.** `approved_by_human: true` from an agent is
  `authority_violation`.

## `outputSchema` and `structuredContent`

Every `tools/list` entry carries `inputSchema` **and** `outputSchema`, both JSON Schema
2020-12 with a shared `$defs` bundle: `ScopeKind`, `SourceClass`, `IntegrityLevel`,
`Standing`, `BeliefKind`, `EvidenceMedia`, `DecisionScreening`, `ScopeRef`, `Citation`,
`RecallItem`, `WatchDelta`, `RecallStats`.

- A `tools/call` result is `{ content: [{ type: "text", text }], structuredContent }`.
  `structuredContent` validates against the declared `outputSchema`; `additionalProperties:
  false` means a validator rejects unknown keys.
- `text` is `fenced_context` for `cortex_recall` (the fenced block, or `""` when
  `nothing_known`) and pretty-printed JSON for the other seven.
- Failures are `isError: true` with
  `{ "code": "…", "reason": "…", "retryable": false, "details": {} }`. `details.cortex_code`
  keeps the engine's original code. The 17 codes are documented in
  `/cortex/SKILL.md#failure-modes-and-their-meaning`.
- List and read responses carry `_meta: { ttlMs, cacheScope }`; `tools/list` is
  `ttlMs: 300000, cacheScope: "public"`, a tool call is `ttlMs: 0, cacheScope: "private"`.
  A typed client that rejects a fresh shape is usually caching an older `outputSchema`.

## Connect: canonical server, stdio

```bash
# embedded engine, same DB file as the daemon; scope defaults to scope:private
npx @mocaos/cortex-mcp --transport stdio --db "$HOME/.cortex/cortex.db" --scope scope:private
```

`CORTEX_DB` and `CORTEX_SCOPE` supply the same values as `--db` and `--scope`; the flags win.
`--help` lists `--db`, `--transport`, `--port`, `--host`, `--scope`.

Any stdio MCP client:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"],
      "env": { "CORTEX_DB": "/home/you/.cortex/cortex.db" }
    }
  }
}
```

## Connect: canonical server, Streamable HTTP

```bash
npx @mocaos/cortex-mcp --transport http --host 127.0.0.1 --port 8788 \
  --db "$HOME/.cortex/cortex.db" --scope scope:private
# POST http://127.0.0.1:8788/  (the listener is path-agnostic; POST only)
```

`Mcp-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers are validated when present, so
a mismatch between header and body is rejected as `header_body_mismatch`. Use the hub's
`/mcp` when you need auth:

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "https://hub.example.org/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" }
    }
  }
}
```

## Resources, prompts and subscriptions

- **Resources**: `cortex://scopes`, `cortex://stats`, `cortex://audit/verify`, plus scope
  templates (`scope_graph`, `scope_communities`, `scope_contested`) and item reads for a
  belief, its evidence and its `why` lineage.
- **Prompts**: `cortex-brief`, `cortex-correction-review`, `cortex-work-order`,
  `cortex_research_brief`, `cortex_audit_contested`, `cortex_memory_hygiene`,
  `cortex_vibecode_app`.
- **Subscriptions**: `subscriptions/listen` streams tool-list, prompt-list and resource-list
  change notifications. Resource `subscribe` is advertised; Cortex knowledge deltas are still
  computed locally at call time — `cortex_watch({ action: "poll" })` or `cortex_recall`
  (`watch_deltas`), never pushed.

## The daemon's `/mcp` convenience endpoint

`cortex serve` mounts a legacy JSON-RPC MCP bridge at `POST http://127.0.0.1:8787/mcp`
(GET returns `{ transport, protocolVersion, endpoint, tools }`). It speaks
`initialize` → `tools/list` → `tools/call` with `content[].text` only — no `server/discover`,
no `outputSchema`, no `structuredContent`, no resources, prompts or subscriptions. It reports
`protocolVersion: "2026-07-28"` in `initialize`, but the transport is the handshake style, not
the stateless revision. Its 14 legacy/core tools:

| Daemon tool | Argument spelling | Maps to canonical |
|---|---|---|
| `cortex_health` | — | `GET /health` |
| `cortex_record` | `content` **required**, `scope`, `source_class`, `source_uri`, `valid_at`, `idempotency_key`, `metadata` | `cortex_record` |
| `cortex_recall` | `query` **required**, `scope`/`scope_id` (`"*"` allowed), `scopes`/`scope_ids` (`string[] \| "*"`), `k`, `max_tokens`, `min_standing`, `include_history`, `as_of`, `as_of_valid`, `as_of_recorded`, `include_evidence`, `include_beliefs`, `rerank`, `use_decomposer`, `sourcePrefix` (`source_prefix`), `includeSourcePrefixes` (`include_source_prefixes`), `excludeSourcePrefixes` (`exclude_source_prefixes`) | `cortex_recall` |
| `cortex_assert` | `content`, `claim_key`, `derived_from` **all required**; `quotes` is `string[]` | `cortex_assert` |
| `cortex_forget` | `reason` **required**, `evidence_id`, `belief_id`, `value`, `scope`, `crypto_shred` | `cortex_forget` |
| `cortex_archive` | `action` (`archive` \| `unarchive`), exactly one of `evidenceId`/`evidence_id` or `sourcePrefix`/`source_prefix`, `reason`, `limit`, `scope`/`scope_id`/`scopeId` | `POST /v1/archive/by-source`, `POST /v1/unarchive` |
| `cortex_stats` | `scope`/`scope_id`/`scopeId`, `scopes`/`scope_ids`/`scopeIds` (`"*"` or omitted for every authorized scope) | `GET /v1/stats` |
| `cortex_watch` | `scope`, `since_seq` | `cortex_watch` |
| `cortex_graph` | `mode` (`why` \| `neighborhood` \| `entity` \| `contested` \| `stats` \| `audit` \| `full`), `scope`/`scope_id` (`"*"` for `entity`/`stats`), `scopes`/`scope_ids`, `entity`, `belief_id`, `depth`, `limit` (default 50, max 200), `offset` | `cortex_graph` |
| `cortex_graph_build` | `scope`, `max_entities`, `max_relations`, `min_cooccurrence` | graph promotion (no canonical tool) |
| `cortex_graph_core` | `scope` (or `*`) / `scopes`, `limit`, `connected_only` | graph core subgraph |
| `cortex_entity_lookup` | `query` **required**, `scope` (or `*`) / `scopes`, `limit`, `neighbor_limit`, `evidence_limit` | entity search |
| `cortex_community_search` | `query`, `scope` (or `*`) / `scopes`, `limit` | community search |
| `cortex_enrich` | `scope`, `mode` (`full`/`communities`), `concurrency` | background `POST /v1/enrich` |

The daemon's read tools follow the same scope rule as the canonical server. `cortex_recall`,
`cortex_stats`, `cortex_graph_core`, `cortex_entity_lookup`, `cortex_community_search` and
`cortex_graph` (`mode: "entity"` / `"stats"`) accept `scope_id: "*"` or omit the scope to
search **every authorized scope**, or narrow with `scope`/`scopes`; the answer reports
`scopesQueried` and (recall) `scopeFacets`. Mutation tools — `cortex_record`, `cortex_assert`,
`cortex_forget`, `cortex_archive`, `cortex_watch`, `cortex_graph_build`, `cortex_enrich` — stay
strictly single-scope.

`cortex_recall` keeps two read shapes on the daemon. Passing `include_evidence: false` or
`include_beliefs: false` rebuilds `fencedContext` from only the remaining item types and
reports `status: "partial"`; if the filter removes everything that cleared the floor the answer
is `status: "nothing_known"` with `stats.abstainReason: "filtered_by_type"` — an honest empty
result, not an error.

`sourcePrefix` (`source_prefix`), `includeSourcePrefixes` (`include_source_prefixes`), and
`excludeSourcePrefixes` (`exclude_source_prefixes`) narrow a scope-wide or multi-scope answer
before the block is rebuilt (supported identically on both the daemon bridge and the canonical
8-tool MCP server; exclude wins and identical prefixes on both sides fail closed). A URI value
(`gitlab://org/repo-a`) is a path-boundary prefix match — the sibling `gitlab://org/repo-ab/…`
never matches — a value ending in `/` is a plain prefix, and a bare path (`org/repo`) is a
path-segment match, so `org/repo-old` never matches either. Beliefs follow their citations: a
belief citing filtered evidence is kept, an uncited one is dropped. Every recalled item and
citation also projects optional structured `locator` (`EvidenceLocator`: PDF page, XLSX
sheet/cell, XML path, Markdown section/lines, vision derived caption) and sanitized
`locatorLabel` fields. The rebuilt answer reports `sourcePrefix`, `itemsFiltered`,
`itemsReturned`, sanitized `source=` metadata on `fencedContext` evidence lines, and a compact
`sourceFacets` array (`[{ sourceUri, count }]`, most-cited first) so sibling repositories stay
distinguishable; when nothing survives, `status: "nothing_known"` with
`stats.abstainReason: "filtered_by_source"`.

`cortex_graph` is bounded in every mode — never an unbounded full-graph dump. `why` returns
one belief's derivation lineage (with `belief_id`), `neighborhood`/`entity` a capped subgraph
around `entity` at `depth`, `contested` a page of open disagreements, `stats` SQL counters
only, `audit` the Ed25519 audit-chain verification (admin role), and `full` bounded entity and
contested pages with honest totals. `limit` defaults to 50, caps at 200, and `offset` pages
`contested`/`full`.

Current daemons add nine operator/read tools for self-configuration, governance and
lifecycle — self-contained, no `/v1/*` round-trip needed:

| Daemon tool | Argument spelling | Maps to |
|---|---|---|
| `cortex_sources` | `action` (`catalog`, `git_*`, `connector_*`), `scopeId`, `vendor`, `baseUrl`, `token`, `repoUrl`, `globs`, `pluginId`, `config`, `secrets`, … | `/v1/connectors`, `/v1/sources/git*`, `/v1/sources/connectors*` |
| `cortex_pages` | `action` (`list` \| `create` \| `get` \| `patch` \| `freshness`), `scopeId`, `slug`, `title`, `sections`, `ops`, `reason` | `/v1/pages*` |
| `cortex_compile_skill` | `scopeId`, `name`, `description`, `version`, `category`, `claimKeys`, `standings`, `maxBeliefs`, `includeContested`, `compiledAt` | `GET /v1/skills/compile` |
| `cortex_scope_ontology` | `action` (`get` \| `set` \| `clear`), `scopeId`, `ontology` | `GET`/`PATCH /v1/scopes/:id` |
| `cortex_conflicts` | `action` (`list` \| `resolve`), `scope`/`scopeId`, `claimKey`, `query`, `limit` (default 50, max 200), `offset`, `resolutionAction` (`accept_winner` \| `retract_both`), `winnerBeliefId`, `reason` | `GET /v1/conflicts`, `POST /v1/conflicts/resolve` |
| `cortex_entity_timeline` | `entityIdOrName` **required**, `scope`/`scopeId`, `includeRetracted`, `datedOnly` (`dated_only`), `limit` | `GET /v1/graph/entity/:id/timeline` |
| `cortex_evidence` | `id`/`evidence_id` for one record, or `sourceUri`/`source_uri` + `scope`/`scopeId`, `limit` (default 10, max 200), `offset`, `maxBytes` (default 32000, clamped 4096–100000) to page a document's chunks; the envelope reports `total`, `returned`, `hasMore`, `nextOffset`, `truncatedByByteBudget`, `pageBytes` and (on the capped bare-filename fallback) `totalCapped` | `GET /v1/evidence/:id`, `GET /v1/evidence?id=`, `GET /v1/evidence/by-source` |
| `cortex_deletion_cert` | `action` (`issue` \| `verify`), `tombstoneId`, `certificate`, `expectedPublicKeyPem` | `GET /v1/audit/deletion-certificate/:tombstoneId`, `POST /v1/audit/deletion-certificate/verify` |
| `cortex_prune` | `scope`, `dryRun`, `taskTtlMs`, `hardForget`, `limit` | `POST /v1/prune` |

`cortex_conflicts` `list` pages open conflict groups and returns
`{ totalGroups, offset, limit, hasMore, conflicts }`, filterable by exact `claimKey` or a
case-insensitive `query`; `resolve` is a signed curator act. `cortex_entity_timeline` answers
`hasExplicitValidAt`, `totalEvents` and `truncated`, and when the page has to truncate it keeps
explicitly dated events and drops bulk ingest-time rows first. `cortex_evidence` is a pure
read: one record by id, or every chunk of a document by `sourceUri`, paginated with `total`,
`returned`, `hasMore`, `nextOffset`, `truncatedByByteBudget` and `pageBytes`. Each page stops
before exceeding `maxBytes` (default 32000, clamped 4096–100000) — envelope included — and
always returns at least one chunk, so a single oversized chunk arrives as one item with
`truncatedByByteBudget: true` and `pageBytes > maxBytes`; resume with `offset: nextOffset`
until `hasMore` is false. An exact `sourceUri` pages unlimited chunks in SQL, while the
bare-filename fallback is capped at 500 chunks and flags `totalCapped: true`. `cortex_deletion_cert` `issue` returns a portable content-free receipt (plus its
Markdown rendering) that `verify` checks offline; `cortex_prune` expires evidence with
`metadata.staleAfter`/`ttlMs`, forgets expired beliefs, exempts pinned records, and reports the
exact decision set under `dryRun` without mutating.

**Source lifecycle, jobs and counters.** `cortex_archive` (daemon surface,
`POST /v1/archive/by-source`) hides every chunk under a `sourcePrefix` from recall, FTS,
vectors and document listings while the signed rows stay citation anchors; it is
reversible with `POST /v1/unarchive` and never cascades. `POST /v1/forget/by-source
{ async: true }` answers `202` with a durable `jobId` plus live `matched` / `processed` /
`retracted` / `failed` / `evidenceIds`; poll `GET /v1/forget/status?jobId=` and stop with
`POST /v1/forget/abort`, where `aborted: false` means nothing was in flight. `/health`
reports `jobs: { busy, running, queued, interrupted }` (`busy` a boolean, `running` an
array of active jobs, `queued` a count), plus `operational`, `tombstoneCount` and
`storePath`. `POST /v1/enrich { dryRun: true }` returns the decision set and cost
estimate without mutating, and the batching knobs (`chunksPerCall`, `maxBatchChars`,
`maxCrossDocPackChars`, `longDocumentTriggerChars`, `packWindowedDocs`) plus `force`
tune the real run. `cortex_stats` / `GET /v1/stats?scope=&scopes=` returns a whole-read
`store` block, a `byScope` row per scope and a bounded `bySourcePrefix` split, with
`evidenceArchived` kept separate from `evidenceActive`. On `cortex_recall`, `includeSourcePrefixes` /
`excludeSourcePrefixes` narrow by source and exclude wins; a belief survives only when
a cited row matches.

**Field names differ by surface.** The daemon — both REST and its `/mcp` bridge — returns
camelCase (`content`, `stats.elapsedMs`, `scopeId`, `fencedContext`). The canonical
`@mocaos/cortex-mcp` server returns snake_case (`text`, `latency_ms`, `scope_id`,
`fenced_context`) because its `structuredContent` is the engine's typed shape — the same
timing is `latency_ms` there. A client written
against one surface will miss fields on the other; pick a surface per client and read the names
it actually emits.

Background work cancels on the wire too, not between batches: `POST /v1/enrich/abort` and
`POST /v1/reembed/abort` tear down the in-flight request immediately, leave already-committed
batches committed, never double-count usage for a cancelled body, and let the next run start
cleanly. Opt-in `lazyEnrichOnEscalation` (default `false`) enqueues a **background**
`POST /v1/enrich` for the unenriched documents a confidence-routed recall escalated — the recall
response is never blocked and its scores are unchanged, jobs are deduped per `(scope, document)`,
concurrency is bounded, and `GET /v1/enrich/status` reports `lazyEnqueued` / `lazySkipped` /
`lazyFailed`.

Two consequences a cold-start agent must internalise: the daemon surface uses a bare
`scope` argument (resolved `private` → `scope:private`), and its `cortex_assert` demands
`claim_key` + `derived_from` even though the canonical schema marks `claim_key` optional.
Pick one surface per client and stay on it.

## Connectable sources over MCP

"Can I connect X?" is answered by probing, not by guessing. Current daemons add nine
operator/read tools beside the 14 legacy/core tools — `cortex_sources`, `cortex_pages`,
`cortex_compile_skill`, `cortex_scope_ontology`, `cortex_conflicts`, `cortex_entity_timeline`,
`cortex_evidence`, `cortex_deletion_cert`, `cortex_prune` — for 23 in total. A daemon that
predates them answers `unsupported_action` or "unknown tool": the same operations are on
`/v1/*` routes, so use those and leave your MCP client on the canonical eight.

**Step 1 — catalog.** `cortex_sources({ action: "catalog" })`, or `GET /v1/connectors`. The
response lists every installed connector plugin with `id`, `label`, `description` and its live
`configSchema` — the fields you may ask for, and which are `required: true`. Also check
`GET <baseUrl>/health` first: `capabilities.tier` and the three lights tell you what the
instance can do before you connect anything.

### Git repositories — `github` | `gitlab` | `gitea`

Cloud or self-hosted LAN (`http://` and `https://` both authenticate), GitLab nested subgroups
preserved in the namespace and the `sourceUri`, optional wiki ingestion, automatic zero-LLM
Code-as-Graph for `.ts/.js/.py/.go/.rs`, incremental content-hash sync, exponential backoff on
scheduled failures, and abort/unlock that does not advance `lastCommitSha`.

| Forge | Minimum scope (least privilege) | Wiki sync |
|---|---|---|
| GitHub | fine-grained `Contents: Read-only` + `Metadata: Read-only` | classic `repo` |
| GitLab | classic `read_api` + `read_repository`, or fine-grained *Code: Download* + *Project: Read* + *Repository: Read* | add *Wiki: Read* |
| Gitea | `Repository: Read` | same repository read scope |

`read_user` / *User: Read* is **never** required. A `GET /user` answer of `403` with
`insufficient_granular_scope` / `insufficient_scope` / `required scope` means the token is
authenticated and least-privilege — verification treats it as valid, and repository access is
proven on connect. `401` is a real rejection; upstream `401` reaches `/ui` as
`403 forge_auth_failed`, never as a logout. Tokens are AES-256-GCM encrypted at rest and
responses carry only `hasToken` and at most `tokenLast4`.

```text
// 1. verify the credential (tolerant of least-privilege 403)
cortex_sources({ "action": "git_verify", "vendor": "gitlab",
                 "baseUrl": "https://gitlab.example.org", "token": "<pat>" })

// 2. optional: list the repos this token can reach, then let the user pick
cortex_sources({ "action": "git_browse", "vendor": "gitlab",
                 "baseUrl": "https://gitlab.example.org", "token": "<pat>", "page": 1 })

// 3. connect — vendor auto-detects from repoUrl when omitted
cortex_sources({ "action": "git_connect", "vendor": "gitlab",
                 "repoUrl": "https://gitlab.example.org/acme/platform/core",
                 "branch": "main", "globs": ["docs/**", "src/**"],
                 "wikiEnabled": false, "autoSyncMinutes": 60,
                 "token": "<pat>", "scopeId": "scope:team:platform" })

// 4. run one incremental sync now (the scheduler does the rest)
cortex_sources({ "action": "git_sync", "id": "conn_…" })

// when a sync sticks: kill it, unlock, do not advance the commit pointer
cortex_sources({ "action": "git_abort", "id": "conn_…" })
```

HTTP equivalents: `POST /v1/sources/git/verify`, `POST /v1/sources/git/browse`,
`GET|POST /v1/sources/git`, `PATCH|DELETE /v1/sources/git/:id`,
`POST /v1/sources/git/:id/sync`, `POST /v1/sources/git/:id/abort`. The legacy
`/v1/sources/github*` routes remain 100% compatible and default `vendor: "github"`.

### Connector plugins — thirteen built in, third-party by the same contract

A plugin declares `id`, `label`, `description`, `configSchema`, `validateConfig`, `verify` and
`fetchDelta`. Unused plugins cost zero bytes and zero startup time; adding one needs no new
SQLite table and no custom UI, because `/ui` renders its form from `configSchema` and
`cortex_sources({ action: "catalog" })` serves the same schema to you. Ask for each
`required: true` field and offer the optional filters as one question.

**The thirteen built-in zero-dependency connectors, each with the short checklist to collect:**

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

Every connector reconciles on an opaque cursor (Paperless-ngx queries `modified__gt`), keeps the
source date as bi-temporal `validAt`, resolves names into a Markdown header and structured
metadata, encrypts secrets AES-256-GCM at rest, and retracts documents deleted or untagged
upstream here. Paperless-ngx is the reference: `baseUrl` (instance URL, `http://` allowed, do
not append `/api`) and a read-only API `token` (sent as `Authorization: Token <token>`), plus
optional `tagIds`, `correspondentIds`, `documentTypeIds`, `storagePathIds`.

```text
cortex_sources({ "action": "connector_verify", "pluginId": "paperless-ngx",
                 "config": { "baseUrl": "https://paperless.example.org", "tagIds": "12, 34" },
                 "secrets": { "token": "<read-only-api-token>" } })

cortex_sources({ "action": "connector_connect", "pluginId": "paperless-ngx",
                 "config": { "baseUrl": "https://paperless.example.org" },
                 "secrets": { "token": "<read-only-api-token>" },
                 "scopeId": "scope:team:docs", "name": "Paperless", "autoSyncMinutes": 120 })

cortex_sources({ "action": "connector_sync", "id": "src_…" })
```

HTTP equivalents: `GET /v1/connectors`, `POST /v1/connectors/:pluginId/verify`,
`GET|POST /v1/sources/connectors`, `PATCH|DELETE /v1/sources/connectors/:id`,
`POST /v1/sources/connectors/:id/sync|abort`. A bad token returns
`connector_auth_failed` as `403`, never `401`.

### Local files, directories, vaults and codebases

- `POST /v1/ingest/batch` — multipart/JSON upload of Markdown, PDF, DOCX, PPTX, EPUB, HTML,
  CSV, JSON, YAML, with zero-LLM Code-as-Graph for TS/JS/Py/Go/Rust in the same batch.
- `POST /v1/ingest/dir` — allowlisted server directory, recursive.
- `cortex ingest-file` / `ingest-dir` / `watch-dir` (`--once` for CI) / `ingest-git`.
- Pi and OpenCode adapters: opt-in `autoSeedRepo: true` seeds a detached cold repo on
  `session_start`.

### Memory imports

`cortex import-cogx <dir>` (COGX 0.2, checksummed), `cortex import-mem0 <file>` (Mem0 JSON
export), `cortex import-v1` (Cortex v1 library), `cortex import-letta <dir>` (Letta MemFS —
`MEMORY.md` plus `system/`, `persona/`, `human/`), `cortex import-openclaw <dir>` (OpenClaw
`memory-wiki`, retracted claims tombstoned), and `cortex import-okf <dir>` (OKF v0.2 vault,
trust tiers mapped onto integrity). All take `--scope`, `--dry-run` and `--json`, and write only
through the gateway with content-derived ids, so a replay writes zero duplicates.

### Knowledge outputs and policy

- **Living Knowledge Pages** — `cortex_pages` (`GET|POST /v1/pages`,
  `GET|PATCH /v1/pages/:slug`, `GET /v1/pages/:slug/freshness`). Pages cite their source
  beliefs, so freshness is inspectable.
- **Compiled `SKILL.md`** — `cortex_compile_skill` (`GET /v1/skills/compile`,
  `cortex compile-skill --name … --out SKILL.md --check <artifact.json>`); every compiled
  claim keeps its lineage and can be re-checked for freshness.
- **Per-scope ontology** — `cortex_scope_ontology` (`POST|PATCH /v1/scopes/:id` with an
  `ontology` object, or `ontology: null` to remove). It compiles into the graph extraction
  prompt and is enforced deterministically on relation writes.
- **Ephemeral `task` belief kind** — FTS-only, excluded from vectors and re-embedding.

### Signed Watch webhooks

`GET|POST /v1/webhooks` (+ `GET|PATCH|DELETE /v1/webhooks/:id`, `POST /v1/webhooks/:id/test`)
register a per-scope endpoint that pushes `watch.delta`, `conflict.detected`, `sync.completed`
and `sync.failed` as a signed `POST`. When a secret is set, each delivery carries
`X-Cortex-Event`, `X-Cortex-Delivery` and an `X-Cortex-Signature-256: t=<unix>,v1=<hmac>`
header — the MAC is `HMAC-SHA256(secret, "<t>.<rawBody>")`, so a receiver can verify freshness
and integrity offline. The plaintext secret is never returned; only `hasSecret` leaves the
server.

### Background enrichment jobs

Tier D is one canonical pipeline: `POST /v1/enrich` packs up to **12 chunks** (`14,000` chars)
per call — same-document windows and cross-document short chunks both ride the batch — at
`4,096` output tokens with automatic batch bisection on a truncated reply, and retires Auto-KG
scaffolding once typed entities land (`retireAutoScaffolding: true` default; `chunksPerCall`
1–24 stays a tuning knob). Low-signal stubs are stamped `skipped_low_signal` at `0` LLM calls /
`0` tokens, so `graphComplete` honestly reaches `100%`. `POST /v1/enrich/abort` cancels a run in
flight, mirroring `POST /v1/reembed` and `POST /v1/reembed/abort` for embedding backfills. A
legacy `profile` field is accepted as a no-op; do not send it.

Whenever you connect something, report: what you connected, into which scope, how it stays
fresh (`autoSyncMinutes` or one-shot), and that an upstream deletion retracts downstream.

## Credential contract

| Variable / header | Used by | Notes |
|---|---|---|
| `CORTEX_DB` | canonical stdio/HTTP, CLI | SQLite path; `--db` wins |
| `CORTEX_SCOPE` | canonical server, Hermes provider, CLI | canonical MCP: default write binding (`scope:private`, `--scope` wins; reads still span all authorized scopes); Hermes provider & CLI: pins **both reads and writes** when set (leave unset for OB-17 multi-scope recall; CLI `--all-scopes` / `--scope "*"` overrides) |
| `--scope` | canonical server | default scope binding (`scope:private`) |
| `CORTEX_URL` | Hermes provider, SDK, CLI | daemon base URL, default `http://127.0.0.1:8787` |
| `CORTEX_API_KEY` | hub `/mcp`, daemon `/mcp`, REST | optional on a loopback daemon |
| `X-API-Key` / `Authorization: Bearer` | hub, daemon | scoped key, sent in a header, never a tool argument |

Daemon roles are `read` < `ingest` < `write` < `admin`; the hub uses
`reader` < `writer` < `curator` < `admin`. Minimum role per daemon tool: read for
`cortex_health`, `cortex_recall`, `cortex_graph` (`read`, except `mode: "audit"`, which
requires `admin`), `cortex_graph*`, `cortex_entity_lookup`, `cortex_community_search`,
`cortex_entity_timeline`, `cortex_evidence`, `cortex_compile_skill` and
`cortex_deletion_cert`; ingest for `cortex_record`, `cortex_graph_build`, `cortex_enrich`;
write for `cortex_assert`, `cortex_forget`, `cortex_watch`, `cortex_pages`,
`cortex_scope_ontology`, `cortex_conflicts` and `cortex_prune`; admin for `cortex_sources`
(whose `catalog` action relaxes to `read`). A read-only key calling
`cortex_record` on the daemon gets `403 insufficient_role`; a key whose scope allowlist
excludes the target scope gets `403 scope_forbidden` — neither is a silent no-op. The hub
canonical `/mcp` requires `reader` for `cortex_recall` and `writer` for every other tool.

## Wiring an agent automatically

Every block below is what `cortex install` writes, so you rarely need to hand-edit:

```bash
cortex install <claude-code|opencode|openclaw|pi|hermes|all>   # idempotent, deep-merged
cortex install all --dry-run                                    # planned files + key diffs
cortex uninstall <claude-code|opencode|openclaw|pi|hermes>      # only Cortex-owned keys
```

Detect before you ask. `GET <baseUrl>/health` (daemon up? which `capabilities.tier`? which of
the three lights?), `cortex_sources({ action: "catalog" })` or `GET /v1/connectors` (which
connector plugins exist and their `required` fields), and `cortex install all --dry-run`
(which harnesses are on this machine, and exactly what would change). Then ask the user only
for what a probe cannot answer:

1. A remote daemon: `baseUrl` + a scoped `X-API-Key` (loopback needs none).
2. A tier upgrade above Tier A: an OpenAI-compatible `baseUrl` + API key + model id per role.
3. A git repository: vendor, optional self-hosted Instance URL (`http://` LAN or `https://`),
   repository URL (or browse their repos after a token), and a least-privilege PAT — state the
   exact scopes and that `read_user` / *User: Read* is **never** required.
4. A connector: every `required: true` field from its live `configSchema`, with optional filters
   asked as one question. The thirteen built-in connectors and their per-plugin checklists are
   in "Connectable sources over MCP" above.

## Pi

`~/.pi/agent/mcp.json` (user) or `.pi/mcp.json` (project):

```json
{
  "mcpServers": {
    "cortex": {
      "url": "http://127.0.0.1:8787/mcp",
      "exposure": "direct",
      "description": "Cortex v2 institutional memory (daemon /mcp)"
    },
    "cortex-local": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"],
      "exposure": "direct",
      "description": "Cortex v2 canonical 8-tool server (embedded DB)"
    }
  }
}
```

Or install the native extension: `pi install npm:@mocaos/cortex-pi`. `"exposure": "direct"` is
mandatory for Cortex — Pi's default `codemode` exposure hides the tools behind an activation
step. See `/pi/SKILL.md`.

## Hermes

`$HERMES_HOME/config.yaml` — note the key is `mcp_servers:` (Hermes v0.19+); the toolset
appears as `mcp-cortex`. `HERMES_HOME` is the profile root, so a multi-profile install wires
each profile in its own directory.

Local stdio (embedded database, same file the daemon uses):

```yaml
mcp_servers:
  cortex:
    command: npx
    args:
      - "-y"
      - "@mocaos/cortex-mcp"
      - "--transport"
      - "stdio"
      - "--db"
      - "/home/you/.cortex/cortex.db"
    env:
      CORTEX_DB: "/home/you/.cortex/cortex.db"
```

Remote Streamable HTTP (a running daemon or hub, no child process):

```yaml
mcp_servers:
  cortex:
    url: "https://cortex.example.org/mcp"
    headers:
      X-API-Key: "${CORTEX_API_KEY}"
    enabled: true
    timeout: 60
```

`${CORTEX_API_KEY}` expands from `$HERMES_HOME/.env`; `enabled: true` is explicit because a
disabled entry parses but registers no tools, and `timeout: 60` is seconds — enough for a Tier D
recall. Register or change the entry through the CLI rather than editing the file, because
Hermes's agent file-write guardrail blocks direct `write_file` edits to `config.yaml`:

```bash
hermes mcp add cortex --url https://cortex.example.org/mcp --auth header
hermes config set mcp_servers.cortex.enabled true
hermes mcp list
```

`--auth header` is the verified Hermes v0.19.0 form: it prompts for the token, stores it in
`$HERMES_HOME/.env`, and sends `Authorization: Bearer …`, which Cortex accepts alongside
`X-API-Key`. For non-interactive setup, write the `mcp_servers:` YAML block above with
`X-API-Key: "${CORTEX_API_KEY}"`.

`cortex install hermes` writes `$HERMES_HOME/cortex.json` with `url` only by default (leaving
OB-17 multi-scope recall unpinned; pass `--scope` to pin), plus `plugins/cortex/status.json`.
Hermes names the MCP tools `mcp__cortex__<tool>`. The native MemoryProvider (ambient prefetch,
fail-closed checkpoints, five brain tools) is a separate tier and pairs with either block;
point both at the same database and scope. See `/hermes/SKILL.md`.

## OpenClaw

```bash
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --arg --transport --arg stdio --arg --db --arg "$HOME/.cortex/cortex.db"
openclaw mcp set cortex-hub '{"url":"https://hub.example.org/mcp","transport":"streamable-http","headers":{"X-API-Key":"${CORTEX_API_KEY}"}}'
openclaw mcp doctor cortex --probe
```

Stored under `mcp.servers.<name>`; per-server `toolFilter`, timeouts and `auth: "oauth"` are
supported. See `/openclaw/SKILL.md`.

## OpenCode (V2 config)

`opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "cortex": {
        "type": "remote",
        "url": "http://127.0.0.1:8787/mcp",
        "oauth": false,
        "headers": { "X-API-Key": "{env:CORTEX_API_KEY}" },
        "codemode": false
      },
      "cortex-local": {
        "type": "local",
        "command": ["npx", "-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "{env:CORTEX_DB}"],
        "environment": { "CORTEX_DB": "{env:CORTEX_DB}" },
        "codemode": false
      }
    }
  }
}
```

`{env:NAME}` is the only substitution syntax — `$NAME` is literal. `codemode` defaults to
true; set it false if Cortex's tools must appear directly. See `/opencode/SKILL.md`.

## Claude Code

`.mcp.json` at the repo root (committed, one-time approval):

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" },
      "timeout": 600000
    },
    "cortex-local": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "${CORTEX_DB}"]
    }
  }
}
```

A `url` entry **must** carry `"type": "http"`; without it Claude Code reads the entry as stdio
and silently skips it. See `/claude-code/SKILL.md`.

## Other MCP clients

Any client that speaks stdio works with the same block:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"]
    }
  }
}
```

VS Code uses `"servers"` instead of `"mcpServers"`. Codex CLI uses its own TOML config
(`~/.codex/config.toml`): an `[mcp_servers.cortex]` table with `command = "npx"` and
`args = ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "..."]`. Cursor,
Windsurf, Zed and the rest take the `mcpServers` JSON above. `cortex install` covers
Claude Code, OpenCode, OpenClaw, Pi and Hermes; for anything else, paste the block into that
client's MCP config — the server, the database path and the scope are the only decisions.

## Prompt pattern that works

Once connected, phrase work as institutional operations rather than chat:

- "Record this incident summary in `scope:team:platform` with the Grafana link as source."
- "What do we know about the annual-first pricing decision, and who corroborated it?"
- "Assert that the migration is complete with `claim_key: migration#status`, citing the two
  evidence ids you just recorded and quoting each verbatim."
- "Forget the old retry-policy belief and tell me which derived summaries were rebuilt."
- "Show the `why` lineage for `bl_01H…` — I want the evidence, not the summary."
- "Poll the pricing watch from cursor `w:128` and tell me what changed."

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `ECONNREFUSED 127.0.0.1:8787` | Daemon not running | `npx @mocaos/cortex serve`, or use the canonical stdio server with `--db` |
| Canonical server answers `scope_unknown` | `--scope` names a scope the database does not have | `cortex_scopes({ action: "list" })`; omit `--scope` for `scope:private` |
| `401 unauthorized` on a hub URL | Missing or expired key | Re-issue a scoped key, see `/auth/SKILL.md` |
| `403 insufficient_role` on a write tool | Daemon key is `read`-only | Mint an `ingest`/`write` key for that pipeline |
| `403 scope_forbidden` | Key's scope allowlist excludes the scope | Use an allowed scope or mint a wider key |
| `invalid_argument` on `cortex_assert` | `quotes` sent as strings, or `derived_from` empty | Send `[{ evidence_id, quote }]` and ≥1 live parent |
| `invalid_argument` on `cortex_forget` | Zero or two targets | Pass exactly one of `claim_key` / `evidence_id` / `belief_id` / `value` |
| `not_found` on `cortex_forget` with `claim_key` | No active belief carries that key in the scope | Recall the claim first, or forget by belief id / value |
| Canonical and daemon recall disagree | They point at different databases | Give both the same `--db` / data dir |
| Typed client rejects a result | Client caches an older `outputSchema` | Restart the client to refresh `ttlMs` metadata |
| `cortex_graph_core` returns nothing | Nothing promoted into the graph | Daemon `cortex_graph_build`, or finish an ingest/GitHub sync |
| `cortex_enrich` says `llm_ingestion_not_configured` | No ingest role resolved | Set `CORTEX_INGEST_MODEL` and the shared `CORTEX_LLM_*` pair |
| Tools missing in Claude Code | `url` entry without `"type": "http"` | Add the type field |
| Tools missing in OpenCode | `codemode` left at default true | Set `codemode: false` |
| Recall always abstains | Writing and reading different scopes | Align the bound scope on both connections |
| `cortex_sources` is an unknown tool | That daemon predates the operator tools | Use `GET /v1/connectors`, `POST /v1/sources/git/*`, `GET|POST /v1/pages`; upgrade the daemon when convenient |
| Git token verify says "profile read not granted" | Least-privilege PAT (no `read_user`) | Expected — the token is valid; repository access is proven on connect |
| `connector_auth_failed` (403) | Paperless-ngx token wrong or revoked | Re-issue a read-only API token in Paperless and re-run `connector_verify` |
| Connector connect rejects `config` | A `required: true` field is missing | Re-read `cortex_sources({ action: "catalog" })` and send every required field |
| Git sync stuck, connection locked | Upstream clone hung | `cortex_sources({ action: "git_abort", id })`, then retry |

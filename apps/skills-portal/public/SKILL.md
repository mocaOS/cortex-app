---
name: cortex-skills
version: "2.0.0"
description: Root skill — the entry point for AI agents building on Cortex v2, with the capability map, the eight core MCP tools, exact install lines for five harnesses, and the index of every sub-skill.
category: core
status: active
license: Apache-2.0
---

# Cortex Skills (v2)

Cortex v2 is an **accountable institutional knowledge graph** for swarms of agents and
human teams. Every belief traces to Ed25519-signed immutable evidence, every acceptance
names who allowed it under an explicit scope policy, and every correction or deletion
cascades deterministically through derived facts, summaries, vectors, and synced copies.

This file is the root skill. Fetch it first, then fetch only the sub-skill your current
task needs — each one is a self-contained Markdown file with ground-truth detail.

```
cortexskills.org/SKILL.md          ← you are here (root)
cortexskills.org/{skill}/SKILL.md  ← sub-skills, one per capability
cortexskills.org/index.json        ← manifest_version 2: status, version, sha256 + bytes
                                     for every distributable file, active and archived
```

## What you probably got wrong

1. **Cortex v2 is local-first and zero-Docker.** `npx @mocaos/cortex init` creates a
   SQLite + FTS5 store and a built-in multilingual CPU embedder. No Neo4j, no server LLM
   bill, no API key required. Hub and replica modes are optional.
2. **It is not a vector database with a graph bolted on.** Evidence and beliefs are
   separate records with separate lifecycles. Chunks are gone; recall starts from
   evidence and is augmented by beliefs, entities, and relations.
3. **It is not an app platform.** The v1 in-instance apps host is dropped. Builders
   vibecode apps *around* Cortex over MCP, the SDK, HTTP, or the CLI.
4. **Memory is not append-only.** `forget` writes a value-keyed tombstone that blocks
   re-ingestion of the same claim under any Unicode look-alike, and invalidation
   cascades through every derived artifact (MemoRepair).
5. **Nothing is `true` just because an agent asserted it.** Standing is
   `proposed | corroborated | accepted | contested | superseded | retracted`, and in
   `org` scopes only an off-agent human or curator approval — bound to the payload hash —
   can make a belief `accepted`.
6. **Honest abstention is a feature.** When recall has no grounded evidence it returns
   `nothing_known` instead of a plausible confabulation. Read the flag.

## Sixty-second quickstart

```bash
# 1. Local instance — SQLite + FTS5 + CPU embeddings, no Docker, no API key
npx @mocaos/cortex init
npx @mocaos/cortex status

# 2. Give an agent access — stdio MCP server (any MCP client)
npx @mocaos/cortex-mcp        # reads CORTEX_URL / CORTEX_SCOPE, defaults to local

# 3. Or use the CLI directly
cortex record --from notes.md --scope private
cortex recall "what did we decide about the pricing page?"
cortex assert --claim-key pricing.page --content "Pricing page uses annual-first layout"
```

The local HTTP server listens on `http://127.0.0.1:8787` by default (`cortex serve`), and
serves MCP at `/mcp` plus the REST parity surface. Every harness below can point at
either the stdio server or that URL.

## The core MCP tools

| Tool | What it does | Typical call |
|---|---|---|
| `cortex_recall` | Evidence-first hybrid recall, scoped, with standing and citations | `{ query, scope_ids?, as_of?, k? }` |
| `cortex_record` | Record immutable signed evidence (text, file, URL) | `{ content, source_uri?, source_class?, scope_id }` |
| `cortex_assert` | Assert, corroborate, supersede, or contest a belief | `{ operation, kind, claim_key, content, derived_from[], quotes[] }` |
| `cortex_forget` | Tombstone a claim or belief; cascade invalidation | `{ target, reason, scope_id }` |
| `cortex_graph` | Bipartite evidence↔entity↔belief neighbourhood, lineage | `{ seeds[], depth?, as_of? }` |
| `cortex_work` | Atomic work orders for swarm coordination | `{ operation, lease_ms, scope_id }` |
| `cortex_watch` | Local recall-time change deltas | `{ scope_id, since_seq }` |
| `cortex_scopes` | List/create scopes and inspect acceptance policies | `{ action: "list" \| "create" \| "get" }` |

Four graph-explorer tools (`cortex_graph_core`, `cortex_entity_lookup`,
`cortex_community_search`, `cortex_graph_build`) extend this surface. Full schemas,
transports, scoped `X-API-Key` headers, and per-harness configs:
`cortexskills.org/mcp/SKILL.md`.

## Install in one line per harness

| Harness | Install | Deepest integration |
|---|---|---|
| Pi SDK | `pi install npm:@mocaos/cortex-pi` | Native extension + swarm demo |
| Hermes | copy to `$HERMES_HOME/plugins/cortex/`, then `hermes memory setup` | Native `MemoryProvider`, ambient prefetch |
| OpenClaw | `openclaw skills install ./apps/skills-portal/public/hermes --as cortex` | Skill + cron heartbeat |
| OpenCode | `opencode mcp add cortex --url http://127.0.0.1:8787/mcp` | `mcp.servers` with `codemode: false` |
| Claude Code | `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp` | `.mcp.json` with mandatory `"type": "http"` |

Skills themselves install with `npx skills add mocaOS/cortex-skills --skill <name> -a <agent>`.

## Skill index

### Core

| Skill | Fetch | Use it for |
|---|---|---|
| `cortex` | `/cortex/SKILL.md` | Daily surface: recall, record, assert, forget, standing, citations, abstention |
| `setup` | `/setup/SKILL.md` | Zero-Docker install, local embeddings, optional hub mode |
| `mcp` | `/mcp/SKILL.md` | MCP 2026-07-28, stdio + HTTP, all five harness configs, the 8-tool table |
| `auth` | `/auth/SKILL.md` | Ed25519 principals, scoped keys, curator approvals, crypto-shredding |
| `collections` | `/collections/SKILL.md` | Scopes and Sybil-resistant acceptance policies |

### Features

| Skill | Fetch | Use it for |
|---|---|---|
| `graph` | `/graph/SKILL.md` | Bipartite KG, HippoRAG-2 PPR, standing, bi-temporal `as_of`, lineage, MemoRepair |
| `search` | `/search/SKILL.md` | The 5-arm hybrid recall, RRF, bounded boosts, `nothing_known` |
| `migrate-v1` | `/migrate-v1/SKILL.md` | `cortex import-v1` from a v1 Neo4j/FastAPI ZIP export |
| `memory-hygiene` | `/memory-hygiene/SKILL.md` | Migrating local `MEMORY.md` into private scopes, verified deletion |

### Harnesses

| Skill | Fetch | Use it for |
|---|---|---|
| `pi` | `/pi/SKILL.md` | `@mocaos/cortex-pi`, `createAgentSession`, `createMcpExtension()`, swarm demo |
| `hermes` | `/hermes/SKILL.md` | `$HERMES_HOME/plugins/cortex/`, fail-closed checkpoint, multi-profile swarms |
| `openclaw` | `/openclaw/SKILL.md` | `openclaw skills install`, `openclaw mcp add`, cron heartbeat |
| `opencode` | `/opencode/SKILL.md` | V2 `mcp.servers`, `{env:VAR}`, `codemode: false` |
| `claude-code` | `/claude-code/SKILL.md` | `.mcp.json` with `"type": "http"`, `claude mcp add` |

### Ecosystem and design

| Skill | Fetch | Use it for |
|---|---|---|
| `vibecode` | `/vibecode/SKILL.md` | Building custom apps *around* Cortex v2 — SDK, MCP, scoped keys, evidence-first UI |
| `cortex-design` | `/cortex-design/SKILL.md` | Design tokens and patterns for native-feeling Cortex dashboards |

Archived v1-only skills (`apps`, `x402`, `trainings`, `videogen`) live under
`skills/archive/` in the monorepo and appear in `/index.json` with `"status": "archived"`.
They are not part of the v2 capability surface.

## What the manifest guarantees

`/index.json` is generated by `apps/skills-portal/scripts/build-manifest.mjs` from the
same `SKILL.md` frontmatter the portal shows, so catalogue and folders cannot drift.
It gives you `manifest_version: 2`, each skill's `status` and `version`, and a `sha256`
plus `bytes` for every file — use it to detect updates, verify a multi-file install, and
distinguish active from archived skills. Regeneration is byte-identical; a `--check` run
fails CI on drift or a missing required frontmatter field.

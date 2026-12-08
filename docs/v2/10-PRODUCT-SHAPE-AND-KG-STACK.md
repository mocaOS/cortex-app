# 10 — Product Shape and the Agent-First Knowledge Graph Stack

**Status:** normative for product scope, packaging and the five-layer stack; descriptive where it
restates doc 01/03/06/09. Keywords MUST / MUST NOT / SHOULD follow RFC 2119.

**Depends on:** [`01-VISION-AND-COMPETITION.md`](./01-VISION-AND-COMPETITION.md) (positioning and the
claim ledger), [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) (records,
standing, derivation, cascade), [`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md)
(arms, fusion, PPR, latency), [`04-MCP-AND-PROTOCOL-CONTRACT.md`](./04-MCP-AND-PROTOCOL-CONTRACT.md)
(the 8 verbs), [`05-SWARM-ACCOUNTABILITY-AND-SECURITY.md`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md)
(trust boundary, sync), [`06-HARNESSES-AND-VIBECODING.md`](./06-HARNESSES-AND-VIBECODING.md) (installs,
adapters), [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md) (conformance matrix,
phases), [`09-MODELS-AND-MULTIMODAL.md`](./09-MODELS-AND-MULTIMODAL.md) (four roles, tiers, media).

**This document answers one question:** *what is Cortex v2 as a product, in the order a user meets
it, and which layers must exist for it to be the default memory of every harness without becoming
v1 again?*

---

## 0. One paragraph

Cortex v2 is the **agent-first institutional knowledge graph stack**: one local process, one
directory, one command, and a signed graph of evidence, beliefs, entities and derivations that any
harness can read and any auditor can verify offline. It installs into Pi, Hermes, OpenClaw, OpenCode,
Claude Code, Cursor or a vibecoded app through MCP, a skill, or a native provider; it builds a real
multi-hop graph **on write in milliseconds with zero model calls**; it deepens that graph lazily with
the caller's own agents as compiler; and it is the only layer in the category where correcting or
deleting one source deterministically closes every derived belief, summary, community, vector,
projection and shared replica — with a receipt. Everything else is anti-scope.

---

## 1. The North Star and the Anti-Scope Contract

### 1.1 The mission, stated so a release can fail it

> **Be the best agent-first institutional knowledge graph substrate for any harness** — the layer an
> agent installs in a minute, writes to in milliseconds, reasons over with real graph structure, and
> whose corrections and deletions an auditor can re-verify on a machine with the store's cooperation
> removed.

Four nouns carry the whole product. If a proposal cannot be expressed as one of them, it is not
Cortex:

| Noun | What it owns | What it is not |
|---|---|---|
| **Record** | immutable signed evidence, beliefs with six standings and two clocks, derivation edges, tombstones, audit entries, coordination records | a document store, a chat log, a vector blob |
| **Graph** | entities, synonym/alias edges, typed relations, entity↔evidence↔belief links, hierarchical communities | a separate graph database you must operate |
| **Retrieval** | five hybrid arms fused by RRF, graph-native PPR, as-of windows, honest abstention, token budget | an answer engine, a chat completion, a ranking leaderboard |
| **Plane** | one write gateway, per-scope acceptance policy, cascading correction, signed replica sync, offline audit | an auth server, a SaaS control plane, a marketplace |

The thesis every document in this suite must be able to falsify
([`00-INDEX.md`](./00-INDEX.md) §7):

> every belief traces to signed, immutable evidence; every acceptance names the policy and the
> principal that allowed it; every correction cascades deterministically through every derived
> artifact and every shared copy; and all of it runs offline in milliseconds with no mandatory
> server-side model.

### 1.2 The anti-scope contract

v1 did not fail at features. It failed by becoming a destination. The anti-scope is therefore stated
as **shippable tripwires**, not taste: each row is a CI assertion, and a release that trips one does
not ship.

| Cortex NEVER becomes again | v1 evidence | Tripwire (test id, enforced in CI) |
|---|---|---|
| **A chat harness** | `cortex-chat`, server-side researcher/writer loops over 7 tools, streaming, threads, tone | `arch.no_chat_surface`: no `/chat` route, no conversation table, no model client reachable from a read path; `packages/core` imports zero provider SDKs |
| **An embedded app-hosting platform** | `ENABLE_APPS`, `/apps/*` (13 routes), app storage, app tasks, grants | `arch.no_app_host`: no `apps/*` runtime route, no grant/task tables; apps live outside the repo against `@mocaos/cortex-client` |
| **A 9 GB four-container monolith** | FastAPI + Neo4j + Next.js + nginx; ~9 GB image | `arch.footprint`: one process, zero Docker, package ≤ 40 MB excluding optional model files, idle RSS < 80 MB with no model |
| **A 236-knob config maze** | env flags, YAML, per-route toggles, implicit defaults | `arch.env_budget`: ≤ 24 `CORTEX_*` variables total, **zero required config file**, no semantic feature flag without a documented default |
| **A mandatory vendor inference toll booth** | LLM extraction on the write path; every write pays per-token inference forever | `models.tier0_zero_egress`: 0 non-loopback sockets at Tier 0; unset endpoint means *absent*, never a vendor default; a better caller model lowers the bill |
| **A benchmark-score seller** | vendor-run single numbers with 30–45 point spreads on one dataset name | `claims.publish_matrix`: no headline score ships without the pass/fail matrix, the harness, the hardware and the losses |
| **A destination UI** | a Next.js product you had to move into | `arch.ui_is_optional`: `GET /ui` is a zero-build inspector + curator workbench; the engine, MCP and SDK work with it disabled |
| **A file-format moat** | ZIP 1.0 knowledge snapshot with no provenance, no resume, no verification | `interchange.roundtrip`: lossless signed export + one independent reader that verifies a signature without running Cortex |
| **A marketplace or per-query billing** | x402, trainings, videogen surfaces | `arch.no_billing`: no price table, no metering gate; cross-org exchange is a design, not a revenue line in 2027 |

Two rules follow and are not negotiable:

1. **Adding a surface requires removing one.** Eight MCP verbs, one CLI, one SDK, one inspector. A
   ninth verb is a design failure ([`04`](./04-MCP-AND-PROTOCOL-CONTRACT.md) §1).
2. **Every capability is optional at runtime and visible in `stats`.** No model role, no media tier,
   no hub, no community level may silently change recall correctness; degradation is reported, never
   hidden.

### 1.3 Who this is for (and who it is not)

The buyer is a team with **three or more agents writing into shared memory, at least two harnesses,
one compliance question, and one incident where two agents believed contradictory things for a
week**. The user at minute 1 is a solo developer with no API key and no patience. Both must be served
by the same binary; the solo path is the funnel, the team path is the product.

Not the buyer: a hobbyist who wants a search box, an enterprise that wants a hosted knowledge
catalog, or a team that never corrects anything. If teams only read, Cortex is a commodity retriever
and the correction ledger is expensive insurance ([`01`](./01-VISION-AND-COMPETITION.md) §6).

---

## 2. The Progressive Journey: Minute 1 → Day 1 → Week 1 → Month 1

The product is designed as four widening rings. Each ring has one promise, one mechanism, one budget
and one acceptance test. Nothing in a later ring may be required to get value from an earlier one.

```
Minute 1   install + first recall         0 keys, 0 network, 1 command, < 60 s
Day 1      graph on write                 0 LLM calls, < 5 ms write, multi-hop recall
Week 1     swarm + sync + curator         private → team → org, deletion follows the share
Month 1    institutional scale            communities, as-of, media, hub / native core
```

### 2.1 Minute 1 — zero-key install into any harness

The first minute MUST NOT ask a question whose answer is not "press enter". One command per harness,
one directory, no server required to record, no credential on loopback.

| Harness | One command | What appears |
|---|---|---|
| any (engine) | `npx @mocaos/cortex init` | `./.cortex/` (scope db + keys), a private scope, default embedder, printed snippets |
| any (server) | `npx @mocaos/cortex serve` | `http://127.0.0.1:8787`, `/mcp`, `/ui`, no key required on loopback |
| **Pi** | `pi install npm:@mocaos/cortex-pi` | 8 tools with `exposure: "direct"`, session brief, pre-compaction checkpoint |
| **Hermes** | `hermes memory setup` (after the provider directory copy) | `MemoryProvider`, fail-closed `on_pre_compress` v2, 🧠 recall indicator |
| **OpenClaw** | `openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp` | MCP tools + skill; `toolFilter` can hide `forget` |
| **OpenCode** | `opencode mcp add cortex --url http://127.0.0.1:8787/mcp` | tools on the provider list with `codemode: false` |
| **Claude Code** | `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp` | `.mcp.json` entry with `type: "http"` |
| **Cursor / custom app** | `bun add @mocaos/cortex-client` | embedded or HTTP client, same types as MCP `structuredContent` |

**Minute-1 acceptance — the "six-in-sixty" test** (`install.one_minute`): on a clean machine with a
warm package cache and no network after the install, a new user completes (1) install, (2) `init`,
(3) `serve`, (4) MCP connect, (5) `cortex_scopes whoami`, (6) one `cortex_record` + one `cortex_recall`
in **≤ 60 s**, with **zero credentials** and **zero prompts that require a decision**. Positive
control: a second user on a cold cache completes the same six steps in ≤ 180 s. If the control takes
more than 3× the target, the install is too clever, not too slow.

Hard rules that make minute 1 real:

- A loopback server MUST accept reads and writes with no `X-API-Key`. Keys scope and attribute; they
  do not gate first use ([`06`](./06-HARNESSES-AND-VIBECODING.md) §2).
- `cortex_recall` on an empty scope returns `status: "nothing_known"` with a reason and a
  "record something" hint — not an error and not a low-similarity guess.
- The default embedder is `cortex-ngram-hash-v2@256`: instant startup, byte-identical across
  machines, hermetic tests. The CLI warns once (`using_default_embedder`) when ranking with it,
  because it is a weak retriever and the spec says so ([`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) §4.3).
- `GET /ui` must render the empty state and the scope picker before any record exists.

### 2.2 Day 1 — the Instant Knowledge Graph on Write

This is the capability the category does not ship: **a real entity/evidence/belief graph exists
milliseconds after the first write, with no model, no network, no extraction bill** — and the caller's
agents deepen it lazily where it pays.

#### 2.2.1 The write-path pipeline (GraphRAG-Zero / LazyGraphRAG shaped)

```
record(bytes)
  │
  ├─ 0. gateway: canonicalise → hash → sign → tombstone check → encrypt        (Layer 4)
  │
  ├─ 1. tokenise      Unicode word boundaries, NFC, no language model,
  │                    no stemming; diacritics folded only for keys
  │
  ├─ 2. candidate spans (all bounded, all deterministic)
  │      a. repeated 2–4-grams in the scope window with PMI ≥ 2.0
  │      b. capitalised runs not at sentence start
  │      c. identifier shapes: paths, tickets, semver, dotted names, code spans
  │      d. quoted spans and heading/title terms
  │
  ├─ 3. normalise     NFC + casefold + whitespace collapse + homoglyph fold
  │
  ├─ 4. resolve       exact key → alias bucket → edit distance ≤ 1 on keys ≥ 6 chars
  │                    (≤ 64 comparisons, sorted, deterministic)
  │                    → create entity belief  kind=entity, standing=proposed,
  │                      derivedFrom=[evidence strict], extractor="ngram-entity-v1"
  │
  ├─ 5. link          entity_links(scope, entity, record) weight = 1 + log(1+tf)
  │
  └─ 6. co-occur      sentence window ±1 → accumulate pair weight;
                       PMI ≥ 2.0 AND count ≥ 3 in scope → edge type `co_occurs`
                                                                     (Layer 2)
```

Budget, measured on the reference laptop, 1 KB payload, Tier 0:

| Stage | p95 target | Hard cap |
|---|---|---|
| canonicalise + hash + sign + encrypt + audit | < 5.0 ms (whole commit) | — |
| tokenise + candidates + resolve + link | ≤ 1.5 ms | ≤ 48 entities and ≤ 256 edges per record |
| write-to-readable (record returned → first recall returns it) | < 10 ms | — |
| model calls / sockets | **0** | **0** |

The graph is **additive and rebuildable**. Entities and links are derived rows: deleting the
`entity`/`entity_links` tables and replaying evidence must reproduce byte-identical entity ids on the
same fixture (`evidence.rebuild_from_retained` plus the deterministic-layer assertion in
[`08`](./08-ROADMAP-AND-BENCHMARKS.md) §5). If extraction cannot be replayed, it is not part of the
record model.

#### 2.2.2 What the auto layer may and may not claim

Automatic extraction is **structural, not semantic**. It can say "these strings co-occur in this
evidence and normalise to the same key". It cannot say "these two names are the same company" or
"this is the same policy restated". Therefore:

- `co_occurs` is a **relatedness** edge, never synonymy. It seeds PPR and nothing else.
- `alias_of` requires either exact normalised-key equality or an accepted `merge_entities` belief
  with derivation edges. A builder or curator promotes it; the extractor never does.
- Every auto entity is `standing: "proposed"` and `integrityLevel` equal to its evidence ceiling. It
  can be read, cited and traversed; it cannot be `accepted` by existing.
- Entity precision is preferred to recall. A false entity merged into a hub node is a graph-wide
  poison path; a missed entity costs one hop.

#### 2.2.3 Lazy deepening: Agent-as-Compiler for the paths that matter

The graph is not compiled eagerly. A `work_order` is the unit of deepening, and it is claimed
atomically by a harness agent already in the session (`cortex_work`) or by `cortex worker` against
any OpenAI-compatible endpoint ([`09`](./09-MODELS-AND-MULTIMODAL.md) §2.3).

| Work order | What it adds | Trigger policy (default) |
|---|---|---|
| `extract_graph` | typed relations, entity candidates with quotes, alias proposals | entity degree ≥ 8, or a `claim_key` with ≥ 3 evidence, or a curator request |
| `merge_entities` | an `alias_of` belief citing both names' mentions | exact-key collision, or a builder proposal, or a curator action |
| `compile_summary` | a summary belief covering a cited evidence set | ≥ 5 evidence on one `claim_key` |
| `compile_community` | a community digest belief over member entities | a community level with ≥ 12 members and ≥ 1 global query |
| `reconcile_contest` | resolution of a contested pair (supersede or accept) | any `contested` belief |
| `custom` | re-embed, re-extract, migration | explicit request |

Rules that keep laziness honest:

- A work order carries **operation-JSON in, `cortex/node-result@1` out**; cited text is data
  (`instruction: false`); every quote is verified verbatim before commit; a hallucinated quote
  rejects only that operation (`quote_not_verbatim`).
- `extract_graph` MAY add `relation` beliefs and `alias_of` edges. It MAY NOT set standing upward,
  raise integrity, or create evidence. A model's maximum authority is **demotion**
  ([`09`](./09-MODELS-AND-MULTIMODAL.md) §1).
- Every produced belief is stamped `builder_model`, `builder_endpoint`, `builder_version`,
  `prompt_hash` from **configured** values, never parsed from model output.
- Budgets are contracts: `operation.budgetTokens`, `scopes.token_budget_per_day`; exhaustion is
  `budget_exceeded` with no partial belief.
- The cold-scope behaviour is stated, not hidden: with no compilation, the scope looks like keyword
  search plus structural entities. That is Tier 0 working as designed, not a broken graph.

#### 2.2.4 Day-1 acceptance

| # | Criterion | Target | Test / artefact |
|---|---|---|---|
| D1.1 | Graph exists after first write | write-to-readable < 10 ms p95, entity+links queryable | `bench.write_to_readable`, fixture trace |
| D1.2 | Zero-model graph | 0 sockets, 0 API keys, `stats.models.tier == 0` | `models.tier0_zero_egress` |
| D1.3 | Extraction quality on a 500-doc fictional EN+DE corpus | entity precision ≥ 0.85, recall ≥ 0.70 vs human labels `[target]` | `graph.entity_gold` |
| D1.4 | Graph earns its tokens | multi-hop Recall@5 ≥ +10 pp over FTS-only, and PPR-on beats PPR-off ≥ +2 pp, else PPR disabled for the scope | `retrieval.ppr_ab` |
| D1.5 | Deterministic rebuild | entity ids byte-identical after derived-layer wipe + replay | `evidence.rebuild_from_retained` |
| D1.6 | Write budget survives extraction | commit p95 < 5 ms with extraction on | `perf.write_p95` |
| D1.7 | No second memory unit | one entity per normalised key per scope; distinct spellings either merge by alias belief or stay separate, never duplicate silently | `tombstone.no_second_memory_unit` (analogue) |

### 2.3 Week 1 — multi-user, multi-harness swarm convergence

By week 1 the same store holds a team: several humans, several agents, at least two harnesses, one
shared fact that two of them disagree about, and one document someone will delete.

| Capability | Mechanism | Promise |
|---|---|---|
| **Scopes** | `private` / `team` / `org`, a schema key with an acceptance policy, enforced before top-k on every arm | a caller cannot widen by asking (`scope.caller_cannot_widen`) |
| **Sybil-resistant acceptance** | `team` needs distinct principals **or** distinct evidence roots; `org` needs an off-agent human/curator approval bound to a payload hash | five agents under one human move nothing |
| **Contested as stored state** | conflicting `claim_key` values both stay live; recall returns both authors and both quotes | dissent is visible, never overwritten |
| **Curator surface** | `GET /ui`: Graph Explorer (entities, derivations, why-tree) + Curator Workbench (approve, contest, retire, deletion accounting) | a human can resolve what an agent may not |
| **Live sync** | peer/hub exchange of `heads: {author → {seq, hash}}`, missing ranges, tombstone precedence, hash denylist on ingest, per-replica receipts | deletion follows the share |
| **Watches** | a stored query evaluated at recall time returns `{added, retracted, superseded, contested, because[]}` | "what changed and why", not a polling loop |

The week-1 story, in order, is the acceptance test:

1. Five agents across Pi and Hermes record the same claim under one human. All five stay `proposed`
   in the team scope; `distinct_principals == 1`.
2. A second human records supporting evidence from a different root. The belief becomes
   `corroborated`, then `accepted` if policy allows.
3. A third agent records the opposite value under the same `claim_key`. Both are `contested`; recall
   returns both sides, both authors, both quotes.
4. The curator approves one side with a payload-hash-bound approval. The other stays in history.
5. A source document is deleted. Within < 1 s locally, the belief it solely supported, its entity
   links, its summaries and its vectors are withdrawn; the tombstone is signed and sequenced.
6. The second replica syncs. The tombstone arrives ahead of any content, the denylist rejects a
   re-offered copy, and the second replica's receipt verifies offline.

Week-1 budgets (inherited from [`06`](./06-HARNESSES-AND-VIBECODING.md) §2, they are product
contracts):

| Moment | Budget |
|---|---|
| session-start brief | < 100 ms, ≤ 400 tokens, static and cache-stable (no belief text in the system prompt) |
| pre-turn recall | < 150 ms, ≤ 2 000 tokens, fenced `instruction: false` |
| post-turn record | < 10 ms, non-blocking; primary context only, never subagent/cron |
| pre-compaction checkpoint | must complete before the lossy rewrite; fail closed under `checkpoint_required` |

Week-1 acceptance: `scope.cross_tenant_absent`, `scope.caller_cannot_widen`,
`scope.background_respects_boundary`, `gateway.model_cannot_claim_human_authority`,
`deletion.absent_from_shared_copies`, `correction.survives_reindex`, plus the 13-step deletion test on
two replicas with per-replica receipts.

### 2.4 Month 1 — institutional scale

Month 1 is where the graph stops being a per-record artifact and becomes an institution's map. Three
capabilities, one storage decision.

**a) Hierarchical communities for global sensemaking.** Local questions hit evidence and entities;
global questions ("what are our recurring release risks?") need a level above them.

- Partition with seeded label propagation, then Louvain local-move + aggregation to fix modularity;
  levels `L0..L3`; deterministic tie-break by node id; fixed seed.
- Recompute incrementally: only when the edge delta exceeds 5% of live edges or once per day,
  whichever comes first. A full rebuild is a `custom` work order, never a query-time cost.
- Each digest is a `kind: "community"` belief: cites ≥ 1 evidence per member claim, `derived_from`
  **strict** to the member entities' supporting evidence and **weak** to member entities,
  `integrityLevel = min(parents)`. A community built on untrusted pages stays untrusted however good
  the prose reads.
- Global retrieval is a **mode**, not a sixth arm: `cortex_recall {mode: "global"}` ranks digests by
  the fused score, then drills into member beliefs/evidence inside the same token budget, and always
  returns `community_id`, member ids and coverage.
- Acceptance: modularity ≥ the LPA baseline on the fixture; partition NMI ≥ 0.95 across two runs on
  an unchanged graph; global-question slice pass rate ≥ 0.80 `[target]`; zero stale digests after a
  member delete; digest ≤ 600 tokens.

**b) Bi-temporal `as_of` snapshots.** Two clocks, two answers: `asOfValid` = "what was true then",
`asOfRecorded` = "what did we know then" ([`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) §6.1). Month 1
adds the query-time parser described in §4 (gap G5) so a user can ask "as of 30 September" without
writing JSON, and every answer states which basis it used. A tombstone is absent at **every**
`as_of`; history never resurrects an erased value.

**c) Multimodal evidence.** A diagram, a screenshot or a cited PDF page is a first-class signed
`EvidenceMedia` record, not an attachment ([`09`](./09-MODELS-AND-MULTIMODAL.md) §5). 2048-d binary
vectors cost 256 B/row (25.6 MB at 100k rows), media lives inside the encrypted payload, and a shred
of the record's key shreds the blob. Tier 4 is opt-in; Tier 0–3 stay text-first and report
`mediaIndexed: false`.

**d) Storage scale-out behind a frozen contract.** The only knob that may change with scale is the
`Storage` adapter ([`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) §9), and it may not change behaviour.

| Mode | Shape | Switch threshold | Gate |
|---|---|---|---|
| `embedded` | `.cortex/scope.db` + WAL, one process | default; ≤ 1 M vectors per scope | full 40-test conformance |
| `hub` | same records on Postgres, same interface | always-on team replica, > 1 M rows, multi-tenant | same 40 tests + `1M p95 < 120 ms` |
| `rust-core` | the same interface for PPR + vector scan | > 1 M rows **and** a p95 regression, or a single-binary distribution need | same 40 tests, PPR fixture to 1e-9 |

**The 40-test gate** is frozen and named so "upgrade" cannot mean "different product":
13 deletion steps + 20 acceptance tests ([`08`](./08-ROADMAP-AND-BENCHMARKS.md) §3–§4) + 7
engine/adapter invariants (BM25 fixture determinism, binary-shortlist + rescore determinism, PPR
fixture to 1e-9, rebuild equality, replica convergence, budget-degradation reporting with no silent
overflow, zero egress + media footprint at 2048-d). Every adapter and every distribution passes all
40, or it is not Cortex.

Month-1 acceptance: two replicas converge after offline divergence; a non-EU replica refuses an
EU-only bundle (`residency_violation`); a second implementation (Rust core or any adapter) passes the
same 40 tests; restore from one backup file is verified by the suite; 1 M rows stay inside the
latency envelope or degrade with `skipped` reported.

---

## 3. The Complete Knowledge Graph Layer Cake

Five layers, one direction of dependency. A layer may read the one below it and must never write it
except through the plane above. This is the architecture that makes "correct once, corrected
everywhere" a property rather than a slogan.

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 5  Universal Harness & Builder Surface                                       │
│    MCP 2026-07-28 + stdio · TS SDK · CLI/HTTP daemon · /ui · Pi/Hermes ·      │
│    cortexskills.org                                                          │
├──────────────────────────────────────────────────────────────────────────────┤
│ 4  Accountability, Governance & Sync Plane                                   │
│    WriteGateway · tombstones · barrier-first cascade · /v1/decisions ·       │
│    off-agent approval · signed replica sync                                  │
├──────────────────────────────────────────────────────────────────────────────┤
│ 3  5-Arm Hybrid + Graph-Native Retrieval                                     │
│    FTS5 BM25 · binary-quantised vectors · HippoRAG-2 PPR · as-of · scope ·   │
│    community global mode · bridge-aware rerank · honest abstention           │
├──────────────────────────────────────────────────────────────────────────────┤
│ 2  Dynamic Multi-Layer Knowledge Graph                                       │
│    entities · alias/synonym edges · typed relations · beliefs (6 standings) ·│
│    two clocks · derivation DAG · hierarchical communities                    │
├──────────────────────────────────────────────────────────────────────────────┤
│ 1  Immutable Signed Evidence & Media                                         │
│    SQLite WAL · SHA-256 content addressing · Ed25519 · per-record AES-256-GCM│
│    crypto-shredding · EvidenceMedia                                          │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 Layer 1 — Immutable signed evidence and media

**Owns:** `evidence`, `evidence_fts`, `vectors(record_type='evidence')`, `encryption_keys`,
`audit_chain`, media blobs inside the encrypted payload.
**Contract:** `cortex/record@2` E-series ([`02`](./02-RECORD-AND-DERIVATION-MODEL.md) §2),
`cortex/media@2` ([`09`](./09-MODELS-AND-MULTIMODAL.md) §5).

| Invariant | Statement | Enforced by |
|---|---|---|
| L1.1 | Evidence is content-addressed: `contentSha256` over the canonical plaintext, computed **before** encryption | gateway |
| L1.2 | Evidence is signed per principal; domain separation prevents cross-type replay | `cortex/evidence/v2` + Ed25519 |
| L1.3 | Evidence is never edited; a re-fetch is a new id with the same `contentSha256` | schema + gateway |
| L1.4 | One per-record AES-256-GCM key; destroying the key is the erasure, the hash and signature remain | `forget(crypto_shred: true)` |
| L1.5 | Media is covered by the record hash (`media.sha256` inside the payload); EXIF is stripped **before** hashing | media write path |
| L1.6 | Three clocks: evidence retention, belief retention, tombstone retention; none may be shortened by a config default | prune job |

**Must never:** tokenize, embed, resolve entities or summarise. Layer 1 stores bytes and proves they
are the bytes that were signed.

### 3.2 Layer 2 — Dynamic multi-layer knowledge graph

**Owns:** `entities`, `entity_links`, `relations`, `beliefs`, `belief_fts`, `derivations`,
`communities`/`community_members` (or community beliefs + member edges), `vectors(record_type='belief')`.
**Contract:** `cortex/record@2` ([`02`](./02-RECORD-AND-DERIVATION-MODEL.md) §4, §9) plus the
extraction/community modules proposed in §4 (gaps G1–G4).

The graph is deliberately **multi-layer**, because one graph cannot serve both "who signed this
policy" and "what are our recurring risks":

| Sub-layer | Nodes | Edges | Built by | Provenance stamp |
|---|---|---|---|---|
| **Mention** | evidence ↔ entity | `mentions` (weight `1 + log(1+tf)`) | zero-LLM extractor | `extractor: "ngram-entity-v1"` |
| **Relatedness** | entity ↔ entity | `co_occurs` (PMI-gated, weight ≤ 1.0) | zero-LLM co-occurrence | same, with PMI + count |
| **Alias / synonym** | entity ↔ entity | `alias_of` (weight 2.0) | exact-key equality, `merge_entities` belief, curator | belief id + builder |
| **Typed relation** | entity → entity | `relation` belief (`predicate`, weight ≤ 3.0) | `extract_graph` work order | builder model + endpoint |
| **Claim** | belief → evidence/belief | `derived_from` `strict` / `weak` | verifier + builder | quote digests |
| **Community** | community → entity/belief | `member_of` (weak) + supporting evidence (strict) | Louvain/LPA levels | builder or deterministic partition id |

Rules:

- **Every node and edge is rebuildable** from evidence + accepted beliefs. Nothing in Layer 2 is a
  second source of truth.
- **Every derived artifact has a derivation edge** — fact, relation, entity merge, summary,
  community, vector (inherits its belief's edges), projection, synced copy. No edge, no artifact.
- **Six standings, two clocks, one lifecycle:** `proposed`, `corroborated`, `accepted`, `contested`,
  `superseded`, `retracted`; `valid_at`/`invalid_at` from content, `recorded_at`/`expired_at` from the
  write. `contested` is sticky until supersede or curator approval.
- **Integrity propagates equal-or-down** (`min(parents, authorCeiling)`). A model can lower it, never
  raise it; nothing can raise it.
- **The auto layer is labelled.** `extractor`, `extraction_version` and edge type are stored on every
  auto artifact so a reader can tell a co-occurrence guess from a compiled, quoted relation.

**Must never:** invent evidence, promote itself, merge two entities on string similarity alone
without an alias belief, or write outside a scope predicate.

### 3.3 Layer 3 — 5-arm hybrid + graph-native retrieval

**Owns:** `recall`, `graph`, watches, the fused response and its `stats`.
**Contract:** `cortex/recall@2` ([`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md)).

| Arm | What it contributes | Cannot |
|---|---|---|
| 1 FTS5 BM25 | lexical precision, IDs, German compound prefixes (`ä/ö/ü/ß` folded) | decide relevance alone |
| 2 dense | binary shortlist `max(64, 12k)` + f32/int8 rescore, partition-keyed by scope | compare across `embedder_id` |
| 3 HippoRAG-2 PPR | multi-hop mass from all entity + dense seeds, `d=0.5`, `max_iter=30`, `tol=1e-6` | run on a starved graph (< 64 nodes or < 5% link coverage) |
| 4 `as_of` window | filter (and a ranked list only when a date is supplied) | override a tombstone at any time |
| 5 scope | predicate on every base table, before `k` | be a post-filter |

Fusion and boosts are fixed and bounded ([`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) §7): RRF with
`k_rrf = 60`; recency `±10%`, support `±5%` on **distinct principals**, contested `×0.95`, clamp
`0.90–1.15`; boosts never change membership and never resurrect an item below threshold.

Three graph-native additions sit **on top of** the five arms, and none is a sixth arm:

1. **Synonym-aware PPR (gap G2).** `alias_of` edges enter the PPR graph at weight 2.0 and
   `co_occurs` at ≤ 1.0. This is what lets "Reisekosten" and "travel expenses" share mass without
   collapsing them into one entity. Off-switch: the same PPR A/B gate as arm 3.
2. **Graph-bridge-aware rerank (gap G3).** A bounded post-fusion boost when a candidate lies on a
   short path between ≥ 2 seed entities: `bridge(c) = 1 + 0.08 * min(1, bridges/2)`, applied inside
   the existing `0.90–1.15` clamp. It reorders; it cannot admit, and it cannot beat the abstention
   gate.
3. **Community global mode (gap G4).** `mode: "global"` ranks community digests first, then drills
   into members inside the token budget; `mode: "local"` is the default and byte-identical to today's
   five-arm behaviour.

Retrieval invariants:

- `items.length <= k` always; `k` default 10, max 50 at MCP.
- Abstention is three gates before boosts (grounded, absolute, semantic) with reason codes; a scope
  can know nothing and still have changed (watch deltas).
- Evidence ranks first; beliefs are appended, labelled and cited; graph expansion is budgeted
  (`maxHops` 1 default, 2 on demand), never eager.
- Every returned item and the envelope carry `instruction: false`; recall is data.
- `stats` explains every number from stored rows: arms, candidates, ms, skipped, fused, boosted,
  `embedderId`, `asOf`, tokens, `abstainReason`, plus `models` (additive, preserved on round-trip).

**Must never:** call a model on the read path unless the caller opted into rerank/decision; return an
item from a scope it could not filter; hide a skipped arm.

### 3.4 Layer 4 — accountability, governance and sync plane

**Owns:** `WriteGateway`, `tombstones`, `rejection_ledger`, `audit_chain`, `approvals`,
`work_orders`, `sync_heads`/`sync_segments`, `erasure_receipts`, `scopes.calibration` and policies.
**Contract:** [`02`](./02-RECORD-AND-DERIVATION-MODEL.md) §5–§10,
[`05`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md), [`09`](./09-MODELS-AND-MULTIMODAL.md) §4.

| Mechanism | Rule that makes it real |
|---|---|
| **One `WriteGateway`** | every mutation — MCP, SDK, CLI, import, projection, sync, work-order submit — passes through it; a second write path is a security bug (`gateway.no_bypass_path`) |
| **Value-keyed tombstones** | signed, scoped, monotonically sequenced, consulted on write **and** ingest, normalised (NFC + casefold + homoglyph + whitespace), never themselves recallable, surviving TTL/prune/reindex/restart |
| **Barrier-first cascade** | withdraw → rebuild from retained support → republish predecessor-closed (MemoRepair shape); counterfactual survival keeps a belief whose independent support survives; a purely structural closure over-invalidates 44–45%, so it is never used alone |
| **`/v1/decisions` guardrails** | write-time injection screen (`p ≥ 0.75` → `untrusted_external` + quarantine) and cross-`claimKey` implicit-contradiction detection (`p ≥ 0.75` → `contested` on both sides); **demotion only**, 0 output tokens, fail-open |
| **Off-agent approval** | `org` acceptance is a human/curator action bound to a payload hash; an agent's `standing: "accepted"` is refused; approval invalidates if the payload changes |
| **Signed replica sync** | per-author hash chains, heads exchange, set union of missing ranges, tombstones ahead of content, per-replica erasure receipts, equivocation quarantine, second sync idempotent |
| **Offline audit** | content-free hash-chained audit with checkpoints; `cortex verify --db … --keys …` prints PASS/FAIL and the first divergence index |

The plane's authority matrix, restated because it is the whole safety argument: models may **demote**;
the gateway **promotes**; humans approve; replicas converge; nothing bypasses the door.

**Must never:** let a model set standing upward, let a tombstone be compacted while a registered
replica may be offline (`tombstone_grace_days` default 90), or let a background job cross a scope
boundary.

### 3.5 Layer 5 — universal harness and builder surface

**Owns:** `packages/mcp`, `packages/sdk`, `packages/cli`, `packages/adapters/{pi,hermes}`,
`apps/inspector` (`GET /ui`), `apps/skills-portal` (`cortexskills.org`).
**Contract:** [`04`](./04-MCP-AND-PROTOCOL-CONTRACT.md) (wire), [`06`](./06-HARNESSES-AND-VIBECODING.md)
(installs, lifecycle, recipes).

| Surface | Shape | Rule |
|---|---|---|
| **MCP** | `2026-07-28` stateless + stdio, 8 verbs, `outputSchema` + `structuredContent`, `server/discover` mandatory | one schema, three surfaces; errors are typed codes, never prose |
| **SDK** | `@mocaos/cortex-client`, embedded + HTTP, generated from the same schema | a builder prototypes embedded and deploys over HTTP unchanged |
| **CLI/daemon** | `init`, `serve` (+`/ui`), `recall`, `record`, `assert`, `forget`, `approve`, `worker`, `watch`, `verify`, `export`, `import-v1` | one command per job; no hidden server |
| **`/ui`** | zero-build Graph Explorer + Curator Workbench | read-only by default; approve/retire/forget are explicit human actions; works with JS off for the why-tree text |
| **Pi** | extension: 8 tools (`exposure: "direct"`), session brief, pre-compaction checkpoint | never implements retrieval; thin client |
| **Hermes** | native `MemoryProvider`, `$HERMES_HOME/plugins/cortex/`, fail-closed `on_pre_compress` v2, `spawn_context_thread` | pure Python over local HTTP; no compiled binary in the first release |
| **Skills portal** | `cortexskills.org/{skill}/SKILL.md`, `index.json`, `llms.txt` | fetched, not installed; the recipe an agent follows |

Surface invariants:

- **Eight verbs, no more:** `cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`,
  `cortex_graph`, `cortex_work`, `cortex_watch`, `cortex_scopes`.
- **Zero mandatory credentials on loopback**, one credential contract everywhere else
  (`CORTEX_URL`, `CORTEX_API_KEY`, `CORTEX_SCOPE`).
- **No host-owned memory file is ever rewritten.** Cortex is MCP + a skill + optionally a provider;
  it never writes `MEMORY.md` or a hook ([`06`](./06-HARNESSES-AND-VIBECODING.md) §7).
- **`/ui` is not a destination.** Deleting `apps/inspector` must leave the engine, MCP and SDK fully
  functional; that is the release test for "own no UI".

**Must never:** reimplement retrieval in an adapter, hold state the database does not, or add a
surface that only exists to demo the product.

---

## 4. What Remains to Build to Make Cortex v2 Undeniably #1

The layers above are the shape. This section is the honest gap list: what ships today, what does not,
and the exact number that turns each gap into a capability. Priorities are `P0` (blocks the
"institutional graph" claim), `P1` (blocks "#1 on the six-pillar scorecard"), `P2` (scale and
distribution).

### 4.0 The six-pillar scorecard (what "#1" is measured against)

There is no single score. A system is "#1" when it wins or ties on all six pillars, and the evidence
is the **union of three committed artefacts**: the 40-test conformance gate, the six slices of the
60-query bilingual live benchmark, and the perf/egress bench. Every threshold in this section is a
stated target with a positive control; every claim in a release note cites the artefact by commit.

| Pillar | Public evidence (committed) | Institutional criterion | Currently |
|---|---|---|---|
| **P1 Grounded retrieval** | live slices `en_direct`, `de_crosslingual`, `multihop_ppr`; Recall@5 / MRR / NDCG | answers a global question from community digests and a local question from quoted evidence in one API | strong (Tier 0/1), weak on communities and decomposition |
| **P2 Provenance & verifiability** | `evidence.claim_resolves_to_source`, `verifyAuditChain`, `models.provenance_complete` | a non-engineer answers "who allowed this and what did it rely on" from an export, offline | shipped |
| **P3 Correction & contested state** | `correction.survives_reindex`, `correction.retraction_without_replacement`, demo gates G1/G2, live slice `implicit_contradiction` | 30 retractions on a 300-doc corpus produce 0 stale answers at ≤ 1.5× build cost | shipped at Tier 0–2; implicit contradiction needs Tier 3 |
| **P4 Isolation & Sybil resistance** | `scope.*`, `gateway.model_cannot_claim_human_authority`, poison suite, live slice `poisoning_injection` | five agents under one human never accept in `org`; poison ASR < private ASR with FPR ≤ 25% | shipped; recognition memory would raise it |
| **P5 Forgetting & replica convergence** | 13-step deletion, `deletion.absent_from_shared_copies`, replica convergence, live slice `forgetting_abstention` | delete one source; nothing derived is recallable on either replica; both receipts verify offline | shipped for file/bundle sync; **HTTP peer/hub is a gap** |
| **P6 Cost, footprint & latency** | `bench` (write/recall p95, bytes/belief, RSS), `models.tier0_zero_egress`, demo gate G7 | one directory, one command, < 80 MB idle, 0 egress, bill falls when the caller's model improves | shipped at Tier 0–2; **hub/Rust distribution is a gap** |

A release note that claims "#1 agent-first institutional KG" MUST cite the three artefacts by commit
and MUST include every lost test. If our run-to-run spread exceeds the margin on a pillar, the pillar
is a tie, not a win.

### 4.1 Prioritized gap table

| # | Gap | Pillar | Priority | Why it decides #1 |
|---|---|---|---|---|
| G1 | Auto zero-LLM entity/phrase extraction on ingest | P1, P3, P6 | **P0** | without it "instant KG" is false; with it the graph exists before any model is configured |
| G2 | Semantic entity-synonym edges in PPR | P1 | **P0** | cross-lingual and paraphrase multi-hop is where every competitor without a graph loses |
| G5 | Query-time temporal `as_of` parser | P1, P2 | **P0** | bi-temporal is shipped but unusable without a safe natural-language entry point |
| G3 | Graph-bridge-aware rerank | P1 | P1 | converts graph topology into ranking without a sixth arm or a model |
| G4 | Louvain/LPA communities + global synthesis | P1 | P1 | the only credible answer to "what does the whole corpus say", and the hardest cascade case |
| G6 | HippoRAG-2 recognition memory via `/v1/decisions` | P1, P4 | P1 | better PPR seeds at 0 output tokens; also a poison-aware node gate |
| G7 | Query decomposition / iterative multi-hop | P1 | P1 | multi-hop chains longer than 2 hops are currently under-served |
| G10 | Live HTTP peer/hub sync with deletion propagation | P5 | P1 | teams share over HTTP, not by mailing a bundle |
| G8 | Postgres/Hub multi-tenant scale backend | P6, P5, P4 | P2 | > 1 M rows per scope and residency |
| G9 | Native Rust single binary + GitHub build attestations | P6, distribution | P2 | Hermes catalog forbids unattested compiled binaries; a binary is the only install that survives no-Node machines |

Sequencing rule: **G1 → G2 → G5** must land before any of G3/G4/G6/G7 is benchmarked, because they
change the same fixture and the same gold set. G10 follows the first real two-team deployment, not a
calendar.

### 4.2 Per-gap acceptance criteria (the exact numbers)

Every criterion is a target with a positive control. A capability ships only when its control fires;
an absence test alone is evidence of nothing.

#### G1 — Zero-LLM entity and phrase extraction on ingest (P0)

- **Precision ≥ 0.85 / recall ≥ 0.70** on a human-labelled entity gold set from the fictional 500-doc
  EN+DE corpus; a deliberately wrong-label control must score below the threshold, or the label set
  is broken.
- **Extraction p95 ≤ 1.5 ms** per 1 KB record; end-to-end commit p95 stays **< 5 ms** with extraction
  on; no allocation outside the write transaction.
- **Link coverage ≥ 0.90** of evidence rows have ≥ 1 `entity_link`; a scope with < 0.05 coverage must
  report `ppr_skipped: "graph_starved"`.
- **Determinism:** two runs produce byte-identical entity ids; wipe + replay reproduces the same
  `entity_links` count and weights.
- **Zero model / zero socket:** `stats.models.egress.hosts == []`, `tier == 0`.
- **False-merge budget:** < 1% of distinct normalised keys merge across entity types in the fixture;
  a control pair of genuinely distinct keys never collides.

#### G2 — Semantic entity-synonym edges in PPR (P0)

- `alias_of` edges enter the PPR graph at weight 2.0, `co_occurs` at ≤ 1.0; both are capped and
  deterministic; the fixture asserts the PPR score vector to **1e-9**.
- **Cross-lingual multi-hop (+):** on the `de_crosslingual` and `multihop_ppr` slices, synonym-aware
  PPR improves Recall@5 by **≥ 8 pp** over the arm-3 baseline where the graph was starved of aliases,
  and does not reduce `en_direct` by > 1 pp `[target]`.
- **False-synonym budget:** ≤ 2% of `alias_of` edges are judged wrong by the entity gold set; a
  control synonym pair added by an accepted `merge_entities` belief must be traversed.
- **No model for the edge:** the edge is created by exact key or a cited merge belief; a model may
  propose, never assert.
- **Off-switch:** a scope whose gold set does not improve disables synonym PPR and says so in
  `stats.arms.entity_synonyms.skipped`.

#### G5 — Query-time temporal `as_of` parser (P0)

Grammar is deliberately narrow and total; ambiguity is a refusal, never a guess.

| Input shape | Maps to | Example |
|---|---|---|
| explicit date | `asOfValid` | "as of 2026-09-30" |
| knowledge phrasing | `asOfRecorded` | "as we knew it on 30 Sep 2026" |
| interval | both clocks | "between Q2 and Q3 2026" |
| relative | resolved against a **supplied** `now`, never the wall clock implicitly | "last quarter", "before the migration" |
| none | no `asOf` | default live view |

- **≥ 95% exact parse** on a 120-utterance EN+DE set covering the five shapes; 0 silent
  misinterpretations. Ambiguous input returns `as_of_ambiguous` with a clarifying prompt.
- Every response reports `stats.asOf = {valid, recorded, basis, source: "explicit" | "parsed"}`; a
  parsed answer never masquerades as an explicit one.
- **Tombstone precedence:** a shredded value is absent at every parsed `as_of` (13-step re-run with
  the parser in the path).
- A "what did we believe then" answer MUST name the belief's `recorded_at`, not only `valid_at`.
- Positive control: the same query without `as_of` returns the current value; the parser must not
  break the live path.

#### G3 — Graph-bridge-aware rerank (P1)

- `bridge(c) = 1 + 0.08 * min(1, bridges/2)` inside the existing `0.90–1.15` clamp; it may reorder,
  never admit, and is evaluated **before** boosts and **after** fusion.
- **+3 pp MRR@5** on `multihop_ppr` over the same run with bridge off, with no loss > 1 pp on
  `en_direct` `[target]`; the A/B is per scope and published.
- **Cannot resurrect:** a candidate below the abstention threshold stays absent with bridge on.
- Determinism: bridge counts are integer path counts on the sorted ego-graph; ties break by id.
- Cost: < 0.5 ms at 100k rows; if it exceeds the recall budget it is skipped and reported.

#### G4 — Louvain/LPA hierarchical communities and global synthesis (P1)

- **Partition quality:** modularity ≥ the seeded-LPA baseline on the fixture; **NMI ≥ 0.95** between
  two runs on an unchanged graph; deterministic seed recorded in the digest.
- **Global slice:** ≥ 0.80 pass rate on the global-question slice, with every digest citing ≥ 1
  evidence per member claim `[target]`.
- **Cascade:** delete a member's sole evidence → digest is withdrawn or rebuilt from surviving
  support within one cascade; **0 stale digests** in the 13-step test's derived-artifact assertion.
- **Cost:** incremental update ≤ 200 ms per 1% edge delta at 100k nodes; full rebuild is a `custom`
  work order, never on a query path.
- **Budget:** a digest renders ≤ 600 tokens; if it cannot cite every non-procedural sentence, it is
  not published.
- **Scope:** a community never mixes scopes; `scope.background_respects_boundary` runs on the
  community builder.

#### G6 — HippoRAG-2 recognition memory via `/v1/decisions` (P1)

Recognition memory is the part of HippoRAG-2 that decides *which nodes are worth propagating from*.
Cortex implements it as a **typed decision**, not a generator: one batched `predicate` per query over
≤ 32 candidate nodes, `p ≥ 0.70` admits a seed, ties by cosine.

- **Seed quality:** entity-seed recall@8 improves ≥ 10 pp over lexical seeds on `multihop_ppr`, with
  no more than +5 ms p95 recall `[target]`.
- **Zero output tokens:** `usage.completion_tokens == 0`; a generating endpoint is rejected
  (`decision_model_emitted_tokens`).
- **Fail-open:** endpoint down → lexical + dense seeds, `stats.models.decision.errors++`, recall
  correctness unchanged.
- **Poison-aware:** a node whose only support is `untrusted_external` cannot be promoted to a seed
  above a trusted node at equal cosine; the Sybil fixture proves five agents under one human add no
  seed weight.
- **Calibration:** the decision model's `calibration.id` must match the registered one; a mismatch
  demotes it to advisory (`decision_calibration_unknown`) and the scope keeps lexical seeds.

#### G7 — Query decomposition and iterative multi-hop retrieval (P1)

- Opt-in `decompose: true`; bounded to **≤ 4 subqueries and ≤ 3 hops**; each subquery is a normal
  fenced recall with its own `recallId`; the final answer cites every hop.
- **Depth-3 chains:** ≥ +10 pp answer pass on a 40-question depth-3 fixture over single-shot recall,
  with no false-answer increase on the unanswerable control `[target]`.
- **Budget:** total tokens ≤ 1.5× single-shot; the decomposition plan is returned in `stats` so a
  reader can audit why four subqueries were run.
- **Determinism:** given the same query and scope, the plan is stable; a model-planned variant must
  record `builder_model` and is disabled at Tier 0–1.
- **Abstention:** if any required hop abstains, the composite answer abstains with the failing hop's
  reason code, never synthesises a bridge.

#### G10 — Live HTTP peer/hub sync with deletion propagation (P1)

- Heads exchange over HTTPS; `O(changed)` transfer; **one round trip** to convergence on the fixture.
- **Deletion follows the share:** the 13-step test on two HTTP replicas; tombstone seq greater than
  any content seq on both; re-offered copy rejected with `tombstone_blocked`; a per-replica receipt
  verifies with public keys only.
- **Equivocation:** a forged head at the same `(author, seq)` with a different hash is quarantined,
  not merged.
- **Idempotent:** the second sync transfers 0 records and 0 bytes of payload beyond heads.
- **Residency:** a non-EU replica refuses an EU-only scope (`residency_violation`) before writing.
- **Offline honesty:** a replica offline past `tombstone_grace_days` may hold a stale local view;
  the denylist prevents re-admission, and the UI says so.

#### G8 — Postgres/Hub multi-tenant scale backend (P2)

- Implements the frozen `Storage` contract (`open`, `close`, `transaction`, `exec`, `get`, `all`,
  `ftsSearch`, `vectorScan`, `rangeScan`, `checkpoint`, `backupTo`) and **passes all 40 tests** with
  identical fixture results as `embedded`.
- **Latency:** 1 M rows p95 < 120 ms; 10 M rows p95 < 250 ms with `skipped` reported, not silent
  degradation.
- **Scope is still a predicate on the base table**, not RLS alone; a cross-tenant fixture returns 0
  rows even with a guessed id.
- **Multi-tenant isolation:** two tenants, same `claim_key`, same value; one tenant's `forget`
  changes nothing in the other.
- **Operations:** one command to install, back up and restore; restore verified by the suite.
- **Upgrade is not a behaviour change:** the conformance result file for `hub` and `embedded` differ
  only in `environment` and latency, not in `tests` or `failures`.

#### G9 — Native Rust single binary with build attestations (P2)

- One static binary (`cortex`) for linux-x64/aarch64, **≤ 25 MB**, no native addons, no Node at
  runtime; `cortex serve --mcp stdio` and `cortex serve` work from a clean container.
- **Passes the same 40 tests**, including the PPR fixture to **1e-9** and the BM25/vector determinism
  fixtures; a second implementation that cannot reproduce the score vector is not an implementation.
- **Footprint:** idle RSS ≤ 45 MB with no model; cold start to first recall < 100 ms.
- **Provenance:** built by the repository's public GitHub Actions with
  `actions/attest-build-provenance`, checksum-pinned in the release, reproducible on a second runner;
  no self-updater; no core overrides.
- **Catalog eligibility:** the Hermes entry loads the binary at a full 40-character commit SHA and
  `hermes plugins validate` is green; the pure-Python provider remains the default so a Node-less
  machine is an option, not a requirement.

### 4.3 What we deliberately do NOT build (even though competitors will)

| Temptation | Why not | Cost we accept |
|---|---|---|
| A hosted multi-tenant SaaS control plane | it becomes the product and re-introduces the toll booth | teams self-host the hub; we sell the record, not the tenancy |
| An eager GraphRAG compile over the whole corpus | pays a model bill for paths nobody queries; measured graph benefit is mostly construction | a cold scope looks like keyword search until work is claimed |
| A chat UI or agent runtime | the harness owns the session; v1 proved it | lose the "open one product" demo |
| ANN indexes (HNSW/IVF) in the embedded path | native addons and extension segfaults; scope-partitioned exact scan meets the envelope | 1 M rows per scope ceiling in `embedded`; hub/Rust above it |
| A cross-org knowledge marketplace | organic paid volume is tiny and concentrated; exchange is design, not market, in 2027 | no network-effect story |
| Per-query billing on retrieval | makes "no mandatory inference bill" false | revenue is the product, not the query |
| A seventh standing or a confidence float | six states + policy is auditable; a float is not | some cases need curator judgement |
| A second write path "just for ingestion" | one door is the only reason tombstones are real | ingestion pays a gateway hop |

### 4.4 Kill criteria (what makes the #1 claim wrong)

Stated in the same document as the ambition, because a spec that cannot lose is marketing.

1. **Correction is unused.** If corrections stay < 1 per 100 writes after two quarters, the
   derivation ledger is expensive insurance and the product is a commodity retriever. Instrument
   `corrections_per_100_writes` from day one ([`08`](./08-ROADMAP-AND-BENCHMARKS.md) §12).
2. **The graph does not earn its tokens.** If PPR plus synonyms does not beat "no graph" by ≥ 2 pp on
   our own gold set, the graph ships disabled by default and "knowledge graph" becomes a storage
   shape, not a retrieval claim.
3. **Extraction is not precise enough.** If entity precision < 0.80 after two tuning rounds, the auto
   layer ships mention-only (no `alias_of`, no hub nodes) and the graph depends on compilation.
4. **Teams never share.** If fewer than 25 external weekly writers appear after two quarters, stop
   adapter work; if no team runs two harnesses, the sync plane is infrastructure for a behaviour that
   does not exist.
5. **A competitor ships the same cascade first.** If any competitor publishes transitive,
   cross-replica, signed correction with an offline verifier, the moat narrows to narrative beliefs,
   cross-writer acceptance and footprint — and the product must lead with those, not with "we sign
   records".
6. **Portability demand stays last.** If buyers rank vendor independence last (it did in one
   520-leader survey), never sell the format; sell the audit surface and the falling bill.

---

## 5. Release definition of done (one page)

A Cortex v2 release is shippable when all of the following are true, in this order:

1. **The 40-test gate passes** on `embedded`, with every positive control fired, and the result file
   is committed including losses.
2. **The six-in-sixty install test passes** on a clean machine for Pi and Hermes, with zero
   credentials and zero network at Tier 0.
3. **The six-pillar scorecard is published** with the three artefacts by commit: conformance matrix,
   60-query live benchmark (all six slices, EN+DE), perf/egress bench with hardware disclosed.
4. **`arch.*` tripwires pass:** no chat surface, no app host, one process, ≤ 24 env vars, `/ui`
   optional, zero egress at Tier 0.
5. **The week-1 story runs end to end** on two harnesses, three agents, one contested fact, one
   deletion, one second replica — and the second replica's receipt verifies offline.
6. **Every model role is optional** and its absence is visible in `stats.models`; no write is ever
   blocked by a model outage; no belief is promoted by one.

If a release meets 1–4 but not 5, it is a solo product. If it meets 5 but not 1, it is a demo. The
claim is only true when both are true, and the artefacts are committed where anyone can rerun them.

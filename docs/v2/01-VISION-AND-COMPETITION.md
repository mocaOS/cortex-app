# 01 — Vision, v1 Post-Mortem, and the Dec-2026 Competitive Field

**Normative status:** descriptive + claim ledger. Nothing here overrides doc 02/03. Every competitive assertion is labelled: `[measured]` (source with number), `[vendor]` (vendor-run benchmark), `[paper]` (author-run), `[observed]` (page/API state, no run), `[verified YYYY-MM-DD in repo@sha]` (read directly in the vendor's source at that commit), `[unverified]`.

---

## 1. The claim, stated so it can be attacked

Cortex v2 is **an accountable institutional knowledge graph for swarms of agents and the human teams that own them**: memory an organization can *check*, not memory an organization has to *trust*.

Three sentences carry the whole product:

1. **Every belief traces to signed, immutable evidence** — content-addressed, Ed25519-signed, quoting verbatim spans, recording `recorded_by`, `asserted_by`, `source_class`, the builder's model and endpoint.
2. **Every acceptance names the principal and the policy that allowed it** — `private` auto-accept, `team` requires distinct principals *or* distinct evidence roots, `org` requires an off-agent human/curator approval bound to a payload hash.
3. **Every correction or deletion cascades deterministically** through facts, edges, entities, summaries, communities, vectors, Markdown projections and synced replicas — and the deletion leaves an audit trail that verifies offline, without PII.

What we do *not* claim: better retrieval accuracy, benchmark leadership, "GDPR compliant", erasure on hostile replicas, a marketplace, or a moat in a file format. §7 lists those non-moats with the evidence that kills them.

The buyer of this claim is not a hobbyist who wants a search box. The buyer is the team that already has 3+ agents writing into a shared store, one compliance question, and one incident where two agents believed contradictory things for a week.

---

## 2. Honest state of v1

v1 shipped and worked. It is also the reason v2 exists, and the post-mortem has to be specific or the same mistakes return under new names.

### 2.1 What v1 actually is

`[observed]` 54 backend modules (~52.3k LOC) across 44 services, one `main.py` of ~9.9k lines with **157 route decorators** and no `APIRouter`; Neo4j label set of 13 node types (Document, Chunk, Entity, RetiredEntity, Community, Collection, MergeHistory, SystemMeta, APIKey, ApiSession, GitConnection, WebhookEndpoint); a Next.js frontend (15 pages), nginx, an in-instance **apps platform** (`ENABLE_APPS`, `/apps/*`, app storage, app tasks, grants), a **chat harness** (`cortex-chat`), server-side researcher/writer chat agents with a function-calling loop over 7 tools, and a hand-rolled streamable-HTTP MCP server exposing **13 tools** with protocols up to `2025-06-18`. Full image ≈9 GB amd64. 97 hermetic pytest files (LLM and Neo4j mocked). A 31-chapter handbook.

### 2.2 What genuinely worked (keep these instincts)

- **One security surface.** MCP dispatched through the instance's own REST API with the caller's key via an ASGI transport, so auth, collection scoping, quotas and metering were ordinary traffic. That single decision is why v2 can make `gateway.no_bypass_path` credible.
- **Scoped retrieval precedence.** Explicit `collection_id` → key's collection filter → one id / many ids / full library, applied identically in search, context, ask, the researcher's tools and MCP.
- **Budgeted context assembly.** `POST /api/context` returned reranked chunks + graph context + community summaries, with the graph+communities capped at ~30% of the budget and communities dropped first — the most agent-friendly endpoint in v1 and a direct ancestor of v2's token-budgeted recall.
- **Hybrid fusion with a real rerank stage** (vector + fulltext + graph traversal, RRF, cross-encoder) rather than one leg pretending to be three.
- **Hermetic tests.** Mocked-LLM test suites made CI honest about what was tested.

### 2.3 Why v2 is a re-ground-up rethink

| Failure | Evidence from v1 | v2 decision |
|---|---|---|
| **Wrong layer: an app host, not a memory slice** | 13 route decorators for apps, app storage/tasks/grants, a chat harness, x402/trainings/videogen. Net effect: a product to adopt instead of a memory to embed. | Delete the app host and the chat harness. Own records, retrieval and sync; let builders vibecode apps around MCP/SDK/HTTP/CLI. |
| **Wrong cost structure** | LLM extraction on the write path; researcher/writer agent loops inside the server; deep research runs measured in minutes. Per-write inference forever. | Engine runs no generative model. Compilation is caller-side work, recorded as `builderModel`+`builderEndpoint` on every belief. |
| **Wrong truth model** | Pipeline produced Documents → Chunks → Entities → Communities. No belief lifecycle, no standing, no per-claim retraction. A community summary could not name what it depended on. | Evidence + Belief with 6 standings, two clocks, `derived_from[]`, exact quotes. |
| **Wrong correction model** | Re-processing a document reset the curation of the facts it produced; deleting a document dropped derived links but nothing could rebuild a *summary* from retained support. | Barrier-first cascade (withdraw → rebuild from retained support → republish predecessor-closed) + StateGraph counterfactual survival + deterministic rebuild. |
| **Wrong tenancy** | Collection was a filter; traversal legs still collected global entity/relationship metadata, so "chunk scope" was weaker than "graph-context privacy". | Scope is a schema key with an acceptance policy, enforced before top-k on *every* leg including PPR and background jobs. |
| **No authorship** | API-key identity plus reserved `source:`/`harness:` tag namespaces set by the client. | Ed25519 principal keys; `recorded_by` ≠ `asserted_by`; approval bound to payload hash; trust keyed on `source_class`, not on whoever recorded. |
| **Wrong export** | ZIP 1.0 is a *knowledge* snapshot: no API keys, sessions, git connections, webhooks, apps, grants, usage config; no checksum manifest, no dry-run, no resume; wrong-dimension vectors imported as-is and then unusable. | Lossless signed record export + OKF v0.2 Markdown projection + an importer that verifies dimensions and refuses rather than corrupting. |
| **Wrong surface** | 13 tools including `ask_question` and `upload_document` — i.e. the server did the thinking. | 8 tools that compose: recall, record, assert, forget, graph, work, watch, scopes. |

v1's real lesson is uncomfortable and worth writing down: **it had more features than any competitor and less defensibility than a git repo of Markdown files** — because it never had a mechanism for "this belief is wrong now, and here is everything that changed with it".

---

## 3. The Dec-2026 field

The category is no longer empty. Background consolidation ships at OpenAI (Dreaming V3), Anthropic (Dreams), Databricks, Google Memory Bank, Snowflake, Letta. "Memory as files" is the default harness shape (Claude Code `MEMORY.md`, OpenAI Agents SDK `memories/MEMORY.md`, CoCo `~/.snowflake/cortex/memory/`). Content-addressed extraction, an eight-check verifier and topic-key supersession are published by Cloudflare. Bi-temporal invalidation is published by Zep. Context graphs shipped from Glean ($300M ARR, ~$98.9k median contract), Atlassian (150B connections), Microsoft Work IQ, Google Knowledge Catalog, Writer, Palantir.

Four rows below were re-read in source on 2026-12-10 and now carry `[verified …]` cells: Hindsight `@1c80461`, Cognee `@0ecd6d9`, Graphiti `@73499b8` (v1.0.0rc1) and Mem0 `@50d6f44`. Every other row is still page/API-level `[observed]` or vendor-reported, and says so.

### 3.1 Direct competitors, measured

| System | What it actually ships `[evidence]` | Where it genuinely wins | The exact gap we build in |
|---|---|---|---|
| **Hindsight 2.0** (Vectorize) — MIT, ~64.6k★ (3 Dec 2026), fastest-growing in the category (+10,355★/5 weeks) | Four memory types (`world` facts, `experience`, `observations` = deduped evidence-grounded beliefs, `mental models`/pages); banks with strict isolation; retain = **LLM extraction** 500–2000 ms/batch with one no-LLM `chunks` mode; recall = 4 arms fused by RRF (100–600 ms); reflect 800–3000 ms; observations deduped at cosine ≥0.97 (Postgres only); `PATCH` a fact drops its derived observations; delete document cascades; pages never read pages. `[verified 2026-12-10 in hindsight@1c80461]` deleting a fact **does** reach depth-2 knowledge pages, but by one-hop `delete_stale_observations` plus read-time dangling-citation detection (`_has_retracted_grounding`) — not a derivation DAG: losing one source deletes and rebuilds the entire observation, retraction-check errors are swallowed on quiet banks, and `mental-models` sit outside the retraction allowlist. `[vendor]` LongMemEval-S 94.6 / LoCoMo 92 / BEAM-10M 64.1; `[measured]` full image ~9 GB amd64, no bundled llama.cpp ("the LLM is always external"), **1.9 qps recall at 164k memories**, link table 65% of DB. Ships small open-weight models: `hs-embed-1` (112M MIT ModernBERT) and `hs-rerank-1` (114M MIT ModernBERT) publish `onnx/model.onnx` with an int8 vocabulary table, not a separate `model_quantized.onnx`; `hs-decide-1-flash` (0.8B Apache-2.0, **167 ms median**, cuts LLM calls 4.5→3.1) serves `/v1/systemone`. | Closest product to the category; observation shape (quote + proof count + version history) is the right shape; decision models are a smart cost move; Hermes/OpenClaw integration breadth. | **No structured write without a model.** **Authorship is a client-set tag**, no signing; `receipt_uri` is "stored as-is". **No team/agent-level authz in OSS** (one key → one schema; top open issue is team/memory-level access control). **No contested state**: `proof_count` counts distinct live source ids, retries inflate it, and 20 agents leave 20 permanent rows. **A derived belief cannot be retracted in place** — `PATCH` on an observation returns 400, so correction is delete-and-rebuild: lose one source and the whole observation is rewritten, quiet banks swallow the retraction-check error, and `mental-models` never see the retraction. No coordination primitives; no entity graph; no local-first replication. Per-write inference cost forever. |
| **Cognee v1.6.12** (4 Dec 2026) — Apache-2.0, ~33.8k★ | `remember/recall/improve/forget`; runs with **no LLM key** (GLiNER + local embeddings, 1.6.0 2026-09-18); conflict-review UI (1.6.6, **cloud-only**; OSS exposes resolution as `GET /api/v1/conflicts` + `POST /{id}/resolve` over REST/SDK); file-first defaults (SQLite/LanceDB/LadybugDB); COGX 0.2 archive = a directory or tar.gz of `manifest.json` + per-kind JSONL files with checksums and a major-version refusal; "Company Brain", Cognee Edge (Rust, phones/wearables). `[verified 2026-12-10 in cognee@0ecd6d9]` the keyless GLiNER2 path is real code (`gliner_demo`) but marked `# DEMO` in `config.py`, has zero published evals and ~1.5 GB RSS; telemetry is on by default (opt-out). | Keyless local path predates our pitch; best EU/GDPR packaging of the funded vendors; ships conflict review before we do — though cloud-only, so self-hosters get an endpoint, not a surface. | **Their roadmap is our spec, dated H1-2027**: signed deletion certificate, "inferred memory … beliefs, intentions … each deletable", time travel / fork-merge, "version control for what an organization knows", Memory Exit `[observed]`. Bundled GLiNER2 extractor is marked `# DEMO` in their own `config.py`; Postgres graph store is a "demo feature"; **bi-temporal and provenance-on-answer are Enterprise/BYOC only** (conflict *resolution* is in OSS, but only as REST/SDK, no review surface); runtime proprietary. No derivation edges, no replicas, no principals. |
| **Cloudflare Agent Memory** (private beta since 2026-04-17) | Content-addressed **SHA-256 message IDs**, **two extraction passes**, an **eight-check verifier against the transcript**, **topic-key supersession with a forward pointer**, **five-way hybrid retrieval fused with RRF**; four extracted types (facts/events/instructions/tasks) with *different* lifecycle rules; profiles + namespaces; Workers `agent_memory` binding. `[observed]` models fixed at Llama 4 Scout 17B + Nemotron 3; free in beta. | The extraction pipeline is *published*, which raises the floor for everyone; the cheapest credible managed option; one profile "shared across sessions, agents and users" gets them nearest to shared memory. | **Supersession is per topic key, with no derivation edge** — nothing can answer "which summaries depended on this deleted document". No per-writer attribution in a shared profile `[unverified]`; no compliance/retention statement; **managed only** — profiles are "derived from sessions" and do not exist as files; no local-first, no offline, no replica deletion. |
| **Zep / Graphiti + Agent Skills** (Skills 2026-11-05) | Graphiti ~33k★ Apache-2.0 (`[verified 2026-12-10 in graphiti@73499b8 v1.0.0rc1]`); four timestamps per edge (event `valid_at`/`invalid_at`, system `created_at`/`expired_at`), validity inferred from episode + caller `reference_time`; contradiction closes the old edge and **keeps it**; hybrid vector+FTS+traversal — though the shipped MMR recipes set `mmr_lambda=1`, zeroing the diversity term; ABAC over projected metadata; `remove_episode` regenerates entity summaries from surviving episodes (`rebuild_node_summary`), does **not** rebuild community summaries, and **never reopens** an `invalid_at` the deleted episode set; Skills: traces → compiled `SKILL.md`, every claim cites a recorded event, deleting the source run deletes every citing Skill, immutable versions. `[vendor]` LoCoMo 94.7 / LongMemEval 90.2, retrieval 155–162 ms, context 4.4–5.8k tokens. | The reference bi-temporal model, and the only vendor selling point-in-time queries as core value — but `as_of` is **Zep Cloud-only**: OSS `Graphiti.search()` takes no `as_of`, callers pass explicit `DateFilter` lists; Skills is the best "compile from experience, cite the event" artifact in the field; SOC 2 II, HIPAA BAA, BYOK, BYOC. | **One hop, and permanent**: deleting an episode *does* rebuild entity summaries from what still supports them, but community summaries are not rebuilt, and an `invalid_at` a deleted episode set is never reopened. Skills is cloud-only, one artefact class, and compiles with **Zep's** models, not the caller's. CE dead (2025-04); Kuzu was dropped in 0.32 — embedded zero-server options are `RelateDriver` / `falkordblite`, otherwise Neo4j/FalkorDB + an LLM key + your own auth; the reference MCP/REST ships "no authentication, no authorization, no prompt-injection protection". Credits billed per 350 bytes of episode. |
| **Mem0 v3** — Apache-2.0, ~70k★ | ADD-only extraction, hybrid semantic/BM25/entity; plugins (pi, opencode/OpenClaw) **inject a consolidation protocol so the calling agent merges with its own model** — the closest existing implementation of "agent-side compile"; Dream supersede/merge; supersede chains carry platform-only `linked_memory_ids` (see gap: `derived_from` exists nowhere in Mem0). `[verified 2026-12-10 in mem0@50d6f44]` the OpenClaw plugin does it as cache-split system-context injection — a static triage protocol via `prependSystemContext` plus per-turn recall, with `infer: false`. | Distribution (exclusive in one hyperscaler's agent SDK), plugin breadth, the consolidation-protocol trick. | **Graph memory deleted from OSS in v3** (~4k lines of drivers); OSS is strictly **ADD-only** if you read the code — `DEFAULT_UPDATE_MEMORY_PROMPT` is dead, `linked_memory_ids` is dropped on insert, `latest_only` supersede-hiding is platform-only, and dedupe is a raw-text MD5 against the top 10 neighbours; Dream's `/sources/` lifecycle is `active\|merged\|superseded` with **no `deleted` state**, so deleting a source leaves the chain dangling; no temporal validity; audited quality: **97.8% of 10,134 auto-extracted entries junk after 32 days**, 808× the same "User prefers Vim" (feedback loop); BM25 + entity extraction hardcoded English; published 94.4 LongMemEval vs **49.0** independently reproduced. |
| **Letta MemFS / Context Repositories** | Per-agent git repo of Markdown + YAML front matter; root files in the system prompt every turn; `MEMORY.md` indexes; edits local until commit+push; Context Repositories since 2026-02 (versioned commits, local clone, subagent worktrees, merge). | "Sync like git" is now shipped, so it is no longer novel for us either; the cleanest mental model for agent-authored files; the stateful-agent runtime is the best in class. | Provenance is **git history of files only**: no fact-level validity, no derivation links, no contradiction state, no citation of the turn that produced a line. Shared memory is a *cloud-hosted git repo* requiring cloud-hosted agents; 5 MiB per repo on free = working memory, not institutional. |
| **Supermemory SMFS** | Memory as a POSIX dir; `grep` upgraded to semantic; "one binary, no SDK", pure Rust, offline reads, pull-on-miss/push-dirty-writes; `[measured]` −83% tokens on Codex, 18/20 vs 16. | The best local ergonomics story in the category; air-gapped tier at $399 self-host. | Local binary built from a **separate non-public codebase**; **10,000-document cap**; changing connection does not transfer local data; **Company Brain + Nova discontinued 2026-09 with refunds**; hardcoded `bge-base-en-v1.5` makes **German unreachable** (100% repro issue). No derivations, no replicas, no coordination. |
| **Notion Lore** (2026-08-18, MIT, 194★) | Five databases (Projects/Topics/Memories/Entities/Facts); facts carry Valid From/Until, Confidence, Source; memory statuses `proposed/accepted/superseded/deprecated/rejected`; **LLM-free conflict scan** that emits prompt-ready output the calling agent dispatches; facts expire by default; `supersedes`/`conflicts_with`. `[paper]` 500 SkillRet queries → 84.00% (CI 80.53–86.95), Recall@10 0.4157, paired 149-scenario eval 27 lift / 7 harm (p=0.0008). | Free, open, and it already has the vocabulary and a review surface on Notion pages 194 stars' worth of people use. Best "human surface" competitor. | Conflict scan is **operator-pulled and read-only**, and adjudicates memory-vs-memory; **no cascade** from a superseded fact to anything built on it; no derivation edges; no replicas; per-person recall caps at 10/50; the store is Notion. Its own vault audit found 15–20% duplicates and 13% "no valuable information". |
| **Google OKF v0.2 + Knowledge Catalog** (2026-10-22) | OKF v0.2 (Apache-2.0) standardises the front matter we would have invented: `sources[]` (author, usage_count, last_modified), `generated{by,at}`, `verified[]`, trust tiers **unverified / machine-confirmed / human-reviewed**, `status`, `stale_after`, actor convention `human:<id>` vs `<producer>/<version>`. Knowledge Catalog: detects source change, retires obsolete definitions, flags conflicts, full provenance, revert any change, IAM-governed context sets, OKF export. `[vendor]` ~4× accuracy, up to 33% lower latency, 75% fewer tokens. | Sets the interchange format and the trust vocabulary. **We emit and ingest OKF v0.2 rather than inventing a dialect** — that is a gift, not a threat. | OKF v0.2 declares **deeper lineage (`derived_from`/data lineage) explicitly out of scope, and links untyped**. The Catalog's unit is a metric/join/definition (a semantic layer), not narrative belief; the correction loop is per definition, not per claim; no replicas, no agent principals, no coordination. **Window: 12–18 months** before that loop extends to documents and decisions. |
| **OpenClaw `memory-wiki`** | Pages with structured `claims` carrying `status`, `confidence`, `evidence[]`; contradiction / stale-page / provenance-coverage dashboards; SQLite + FTS + vectors; imports Codex/Claude/Hermes memory; dreaming on by default; 394k★. | The closest in-harness belief layer, and the honest comparison point in a live demo; a huge distribution surface we integrate with rather than fight. | **Page-level bookkeeping**: no derivation edge from a synthesis back to the claims it used, no replica sync, no principals, no acceptance policy. Beat it on graph topology, cross-writer acceptance and sync — never on vocabulary. |

### 3.2 Mechanism precedents (libraries and papers), credited

Dependency-tracked truth maintenance is a **library feature**, not a novel idea. Narrow the claim accordingly.

| Precedent | What it proves | What it does not do |
|---|---|---|
| **TypeGraph** (TS, SQLite/Postgres) | `retract()` recomputes the well-founded support set; `asOf(validT).asOfRecorded(recordedT)`; `mergeIncremental()` with deterministic entity resolution and conflict reporting | no principals, no signatures, no scopes with policies, no replicas, no narrative summaries |
| **PACMI** (arXiv 2610.05732, Oct 2026) | typed dependency edges + four-state validity lattice + premise checker propagate validity changes | **no significant final-answer delta at their scale** (p<0.05; 3→11 errors without cascade) |
| **StateGraph** (arXiv 2611.02912, Nov 2026) | counterfactual per-edge test: revise only when a strict dependency fails **and** no independent support survives; +6.9 Impact-F1 at depth 1, **+26.0 at depth 3+** | 50 hand-built cases; no multi-writer, no replicas |
| **MemoRepair** (arXiv 2605.07242, May 2026) | barrier-first cascade (withdraw → rebuild from retained support → republish predecessor-closed) drops invalidated-memory exposure **69.8–94.3% → 0%** at 0.57–0.76× the cost of repair-all; dropping 1% of edges already leaks 17.7% | needs *complete* influence provenance; single-agent |
| **arXiv 2611.35443** | a purely structural closure **over-invalidates 44–45%** | — (this is why counterfactual survival is mandatory, not optional) |
| **Mem++** (arXiv 2610.02002) | store documents whole, no generative model at write, retrieve only documents dated ≤ question time: **+8.0–13.1** over the strongest baseline on OrgMemBench | no graph, no standing, no derivation |
| **arXiv 2601.00821** | in one fixed pipeline, verbatim chunks beat LLM-extracted typed artifacts: LoCoMo **28.0% → 43.9%**, LongMemEval-S **45.4% → 67.4%** | — (this is why evidence is the default answer path) |
| **StateFuse** (arXiv 2607.05844) | conflict-preserving memory (immutable history, explicit conflict objects) **ties** collapsed baselines on accuracy, wins on visible dissent and auditable correction | no accuracy gain to sell |
| **MemClaw / Governed Shared Memory** (arXiv 2606.24535) | reconstructs 100% of depth-four derivation chains with writer identity, sub-second per hop, zero cross-fleet leakage | shipped with a near-duplicate gate that **rejected contradictory writes before the conflict detector saw them** — the exact bug our tombstone-vs-conflict ordering must avoid |
| **GateMem** (arXiv 2606.18829) | first multi-principal shared-memory benchmark: 91 episodes, 2,218 hidden checkpoints; "no method simultaneously achieves strong utility, robust access control and reliable forgetting" | interface-level only: "does not certify physical erasure from … summaries" |
| **ForgetEval** (arXiv 2606.15903) | scores `supersede`/`release`/`purge` over 1,385 cases | stops before re-feeding the source and before background jobs |
| **AOEP-v0** (arXiv 2606.30306) | typed events, permission epochs, `delete`/`tombstone`/`share`/`rollback`, obligation-vs-negative scorecards | checks tombstone absence from a snapshot, not after rebuilds |
| **STALE** (arXiv 2605.06527) | 400 expert-validated conflicts; only benchmark scoring cascading invalidation; best model **55.2%** | single user, no provenance or derived-artifact check |

The honest reading: **every ingredient exists in 2026; the combination does not.** The unoccupied mechanism is dependency-tracked, cross-writer, cross-replica correction whose acceptance decision is offline-verifiable.

### 3.3 Benchmark credibility (why we publish a matrix, not a score)

Same dataset name, spreads of 30–45 points: Mem0 publishes 94.4 LongMemEval, an independent run measured **49.0**; LoCoMo contains **99 score-corrupting errors in 1,540 items** and a standard judge accepted **62.81%** of deliberately wrong answers; Zep self-corrected 84 → **75.14 ± 0.17**; one system scored **70.67%** under one harness and **32.33%** under another. Every commercial leaderboard is vendor-run. The nearest neutral venue requires a **publicly reachable endpoint**, so local-first systems cannot enter, and it measures retrieval, not propagation.

Consequence: our public artifact is a **pass/fail conformance matrix** (doc 08) with committed runs including losses, plus the three metrics nobody reports — **forbidden-hit rate**, **share of retrieved beliefs that survive into the prompt**, and **write-to-readable lag**.

---

## 4. The unoccupied wedge

Eight elements. Each names its nearest occupant and the proof we publish.

| # | Element | Nearest occupant | Our proof |
|---|---|---|---|
| 1 | **One governed write gateway** for every mutation, so refusal and tombstones are not decorative | None: 11 systems have all seven epistemic marks, **zero have one door** (796 audited) | `gateway.no_bypass_path` + an export-surface test that fails if a second write path appears |
| 2 | **Value-keyed rejection ledger** — durable, scoped, normalised (NFC + casefold + homoglyph fold + whitespace), consulted on write, never itself retrievable, survives TTL/prune/reindex/restart | 74 systems have *some* tombstone; 13 have tombstone + bi-temporal; none documents normalisation or ledger durability | 5 tombstone tests incl. the unicode look-alike attack and a laundering sequence (reject → supersede → restate) |
| 3 | **Dependency edges on every derived artifact** — fact, relation, entity merge, summary, community, vector, projection, and each synced copy | RisuAI stores one message-id set per summary; Mnemosyne invalidates declared dependents; Zep stops at one hop (entity summaries only, never community summaries) | `evidence.source_delete_reaches_derived` + rebuild equality + a cascade trace from summary back to quote |
| 4 | **Cascading correction that survives reindex and re-ingestion** (A→B→A in five case shapes) **and retraction without replacement** | Correlation is the worst-measured category: ≤28% multi-hop selective forgetting; STALE best 55.2% | Pass/fail matrix; the atlas flags exactly these two as "pass a bundled suite unnoticed" |
| 5 | **Contested as stored state**, with visible dissent, never a silent overwrite | Hindsight merges contradictions into one narrative; Lore flags conflicts read-only; Hindsight's own advice is "scope them apart" | `recall` returns accepted view + dissent + both authors + both quotes; supersede requires later `valid_at` |
| 6 | **Sybil-resistant acceptance** — `distinct_principal` / `distinct_evidence_root` / `distinct_machine`, with `owner_principal_id` collapsing agent fleets to one human | Nobody: "a quorum of agents is not a quorum of principals"; 5 agents under 1 human is the default attack | Test: five agents under one human ⇒ still `proposed` in a team scope |
| 7 | **Deletion that follows a share** — monotonic signed tombstones travelling ahead of content, hash denylist on ingest, per-replica receipts, hub-only compliance mode | **No system passes**: "0 have deletion that follows a share"; ATProto deletes leave no tombstone at all | `deletion.absent_from_shared_copies` on a real second replica, then re-feed the source |
| 8 | **Offline-verifiable audit trail** — content-free, hash-chained, signed, verifiable on a machine with the store's cooperation removed (minus tail truncation, see doc 02 §8.2) | Lethe proves a deletion (Ed25519 over a Merkle root) but has one store and no replicas; Major Labs audit: **0/6 sign, 0/6 export with provenance** | `cortex verify --db … --keys …` prints PASS/FAIL and the first divergence index |

Plus the cost element that makes 1–8 adoptable: **zero mandatory server LLM bill**, and the price *falls* when the caller brings a better model — the inverse of every funded vendor, all of whom run models inside and bill per token or per byte.

**What is NOT the wedge** (avoid the over-claim): "no model inside" is a cost/sovereignty argument, not a moat — Cognee ships keyless local workflows, Supermemory ships a local binary, Hindsight ships open-weight decision models. Lead instead with *correct once, corrected everywhere*, *delete the source and the derivatives are gone*, and *acceptance an auditor can re-verify*.

---

## 5. Non-moats (each with the evidence that kills it)

| Illusion | Why it dies |
|---|---|
| **"Our file format is the moat"** | SQLite's format is public domain; MCP was donated to a foundation (2025-12-09: 97M monthly SDK downloads, 10,000+ servers); Agent Skills was donated (2026-10-22: 70+ platforms, ~1M skills, ~280M installs). The Open Memory Protocol Initiative already has drafts from three vendors, co-convened with two foundations, and no reference implementation. Competing with a working group is not a moat. |
| **"Accumulated memory creates data gravity"** | Explicitly discounted by the analysts underwriting the category: records export cleanly, so the layer is underwritten on *compression economics and audit surface*, not gravity. You cannot sell portability and then charge for gravity. The switching cost must be **re-deriving trust**. |
| **"Benchmark leadership"** | 45-point spreads on one name; a 57.6% ceiling in an open harness; answer-key errors in the most-cited dataset. A benchmark is an authority asset: **donate the harness, keep the reproducibility**. |
| **"A marketplace of knowledge, paid per query"** | Organic paid-agent volume in the leading protocol: ~$584k/30 days, 94 organic sellers, 5.6k paying agents, 87% of volume in 10 wallets, median seller $0.08; one hyperscaler replaced per-fetch pricing within a year, launching with two partners. Cross-organization exchange is design, not market, in 2027. |
| **"MCP distribution"** | 37,619 servers in the registry, 95%+ free, no ranking by installs. Being one more server is being entrant 37,620. What matters is being **pre-installed or recommended by a harness**. |
| **"Neutral governance as a product"** | A foundation grew from 49 to 247+ members in under a year. Governance buys credibility and distribution, not revenue. |
| **"Feature parity with the leaders"** | 796 systems in the catalogue; parity *is* the definition of a commodity. |
| **"Harness advantage"** | Measured decay: a 21.8-point harness advantage compressed to ~3 points in eight weeks. What remains is lock-in, habit, regulation and trust — which is exactly why element 8 (the audit surface) is the durable one. |

---

## 6. Moat build order (and kill criteria)

**1st — Default memory in two harnesses, then a third.** Hermes (P0: 1,378 plugins, 88 memory plugins, exactly one external provider active at a time, and **no bundled provider implements checkpoint API v2**) and Pi (P1: 226 of 5,489 packages match "memory", top package 70.6k downloads/mo, **no memory contract at all**). This is the only moat a small team can build in year one, and it is how every precedent in this category was won: unqualified default resolution, not format.
*First year:* two adapters, one command, zero credentials, full lifecycle (session start brief, pre-turn recall, post-turn record, pre-compaction fail-closed checkpoint); instrument **weekly active memories**, not stars.
*Kill:* fewer than ~1,000 machines writing a memory in the last 7 days after two quarters ⇒ distribution thesis wrong; stop investing in adapters.

**2nd — The corrected, signed record teams actually depend on.** Intra-organisation shared memory, not a marketplace: two teams of 5–20 people, 3+ agents each, ≥2 harnesses; retraction/delete propagating to every derived copy **<1 s locally**; deterministic verifier rejecting unresolvable citations; contested visible; an audit view a non-engineer can read.
*Success test:* delete one document and nothing derived from it is recallable anywhere, including the second replica, and the deletion is itself recorded.
*Kill:* if teams use it as a search box and never correct anything, the correction thesis is unproven and the product is a commodity retriever. **This is the single most important thing to instrument in phases 1–2** — no source has measured retract/supersede frequency in a shared agent memory.

**3rd — The record format as de-facto interchange, contributed not owned.** Publish `cortex/record@2` with test vectors and an offline verifier; ship importers from COGX/Mem0/Letta/Markdown; lossless export including provenance; **join the Open Memory Protocol Initiative and propose the derivation/standing fields** rather than founding a rival standard.
*Success test:* one independent implementation round-trips a Cortex file and verifies a signature without running Cortex.
*Kill:* no second implementation within a year ⇒ treat the format as internal plumbing.

**Order is fixed by the evidence, and the first year must not**: sell a hub or marketplace; lead with "no model inside"; compete on retrieval benchmarks (enter for credibility, publish the harness, compete on propagation/footprint); let the open format become the business model. Capture is the default install plus the audit surface a regulated buyer cannot assemble from a repository.

---

## 7. What would make us wrong

Stated plainly, because a spec that cannot lose is marketing.

1. **The belief layer may be unnecessary work.** Verbatim storage beat extracted artifacts by **15.9/22.0 points** and 1-hop graph expansion did not close it. Our answer is evidence-first by default and compilation as *additive labelled context* — and if beliefs-first ever becomes the default, we have already lost.
2. **Conflict-preserving memory buys safety, not score** (StateFuse ties collapsed baselines). We must sell "zero stale dependents, auditable dissent", never "more accurate answers".
3. **A memory layer can make an agent worse after retrieval.** All 30 memory-augmented configs in one benchmark scored **26.2–61.1% below** the same model with no memory; memory tokens received >2× the attention of the query. Hence the token budget, the influence hint, and `recall: none`.
4. **Implicit conflict needs a model.** Keyword matching scored **79.5%** on temporal consistency — worse than nothing. Our deterministic verifier checks *citation*, not truth; a small builder that quotes correctly and generalises wrongly passes every check. A belief can be `cited` and still false, which is why `cited` is not a standing.
5. **Small builders are materially worse.** Llama-3.2-3B zero-shot triple F1 37.5 vs GPT-4o 95ish on cleaned pages. Target: an 8B builder within 10 points of a 70B one under the verifier — instrument, do not assume.
6. **Demand for portability is weak as stated.** In a 520-leader survey, vendor independence ranked **last of eight** selection criteria, even though 84% said avoiding lock-in matters and 37% worry about exporting agent state. The buyer who signs is security/compliance/cost, not the person who feels lock-in.
7. **Correction frequency is unmeasured.** If corrections are rare, the dependency ledger is expensive insurance. Instrument before scaling.
8. **Our first harness is the most-poisoned one.** MPBench: memory-poisoning average ASR **50.46%**, RSR 41.05%; on Hermes specifically **66.67%/64.70%**; and *more aggressive write policies are more exploitable* — our "commits in milliseconds" pitch is exactly that profile. Doc 05 is the response.
9. **The graph may be a tax.** PPR over the same memory added only **+1.0 pp** in one careful study; most "graph benefit" was the construction, not the traversal. Hence: budgeted, never eager, expansion — and PPR must beat "no PPR" on our own gold set or it ships disabled.
10. **Name collision.** "Cortex" is at least four products plus a reviewed memory project in the catalogue. Naming is unresolved; the spec does not fix it.

---

## 8. The positioning we will use, and the sentences we will not

**Use:**
- "Correct once, corrected everywhere. Delete the source and everything derived from it is gone — with a receipt."
- "Every belief records the evidence, the agent, the model and the endpoint that produced it."
- "Contested beliefs stay visible instead of being silently overwritten."
- "No server model, no API key, no outbound calls by default — and the bill falls when you bring a better builder."
- "One directory, one command, one backup file, and an audit trail that verifies offline."

**Never:**
- "Cortex is GDPR compliant" (say: *designed to make Art. 17/16/5(1)(e) demonstrable*).
- "Erasure is guaranteed on every replica" (say: *signed per-replica receipts; hub-only mode for regulated buyers*).
- "Embeddings are anonymous" (they are derived personal data; they are deleted and rebuilt).
- "We are more accurate than Mem0/Zep/Hindsight" (say: *we publish the propagation matrix; they publish recall scores*).
- "AI Act compliant" (say: *produces the logs a high-risk deployer must keep, ≥6 months, configurable*).

---

## 9. Unverified items carried forward (gates for doc 08)

Ground truth was read in source on 2026-12-10 for three of these; those are marked **(RESOLVED)** with what the code actually does and the residue it leaves. The rest stay open and still block doc 08 claims.

1. **(RESOLVED) Hindsight's dependents: one hop, destructive, then a read-time check** — `[verified 2026-12-10 in hindsight@1c80461]`. Deleting a fact *does* reach depth-2 knowledge pages, but through `delete_stale_observations` (which deletes and rebuilds the whole observation) plus dangling-citation detection (`_has_retracted_grounding`) at read time — not a derivation DAG. Losing one source rewrites the entire observation, retraction-check errors are swallowed on quiet banks, and `mental-models` sit outside the retraction allowlist. So nothing here is transitive in a sense an auditor could follow; our mechanism claim narrows to *cross-writer, cross-replica, signed, per-source, non-destructive, narrative* correction with an offline-verifiable trail — still unoccupied.
2. Whether any of the 11 seven-mark systems also replicates — only index entries were read.
3. **(RESOLVED for Graphiti; Skills still open)** `as_of` over the bi-temporal graph — `[verified 2026-12-10 in graphiti@73499b8 v1.0.0rc1]`: **absent in OSS**. `Graphiti.search()` has no `as_of` parameter; OSS callers filter with explicit `DateFilter` lists, so point-in-time reads are Zep Cloud-only. `remove_episode` **does** regenerate entity summaries (`rebuild_node_summary`) from surviving episodes, does **not** rebuild community summaries, and **never reopens** an `invalid_at` set by a deleted episode. Shipped MMR recipes set `mmr_lambda=1`, zeroing the diversity term; Kuzu was removed in 0.32, so embedded zero-server means `RelateDriver` or `falkordblite`. Skills deletion transitivity beyond one hop remains `[unverified]` — Skills is cloud-only and absent from the OSS tree.
4. Cloudflare per-writer attribution in a shared profile, and its retention/compliance semantics — `[unverified]`.
5. **(RESOLVED) Mem0 provenance on source delete** — `[verified 2026-12-10 in mem0@50d6f44]`: **`derived_from` does not exist anywhere in Mem0.** OSS v3 is strictly ADD-only (`DEFAULT_UPDATE_MEMORY_PROMPT` is dead code, `linked_memory_ids` is dropped on memory insert, `latest_only`/supersede-hiding is platform-only, dedupe is raw-text MD5 against the top 10 neighbours). The platform's supersede chain is `linked_memory_ids`, and Dream's `/sources/` endpoint reports `active|merged|superseded` with **no `deleted` state**, so deleting a source leaves dangling provenance. The OpenClaw plugin is cache-split system-context injection (`prependSystemContext` static triage protocol + per-turn recall, `infer: false`). There is nothing to invalidate on delete: there is no edge.
6. TMA-NM's "0% ASR with origin binding + Sybil-resistant elevation" — single-author preprint, assumes an identity substrate a local-first system lacks by default.
7. No paper measures signed-record replication of **compiled beliefs** end to end; nearest are StateFuse's conflict contract and MemClaw's production provenance chains.
8. No paper measures agent-compiled beliefs written by small local models **under a quote verifier** — the literature measures extraction F1, not accepted-but-wrong rates.
9. Corpus and demand figures (53.6% "just me", 24% believe they own what they feed an assistant, 62% of those who tried deletion were unsure it worked) are survey self-report, not behaviour.

**Open after 2026-12-10:** 2, 4, 6–9, and Skills transitivity inside 3. Reading a vendor's source upgrades a label; it does not retire the gate, and a resolved item is only the residue written into §3.1.

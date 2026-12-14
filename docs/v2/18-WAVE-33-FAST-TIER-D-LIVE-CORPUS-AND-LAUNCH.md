# 18 — Wave 33: Fast Tier D Calibration, Retrieval/Visual Decoupling, True Wire Cancellation, Inspector Governance Surfaces & OSS Launch

**Status:** normative specification for Wave 33 (self-hosted open-source Cortex v2), grounded in the
measured Wave 31/32 results on `v2 @ 9c53e39` and `v2 @ 83e5a8d`. Descriptive where it restates
[`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (the tier ladder and the enrichment pipeline),
[`16`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) (invariants I1–I11) or
[`17`](./17-WAVE-31-MULTI-FORGE-PLUGINS-AND-LIVE-WIRING.md) (connectors, multi-forge, `entity_degrees`).
Keywords MUST / MUST NOT / SHOULD / MAY follow RFC 2119.

**Depends on:** [`02`](./02-RECORD-AND-DERIVATION-MODEL.md) (`WriteGateway`, tombstones, barrier-first
cascade, signed audit chain), [`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (five arms, scope-as-predicate,
recall telemetry), [`09`](./09-MODELS-AND-MULTIMODAL.md) (the four optional model roles),
[`10`](./10-PRODUCT-SHAPE-AND-KG-STACK.md) (`arch.env_budget` ≤ 24, anti-scope),
[`12`](./12-BENCHMARKS-AND-CONVERGENCE.md) (judge-free suites, paired statistics, the `< 0.3 pp`
stopping rule), [`13`](./13-UX-AND-OPERATOR-WORKFLOW.md) (`/ui` shell and step contracts),
[`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (Tier A–D, three-phase enrichment, `/health`),
[`15`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md) (L1–L9 levers, additive indices) and
[`17`](./17-WAVE-31-MULTI-FORGE-PLUGINS-AND-LIVE-WIRING.md) (multi-forge Git, `ConnectorPlugin`,
`/v1/graph/core` cache).

## 0. Context & Measured Baseline

Wave 31 shipped the multi-forge provider abstraction, the lean `ConnectorPlugin` engine and the live
wiring of the Wave 30 modules; Wave 32 shipped **all 9 zero-dependency connectors** (`paperless-ngx`,
`web-crawl`, `webdav`, `nextcloud`, `dropbox`, `gdrive`, `onedrive`, `sharepoint`, `youtube`), Fast Tier D,
Signed Deletion Certificates, Conflicts, Entity Timeline, TTL Prune, Watch Webhooks and the `cortex_*`
governance tools on REST, `/mcp`, CLI and SDK. Wave 33 does not add a capability the product already
advertises. It closes the four gaps that live traffic and the frozen ladder exposed, and then it ships:
the fast profile has to be *proven* on the same 7-suite ladder as the full profile, the governance
surfaces have to be *visible* where an operator curates, and the whole thing has to be *installable*
from npm/PyPI with docs pointed at v2.

The operating frame is unchanged from doc 17 and is restated because every slice below is judged
against it:

- **Pure self-hosted OSS, zero SaaS hub.** No hosted control plane, no multi-tenant billing, no
  telemetry. `cortex serve` remains one Bun/Node process plus embedded SQLite; Tier A stays
  zero-key and zero-mandatory-service.
- **Dynamic pay-for-what-you-use footprint.** Footprint grows only when an operator enables a tier or
  a connector. `arch.env_budget` stays **≤ 24** and Wave 33 adds **0 new `CORTEX_*` env vars** — the
  fast profile, lazy escalation and every governance surface ride existing options and existing
  bounds.
- **One door for every mutation (`OB-02`).** Connector deltas, lazy enrichment, prune sweeps and
  conflict resolution all write through `WriteGateway` with deterministic content hashes, Ed25519
  provenance, scope isolation and value-keyed cascades.

### 0.1 Frozen ladder baseline (`9c53e39`, `--scale standard --cache-off --rerank-prefix`)

1,776 documents / 280 queries, **0 forbidden hits**, **0 provider errors**:

| Tier | Composite | All-suite mean | Latency | What the tier actually did |
|---|---|---|---|---|
| **A** | `71.07` | `66.97` | p50/p95 `35.6 / 109.4 ms` | FTS + embedded vectors, no model, no cache |
| **B** | `76.01` | `69.80` | — | CPU rerank arm on |
| **C** | `89.50` | `81.01` | — | Embeddings + rerank; `musique_2wiki` **`0.811 → 0.846`** from Auto-KG noise hygiene |
| **D** | `90.74` | `84.61` | fast path `0.814×` Tier C p50 | `musique_2wiki 0.918`, 4-hop `0.942`, `crossdoc_synthesis 0.868` |

Tier D's separation block measured **`+8.73 pp` / `1.128×` Tier C** — a real separation, but `+8.73`
is short of the `+10 pp` a graph tier owes its own cost (doc 16 §1). The `full` profile burned
**`2,913` LLM calls / `28.7 min`** of enrichment to get there. Both numbers are the starting line for
33A and 33B, not a target to preserve.

### 0.2 Live production learnings (1,615 docs / 68,863 chunks / 500k relations)

- **`/v1/graph/core` is fixed.** The `entity_degrees` cache landed: `4.9 s → 28.8 ms` local,
  `87 ms` on a warm LAN. The remaining latency is transport, not scan.
- **Fast Tier D works, and it is a different cost curve.** With `profile: "fast"` (12-chunk /
  14,000-char windows) the enricher delivered **`6.0×` throughput** (`711` vs `118` chunks in ~90 s)
  at **`3.5×` fewer output tokens per chunk** (`92` vs `319`). Dense batches truncated until
  `83e5a8d` raised `maxTokens` to `4,096` and added **batch bisection** on a truncated response;
  `/v1/enrich` and `/v1/reembed` now answer `202` instantly instead of holding the request open.
- **Three retraction/recall behaviours were measured, not assumed.** Stricter single-word Auto-KG
  noise filtering lifted Tier C `musique_2wiki` **`+3.5 pts`** and removed the `"Yeah"` / `"I've"` /
  `"I'll"` hubs — but it also trimmed L1 retrieval `subject_mentions` **`-9.2 %`** (`26,367 → 23,931`),
  which nudged `multihop_hidden_bridge` **`0.558 → 0.517`**. One filter, two graphs, opposite signs:
  that is 33A.

### 0.3 The four gaps Wave 33 exists to close

| # | Measured gap | Consequence today | Slice |
|---|---|---|---|
| 1 | `isGarbledContent` skips **~16,528** stub chunks without stamping `enrichment_state` | `graphComplete` can never read `100 %` / `true` on a real corpus, so "done" is unprovable | 33B |
| 2 | Single-word noise filtering is shared between the visual graph and L1 `subject_mentions` | Tier C keeps its `musique_2wiki` gain but pays `-9.2 %` mentions and `-4.1 pts` on `multihop_hidden_bridge` | 33A |
| 3 | `/v1/enrich/abort` and `/v1/reembed/abort` cancel **between** batches only | In-flight `fetch` sockets keep streaming after the operator pressed Stop; spend continues for one batch | 33C |
| 4 | Wave 32 governance APIs are live on REST / `/mcp` / CLI / SDK but absent from `/ui` | An operator must leave the product to resolve a conflict, read a timeline, verify a certificate or prune | 33D |

## 1. Part A — Fast Tier D Calibration, Retrieval-vs-Visual Decoupling & True Wire Cancellation

### 1.1 **33A** — Decouple visual graph pruning from L1 `subject_mentions`

Two consumers read "is this a name?" with different tolerances, and Wave 32 routed them through one
filter:

- the **visual graph** (`promoteAutoGraphUncapped` in `packages/core/src/auto-graph.ts`) wants a small,
  legible core: single-word tokens at sentence start are hull noise unless proven otherwise;
- **L1 retrieval** (`packages/core/src/subject-mentions.ts`) wants recall: `"Clipper"`, `"Zephyr"`,
  `"Okonkwo"` at the head of a sentence are exactly the bridge a multi-hop query needs.

Normative rules:

1. The **strict visual filter MUST stay strict.** `promoteAutoGraphUncapped` keeps its single-word,
   sentence-start, contraction and filler rejection, plus the existing quote/metadata cleanup. No
   visual-graph regression is an acceptable price for retrieval recall.
2. Sentence-start single-word candidates in `subject-mentions.ts` MUST require an **independent
   capitalisation witness** before rejection: the token appears capitalised mid-sentence elsewhere in
   the same document, or in the document title / a heading, or in the scope's entity dictionary. A
   candidate with no witness anywhere stays rejected — that is what keeps junk hubs out.
3. Contractions (`"I've"`, `"I'll"`, `"It's"`, `"That's"`, `"We're"`, `"Don't"`, `"Can't"`) and speech
   fillers (`"Yeah"`, `"Okay"`, `"Well"`, `"Oh"`, `"Hmm"`, `"Um"`, `"Ah"`) MUST stay rejected **even
   with a witness** (they can legitimately recur mid-sentence in dialogue).
4. Leading conjunctions and discourse markers (`"However"`, `"Therefore"`, `"Meanwhile"`, `"Because"`,
   `"Although"`, `"But"`, `"And"`, `"So"`, `"Then"`) MUST NOT be promoted by witness alone; they need
   a second independent witness (dictionary or title), never a single mid-sentence repeat.
5. The change MUST be **zero-LLM and deterministic**: mention extraction stays a pure function of the
   document, the scope dictionary and the filter lists, so the same corpus produces the same mentions
   on every rebuild.

**Positive control (must fail without the lever):** a fixture where `"Zephyr"` occurs at sentence
start in one document and mid-sentence in a second is recalled as the bridge between them; the same
set with witness stripping disabled loses the bridge. **Negative control:** `"Yeah,"`, `"I've"` and
`"I'll"` at sentence start never become hubs even when they recur, and `subject_mentions` for the
junk-heavy fixture does not grow.

**Gate:** Tier C composite **`≥ 89.50`** (no give-back on the `musique_2wiki 0.846` gain),
`subject_mentions` recovered to **`≥ 25,500`** on the standard corpus, `multihop_hidden_bridge`
**`≥ 0.560`** (from `0.517`, above the pre-hygiene `0.558`), Tier D composite **`≥ 91.20`**, and the
separation block **`≥ +10.00 pp` / `≥ 1.15×` Tier C**. A slice that reaches `+10 pp` by lowering Tier
C does not pass; only the delta counts when both floors hold.

### 1.2 **33B** — Compact away the `full`/`fast` split: make the compact, scaffolding-retiring pipeline **THE only Tier D** + cross-doc short-chunk packing + honest completion accounting

> **Decisive measured receipt (`v2 @ a99ef07`, clean uncached `--tiers c,d --profile fast --scale standard --cache-off --rerank-prefix`, 0 forbidden hits, 0 provider errors):**
> The compact, scaffolding-retiring pipeline **outperformed the legacy verbose `full` profile on every composite and every single suite**, setting all-time Cortex v2 highs:
> - **5-core composite:** **`91.46`** (vs legacy `90.74`, Wave 28 `91.07`) · **All-suite composite (7 suites):** **`86.02`** (vs legacy `84.61`, Wave 28 `85.00`)
> - **Multi-Hop & Synthesis block:** **`78.68` vs C `67.96` (`+10.72 pp`, `1.158× C`)** vs legacy `76.78` (`+8.73 pp`)
> - **Zero single-hop regression across all 7 suites:** `beir_scifact 0.863` (C `0.862`), `longmemeval 0.911` (C `0.895`), `crosslingual_semantic 0.951` (C `0.938`), `graphrag_governance 0.936` (C `0.936`), `musique_2wiki 0.912` (**4-hop `1.000`**), `multihop_hidden_bridge 0.579` (3-hop `0.683`, `allSupport5 35.0%`), `crossdoc_synthesis 0.869`
> - **Graph purity & efficiency:** `9,593` entities (**`94.1%` typed** vs `81.2%` in legacy), `9,363` relations, `-33.3%` output tokens (`1.18M` vs `1.76M`), `-14.6%` embeds (`22,794` vs `26,705`), `-25.3%` enrich time on 1-chunk benchmark docs (`21.5 min` vs `28.7 min`) and `6.0×` faster on multi-chunk production docs.
>
> **Binding architectural decision (Compaction primitive — retire the split!):**
> Eliminate the `full` vs `fast` Tier D distinction completely. There is **one canonical Tier D** — the compact, 12-chunk / 14k-char, `4,096`-token + bisection, Auto-KG-scaffolding-retiring pipeline. It is simultaneously faster, cheaper, cleaner, and higher-scoring on every suite, so maintaining a slower, noisier legacy `full` mode no longer earns its complexity.
>
> **Action for 33B:**
> 1. **Unify Tier D in `packages/worker/src/enricher.ts`:** make the compact prompt + `chunksPerCall: 12` + `maxBatchChars: 14_000` + `retireAutoScaffolding: true` the **sole Tier D path** (keep `profile?` as an optional ignored/deprecated compat field on `POST /v1/enrich` & `GraphEnrichmentOptions` so older clients never break with 400, and remove `profile: "fast"` branding from `/ui`, docs, OpenAPI, and skills so Tier D is simply "Tier D"!).
> 2. **Add cross-document short-chunk packing** in `batchChunks()`: tag each chunk `<<<CORTEX_CHUNK_i source="..." >>>` so short 1-chunk documents pack up to 12/call (`14k` chars) too — cutting even 1-chunk benchmark enrich time from `21.5 min` down to `~5 min` while preserving exact per-chunk `evidence_id` quote provenance!
> 3. **Re-run & publish the full 4-tier clean uncached ladder** (`A / B / C / D` on the unified Tier D + cross-doc batching + 33A mention decoupling) into `evals/tier-ladder/results/tier-comparison.{md,json}`, `README.md`, `apps/docs/`, and `apps/skills-portal/`.
> 4. **Record `skipped_low_signal`** in `enrichment_state` so `graphComplete` honestly reaches `100%` (`true`) once all real prose chunks finish.

The `6.0×` / `3.5×` numbers in §0.2 came from a live corpus, not from the ladder. A throughput claim
that never faced the 7 suites is a claim about the corpus, not about the product.

1. `evals/tier-ladder/src/run.ts` MUST accept **`--profile fast|full`** (default `full`), thread it into
   the enricher, stamp `profile` into `results/tier-comparison.json`, and emit a head-to-head section
   in `results/tier-comparison.md`.
2. The head-to-head MUST report, per tier and per profile: composite and five-core composite, every
   suite score, enrichment wall-clock, **LLM calls**, **output tokens per chunk**, chunks per minute,
   and recall p50/p95. No derived number without its numerator and denominator in the same table.
3. `profile: "fast"` MUST preserve the `83e5a8d` invariants: `12`-chunk / `14,000`-char windows,
   `maxTokens 4,096`, and **batch bisection** on any truncated response (a truncated batch is split
   and retried, never silently shortened).
4. **`skipped_low_signal` accounting (MUST).** Stub chunks that `isGarbledContent` rejects, chunks below
   the minimum prose length, and code/table-only blocks are stamped in `enrichment_state` with status
   `skipped_low_signal`, `llm_calls = 0`, `tokens = 0`. `graphComplete` becomes
   `activeEvidence > 0 && enriched + skipped >= activeEvidence`. Honesty rules:
   - a skipped chunk MUST NOT be reported as `enriched` and MUST NOT appear in `enrichedEvidence`;
   - `skipped_low_signal` MUST be a member of `DocumentEnrichmentStatus`, accepted by
     `enrichmentFilterSql` (`GET /v1/documents?enrichment=skipped_low_signal`) and listed in the
     OpenAPI `ScopeDocumentSummary.enrichmentStatus` enum, or `validate-docs` fails on parity;
   - re-running enrich after a stub becomes prose (a repair) MUST flip the row to `enriched`, and the
     sweep MUST be idempotent at zero LLM cost when nothing changed.

**Gate:** fast enrich **`≥ 5×`** faster than full on the same corpus, **`≤ 700`** LLM calls at standard
scale (against `2,913` in full), five-core composite **`≥ 90.0`** under fast, and `graphComplete` reading
`true` on the standard corpus once every real prose chunk is terminal — with the count of skipped
chunks reported, not hidden.

### 1.3 **33C** — Lazy / on-demand Tier D and wire-level `AbortSignal` cancellation

1. **Thread the signal to the socket (MUST).**
   `OpenAICompatibleCompilerClient.completeJson(request, signal)` and
   `HttpOpenAIEmbedder.embedBatch(texts, signal)` accept an `AbortSignal` and pass it to `fetch`.
   `/v1/enrich/abort` and `/v1/reembed/abort` abort the daemon-scoped controller immediately, so an
   in-flight body is torn down rather than awaited. Aborting MUST:
   - return `{ status: "aborted" }` from the abort route, and finish the run with
     `lastStatus: "aborted"` plus the batch index reached;
   - leave already-committed batches committed (evidence-first, no rollback) and never double-count
     usage for a batch that was cancelled mid-body;
   - surface no unhandled rejection and no leaked socket.
2. **Proof of wire-level cancellation (MUST).** A hermetic test whose mock endpoint accepts the
   request and never answers: abort returns in **`≤ 250 ms`**, the mock server's active connection
   count drops to zero, and a second enrich on the same scope starts cleanly.
3. **Opt-in lazy Tier D (`lazyEnrichOnEscalation?: boolean`, default `false`, MUST).** When the
   zero-oracle confidence router escalates a query (doc 16 Phase-2) and the top-K candidates include
   documents that are unenriched but contain real prose, the daemon enqueues a **background**
   `POST /v1/enrich { sourceUris: topK, profile: "fast" }`:
   - the recall response is never blocked and its own scores are unchanged by the enqueue;
   - jobs are **deduped** per `(scope, document)`; a document already queued or enriched in the last
     hour is not re-queued;
   - concurrency is bounded (default `1`, no new env var — the existing worker concurrency applies);
   - failures are counted, never retried in a loop, and never escalate into a spend storm;
   - `/v1/enrich/status` exposes `lazyEnqueued`, `lazySkipped`, `lazyFailed`, and the daemon reports
     `lazyEnrich: { enabled, queued }` in `/health` capabilities without changing the 3-light contract.
4. The default MUST remain off: a fresh install stays Tier C until an operator asks for escalation
   enrichment.

**Gate:** wire abort test green under `test:ts`; with lazy mode off, recall p50 stays within `3 %` of the
`9c53e39` baseline; with lazy mode on, the same escalated query enqueues exactly one job for the same
top-K set (dedupe proof) and the *same* response's recall scores are byte-identical to the off run.

## 2. Part B — Inspector `/ui` Governance Surfaces & Wave 32 Hermetic E2E

### 2.1 **33D** — Inspector `/ui` Governance & Timeline upgrade (`apps/inspector`)

Everything below is **already implemented on REST, `/mcp`, CLI and SDK**. 33D adds no endpoint, no
schema and no dependency: `apps/inspector` stays zero-build HTML/CSS/JS on a monochrome shell with
the unified `#E88E38` / `#FAC56D` brand palette (doc 13), and every mutating control MUST be hidden
or disabled when the operator's key lacks the write capability.

1. **Conflicts panel** in the Curator Workbench / Advanced area: `GET /v1/conflicts?scope=` renders
   each open contradiction as a side-by-side pair of verified quotes with source, principal, standing
   and the conflicting claim key; two actions — **Accept winner** (choosing a side) and **Retract
   both** — both issue `POST /v1/conflicts/resolve` and re-read the list. Resolution is a signed
   curator act, so the panel MUST show the resulting audit/standing change, not just hide the row.
2. **Entity Timeline tab** inside `#graph-inspector`: `GET /v1/graph/entity/:id/timeline` renders a
   **bi-temporal** view — asserted `valid_at` windows as bars, `recorded_at` markers above them — with
   evidence quotes, belief standings and relations in one chronological strip. Clicking any marker
   opens the existing evidence/belief detail panel; the timeline MUST NOT invent a second truth view.
3. **Signed Deletion Certificate download / verify** on audit and tombstone entries:
   `GET /v1/audit/deletion-certificate/:tombstoneId` downloads the certificate,
   `POST /v1/audit/deletion-certificate/verify` verifies a pasted or uploaded certificate **offline**
   and reports `{ valid, tombstoneId, scope, keyHandle }` without contacting any server-side model.
4. **Webhooks & TTL Prune card** in Advanced: `GET/POST/DELETE /v1/webhooks` with a **test ping**
   button per hook (and the HMAC secret shown once on create, masked afterwards), plus
   `POST /v1/prune` with a **dry-run** first — the card MUST show what the sweep would tombstone
   before any run, and MUST warn that a run is destructive.
5. Degradation MUST be honest: a route that 404s or a key that lacks write shows the reason inline
   (plain-language, expandable raw detail), never an empty panel that looks like "no conflicts".

**Gate:** `apps/inspector` self-checks + the `/ui` pillar of the E2E suite; a read-only key sees no
mutating control; a `403` from a mutating action renders inline and does not log the operator out
(carried forward from doc 17 §1.1 rule 2).

### 2.2 **33E** — Comprehensive Wave 32 live-daemon E2E (`evals/e2e/test/wave32-connectors-governance-e2e.test.ts`)

One hermetic, zero-internet suite against a **real daemon** on `127.0.0.1:0`, the same discipline as
the 31 suites:

1. **All 8 remaining connectors** (`web-crawl`, `webdav`, `nextcloud`, `dropbox`, `gdrive`, `onedrive`,
   `sharepoint`, `youtube` — `paperless-ngx` is covered by `connectors-e2e.test.ts`) connect, verify,
   sync a first delta, skip an unchanged item by content hash, replace a modified item, and retract a
   deleted item with **0 stale recall hits** afterwards.
2. **Fast Tier D**: `POST /v1/enrich { profile: "fast" }` returns `202` immediately, progresses through
   `GET /v1/enrich/status`, bisects a deliberately truncated batch, and completes.
3. **Wire abort**: `/v1/enrich/abort` and `/v1/reembed/abort` terminate a held socket within the 33C
   bound and leave the daemon immediately reusable.
4. **Governance**: a Signed Deletion Certificate issues, verifies offline and fails on tamper;
   Conflicts lists and resolves with a standing change; the Entity Timeline returns the bi-temporal
   strip for a known entity; `POST /v1/prune` dry-run reports without mutating and a real run prunes;
   a signed webhook delivers one HMAC-valid ping and rejects a bad signature.
5. **The 4 new `/mcp` tools** (`cortex_conflicts`, `cortex_entity_timeline`, `cortex_deletion_cert`,
   `cortex_prune`) answer over `/mcp` with the same payloads as their REST routes.
6. **Secret hygiene**: no connector token, HMAC secret or deletion-certificate key appears in any API
   response body, SQLite plaintext column or error message the suite can observe.

**Gate:** suite green in `bun run test:e2e` with a mock clock where a duration is asserted, and no
network egress outside `127.0.0.1`.

## 3. Part C — Live Agent Self-Setup Proof, Next Team Connectors & OSS Public Launch

### 3.1 **33F** — Real agent self-setup eval (`evals/agent-self-setup/`)

Doc 17 made connectors data-driven; Wave 32 made nine of them real. The open question is whether an
agent that has **only** `SKILL.md` and `/mcp` can actually self-configure, or whether our docs were
doing the work. This eval is judge-free and answers that question mechanically.

- The harness boots a real daemon plus mock upstreams: a mock **GitLab** (reusing the 31 forge mock,
  subgroup path included), a mock **WebDAV** server and a mock **Paperless-ngx**.
- The agent under test receives the installed `SKILL.md` and the `/mcp` endpoint — nothing else. It
  MUST answer *"what can be connected?"* by calling `cortex_sources({ action: "catalog" })`, name the
  credential fields each source needs from the returned `configSchema`, ask the operator for exactly
  those secrets, `verify`, `connect`, `sync`, then recall one ingested document with a citation.
- Twelve checks, all absence-or-answer shaped: catalog answered without a hint, correct credential set
  requested per source, no invented source, verify-before-connect, connect, sync non-empty, recall
  cites the ingested evidence, retraction after upstream delete, plus **0 secret leaks** (scanned for
  the raw token, its base64 form and any URL-embedded credential in the transcript, the tool-call log
  and the error text).
- Deterministic `--mock` mode, no API key, `≤ 90 s`, zero internet.

**Gate:** `12/12` in `--mock`; a single leak fails the slice regardless of the other eleven.

### 3.2 **33G** — Next high-demand zero-dependency connectors (`packages/connectors`)

Four connectors that buyers ask for first, all inside the existing `ConnectorPlugin` contract — no new
SQLite table, no new `/ui` form code, no core dependency:

| Connector | Auth | Notes |
|---|---|---|
| **Notion** | integration token | search + page/block children as Markdown, `last_edited_time` cursor |
| **Slack** | bot token | channel history, thread reconstruction, `ts` cursor, bot-message filter |
| **S3 / MinIO / R2** | SigV4 signed with `node:crypto` only | `ListObjectsV2` + `GetObject`, ETag as content hash, prefix scoping |
| **Linear** | API key | issues + comments as Markdown, `updatedAt` cursor |

Rules: secrets AES-256-GCM at rest and masked in responses; incremental cursor + full-ID reconciliation
sweep so upstream deletes retract through `forgetBySourcePrefix`; abort/unlock and exponential failure
backoff identical to doc 17 §2.2; every connector MUST appear in `cortex_sources({ action: "catalog" })`
and in the `/ui` Documents view **without any per-connector UI code**; unused connectors stay at
**0 bytes of RAM and 0 startup ms**.

**Gate:** per-connector mock-server unit tests (delta, skip, modify, delete, abort) + catalog surfacing
asserted in the 33E suite.

### 3.3 **33H** — Public launch & distribution readiness

Self-hosted OSS is only real when `npm i` and `pip install` work from a clean machine and the docs
point at v2.

1. **npm dry-run and publish checklist** for the 5 `@mocaos/*` packages (`cortex`, `cortex-client`,
   `cortex-mcp`, `cortex-core`, plus `cortex-cli`) — `files`, `bin`, ESM exports, no native addons, no
   post-install download — with a CI publish workflow triggered **only** on a release tag, never on a
   branch push.
2. **PyPI dry-run** for the `mocaos-cortex` wheel (`packages/sdk-python`), including the thin
   LiteLLM / CrewAI / Pydantic AI drop-ins, built in a clean venv and import-checked.
3. **Docs cutover**: `docs.cortex.eco` switches from v1 (`main`) to v2, with `llms.txt` /
   `llms-full.txt` regenerated so `validate-docs --live` passes against the new target.
4. **Skills portal deploy**: `apps/skills-portal` ships to Vercel at `cortexskills.org`, with the
   published `SKILL.md` set matching what 33F actually used.
5. **`v2 → main` promotion runbook**: tag frozen v1 as `v1-frozen`, fast-forward `main` to the promoted
   v2 commit, re-run the full gate on `main`, and keep every v1 tag immutable. Branch protection stays
   on; no force-push, no history rewrite.
6. **Release gate**: `bun run typecheck`, `bun run test:ts`, `bun run test:py`,
   `bun run test:conformance`, `bun run test:e2e`, `node apps/docs/scripts/validate-docs.mjs` and the
   client build all green **before** the first publish.

## 4. Parallel Execution Decomposition (`33A–33H`, 100% Disjoint Write Scopes)

Designed for up to 32 `local-agent` slots. Every slice names its exclusive write scope; a slice that
must touch another slice's scope is blocked until that slice lands.

| Slice | Exclusive write scope | Gate |
|---|---|---|
| **33A — Retrieval/Visual Decoupling** | `packages/core/src/subject-mentions.ts`, `packages/core/src/auto-graph.ts`, `packages/core/test/wave33-subject-mentions.test.ts` | Tier C `≥ 89.5`, `multihop_hidden_bridge ≥ 0.56`, Tier D `≥ 91.2`, separation `≥ +10 pp`; junk-hub negative control |
| **33B — Fast Profile on the Ladder + `skipped_low_signal`** | `evals/tier-ladder/src/**`, `packages/worker/src/enricher.ts`, `packages/core/src/graph-queries.ts`, `packages/cli/src/server.ts`, `apps/docs/apis/openapi.yaml`, `packages/worker/test/wave33-fast-profile.test.ts` | `≥ 5×` enrich, `≤ 700` LLM calls, five-core `≥ 90.0`, `graphComplete` true; OpenAPI enum parity under `validate-docs` |
| **33C — Wire Abort & Lazy Tier D** | `packages/worker/src/llm.ts`, `packages/core/src/embedder.ts`, `packages/cli/src/{server,commands}.ts` (enrich/reembed/lazy only), `packages/cli/test/wave33-wire-abort.test.ts` | Held-socket abort `≤ 250 ms`, 0 leaked sockets, lazy dedupe proof, recall unchanged when off |
| **33D — Inspector Governance & Timeline** | `apps/inspector/**` | Conflicts / Timeline / Certificate / Webhooks+Prune panels over existing routes; read-only key hides mutating controls; no build step, no new deps |
| **33E — Wave 32 Hermetic E2E** | `evals/e2e/test/wave32-connectors-governance-e2e.test.ts` | 8 connectors + fast enrich + wire abort + certs/conflicts/timeline/prune/webhooks + 4 `/mcp` tools, 0 secret leaks, `127.0.0.1` only |
| **33F — Agent Self-Setup Eval** | `evals/agent-self-setup/**` | 12/12 judge-free in `--mock`, 0 secret leaks, `≤ 90 s`, zero internet |
| **33G — Notion / Slack / S3 / Linear Connectors** | `packages/connectors/src/{notion,slack,s3,linear}.ts`, `packages/connectors/src/index.ts`, `packages/connectors/test/{notion,slack,s3,linear}.test.ts` | Mock-server delta/skip/modify/delete/abort per connector; catalog surfacing |
| **33H — Launch & Distribution Readiness** | `apps/docs/**`, `apps/skills-portal/**`, `.github/workflows/**`, `README.md`, `.cortex/checkpoint.md` | npm/PyPI dry-run, docs cutover, Vercel deploy, `v2 → main` runbook, full 3-language gate |

`33B` is the only slice that spans `packages/worker` and `packages/cli`, and it does so on
`enricher.ts` / `graph-queries.ts` / `server.ts` / `openapi.yaml` — the exact files its accounting rule
touches. `33C` shares `server.ts` with `33B`; the split is by concern (enrich/reembed/lazy handlers vs.
`startEnrichment`/`enrichmentCounts` status payloads), so the two MUST land in sequence, not in
parallel, and the second rebases on the first. Everything else is disjoint.

Each slice undergoes an independent `reviewer` (`local-agent`) audit — diff against the brief, the
gate command re-run, the positive control actually failing — before integration, and the wave closes
only when 33A–33H are integrated and the gate in §3.3.6 has been run once on the integrated branch.

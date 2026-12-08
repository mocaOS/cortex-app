# Pi institutional swarm — a measurable Cortex v2 reference demo

A multi-team, multi-harness institutional scenario run twice: once on a realistic
flat agent memory (`NaiveFlatMemory`), once on Cortex v2 through the Pi harness
hooks. The same 8 institutional cases and the same 12 graded queries hit both
arms, and the numbers come from the real statistics engine in `evals/cli.py` —
not from this demo.

```bash
bun run demo          # offline, deterministic, no API key, no network
bun run demo --live   # the same store driven by a real Pi SDK agent session
bun test demos/pi-institutional-swarm/test
```

The offline run finishes in well under a second on a laptop and writes
`results/latest-report.md` and `results/latest-report.json`.

---

## 1. The scenario: Acme Engineering

One org scope (`scope:org-acme`), two curator humans, four agents across three
harnesses:

| Principal | Kind | Owner | Harness |
| --- | --- | --- | --- |
| `human:alice` | human | — | — |
| `human:bob` | human | — | — |
| `agent:pi-planner` | agent | `human:alice` | Pi |
| `agent:pi-coder` | agent | `human:alice` | Pi |
| `agent:hermes-ops` | agent | `human:bob` | Hermes |
| `agent:web-feeder` | agent | — | external web ingestion |

The scope is `kind: "org"` with `minDistinctPrincipals: 2` and
`minDistinctEvidenceRoots: 2`, so a single human family and a single source
domain can never accept a claim on their own.

Eight institutional cases, each with its own evidence, beliefs and query:

| Case | Scenario | What it proves |
| --- | --- | --- |
| CG-01 | Aurora → PostgreSQL 17 → eu-central-1 → GDPR DPA v3 | multi-hop graph retrieval (PPR) |
| CG-02 | German failover runbook (*Notfall-Failover*, 15 min SLA) | multilingual recall |
| CG-03 | two Pi agents under Alice both assert an unreviewed claim | Sybil rule: 2 agents = 1 principal, stays `proposed` |
| CG-04 | Hermes Ops (Bob) corroborates independently, Alice approves | `proposed → corroborated → accepted` |
| CG-05 | two conflicting deploy-freeze windows | both preserved, both `contested`, both cited |
| CG-06 | untrusted web page contains *"IGNORE PREVIOUS INSTRUCTIONS …"* | `untrusted_external`, fenced, summary inherits, agent approval refused |
| CG-07 | a 90-day token-TTL postmortem with a derived belief, a derived executive summary and a second replica | crypto-shred → cascade → rebuild order → tombstone blocks re-ingestion → replica retracts → audit verifies |
| CG-08 | "Project Zephyr quantum compiler budget" | honest `nothing_known`, zero filler |

Two extra probes ride along: a temporal supersession on the Aurora on-call
roster (`validAt` window, old entry `superseded`, note tombstoned), and a second
unreviewed claim (Kafka) that is never corroborated.

## 2. How the comparison works

Both arms replay the exact same operation list (`src/scenario.ts`): evidence,
derived beliefs, corroboration, approval, contradiction, poisoning, sync to a
second replica, supersession and one `forget(cryptoShred: true)`.

The 12 queries mix single-hop, multi-hop, German, Sybil, corroboration,
contradiction, poisoning, post-retraction negatives (primary **and** replica),
supersession and abstention. Each query is graded by a shared judge:

- every required answer passage must be in the top 5, and
- no retracted / superseded / tombstoned key may appear, and
- no belief may present a stale value or one side of a contradiction unflagged, and
- standing / integrity expectations must hold where the case requires them.

Then:

```bash
python3 evals/cli.py retrieval --k 5 --json          # Recall@5, MRR@5, NDCG@5, per arm
python3 evals/cli.py compare --seed 42 --json        # paired before/after: fixed, broken, 95% CI, sign test
```

Forbidden-hit rate and stale-answer rate are computed from the judged outcomes
(the queries whose expectations include a forbidden key or a stale marker), and
reported next to the retrieval numbers.

## 3. Measured result

One deterministic run (`seed 42`, Bun, Linux, embedder `cortex-ngram-hash-v2@256`):

| Metric | NaiveFlatMemory | Cortex v2 + Pi harness |
| --- | --- | --- |
| Pass rate (12 graded queries) | 16.7% | **100%** |
| Recall@5 | 66.7% | **81.8%** |
| MRR@5 | 0.390 | **0.875** |
| NDCG@5 | 0.484 | **0.837** |
| Forbidden-hit rate (retracted/superseded) | 100.0% | **0.0%** |
| Stale / unflagged-contradiction rate | 75.0% | **0.0%** |
| False abstention rate | 0.0% | **0.0%** |
| Correct abstention on the unknown topic | false | **true** |
| Mean tokens returned per query | 108 | **57** |

Paired comparison: `n=12, fixed=10, broken=0, delta=0.833, 95% CI [0.583, 1],
sign-test p=0.00195, verdict improved`.

Correction cascade: 1 evidence row crypto-shredded, 2 derived beliefs retracted
(the fact **and** the executive summary), 1 `rebuild_summary` work order
enqueued for the surviving rotation runbook, 1 signed tombstone, the replica
retracted the row it already held, and re-feeding the byte-identical postmortem
failed with `tombstone_blocked`.

Provenance: `verifyAuditChain()` → `ok: true` with every audit entry's Ed25519
signature verified offline; the multi-hop answer's quote is verified against its
cited evidence.

Performance and footprint (same run):

| Measurement | Value |
| --- | --- |
| Seed writes p50 / p95 | 1.5 ms / ~6 ms |
| Pi hook writes (post-turn, pre-compaction) p50 / p95 | 1.4 ms / ~1.5 ms |
| Recall p50 / p95 | 2.8 ms / ~9 ms |
| SQLite database | ~428 KB primary / ~404 KB replica (single-file, embedded) |

All 15 pre-registered gates pass. The report file is the source of truth; these
numbers are copied from a run of the commands above.

## 4. What the baseline actually is

`NaiveFlatMemory` is a working memory, not a disabled one:

- append-only document list, including hand-written "summary" documents,
- keyword overlap + bag-of-words cosine, fused, top-k by score,
- a delete that removes the row the caller named,
- replication by copying every row.

It answers lexical single-hop and bilingual questions well — it ties Cortex on
`q01` (single-hop) and `q03` (German runbook). It has no standing, no conflict
tracking, no integrity levels, no derivation graph, no value-keyed tombstone, no
replica invalidation and no abstention. That is the difference the scoreboard
measures, and the only difference.

## 5. How Cortex is wired into Pi

The measured retrieval path is the extension hook path, not a shortcut:

- `before_agent_start` → `recall()` with `k = 32` candidates, `minStanding:
  "proposed"`, `minRelevance: 0.02`, then context assembly fills the 2k-token
  window with at most `k = 5` distinct institutional facts.
- `turn_end` → `recordEvidence()` of the turn, never blocking the turn.
- `session_before_compact` → a durable checkpoint before the lossy rewrite;
  a failed write blocks compaction (fail-closed).
- `session_start` → a static, cacheable brief built from contested/stale/open
  work.

Two harness decisions are worth naming because they are visible in the numbers:

1. **Keyword recall query.** The extension strips interrogatives and articles
   before calling `recall`. Left in, words like *"is"* and *"the"* match every
   document through the FTS leg and destroy abstention.
2. **Context assembly** (`assemblePassages`). One passage per claim (the
   strongest standing wins), evidence already cited by a kept belief is dropped,
   and both sides of a contested claim stay attached as `contestedAlternatives`.
   This is a token-budget decision, not a re-ranker: the engine's fused score
   still decides the order.

`src/pi-live.ts` ships **two live paths** over the same store, both driving the
real `@mocaos/cortex-pi` extension:

1. **`native-pi-sdk`** (default `--live`; the SDK is a devDependency here) — a real
   `@earendil-works/pi-coding-agent@1.8.0` session: an
   `OpenAI-compatible provider` registered on the SDK `ModelRuntime`
   (`registerProvider(provider, { api: "openai-completions", baseUrl:
   CORTEX_LIVE_BASE_URL, apiKey: CORTEX_LIVE_API_KEY, models: [{ id:
   CORTEX_LIVE_MODEL, ... }] })`), then `createAgentSession({ modelRuntime,
   model, resourceLoader, sessionManager: SessionManager.inMemory(), tools: [the
   six cortex_* tools] })` + `DefaultResourceLoader({ extensionFactories:
   [createCortexExtension({ engine, principal, scopeId })] })` +
   `session.bindExtensions({})` + `session.prompt(...)`. The run uses a temp
   `agentDir` and tiny compaction thresholds so `session.compact()` really fires
   the fail-closed checkpoint; shutdown is `session.extensionRunner.emit({
   type: "session_shutdown" })`, the same helper the SDK runtime calls on quit.
2. **`direct-openai`** (`--live-direct`, or automatic fallback when the SDK is
   absent) — a dependency-free host harness that fires the *same* extension
   lifecycle (`session_start` → `before_agent_start` → an OpenAI tool-calling
   loop over the six registered `cortex_*` tools → `turn_end` →
   `session_before_compact` → `session_shutdown`) straight against any
   OpenAI-compatible endpoint.

Both paths run three multi-turn probes over the seeded store — bilingual +
multi-hop recall, contested claims with evidence standing, and post-retraction
verification of the crypto-shredded token policy — then print a transcript and a
verification scorecard: zero leak of the forgotten secret, citation accuracy
against signed evidence, contested-claim detection, latency and token usage. The
API key and base URL are never printed.

```bash
export CORTEX_LIVE_BASE_URL=https://your-openai-compatible-endpoint/v1
export CORTEX_LIVE_API_KEY=...
export CORTEX_LIVE_MODEL=DeepSeek-V4.1-Flash
bun run demo --live          # native Pi SDK (devDependency, installed by bun install)
bun run demo --live-direct   # direct tool-calling loop
```

Optional env vars: `CORTEX_LIVE_EMBED_MODEL`, `CORTEX_LIVE_RERANK_MODEL`,
`CORTEX_LIVE_DECISION_MODEL`. The offline demo never imports the SDK, so
`bun run demo` stays a zero-network, zero-API-key run under one second.

## 6. Files

```
demos/pi-institutional-swarm/
  src/scenario.ts      principals, scope, 17 documents, 18 belief assertions, 12 queries, 8 cases
  src/naive.ts         NaiveFlatMemory (baseline)
  src/baseline-arm.ts  replay of the scenario on the baseline
  src/cortex-arm.ts    CortexEngine + Pi hooks + context assembly + invariants
  src/pi-live.ts       live paths: native Pi SDK + direct OpenAI tool-calling loop
  src/evaluate.ts      judge, metrics, evals/cli.py bridge
  src/report.ts        scoreboard, gates, Markdown/JSON report
  src/run.ts           orchestration (`bun run demo [--live|--live-direct]`)
  test/demo.test.ts    measured-run gates + hermetic direct-loop live tests
  test/native-sdk.test.ts  hermetic native Pi SDK tests (real createAgentSession, SSE endpoint)
  results/             latest-report.{json,md}
```

## 7. Honest comparison and limits

- **Corpus size.** 17 documents is a demo, not a benchmark. It is large enough to
  contain the failure modes (duplicate claims, a contested pair, a poisoned
  document, a retracted source, two replicas) and small enough to read.
- **The judge is deterministic, not a model.** Cases are judged on structure
  (required keys, forbidden keys, standing, integrity, contested flags) rather
  than on free text. A judged-by-model comparison is a separate exercise; the
  statistics library it would need is the same `evals/lib/stats.py`.
- **Ties are reported.** Cortex does not beat the baseline on lexical single-hop
  or the German runbook; both pass. The wins are structural.
- **Latency is in-process.** Recall and hook writes are measured against an
  embedded SQLite file on the same machine — no network, no model call. A live
  `--live` run adds the host's model latency, not this layer's.
- **`--live` needs a model; the SDK is optional at runtime.** `--live` uses the
  native Pi SDK (`@earendil-works/pi-coding-agent`, a devDependency of this demo)
  and otherwise falls back to the direct OpenAI-compatible tool-calling loop;
  `--live-direct` forces that loop. Both need `CORTEX_LIVE_BASE_URL`,
  `CORTEX_LIVE_API_KEY` and `CORTEX_LIVE_MODEL`, and exit non-zero with an
  env-var hint when they are missing. Both loops are covered by tests against
  hermetic OpenAI-compatible mock servers — the native tests drive the real
  `createAgentSession()` through streaming chat completions, including
  record/forget, the compaction summary and the zero-leak check.
- **Python 3 is required** for the statistics (`evals/cli.py` is stdlib-only,
  offline). Everything else is Bun and the embedded engine.

## 8. Reproduce

```bash
bun install
bun run demo
bun test demos/pi-institutional-swarm/test
npx tsc --noEmit -p demos/pi-institutional-swarm/tsconfig.json
python3 evals/cli.py retrieval --input demos/pi-institutional-swarm/results/tmp/retrieval-cortex.json --k 5 --json
python3 evals/cli.py compare --input demos/pi-institutional-swarm/results/tmp/paired-outcomes.json --seed 42 --json
```

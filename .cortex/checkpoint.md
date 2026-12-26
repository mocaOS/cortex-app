# Run checkpoint — Waves 56–88 SEALED & RELEASE-READY (2026-12-26 — LOCAL COMMITS, NOT PUSHED)

- **Status:** COMPLETED & VERIFIED IN LIVE REPOSITORY (`11` clean thematic local commits on `main` above `a0f4b523`; zero pushes, tags, releases, or changelog edits pending user sign-off).
- **Qualification Bundle v3 (`.cortex/runs/w83-88/qualification-v3.json`):** `integrityPassed: true`, `canonicalPromotionEligible: true`, **`12` qualified tracks**, **`0` open tracks**, `3` honestly rejected tracks.
- **Full Workspace Gates (all PASS on `ff328dd3`):**
  - `git diff --check`: `0` warnings
  - `bun run typecheck`: `0` errors
  - `bun run test:ts`: **`9,744` pass / `17` skip / `0` fail** (`735` files, `227,328` assertions)
  - `bun run test:py`: **`897` OK / `0` fail**
  - `bun run test:hermes-onboarding`: **`71/71` OK**
  - `node apps/docs/scripts/validate-docs.mjs`: **`1,030/1,030` PASS** (`36` pages)
  - `node apps/docs/scripts/check-receipt-parity.mjs --strict`: **`395/395` PASS**
  - `scripts/release/p71-license-audit.ts --json`: `ok: true`
  - MCP contract: **`8` canonical tools**, zero `packages/cli` imports in `packages/mcp/src/`
- **Waves 83–87 Measured Highlights (`.cortex/runs/w83-88/` & `.cortex/runs/w73-82-2612/track-b/`):**
  - **Wave 83 (`6d357714`):** Imperative work-order recall + sentence-initial near-homonym fix -> live 37-world action oracle jumped **`81.08% (30/37)` -> `97.30% (36/37)`** (`+81.08 pp` vs all 3 baselines, `Holm p < 1e-6`, `0` regressions on LongMemEval-ORACLE `0.943972`, LongMemEval-S `13/30`, `abstention-bench` `1.0 / 1.0 / 0.0`).
  - **Wave 84 (`8e0c989a`):** Opt-in lossless sufficiency verifier & preference router (`p84-sufficiency-verifier.ts`) -> blind 130q LongMemEval-S achieved **`27/30 (90.0%)` `_abs`** (`28/30` at `conf >= 0.70`) with **`0.333 pp` SR@5 loss** (`0/95` false abstains on full-support answerables) + **`102/102`** on `p76-sufficiency-eval` matched-negative controls.
  - **Wave 85 (`6860043e`):** Lazy startup, compact typed-array `MemoryFtsIndex`, slab vectors & zero-closure visibility prototypes -> **60k/160k (`8` scopes):** open `704 -> 6.3 ms`, cold `43,000 -> 1,121 ms` (`38×` faster), single-scope RSS `9,317 -> 389 MB` (`23×` lower), all-8-scope RSS `1,605–1,696 MB` (`heap 631 MB`), warm `p95 = 171–178 ms`, stability `1.04–1.06`, `0` read writes, `8/8` churn & restore parity, `p82-resilience-audit: valid`; **100k/250k (`16` scopes) stretch:** open `7.1 ms`, cold `1,131 ms`, warm `p95 = 259–262 ms`, stability `1.0127`, RSS `1,433–1,554 MB` (`heap 525 MB`), `p82-resilience-audit: valid`.
  - **Wave 86 (`968c6ad2`):** Opt-in offline hybrid ONNX RRF reranker (`p86-hybrid-rerank.ts`: `rrf50` Apache-2.0 & `tri_rrf`, `allowRemoteModels = false`, deadline fallback) backed by 2,029 BEIR queries (`SciFact 0.7439`, `NFCorpus 0.3661`, `ArguAna 0.3634`).
  - **Wave 87 (`ff328dd3`):** `SKILL.md` First-Tool Routing Table -> **150 blind live skill-discovery trials hit `100.00% (75/75)` strict exact-tool match**, `0%` false negatives, `100%` valid args, `0` unauthorized writes, `gatePassed: true`; **24 brand-new unseen holdout worlds × 3 trials (`144` episodes, zero holdout tuning):** `cortex_default` **`pass^3 = 83.33% (20/24)`** vs `native_markdown_memory` `16.67% (4/24)` full oracle (`+66.67 pp`, `Holm p = 0.000031`, `p82-agent-utility-audit: valid`).

---

# Run checkpoint — w63-72-2512 (COMPLETED — WAVES 63–72 — LOCAL ONLY)

- **Status:** COMPLETED & VERIFIED IN LIVE REPOSITORY (local uncommitted working tree; `HEAD` untouched at `a0f4b523ce91`; no commit, push, release, deployment, or changelog edit).
- **All 10 Wave Seals Verified:** `seal63` .. `seal72` (`methods72` PASS, `integrity72` PASS, `0` blocking findings, `0` repo hygiene hits).
- **All 9/9 Full Live Workspace Gates PASS:**
  - `git diff --check`: 0 warnings
  - `bun run typecheck`: 0 errors
  - `bun run test:ts`: **7,948 pass / 17 skip / 0 fail** (483 files, 198,872 assertions)
  - `bun run test:py`: **353 pass / 0 fail**
  - `bun run test:e2e`: **172 pass / 0 fail** (12 files, 5,286 assertions)
  - `scripts/release/quickstart-smoke.ts --require`: PASS
  - `scripts/release/pack-and-smoke.ts`: PASS (5 tarballs with `LICENSE` + third-party MIT notices)
  - `scripts/release/p71-license-audit.ts --json`: PASS (`0` findings)
  - `node apps/docs/scripts/validate-docs.mjs` (+ `validate-docs.test.mjs`): PASS (`1,028` checks, `36` pages, `0` failures)
- **Local results (`scorecard.json`):** 14/14 receipt integrity checks passed. Numeric qualification is **open**; see the verifier rerun below.
  - Live zero-key ONNX Standard Ladder (`280q`): **`A 86.04 < B 89.38 < C 93.57`** all-7 (**`83.26 < 88.05 < 93.98`** 5-core; `p50 61.1 / 65.0 / 106.1 ms`; `multihop_hidden_bridge 35/40`, 4-hop `13/16`, `musique_2wiki 0.966`)
  - Full BEIR SciFact (`300q` / `5,183` docs): **`0.7270`** vs BM25 `0.6617` vs B0 `0.5912` (`+13.58 pp`, below the `0.740` floor)
  - Full BEIR NFCorpus (`323q` / `3,633` docs): **`0.3550`** vs BM25 `0.3069` vs B0 `0.3028` (`+5.22 pp`)
  - Full BEIR ArguAna (`1,406q` / `8,674` docs, post-fix development result, not a blind holdout): **`0.4353`** vs stemmed BM25 `0.4114` (nominal CI95 `[+0.0085, +0.0387]`, `R@100 0.9630`)
  - Full LongMemEval-S (earlier tree `eb36809d`, 470 answerable + 30 abstention; no generative reader): **`SR@5 0.9786`, `ALL-gold@5 446/470 (0.9489)`, `ANY-gold@5 0.9957`, `nDCG@10 0.9450`, `_abs 13/30`**
  - 12-slice authored multilingual tokenizer diagnostic: **`1.0000`** (36 queries; not full engine recall)
  - Held-Out 96q Abstention (all 3 operating points): **`63/63` strict-empty, `0/13` false abstentions, `0/19` hard negatives, `0` leaks**, structured `clarificationNeeded`
  - Entity resolution: **`36/36`** true merges, `0` false merges. Separate 12-task graph simulation passed; production graph lift is unmeasured.
  - Decision-Cost: **`120/120` integrity pass**, separated warm-hit vs build-miss latencies, `usd: null / unmeasured`
  - 10k/25k `ops-scale-small` (one run, 24 warm queries): **`ok: true`, warm `p50 167.9 ms / p95 222.0 ms`, `concurrentWriters: true (0 lost)`, `backupRestore.recallParity: true`, `0` leaks**
  - MCP & Doctor: **`8` canonical tools (`55,088 B` standard / `29,789 B` compact)**, `cortex doctor --disposable --offline` PASS

## Qualification review (local, 2026-12-25)

`verify-qualification.ts <bundle> --json` exits 0 for both stored bundles,
with `qualified: false`. Adding `--thresholds` exits 1 on both when checked
with the current verifier. The later bundle has 22 missing-metric findings,
four invalid paired arrays and a shared split-hash finding; the eight metrics
it could check passed. No paired bounds were checked. Preserve the original
receipts; use per-query raw results, track-specific splits, matched B0/B1 and
candidate runs, and separately disclose missed targets on the next comparison.
See `.cortex/runs/skill-ux-2512/{integrity,thresholds}-{62,72}.json`.

## Follow-up — agent skill UX (local, 2026-12-25)

See `.cortex/runs/skill-ux-2512/slice.md` for the portal changes, smoke
rehearsals, gate results and Hermes mock repair. Root + daily skill payload
69,588 → 19,020 bytes. A verified belief quote can be absent on recall even
when its evidence ID and source text survive; the skill checks source text
before quoting. The original 9/10 and corrected 10/10 mock results are retained.

## Active run — w73-82-2612 (Waves 73–82 — LOCAL UNCOMMITTED)

- **Approved:** Explicit user start (`"lets go"`, 2026-12-26) + explicit continuous-execution mandate across compaction cycles (`"Mach so lange weiter, auch über Compaction-Zyklen herüber hinaus, bis alle Waves abgeschlossen sind."`) for local-only execution of [Spec 26](../docs/v2/26-CORRECTION-AWARE-AGENTS-AND-VERIFIABLE-RETRIEVAL.md) and [Plan](../plans/2026-12-26-correction-aware-agents.md).
- **Run Ledger:** `.cortex/runs/w73-82-2612/checkpoint.md`, `run.json`, `events.jsonl`, `queue.json`, `briefs/`.
- **Stage:** **COMPLETED (LOCAL UNCOMMITTED)** — **10/10 waves sealed (`seal73`..`seal82`, `398/398` graph nodes `succeeded`, `peak = 32`, `active = 0`)**, dual final reviews **`methods82`#2 PASS + `integrity82`#2 PASS**, all 377 cumulative files integrated uncommitted into `/home/ubuntu/coding/cortex-app` (`HEAD` unchanged at `a0f4b523ce91`, `CHANGELOG.md` and `apps/docs/pages/changelog.mdx` untouched), all workspace gates green (`typecheck`, `test:ts` `9,728 pass / 17 skip / 0 fail` across 730 files, `test:py` OK, `test:hermes-onboarding` `71/71`, `validate-docs` `1,030/1,030`, `check-receipt-parity --strict` `395/395`, live MCP standalone+daemon `quotePreserved: true`).

## Next action

Awaiting user review of the local uncommitted Waves 73–82 workspace and `.cortex/runs/w73-82-2612/handoff.json`. Do not commit, push, tag, release, or edit `CHANGELOG.md` / `apps/docs/pages/changelog.mdx` without explicit user instruction.

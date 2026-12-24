# Wave 55 §8 — Local Replay Checklist (sealed Wave 54 + p55-study)

**Status:** local deterministic replay performed in sanitized environments; all human, assistive-technology and external gates remain `unmeasured`.

- **Assigned parent tree:** `2424b875a75a032335e465ea228a38b2413d71fc` (sealed Wave 54 product + predeclared `p55-study` artifacts; Wave 54 receipt tree `6ab703dda7e2c213d276948400db5b0611d858d7`).
- **Allowed claim:** `local deterministic replay only; human, assistive-technology, and external qualifications remain unmeasured`
- **WCAG boundary:** no WCAG 2.2 AA conformance claim is made; automated DOM simulation alone does not confer conformance.
- **Human boundary:** no participant recruitment, participant timing, human rating, live NVDA/VoiceOver/JAWS run, 200% zoom, reduced-motion or independent external replication is claimed.

## Clean environment convention

All local replay commands were run from the repository root with a sanitized environment and fresh empty `HOME` and `TMPDIR` directories:

```
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts init --json
```

- No `CORTEX_*`, API key, token, proxy or provider credential is present.
- `unshare -n` failed with `Operation not permitted` on this VM, so zero external network is enforced by the sanitized environment and local-only commands/loopback HTTP, not kernel network-namespace isolation.
- Observed setup: measured replay root `/home/ubuntu/.local/state/agent-orchestration/w51-2150/a30/home/tmp/replay-a30`; setup below is the reproducible equivalent in `/tmp/opencode`:

```
R=/tmp/opencode/a30-replay
mkdir -p "$R/home" "$R/tmp"
```

## Installation checklist

- [x] **Initialization (W51).** `cortex init --json` exit 0 in 138.5 ms; wrote `$HOME/.cortex/identity.json` (432 B), `$HOME/.cortex/cortex.db` (892,928 B) and `scope:private`, with `dataDir`/`dbPath` under the fresh `HOME`; host `/home/ubuntu/.cortex` stayed absent and no `CORTEX_*` env var was used.
- [x] **Fresh-HOME isolation (W51).** A second fresh `HOME` initialized in 136.0 ms and recalled the first store's query as `nothing_known` (0 items, empty `fencedContext`), confirming no cross-HOME leak.
- [x] **Record (W51).** Two immutable evidence records succeeded (122.0 ms and 116.8 ms) for the Main Hall 4-hour quote and the 24-hour projector quote.
- [x] **Positive cited recall (W51).** Query `How long can the Trailhead project reserve the Main Hall workshop?` returned exit 0 in 181.7 ms, `status: ok`, 2 items, `stats.abstained: false`, and `fencedContext` containing the exact 4-hour quote and content hash.
- [x] **Honest unrelated recall (W51).** `What is the capital of France?` (171.1 ms) and `Who won the 1998 World Cup?` (175.9 ms) both returned exit 0, `status: nothing_known`, `items: []`, `fencedContext: ""`; `How long can the Kiln bench reserve the workshop?` (180.6 ms) returned `nothing_known`, 0 items, `abstentionReason: missing_entity_anchor` with no unrelated leak.
- [x] **W52 opt-in resolution (real `CortexEngine` + CLI).** Fresh SQLite replay across all required states with zero resolution-read writes; see table.
- [x] **W52 real engine suite.** `bun --no-env-file test packages/core/test/a12-resolution-engine.test.ts` passed 14 tests, 752 expectations in 1.312 s.
- [x] **W53 showcase EN/DE.** `cortex showcase --workshop --lang en --json --cleanup` (243.8 ms) and `--lang de --json --cleanup` (249.4 ms) both exited 0, `passed: true`, 15 walkthrough events in frozen order, `providerCallsDefault: 0`, `liveProviderCalls: 0`, `cleanup.removed: true`, cleaned `TMPDIR` empty, and `verify.audit.ok: true` (38 entries). Conclusions were 4 hours (Trailhead), 2 hours (Kiln), 3 hours (first read with repair paused) and independent 24 hours in both locales; handbook quote `The standard workshop reservation allowance is 2 hours.` and projector quote `A project may borrow the projector for up to 24 hours.` stayed verbatim while event labels were translated in German.
- [x] **W53 Inspector HTML and idle boot.** EN `/ui?locale=en` 200 with 716,285 bytes (23.17 ms); DE `/ui?locale=de` 200 with 716,846 bytes (14.44 ms), both under the 786,432-byte budget; required DOM ids and localized labels present. Idle DOM boot made exactly 3 GET requests: `/health`, `/v1/scopes`, bounded `/v1/graph/core?scope=scope%3Aa30-inspector&limit=100&connectedOnly=true` (all 200; total 2,622 EN / 2,623 DE response bytes; 0 writes: audit 2→2 and `totalWrites` 59→59; no errors).
- [x] **W53/A19 suites.** `evals/e2e/test/w53-workshop-e2e.test.ts` and `apps/inspector/test/a19-workshop-dom.test.ts` passed 14 tests, 948 expectations in 3.31 s.
- [x] **W54 suites.** `evals/e2e/test/w54-real-continuity-e2e.test.ts` passed 14 tests, 820 expectations in 3.56 s.
- [x] **Strict typecheck.** `bun --no-env-file run typecheck` exited 0 in 15.565 s.

### W52 observed resolution results

| Case | Scenario / invocation | Observed state and conclusion | Writes | Measured |
| --- | --- | --- | --- | --- |
| `supported` | `grant-alpha-inside-window` | `supported`, `authorized_grant`, 4 `hours`, 2 basis quotes, `validateResolution` issues `[]` | 0 (audit 10→10) | 10.17 ms |
| `partial` | `forgotten-sole-approval` | `partial`, `missing_support`, no conclusion, missing `approval,coverage,decision`, 2 basis quotes | 0 (audit 11→11) | 4.97 ms |
| `contested` | `conflicting-grants` | `contested`, `conflict`, no conclusion, 2 alternatives | 0 (audit 13→13) | 3.70 ms |
| `unknown` | `no-visible-material` | `unknown`, `missing_support`, `status: nothing_known`, 0 items | 0 (audit 3→3) | 0.81 ms |
| `scope_forbidden` | explicit `scope:b` and `scope:missing` | `CortexError` code `scope_forbidden`, message `scope_forbidden: scope is forbidden`, details `null`, scope id not leaked | 0 | 0.15 ms / 0.06 ms |
| omitted resolution | ordinary recall twice, then resolution read | `status: ok`, 5 items, no `resolution`/`resolutionSubject`/`resolutionTelemetry` keys, repeat comparable output equal; later resolution read `supported` 4 `hours` | 0 (audit 10→10) | 86.61 ms |
| CLI supported | seeded separate scopes, `--resolve-subject project:alpha --resolve-setting workshop-reservation` | exit 0, `status: ok`, `supported`, `authorized_grant`, 4 `hours` | — | 137.2 ms |
| CLI ordinary | same invocation without resolution flags | exit 0, `status: ok`, no resolution keys | — | 201.3 ms |
| CLI forbidden | `--scope scope:missing` / `--scope scope:private` | exit 1, `code: scope_forbidden`, `error: scope is forbidden` | — | 112.2 ms / 115.5 ms |
| CLI beta nuance | `--scope scope:beta-register` | exit 0, `nothing_known`, resolution `unknown` / `incomplete_coverage` (known register, no policy in that scope) | — | 120.9 ms |

Reproduction commands:

```
bun --no-env-file test packages/core/test/a12-resolution-engine.test.ts
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts init --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts record "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday." --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts recall "How long can the Trailhead project reserve the Main Hall workshop?" --k 5 --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts recall "What is the capital of France?" --k 5 --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts showcase --workshop --lang en --json --cleanup
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts showcase --workshop --lang de --json --cleanup
bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts apps/inspector/test/a19-workshop-dom.test.ts
```

## Restore / Reopen checklist

- [x] **Paused-repair first read and SQLite reopen (W53).** `3h live, stale 4h withheld as stale_pending_repair, independent 24h preserved; survives reopen` passed (121.53 ms): live resolution 3 hours, stale 4-hour guidance withheld, independent 24-hour projector section preserved, 0 writes, and same result after closing/reopening SQLite with repair paused.
- [x] **Offline peer to signed reconnect receipt (W53).** `offline peer appears only in unknownOfflineCopies; signed DeletionReceipt moves it to acknowledgedCopies` passed (29.44 ms), keeping `remoteErasureClaimed: false` and `localCertificateScope: local_store_only`.
- [x] **Scope switch and late reply (W53, EN and DE).** Stale rows clear on scope/auth change and superseded late replies are discarded; both locale tests passed (279.40 ms EN / 277.16 ms DE).
- [x] **Bidirectional continuity, crash retry, resume zero writes, erasure tombstone (W54).** All 14 real loopback tests passed:
  - `delivery, crash-retry, payload/recipient conflicts, ack and feedback` `pi->hermes` 436.17 ms and `hermes->pi` 540.01 ms;
  - `revoked grant, correction, erase tombstone and shared warnings` 261.95 ms / 106.90 ms;
  - `34 checkpoints -> 32 bounded revalidation and stale cursor` 195.94 ms / 126.63 ms;
  - `resume and capabilities are strictly read-only on SQLite` 101.13 ms / 102.19 ms;
  - `real Pi extension compacts over real HTTP transport and persists signed checkpoint` 177.41 ms;
  - `capture default off and signed capture scrub` 268.90 ms / 495.79 ms;
  - `legacy daemon 404 and schema mismatch are typed unsupported for real Pi and Hermes clients` 254.80 ms;
  - `pre-W54 migration and post-W54 rollback SQLite rehearsal` 87.10 ms (additive continuity tables leave W50–W53 read paths intact: `recall`, `listEvidence`, `listBeliefs`, `listAuditEntries`, `verifyAuditChain`);
  - `archive-preview CLI replay, omissions and preview-only --apply` 309.09 ms.
- [x] **Archive preview direct replay (W54).** Two consecutive `cortex archive-preview <dir> --json` runs (113.5 ms each, exit 0) produced byte-identical stdout and left the archive snapshot unchanged (0 writes), with `previewOnly: true`, `dryRun: true`, `ok: true`, 8 listed omissions across kinds `credential`, `directive`, `external_approval`, `webhook`, and no leaked directive/webhook/credential/approval strings. `cortex archive-preview --apply <dir> --json` exited 1 (99.3 ms) with `success: false`, `previewOnly: true`, `apply.requested: true`, `apply.allowed: false`, `apply.applied: false`, `apply.status: pending`, and missing proofs `staging, replay, provenance, rollback`; archive still unchanged.

Reproduction commands:

```
bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts
bun --no-env-file test evals/e2e/test/w54-real-continuity-e2e.test.ts
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts archive-preview "$R/archive" --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts archive-preview "$R/archive" --json
env -i PATH=/home/ubuntu/.local/bin:/usr/local/bin:/usr/bin:/bin HOME="$R/home" TMPDIR="$R/tmp" LANG=C.UTF-8 TZ=UTC NO_COLOR=1 bun --no-env-file packages/cli/src/bin.ts archive-preview --apply "$R/archive" --json
```

## Accessibility checklist (automated vs pending manual AT)

### Automated local checks (real daemon + zero-dependency DOM shim; no live browser)

- [x] **Locale markup and literal values.** EN and DE `/ui` return `<html lang="en">` / `<html lang="de">`, localized labels (`Relationships`/`Correct`/`Cancel` vs `Beziehungen`/`Korrigieren`/`Abbrechen`), and preserve literal quotes and units (`2 hours`, `4 hours`, `3 hours`, `24 hours`) in both locales.
- [x] **HTML byte budget.** EN 716,285 bytes; DE 716,846 bytes; both below 786,432 bytes.
- [x] **Idle boot budget.** 3 requests (at or below 6): `GET /health`, `GET /v1/scopes`, `GET /v1/graph/core?scope=...&limit=100&connectedOnly=true`; 0 writes, 0 jobs, 0 provider calls.
- [x] **Keyboard-only DOM simulation (EN + DE).** Row beyond first via `ArrowDown`/`ArrowUp`/`Home`/`End`/`Enter`, exact quote inspection, preview open/cancel/Escape with focus restoration, authorized confirm once plus second-submit 409, stale 409 and unauthorized 403 zero writes, scope/auth clear and late-reply discard, five mutation kinds with distinct localized confirmation copy.
- [x] **Suite evidence.** `evals/e2e/test/w53-workshop-e2e.test.ts` + `apps/inspector/test/a19-workshop-dom.test.ts`: 14 pass, 0 fail, 948 expectations in 3.31 s.
- [ ] **Manual assistive-technology and browser checks:** pending and `unmeasured` (no live browser, screen reader, zoom or human pass is claimed).

| Unmeasured gate | Required evidence still absent | Status |
| --- | --- | --- |
| `participantStudy` | 20 new human participants (10 en, 10 de); at least 18 of 20 complete cited recall within 300 s and correction within 600 s from a clean start | `unmeasured` |
| `nvda` | Live NVDA review of CT-1..CT-4 in en and de with browser/version and transcript | `unmeasured` |
| `voiceOver` | Live VoiceOver review of CT-1..CT-4 in en and de with browser/OS/version and transcript | `unmeasured` |
| `zoom200` | Real browser 200% zoom reflow and control visibility in en and de | `unmeasured` |
| `reducedMotion` | Real browser `prefers-reduced-motion: reduce` check in en and de | `unmeasured` |
| `wcag22AA` | Manual WCAG 2.2 AA review; automated checks alone do not suffice | `unmeasured` |
| `independentExternalReplication` | Genuinely independent external operator clean-environment replication | `unmeasured` |
| `archiveApply` | Verified staging, replay, provenance and rollback apply executor; current `--apply` is refused/pending | `unmeasured` |

All 8 status cells in `accessible-input-matrix.csv` (`keyboard`, `nvda`, `voiceover`, `zoom-200`, `reduced-motion`, `locale-en`, `locale-de`, `cross-language`) remain blank, so the matrix is `unmeasured` as a whole.

## Field-Study Readiness checklist

- [x] **Predeclared protocol.** `protocol.json` is `cortex/access-study@1`, study `p55-study`, status `predeclared`, scenario `study-workshop-01` (family `workshop`, scripted data only), 20 new participants (10 en, 10 de), tasks `study-t1-cited-recall` (300 s) and `study-t2-correction` (600 s), threshold 18 of 20, WCAG 2.2 AA manual review required, `automatedChecksAloneSuffice: false`, `crossLanguageSeparate: true`, `countTimeoutsAndAbandoned: true`.
- [x] **Empty participant outcomes.** `protocol.json` has `outcomes: []`, `recruitmentStarted: false`, `liveTrialsConducted: false`; `timing-sheet.csv` has 20 rows (`P01`–`P20`, 10 en / 10 de) with every outcome cell blank; `accessible-input-matrix.csv` has 8 rows with every status cell blank.
- [x] **Renderer and study tests.** `render.ts --check` exited 0 (`ok access-protocol.md`, `ok timing-sheet.csv`, `ok accessible-input-matrix.csv`); `bun --no-env-file test evals/decision-support/study/test` passed 18 tests, 143 expectations in 16.00 ms.
- [x] **Replay guard test.** `test/replay-checklist.test.ts` verifies artifacts stay empty/`unmeasured`, this checklist makes no conformance/human/AT/external claim, and all referenced commands are local verified commands.
- [ ] **Recruitment and live trials not started.** No human timing, rating, completion or AT result exists yet; all eight gates above remain `unmeasured` and missing evidence never becomes `pass`.

Reproduction commands:

```
bun --no-env-file run evals/decision-support/study/render.ts --check
bun --no-env-file test evals/decision-support/study/test
bun --no-env-file test packages/core/test/a12-resolution-engine.test.ts
bun --no-env-file test evals/e2e/test/w53-workshop-e2e.test.ts evals/e2e/test/w54-real-continuity-e2e.test.ts apps/inspector/test/a19-workshop-dom.test.ts
bun --no-env-file run typecheck
git diff --check 2424b875a75a032335e465ea228a38b2413d71fc
```

## Observed barriers and limits

| Barrier / limit | Observed evidence | Consequence for claims |
| --- | --- | --- |
| No live browser installed | `chromium`, `chromium-browser`, `google-chrome`, `google-chrome-stable`, `firefox`, `playwright` all absent; `playwright` not resolvable from `node_modules` | Inspector replay is DOM-shim over real loopback daemon + inline bundle; no real layout, paint, zoom, focus-ring or forced-colors observation |
| No live screen reader | Linux VM has no NVDA, JAWS or VoiceOver; matrix rows `nvda` and `voiceover` blank | Live AT gates stay `unmeasured` |
| Hermes v1.0.7 runtime absent | `python3 -m unittest discover -s packages/adapters/hermes/tests -p 'test_hermes_v107_runtime.py' -v`: 11 tests, 6 skipped with `Hermes v1.0.7 runtime not importable in this interpreter (ModuleNotFoundError: No module named 'plugins')` | W54 real loopback E2E exercised the stdlib Python Hermes client subprocess (`w54-hermes-driver.py` + `packages/adapters/hermes/client.py`), not the external Hermes runtime |
| Archive onboarding preview-only | `archive-preview --apply` exit 1, `previewOnly: true`, `apply.status: pending`, missing `staging,replay,provenance,rollback` | No archive apply claim; `archiveApply` stays `unmeasured` |
| No human participants | `outcomes: []`, 20 blank timing rows, 8 blank matrix statuses, recruitment/trials false | All human timing, usability, WCAG 2.2 AA and completion claims stay `unmeasured` |
| Kernel network isolation unavailable | `unshare -n` returned `Operation not permitted` | Zero external network rests on sanitized `env -i`, credential-free local commands and 127.0.0.1 loopback tests rather than a network namespace |
| Fresh HOME runtime cache | After bun CLI runs, fresh `HOME` contained `.bun` runtime cache alongside `.cortex`; no package install and no `CORTEX_*` env | `$HOME/.cortex` isolation verified; fresh HOME is not literally single-directory after execution |
| W53 test temp root | `w53-workshop-e2e.test.ts` uses fixed `/tmp/opencode` for fixture temp dirs (cleaned in `afterEach`); W54 tests follow `TMPDIR` | Minor isolation note for replay logs; no residual test dirs observed |
| Randomized showcase artifacts | Workshop temp dir names and Ed25519 key ids differ across runs | Logical values, quotes, event order and cleanup verified; byte-identical showcase output not claimed |
| CLI beta scope nuance | `--scope scope:beta-register` with resolution returned `nothing_known` + `unknown/incomplete_coverage`, while `scope:missing`/`scope:private` and engine `scope:b` returned `scope_forbidden` | Honest typed distinction between configured-register scope without policy and forbidden/unconfigured scope |

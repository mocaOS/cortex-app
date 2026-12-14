# Vibecoded team wiki — an ADR tracker built *around* Cortex

A runnable engineering **Architecture Decision Record** app in roughly 400 lines
of TypeScript. It has no database, no auth layer and no search engine: every
write, recall, standing change, cascade and audit check goes through
`@mocaos/cortex-client`.

```bash
bun run demos/vibecoded-team-wiki/src/run.ts
bun test demos/vibecoded-team-wiki/test
npx tsc --noEmit -p demos/vibecoded-team-wiki/tsconfig.json
```

The demo is hermetic: an in-memory SQLite engine, `identityPath: false`, no
network, no API key, no fixture database. One run takes milliseconds.

## The 5-minute prompt

This is the prompt you would hand Pi, Claude Code or OpenCode. The only required
reading is the vibecode skill that ships with Cortex:

```text
Read apps/skills-portal/public/vibecode/SKILL.md first.

Build an engineering ADR & team knowledge tracker at demos/vibecoded-team-wiki.
Use ONLY @mocaos/cortex-client (createLocalCortex). No custom database, no
custom auth/audit code, no custom search code, no direct SQLite reads.

Create a team scope with minDistinctPrincipals: 2 and minDistinctEvidenceRoots: 2.
Domain API in src/adr-tracker.ts:
- proposeADR({ adrNumber, title, rationale, author, sourceUri })
  -> record signed Evidence, then assert a `procedure` belief with the exact
     rationale as a verbatim quote and the evidence id in derivedFrom.
- corroborateADR({ adrId, reviewer, note })
  -> record the reviewer's own evidence and assert a same-content corroboration.
     A second human owner promotes proposed -> accepted. Agents with the same
     ownerPrincipalId must stay proposed (Sybil rule).
- supersedeADR({ oldAdrKey, newAdrNumber, title, rationale, author })
  -> same claim key, operation "supersede", later validAt. Old version remains
     queryable with asOf; active recall shows only the new decision.
- retractADR({ evidenceId, reason, actor })
  -> cortex.forget(evidenceId). The ADR belief and any derived executive summary
     must retract in the same cascade.
- askTeamMemory(question, asOf?)
  -> cortex.recall with citations, standing and contested alternatives.
     Return status "nothing_known" rather than filler when unsupported.
- renderMarkdownBrief()
  -> build the decision log from live recall plus cortex.verifyAudit(); show an
     offline Ed25519 audit badge.

Also ship src/run.ts (prints the whole workflow), README.md with this prompt,
and test/adr.test.ts covering every workflow with bun test. Run the demo, tests
and tsc before you stop. Do not add an app host.
```

That prompt works because the SDK surface is small: `record`, `assert`,
`recall`, `forget`, `graph`, `verifyAudit`, `createScope`, `registerPrincipal`.
Everything else is ordinary application code.

## What the app proves

| Workflow | Cortex call | What the demo shows |
| --- | --- | --- |
| `proposeADR` | `record` + `assert` | signed evidence, a `procedure` belief, a verbatim quote and an exact citation |
| `corroborateADR` | `assert({ operation: "corroborate" })` | a second human principal promotes `proposed → accepted` |
| Sybil agents | same | two agents under the author's owner id stay `proposed` — two agent keys are still one owner |
| `supersedeADR` | `assert({ operation: "supersede", validAt })` | same claim key, active view updated, old version returns with `asOf` |
| `retractADR` | `forget({ evidenceId })` | evidence retracted, ADR and its executive summary cascade immediately, a `rebuild_summary` work order is queued |
| `askTeamMemory` | `recall` | evidence-first results with citations, standing and contested alternatives; honest `nothing_known` on an unknown topic |
| `renderMarkdownBrief` | `recall` + `verifyAudit` + `graph` | a human-readable decision log with a valid offline Ed25519 audit badge |

The team scope is deliberately strict:

```ts
kind: "team", minDistinctPrincipals: 2, minDistinctEvidenceRoots: 2
```

So a single author (and any number of their agents) cannot accept a decision
alone. One independent owner can. That is the whole governance model, enforced
by Cortex rather than by app code.

`askTeamMemory` applies one application-level honesty rule on top of recall:
answers require either a lexical match or a strong dense hit. Otherwise it
returns `nothing_known` instead of letting a weak graph walk fill the panel with
prose. That policy is nine lines in `src/adr-tracker.ts`, not a search engine.

## Files

| File | Purpose |
| --- | --- |
| `src/adr-tracker.ts` | domain API + team/scope setup; all persistence is Cortex |
| `src/run.ts` | the five-minute scenario, printed end to end |
| `test/adr.test.ts` | 8 hermetic `bun test` cases, one per workflow + quote verification |
| `package.json` | `@mocaos/demo-vibecoded-adr`, private, workspace deps |
| `tsconfig.json` | strict TS, maps the two workspace packages |

No database file, no migrations, no auth middleware, no vector store, no token
counter. If you delete the app, the record stays in Cortex and any other client
can read it.

## What the demo prints

1. ADR-0001 is proposed by Ada with one GitHub source: `proposed`.
2. Two Ada-owned agents review the same PR: still `proposed` (Sybil rule).
3. Grace, an independent human, corroborates: `accepted`, now with three cited
   evidence roots.
4. ADR-0002 (Argo CD) is superseded by ADR-0003 (Flux CD): the current answer
   shows Flux, `asOf` the old valid-time shows Argo with `superseded` standing.
5. ADR-0004 (billing cron) is proposed with an executive summary, then its source
   evidence is retracted: 1 evidence row and 2 beliefs (ADR + summary) go away.
6. `"quantum compiler budget"` returns `nothing_known` with zero items.
7. The Markdown brief renders two active decisions, the superseded history, the
   graph counts and `Audit: VALID — 19 Ed25519 audit entries verified offline`.

## Why this is not an app host

Cortex stores accountable knowledge; it does not run your UI. This app is a
normal TypeScript package: its own process, its own lifecycle, its own deploy
target. Swap `createLocalCortex()` for `new CortexHttpClient({ baseUrl, apiKey })`
and the exact same domain API runs against a team hub. A browser front end would
get a read-only key and proxy writes through its server — never a write key in
the client.

That is the product bet: build the app you actually want, around one shared
record, in an afternoon. No registry, no sandbox, no capability manifest.

## Design tokens

If you put a UI on this tracker, use the Cortex palette from the skill: `#0a0a0a`
background, `#fafafa` foreground, `#E88E38` as the primary accent, `#FAC56D` as the
secondary highlight, sharp corners, thin borders, no shadows. Citation chips and standing
badges are mandatory:
`proposed` dashed, `accepted` filled, `contested` split, `superseded` struck
through. A confident paragraph with no citation is the anti-pattern.

---
name: collections
version: "2.0.0"
description: Use this skill when designing or operating Cortex v2 scopes — private, team, and org boundaries, Sybil-resistant acceptance policies based on distinct principals and evidence roots, promotion, quotas, and scope-aware retrieval.
category: core
status: active
license: Apache-2.0
---

# Scopes and Acceptance Policies

v1 called them collections: folders of documents that scoped a graph. v2 calls them
**scopes**: the one boundary concept, carrying not only retrieval isolation but an
acceptance policy — the rule that decides when a belief is good enough to rely on.

Organize repositories, projects and domains **one per scope** — `scope:repo-auth`,
`scope:repo-billing`, `scope:team-platform`, `scope:private` — so each unit keeps its own
acceptance policy, tombstone ledger, audit chain, deletion cascade and API-key grant. Reads
then span the whole brain by default; you narrow them only when you mean to.

```bash
cortex scopes list
cortex scopes get scope:repo-auth
cortex scopes create scope:repo-auth --kind team --min-principals 2 --min-evidence-roots 2
```

## What you probably got wrong

1. **Scopes are not folders.** A write targets exactly one scope, and two scopes never share
   beliefs, acceptance policy, tombstones or graph edges. A **read** searches every scope the
   key can reach by default (full Cortex); narrow it with one `scope_id` or a `scope_ids`
   subset. Entity names can repeat across scopes without merging.
2. **A document can produce evidence in one scope only.** Cross-scope derivation is
   rejected (`derivation_scope_mismatch`). To promote knowledge, re-derive it in the
   target scope.
3. **`private` auto-accepts, `team` and `org` do not.** `private` is for a single
   principal's own work. `team` needs independent corroboration. `org` needs an
   off-agent human or curator approval.
4. **Distinct principals are counted by owner, not by agent.** Five agents under one
   human are one principal. This is the Sybil defence; do not try to satisfy a policy by
   spawning agents.
5. **Distinct evidence roots beat duplicate uploads.** Re-ingesting the same source three
   times is one evidence root, not three corroborations.
6. **Promotion is a write, not a move.** The private original stays; the team scope gets
   its own belief with its own evidence.

## The three scope kinds

| Kind | Created by | Default policy | Use |
|---|---|---|---|
| `private` | Auto-created per principal | Auto-accept, single principal | Scratchpad, personal migration, drafts |
| `team` | Explicit | `minDistinctPrincipals ≥ 2` **or** `minDistinctEvidenceRoots ≥ 2` | Shared project truth |
| `org` | Explicit, curator-owned | `requireHumanApproval: true` + threshold | Claims the whole organisation relies on |

### Policy fields

```json
{
  "id": "scope_team_platform",
  "name": "team_platform",
  "kind": "team",
  "minDistinctPrincipals": 2,
  "minDistinctEvidenceRoots": 2,
  "requireHumanApproval": false,
  "allowedModels": ["qwen-4-35b-a3b", "claude-code"],
  "allowedEndpoints": ["local", "hub"]
}
```

- `minDistinctPrincipals` — unique owners (`ownerPrincipalId ?? principalId`).
- `minDistinctEvidenceRoots` — unique content roots; the same source re-uploaded counts
  once.
- `requireHumanApproval` — off-agent human/curator must approve, bound to the payload
  hash. Agent cannot self-approve.
- `allowedModels` / `allowedEndpoints` — optional builder provenance restriction. A claim
  produced by a model the policy does not trust stays `proposed`.

## How standing is computed

| Situation | Result |
|---|---|
| `private` scope, no conflict | `accepted` |
| `team`, one principal, one root | `proposed` |
| `team`, ≥ 2 distinct principals or ≥ 2 evidence roots | `corroborated`, then `accepted` when the policy threshold is met |
| `org`, thresholds met, no human approval | `corroborated` (ceiling) |
| `org`, curator approves the payload hash | `accepted` |
| Conflicting active claim, same `claim_key` | `contested` on both (unless a valid `supersede`) |
| Later `valid_at` supersede by an authorized principal | old → `superseded` |

Notes:

- **`corroborated` is not `accepted`.** Treat it as working truth and say so.
- **`contested` preserves dissent.** Both beliefs remain retrievable; do not filter one
  away by default.
- **Integrity can only stay equal or go down.** A summary of `untrusted_external` evidence
  is at best `untrusted_external`.
- **Supersession needs time.** A later `valid_at` plus authority; otherwise it is a
  contest.

## Scope selection for retrieval

Reads span scopes; writes do not. Every multi-scope read surface — `cortex_recall`,
`/v1/recall`, `/v1/documents`, `/v1/graph/core`, `/v1/graph/entity`, the daemon `/mcp`, the
canonical MCP server, the SDKs and the CLI — applies the same rule:

- **All authorized scopes (default).** Omit `scope_id` / `scope_ids` (or pass `"*"`) and the
  read searches every scope the caller's API key is allowed to read — full Cortex, automatically
  clipped to the key's allowlist, never beyond it. A restricted key sees only its granted
  scopes; an open key sees them all.
- **One repo.** `scope_id: "scope:repo-a"` runs the exact single-scope pipeline on that scope
  alone — byte-identical to pre-multi-scope Cortex, with zero cross-scope overhead.
- **A subset.** `scope_ids: ["scope:repo-a", "scope:repo-b"]` searches just those scopes and
  merges them into one globally comparable ranking. A plural list cannot be combined with a
  concrete singular `scope_id`.
- **Explicit scopes fail closed.** Naming a scope outside the key's allowlist — alone or inside
  `scope_ids` — returns `403 scope_forbidden`; the request gets no data and the existence of
  the forbidden scope is never leaked. A named scope that does not exist is
  `scope.not_found` (HTTP) / `scope_unknown` (MCP).
- **Writes stay strictly single-scope.** `cortex_record`, `cortex_assert`, `cortex_forget`,
  approvals, watches, work orders and graph edges each target one concrete scope. Passing
  `"*"` or an array to a mutation is `400 invalid_request`, and a `derived_from` parent must
  live in the belief's own scope (`cross_scope_parent`), so no graph edge ever crosses a scope
  boundary.

```jsonc
{
  "query": "release checklist",
  "scope_ids": ["scope:repo-platform", "scope:repo-release"],  // subset; omit or "*" = all authorized scopes
  "k": 8
}
```

Rules:

- **One repo, one scope.** Keep unrelated repositories and projects in separate scopes so each
  carries its own policy, audit chain and key grant; do not pile them into one `team` scope.
- **Reads default to full authorized scope.** Your key's `allowedScopes` is the ceiling, never a
  starting point to widen. Narrow deliberately when you know where the knowledge lives.
- **Narrowing is visible.** A multi-scope read reports `scopesQueried` (ordered scopes searched)
  and `scopeFacets` (which scopes actually contributed items), so a caller can see that the
  answer came from more than one repo.
- **Filter-before-k per scope.** Scope filtering happens before top-k inside every recall arm;
  an unrelated scope that abstains contributes zero items, and a strong cross-scope hit still
  outranks a weak rank-#1 in a noisy scope.
- **Never read `org` claims in a `private` context and present them as personal knowledge —
  cite the scope.**

The CLI mirrors the read surface: `cortex recall --scope scope:repo-a`,
`cortex recall --scopes scope:repo-a,scope:repo-b`, or `cortex recall --all-scopes`. Writes keep
their single `--scope`.

## Designing a scope set

A workable default for a team of humans plus agents — one unit per scope:

```
scope:private:<principal>   scratch, drafts, migrations
scope:repo-<name>           one repository or project, minDistinctPrincipals 2
scope:team-<project>        cross-repo project truth, minDistinctPrincipals 2
scope:org-<company>         durable claims, requireHumanApproval true
```

Anti-patterns:

- One `team` scope for everything → every agent can assert into every topic.
- Per-agent scopes only → nothing is ever corroborated; the swarm has no shared memory.
- `org` scope with `requireHumanApproval: false` → agents can promote their own
  conclusions to company truth.
- Scope names that encode secrecy ("secret") instead of ownership.

## Promotion to a team scope

1. Re-record the supporting evidence in the target scope (or record new evidence there).
2. Assert the belief with the same `claim_key`, `derived_from` team-scope evidence, and
   verbatim quotes.
3. Let the policy compute standing. Do not claim `accepted` in your message.
4. If the target is `org`, request curator approval; approval is bound to the payload
   hash, so editing the claim after approval invalidates it.

```bash
cortex assert --scope scope:team:platform \
  --claim-key pricing.page.layout --kind fact \
  --content "The pricing page leads with annual plans." \
  --derived-from ev_team_01H --quote "annual-first pricing page"
```

## Conflict handling

- Same `claim_key`, conflicting content, no supersede → both `contested`.
- Present both to humans with their citations; do not pick silently.
- Resolve with `cortex_assert({ operation: "supersede" })` from a principal allowed by
  the policy, with a later `valid_at`.
- If the conflict is a stale claim that should never return, `cortex_forget` the loser;
  a tombstone blocks the normalized value from being re-ingested.

## Quotas and limits

| Limit | Where | Notes |
|---|---|---|
| Scopes per instance | `cortex_scopes` | Unlimited locally; hub may cap |
| Evidence per scope | `scope.maxEvidence` (optional) | Exceed → oldest `agent_derived` pruned first |
| Writes per principal per scope | hub policy | Rate-limits noisy agents |
| Cross-scope reads | key scope list | A key's `allowedScopes` is the ceiling |

Pruning never deletes accepted beliefs' support silently; it retracts dependents through
the same MemoRepair cascade.

## Operating checklist

- [ ] Every shared scope has a policy with explicit thresholds
- [ ] `org` scopes have at least two curators, one off-agent human
- [ ] No agent key can write to `org` without approval
- [ ] Scope names encode ownership, not secrecy
- [ ] Promotion is a re-derivation, not a copy
- [ ] `cortex scopes get <name>` is part of onboarding for every new agent

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Belief stuck at `proposed` | Not enough distinct principals/roots | Corroborate from an independent source |
| Five agents cannot satisfy `team` | Same owner principal | Add a human or an independent evidence root |
| `scope_not_found` | Typo or missing create | `cortex scopes list`, then create |
| Cross-scope assert rejected | Parent evidence in another scope | Re-record in the target scope |
| `org` belief never accepted | Approval missing | Curator approves the payload hash |
| Promotion edits broke approval | Payload hash changed | Re-request approval |

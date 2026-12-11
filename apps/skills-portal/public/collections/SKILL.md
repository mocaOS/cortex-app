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
**scopes**: boundaries that carry not only retrieval isolation but an acceptance policy —
the rule that decides when a belief is good enough to rely on.

```bash
cortex scopes list
cortex scopes get team_platform
cortex scopes create team_platform --kind team --min-principals 2 --min-evidence-roots 2
```

## What you probably got wrong

1. **Scopes are not folders.** Two scopes never share beliefs or recall unless a caller
   explicitly passes both `scope_ids`. Entity names can repeat across scopes without
   merging.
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

```json
{
  "query": "release checklist",
  "scope_ids": ["team_platform", "team_release"],
  "as_of": null,
  "k": 8
}
```

Rules:

- Default to one scope. A union of scopes is a deliberate claim that both are relevant.
- Scope filtering happens before top-k inside every recall arm. Omitting `scope_ids`
  uses the connection's scope, which may be narrower than you think.
- Never read `org` claims in a `private` context and present them as personal knowledge —
  cite the scope.

## Designing a scope set

A workable default for a team of humans plus agents:

```
private_<principal>     scratch, drafts, migrations
team_<project>          project truth, minDistinctPrincipals 2
org_<company>           durable claims, requireHumanApproval true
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
cortex assert --scope team_platform \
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

---
name: memory-hygiene
version: "2.0.0"
description: Use this skill when an agent's local memory file is full — sorting router facts from episodic knowledge, migrating into private-by-default Cortex v2 scopes, verifying recall before deletion, tombstone hygiene, and governed promotion to team scopes.
category: features
status: active
license: Apache-2.0
---

# Memory Hygiene — Local Memory into Cortex v2

Local working memory (`MEMORY.md`, tool memory entries, whatever the platform injects
every turn) is scarce and always loaded. Cortex v2 is unbounded, searchable, and
institutional. When the local file nears its budget, this is the procedure.

**The one invariant:**

> Nothing leaves local memory until it is confirmed recallable from Cortex.

Order: synthesize → record → assert (if needed) → verify recall → shrink locally. If any
step fails, stop and leave the local entry untouched.

## What is different in v2

1. **Write to a `private` scope by default.** Promotion to `team` or `org` is a separate,
   governed step. Do not migrate personal notes into a shared scope because it felt tidy.
2. **Record evidence; do not paste prose into a belief.** A migrated note is evidence
   (`source_class: agent_derived` or `trusted_human` if a human wrote it). Assert beliefs
   only for the conclusions you want retrievable, with verbatim quotes.
3. **Deletion is a tombstone.** If you migrate the wrong thing and delete the local copy,
   `cortex_forget` blocks the old value from being re-ingested under any look-alike
   spelling. Use it deliberately; it is not an undo.
4. **Verification is a recall query, not a 200 response.** Local records commit instantly,
   but the test is whether the fact comes back with a citation.

## Step 1 — Sort entries into two buckets

**Stays local (router facts).** Anything the next turn needs to route a tool call without
a round-trip: endpoint locations, credential *locations* (never values), model aliases,
tool wiring, current status of active bugs, standing user conventions.

**Goes to Cortex (episodic).** Anything you want recalled on demand: project narratives,
post-mortems, historical timelines, reasoning behind stable decisions, deep specs whose
one-line alias stays local, discovery breadcrumbs.

Decision rule: *will the next turn need this to pick a tool or a model?* Yes → local.
No → Cortex. On platforms with tiny context budgets, even "stays" entries become one-line
pointers.

Never migrate secrets. A key's *location* can live in Cortex; the key value must not.

## Step 2 — Synthesize topic notes

Five verbatim migrated entries become five disconnected evidences with fragmented recall.
Group by topic and write one source-of-truth note per topic to an outbox directory the
context loader does not read:

```
~/.cortex/outbox/topic-pricing.md
~/.cortex/outbox/session-2026-12-08.md
```

Every note carries a title, topic sections, all critical payload (numbers, paths, fix
status, dates), and a one-line recall hint.

## Step 3 — Record into a private scope

```bash
npx @mocaos/cortex status

for note in ~/.cortex/outbox/*.md; do
  cortex record --from "$note" \
    --scope private \
    --source-class agent_derived \
    --source-uri "outbox://$(basename "$note")"
done
```

Then assert only the durable conclusions:

```bash
cortex assert \
  --claim-key pricing.page.layout \
  --kind fact \
  --content "The pricing page leads with annual plans." \
  --derived-from ev_01H... \
  --quote "annual-first pricing page" \
  --scope private
```

Rules: one `claim_key` per subject; quotes copied verbatim; `corroborate` instead of a
second `add` when the claim already exists.

## Step 4 — Verify recall, then shrink

Ask the question each migrated fact should answer:

```bash
cortex recall "pricing page layout decision" --scope private --k 5
```

Confirm: the item is present, `standing` is at least `proposed`, and the citation shows
`cited: true`. Only then edit local memory:

- **Archive entry** → delete it.
- **Entry someone may still reach for** → replace with a pointer:

  ```
  → pricing layout: see cortex claim `pricing.page.layout` (private scope). Recall via cortex_recall.
  ```

If verification fails, keep the local entry and report the failure. A lost fact is worse
than a full file.

## Step 5 — Tombstone hygiene

Tombstones are permanent by design. Use them when:

- The local entry was wrong and its wrongness should not be re-ingested by a future
  extraction pass.
- A fact moved scopes and the old private copy must not resurface.

```bash
cortex forget --claim-key pricing.page.legacy --scope private \
  --reason "superseded by pricing.page.layout"
```

Do **not** use `forget` as a cleanup broom. Every tombstone blocks a value forever;
over-forgetting creates blind spots that look like `nothing_known` later. Verify the
cascade report (`invalidated` vs `survived`) and tell the user what was affected.

## Step 6 — Promote to a team scope (governed)

Promotion is a claim that the team should rely on this. Do it explicitly:

1. Re-record or re-derive the supporting evidence in the team scope. Cross-scope
   derivation is rejected by the verifier — this is deliberate.
2. Assert the belief in the team scope with the same `claim_key`, citing team-scope
   evidence.
3. In a `team` scope, acceptance needs two distinct principals **or** two distinct
   evidence roots. Your own corroboration from a second machine is not independence if
   it shares a principal.
4. In an `org` scope, only an off-agent human or curator approval — bound to the payload
   hash — moves the belief to `accepted`.

Do not promote by copying text into a shared file. That is how v1 memory sprawl happened.

## After the pass — report a ledger

- What landed in Cortex: note filenames + `evidence_id`s, claim keys asserted
- Local memory usage before and after
- Which entries became pointers, which were archived, which stayed local
- Tombstones written and what they block
- Anything that failed verification and was therefore left untouched

## Pitfalls

- **Migrating the router.** Endpoints and wiring stay local; recalling them every turn is
  slower than loading them.
- **Deleting before verifying.** The invariant.
- **Copying secrets.** Record locations, not values; use `crypto_shred: true` when the
  evidence may need to be destroyed later.
- **Asserting from summaries without quotes.** The verifier rejects it; do not blame the
  tool.
- **Promoting your own private notes into `team` without policy.** Check the scope policy
  first with `cortex scopes get team_<name>`.
- **Using forget to tidy.** Tombstones are forever.

## Related

- Verbs and error codes → `/cortex/SKILL.md`
- Scopes and acceptance policies → `/collections/SKILL.md`
- v1 corpus migration → `/migrate-v1/SKILL.md`

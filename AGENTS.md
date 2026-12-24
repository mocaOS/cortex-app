# AGENTS.md — explicit-read adapter

This file is a pointer, not a policy copy, and it claims no autoload. A harness
that wants the Cortex v2 rules must read `CLAUDE.md` in this repository root,
then the specification entry `docs/v2/00-INDEX.md`, then the engineering guide
matching the work (`docs/engineering/ENGINEERING-METHOD.md`,
`ARCHITECTURE-CONTRACT.md`, `EVALUATION-STATS.md`, `EXECUTION-GRAPHS.md`).

Binding rules live in `CLAUDE.md`: the seven-primitive operating loop, the
proportionality ladder, the gate commands (`bun run typecheck`, `bun run test:ts`,
`bun run test:py`), benchmark-backed skill parity, public-facing changelog rules
(no internal wave/campaign jargon), and the naming and anonymity hygiene rules.

Before resuming interrupted work read `.cortex/checkpoint.md`. Adapters deliver
these rules by reference; copying them here risks two competing contracts.

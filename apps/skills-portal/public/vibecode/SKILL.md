---
name: vibecode
version: "2.0.0"
description: Use this skill when building a custom app around Cortex v2 instead of inside an app host — SDK, HTTP, or MCP surface selection, scoped keys, read-your-writes, evidence-first UI patterns, and Cortex design tokens.
category: ecosystem
status: active
license: Apache-2.0
---

# Vibecode — Build Apps *Around* Cortex v2

Cortex v2 is a memory and knowledge service, not an app host. The v1 in-instance apps
platform is gone. You build a normal app — Next.js, Remix, a CLI, a static dashboard, an
agent workflow — and talk to Cortex over one of four surfaces.

This is the intended way to build: small, disposable, purpose-built apps that share one
accountable record.

## What you probably got wrong

1. **There is no `/apps` registry, no sandbox, no capability manifest.** Deploy your app
   wherever you deploy software.
2. **Do not read the SQLite file directly.** All mutations go through the single
   `WriteGateway`; a second writer bypasses signing, tombstones, and audit. Use the SDK,
   HTTP, MCP, or CLI.
3. **Recall is evidence-first, not answer-first.** Your UI must render citations and
   standing, not just prose. A dashboard that shows a confident answer with no evidence
   is lying about the data model.
4. **`nothing_known` is a state you must design.** Empty + honest beats full + invented.
5. **Scoped keys are part of the architecture.** A public read-only explorer gets a
   read-only, scope-restricted key — not the agent's write key.

## Pick a surface

| Surface | Use it when | Package / endpoint |
|---|---|---|
| Embedded engine | Same process, local-first, zero network | `@mocaos/cortex-core` → `CortexEngine` |
| TypeScript SDK | App server with its own auth and caching | `@mocaos/cortex-client` |
| HTTP REST | Any language, browser-safe with a proxy | `http://127.0.0.1:8787/v1/*` |
| MCP | Agent runtime, tool-calling client | `@mocaos/cortex-mcp` |
| CLI | Scripts, CI, cron, one-off ops | `cortex` (`npx @mocaos/cortex`) |

The SDK is a thin typed wrapper over HTTP. Its method names mirror the MCP tools so an
agent and an app talk about the same verbs.

## The live reference recipe: `demos/vibecoded-team-wiki`

Before you design anything, read `demos/vibecoded-team-wiki` in this repository. It is a
working **ADR (Architecture Decision Record) tracker** in ~250 lines of application code,
built **purely on `@mocaos/cortex-client`** — no custom database, no auth layer, no search
engine, no direct SQLite reads:

```bash
bun run demos/vibecoded-team-wiki/src/run.ts     # the five-minute scenario, printed
bun test demos/vibecoded-team-wiki/test          # 8 hermetic workflow tests
```

It is the reference for every pattern in this skill: `proposeADR` (record + assert with a
verbatim quote), `corroborateADR` (a second human owner promotes `proposed → accepted`,
while agents sharing one owner id stay `proposed`), `supersedeADR` (`asOf` keeps history),
`retractADR` (`forget` cascades into the derived summary in the same step), `askTeamMemory`
(evidence-first recall, honest `nothing_known`) and `renderMarkdownBrief` (offline Ed25519
audit badge). The team scope is `minDistinctPrincipals: 2, minDistinctEvidenceRoots: 2` —
governance enforced by Cortex, not by app code.

Swap `createLocalCortex()` for `new CortexHttpClient({ baseUrl, apiKey })` and the same
domain API runs against a team hub. The README carries the exact 5-minute prompt to hand
your coding agent; copy that shape for your own app.

## Minimal SDK client

```ts
import { CortexClient } from "@mocaos/cortex-client";

const cortex = new CortexClient({
  baseUrl: process.env.CORTEX_URL ?? "http://127.0.0.1:8787",
  apiKey: process.env.CORTEX_API_KEY,        // omit for a local private instance
});

const recall = await cortex.recall({
  query: "pricing page layout decision",
  scopeIds: ["team_product"],
  asOf: new Date("2026-12-01T00:00:00Z"),
  k: 8,
});

if (recall.abstained) {
  renderEmptyState(recall.reason);            // "nothing_known"
} else {
  renderEvidenceFirst(recall.items, recall.evidence);
}
```

Write path:

```ts
const evidence = await cortex.record({
  scopeId: "team_product",
  content: "Customer call: annual-first layout tested better for renewals.",
  sourceUri: "zoom://call/2026-12-08",
  sourceClass: "verified_internal",
});

await cortex.assert({
  operation: "add",
  kind: "fact",
  claimKey: "pricing.page.layout",
  content: "Annual-first pricing layout is preferred by renewing customers.",
  derivedFrom: [evidence.evidenceId],
  quotes: ["annual-first layout tested better for renewals"],
  scopeId: "team_product",
});
```

Browser code must not hold a write key. Proxy through your server, or use a read-only
key plus a narrow server route for writes.

## Read-your-writes and freshness

Local writes commit in a single transaction and are searchable immediately (well under
10 ms). Over HTTP on a hub, treat recall as eventually consistent per replica: pass back
the `seq` you received and poll `cortex_watch` until it advances past your write, or show
a "just recorded" optimistic row with an explicit pending marker.

Do not cache recall across scopes without keying the cache by `(query, scope_ids, as_of,
seq)`.

## Evidence-first UI patterns

These five patterns make an app feel native to Cortex:

1. **Citation chips.** Every rendered belief carries chips for its evidence: source icon,
   `source_class`, retrieval date. Hover shows the verbatim quote; click opens the source
   record. `cited: false` renders as a hollow chip labelled *unverified quote*.
2. **Standing badges.** Six states, six visual treatments: `proposed` (dashed), `corroborated`
   (solid outline), `accepted` (filled accent), `contested` (split/half-tone, always paired
   with the conflicting belief), `superseded` (struck through, links to replacement),
   `retracted` (muted, evidence still viewable).
3. **Abstention state.** `nothing_known` gets a first-class panel: what was searched
   (scopes, `as_of`), what would need to be recorded, and a record button. Never fill it
   with model prose.
4. **Time travel.** An `as_of` scrubber re-runs recall against the bi-temporal window.
   Show both `valid_at` and `recorded_at` — "true then, learned now" is the honest frame.
5. **Lineage drawer.** For any belief, show `derived_from[]` as a DAG with edge strength
   (`strict`/`weak`). This is the answer to "why does Cortex believe this?".

Anti-patterns: a single "Ask" box with a paragraph answer; a graph view without standing
colour; a delete button that calls `cortex_forget` with no confirmation of what will
cascade; showing agent-generated summaries as if they were human-accepted facts.

## Scoped keys for apps

| App type | Key | Scope | Notes |
|---|---|---|---|
| Public read-only explorer | read | specific scopes | No writes, no evidence deletion |
| Internal dashboard | read | team scopes | Add `as_of` for audits |
| Ingestion worker | write | one target scope | Owns `cortex_record` |
| Curator console | approve | `org` scopes | Only path to `accepted` in `org` |
| Agent runtime | read+write | private + team | One key per role, not per agent |

Never ship a write key to a browser. Never reuse the curator key for ingestion.

## Design tokens

Use the Cortex palette and type scale so your app looks like the ecosystem (full spec in
`/cortex-design/SKILL.md`):

```css
:root {
  --background: #0a0a0a;
  --foreground: #fafafa;
  --muted: #1a1a1a;
  --muted-foreground: #737373;
  --border: #262626;
  --accent: #e88e38;
  --accent-secondary: #fac56d;
  --accent-foreground: #0a0a0a;
  --radius: 0;
  --font-display: "Inter Tight", system-ui, sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, monospace;
}
```

Sharp corners, thin borders, no shadows, primary `#E88E38` reserved for interactive and
belief-critical states, paired with secondary `#FAC56D` for hover highlights and secondary
emphasis.

## A 30-minute vertical slice

1. `npx @mocaos/cortex init` — local instance, SQLite, no key.
2. Create a scope: `cortex scopes create team_demo --kind team`.
3. Ingest with a script: `cortex record --from ./notes/*.md --scope team_demo`.
4. Scaffold the app: one search box, one result list with citation chips and standing
   badges, one detail panel with the lineage drawer.
5. Add write-back: a "record this note" form that calls `cortex.record`, then shows the
   evidence id so the user can verify.
6. Add the abstention panel and the `as_of` scrubber.
7. Ship it. There is no registry to install into.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Writes invisible to another process | Different database path | Align `CORTEX_URL` or the `--db` path |
| Recall misses fresh evidence | Hub replica lag | Poll `cortex_watch` past your `seq` |
| 403 on write | Read-only key | Use a write-scoped key server-side |
| Citations show `cited: false` | Quote not verbatim in evidence | Fix the quote or record the missing source |
| Graph looks empty | Seeds are entity/evidence ids, not free text | Resolve names with `cortex_recall` first |
| `no_bypass_path` | Direct SQLite write | Go through the SDK/HTTP/CLI |

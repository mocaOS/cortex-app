# @mocaos/cortex-client

The Cortex v2 TypeScript SDK. One API, two modes:

- **Embedded** — an in-process engine on SQLite. Zero server, zero network, zero setup.
- **Remote** — the same methods over `/v1/*` HTTP, against a local daemon or a shared team hub.

Both modes sign with Ed25519, keep a tamper-evident audit chain, and return the same
typed records, so application code can be written once and moved between modes.

## Install

```bash
bun add @mocaos/cortex-client
```

## Embedded: vibecode in five lines

```ts
import { createLocalCortex } from "@mocaos/cortex-client";

const cortex = createLocalCortex();                       // ~/.cortex/identity.json + in-memory DB
const ev = await cortex.record({ content: "Deploys happen on Fridays." });
await cortex.assert({ kind: "fact", claimKey: "deploy.day",
  content: "Deploys happen on Fridays.", derivedFrom: [ev.id] });
const answer = await cortex.recall({ query: "when do deploys happen?" });
console.log(answer.fencedContext, answer.items);
```

`createLocalCortex()` loads or generates an Ed25519 principal at
`~/.cortex/identity.json` and opens an in-memory database. For durable local memory:

```ts
const cortex = createLocalCortex({ dbPath: "./my-app.cortex.db" });
```

For tests or ephemeral agents, keep everything in memory:

```ts
const cortex = createLocalCortex({ dbPath: ":memory:", identityPath: false });
```

### Correct, don't delete

```ts
await cortex.forget({ evidenceId: ev.id, reason: "deploy day moved" });
const audit = await cortex.verifyAudit(); // { ok: true, headHash, ... }
```

Forget retracts the evidence, cascades through beliefs that depend on it, tombstones
the value so re-extraction cannot smuggle it back, and records everything in the audit
chain. Beliefs with independent support survive.

### Explain any answer

```ts
const why = await cortex.why(beliefId);
console.log(why?.derivedFrom); // evidence and beliefs behind the claim
```

### Move knowledge between replicas

```ts
const bundle = await cortex.exportSync("scope:private");
await otherCortex.importSync(bundle);       // register the exporter first for signature checks
```

## Remote: local daemon or team hub

```ts
import { CortexHttpClient } from "@mocaos/cortex-client";

const cortex = new CortexHttpClient({
  baseUrl: "http://127.0.0.1:8787",
  apiKey: process.env.CORTEX_API_KEY,
  timeoutMs: 10_000,
});

const hit = await cortex.recall({ query: "incident triage policy", k: 8 });
```

The client uses `fetch`, retries 5xx and network failures with exponential backoff,
aborts on timeout, and throws a typed `CortexHttpError` (`status`, `code`, `detail`)
on 4xx.

Both clients satisfy `CortexClientInterface`, so a single function signature works
for an embedded agent and a hub-backed app:

```ts
import type { CortexClientInterface } from "@mocaos/cortex-client";

async function ask(cortex: CortexClientInterface, question: string) {
  const answer = await cortex.recall({ query: question });
  return answer.status === "nothing_known" ? [] : answer.items;
}
```

## Surface

| Method | Embedded | Remote route |
| --- | --- | --- |
| `health()` | in-process | `GET /health` |
| `record()` | in-process | `POST /v1/record` |
| `recall()` | in-process | `POST /v1/recall` |
| `assert()` | in-process | `POST /v1/assert` |
| `forget()` | in-process | `POST /v1/forget` |
| `graph()` / `why()` | in-process | `GET /v1/graph`, `POST /v1/graph` |
| `listScopes()` / `createScope()` | in-process | `GET /v1/scopes`, `POST /v1/scopes` |
| `listWatches()` / `createWatch()` | in-process | `GET /v1/watch`, `POST /v1/watch` |
| `listWorkOrders()` / `createWorkOrder()` / `claimWorkOrder()` / `submitWorkOrder()` | in-process | `GET /v1/work`, `POST /v1/work` |
| `listPendingApprovals()` / `approveBelief()` | in-process (`engine.approveBelief`) | `GET /v1/curator/pending`, `POST /v1/approve` |
| `verifyAudit()` | in-process | `POST /v1/verify` |

`record()` accepts an optional `media` payload (image, PDF render, audio) —
`{ mimeType, dataBase64?, uri?, caption?, sha256? }` — stored encrypted with the
evidence. `recall({ rerank: true })` opts into a cross-encoder rerank and reports
`stats.reranked` / `stats.rerankMs`; it is off unless the server has a reranker.

Approval is deliberately off the agent write path: `approveBelief()` needs the
exact `payloadHash` and a curator credential — a human/curator **keypair** for
the embedded client, or a **token** sent as `X-Curator-Token` (separate from the
agent API key) for the remote client.

Embedded clients additionally expose `createIntent()`, `listIntents()`,
`createHandoff()`, `listHandoffs()`, `exportMarkdown()`, `exportSync()`, `importSync()`,
`importV1()` and `rebuild()`.

## Tests

```bash
bun test packages/sdk/test
npx tsc --noEmit -p packages/sdk/tsconfig.json
```

All tests are hermetic: in-memory SQLite, injected clocks and an injected `fetch`.

## License

Apache-2.0

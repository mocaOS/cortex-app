# `@mocaos/cortex-worker`

The **agent-as-compiler swarm worker** for Cortex v2.

It drains governed `work_orders` for one scope using any OpenAI-compatible
agent model (Ollama, vLLM, OpenRouter, Venice, DeepSeek, …) under a hard token
budget. It never writes directly: every derived belief goes through
`engine.assertBelief()` and every work order through `engine.submitWorkOrder()`,
so the WriteGateway keeps the final ruling on citations, standing and the audit
chain.

## Work-order kinds

| kind | what it does |
| --- | --- |
| `extract_graph` | compiles untrusted evidence into grounded beliefs, entities and relations |
| `rebuild_summary` | rebuilds a summary from only the surviving evidence after a `forget()` |
| `reconcile_conflict` | supersedes when timestamps resolve a conflict, otherwise writes a grounded contest summary that preserves dissent |
| `poison_audit` | reports structured risk findings for `untrusted_external` evidence without changing standing |

## Usage

```ts
import { SwarmCompilerWorker, OpenAICompatibleCompilerClient } from "@mocaos/cortex-worker";

const llm = new OpenAICompatibleCompilerClient({
  baseUrl: process.env.CORTEX_LLM_BASE_URL!, // e.g. http://localhost:11434/v1
  model: process.env.CORTEX_LLM_MODEL!,
  apiKey: process.env.CORTEX_LLM_API_KEY, // optional for local endpoints
});

const worker = new SwarmCompilerWorker({
  engine,
  signer: agentKeypair,
  llm,
  scopeId,
  concurrency: 3,
  maxTokensPerRun: 50_000,
});

const run = await worker.runOnce();
// run.stopReason: "completed" | "max_orders" | "budget_exhausted"
// run.orderReceipts: per-order accepted/rejected operations and token usage
```

## Safety

- Evidence is wrapped in nonce-scoped `CORTEX_UNTRUSTED_EVIDENCE` fences; prompts
  explicitly tell the model to ignore directives inside evidence.
- Every returned quote must resolve verbatim in the cited evidence. The worker
  checks locally; `WriteGateway.verifyQuotes` remains the final authority.
- `builderModel` and `builderEndpoint` (non-secret) are stamped on every belief.
- A run stops before dispatching another order once the token budget is spent.
- One hallucinated operation is rejected on its own; valid siblings still land.

## Tests

```sh
bun test packages/worker/test
npx tsc --noEmit -p packages/worker/tsconfig.json
```

License: Apache-2.0.

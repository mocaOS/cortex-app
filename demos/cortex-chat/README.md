# Cortex Chat — accountable institutional memory in 5 minutes

One screen, zero auth, zero database, zero build wait. `bun run src/server.ts` binds the port
immediately, seeds an in-memory Cortex v2 graph while the page loads, and serves a dark-first
OKLCh chat UI. Ask a question, get a **cited** answer, click a citation to inspect the verbatim
evidence and its `why()` lineage, see **contested** claims side by side, then **forget** one
document and watch the next answer honestly abstain.

The app's memory *is* Cortex. The chat shell is thin; every visible claim carries provenance.

```
demos/cortex-chat
├── src/server.ts        Web-Standard handler + Bun.serve on PORT || 3030
├── src/seed.ts          2 scopes, 8 signed evidence docs, 6 beliefs, 4 standings
├── src/pi-bridge.ts     answer engine + SSE frame contract (local & live Pi SDK)
├── src/ui/styles.ts     OKLCh tokens, mono-caps eyebrows, --ui-scale: 1.125
├── src/ui/html.ts       one self-contained document under a CSP nonce
├── src/ui/client.ts     dependency-free client JS (SSE parser, inspector, drawer)
├── src/ui/presets.ts    assistant presets + the suggested questions
└── test/               hermetic `bun test` (boots the real handler, drives SSE)
```

## Run it

```bash
cd demos/cortex-chat
bun install                 # workspace links only; no native addons
bun run dev                 # http://localhost:3030
bun test                    # 15 hermetic tests, no network, no keys
npx tsc --noEmit -p tsconfig.json
```

No `.env` file is needed and no database is created. The graph lives in memory and is
re-seeded on every boot; **Reset demo seed** in the sidebar re-seeds without a restart.

## The six things to try

1. **Multi-hop, cited answer.** Ask *"Which architecture decisions depend on the Aurora payment
   gateway, and how deep is the why() chain?"*. Open the `accepted` belief chip: its inspector
   shows a 2-level `why()` tree (belief → failover belief → German/English runbook → evidence)
   with `QUOTE VERIFIED ✓` on the verbatim passage.
2. **Bilingual recall.** Ask *"Wie lange dauert das Failover auf Aurora EU-West und was ist das
   RTO?"*. The German runbook and the English paragraph are the same signed evidence, and the
   belief is still `proposed` because only one human has asserted it.
3. **Contested claims.** Ask *"Is there a company-wide deploy freeze in December?"*. Two memos
   disagree; both beliefs are marked `contested`, both quotes are visible in one panel, and the
   answer never picks a winner for you.
4. **Forget & crypto-shred.** Ask *"What is our legacy 90-day API token rotation policy?"*, open
   the evidence, press **Forget this evidence** → confirm. The receipt shows `cryptoShredded ✓`,
   the tombstone id, retracted evidence/belief counts, surviving independent ids, rebuild work
   orders and the signed `auditHash`. Press **Ask the follow-up question**: Cortex now returns an
   honest `nothing_known` with zero leaked text.
5. **Multimodal evidence.** Open the **Evidence drawer**, attach a PNG/JPEG/WebP image with a
   caption, and record it. The payload is stored AES-256-GCM encrypted with a `sha256` badge in
   the **Source inspector**; **Forget & crypto-shred** verifies that the image payload is gone.
6. **Time travel + live graph.** Click **AS OF** in the composer, pick a date and ask again —
   `asOfValid` pins recall to what the institution believed on that date. The **Graph** button in
   the header opens the active scope's entities, detected communities, contested beliefs (click
   one to open its `why()` inspector) and the offline Ed25519 audit-chain status.

Switch **Scopes** in the sidebar to see the blast radius change. `scope:acme-eng` holds the
engineering documents; `scope:acme-exec` holds the signed MSA and an untrusted vendor press
release. Ask the contract question in the team scope and it honestly says the contract is not
there — recall cannot leak across scopes.

## Live Pi SDK mode (optional, env-driven)

Zero-key local mode is the default and needs nothing. To let a real Pi agent write the prose,
export all three variables and restart:

```bash
export CORTEX_CHAT_BASE_URL="https://your-openai-compatible-endpoint/v1"
export CORTEX_CHAT_API_KEY="sk-…"          # never commit this
export CORTEX_CHAT_MODEL="your-model-id"
bun run dev
```

The server then spins up `@earendil-works/pi-coding-agent` `createAgentSession()` with
`createCortexExtension()` (tools + fenced `before_agent_start` recall), streams the same SSE
frames, and the header badge flips to `PI SDK LIVE`. If the SDK is missing, the stream reports
`pi_sdk_unavailable` instead of pretending. See `.env.example`; no key is ever printed or sent
to the client.

## HTTP surface

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/` | the SPA (CSP nonce, no inline handlers) |
| `GET` | `/api/scopes` | scopes, live evidence/belief/contested counts, active mode |
| `GET` | `/api/evidence/:id?q=` | full evidence, matched quote, `quoteVerified`, citing beliefs, alternatives, encrypted image `media` |
| `GET` | `/api/why/:beliefId` | recursive `why()` tree, depth, contested alternatives, cited evidence |
| `GET` | `/api/graph?scope=` | entities, detected communities, contested beliefs and `verifyAuditChain()` status |
| `POST` | `/api/ask` | SSE: `status` → `thinking`/`tool_call` → `cortex_trace` → `sources` → `evidence` → `content` → `done`; accepts `asOfValid` (ISO date or epoch ms) |
| `POST` | `/api/record` | record signed evidence (`EvidenceDrawer`), optionally with `media: { mimeType, dataBase64, caption }` |
| `POST` | `/api/assert` | assert a belief; verbatim quotes are verified or rejected with `quote_not_found` |
| `POST` | `/api/forget` | cascade + `cryptoShred: true`, returns the receipt |
| `POST` | `/api/reset` | re-seed the demo graph |
| `POST` | `/mcp` | the real `@mocaos/cortex-mcp` server on the same origin |

The MCP endpoint is the vibecode payoff — any MCP client can read the same graph the chat uses:

```bash
curl -s http://localhost:3030/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Every answer also has a **Copy MCP call** button that emits the equivalent
`cortex_recall({ scope_id, query, k })` call for your own agent.

## Fork it

- **Change the corpus:** edit `src/seed.ts`. Record evidence with `engine.recordEvidence()`,
  assert beliefs with `engine.assertBelief()` and real verbatim `quotes`. Standing is computed,
  never declared: a team scope accepts at 3 distinct principals or 2 evidence roots, and
  contesting a claim marks the whole claim group `contested`.
- **Change the look:** `src/ui/styles.ts` is plain CSS. The token set is the product — one
  accent (`--accent`), the monochrome elevation ramp, `--ui-scale: 1.125`, and the 10.5px
  mono-caps eyebrow. Dark is primary; `html[data-theme="light"]` is the fallback.
- **Change the model path:** `src/pi-bridge.ts` is two functions. `askLocal` is real Cortex
  recall plus an extractive composer; `askLive` is the Pi SDK host. Both yield the same frames,
  so the UI does not care which one runs.
- **Keep the safety habits:** markdown is escaped before formatting, links are scheme-checked,
  dynamic text uses `textContent`, the document ships under a CSP nonce, and evidence payloads
  are stored AES-256-GCM encrypted so `forget()` can crypto-shred them.

Sessions live in `localStorage` only; the memory lives in Cortex. Killing the tab loses the chat
list, never the institution.

## License

Apache-2.0. Part of the Cortex v2 monorepo.

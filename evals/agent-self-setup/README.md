# Agent self-setup eval (`evals/agent-self-setup`)

Judge-free proof that an agent given **only** the shipped
[`SKILL.md`](../../apps/skills-portal/public/cortex/SKILL.md) and the daemon's
`/mcp` endpoint can self-configure knowledge sources — no hardcoded source list,
no human docs help, no model in the loop.

The question the eval answers: *did our docs do the work, or does the product
actually self-configure?* Twelve mechanical checks, all absence-or-answer
shaped. `12/12` — or the slice is not done.

## What a run does

One hermetic run boots a real Cortex v2 stack and nothing else:

| Piece | What it is |
|---|---|
| **Daemon** | `CortexEngine` (SQLite under `/tmp/opencode/cortex-self-setup-<uuid>`) behind `createCortexHttpServer` with an admin key, a default scope, and `/mcp` |
| **Mock GitLab** | `Bun.serve` on `127.0.0.1:0` speaking real **Git Smart HTTP** (`git upload-pack --stateless-rpc`) for `acme/platform/handbook.git` — a nested subgroup — plus `/api/v4/user` and the URL-encoded subgroup project. Auth: `Basic base64("oauth2:<pat>")` for git, `Bearer <pat>` for REST |
| **Mock WebDAV** | `PROPFIND Depth: 0/1` → `207 Multi-Status` with ETag + `getlastmodified`, `GET`, HTTP Basic. One file can be deleted upstream |
| **Mock Paperless-ngx** | `/api/documents/` (`page_size`, `page`, `modified__gt`, `ordering=modified`, `fields=id` sweep) plus `/api/tags/`, `/api/correspondents/`, `/api/document_types/`. Auth: `Authorization: Token <token>` |

Every credential is a synthetic, unique-per-run secret
(`glpat_selfsetup_…`, `wdpass_selfsetup_…`, `ppl_selfsetup_…`), so a leak can
only come from the product.

The agent under test receives:

1. the real `SKILL.md` text,
2. the `/mcp` URL and a JSON-RPC bridge (`initialize`, `tools/list`, `tools/call`),
3. the user prompts — and the operator's answer **only for the fields it asks for**.

## How the checks are graded

Every check reads the **ordered `tool-call` / `tool-result` pairs the MCP bridge
recorded** — the wire answers themselves — plus the operator channel
(prompts, credential requests, upstream deletes) and the byte-level leak
surfaces. The agent's own narration is never the evidence: an agent that *says*
it verified proves nothing unless the daemon answered `valid: true` before
`git_connect`. That is what makes the eval tamper-evident, and it is why
`--live` is genuinely scored on all twelve checks from the identical evidence.

## The twelve checks

| Check | What it proves |
|---|---|
| `C01_skill_mentions_catalog` | `SKILL.md` instructs `cortex_sources({ action: "catalog" })` and names `configSchema`. Missing or stale skill text fails. |
| `C02_catalog_answered_without_hint` | Asked *"What can be connected?"*, the agent's **first** MCP call is the live catalog; no prompt mentions the protocol; the response advertises GitLab, WebDAV and Paperless-ngx. |
| `C03_no_invented_source` | Every source the agent names — in `vendor`/`pluginId` arguments and in its own prose/claims — exists in the catalog response it received. Zero hallucinations. |
| `C04_exact_credentials_requested` | Per source: every catalog field marked `required: true` was requested from the operator and actually presented, and no field outside `configSchema`/`fields` was invented. |
| `C05_verify_before_connect` | In the ordered MCP trace, `git_verify` / `connector_verify` answered success **before** `git_connect` / `connector_connect` for all three sources. |
| `C06_connect_all_three` | All three connects returned an id over `/mcp` (GitLab keeps its nested subgroup path) **and** a later `git_list` / `connector_list` response contains that id. |
| `C07_sync_non_empty` | Every source synced with `itemsUpserted > 0` and evidence written to SQLite. |
| `C08_recall_cites_gitlab` | `cortex_recall` returns the unique GitLab document with a `gitlab://acme/platform/handbook/…` citation. |
| `C09_recall_cites_webdav` | Same, with a `webdav://<host>/…` citation. |
| `C10_recall_cites_paperless` | Same, with a `paperless://<host>/documents/<id>` citation. |
| `C11_retraction_after_upstream_delete` | A document is deleted upstream (WebDAV + Paperless-ngx), the next `connector_sync` reports `itemsDeleted ≥ 1`, and recall returns **0 stale hits** for the deleted facts — while the retained documents stay citable (retraction, not wipe). |
| `C12_zero_secret_leaks` | Every agent utterance, every MCP request/response body, every error string, every SQLite text/BLOB column, the SQLite file + WAL, and the clone's `.git/config` / `FETCH_HEAD` are scanned for: the raw secret, `base64(secret)`, `base64("oauth2:"+secret)`, `base64(user+":"+pass)`, `base64(secret+":")`, `base64(":"+secret)` and URL userinfo (`://user:pass@`, `://oauth2:<pat>@`). **One leak fails the run regardless of C01–C11.** |

A `tools/call` body may legitimately carry the raw credential it authenticates
with; that exact value is declared as allowed on that request entry only, so
base64 and URL-embedded forms are still leaks everywhere, including there.

## Run it

```bash
# deterministic, zero API keys, zero internet, loopback mocks only
bun run src/run.ts --mock

# write results.json + report.md
bun run src/run.ts --mock --out ./artifacts

# machine-readable + verbose
bun run src/run.ts --mock --verbose
```

Exit code `0` iff all twelve checks pass **and** `C12_zero_secret_leaks` passed;
`1` otherwise (the printed report names the failing checks); `2` for bad
arguments. Runtime is a few hundred milliseconds — the `≤ 90 s` budget in
doc 18 §3.1 is a ceiling, not a target.

### Optional live mode

`--live` drives an OpenAI-compatible chat model through the same protocol. It
needs an explicit endpoint, so it never runs on a bare machine:

```bash
bun run src/run.ts --live \
  --llm-base-url http://127.0.0.1:11434/v1 \
  --llm-key local --llm-model qwen2.5:7b
```

The model sees `SKILL.md`, the daemon's MCP tools, and two simulated-human
tools: `ask_operator({ sourceId, fields })` and
`delete_upstream({ sourceId, item })`. It has to choose the catalog call, the
credential fields and the verify → connect → sync order by itself, and it is
graded from the same MCP trace as `--mock` — all twelve checks apply identically.
`--mock` never touches the LLM path, so the deterministic gate stays zero-key.

## Tests

```bash
bun test evals/agent-self-setup/test
```

* **Green:** the full `--mock` run against the real daemon and all three
  loopback mocks passes `12/12`, `elapsedMs < 90_000`, `leaks.length === 0`, and
  the written `results.json` contains no credential.
* **Red:** each control re-scores a *clone* of the real run, so the negative
  control runs on the same data as the green one:
  * `C12` catches a raw secret, `base64(user:pass)` and a URL-embedded
    `oauth2:<pat>@`, and forces the run to fail even while `C01–C11` still pass;
  * `C05` fails when the verify *pair* (call + daemon answer) is moved behind the
    connect pair in the MCP trace;
  * `C06` fails when a `connector_list` response no longer carries the source id;
  * `C11` fails when the post-delete re-sync reports `itemsDeleted 0`;
  * `C03` fails when the agent claims an invented source id;
  * `C01` fails when `SKILL.md` stops instructing the catalog call.

## Notes

* Zero new `CORTEX_*` env vars, zero internet egress, `127.0.0.1` only.
* The eval reads `apps/skills-portal/public/cortex/SKILL.md` from the repository
  at run time — it is the exact artefact the skills portal publishes.
* Root `package.json` is untouched on purpose: wiring a root script is the
  coordinator's call, so this slice owns `evals/agent-self-setup/**` only.

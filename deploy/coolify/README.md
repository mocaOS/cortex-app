# Cortex v2 — Coolify deployment

Two independent services from the same `v2` branch:

| App | Dockerfile | Port | What it is |
|---|---|---|---|
| **cortex-v2** | `deploy/coolify/Dockerfile.cortex` | `8787` | Full Cortex v2 CLI daemon: `/ui` Graph Explorer & Curator Workbench, `/health`, `/v1/*`, `/mcp` (`2026-07-28`), persistent `/data` volume |
| **cortex-chat-v2** | `deploy/coolify/Dockerfile.chat` | `3030` | Forkable Pi-SDK + Cortex v2 example frontend: cited answers, `why()` tree, contested claims, `forget()` crypto-shred, `AS OF` time travel, `/mcp` |

The daemon is zero-key by default (Tier 0 local deterministic embedder + FTS5 + PPR). Set the
optional env vars from `docs/v2/09-MODELS-AND-MULTIMODAL.md` to attach the full 4-model stack.

## Option A — `docker-compose.coolify.yml` with a persistent volume (recommended)

The repository-root `docker-compose.coolify.yml` builds `deploy/coolify/Dockerfile.cortex`
and keeps everything durable on one named volume:

| Mount | Why |
|---|---|
| `cortex-v2-data:/data` | SQLite database (`/data/cortex.db`), scoped API keys, GitHub clones under `/data/repos`, audit chain. Survives redeploys, rebuilds and image upgrades. |
| `${CORTEX_IMPORT_DIR:-/data/cortex-imports}:/data/imports:ro` | Optional read-only host directory for `cortex ingest-dir`; create it on the host first (`mkdir -p`) |
| `${CORTEX_PORT_MAPPING:-18788}:8787` | Host port; keep Coolify's proxy (or your own TLS terminator) in front |

The service also ships a healthcheck (`curl -fsS http://127.0.0.1:8787/health` every 10 s) and
`restart: unless-stopped`. In Coolify: **New Resource → Docker Compose**, point it at this
repository and branch, set the compose file path to `docker-compose.coolify.yml`, fill the
environment variables, then deploy.

Back up the volume, not the container — Coolify prefixes the name with the project slug:

```bash
docker run --rm -v <project>_cortex-v2-data:/data -v "$PWD":/backup \
  docker.io/library/alpine:3.20 tar czf /backup/cortex-data.tgz -C /data .
```

### Optional neural model stack

Every group below is passed through by the compose file with an empty default, so leaving a
field unset never blocks boot. All blank = Tier 0: deterministic embedder, FTS5 and PPR only,
zero sockets.

| Group | Variables | What it adds |
|---|---|---|
| Embeddings | `CORTEX_EMBEDDING_BASE_URL`, `CORTEX_EMBEDDING_MODEL`, `CORTEX_EMBEDDING_API_KEY`, `CORTEX_EMBEDDING_DIM`, `CORTEX_EMBEDDING_MULTIMODAL` | Dense recall arm; `MULTIMODAL=1` adds 2048-d VL embeddings for images |
| Rerank | `CORTEX_RERANK=on` + `CORTEX_RERANK_BASE_URL`, `CORTEX_RERANK_MODEL`, `CORTEX_RERANK_API_KEY` | Cross-encoder pass over the fused head; opt-in per recall call |
| Decision | `CORTEX_DECISION_BASE_URL`, `CORTEX_DECISION_MODEL`, `CORTEX_DECISION_API_KEY` | Write-time injection quarantine and implicit cross-`claimKey` contradiction demotion; 0 output tokens |
| Builder | `CORTEX_BUILDER_BASE_URL`, `CORTEX_BUILDER_MODEL`, `CORTEX_BUILDER_API_KEY` | `cortex worker`: summaries, communities, entity/relation extraction |
| Document conversion | `DOCLING_SERVICE_URL` | OCR and layout conversion for scanned or complex PDFs |

Example Coolify environment for a Tier 3 stack (values are placeholders):

```bash
CORTEX_RERANK=on
CORTEX_RERANK_BASE_URL=https://your-openai-compatible-endpoint/v1
CORTEX_RERANK_MODEL=your-rerank-model
CORTEX_RERANK_API_KEY=sk-your-key
CORTEX_DECISION_BASE_URL=https://your-openai-compatible-endpoint/v1
CORTEX_DECISION_MODEL=your-decision-model
CORTEX_BUILDER_BASE_URL=https://your-openai-compatible-endpoint/v1
CORTEX_BUILDER_MODEL=your-builder-model
```

### Requiring an API key

First run is deliberately open: with zero active API keys in SQLite and `CORTEX_API_KEY`
unset, the daemon answers unauthenticated local/LAN calls so `/ui` onboarding works. Mint a
key in **Step 3 → API Keys** (or `POST /v1/keys` with an admin token), then add
`CORTEX_REQUIRE_API_KEY=on` to the `cortex` service environment in the compose file (the
shipped file forwards only the variables it lists) and redeploy. From then on every `/v1/*`
and `/mcp` call must present `X-API-Key` or `Authorization: Bearer …`, and the key's role
(`cortex_ro_` / `cortex_in_` / `cortex_rw_` / `cortex_ad_`) plus scope allowlist is enforced
per request. Presenting any key also enables enforcement for that request, even with the
variable unset.

### GitHub repository sync

Connect repositories from **Step 1 → GitHub** in `/ui` or `POST /v1/sources/github`: repo URL,
branch, glob filters (default `**/*.md`, `**/*.mdx`, `**/*.txt`, `**/*.pdf`), optional PAT,
manual sync and `auto_sync_minutes` for a periodic background sync. The PAT is stored
AES-256-GCM encrypted and never returned by the API. The daemon shallow-clones into
`<dataDir>/repos/<id>` — on the `/data` volume, so clones and `last_commit_sha` survive
redeploys — then hashes files, ingests new/modified ones as `github://<owner>/<repo>/<path>`
evidence, forgets deleted ones, and promotes clean entities/relations on completion.

Sync shells out to `git`, which the image bundles (`git` is installed in `Dockerfile.cortex`),
so a stock deploy syncs repositories out of the box. Public repositories need no token;
private ones need the PAT.

### Pointing `cortex-chat` at the daemon

`cortex-chat-v2` (`Dockerfile.chat`, port `3030`) renders the same UI over a live daemon
instead of its in-memory seed:

| Variable | Example | Purpose |
|---|---|---|
| `CORTEX_CHAT_CORTEX_URL` | `http://your-cortex-host:8787` | Daemon base URL; setting it switches the chat to remote mode |
| `CORTEX_CHAT_CORTEX_API_KEY` | `cortex_ro_…` (or `cortex_rw_…` to record/assert/forget) | Sent as `X-API-Key` on every `/v1/*` and proxied `/mcp` call |
| `CORTEX_CHAT_DEFAULT_SCOPE` | `scope:team` | Scope the UI opens on; defaults to `scope:private` |
| `CORTEX_CHAT_BASE_URL` | `https://your-openai-compatible-endpoint/v1` | Optional LLM endpoint for the Researcher + Streaming Writer loop |
| `CORTEX_CHAT_API_KEY` | `sk-your-key` | Key for that endpoint; never printed or sent to the browser |
| `CORTEX_CHAT_MODEL` | `your-model-id` | Model id for that endpoint |

Point `CORTEX_CHAT_CORTEX_URL` at the daemon's internal Coolify URL (or a public hostname) and
give the chat a `cortex_ro_` key for read-only deployments; use `cortex_rw_` only if the
Evidence drawer and `forget()` should write to the real graph. The chat's `/health` reports
`{"mode":"remote","cortexUrl":…}` and its `/mcp` is a proxy to the daemon, so an MCP client on
port 3030 reads exactly the graph the chat reads. Remote mode disables **Reset demo seed**, so
a click can never wipe an institution.

## Option B — importing a document tree from the host

`Dockerfile.cortex` creates `/data/imports` and sets `CORTEX_INGEST_DIR=/data/imports`, so
`cortex ingest-dir` (with no positional argument) imports from that path. Mount a host
directory read-only to scrape a folder you `scp` to the server — no rebuild needed. With the
compose file, set `CORTEX_IMPORT_DIR` and redeploy; for a standalone Dockerfile app, add the
mount as below.

### 1. Prepare the host directory (on the Coolify host)

The bind mount source must exist before the container starts, otherwise Docker creates it
`root:root` (or refuses, depending on the storage driver). Create it once:

```bash
ssh root@<coolify-host> 'mkdir -p /data/cortex-imports && chmod 755 /data/cortex-imports'
```

### 2. Copy the documents to the host

```bash
scp -r ./docs/* root@<coolify-host>:/data/cortex-imports/
```

Nested folders are fine: `ingest-dir` walks the tree recursively and skips `.git`,
`node_modules`, `dist` and dot-directories.

### 3. Bind-mount the host directory into the app (Coolify API)

Because a standalone `cortex-v2` is a Dockerfile (not compose) application, add the mount
through the `custom_docker_run_options` field. Look up the app UUID once:

```bash
export COOLIFY_URL='https://coolify.example.com'
export COOLIFY_TOKEN='<your-api-token>'          # Coolify → Keys & Tokens → API tokens

curl -s "$COOLIFY_URL/api/v1/applications" \
  -H "Authorization: Bearer $COOLIFY_TOKEN" \
  | jq -r '.[] | select(.name == "cortex-v2") | .uuid'
```

Then patch the app with the run option (read-only mount at `/data/imports`):

```bash
export APP_UUID='<uuid-from-previous-step>'

curl -s -X PATCH "$COOLIFY_URL/api/v1/applications/$APP_UUID" \
  -H "Authorization: Bearer $COOLIFY_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"custom_docker_run_options": "-v /data/cortex-imports:/data/imports:ro"}' \
  | jq '{uuid, name, custom_docker_run_options}'
```

Notes:
- Older Coolify releases expect the plural/array form
  `{"custom_docker_run_options": ["-v /data/cortex-imports:/data/imports:ro"]}`; if the PATCH
  returns a validation error, retry with the array.
- The field replaces the whole option string. If the app already has run options, append to
  them instead of overwriting: `"<existing options> -v /data/cortex-imports:/data/imports:ro"`.
- Prefer `:ro`: imports are read-only inputs, and a read-only mount cannot corrupt the host
  tree even if a parser misbehaves.
- In the Coolify UI the same value lives under the application's
  **General → Custom Docker Options** field.

### 4. Redeploy and verify the mount

Redeploy the app (Coolify UI **Redeploy**, or `POST /api/v1/deploy?uuid=$APP_UUID`), then:

```bash
curl -s "$COOLIFY_URL/api/v1/applications/$APP_UUID" \
  -H "Authorization: Bearer $COOLIFY_TOKEN" \
  | jq -r '.custom_docker_run_options'

# Inside the container (Coolify terminal, or docker exec on the host):
ls -la /data/imports
```

If the host directory is missing, the container still starts: the image already contains an
empty `/data/imports`, and with `:ro` a missing source is reported at start rather than
silently creating a writable directory. Run `mkdir -p /data/cortex-imports` on the host and
redeploy.

### 5. Run the import

From the Coolify terminal for `cortex-v2`:

```bash
cortex ingest-dir --json                 # uses CORTEX_INGEST_DIR=/data/imports
# or explicitly, with structural chunking and graph work orders:
cortex ingest-dir /data/imports --chunk --work-orders --json
```

The JSON envelope is `{ files, evidence, failed, elapsedMs, failures, evidenceIds, … }`.
Re-running is idempotent: identical content deduplicates, so a scheduled re-import of the
same tree only records new or changed documents.

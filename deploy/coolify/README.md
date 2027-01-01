# Cortex v2 — Coolify deployment

Two independent services from the same `v2` branch:

| App | Dockerfile | Port | What it is |
|---|---|---|---|
| **cortex-v2** | `deploy/coolify/Dockerfile.cortex` | `8787` | Full Cortex v2 CLI daemon: `/ui` Graph Explorer & Curator Workbench, `/health`, `/v1/*`, `/mcp` (`2026-07-28`), persistent `/data` volume |
| **cortex-chat-v2** | `deploy/coolify/Dockerfile.chat` | `3030` | Forkable Pi-SDK + Cortex v2 example frontend: cited answers, `why()` tree, contested claims, `forget()` crypto-shred, `AS OF` time travel, `/mcp` |

`cortex-v2` boots out of the box in **Tier A — Basic**: SQLite FTS5 + the zero-LLM structural
Auto-KG + HippoRAG-2 PPR + the **built-in CPU cross-feature reranker, on by default**. That is one
green light (`[Rerank (CPU)]`), zero API keys and zero outbound sockets. The same image scales to
**Tier D — Full Stack** purely by setting environment variables — every rung is an env edit, never a
migration, re-index or re-upload — and unsetting a variable steps back down with every derived
artifact intact. The normative ladder is
[`docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](../../docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md).

## PDF extraction and Docling options

PDFs split into two classes, and the deploy shape decides which one is covered:

| Deploy shape | Bundles | Text and CID-encoded PDFs | Scanned / image-only PDFs |
|---|---|---|---|
| Standalone `deploy/coolify/Dockerfile.cortex` | `poppler-utils` (`pdftotext`, `pdfimages`, `pdftoppm`) **and** `tesseract-ocr` (`deu` + `eng`) | Extracted natively, no network | Bounded 10-page-batched local OCR out of the box |
| Either Compose variant below | `poppler-utils`, `tesseract-ocr` **and** the `docling-serve-cpu` sidecar | Extracted natively | OCR + layout through the sidecar |
| Standalone image + `DOCLING_SERVICE_URL` | `poppler-utils`, `tesseract-ocr`, remote Docling | Extracted natively | OCR + layout on that remote service |

The standalone image deliberately keeps Docling out: the sidecar plus its layout/OCR weights is
hundreds of megabytes to multiple gigabytes, which is the wrong trade for a daemon that mostly
reads text. It now bundles **both** `poppler-utils` and `tesseract-ocr` (`eng` + `deu`) so a
standalone Dockerfile app reads scans without a sidecar: `pdftotext -layout` handles text-native
and CID-encoded PDFs, `pdfimages` feeds embedded-image extraction, and `pdftoppm` +
`tesseract -l deu+eng` power the bounded 10-page-batched local OCR pass. Server-side local OCR
defaults to enabled whenever `DOCLING_SERVICE_URL` is unset (pass `ocr: false` to disable); when
`pdftoppm`/`tesseract` are installed (bundled here), scanned PDFs are OCR'd natively, and when
those binaries are absent OCR skips silently (`ENOENT`) and the file fails closed with `422
pdf.no_extractable_text`.

Docling remains the optional high-fidelity path for layout, tables and heavy OCR. For scanned or
image-only PDFs, pick what fits the deployment:

- **(a) Deploy with `deploy/coolify/docker-compose.yml`.** It starts `docling-serve-cpu` beside `cortex` and
  wires `DOCLING_SERVICE_URL` to it; the sidecar section under Option A covers the model cache and
  thread budget.
- **(b) Point `DOCLING_SERVICE_URL` at an external Docling service** you already operate, for example
  `DOCLING_SERVICE_URL=https://your-docling-host/v1/convert/file`. Nothing else changes; the daemon
  sends only the document and reads back the conversion.
- **(c) Rely on the bundled local OCR** (`poppler-utils` + `tesseract-ocr`) or parse off-box with
  `cortex ingest-dir <dir|zip> --daemon <url> --local-parse --ocr` on a machine that has its own
  OCR stack. The `--local-parse` flag keeps parsing on the ingest client and `--ocr` enables it for
  rasters.
- **(d) Use the optional external OCR role** via `CORTEX_OCR_MODEL` + `CORTEX_OCR_BASE_URL` (and
  `CORTEX_OCR_API_KEY` if needed). In Compose, also set `DOCLING_SERVICE_URL=` (explicit empty) to
  disable calls to Docling so scanned/mixed PDFs go through native extraction + external
  OCR.

Text-native extraction keeps working in every shape, so a text PDF never needs Docling; Docling is
only for layout/tables and heavy OCR.

## Option A — Compose with persistent volumes

In Coolify, select **Docker Compose** and set the Git-backed Compose file path to **one** of these files:

| Ingress | File | Services |
|---|---|---|
| Existing LAN or TLS reverse proxy (default) | [`deploy/coolify/docker-compose.yml`](docker-compose.yml) | `cortex`, `docling` only. No `TS_*` variables, tailnet node, config or state volume. |
| Tailscale HTTPS | [`deploy/coolify/docker-compose.tailscale.yml`](docker-compose.tailscale.yml) | `cortex`, `docling`, `tailscale`. Supply `TS_AUTHKEY` for enrollment. The file sets `TS_HOSTNAME=cortex`, mounts `ts_serve` and persists `tailscale-state`. |

Both build `deploy/coolify/Dockerfile.cortex` from the repository root. The default file resolves
`../..` relative to its own directory. Keep the repository checkout available during the build.
For the existing Tailscale file, use the repository root as the Compose project directory
(`docker compose --project-directory . -f deploy/coolify/docker-compose.tailscale.yml config`).
The repository-root `docker-compose.coolify.yml` and both files above now share the same
`CORTEX_HEALTH_KEY`-aware `/health` probe and default `mem_limit` / `memswap_limit` bounds.

### Memory bounds, swap sizing and small-host concurrency

`Dockerfile.cortex` starts the daemon with `bun --smol`, sets a container `HEALTHCHECK` against
`http://127.0.0.1:8787/health` (sending `X-API-Key: $CORTEX_HEALTH_KEY` whenever `CORTEX_HEALTH_KEY`
is non-empty), and `cortex serve` automatically derives a cgroup-aware `maxVectorSlabBytes` cap
(15 % of the cgroup memory limit — or host RAM when uncapped — clamped to `64 MiB`–`512 MiB`) plus a
soft RSS cache-shedding guard at 80 % of the effective limit. Override the slab ceiling explicitly
with `CORTEX_MAX_VECTOR_SLAB_BYTES` (e.g. `256m`) or `--max-vector-slab-bytes`.

All three Compose files (`docker-compose.coolify.yml`, `deploy/coolify/docker-compose.yml` and
`deploy/coolify/docker-compose.tailscale.yml`) apply overridable memory and swap caps to both
`cortex` and `docling`:

| Variable | Default | Purpose |
|---|---|---|
| `CORTEX_MEM_LIMIT` | `3g` | Hard RAM ceiling for the `cortex` service (`mem_limit`) |
| `CORTEX_MEMSWAP_LIMIT` | `4g` | Combined RAM + swap ceiling for `cortex` (`memswap_limit`; 1 GiB swap headroom above `3g`) |
| `CORTEX_MEM_SWAPPINESS` | `10` | Low swap preference for `cortex` (`mem_swappiness`) |
| `DOCLING_MEM_LIMIT` | `3g` | Hard RAM ceiling for `docling` (`mem_limit`) |
| `DOCLING_MEMSWAP_LIMIT` | `4g` | Combined RAM + swap ceiling for `docling` (`memswap_limit`) |
| `DOCLING_MEM_SWAPPINESS` | `10` | Low swap preference for `docling` (`mem_swappiness`) |
| `CORTEX_MAX_VECTOR_SLAB_BYTES` | auto (15 %, `64m`–`512m`) | Explicit override for the in-memory vector slab budget |

Operator checklist for 4–8 GiB hosts:

- **Provision 4–6 GiB of host swap** as a safety net alongside the container `mem_limit` so transient
  bursts degrade gently instead of locking up SSH or triggering host-wide OOM kills.
- **Coolify standalone Dockerfile apps:** Compose `mem_limit` applies only to Docker Compose apps.
  For a single-app Dockerfile deployment in Coolify, set the container memory limit (`3072M`),
  swap limit (`4096M`) and swappiness (`10`) in **Resource Limits** inside Coolify so the cgroup
  limit is visible to `cortex serve`.
- **Small-host concurrency guardrails:** on a 4–8 GiB VPS (especially with 2048-d remote embeddings
  or remote LLM enrichment), keep concurrency conservative:

  ```bash
  CORTEX_INGEST_CONCURRENCY=2
  CORTEX_EMBED_CONCURRENCY=2
  CORTEX_ENRICH_CONCURRENCY=1
  CORTEX_OCR_CONCURRENCY=1
  CORTEX_VISION_CONCURRENCY=1
  CORTEX_AUTO_ENRICH=off
  ```

- **Authenticated `/health` probes (both auth modes):** when `CORTEX_REQUIRE_API_KEY=on` (or an active
  scoped key exists), `GET /health` returns HTTP `401` without `X-API-Key`. Set `CORTEX_HEALTH_KEY`
  to an active read key (`cortex_ro_…`) so both the Dockerfile `HEALTHCHECK` and Compose healthcheck
  send `X-API-Key: $CORTEX_HEALTH_KEY` and verify full `200 /health`. If neither `CORTEX_HEALTH_KEY`
  nor `CORTEX_API_KEY` is configured yet during an upgrade, the shipped probe falls back to `GET /`
  (HTTP `200`) when `/health` returns `401`, avoiding a restart loop while still failing if the
  daemon is down. Inspect live RSS, cgroup cap, slab reservation, `inFlight` counts and concurrency
  via `GET /health` (`memory` block), `GET /v1/memory`, or `cortex doctor`.
- **Safe in-place upgrade & rollback (`v2.3.6` ↔ `v2.3.7`):** `v2.3.7` introduces zero SQLite schema
  or on-disk data-format changes; existing `/data` volumes upgrade in place and can roll back to
  `v2.3.6` cleanly (still back up the volume before upgrading).

| Mount | Why |
|---|---|
| `cortex-v2-data:/data` | SQLite database (`/data/cortex.db`), scoped API keys, GitHub clones under `/data/repos`, audit chain. Survives redeploys, rebuilds and image upgrades. |
| `${CORTEX_IMPORT_DIR:-/data/cortex-imports}:/data/imports:ro` | Optional read-only host directory for `cortex ingest-dir`; create it on the host first (`mkdir -p`) |
| `docling-models:/root/.cache` | Docling sidecar cache (separate `docling` service) — keeps downloaded OCR/layout weights across redeploys |
| `${CORTEX_PORT_MAPPING:-18788}:8787` | Host port; keep Coolify's proxy (or your own TLS terminator) in front |

### Reverse proxy and switching an existing project

Forward the entire HTTPS origin to the Cortex host's published port (default `18788`). Preserve
the paths `/`, `/health`, `/v1/*`, `/mcp` and `/ui/*`, request methods, authentication headers,
cookies and streaming responses. TLS terminates at your proxy. If it already forwards this port,
no routing or firewall change is needed. Both services use `restart: unless-stopped`.

1. Keep the **same Coolify resource, Compose project name and volume mappings**. Check the actual
   `/data` mount before switching; Compose normally prefixes `cortex-v2-data` with the project name.
   A different project can create a new empty volume. No migration or volume recreation is needed.
2. Change the Git-backed file path to `deploy/coolify/docker-compose.yml` and keep the existing
   `CORTEX_*` and Docling settings. For a manual deployment from the repository root, use the
   existing project name explicitly when switching:

   ```sh
   export COMPOSE_PROJECT_NAME=your-existing-project
   docker compose -f deploy/coolify/docker-compose.yml config --quiet
   docker compose -f deploy/coolify/docker-compose.yml config --services
   docker compose -f deploy/coolify/docker-compose.yml up -d
   docker compose -f deploy/coolify/docker-compose.yml ps
   ```

3. Confirm `cortex` and `docling` are healthy and `/data` uses the original volume. The Cortex
   healthcheck sends `X-API-Key` every 10 seconds. When authentication is required, set
   `CORTEX_HEALTH_KEY` to an existing active read key; the variable does not create a key.
   Check for HTTP 200 directly and through your proxy, then sign in to `/ui`, read `/v1/scopes`
   and run `tools/list` through your MCP client at `/mcp`.

   ```sh
   curl -fsS -H "X-API-Key: ${CORTEX_HEALTH_KEY}" "http://127.0.0.1:${CORTEX_PORT_MAPPING:-18788}/health"
   curl -fsS -H "X-API-Key: ${CORTEX_HEALTH_KEY}" "https://cortex.example.org/health"
   ```

4. A previous sidecar may remain as an orphan. After verifying the proxy, retire only that old
   service if the platform did not remove it. Optionally remove unused `TS_AUTHKEY` and
   `TS_HOSTNAME` settings and the old tailnet device. Preserve the data volumes; do not run
   `down -v`. To retain tailnet ingress, keep the explicit Tailscale file instead.

### Bundled Docling sidecar

The compose file starts a second service, `docling`
(`quay.io/docling-project/docling-serve-cpu:latest`) — the official Docling conversion server for OCR
and layout analysis of scanned or complex PDFs. Cortex calls it over the compose network at
`DOCLING_SERVICE_URL`, which this compose file defaults to
`http://docling:5001/v1/convert/file`. Setting `DOCLING_SERVICE_URL=` (explicit empty) disables
calls to Docling but still starts the service: scanned and mixed PDFs then use native extraction plus the
external OCR role (`CORTEX_OCR_*`) when configured. Remove the `docling` service and its
`DOCLING_SERVICE_URL` line to run daemon-only: text-native extraction still works, and scanned PDFs
fall back to the image's bundled bounded local OCR (`pdftoppm` + `tesseract -l deu+eng`).

- **Model cache persists.** Docling downloads its layout/OCR weights into `/root/.cache`, mounted as
  the named `docling-models` volume, so a redeploy reuses them instead of downloading again.
- **Thread budget.** `DOCLING_OMP_THREADS` (default `4`) becomes `OMP_NUM_THREADS` inside the
  sidecar; size it to the cores you can spare next to SQLite, not to the whole box.
- **Boot is non-blocking.** `cortex` has no `depends_on` on `docling` and never waits for its
  healthcheck (Docling warms its model cache for minutes on first start). Cortex is answering in
  seconds; a conversion requested before Docling is ready fails that one request with a warning, and
  re-running the ingest retries it. `docling` carries its own healthcheck with a 120 s start period
  and `restart: unless-stopped`, so it converges in the background.

Back up the volume, not the container — Coolify prefixes the name with the project slug:

```bash
docker run --rm -v <project>_cortex-v2-data:/data -v "$PWD":/backup \
  docker.io/library/alpine:3.20 tar czf /backup/cortex-data.tgz -C /data .
```

### From Tier A to Tier D — variables only

| Tier | Adds | Header lights | Marginal cost |
|---|---|---|---|
| **A** Basic (default) | FTS5 + Auto-KG + PPR + built-in CPU reranker | `[🟢 Rerank (CPU)] [⚪ Embeddings] [⚪ LLM Graph]` | 0 keys, 0 sockets |
| **B** Improved | `CORTEX_RERANK_MODEL=<model>` → dedicated `/v1/rerank` | `[🟢 Rerank (GPU)] [⚪ Embeddings] [⚪ LLM Graph]` | 15–250 ms per opted-in recall, zero ingest cost |
| **C** Embeddings | `CORTEX_EMBEDDING_MODEL=<model>` for a remote model, or `cpu` / an ONNX preset (`granite-97m`) for local CPU | `[🟢 Rerank] [🟢 Embeddings] [⚪ LLM Graph]` | embed tokens + one backfill |
| **D** Full Stack | `CORTEX_INGEST_MODEL=<model>` + concurrency | `[🟢 Rerank] [🟢 Embeddings] [🟢 LLM Graph (Nx)]` | ingest tokens, bounded by `CORTEX_INGEST_CONCURRENCY` |

The `(Nx)` is the concurrency actually configured (`2` → `2x`, `32` → `32x`), so the light never
claims throughput the box does not have. A rerank endpoint that fails its probe reads
`[🟠 Rerank (degraded)]`, falls back to the built-in CPU reranker and records
`stats.models.rerank.fallback` rather than claiming a green light. Every step is independent and
reversible: unset the variable and the arm reports `skipped` with a reason
(`embedding_unconfigured`, `ingest_unconfigured`) while vectors, LLM nodes/edges and their claim sets
stay exactly where they were.

#### Shared provider — set two variables, wire every role

Set `CORTEX_LLM_BASE_URL` and `CORTEX_LLM_API_KEY` **once**. `CORTEX_RERANK_MODEL`,
`CORTEX_EMBEDDING_MODEL`, `CORTEX_INGEST_MODEL` and `CORTEX_DECISION_MODEL` inherit that pair
automatically, so one Ollama, vLLM, LiteLLM, OpenRouter or OpenAI endpoint serves the whole stack —
only the OpenAI-compatible shape is assumed.

Full Stack environment for Coolify (placeholders — substitute your own):

```bash
# Shared provider: set once, inherited by every role below
CORTEX_LLM_BASE_URL=https://your-openai-compatible-endpoint/v1
CORTEX_LLM_API_KEY=sk-your-key

# Tier B — rerank (a remote model id for GPU rerank, `cpu` or unset for built-in CPU; `CORTEX_RERANK=off` disables)
CORTEX_RERANK_MODEL=your-rerank-model

# Tier C — embeddings
CORTEX_EMBEDDING_MODEL=your-embedding-model
# CORTEX_EMBEDDING_DIM=2048        # optional; auto-detected from the first response when unset
CORTEX_EMBED_CONCURRENCY=4         # optional, default 4

# Tier D — parallel LLM graph, belief and community enrichment
CORTEX_INGEST_MODEL=your-ingest-model
CORTEX_INGEST_CONCURRENCY=2        # 2 for rate-limited APIs, 16–32 on a local GPU server
CORTEX_AUTO_ENRICH=on              # optional; off = start enrichment from /ui or POST /v1/enrich
```

That is the whole configuration — nothing else is required to reach Tier D, and deleting these lines
returns the deployment to Tier A without touching the volume. The repository-root `.env.example`
carries the same block commented out, ready to copy.

#### Per-role overrides

Resolution is strict and total: a role-specific `CORTEX_<ROLE>_BASE_URL` / `_API_KEY` wins, else the
shared pair applies, else the role is **OFF**. Absent means absent — no vendor URL is invented and an
empty key is never sent as a bearer. Keep the overrides for deployments that split roles across
hosts:

| Role | Overrides that win over the shared pair |
|---|---|
| Embeddings | `CORTEX_EMBEDDING_BASE_URL`, `CORTEX_EMBEDDING_API_KEY` |
| Rerank | `CORTEX_RERANK_BASE_URL`, `CORTEX_RERANK_API_KEY` |
| Ingest (LLM graph) | `CORTEX_INGEST_BASE_URL`, `CORTEX_INGEST_API_KEY` |
| Decision | `CORTEX_DECISION_BASE_URL`, `CORTEX_DECISION_API_KEY` |
| Vision (image captions) | `CORTEX_VISION_BASE_URL`, `CORTEX_VISION_API_KEY`, `CORTEX_VISION_CONCURRENCY` |

Optional per-role blocks, all commented out in `.env.example` and forwarded empty by both compose
files (empty = off, zero network):

```bash
# Vision role — image captions (falls back to a vision-capable CORTEX_INGEST_MODEL when unset)
CORTEX_VISION_MODEL=your-vision-model
CORTEX_VISION_BASE_URL=https://your-vision-endpoint/v1   # optional; inherits shared pair when unset
CORTEX_VISION_API_KEY=your-vision-key
CORTEX_VISION_CONCURRENCY=4

# External OCR role — scanned/mixed PDFs. Requires its own CORTEX_OCR_BASE_URL;
# it never falls back to CORTEX_LLM_BASE_URL.
CORTEX_OCR_MODEL=Nemotron-3.5-Parse
CORTEX_OCR_BASE_URL=http://your-ocr-endpoint:8000/v1
CORTEX_OCR_API_KEY=                       # optional
CORTEX_OCR_PROFILE=nemotron-parse         # nemotron-parse | generic-markdown (auto-detected from model name when unset)
CORTEX_OCR_CONCURRENCY=4
CORTEX_OCR_DPI=150
CORTEX_OCR_MAX_PAGES=200
CORTEX_OCR_TIMEOUT_MS=60000
CORTEX_OCR_PROMPT=                        # optional custom prompt override
```

To route scans to the external OCR role instead of the bundled Docling sidecar in Compose, set
`DOCLING_SERVICE_URL=` to the explicit empty value: unset keeps the default
`http://docling:5001/v1/convert/file`, while explicit empty disables Docling and sends scanned or
mixed PDFs through native extraction + external OCR.

Setting a remote model with no resolvable base URL fails fast at startup instead of silently
dropping back to Tier A. `CORTEX_RERANK`, `CORTEX_BUILDER_*` and `CORTEX_ENRICH_CONCURRENCY` remain
accepted as compatibility aliases for existing deployments.

### Verifying the lights and upgrading an existing volume in place

`GET /health` returns a `capabilities` object — `tier`, `reranker`, `embeddings`, `llmIngestion` —
plus model space ids only, never endpoints or keys. `/ui` renders the same data as a 3-light header
(`Rerank (CPU/GPU)`, `Embeddings`, `LLM Graph (Nx)`). A light turns green only after a successful
probe or a completed artifact, so a dead endpoint reads degraded instead of falsely green.

```bash
curl -s http://your-cortex-host:8787/health | jq '.capabilities'
```

Existing Tier A/B data upgrades **in place with zero re-upload**:

| Action | Endpoint | What it does |
|---|---|---|
| Backfill embeddings | `POST /v1/reembed` | Walks stored evidence in bounded batches, writes vectors beside the existing rows, and flips the scope's active `embedder_id` only when the batch completes. Idempotent and resumable. |
| Enrich graph | `POST /v1/enrich` | Parallel LLM graph extraction, belief ingestion and community summarisation; checkpointed per chunk, so a re-run processes only new or changed content. |

Both are non-blocking (a job id returns immediately) and the same two actions live in the collapsible
stack drawer behind the header lights in `/ui` — **Enrich graph with LLM** and **Backfill
embeddings** — with live `{done, total, skipped, errors, state}` progress. Enrichment needs
`CORTEX_INGEST_MODEL`; the backfill needs an embedding role — each action names the missing variable
instead of failing silently.

### Requiring an API key

First run is deliberately open: with zero active API keys in SQLite and `CORTEX_API_KEY`
unset, the daemon answers unauthenticated local/LAN calls so `/ui` onboarding works. Mint a
key in **Step 3 → API Keys** (or `POST /v1/keys` with an admin token), then set
`CORTEX_REQUIRE_API_KEY=on` and `CORTEX_HEALTH_KEY` in the deployment environment and
redeploy. Both variants above forward these settings. From then on every `/v1/*`
and `/mcp` call must present `X-API-Key` or `Authorization: Bearer …`, and the key's role
(`cortex_ro_` / `cortex_in_` / `cortex_rw_` / `cortex_ad_`) plus scope allowlist is enforced
per request. Presenting any key also enables enforcement for that request, even with the
variable unset.

`/ui` itself is gated by the same rule: once enforcement is on, an anonymous browser gets the
Sign-In page and enters the key (or a password) at `POST /ui/login`; the daemon returns a
signed, 7-day `cortex_ui_session` cookie (`HttpOnly; SameSite=Lax`), the workspace loads, and
**Sign out** in the top bar clears it. A keyless loopback install still opens `/ui` with zero
login friction.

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

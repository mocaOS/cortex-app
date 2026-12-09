# Cortex v2 — Coolify deployment

Two independent Dockerfile applications from the same `v2` branch:

| App | Dockerfile | Port | What it is |
|---|---|---|---|
| **cortex-v2** | `deploy/coolify/Dockerfile.cortex` | `8787` | Full Cortex v2 CLI daemon: `/ui` Graph Explorer & Curator Workbench, `/health`, `/v1/*`, `/mcp` (`2026-07-28`), persistent `/data` volume |
| **cortex-chat-v2** | `deploy/coolify/Dockerfile.chat` | `3030` | Forkable Pi-SDK + Cortex v2 example frontend: cited answers, `why()` tree, contested claims, `forget()` crypto-shred, `AS OF` time travel, `/mcp` |

The daemon is zero-key by default (Tier 0 local deterministic embedder + FTS5 + PPR). Set the
optional env vars from `docs/v2/09-MODELS-AND-MULTIMODAL.md` to attach the full 4-model stack.

## Importing a document tree from the host

`Dockerfile.cortex` creates `/data/imports` and sets `CORTEX_INGEST_DIR=/data/imports`, so
`cortex ingest-dir` (with no positional argument) imports from that path. Mount a host
directory read-only to scrape a folder you `scp` to the server — no rebuild needed.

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

Because `cortex-v2` is a Dockerfile (not compose) application, add the mount through the
`custom_docker_run_options` field. Look up the app UUID once:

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


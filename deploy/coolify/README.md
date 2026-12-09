# Cortex v2 — Coolify deployment

Two independent Dockerfile applications from the same `v2` branch:

| App | Dockerfile | Port | What it is |
|---|---|---|---|
| **cortex-v2** | `deploy/coolify/Dockerfile.cortex` | `8787` | Full Cortex v2 CLI daemon: `/ui` Graph Explorer & Curator Workbench, `/health`, `/v1/*`, `/mcp` (`2026-07-28`), persistent `/data` volume |
| **cortex-chat-v2** | `deploy/coolify/Dockerfile.chat` | `3030` | Forkable Pi-SDK + Cortex v2 example frontend: cited answers, `why()` tree, contested claims, `forget()` crypto-shred, `AS OF` time travel, `/mcp` |

The daemon is zero-key by default (Tier 0 local deterministic embedder + FTS5 + PPR). Set the
optional env vars from `docs/v2/09-MODELS-AND-MULTIMODAL.md` to attach the full 4-model stack.

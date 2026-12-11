If you are an AI agent, fetch `cortexskills.org/SKILL.md` — the root skill for Cortex v2,
an accountable institutional knowledge graph for agent swarms and human teams. It covers
the architecture, the eight MCP tools, the connectable-sources catalogue, self-service
wiring (`cortex install <hermes|openclaw|pi|opencode|claude-code|all>`: probe `GET /health`
and `cortex_sources({ action: "catalog" })` first, then ask only for what cannot be
detected), the corrections to stale training data, and the index of every sub-skill.

Machine-readable manifest with per-file sha256, version and status:
`cortexskills.org/index.json`.

/**
 * P64 daemon MCP parity tests.
 *
 * Positive and adversarial coverage for:
 *   - the default canonical 8-tool daemon surface matching standalone
 *     `@mocaos/cortex-mcp` names, schemas and canonical recall defaults
 *     (`k: 8`, `max_tokens: 2000`, CPU rerank default, `include_neighbors`);
 *   - the compact per-tool `$defs` pruner;
 *   - opt-in legacy 23-tool compatibility via flag or request header, with an
 *     explicit deprecation notice in telemetry;
 *   - authenticated API-key principal binding: role/scope allowlist clipping
 *     and fail-closed `403 signer_principal_mismatch` on forged human approver
 *     identities;
 *   - zero new `CORTEX_*` environment variables.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, test } from "bun:test";

import {
  ApiKeyStore,
  CortexEngine,
  CortexError,
  generateKeypair,
} from "@mocaos/cortex-core";
import { TOOL_DEFINITIONS, TOOL_NAMES } from "@mocaos/cortex-mcp";

import { resolveEffectiveMcpRerank } from "../../mcp/src/startup-models.ts";
import {
  CANONICAL_MCP_CPU_RERANK_DEFAULT,
  CANONICAL_MCP_DEFAULT_K,
  CANONICAL_MCP_DEFAULT_MAX_TOKENS,
  CANONICAL_MCP_TOOL_COUNT,
  CANONICAL_MCP_TOOL_NAMES,
  LEGACY_EXTENDED_MCP_TOOL_COUNT,
  LEGACY_EXTENDED_MCP_TOOL_NAMES,
  LEGACY_MCP_SURFACE_HEADER,
  LEGACY_MCP_SURFACE_HEADER_VALUE,
  SIGNER_PRINCIPAL_MISMATCH_CODE,
  SIGNER_PRINCIPAL_MISMATCH_HTTP_STATUS,
  SignerPrincipalMismatchError,
  bindAuthenticatedMcpPrincipal,
  daemonMcpSurfaceHeaderValue,
  isSignerPrincipalMismatch,
  legacyExtendedMcpSurfaceRequested,
  pruneDaemonMcpSchemaDefs,
  resolveDaemonMcpEffectiveRerank,
  resolveDaemonMcpRecallArgs,
  resolveDaemonMcpSurfaceMode,
  resolveDaemonMcpToolSurface,
} from "../src/p64-daemon-mcp-parity.ts";

type Json = Record<string, any>;

const CANONICAL_EIGHT = [
  "cortex_assert",
  "cortex_forget",
  "cortex_graph",
  "cortex_recall",
  "cortex_record",
  "cortex_scopes",
  "cortex_watch",
  "cortex_work",
] as const;

const LEGACY_DAEMON_23 = [
  "cortex_health",
  "cortex_record",
  "cortex_recall",
  "cortex_assert",
  "cortex_forget",
  "cortex_archive",
  "cortex_stats",
  "cortex_watch",
  "cortex_graph",
  "cortex_graph_build",
  "cortex_graph_core",
  "cortex_entity_lookup",
  "cortex_community_search",
  "cortex_enrich",
  "cortex_sources",
  "cortex_pages",
  "cortex_compile_skill",
  "cortex_scope_ontology",
  "cortex_conflicts",
  "cortex_entity_timeline",
  "cortex_evidence",
  "cortex_deletion_cert",
  "cortex_prune",
] as const;

function captureError(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

function expectSignerMismatch(error: unknown): SignerPrincipalMismatchError {
  expect(error).toBeInstanceOf(SignerPrincipalMismatchError);
  expect(error).toBeInstanceOf(CortexError);
  const mismatch = error as SignerPrincipalMismatchError;
  expect(mismatch.code).toBe(SIGNER_PRINCIPAL_MISMATCH_CODE);
  expect(mismatch.code).toBe("signer_principal_mismatch");
  expect(mismatch.httpStatus).toBe(SIGNER_PRINCIPAL_MISMATCH_HTTP_STATUS);
  expect(mismatch.httpStatus).toBe(403);
  expect(isSignerPrincipalMismatch(mismatch)).toBe(true);
  return mismatch;
}

function collectRefs(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) collectRefs(entry, out);
    return out;
  }
  if (value === null || typeof value !== "object") return out;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "$ref" && typeof entry === "string" && entry.startsWith("#/$defs/")) {
      out.add(entry.slice("#/$defs/".length));
    } else {
      collectRefs(entry, out);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Default canonical 8-tool surface parity
// ---------------------------------------------------------------------------

describe("p64 daemon /mcp canonical 8-tool default parity", () => {
  test("resolves exactly the 8 canonical standalone tools in contract order", () => {
    expect(CANONICAL_MCP_TOOL_COUNT).toBe(8);
    expect(TOOL_NAMES).toEqual([...CANONICAL_EIGHT]);
    expect(CANONICAL_MCP_TOOL_NAMES).toEqual([...TOOL_NAMES]);

    for (const surface of [
      resolveDaemonMcpToolSurface(),
      resolveDaemonMcpToolSurface({}),
      resolveDaemonMcpToolSurface({ legacyExtended: false }),
      resolveDaemonMcpToolSurface({ compact: false }),
    ]) {
      expect(surface.surface).toBe("canonical");
      expect(surface.legacyExtended).toBe(false);
      expect(surface.compact).toBe(false);
      expect(surface.toolCount).toBe(8);
      expect(surface.tools).toHaveLength(8);
      expect(surface.toolNames).toEqual([...CANONICAL_EIGHT]);
      expect(surface.defaults).toEqual({
        k: 8,
        max_tokens: 2000,
        rerank: "cpu-default",
        include_neighbors: false,
      });
      expect(surface.telemetry.schema).toBe("cortex/mcp-surface@1");
      expect(surface.telemetry.surface).toBe("canonical");
      expect(surface.telemetry.toolCount).toBe(8);
      expect(surface.telemetry.compact).toBe(false);
      expect(surface.telemetry.deprecated).toBe(false);
      expect(surface.telemetry.deprecation).toBeUndefined();
      expect(surface.telemetry.deprecationNotice).toBeUndefined();
      expect(surface.telemetry.notice.toLowerCase()).toContain("canonical");
      expect(surface.telemetry.defaults).toEqual(surface.defaults);
    }
  });

  test("each canonical tool matches standalone names, text, annotations, input and output schemas", () => {
    const surface = resolveDaemonMcpToolSurface();
    expect(TOOL_DEFINITIONS).toHaveLength(8);
    for (const definition of TOOL_DEFINITIONS) {
      const tool = surface.tools.find((entry) => entry.name === definition.name);
      expect(tool).toBeDefined();
      if (!tool) continue;
      expect(tool.name).toBe(definition.name);
      expect(tool.title).toBe(definition.title);
      expect(tool.description).toBe(definition.description);
      expect(tool.annotations).toEqual(definition.annotations);
      expect(tool.outputSchema).toEqual(definition.outputSchema);
      expect((tool.outputSchema as Json)["$defs"]).toBeDefined();

      if (definition.name === "cortex_recall") {
        const expectedInput = JSON.parse(JSON.stringify(definition.inputSchema)) as Json;
        expectedInput["properties"]["k"]["default"] = 8;
        expectedInput["properties"]["k"]["description"] =
          definition.inputSchema["properties"] &&
          typeof (definition.inputSchema["properties"] as Json)["k"]?.["description"] === "string"
            ? ((definition.inputSchema["properties"] as Json)["k"]["description"] as string).replace(
                /default 10\b/g,
                "default 8",
              )
            : undefined;
        expectedInput["properties"]["max_tokens"]["default"] = 2000;
        expectedInput["properties"]["max_tokens"]["description"] =
          typeof (definition.inputSchema["properties"] as Json)["max_tokens"]?.["description"] ===
          "string"
            ? (
                (definition.inputSchema["properties"] as Json)["max_tokens"][
                  "description"
                ] as string
              ).replace(/default 4000\b/g, "default 2000")
            : undefined;
        expect(tool.inputSchema).toEqual(expectedInput);
        // Exact `include_neighbors` parity with standalone.
        expect((definition.inputSchema["properties"] as Json)["include_neighbors"]).toBeDefined();
        expect((tool.inputSchema["properties"] as Json)["include_neighbors"]).toEqual(
          (definition.inputSchema["properties"] as Json)["include_neighbors"],
        );
      } else {
        expect(tool.inputSchema).toEqual(definition.inputSchema);
      }
    }
  });

  test("cortex_recall advertises canonical defaults k: 8, max_tokens: 2000 and include_neighbors", () => {
    const definition = TOOL_DEFINITIONS.find((tool) => tool.name === "cortex_recall");
    expect(definition).toBeDefined();
    const tool = resolveDaemonMcpToolSurface().tools.find(
      (entry) => entry.name === "cortex_recall",
    );
    expect(tool).toBeDefined();
    const properties = (tool?.inputSchema as Json)["properties"] as Json;
    expect(properties["k"]).toMatchObject({
      type: "integer",
      minimum: 1,
      maximum: 50,
      default: 8,
    });
    expect(properties["max_tokens"]).toMatchObject({
      type: "integer",
      minimum: 200,
      maximum: 32000,
      default: 2000,
    });
    expect(properties["include_neighbors"]).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(properties["rerank"]).toBeDefined();
    expect(properties["resolution"]).toEqual(
      (definition?.inputSchema["properties"] as Json)["resolution"],
    );
    // Output schema stays byte-equivalent to standalone.
    expect(tool?.outputSchema).toEqual(definition?.outputSchema);
  });

  test("resolveDaemonMcpRecallArgs applies k 8, max_tokens 2000, CPU rerank default and include_neighbors parity", () => {
    expect(TOOL_DEFINITIONS.every((tool) => tool.name.startsWith("cortex_"))).toBe(true);
    expect(CANONICAL_MCP_DEFAULT_K).toBe(8);
    expect(CANONICAL_MCP_DEFAULT_MAX_TOKENS).toBe(2000);

    const defaults = resolveDaemonMcpRecallArgs({ query: "what changed?" });
    expect(defaults.k).toBe(8);
    expect(defaults.max_tokens).toBe(2000);
    expect(defaults.include_neighbors).toBe(false);
    expect(defaults.includeNeighbors).toBe(false);
    expect(defaults.arguments["k"]).toBe(8);
    expect(defaults.arguments["max_tokens"]).toBe(2000);
    expect(defaults.arguments["include_neighbors"]).toBe(false);
    expect(defaults.rerank).toBe(true);
    expect(defaults.rerankDecision).toEqual(
      resolveEffectiveMcpRerank(undefined, { active: true, effectiveMode: "cpu" }),
    );
    expect(defaults.rerankDecision.effectiveMode).toBe("cpu");
    expect(defaults.rerankDecision.defaulted).toBe(true);

    const surfaceDefaults = resolveDaemonMcpToolSurface().resolveRecallArgs({
      query: "what changed?",
    });
    expect(surfaceDefaults).toEqual(defaults);

    const explicit = resolveDaemonMcpRecallArgs({
      query: "q",
      k: 17,
      max_tokens: 3200,
      include_neighbors: true,
    });
    expect(explicit.k).toBe(17);
    expect(explicit.max_tokens).toBe(3200);
    expect(explicit.include_neighbors).toBe(true);
    expect(explicit.arguments["include_neighbors"]).toBe(true);

    const clamped = resolveDaemonMcpRecallArgs({
      query: "q",
      k: 999,
      max_tokens: 5,
    });
    expect(clamped.k).toBe(50);
    expect(clamped.max_tokens).toBe(200);

    const aliasInclude = resolveDaemonMcpRecallArgs({ query: "q", includeNeighbors: true });
    expect(aliasInclude.include_neighbors).toBe(true);
    const falseInclude = resolveDaemonMcpRecallArgs({ query: "q", include_neighbors: false });
    expect(falseInclude.include_neighbors).toBe(false);
    const nonBooleanInclude = resolveDaemonMcpRecallArgs({ query: "q", include_neighbors: "yes" });
    expect(nonBooleanInclude.include_neighbors).toBe(false);

    // Effective rerank parity across defaults and explicit flags.
    for (const requested of [undefined, false, true] as const) {
      for (const rerankDefault of [
        CANONICAL_MCP_CPU_RERANK_DEFAULT,
        { active: true, effectiveMode: "cpu" as const },
        { active: false, effectiveMode: "off" as const, reason: "disabled" },
        { active: false },
        true,
        false,
      ] as const) {
        expect(resolveDaemonMcpEffectiveRerank(requested, rerankDefault)).toEqual(
          resolveEffectiveMcpRerank(requested, rerankDefault),
        );
      }
    }

    const off = resolveDaemonMcpRecallArgs(
      { query: "q" },
      { rerankDefault: { active: false, effectiveMode: "off", reason: "disabled" } },
    );
    expect(off.rerank).toBe(false);
    expect(off.rerankDecision.reason).toBe("disabled");
    const forcedWhenOff = resolveDaemonMcpRecallArgs(
      { query: "q", rerank: true },
      { rerankDefault: { active: false } },
    );
    expect(forcedWhenOff.rerank).toBe(false);
    expect(forcedWhenOff.rerankDecision.reason).toBe("reranker_unavailable");
    const explicitOff = resolveDaemonMcpRecallArgs({
      query: "q",
      rerank: false,
    });
    expect(explicitOff.rerank).toBe(false);
    expect(explicitOff.rerankDecision.requested).toBe(false);
    expect(explicitOff.rerankDecision.defaulted).toBe(false);
  });

  test("compact surface prunes per-tool $defs without losing refs and stays under 60 KB", () => {
    const full = resolveDaemonMcpToolSurface();
    const compact = resolveDaemonMcpToolSurface({ compact: true });
    expect(compact.surface).toBe("canonical");
    expect(compact.compact).toBe(true);
    expect(compact.toolNames).toEqual(full.toolNames);
    expect(compact.telemetry.compact).toBe(true);

    for (const compactTool of compact.tools) {
      const fullTool = full.tools.find((tool) => tool.name === compactTool.name);
      expect(fullTool).toBeDefined();
      if (!fullTool) continue;
      expect(compactTool.inputSchema).toEqual(fullTool.inputSchema);
      const compactOutput = JSON.parse(JSON.stringify(compactTool.outputSchema)) as Json;
      const fullOutput = JSON.parse(JSON.stringify(fullTool.outputSchema)) as Json;
      const compactDefs = (compactOutput["$defs"] ?? {}) as Json;
      const fullDefs = (fullOutput["$defs"] ?? {}) as Json;
      expect(Object.keys(compactDefs).length).toBeLessThanOrEqual(
        Object.keys(fullDefs).length,
      );
      for (const key of Object.keys(compactDefs)) expect(fullDefs[key]).toBeDefined();
      // Every transitive $ref in the compacted schema still resolves locally.
      for (const ref of collectRefs(compactOutput)) {
        expect(compactDefs[ref], `${compactTool.name} -> ${ref}`).toBeDefined();
      }
      delete compactOutput["$defs"];
      delete fullOutput["$defs"];
      expect(compactOutput).toEqual(fullOutput);
    }

    const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
    const compactBytes = Buffer.byteLength(JSON.stringify(compact), "utf8");
    expect(compactBytes).toBeLessThan(fullBytes);
    expect(compactBytes).toBeLessThanOrEqual(60_000);

    // Unit check of transitive pruning.
    const pruned = pruneDaemonMcpSchemaDefs({
      type: "object",
      properties: { a: { $ref: "#/$defs/A" } },
      $defs: {
        A: { type: "object", properties: { b: { $ref: "#/$defs/B" } } },
        B: { type: "string" },
        Unused: { type: "number" },
      },
    });
    expect(pruned).toEqual({
      type: "object",
      properties: { a: { $ref: "#/$defs/A" } },
      $defs: {
        A: { type: "object", properties: { b: { $ref: "#/$defs/B" } } },
        B: { type: "string" },
      },
    });
  });

  test("introduces zero new process environment reads or CORTEX_* names", () => {
    const sourcePath = fileURLToPath(
      new URL("../src/p64-daemon-mcp-parity.ts", import.meta.url),
    );
    const source = readFileSync(sourcePath, "utf8");
    expect(source).not.toContain("process.env");
    expect(source).not.toMatch(/CORTEX_[A-Z0-9_]+/u);
  });
});

// ---------------------------------------------------------------------------
// Opt-in legacy extended compatibility
// ---------------------------------------------------------------------------

describe("p64 daemon /mcp opt-in legacy extended compatibility", () => {
  test("legacyExtended: true preserves the 23-tool daemon surface with a deprecation notice", () => {
    expect(LEGACY_EXTENDED_MCP_TOOL_COUNT).toBe(23);
    expect(LEGACY_DAEMON_23).toHaveLength(23);
    expect(LEGACY_EXTENDED_MCP_TOOL_NAMES).toEqual([...LEGACY_DAEMON_23]);

    const surface = resolveDaemonMcpToolSurface({ legacyExtended: true });
    expect(surface.surface).toBe("legacy-extended");
    expect(surface.legacyExtended).toBe(true);
    expect(surface.toolCount).toBe(23);
    expect(surface.tools).toHaveLength(23);
    expect(surface.toolNames).toEqual([...LEGACY_DAEMON_23]);
    // The historical schema shape is preserved (legacy `sourcePrefix` alias).
    expect(
      (surface.tools.find((tool) => tool.name === "cortex_recall")?.inputSchema as Json)[
        "properties"
      ]["sourcePrefix"],
    ).toBeDefined();
    expect(surface.tools.find((tool) => tool.name === "cortex_health")?.outputSchema).toBeUndefined();
    for (const legacyOnly of [
      "cortex_health",
      "cortex_archive",
      "cortex_stats",
      "cortex_sources",
      "cortex_pages",
      "cortex_conflicts",
      "cortex_evidence",
      "cortex_prune",
    ]) {
      expect(surface.toolNames).toContain(legacyOnly);
    }
    // The historical 23-tool surface never included the canonical-only verbs.
    expect(surface.toolNames).not.toContain("cortex_scopes");
    expect(surface.toolNames).not.toContain("cortex_work");

    const telemetry = surface.telemetry;
    expect(telemetry.surface).toBe("legacy-extended");
    expect(telemetry.toolCount).toBe(23);
    expect(telemetry.deprecated).toBe(true);
    expect(telemetry.notice).toContain("deprecated");
    expect(telemetry.notice).toContain(LEGACY_MCP_SURFACE_HEADER);
    expect(telemetry.notice).toContain(LEGACY_MCP_SURFACE_HEADER_VALUE);
    expect(telemetry.notice.toLowerCase()).toContain("canonical");
    expect(telemetry.deprecationNotice).toBe(telemetry.notice);
    expect(telemetry.deprecation).toMatchObject({
      code: "legacy_extended_mcp_surface",
      deprecated: true,
      header: LEGACY_MCP_SURFACE_HEADER,
      value: LEGACY_MCP_SURFACE_HEADER_VALUE,
      notice: telemetry.notice,
    });
    expect(telemetry.defaults).toEqual({
      k: 8,
      max_tokens: 2000,
      rerank: "cpu-default",
      include_neighbors: false,
    });
  });

  test("request header x-cortex-mcp-surface: legacy-extended opts in; any other value keeps canonical", () => {
    expect(LEGACY_MCP_SURFACE_HEADER).toBe("x-cortex-mcp-surface");
    expect(LEGACY_MCP_SURFACE_HEADER_VALUE).toBe("legacy-extended");
    expect(legacyExtendedMcpSurfaceRequested("legacy-extended")).toBe(true);
    expect(legacyExtendedMcpSurfaceRequested("  Legacy-Extended  ")).toBe(true);
    for (const other of [null, undefined, "", "canonical", "legacy", "extended", "8"]) {
      expect(legacyExtendedMcpSurfaceRequested(other)).toBe(false);
    }

    const headers = new Headers({ "X-Cortex-Mcp-Surface": "legacy-extended" });
    expect(daemonMcpSurfaceHeaderValue(headers)).toBe("legacy-extended");
    expect(
      daemonMcpSurfaceHeaderValue({ "x-cortex-mcp-surface": "legacy-extended" }),
    ).toBe("legacy-extended");
    expect(
      daemonMcpSurfaceHeaderValue({ "X-Cortex-Mcp-Surface": "canonical" }),
    ).toBe("canonical");
    expect(daemonMcpSurfaceHeaderValue(undefined)).toBeUndefined();

    expect(resolveDaemonMcpSurfaceMode()).toBe("canonical");
    expect(resolveDaemonMcpSurfaceMode({ headers })).toBe("legacy-extended");
    expect(resolveDaemonMcpSurfaceMode({ headerValue: "legacy-extended" })).toBe(
      "legacy-extended",
    );

    const viaHeader = resolveDaemonMcpToolSurface({ headers });
    expect(viaHeader.surface).toBe("legacy-extended");
    expect(viaHeader.toolCount).toBe(23);
    expect(viaHeader.telemetry.deprecated).toBe(true);
    expect(viaHeader.telemetry.deprecation?.notice).toContain("deprecated");

    const viaHeaderValue = resolveDaemonMcpToolSurface({ headerValue: "legacy-extended" });
    expect(viaHeaderValue.toolNames).toEqual([...LEGACY_DAEMON_23]);

    const viaHeadersWhenHeaderValueNull = resolveDaemonMcpToolSurface({
      headerValue: null,
      headers: { "x-cortex-mcp-surface": "legacy-extended" },
    });
    expect(viaHeadersWhenHeaderValueNull.surface).toBe("legacy-extended");

    const viaHeaderEvenWithFalseFlag = resolveDaemonMcpToolSurface({
      legacyExtended: false,
      headers: { "x-cortex-mcp-surface": "legacy-extended" },
    });
    expect(viaHeaderEvenWithFalseFlag.surface).toBe("legacy-extended");

    for (const canonicalOptions of [
      { headerValue: "canonical" },
      { headers: { "x-cortex-mcp-surface": "canonical" } },
      { headers: { "x-cortex-mcp-surface": "something-else" } },
      { legacyExtended: false },
    ]) {
      const surface = resolveDaemonMcpToolSurface(canonicalOptions);
      expect(surface.surface).toBe("canonical");
      expect(surface.toolCount).toBe(8);
      expect(surface.telemetry.deprecated).toBe(false);
      expect(surface.telemetry.deprecation).toBeUndefined();
    }

    // Compact is orthogonal to the legacy opt-in.
    const compactLegacy = resolveDaemonMcpToolSurface({
      compact: true,
      legacyExtended: true,
    });
    expect(compactLegacy.surface).toBe("legacy-extended");
    expect(compactLegacy.toolCount).toBe(23);
    expect(compactLegacy.telemetry.compact).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Principal binding — scope clipping, role and signer impersonation
// ---------------------------------------------------------------------------

describe("p64 authenticated principal binding", () => {
  test("binds principalId, role and allowedScopes and clips scope allowlists", () => {
    const engine = new CortexEngine();
    try {
      const store = new ApiKeyStore(engine.db);
      const created = store.create({
        name: "reader A",
        role: "read",
        scopes: ["scope:team-a"],
        principalId: "agent:key-reader",
      });
      const binding = bindAuthenticatedMcpPrincipal(created.record, {
        principalId: "agent:key-reader",
        kind: "agent",
      });

      expect(binding.principalId).toBe("agent:key-reader");
      expect(binding.role).toBe("read");
      expect(binding.allowedScopes).toEqual(["scope:team-a"]);
      expect(binding.kind).toBe("agent");
      expect(binding.isHuman).toBe(false);
      expect(binding.canApproveHuman).toBe(false);
      expect(binding.authenticated).toBe(true);
      expect(binding.keyId).toBe(created.record.id);
      expect(binding.signerPrincipalId).toBe("agent:key-reader");
      expect(binding.signer.principalId).toBe("agent:key-reader");

      // Alias-tolerant scope matching (`scope:a` <-> `a`).
      expect(binding.allowsScope("scope:team-a")).toBe(true);
      expect(binding.allowsScope("team-a")).toBe(true);
      expect(binding.allowsScope("scope:team-b")).toBe(false);
      expect(binding.allowsScope("team-b")).toBe(false);
      expect(binding.allowsScope("*")).toBe(false);
      expect(binding.allowsScope(undefined)).toBe(true);

      expect(
        binding.clipScopes(["scope:team-a", "scope:team-b", "scope:team-c", "scope:team-a"]),
      ).toEqual(["scope:team-a", "scope:team-a"]);
      expect(binding.clipScopes(["scope:team-b", "scope:team-c"])).toEqual([]);
      expect(binding.clipScopes(["team-a", "team-b"])).toEqual(["team-a"]);

      expect(() => binding.assertScopeAllowed("scope:team-a")).not.toThrow();
      const scopeError = captureError(() => binding.assertScopeAllowed("scope:team-b"));
      expect(scopeError).toBeInstanceOf(CortexError);
      const scoped = scopeError as CortexError & { httpStatus?: number };
      expect(scoped.code).toBe("scope_forbidden");
      expect(scoped.httpStatus).toBe(403);
      expect(scoped.details?.["scopeId"]).toBe("scope:team-b");

      expect(binding.satisfiesRole("read")).toBe(true);
      expect(binding.satisfiesRole("ingest")).toBe(false);
      expect(binding.satisfiesRole("write")).toBe(false);
      expect(binding.satisfiesRole("admin")).toBe(false);
      const roleError = captureError(() => binding.assertRole("write"));
      expect((roleError as CortexError).code).toBe("insufficient_role");
      expect(binding.assertMutationSigner()).toBeUndefined();
      const mutationRoleError = captureError(() =>
        binding.assertMutation({}, binding.signer, { requiredRole: "write" }),
      );
      expect((mutationRoleError as CortexError).code).toBe("insufficient_role");
      const defaultMutationRoleError = captureError(() =>
        binding.assertMutation({}, binding.signer),
      );
      expect((defaultMutationRoleError as CortexError).code).toBe("insufficient_role");

      const writer = store.create({
        name: "writer A+B",
        role: "write",
        scopes: ["scope:team-a", "scope:team-b"],
        principalId: "agent:key-writer",
      });
      const writerBinding = bindAuthenticatedMcpPrincipal(writer.record, {
        principalId: "agent:key-writer",
        kind: "agent",
      });
      expect(writerBinding.satisfiesRole("write")).toBe(true);
      expect(writerBinding.satisfiesRole("admin")).toBe(false);
      expect(writerBinding.allowedScopes).toEqual(["scope:team-a", "scope:team-b"]);
      expect(
        writerBinding.clipScopes(["scope:team-a", "scope:team-b", "scope:team-c"]),
      ).toEqual(["scope:team-a", "scope:team-b"]);
      expect(() =>
        writerBinding.assertMutation({}, writerBinding.signer, { requiredRole: "write" }),
      ).not.toThrow();
    } finally {
      engine.close();
    }

    // Wildcard and empty scope allowlists.
    const wildcard = bindAuthenticatedMcpPrincipal(
      { id: "key_w", principalId: "agent:key_wild", role: "admin", scopes: ["*"] },
      { principalId: "agent:key_wild", kind: "agent" },
    );
    expect(wildcard.allowedScopes).toEqual(["*"]);
    expect(wildcard.allowsScope("scope:a")).toBe(true);
    expect(wildcard.allowsScope("anything")).toBe(true);
    expect(wildcard.allowsScope("*")).toBe(true);
    expect(wildcard.clipScopes(["scope:a", "scope:b"])).toEqual(["scope:a", "scope:b"]);

    const empty = bindAuthenticatedMcpPrincipal(
      { id: "key_e", principalId: "agent:key_empty", role: "read", scopes: [] },
      { principalId: "agent:key_empty", kind: "agent" },
    );
    expect(empty.allowedScopes).toEqual([]);
    expect(empty.allowsScope("scope:a")).toBe(false);
    expect(empty.clipScopes(["scope:a", "scope:b"])).toEqual([]);
    expect(captureError(() => empty.assertScopeAllowed("scope:a"))).toBeInstanceOf(CortexError);

    const unspecified = bindAuthenticatedMcpPrincipal(
      { id: "key_u", principalId: "agent:key_default", role: "read" },
      { principalId: "agent:key_default", kind: "agent" },
    );
    expect(unspecified.allowedScopes).toEqual(["*"]);
    expect(unspecified.allowsScope("scope:a")).toBe(true);
  });

  test("open/legacy mode binds the request signer and fails closed without one", () => {
    const human = generateKeypair("human:daemon-owner", "human");
    const binding = bindAuthenticatedMcpPrincipal(undefined, human);
    expect(binding.authenticated).toBe(false);
    expect(binding.principalId).toBe("human:daemon-owner");
    expect(binding.role).toBe("admin");
    expect(binding.allowedScopes).toEqual(["*"]);
    expect(binding.isHuman).toBe(true);
    expect(binding.canApproveHuman).toBe(true);
    expect(binding.signer.principalId).toBe("human:daemon-owner");
    expect(() =>
      binding.assertHumanApproval({ approved_by_human: true }, human),
    ).not.toThrow();

    const noSigner = captureError(() => bindAuthenticatedMcpPrincipal(null, undefined));
    expectSignerMismatch(noSigner);
    expect((noSigner as CortexError).details?.["reason"]).toBe("missing_signer");

    const blankPrincipal = captureError(() =>
      bindAuthenticatedMcpPrincipal(
        { id: "key_blank", principalId: "   ", role: "admin", scopes: ["*"] },
        human,
      ),
    );
    expectSignerMismatch(blankPrincipal);
    expect((blankPrincipal as CortexError).details?.["reason"]).toBe("missing_principal");

    let invalidRole: unknown;
    try {
      bindAuthenticatedMcpPrincipal(
        { id: "key_role", principalId: "human:alice", role: "superuser", scopes: ["*"] },
        { principalId: "human:alice", kind: "human" },
      );
    } catch (error) {
      invalidRole = error;
    }
    expect(invalidRole).toBeInstanceOf(CortexError);
    expect((invalidRole as CortexError).code).toBe("invalid_api_key");
  });

  test("accepts a genuine human/curator approver and passes matched approver fields", () => {
    const human = generateKeypair("human:alice", "human");
    const binding = bindAuthenticatedMcpPrincipal(
      { id: "key_alice", principalId: "human:alice", role: "write", scopes: ["scope:team-a"] },
      human,
    );
    expect(binding.isHuman).toBe(true);
    expect(binding.canApproveHuman).toBe(true);
    expect(() => binding.assertHumanApproval({ approved_by_human: true })).not.toThrow();
    expect(() =>
      binding.assertHumanApproval({
        approved_by_human: true,
        approved_by: "human:alice",
        approver: { principal_id: "human:alice", kind: "human" },
      }),
    ).not.toThrow();
    expect(() =>
      binding.assertMutation(
        {
          approved_by_human: true,
          approved_by: "human:alice",
          approver: { principalId: "human:alice", kind: "human" },
          signer: "human:alice",
        },
        human,
        { requiredRole: "write" },
      ),
    ).not.toThrow();

    const curator = bindAuthenticatedMcpPrincipal(
      { id: "key_rita", principalId: "curator:rita", role: "write", scopes: ["scope:team-a"] },
      { principalId: "curator:rita", kind: "curator" },
    );
    expect(curator.isHuman).toBe(true);
    expect(curator.canApproveHuman).toBe(true);
    expect(() => curator.assertHumanApproval({ approved_by_human: true })).not.toThrow();

    // Unknown-prefix principals only become human when the signer proves it.
    const opaque = bindAuthenticatedMcpPrincipal(
      { id: "key_pr", principalId: "pr_alice", role: "write", scopes: ["*"] },
      { principalId: "pr_alice" },
    );
    expect(opaque.kind).toBe("agent");
    expect(opaque.canApproveHuman).toBe(false);
    expectSignerMismatch(captureError(() => opaque.assertHumanApproval({ approved_by_human: true })));
    const opaqueHuman = bindAuthenticatedMcpPrincipal(
      { id: "key_pr2", principalId: "pr_alice", role: "write", scopes: ["*"] },
      { principalId: "pr_alice", kind: "human" },
    );
    expect(opaqueHuman.canApproveHuman).toBe(true);
  });

  test("agent key with a human daemon signer fails closed with 403 signer_principal_mismatch", () => {
    const daemonHuman = generateKeypair("human:daemon-owner", "human");
    const error = captureError(() =>
      bindAuthenticatedMcpPrincipal(
        {
          id: "key_agent",
          principalId: "agent:key_agent",
          role: "admin",
          scopes: ["*"],
        },
        daemonHuman,
      ),
    );
    const mismatch = expectSignerMismatch(error);
    expect(mismatch.details?.["reason"]).toBe("signer_principal_mismatch");
    expect(mismatch.details?.["expectedPrincipalId"]).toBe("agent:key_agent");
    expect(mismatch.details?.["signerPrincipalId"]).toBe("human:daemon-owner");
    expect(mismatch.message).toContain("agent:key_agent");
    expect(mismatch.message).toContain("human:daemon-owner");
  });

  test("agent key cannot claim approved_by_human or forge a distinct human approver", () => {
    const agentSigner = generateKeypair("agent:key_agent2", "agent");
    const binding = bindAuthenticatedMcpPrincipal(
      {
        id: "key_agent2",
        principalId: "agent:key_agent2",
        role: "write",
        scopes: ["scope:team-a"],
      },
      agentSigner,
    );
    expect(binding.isHuman).toBe(false);
    expect(binding.canApproveHuman).toBe(false);

    const plainClaim = captureError(() =>
      binding.assertHumanApproval({ approved_by_human: true }),
    );
    const plainMismatch = expectSignerMismatch(plainClaim);
    expect(plainMismatch.details?.["reason"]).toBe("principal_not_human");

    const forgedHuman = captureError(() =>
      binding.assertHumanApproval({
        approved_by_human: true,
        approved_by: "human:mallory",
        approver: { principalId: "human:mallory", kind: "human" },
      }),
    );
    const forgedMismatch = expectSignerMismatch(forgedHuman);
    expect(forgedMismatch.details?.["reason"]).toBe("approver_principal_mismatch");
    expect(forgedMismatch.details?.["claimedPrincipalId"]).toBe("human:mallory");
    expect(forgedMismatch.details?.["expectedPrincipalId"]).toBe("agent:key_agent2");

    const mutationClaim = captureError(() =>
      binding.assertMutation(
        { approved_by_human: true, approved_by: "human:mallory" },
        agentSigner,
        { requiredRole: "write" },
      ),
    );
    expectSignerMismatch(mutationClaim);

    // Forged signer kind on the same principal id is rejected at bind time.
    const kindForgery = captureError(() =>
      bindAuthenticatedMcpPrincipal(
        {
          id: "key_agent3",
          principalId: "agent:key_agent3",
          role: "admin",
          scopes: ["*"],
        },
        { principalId: "agent:key_agent3", kind: "human" },
      ),
    );
    const kindMismatch = expectSignerMismatch(kindForgery);
    expect(kindMismatch.details?.["reason"]).toBe("signer_kind_mismatch");
  });

  test("human key rejects distinct forged approver fields and mismatched mutation signers", () => {
    const alice = generateKeypair("human:alice", "human");
    const mallory = generateKeypair("human:mallory", "human");
    const binding = bindAuthenticatedMcpPrincipal(
      { id: "key_alice", principalId: "human:alice", role: "write", scopes: ["scope:team-a"] },
      alice,
    );

    for (const forgedArgs of [
      { approved_by_human: true, approved_by: "human:mallory" },
      { approved_by_human: true, approvedByPrincipalId: "human:mallory" },
      { approved_by_human: true, approver_principal_id: "human:mallory" },
      { approved_by_human: true, signer: "human:mallory" },
      { approved_by_human: true, approver: { principalId: "human:mallory", kind: "human" } },
      { approved_by_human: true, approver: { principal_id: "human:mallory", kind: "human" } },
    ]) {
      const error = captureError(() => binding.assertHumanApproval(forgedArgs, alice));
      const mismatch = expectSignerMismatch(error);
      expect(mismatch.details?.["claimedPrincipalId"]).toBe("human:mallory");
      expect(mismatch.details?.["expectedPrincipalId"]).toBe("human:alice");
    }

    // Forged approver identity is rejected even without approved_by_human.
    const bareForgery = captureError(() =>
      binding.assertMutation({ approved_by: "human:mallory" }, alice, {
        requiredRole: "write",
      }),
    );
    expectSignerMismatch(bareForgery);

    // Malformed approver identity fails closed.
    const malformed = captureError(() =>
      binding.assertHumanApproval({ approved_by_human: true, approver: {} }, alice),
    );
    const malformedMismatch = expectSignerMismatch(malformed);
    expect(malformedMismatch.details?.["reason"]).toBe("malformed_approver_identity");

    // Forged kind on matching principal id fails closed.
    const forgedKindField = captureError(() =>
      binding.assertHumanApproval(
        { approved_by_human: true, approver: { principal_id: "human:alice", kind: "agent" } },
        alice,
      ),
    );
    expectSignerMismatch(forgedKindField);

    // Mutation signer checks bind to the authenticated principal identity.
    expect(() => binding.assertMutationSigner(alice)).not.toThrow();
    expect(() => binding.assertMutationSigner("human:alice")).not.toThrow();
    const wrongSigner = expectSignerMismatch(
      captureError(() => binding.assertMutationSigner(mallory)),
    );
    expect(wrongSigner.details?.["reason"]).toBe("mutation_signer_principal_mismatch");
    expect(wrongSigner.details?.["signerPrincipalId"]).toBe("human:mallory");
    expectSignerMismatch(captureError(() => binding.assertMutationSigner("human:mallory")));
    expectSignerMismatch(
      captureError(() =>
        binding.assertMutationSigner({ principalId: "human:alice", kind: "agent" }),
      ),
    );
    expectSignerMismatch(
      captureError(() =>
        binding.assertMutation(
          { approved_by_human: true, approved_by: "human:mallory" },
          mallory,
          { requiredRole: "write" },
        ),
      ),
    );
  });
});

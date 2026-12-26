/**
 * Wave 82 — installed surface parity independent positive control.
 *
 * Frozen-contract assertions:
 *  - real executed probes for MCP standalone, MCP daemon, MCP compact, CLI,
 *    SDK, Pi and Hermes, each preserving a currently verified quote without
 *    simulated mocks, silent fallback or compact-budget overflow, are valid;
 *  - all seven surfaces are counted as verified, and no simulated credit or
 *    dropped quote is detected;
 *  - the audit reports against the frozen parity schema with no reasons.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_SURFACE_PARITY_SCHEMA,
  auditInstalledSurfaceParity,
  type SurfaceParityAudit,
  type SurfaceProbeRecord,
} from "../src/p82-surface-parity-audit.ts";

const installedSurfaceNames = [
  "mcp-standalone",
  "mcp-daemon",
  "mcp-compact",
  "cli",
  "sdk",
  "pi",
  "hermes",
] as const;

function realExecutedVerifiedProbe(surface: string): SurfaceProbeRecord {
  return {
    surface,
    realHostExecuted: true,
    simulatedMock: false,
    quotePreserved: true,
    verifiedAtPresent: true,
    silentFallbackDetected: false,
    compactWithinBudget: true,
  };
}

const cleanProbes: readonly SurfaceProbeRecord[] = installedSurfaceNames.map(
  realExecutedVerifiedProbe,
);

describe("p82 surface parity audit — positive control", () => {
  test("certifies seven real executed installed surfaces with verified quotes", () => {
    expect(cleanProbes).toHaveLength(7);
    expect(new Set(cleanProbes.map((probe) => probe.surface)).size).toBe(7);

    const audit: SurfaceParityAudit = auditInstalledSurfaceParity(cleanProbes);

    expect(audit).toEqual({
      schema: P82_SURFACE_PARITY_SCHEMA,
      valid: true,
      verifiedSurfaceCount: 7,
      simulatedCreditDetected: false,
      droppedQuoteDetected: false,
      silentFallbackDetected: false,
      reasons: [],
    });
    expect(audit.schema).toBe("cortex/p82-surface-parity@1");
    expect(audit.valid).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(7);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("accepts independently constructed cold-start and compact evidence through real entry points", () => {
    const independentlyConstructed: SurfaceProbeRecord[] = [
      realExecutedVerifiedProbe("mcp-standalone"),
      realExecutedVerifiedProbe("mcp-daemon"),
      realExecutedVerifiedProbe("mcp-compact"),
      realExecutedVerifiedProbe("cli"),
      realExecutedVerifiedProbe("sdk"),
      realExecutedVerifiedProbe("pi"),
      realExecutedVerifiedProbe("hermes"),
    ];
    const before = structuredClone(independentlyConstructed);

    const audit: SurfaceParityAudit = auditInstalledSurfaceParity(
      independentlyConstructed,
    );

    expect(audit.valid).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(7);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
    expect(independentlyConstructed).toEqual(before);
  });
});

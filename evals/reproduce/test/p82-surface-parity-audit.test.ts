import { describe, expect, test } from "bun:test";

import {
  P82_SURFACE_PARITY_SCHEMA,
  auditInstalledSurfaceParity,
  type SurfaceProbeRecord,
} from "../src/p82-surface-parity-audit.ts";

function probe(
  overrides: Partial<SurfaceProbeRecord> = {},
): SurfaceProbeRecord {
  return {
    surface: "cli",
    realHostExecuted: true,
    simulatedMock: false,
    quotePreserved: true,
    verifiedAtPresent: true,
    silentFallbackDetected: false,
    compactWithinBudget: true,
    ...overrides,
  };
}

describe("auditInstalledSurfaceParity", () => {
  test("accepts clean probes across multiple installed surfaces", () => {
    const audit = auditInstalledSurfaceParity([
      probe({ surface: "cli" }),
      probe({ surface: "mcp" }),
      probe({ surface: "inspector" }),
    ]);

    expect(audit.schema).toBe(P82_SURFACE_PARITY_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(3);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("rejects empty probe lists", () => {
    const audit = auditInstalledSurfaceParity([]);

    expect(audit.valid).toBe(false);
    expect(audit.verifiedSurfaceCount).toBe(0);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual(["no_surface_probes"]);
  });

  test("flags simulated mock runs and unexecuted real hosts", () => {
    const audit = auditInstalledSurfaceParity([
      probe({ surface: "cli" }),
      probe({ surface: "mcp", simulatedMock: true }),
      probe({ surface: "inspector", realHostExecuted: false }),
    ]);

    expect(audit.valid).toBe(false);
    expect(audit.simulatedCreditDetected).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(1);
    expect(audit.reasons).toContain("simulated_credit_detected");
  });

  test("flags dropped quotes and missing current verification anchors", () => {
    const droppedQuote = auditInstalledSurfaceParity([
      probe({ quotePreserved: false }),
    ]);
    expect(droppedQuote.valid).toBe(false);
    expect(droppedQuote.droppedQuoteDetected).toBe(true);
    expect(droppedQuote.verifiedSurfaceCount).toBe(0);
    expect(droppedQuote.reasons).toContain("dropped_quote_detected");

    const staleVerification = auditInstalledSurfaceParity([
      probe({ verifiedAtPresent: false }),
    ]);
    expect(staleVerification.valid).toBe(false);
    expect(staleVerification.droppedQuoteDetected).toBe(true);
    expect(staleVerification.verifiedSurfaceCount).toBe(0);
    expect(staleVerification.reasons).toContain("dropped_quote_detected");
  });

  test("flags silent model fallback", () => {
    const audit = auditInstalledSurfaceParity([
      probe({ surface: "mcp" }),
      probe({ surface: "sdk", silentFallbackDetected: true }),
    ]);

    expect(audit.valid).toBe(false);
    expect(audit.silentFallbackDetected).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(1);
    expect(audit.reasons).toContain("silent_fallback_detected");
  });

  test("rejects compact budget overflow with a dedicated reason", () => {
    const audit = auditInstalledSurfaceParity([
      probe({ surface: "cli" }),
      probe({ surface: "mcp", compactWithinBudget: false }),
    ]);

    expect(audit.valid).toBe(false);
    expect(audit.verifiedSurfaceCount).toBe(1);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual(["compact_budget_exceeded"]);
  });

  test("aggregates every defect and counts only fully passing surfaces", () => {
    const audit = auditInstalledSurfaceParity([
      probe({ surface: "good" }),
      probe({ surface: "mock", simulatedMock: true }),
      probe({ surface: "no-quote", quotePreserved: false }),
      probe({ surface: "stale", verifiedAtPresent: false }),
      probe({ surface: "fallback", silentFallbackDetected: true }),
      probe({ surface: "oversize", compactWithinBudget: false }),
    ]);

    expect(audit.valid).toBe(false);
    expect(audit.verifiedSurfaceCount).toBe(1);
    expect(audit.simulatedCreditDetected).toBe(true);
    expect(audit.droppedQuoteDetected).toBe(true);
    expect(audit.silentFallbackDetected).toBe(true);
    expect(audit.reasons).toEqual([
      "simulated_credit_detected",
      "dropped_quote_detected",
      "silent_fallback_detected",
      "compact_budget_exceeded",
    ]);
  });

  test("does not mutate the supplied probe records", () => {
    const probes: SurfaceProbeRecord[] = [probe()];
    const snapshot = structuredClone(probes);

    auditInstalledSurfaceParity(probes);

    expect(probes).toEqual(snapshot);
  });
});

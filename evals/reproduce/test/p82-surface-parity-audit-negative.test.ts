/**
 * Wave 82 — installed surface parity independent negative/failure controls.
 *
 * Independent consumer suite importing only the frozen symbols from
 * "../src/p82-surface-parity-audit.ts".
 *
 * Proves auditInstalledSurfaceParity rejects:
 *  1. simulated mock host credit (simulatedCreditDetected: true),
 *  2. a dropped verified quote (droppedQuoteDetected: true), and
 *  3. silent model fallback (silentFallbackDetected: true).
 */

import { describe, expect, test } from "bun:test";

import {
  P82_SURFACE_PARITY_SCHEMA,
  auditInstalledSurfaceParity,
  type SurfaceParityAudit,
  type SurfaceProbeRecord,
} from "../src/p82-surface-parity-audit.ts";

const INSTALLED_SURFACES = [
  "mcp-standalone",
  "mcp-daemon",
  "mcp-compact",
  "cli",
  "sdk",
  "pi",
  "hermes",
] as const;

function cleanProbe(
  surface: string,
  overrides: Partial<SurfaceProbeRecord> = {},
): SurfaceProbeRecord {
  return {
    surface,
    realHostExecuted: true,
    simulatedMock: false,
    quotePreserved: true,
    verifiedAtPresent: true,
    silentFallbackDetected: false,
    compactWithinBudget: true,
    ...overrides,
  };
}

function cleanFleet(): SurfaceProbeRecord[] {
  return INSTALLED_SURFACES.map((surface) => cleanProbe(surface));
}

function expectAuditShape(audit: SurfaceParityAudit): void {
  expect(audit.schema).toBe(P82_SURFACE_PARITY_SCHEMA);
  expect(audit.schema).toBe("cortex/p82-surface-parity@1");
  expect(typeof audit.valid).toBe("boolean");
  expect(typeof audit.verifiedSurfaceCount).toBe("number");
  expect(audit.verifiedSurfaceCount).toBeGreaterThanOrEqual(0);
  expect(typeof audit.simulatedCreditDetected).toBe("boolean");
  expect(typeof audit.droppedQuoteDetected).toBe("boolean");
  expect(typeof audit.silentFallbackDetected).toBe("boolean");
  expect(Array.isArray(audit.reasons)).toBe(true);
  expect(
    audit.reasons.every(
      (reason) => typeof reason === "string" && reason.length > 0,
    ),
  ).toBe(true);
}

describe("p82 surface parity audit — independent negative controls", () => {
  test("clean real-host control fleet is valid with no violation flags", () => {
    const fleet = cleanFleet();
    const before = structuredClone(fleet);

    const audit = auditInstalledSurfaceParity(fleet);

    expectAuditShape(audit);
    expect(audit.valid).toBe(true);
    expect(audit.verifiedSurfaceCount).toBe(INSTALLED_SURFACES.length);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons).toEqual([]);
    expect(fleet).toEqual(before);
  });

  test("rejects simulated mock host credit", () => {
    const fleet = cleanFleet();
    fleet[0] = cleanProbe("mcp-standalone", {
      realHostExecuted: true,
      simulatedMock: true,
    });

    const audit = auditInstalledSurfaceParity(fleet);

    expectAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.simulatedCreditDetected).toBe(true);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
    expect(audit.verifiedSurfaceCount).toBeLessThan(INSTALLED_SURFACES.length);

    const loneAudit = auditInstalledSurfaceParity([
      cleanProbe("mcp-standalone", {
        realHostExecuted: true,
        simulatedMock: true,
      }),
    ]);

    expectAuditShape(loneAudit);
    expect(loneAudit.valid).toBe(false);
    expect(loneAudit.simulatedCreditDetected).toBe(true);
    expect(loneAudit.verifiedSurfaceCount).toBe(0);
    expect(loneAudit.reasons.length).toBeGreaterThan(0);
  });

  test("rejects a dropped quote", () => {
    const fleet = cleanFleet();
    fleet[1] = cleanProbe("mcp-daemon", { quotePreserved: false });

    const audit = auditInstalledSurfaceParity(fleet);

    expectAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(true);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.silentFallbackDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
    expect(audit.verifiedSurfaceCount).toBeLessThan(INSTALLED_SURFACES.length);

    const loneAudit = auditInstalledSurfaceParity([
      cleanProbe("mcp-daemon", { quotePreserved: false }),
    ]);

    expectAuditShape(loneAudit);
    expect(loneAudit.valid).toBe(false);
    expect(loneAudit.droppedQuoteDetected).toBe(true);
    expect(loneAudit.verifiedSurfaceCount).toBe(0);
    expect(loneAudit.reasons.length).toBeGreaterThan(0);
  });

  test("rejects silent model fallback", () => {
    const fleet = cleanFleet();
    fleet[2] = cleanProbe("mcp-compact", { silentFallbackDetected: true });

    const audit = auditInstalledSurfaceParity(fleet);

    expectAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.silentFallbackDetected).toBe(true);
    expect(audit.simulatedCreditDetected).toBe(false);
    expect(audit.droppedQuoteDetected).toBe(false);
    expect(audit.reasons.length).toBeGreaterThan(0);
    expect(audit.verifiedSurfaceCount).toBeLessThan(INSTALLED_SURFACES.length);

    const loneAudit = auditInstalledSurfaceParity([
      cleanProbe("mcp-compact", { silentFallbackDetected: true }),
    ]);

    expectAuditShape(loneAudit);
    expect(loneAudit.valid).toBe(false);
    expect(loneAudit.silentFallbackDetected).toBe(true);
    expect(loneAudit.verifiedSurfaceCount).toBe(0);
    expect(loneAudit.reasons.length).toBeGreaterThan(0);
  });

  test("rejects combined mock credit, dropped quote and silent fallback in one fleet", () => {
    const fleet = cleanFleet();
    fleet[0] = cleanProbe("mcp-standalone", {
      realHostExecuted: true,
      simulatedMock: true,
    });
    fleet[1] = cleanProbe("mcp-daemon", { quotePreserved: false });
    fleet[2] = cleanProbe("mcp-compact", { silentFallbackDetected: true });

    const audit = auditInstalledSurfaceParity(fleet);

    expectAuditShape(audit);
    expect(audit.valid).toBe(false);
    expect(audit.simulatedCreditDetected).toBe(true);
    expect(audit.droppedQuoteDetected).toBe(true);
    expect(audit.silentFallbackDetected).toBe(true);
    expect(audit.reasons.length).toBeGreaterThan(0);
    expect(audit.verifiedSurfaceCount).toBeLessThan(INSTALLED_SURFACES.length);
  });
});

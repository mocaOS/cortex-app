/**
 * Installed surface parity audit (`cortex/p82-surface-parity@1`).
 *
 * Audits probe records from installed platform, client, tier and skill
 * surfaces. A surface earns credit only when it ran on a real host (not a
 * simulated mock), preserved its quote and current verification anchor,
 * avoided silent model fallback and stayed within the compact budget.
 *
 * Pure and offline: no network, no environment reads, no writes.
 */

export const P82_SURFACE_PARITY_SCHEMA =
  "cortex/p82-surface-parity@1" as const;

export interface SurfaceProbeRecord {
  surface: string;
  realHostExecuted: boolean;
  simulatedMock: boolean;
  quotePreserved: boolean;
  verifiedAtPresent: boolean;
  silentFallbackDetected: boolean;
  compactWithinBudget: boolean;
}

export interface SurfaceParityAudit {
  schema: typeof P82_SURFACE_PARITY_SCHEMA;
  valid: boolean;
  verifiedSurfaceCount: number;
  simulatedCreditDetected: boolean;
  droppedQuoteDetected: boolean;
  silentFallbackDetected: boolean;
  reasons: string[];
}

export function auditInstalledSurfaceParity(
  probes: readonly SurfaceProbeRecord[],
): SurfaceParityAudit {
  const simulatedCreditDetected = probes.some(
    (probe) => probe.simulatedMock || !probe.realHostExecuted,
  );
  const droppedQuoteDetected = probes.some(
    (probe) => !probe.quotePreserved || !probe.verifiedAtPresent,
  );
  const silentFallbackDetected = probes.some(
    (probe) => probe.silentFallbackDetected,
  );
  const compactBudgetExceeded = probes.some(
    (probe) => !probe.compactWithinBudget,
  );

  const verifiedSurfaceCount = probes.filter(
    (probe) =>
      probe.realHostExecuted &&
      !probe.simulatedMock &&
      probe.quotePreserved &&
      probe.verifiedAtPresent &&
      !probe.silentFallbackDetected &&
      probe.compactWithinBudget,
  ).length;

  const reasons: string[] = [];
  if (probes.length === 0) {
    reasons.push("no_surface_probes");
  }
  if (simulatedCreditDetected) {
    reasons.push("simulated_credit_detected");
  }
  if (droppedQuoteDetected) {
    reasons.push("dropped_quote_detected");
  }
  if (silentFallbackDetected) {
    reasons.push("silent_fallback_detected");
  }
  if (compactBudgetExceeded) {
    reasons.push("compact_budget_exceeded");
  }

  const valid =
    probes.length > 0 &&
    !simulatedCreditDetected &&
    !droppedQuoteDetected &&
    !silentFallbackDetected &&
    reasons.length === 0;

  return {
    schema: P82_SURFACE_PARITY_SCHEMA,
    valid,
    verifiedSurfaceCount,
    simulatedCreditDetected,
    droppedQuoteDetected,
    silentFallbackDetected,
    reasons,
  };
}

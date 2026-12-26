/**
 * Checkout drift and path-ownership guard (`cortex/p82-integration-safety@1`).
 *
 * Compares the expected base tree digest against the observed live checkout
 * tree digest and checks every touched path against unrelated user paths and
 * forbidden paths. Writing is only safe when all three guards pass.
 */

export const P82_INTEGRATION_SAFETY_SCHEMA =
  "cortex/p82-integration-safety@1" as const;

export interface CheckoutDriftInput {
  expectedBaseTree: string;
  observedLiveTree: string;
  touchedPaths: readonly string[];
  unrelatedUserPaths: readonly string[];
  forbiddenPaths: readonly string[];
}

export interface IntegrationSafetyAudit {
  schema: typeof P82_INTEGRATION_SAFETY_SCHEMA;
  safeToWrite: boolean;
  driftDetected: boolean;
  unrelatedCollisionDetected: boolean;
  forbiddenPathTouched: boolean;
  reasons: string[];
}

export function verifyCheckoutDriftGuard(
  input: CheckoutDriftInput,
): IntegrationSafetyAudit {
  const expectedBaseTree =
    typeof input.expectedBaseTree === "string" ? input.expectedBaseTree : "";
  const observedLiveTree =
    typeof input.observedLiveTree === "string" ? input.observedLiveTree : "";
  const touchedPaths = Array.isArray(input.touchedPaths)
    ? input.touchedPaths
    : [];

  const unrelatedSet = new Set<string>(
    Array.isArray(input.unrelatedUserPaths) ? input.unrelatedUserPaths : [],
  );
  const forbiddenSet = new Set<string>(
    Array.isArray(input.forbiddenPaths) ? input.forbiddenPaths : [],
  );

  const driftDetected = expectedBaseTree !== observedLiveTree;
  const unrelatedCollisions = touchedPaths.filter((path) =>
    unrelatedSet.has(path),
  );
  const forbiddenHits = touchedPaths.filter((path) => forbiddenSet.has(path));

  const unrelatedCollisionDetected = touchedPaths.some((path) =>
    unrelatedSet.has(path),
  );
  const forbiddenPathTouched = touchedPaths.some((path) =>
    forbiddenSet.has(path),
  );

  const safeToWrite =
    !driftDetected && !unrelatedCollisionDetected && !forbiddenPathTouched;

  const reasons: string[] = [];
  if (driftDetected) {
    reasons.push(
      `checkout drift detected: expected base tree ${expectedBaseTree}, observed live tree ${observedLiveTree}`,
    );
  }
  if (unrelatedCollisionDetected) {
    reasons.push(
      `touched paths collide with unrelated user paths: ${[
        ...new Set(unrelatedCollisions),
      ].join(", ")}`,
    );
  }
  if (forbiddenPathTouched) {
    reasons.push(
      `forbidden paths touched: ${[...new Set(forbiddenHits)].join(", ")}`,
    );
  }

  return {
    schema: P82_INTEGRATION_SAFETY_SCHEMA,
    safeToWrite,
    driftDetected,
    unrelatedCollisionDetected,
    forbiddenPathTouched,
    reasons,
  };
}

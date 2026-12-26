/**
 * P82 integration-safety negative/failure controls.
 *
 * Independent consumer suite: imports only the frozen contract symbols from
 * "../src/p82-integration-safety.ts". Each case starts from a clean,
 * non-colliding checkout and injects exactly one fault, proving the drift
 * guard stops the live writer (`safeToWrite: false`):
 *
 *   1. Injected checkout drift: observedLiveTree differs from expectedBaseTree.
 *   2. Collision with unrelated user edits: a touched path overlaps
 *      unrelatedUserPaths.
 *   3. Forbidden path touch: CHANGELOG.md is touched while listed in
 *      forbiddenPaths.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_INTEGRATION_SAFETY_SCHEMA,
  verifyCheckoutDriftGuard,
  type CheckoutDriftInput,
  type IntegrationSafetyAudit,
} from "../src/p82-integration-safety.ts";

const EXPECTED_BASE_TREE = "1111111111111111111111111111111111111111";
const OBSERVED_CLEAN_TREE = "1111111111111111111111111111111111111111";
const DRIFTED_LIVE_TREE = "2222222222222222222222222222222222222222";

const OWNED_TOUCHED_PATH = "evals/reproduce/src/p82-integration-safety.ts";
const UNRELATED_USER_PATH = "packages/core/src/unrelated-user-edit.ts";
const FORBIDDEN_CHANGELOG_PATH = "CHANGELOG.md";

function makeInput(overrides: Partial<CheckoutDriftInput> = {}): CheckoutDriftInput {
  return {
    expectedBaseTree: EXPECTED_BASE_TREE,
    observedLiveTree: OBSERVED_CLEAN_TREE,
    touchedPaths: [OWNED_TOUCHED_PATH],
    unrelatedUserPaths: [UNRELATED_USER_PATH],
    forbiddenPaths: [FORBIDDEN_CHANGELOG_PATH],
    ...overrides,
  };
}

function expectStopped(audit: IntegrationSafetyAudit): void {
  expect(audit.schema).toBe(P82_INTEGRATION_SAFETY_SCHEMA);
  expect(audit.schema).toBe("cortex/p82-integration-safety@1");
  expect(audit.safeToWrite).toBe(false);
  expect(Array.isArray(audit.reasons)).toBe(true);
  expect(audit.reasons.length).toBeGreaterThan(0);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.trim().length).toBeGreaterThan(0);
  }
}

describe("p82 integration safety negative controls", () => {
  test("exports the frozen integration safety schema identifier", () => {
    expect(P82_INTEGRATION_SAFETY_SCHEMA).toBe(
      "cortex/p82-integration-safety@1",
    );
  });

  test("clean checkout with disjoint owned touch is allowed as baseline", () => {
    const audit: IntegrationSafetyAudit =
      verifyCheckoutDriftGuard(makeInput());

    expect(audit.schema).toBe(P82_INTEGRATION_SAFETY_SCHEMA);
    expect(audit.safeToWrite).toBe(true);
    expect(audit.driftDetected).toBe(false);
    expect(audit.unrelatedCollisionDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(false);
    expect(Array.isArray(audit.reasons)).toBe(true);
  });

  test("injected checkout drift stops the live writer", () => {
    const audit = verifyCheckoutDriftGuard(
      makeInput({ observedLiveTree: DRIFTED_LIVE_TREE }),
    );

    expectStopped(audit);
    expect(audit.driftDetected).toBe(true);
    expect(audit.unrelatedCollisionDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(false);
  });

  test("collision with unrelated user edits stops the live writer", () => {
    const audit = verifyCheckoutDriftGuard(
      makeInput({
        touchedPaths: [OWNED_TOUCHED_PATH, UNRELATED_USER_PATH],
        unrelatedUserPaths: [UNRELATED_USER_PATH],
      }),
    );

    expectStopped(audit);
    expect(audit.unrelatedCollisionDetected).toBe(true);
    expect(audit.driftDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(false);
  });

  test("touching forbidden CHANGELOG.md stops the live writer", () => {
    const audit = verifyCheckoutDriftGuard(
      makeInput({
        touchedPaths: [OWNED_TOUCHED_PATH, FORBIDDEN_CHANGELOG_PATH],
        forbiddenPaths: [FORBIDDEN_CHANGELOG_PATH],
      }),
    );

    expectStopped(audit);
    expect(audit.forbiddenPathTouched).toBe(true);
    expect(audit.driftDetected).toBe(false);
    expect(audit.unrelatedCollisionDetected).toBe(false);
  });

  test("all three faults together still stop the live writer", () => {
    const audit = verifyCheckoutDriftGuard(
      makeInput({
        observedLiveTree: DRIFTED_LIVE_TREE,
        touchedPaths: [
          OWNED_TOUCHED_PATH,
          UNRELATED_USER_PATH,
          FORBIDDEN_CHANGELOG_PATH,
        ],
        unrelatedUserPaths: [UNRELATED_USER_PATH],
        forbiddenPaths: [FORBIDDEN_CHANGELOG_PATH],
      }),
    );

    expectStopped(audit);
    expect(audit.driftDetected).toBe(true);
    expect(audit.unrelatedCollisionDetected).toBe(true);
    expect(audit.forbiddenPathTouched).toBe(true);
  });
});

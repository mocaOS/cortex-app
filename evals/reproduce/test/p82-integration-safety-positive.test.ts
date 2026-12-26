/**
 * Independent positive control for the p82 integration safety guard.
 *
 * Exercises only the frozen consumer surface of
 * evals/reproduce/src/p82-integration-safety.ts:
 *   - a matching expected/observed base tree,
 *   - touched paths disjoint from declared unrelated user paths,
 *   - forbidden paths naming the two public changelog surfaces, with zero
 *     touched-path overlap,
 * must yield safeToWrite true, driftDetected false,
 * unrelatedCollisionDetected false and forbiddenPathTouched false.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_INTEGRATION_SAFETY_SCHEMA,
  verifyCheckoutDriftGuard,
} from "../src/p82-integration-safety.ts";
import type {
  CheckoutDriftInput,
  IntegrationSafetyAudit,
} from "../src/p82-integration-safety.ts";

const BASE_TREE = "ba9951afabfdd624d4a36d8d4d70386fd341c8e9";

const FORBIDDEN_PATHS: readonly string[] = [
  "CHANGELOG.md",
  "apps/docs/pages/changelog.mdx",
];

describe("p82 integration safety positive control", () => {
  test("exposes the frozen schema identifier", () => {
    expect(P82_INTEGRATION_SAFETY_SCHEMA).toBe(
      "cortex/p82-integration-safety@1",
    );
  });

  test("matching base tree with disjoint unrelated paths and zero forbidden paths is safe to write", () => {
    const touchedPaths: readonly string[] = [
      "evals/reproduce/src/p82-integration-safety.ts",
      "evals/reproduce/test/p82-integration-safety-positive.test.ts",
    ];
    const unrelatedUserPaths: readonly string[] = [
      "README.md",
      "notes/user-scratch.md",
      "apps/docs/pages/unrelated-note.mdx",
    ];

    const relatedTouched = new Set(touchedPaths);
    expect(unrelatedUserPaths.some((path) => relatedTouched.has(path))).toBe(false);
    expect(FORBIDDEN_PATHS.some((path) => relatedTouched.has(path))).toBe(false);

    const input: CheckoutDriftInput = {
      expectedBaseTree: BASE_TREE,
      observedLiveTree: BASE_TREE,
      touchedPaths,
      unrelatedUserPaths,
      forbiddenPaths: FORBIDDEN_PATHS,
    };

    const audit: IntegrationSafetyAudit = verifyCheckoutDriftGuard(input);

    expect(audit.schema).toBe(P82_INTEGRATION_SAFETY_SCHEMA);
    expect(audit.safeToWrite).toBe(true);
    expect(audit.driftDetected).toBe(false);
    expect(audit.unrelatedCollisionDetected).toBe(false);
    expect(audit.forbiddenPathTouched).toBe(false);
    expect(Array.isArray(audit.reasons)).toBe(true);
  });
});

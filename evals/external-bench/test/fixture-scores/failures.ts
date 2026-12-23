/**
 * Mixed-variant negative controls (§2.2: mixed variants must not yield a
 * successful canonical fixture run). The fixtures are plain data and the
 * validator is a tiny pure seam for positive/negative control tests; the real
 * external runner owns canonical rejection behavior at its own boundary.
 */

import type { MixedVariantFailure, VariantEntry } from "./types.ts";

export class FixtureVariantError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FixtureVariantError";
    this.code = code;
  }
}

/** Reject empty declarations and any item whose variant disagrees with the run. */
export function assertSingleVariant(
  declaredVariant: string,
  entries: readonly VariantEntry[],
): void {
  if (typeof declaredVariant !== "string" || declaredVariant.trim().length === 0) {
    throw new FixtureVariantError(
      "empty_fixture",
      "fixture declaredVariant must be a non-empty string",
    );
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new FixtureVariantError(
      "empty_fixture",
      "fixture must contain at least one variant-tagged entry",
    );
  }
  const mismatched = entries.filter((entry) => entry.variant !== declaredVariant);
  if (mismatched.length > 0) {
    const variants = [...new Set([declaredVariant, ...entries.map((entry) => entry.variant)])];
    throw new FixtureVariantError(
      "variant_mix",
      `variant_mix: declared ${declaredVariant} but found ${variants.join(", ")}; mixed variants cannot form a canonical fixture run`,
    );
  }
}

export const mixedVariantFailures: MixedVariantFailure[] = [
  {
    id: "qa-mixed-item-variants",
    domain: "qa",
    declaredVariant: "tiny_qa_v1",
    entries: [
      { id: "qa-01", variant: "tiny_qa_v1" },
      { id: "qa-02", variant: "tiny_qa_v2" },
    ],
    expectedErrorCode: "variant_mix",
    expectedCanonicalSuccess: false,
  },
  {
    id: "retrieval-mixed-query-variants",
    domain: "ranked_retrieval",
    declaredVariant: "tiny_retrieval_v1",
    entries: [
      { id: "rq-1", variant: "tiny_retrieval_v1" },
      { id: "rq-2", variant: "tiny_retrieval_v1" },
      { id: "rq-3", variant: "tiny_retrieval_v2" },
    ],
    expectedErrorCode: "variant_mix",
    expectedCanonicalSuccess: false,
  },
  {
    id: "declared-vs-item-variant",
    domain: "ranked_retrieval",
    declaredVariant: "tiny_retrieval_v1",
    entries: [
      { id: "rq-1", variant: "tiny_retrieval_v2" },
      { id: "rq-2", variant: "tiny_retrieval_v2" },
    ],
    expectedErrorCode: "variant_mix",
    expectedCanonicalSuccess: false,
  },
];

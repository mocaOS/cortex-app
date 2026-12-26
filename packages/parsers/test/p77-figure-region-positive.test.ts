/**
 * Independent positive control for the p77 figure-region contract.
 *
 * Pins the verifier's positive path:
 * 1. the schema tag is cortex/p77-figure-region@1;
 * 2. an unchanged figure and its caption on the same revision verify as
 *    verified_same_revision with verified true and no visual processing;
 * 3. the same figure digest and caption re-anchored to a new revision verify
 *    as reanchored with verified true.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_FIGURE_REGION_SCHEMA,
  verifyFigureRegionBinding,
  type FigureBBox,
  type FigureRegionDescriptor,
  type FigureRegionStatus,
  type FigureVerificationResult,
} from "../src/p77-figure-region.ts";

const PRIOR_REVISION = "revision:annual-report-2026:sha256:1a2b3c4d";
const CURRENT_REVISION = "revision:annual-report-2027:sha256:5e6f7a8b";
const FIGURE_DIGEST =
  "sha256:9c0d1e2f3a4b5c6d7e8f9012abcdef34567890abcdef1234567890abcdef9876";
const CAPTION = "Figure 3. Quarterly revenue by region, 2026.";

const BBOX: FigureBBox = { x: 72, y: 318, width: 448, height: 264 };

function descriptor(
  overrides: Partial<FigureRegionDescriptor> = {},
): FigureRegionDescriptor {
  return {
    revisionHash: PRIOR_REVISION,
    page: 4,
    figureIndex: 2,
    figureDigest: FIGURE_DIGEST,
    caption: CAPTION,
    bbox: { ...BBOX },
    ...overrides,
  };
}

function assertPositiveResult(result: FigureVerificationResult): void {
  expect(result.schema).toBe(P77_FIGURE_REGION_SCHEMA);
  expect(typeof result.status).toBe("string");
  expect(typeof result.verified).toBe("boolean");
  expect(typeof result.visualProcessingUsed).toBe("boolean");
  expect(Array.isArray(result.reasons)).toBe(true);
  for (const reason of result.reasons) {
    expect(typeof reason).toBe("string");
  }
}

describe("p77 figure region positive control", () => {
  test("schema constant identifies the figure-region contract", () => {
    expect(P77_FIGURE_REGION_SCHEMA).toBe("cortex/p77-figure-region@1");
  });

  test("unchanged figure and caption on the same revision verify as verified_same_revision", () => {
    const prior = descriptor();
    const current = descriptor();

    const result: FigureVerificationResult = verifyFigureRegionBinding(
      prior,
      current,
    );

    assertPositiveResult(result);
    const status: FigureRegionStatus = result.status;
    expect(status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("same revision with explicit bounded options still verifies without visual processing", () => {
    const prior = descriptor({ cropBytes: 2048 });
    const current = descriptor({ cropBytes: 2048 });

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
      maxCropBudgetBytes: 4096,
      allowVisualCrop: false,
      bboxTolerance: 1,
    });

    assertPositiveResult(result);
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("unchanged figure and caption re-anchored to a new revision verify as reanchored", () => {
    const prior = descriptor();
    const current = descriptor({ revisionHash: CURRENT_REVISION });

    const result = verifyFigureRegionBinding(prior, current);

    assertPositiveResult(result);
    const status: FigureRegionStatus = result.status;
    expect(status).toBe("reanchored");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("re-anchored figure with a small layout shift within tolerance stays verified", () => {
    const prior = descriptor();
    const current = descriptor({
      revisionHash: CURRENT_REVISION,
      bbox: { x: 80, y: 330, width: 448, height: 264 },
    });

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
      bboxTolerance: 32,
    });

    assertPositiveResult(result);
    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });
});

/**
 * Independent negative/failure controls for figure region binding.
 *
 * These tests import only the frozen contract from
 * "../src/p77-figure-region.ts" and verify rejection (verified: false) for:
 *   1. swapped figureDigest -> figure_swapped,
 *   2. shifted bbox -> bbox_shifted,
 *   3. changed caption -> caption_changed,
 *   4. removed/missing source -> source_missing,
 *   5. crop exceeding maxCropBudgetBytes -> crop_budget_exceeded.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_FIGURE_REGION_SCHEMA,
  verifyFigureRegionBinding,
  type FigureBBox,
  type FigureRegionDescriptor,
  type FigureVerificationResult,
} from "../src/p77-figure-region.ts";

function makeBBox(): FigureBBox {
  return { x: 12, y: 48, width: 320, height: 240 };
}

function makeDescriptor(): FigureRegionDescriptor {
  return {
    revisionHash: "rev-sha256-4f2a",
    page: 3,
    figureIndex: 2,
    figureDigest: "fig-digest-9c1e",
    caption: "Figure 2. Revenue by segment, FY2025.",
    bbox: makeBBox(),
  };
}

function expectRejected(
  result: FigureVerificationResult,
  status:
    | "figure_swapped"
    | "bbox_shifted"
    | "caption_changed"
    | "source_missing"
    | "crop_budget_exceeded",
): void {
  expect(result.schema).toBe(P77_FIGURE_REGION_SCHEMA);
  expect(result.verified).toBe(false);
  expect(result.status).toBe(status);
  expect(Array.isArray(result.reasons)).toBe(true);
  expect(result.reasons.length).toBeGreaterThan(0);
  expect(typeof result.visualProcessingUsed).toBe("boolean");
}

describe("p77 figure-region independent negative controls", () => {
  test("baseline identical figure region is verified on the same revision", () => {
    const prior = makeDescriptor();
    const current = makeDescriptor();

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
    });

    expect(result.schema).toBe(P77_FIGURE_REGION_SCHEMA);
    expect(result.verified).toBe(true);
    expect(result.status).toBe("verified_same_revision");
    expect(typeof result.visualProcessingUsed).toBe("boolean");
  });

  test("swapped figureDigest is rejected as figure_swapped", () => {
    const prior = makeDescriptor();
    const current: FigureRegionDescriptor = {
      ...makeDescriptor(),
      figureDigest: "fig-digest-other",
    };

    expect(current.caption).toBe(prior.caption);
    expect(current.bbox).toEqual(prior.bbox);
    expect(current.figureDigest).not.toBe(prior.figureDigest);

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
    });

    expectRejected(result, "figure_swapped");
  });

  test("shifted bbox is rejected as bbox_shifted", () => {
    const prior = makeDescriptor();
    const current: FigureRegionDescriptor = {
      ...makeDescriptor(),
      bbox: {
        x: prior.bbox.x + 64,
        y: prior.bbox.y + 32,
        width: prior.bbox.width,
        height: prior.bbox.height,
      },
    };

    expect(current.figureDigest).toBe(prior.figureDigest);
    expect(current.caption).toBe(prior.caption);
    expect(current.bbox).not.toEqual(prior.bbox);

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
    });

    expectRejected(result, "bbox_shifted");
  });

  test("changed caption is rejected as caption_changed", () => {
    const prior = makeDescriptor();
    const current: FigureRegionDescriptor = {
      ...makeDescriptor(),
      caption: "Figure 2. Revenue by region, FY2025.",
    };

    expect(current.figureDigest).toBe(prior.figureDigest);
    expect(current.bbox).toEqual(prior.bbox);
    expect(current.caption).not.toBe(prior.caption);

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
    });

    expectRejected(result, "caption_changed");
  });

  test("removed or missing source is rejected as source_missing", () => {
    const prior = makeDescriptor();
    const current = makeDescriptor();

    const withoutCurrent = verifyFigureRegionBinding(prior, null, {
      sourcePresent: true,
    });
    expectRejected(withoutCurrent, "source_missing");

    const sourceAbsent = verifyFigureRegionBinding(prior, current, {
      sourcePresent: false,
    });
    expectRejected(sourceAbsent, "source_missing");
  });

  test("crop exceeding maxCropBudgetBytes is rejected as crop_budget_exceeded", () => {
    const prior: FigureRegionDescriptor = {
      ...makeDescriptor(),
      cropBytes: 4096,
    };
    const current: FigureRegionDescriptor = {
      ...makeDescriptor(),
      cropBytes: 8192,
    };

    expect(current.figureDigest).toBe(prior.figureDigest);
    expect(current.caption).toBe(prior.caption);
    expect(current.bbox).toEqual(prior.bbox);
    expect(current.cropBytes).toBeGreaterThan(2048);

    const result = verifyFigureRegionBinding(prior, current, {
      sourcePresent: true,
      allowVisualCrop: true,
      maxCropBudgetBytes: 2048,
    });

    expectRejected(result, "crop_budget_exceeded");
  });
});

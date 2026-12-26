import { describe, expect, test } from "bun:test";

import {
  P77_FIGURE_REGION_SCHEMA,
  verifyFigureRegionBinding,
  type FigureRegionDescriptor,
} from "../src/p77-figure-region.ts";

function descriptor(
  overrides: Partial<FigureRegionDescriptor> = {},
): FigureRegionDescriptor {
  return {
    revisionHash: "rev-a",
    page: 2,
    figureIndex: 1,
    figureDigest: "digest-1",
    caption: "Figure 1. Architecture overview",
    bbox: { x: 10, y: 20, width: 100, height: 50 },
    ...overrides,
  };
}

describe("p77 figure region binding", () => {
  test("verifies an unchanged figure and caption on the same revision", () => {
    const prior = descriptor();
    const current = descriptor();
    const result = verifyFigureRegionBinding(prior, current);

    expect(result.schema).toBe(P77_FIGURE_REGION_SCHEMA);
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("normalizes caption whitespace before comparison", () => {
    const prior = descriptor({ caption: "  Figure 1.  Overview  " });
    const current = descriptor({ caption: "Figure 1.  Overview" });
    const result = verifyFigureRegionBinding(prior, current);

    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
  });

  test("accepts bbox movement within default tolerance and reports reanchored on changed page or revision", () => {
    const prior = descriptor();
    const current = descriptor({
      revisionHash: "rev-b",
      page: 3,
      bbox: { x: 10.005, y: 19.995, width: 100.004, height: 50.006 },
    });
    const result = verifyFigureRegionBinding(prior, current);

    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("reanchors when only the revision hash changes on the same page", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ revisionHash: "rev-b" }),
    );
    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
  });

  test("reanchors when only the page changes on the same revision", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ page: 7 }),
    );
    expect(result.status).toBe("reanchored");
    expect(result.verified).toBe(true);
  });

  test("respects a custom bbox tolerance", () => {
    const prior = descriptor();
    const current = descriptor({
      bbox: { x: 10.02, y: 20, width: 100, height: 50 },
    });

    expect(verifyFigureRegionBinding(prior, current).status).toBe(
      "bbox_shifted",
    );
    expect(
      verifyFigureRegionBinding(prior, current, { bboxTolerance: 0.05 }).status,
    ).toBe("verified_same_revision");
  });

  test("flags figure swapped before caption or bbox checks", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({
        figureDigest: "digest-2",
        caption: "Changed",
        bbox: { x: 0, y: 0, width: 1, height: 1 },
      }),
    );
    expect(result.status).toBe("figure_swapped");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("flags caption change after trimming", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ caption: "Figure 1. Different caption" }),
    );
    expect(result.status).toBe("caption_changed");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test.each([
    { x: 10.02, y: 20, width: 100, height: 50 },
    { x: 10, y: 20.02, width: 100, height: 50 },
    { x: 10, y: 20, width: 100.02, height: 50 },
    { x: 10, y: 20, width: 100, height: 50.02 },
  ])("flags bbox shift beyond tolerance %o", (bbox) => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ bbox }),
    );
    expect(result.status).toBe("bbox_shifted");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("reports source_missing when source is absent", () => {
    const result = verifyFigureRegionBinding(descriptor(), descriptor(), {
      sourcePresent: false,
    });
    expect(result.status).toBe("source_missing");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("reports source_missing when current descriptor is null, even with visual crop allowed", () => {
    const result = verifyFigureRegionBinding(descriptor(), null, {
      allowVisualCrop: true,
      maxCropBudgetBytes: 1024,
    });
    expect(result.status).toBe("source_missing");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("rejects a visual crop exceeding the default zero budget", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ cropBytes: 10 }),
      { allowVisualCrop: true },
    );
    expect(result.status).toBe("crop_budget_exceeded");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("rejects a visual crop exceeding an explicit budget", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ cropBytes: 2048 }),
      { allowVisualCrop: true, maxCropBudgetBytes: 1024 },
    );
    expect(result.status).toBe("crop_budget_exceeded");
    expect(result.verified).toBe(false);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("uses bounded visual processing when crop is allowed and within budget", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ cropBytes: 512 }),
      { allowVisualCrop: true, maxCropBudgetBytes: 1024 },
    );
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(true);
  });

  test("ignores crop bytes when allowVisualCrop is false", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ cropBytes: 999_999 }),
    );
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("does not mark visual processing used for a zero-byte crop", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ cropBytes: 0 }),
      { allowVisualCrop: true, maxCropBudgetBytes: 0 },
    );
    expect(result.status).toBe("verified_same_revision");
    expect(result.verified).toBe(true);
    expect(result.visualProcessingUsed).toBe(false);
  });

  test("crop budget check precedes figure digest check", () => {
    const result = verifyFigureRegionBinding(
      descriptor(),
      descriptor({ figureDigest: "digest-2", cropBytes: 100 }),
      { allowVisualCrop: true, maxCropBudgetBytes: 50 },
    );
    expect(result.status).toBe("crop_budget_exceeded");
    expect(result.verified).toBe(false);
  });
});

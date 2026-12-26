/**
 * Version-bound figure region descriptors and bounded local verification.
 *
 * A figure binding is verified only when the source is present, any optional
 * visual crop stays within the configured byte budget, the figure digest and
 * normalized caption match, and the bounding box remains within tolerance.
 * Visual processing is never used unless explicitly allowed and a bounded crop
 * was supplied.
 */

export const P77_FIGURE_REGION_SCHEMA = "cortex/p77-figure-region@1" as const;

export interface FigureBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FigureRegionDescriptor {
  revisionHash: string;
  page: number;
  figureIndex: number;
  figureDigest: string;
  caption: string;
  bbox: FigureBBox;
  cropBytes?: number;
}

export type FigureRegionStatus =
  | "verified_same_revision"
  | "reanchored"
  | "figure_swapped"
  | "bbox_shifted"
  | "caption_changed"
  | "crop_budget_exceeded"
  | "source_missing";

export interface FigureVerificationResult {
  schema: typeof P77_FIGURE_REGION_SCHEMA;
  status: FigureRegionStatus;
  verified: boolean;
  visualProcessingUsed: boolean;
  reasons: string[];
}

const DEFAULT_BBOX_TOLERANCE = 0.01;
const DEFAULT_MAX_CROP_BUDGET_BYTES = 0;

function result(
  status: FigureRegionStatus,
  verified: boolean,
  visualProcessingUsed: boolean,
  reasons: string[],
): FigureVerificationResult {
  return {
    schema: P77_FIGURE_REGION_SCHEMA,
    status,
    verified,
    visualProcessingUsed,
    reasons,
  };
}

export function verifyFigureRegionBinding(
  prior: FigureRegionDescriptor,
  current: FigureRegionDescriptor | null,
  options?: {
    sourcePresent?: boolean;
    maxCropBudgetBytes?: number;
    allowVisualCrop?: boolean;
    bboxTolerance?: number;
  },
): FigureVerificationResult {
  const allowVisualCrop = options?.allowVisualCrop ?? false;
  const bboxTolerance = options?.bboxTolerance ?? DEFAULT_BBOX_TOLERANCE;
  const maxCropBudgetBytes =
    options?.maxCropBudgetBytes ?? DEFAULT_MAX_CROP_BUDGET_BYTES;

  if (options?.sourcePresent === false || current === null) {
    return result("source_missing", false, false, [
      "source_missing: figure source is absent or unreadable",
    ]);
  }

  const cropBytes = current.cropBytes ?? 0;
  if (allowVisualCrop && cropBytes > maxCropBudgetBytes) {
    return result("crop_budget_exceeded", false, false, [
      `crop_budget_exceeded: crop of ${cropBytes} bytes exceeds budget of ${maxCropBudgetBytes} bytes`,
    ]);
  }

  if (prior.figureDigest !== current.figureDigest) {
    return result("figure_swapped", false, false, [
      `figure_swapped: figure digest changed from ${prior.figureDigest} to ${current.figureDigest}`,
    ]);
  }

  const priorCaption = prior.caption.trim();
  const currentCaption = current.caption.trim();
  if (priorCaption !== currentCaption) {
    return result("caption_changed", false, false, [
      "caption_changed: normalized caption text differs",
    ]);
  }

  const dx = Math.abs(current.bbox.x - prior.bbox.x);
  const dy = Math.abs(current.bbox.y - prior.bbox.y);
  const dw = Math.abs(current.bbox.width - prior.bbox.width);
  const dh = Math.abs(current.bbox.height - prior.bbox.height);
  if (
    dx > bboxTolerance ||
    dy > bboxTolerance ||
    dw > bboxTolerance ||
    dh > bboxTolerance
  ) {
    return result("bbox_shifted", false, false, [
      `bbox_shifted: box moved or resized beyond tolerance ${bboxTolerance} (dx=${dx}, dy=${dy}, dw=${dw}, dh=${dh})`,
    ]);
  }

  const sameRevisionAndPage =
    prior.revisionHash === current.revisionHash && prior.page === current.page;
  const status: FigureRegionStatus = sameRevisionAndPage
    ? "verified_same_revision"
    : "reanchored";
  const visualProcessingUsed = Boolean(allowVisualCrop && cropBytes > 0);
  const reasons = sameRevisionAndPage
    ? [
        "figure_digest_match",
        "caption_match",
        "bbox_within_tolerance",
        ...(visualProcessingUsed
          ? [`bounded_visual_crop: ${cropBytes} bytes`]
          : []),
      ]
    : [
        "reanchored: figure digest, caption and bbox verified on a different revision or page",
        ...(visualProcessingUsed
          ? [`bounded_visual_crop: ${cropBytes} bytes`]
          : []),
      ];

  return result(status, true, visualProcessingUsed, reasons);
}

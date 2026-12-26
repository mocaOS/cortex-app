import { createHash } from "node:crypto";

export const P80_CHURN_STREAM_SCHEMA = "cortex/p80-churn-stream@1" as const;

export type ChurnOpKind = "insert" | "supersede" | "rename" | "delete";

export interface ChurnOperation {
  round: number;
  seq: number;
  kind: ChurnOpKind;
  targetId: string;
  scopeId: string;
  payloadDigest: string;
}

export interface ChurnFreshnessAudit {
  schema: typeof P80_CHURN_STREAM_SCHEMA;
  ok: boolean;
  staleHitCount: number;
  p95RatioVsClean: number;
  staleDuringPausedMaintenance: boolean;
  reasons: string[];
}

const CHURN_KINDS: readonly ChurnOpKind[] = [
  "insert",
  "supersede",
  "rename",
  "delete",
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizePositiveInt(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

export function generateDeterministicChurnStream(input: {
  seed: number;
  corpusSize: number;
  scopeIds: readonly string[];
  rounds?: number;
  editFractionPerRound?: number;
}): ChurnOperation[] {
  const seed = Number.isFinite(input.seed) ? input.seed >>> 0 : 0;
  const corpusSize = Number.isFinite(input.corpusSize)
    ? Math.max(1, Math.floor(input.corpusSize))
    : 1;
  const rounds = normalizePositiveInt(input.rounds ?? 10, 10);
  const editFractionPerRound =
    input.editFractionPerRound !== undefined &&
    Number.isFinite(input.editFractionPerRound)
      ? Math.max(0, input.editFractionPerRound)
      : 0.1;
  const editsPerRound = Math.max(
    1,
    Math.round(corpusSize * editFractionPerRound),
  );
  const scopeIds =
    input.scopeIds.length > 0 ? input.scopeIds : ["scope-0"];

  const rng = mulberry32(seed);
  const kindOffset = Math.floor(rng() * CHURN_KINDS.length);
  const operations: ChurnOperation[] = [];
  let seq = 0;
  let insertCounter = 0;

  for (let round = 1; round <= rounds; round += 1) {
    for (let edit = 0; edit < editsPerRound; edit += 1) {
      const kind = CHURN_KINDS[(seq + kindOffset) % CHURN_KINDS.length]!;
      const scopeIndex = Math.floor(rng() * scopeIds.length);
      const scopeId = scopeIds[Math.min(scopeIndex, scopeIds.length - 1)]!;
      const targetIndex = Math.floor(rng() * corpusSize);

      let targetId: string;
      if (kind === "insert") {
        targetId = `doc-${corpusSize + insertCounter}`;
        insertCounter += 1;
      } else {
        targetId = `doc-${targetIndex}`;
      }

      const payloadDigest = sha256Hex(
        `${P80_CHURN_STREAM_SCHEMA}\u0000${seed}\u0000${round}\u0000${seq}\u0000${kind}\u0000${targetId}\u0000${scopeId}`,
      );

      operations.push({
        round,
        seq,
        kind,
        targetId,
        scopeId,
        payloadDigest,
      });
      seq += 1;
    }
  }

  return operations;
}

export function auditPostChurnFreshness(input: {
  checks: readonly {
    targetId: string;
    expectedState: "present" | "superseded" | "deleted";
    observedState: "present" | "superseded" | "deleted";
  }[];
  cleanP95Ms: number;
  postChurnP95Ms: number;
  maintenancePaused?: boolean;
}): ChurnFreshnessAudit {
  const maintenancePaused = input.maintenancePaused === true;
  const staleHitCount = input.checks.filter(
    (check) => check.observedState !== check.expectedState,
  ).length;
  const p95RatioVsClean =
    input.cleanP95Ms > 0
      ? input.postChurnP95Ms / input.cleanP95Ms
      : Number.POSITIVE_INFINITY;
  const staleDuringPausedMaintenance =
    maintenancePaused && staleHitCount > 0;
  const reasons: string[] = [];

  if (staleHitCount > 0) {
    reasons.push(
      `stale hits observed after churn: ${staleHitCount} of ${input.checks.length}`,
    );
  }
  if (!(p95RatioVsClean <= 1.25)) {
    reasons.push(
      `post-churn p95 ratio ${String(p95RatioVsClean)} exceeds 1.25`,
    );
  }
  if (staleDuringPausedMaintenance) {
    reasons.push("stale hits observed while maintenance was paused");
  }

  const ok =
    staleHitCount === 0 &&
    p95RatioVsClean <= 1.25;

  return {
    schema: P80_CHURN_STREAM_SCHEMA,
    ok,
    staleHitCount,
    p95RatioVsClean,
    staleDuringPausedMaintenance,
    reasons,
  };
}

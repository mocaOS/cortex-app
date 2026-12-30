/**
 * Wave 112 p112-17 positive control — real post-churn reader visibility.
 *
 * The scale verifier must not fabricate observedState from op.kind. This test
 * drives `runScaleVerification` with a deterministic churn stream covering
 * rename, delete, insert and supersede operations, opens a fresh real reader
 * over the resulting store to confirm the post-churn states, and asserts the
 * audit reports zero stale hits on a clean run.
 *
 * A second fixture pre-retracts the insert op's evidence ids and tombstones the
 * deterministic insert payload before the run, so the insert cannot become
 * reader-visible. A real reader probe must classify that insert as absent and
 * raise staleHitCount; a tautological observedState=expectedState mapping would
 * still report staleHitCount === 0 and fail this control.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import {
  generateDeterministicChurnStream,
  type ChurnOperation,
} from "../src/p80-churn-stream.ts";
import { runScaleVerification } from "../src/p106-scale-verify.ts";

const SEED = 17;
const CHURN_SCOPE = "scope:p106-churn";
const SCALE_SCOPE = "scope:p106-scale";
const CHURN = {
  corpusSize: 4,
  rounds: 4,
  editFractionPerRound: 0.25,
} as const;
const FOOTPRINT = {
  rowCounts: [16],
  selectivities: [0.5],
  maxSlabBytes: 16 * 1024 * 1024,
} as const;
const BASE_TMP = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

function expectedChurnOps(): ChurnOperation[] {
  return generateDeterministicChurnStream({
    seed: SEED,
    corpusSize: CHURN.corpusSize,
    scopeIds: [CHURN_SCOPE],
    rounds: CHURN.rounds,
    editFractionPerRound: CHURN.editFractionPerRound,
  });
}

function insertSubjectId(op: ChurnOperation): string {
  return `${op.targetId}#${op.seq}`;
}

function insertPayload(op: ChurnOperation): string {
  return `churn insert ${op.targetId} ${op.payloadDigest} amber harbor query`;
}

async function seedStaleInsertFixture(
  dbPath: string,
  ops: readonly ChurnOperation[],
): Promise<ChurnOperation[]> {
  const insertOps = ops.filter((op) => op.kind === "insert");
  if (insertOps.length === 0) {
    throw new Error("fixture stream must contain an insert op");
  }
  const engine = new CortexEngine({ dbPath });
  try {
    const principal = generateKeypair("human:p112-17-fixture", "human");
    engine.registerPrincipal(principal);
    if (!engine.getScope(SCALE_SCOPE)) {
      engine.createScope(
        { id: SCALE_SCOPE, name: "p112-17 scale", kind: "private" },
        principal,
      );
    }
    if (!engine.getScope(CHURN_SCOPE)) {
      engine.createScope(
        { id: CHURN_SCOPE, name: "p112-17 churn", kind: "private" },
        principal,
      );
    }
    for (const op of insertOps) {
      const retractedIds = Array.from(
        new Set([insertSubjectId(op), op.targetId]),
      );
      for (const evidenceId of retractedIds) {
        await engine.recordEvidence(
          {
            scopeId: CHURN_SCOPE,
            evidenceId,
            content: `p112-17 pre-retracted ${evidenceId} ${op.payloadDigest} amber harbor query`,
            sourceClass: "churn",
            sourceUri: `p112-17://pre-retracted/${evidenceId}`,
          },
          principal,
        );
        engine.forget(
          {
            scopeId: CHURN_SCOPE,
            evidenceId,
            reason: "p112-17 pre-retract insert subject to force real missing visibility",
          },
          principal,
        );
      }
      const tombstoneId = `p112-17-insert-tombstone-${op.seq}`;
      await engine.recordEvidence(
        {
          scopeId: CHURN_SCOPE,
          evidenceId: tombstoneId,
          content: insertPayload(op),
          sourceClass: "churn",
          sourceUri: `p112-17://tombstone/${tombstoneId}`,
        },
        principal,
      );
      engine.forget(
        {
          scopeId: CHURN_SCOPE,
          evidenceId: tombstoneId,
          reason: "p112-17 tombstone deterministic insert payload",
        },
        principal,
      );
    }
    return insertOps;
  } finally {
    engine.close();
  }
}

async function assertRealReaderPostState(
  dbPath: string,
  ops: readonly ChurnOperation[],
): Promise<void> {
  const reader = new CortexEngine({ dbPath });
  try {
    reader.registerPrincipal(generateKeypair("human:p112-17-reader", "human"));
    const activeIds = new Set(reader.listEvidence(CHURN_SCOPE).map((row) => row.id));
    for (const op of ops) {
      if (op.kind === "insert" || op.kind === "rename") {
        expect(activeIds.has(`${op.targetId}#${op.seq}`)).toBe(true);
      } else if (op.kind === "delete") {
        expect(activeIds.has(op.targetId)).toBe(false);
      } else if (op.kind === "supersede") {
        expect(activeIds.has(op.targetId)).toBe(false);
        expect(activeIds.has(`${op.targetId}#${op.seq}`)).toBe(true);
      }
    }
  } finally {
    reader.close();
  }
}

describe("p112-17 real post-churn reader visibility", () => {
  test("clean churn covering delete/supersede/insert/rename matches real reader state with staleHitCount === 0", async () => {
    const ops = expectedChurnOps();
    expect(new Set(ops.map((op) => op.kind))).toEqual(
      new Set(["insert", "rename", "supersede", "delete"]),
    );
    const dir = mkdtempSync(join(BASE_TMP, "p112-17-clean-"));
    const dbPath = join(dir, "scale.sqlite");
    try {
      const result = await runScaleVerification({
        fast: true,
        seed: SEED,
        dbPath,
        churn: CHURN,
        footprint: FOOTPRINT,
      });

      expect(result.churn.staleHitCount).toBe(0);
      expect(result.twoProcess.staleHitCount).toBe(0);
      expect(result.churn.audit.staleHitCount).toBe(0);
      expect(result.churn.audit.ok).toBe(true);
      expect(
        result.churn.audit.reasons.some((reason) => /stale hits/u.test(reason)),
      ).toBe(false);
      const staleCheck = result.checks.find(
        (check) => check.name === "stale_hits_zero",
      );
      expect(staleCheck?.ok).toBe(true);
      expect(result.twoProcess.ok).toBe(true);
      expect(result.churn.ok).toBe(true);

      await assertRealReaderPostState(dbPath, ops);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("reader-invisible insert op produces staleHitCount >= 1 and fails stale_hits_zero instead of tautological zero", async () => {
    const ops = expectedChurnOps();
    const dir = mkdtempSync(join(BASE_TMP, "p112-17-stale-"));
    const dbPath = join(dir, "scale.sqlite");
    try {
      const insertOps = await seedStaleInsertFixture(dbPath, ops);
      const result = await runScaleVerification({
        fast: true,
        seed: SEED,
        dbPath,
        churn: CHURN,
        footprint: FOOTPRINT,
      });

      expect(result.churn.staleHitCount).toBeGreaterThanOrEqual(1);
      expect(result.twoProcess.staleHitCount).toBe(result.churn.staleHitCount);
      expect(result.churn.audit.ok).toBe(false);
      expect(
        result.churn.audit.reasons.some((reason) =>
          /stale hits observed after churn/u.test(reason),
        ),
      ).toBe(true);
      const staleCheck = result.checks.find(
        (check) => check.name === "stale_hits_zero",
      );
      expect(staleCheck?.ok).toBe(false);
      expect(result.twoProcess.ok).toBe(false);
      expect(result.churn.ok).toBe(false);
      expect(result.ok).toBe(false);
      expect(result.fitClaim).toBe(false);

      const reader = new CortexEngine({ dbPath });
      try {
        reader.registerPrincipal(generateKeypair("human:p112-17-verify", "human"));
        const activeIds = new Set(reader.listEvidence(CHURN_SCOPE).map((row) => row.id));
        for (const op of insertOps) {
          const subjectId = insertSubjectId(op);
          expect(activeIds.has(subjectId)).toBe(false);
          expect(activeIds.has(op.targetId)).toBe(false);
          const recalled = await reader.recall({
            scopeId: CHURN_SCOPE,
            query: `${op.targetId} ${op.payloadDigest} amber harbor query`,
            k: 32,
            maxTokens: 512,
            fullContent: false,
          });
          const hit = recalled.items.some(
            (item) =>
              item.id === subjectId ||
              item.id === op.targetId ||
              (typeof item.content === "string" &&
                item.content.includes(op.payloadDigest)),
          );
          expect(hit).toBe(false);
        }
      } finally {
        reader.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

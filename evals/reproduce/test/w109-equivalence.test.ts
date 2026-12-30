import { describe, expect, test } from "bun:test";
import {
  P109_PARENT_COMMIT,
  evaluateP109Equivalence,
} from "../src/p109-equivalence.ts";

function makeInput(overrides: Record<string, unknown> = {}) {
  const declarations = {
    parent: {
      files: {
        "index.d.ts": "export declare class CortexEngine { recall(query: string): Promise<void>; }\n",
      },
      entryExports: ["CortexEngine"],
    },
    candidate: {
      files: {
        "index.d.ts": "export declare class CortexEngine { recall(query: string): Promise<void>; }\n",
      },
      entryExports: ["CortexEngine"],
    },
  };
  const transcript = {
    requestId: "recall-1",
    ids: ["b1", "e1"],
    reasons: ["covered"],
    fences: ["<data>x</data>"],
    denials: [],
    effects: [{ kind: "write", id: "w1", order: 0, digest: "d1" }],
    sqlStatements: 4,
    clockCalls: ["t:1"],
    dbCompatible: true,
  };
  const blocks = Array.from({ length: 20 }, (_, index) => ({
    clusterId: `c-${index}`,
    fixtureDigest: `f-${index}`,
    parentWarmP95Ms: 100 + index,
    candidateWarmP95Ms: (100 + index) * 1.01,
    parentColdMs: 500 + index,
    candidateColdMs: (500 + index) * 1.02,
    parentPeakRssBytes: 1_000_000 + index * 1000,
    candidatePeakRssBytes: (1_000_000 + index * 1000) * 1.02,
    requestsMeasured: 6,
    timeouts: 0,
  }));
  const rehearsal = {
    beforeSiteCount: 3,
    afterSiteCount: 1,
    editedFiles: ["packages/core/src/internal/visibility-seam.ts"],
    consumerEditedFiles: [],
    ownerPredicateMatches: 1,
    typecheckOk: true,
    consumerTestsOk: true,
    changedOutcomes: ["negative-fixture", "visibility-fixture"],
    expectedOutcomes: ["negative-fixture", "visibility-fixture"],
  };
  return {
    schema: "cortex/p109-equivalence@1",
    parentCommit: P109_PARENT_COMMIT,
    declarations,
    transcripts: {
      parent: [transcript],
      candidate: [structuredClone(transcript)],
    },
    blocks,
    rehearsal,
    ...overrides,
  };
}

describe("w109 lane 8 equivalence and next-change rehearsal harness", () => {
  test("accepts only when all four gates pass and bootstrap is deterministic", () => {
    const first = evaluateP109Equivalence(makeInput());
    const second = evaluateP109Equivalence(makeInput());
    expect(first.admit).toBe(true);
    expect(first.decision).toBe("accept_candidate");
    for (const gate of ["declarations", "parity", "cost", "rehearsal"] as const) {
      expect(first.gates[gate].status).toBe("pass");
    }
    expect(first.bootstrap).toEqual(second.bootstrap);
    expect(first.bootstrap!.warmUpper95).toBeLessThanOrEqual(1.02);
    expect(first.bootstrap!.coldUpper95).toBeLessThanOrEqual(1.05);
    expect(first.bootstrap!.rssUpper95).toBeLessThanOrEqual(1.05);
  });

  test("any declaration, transcript, SQL or rehearsal failure retains parent", () => {
    const declFail = evaluateP109Equivalence(
      makeInput({
        declarations: {
          parent: { files: { "index.d.ts": "export declare const A = 1;\n" }, entryExports: ["A"] },
          candidate: {
            files: { "index.d.ts": "export declare const A = 1;\nexport declare const B = 2;\n" },
            entryExports: ["A", "B"],
          },
        },
      }),
    );
    expect(declFail.decision).toBe("retain_parent");
    expect(declFail.admit).toBe(false);
    expect(declFail.gates.declarations.status).toBe("fail");

    const parity = evaluateP109Equivalence(
      makeInput({
        transcripts: {
          parent: [{
            requestId: "r1",
            ids: ["a", "b"],
            reasons: [],
            fences: [],
            denials: [],
            effects: [],
            sqlStatements: 3,
            clockCalls: [],
            dbCompatible: true,
          }],
          candidate: [{
            requestId: "r1",
            ids: ["a", "b"],
            reasons: [],
            fences: [],
            denials: [],
            effects: [],
            sqlStatements: 4,
            clockCalls: [],
            dbCompatible: true,
          }],
        },
      }),
    );
    expect(parity.decision).toBe("retain_parent");
    expect(parity.admit).toBe(false);
    expect(parity.gates.parity.status).toBe("fail");
    expect(parity.gates.parity.reasons.join(" ")).toMatch(/sql/i);

    const rehearsalFail = evaluateP109Equivalence(
      makeInput({
        rehearsal: {
          beforeSiteCount: 3,
          afterSiteCount: 1,
          editedFiles: ["packages/core/src/internal/visibility-seam.ts"],
          consumerEditedFiles: ["packages/sdk/src/index.ts"],
          ownerPredicateMatches: 1,
          typecheckOk: true,
          consumerTestsOk: true,
          changedOutcomes: ["x"],
          expectedOutcomes: ["x"],
        },
      }),
    );
    expect(rehearsalFail.decision).toBe("retain_parent");
    expect(rehearsalFail.admit).toBe(false);
    expect(rehearsalFail.gates.rehearsal.status).toBe("fail");
  });

  test("cost threshold breaches and inconclusive evidence retain parent", () => {
    const blocks = Array.from({ length: 20 }, (_, index) => ({
      clusterId: `c-${index}`,
      fixtureDigest: `f-${index}`,
      parentWarmP95Ms: 100 + index,
      candidateWarmP95Ms: (100 + index) * 1.04,
      parentColdMs: 500 + index,
      candidateColdMs: (500 + index) * 1.02,
      parentPeakRssBytes: 1_000_000 + index,
      candidatePeakRssBytes: (1_000_000 + index) * 1.02,
      requestsMeasured: 6,
      timeouts: 0,
    }));
    const breached = evaluateP109Equivalence(makeInput({ blocks }));
    expect(breached.decision).toBe("retain_parent");
    expect(breached.admit).toBe(false);
    expect(breached.gates.cost.status).toBe("fail");
    expect(breached.gates.cost.reasons.join(" ")).toMatch(/warm.*1\.02/i);

    const insufficient = evaluateP109Equivalence(makeInput({ blocks: blocks.slice(0, 5) }));
    expect(insufficient.decision).toBe("retain_parent");
    expect(insufficient.admit).toBe(false);
    expect(insufficient.gates.cost.status).toBe("inconclusive");
  });

  test("paired A/A controls stay within thresholds with the median-ratio bootstrap", () => {
    const baseBlocks = makeInput().blocks as Array<Record<string, number | string>>;
    const identical = evaluateP109Equivalence(
      makeInput({
        blocks: baseBlocks.map((block) => ({
          ...block,
          candidateWarmP95Ms: block.parentWarmP95Ms,
          candidateColdMs: block.parentColdMs,
          candidatePeakRssBytes: block.parentPeakRssBytes,
        })),
      }),
    );
    expect(identical.admit).toBe(true);
    expect(identical.bootstrap!.warmPointRatio).toBeCloseTo(1, 12);
    expect(identical.bootstrap!.warmUpper95).toBeLessThanOrEqual(1 + 1e-12);
    expect(identical.bootstrap!.coldUpper95).toBeLessThanOrEqual(1 + 1e-12);
    expect(identical.bootstrap!.rssUpper95).toBeLessThanOrEqual(1 + 1e-12);

    const noisy = evaluateP109Equivalence(
      makeInput({
        blocks: baseBlocks.map((block, index) => {
          const jitter = ((index % 5) - 2) * 0.004;
          const inverse = (((index + 2) % 5) - 2) * 0.004;
          return {
            ...block,
            candidateWarmP95Ms:
              (block.parentWarmP95Ms as number) * (1 + jitter),
            candidateColdMs:
              (block.parentColdMs as number) * (1 + inverse),
            candidatePeakRssBytes:
              (block.parentPeakRssBytes as number) * (1 + jitter),
          };
        }),
      }),
    );
    expect(noisy.admit).toBe(true);
    expect(noisy.bootstrap!.warmUpper95).toBeLessThanOrEqual(1.02);
    expect(noisy.bootstrap!.coldUpper95).toBeLessThanOrEqual(1.05);
    expect(noisy.bootstrap!.rssUpper95).toBeLessThanOrEqual(1.05);
  });
});

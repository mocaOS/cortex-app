/**
 * Wave 109 p109-32 negative controls (lane 8: economics / equivalence gate).
 *
 * The Wave 109 gate must retain the parent whenever structural cost adds
 * runtime work or paired upper 95% bounds exceed the frozen thresholds:
 *   C1  +1 extra SQL statement per recall on otherwise identical transcripts
 *       must fail parity and return { admit: false, decision: 'retain_parent' }.
 *   C2  warm p95 ratio upper 95% bound 1.04 (> 1.02) must fail cost and
 *       return { admit: false, decision: 'retain_parent' }.
 *   C3  cold-start or peak-RSS ratio upper 95% bound 1.08 (> 1.05) must fail
 *       cost and return { admit: false, decision: 'retain_parent' }.
 *
 * Matched clean controls use the same constructors, declarations, transcript
 * corpus, 30 paired cluster blocks and rehearsal input; only the injected
 * economic value changes (SQL equal or -1 per recall; warm 1.01; cold/RSS 1.02).
 * They must return admit:true and decision:'accept_candidate' with all four
 * gates passing, proving the negatives reject only the added query or high
 * upper bounds rather than every candidate.
 */
import { describe, expect, test } from "bun:test";

import * as equivalenceModule from "../src/p109-equivalence.ts";

type AnyRecord = Record<string, any>;
const mod = equivalenceModule as AnyRecord;
const SCHEMA = "cortex/p109-equivalence@1";
const PARENT_COMMIT =
  "c69e6fc9e6f9ab1d8bfa79dd68be6d0bf9270980ce144e201b08d5f4afcd3ae5";
const CANDIDATE_COMMIT = "b".repeat(64);
const GATE_IDS = ["declarations", "parity", "cost", "rehearsal"] as const;

type Ratios = { warm: number; cold: number; rss: number };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function makeDeclarations(): AnyRecord {
  const snapshot = {
    files: {
      "index.d.ts":
        "export declare class CortexEngine { recall(query: string): Promise<RecallResult>; }\n",
      "types.d.ts": "export interface RecallResult { ids: string[]; }\n",
    },
    entryExports: ["CortexEngine", "RecallResult"],
  };
  return { parent: snapshot, candidate: clone(snapshot) };
}

function makeTranscripts(): AnyRecord {
  const parent: AnyRecord[] = [
    {
      requestId: "recall-single-1",
      ids: ["belief:1", "source:1"],
      reasons: ["covered"],
      fences: ["<data>Atlas maintenance Monday</data>"],
      denials: [],
      effects: [],
      sqlStatements: 4,
      clockCalls: ["request-time:1"],
      dbCompatible: true,
    },
    {
      requestId: "recall-restricted-1",
      ids: ["belief:2"],
      reasons: ["covered"],
      fences: ["<data>Approver pending</data>"],
      denials: [],
      effects: [],
      sqlStatements: 5,
      clockCalls: ["request-time:2"],
      dbCompatible: true,
    },
    {
      requestId: "recall-pages-1",
      ids: ["page:1"],
      reasons: ["covered"],
      fences: ["<data>Manual section</data>"],
      denials: [],
      effects: [],
      sqlStatements: 3,
      clockCalls: ["request-time:3"],
      dbCompatible: true,
    },
    {
      requestId: "write-effect-1",
      ids: ["effect:1"],
      reasons: [],
      fences: [],
      denials: [],
      effects: [{ kind: "write", id: "effect:1", order: 0, digest: "sha256:abc" }],
      sqlStatements: 2,
      clockCalls: [],
      dbCompatible: true,
    },
  ];
  return { parent, candidate: clone(parent) };
}

function makeBlocks(ratios: Ratios): AnyRecord[] {
  const blocks: AnyRecord[] = [];
  for (let i = 0; i < 30; i += 1) {
    const parentWarmP95Ms = 80 + i * 2;
    const parentColdMs = 400 + i * 4;
    const parentPeakRssBytes = 64 * 1024 * 1024 + i * 1024 * 1024;
    blocks.push({
      clusterId: `cluster-${i}`,
      fixtureDigest: `fixture-${i}`,
      parentWarmP95Ms,
      candidateWarmP95Ms: parentWarmP95Ms * ratios.warm,
      parentColdMs,
      candidateColdMs: parentColdMs * ratios.cold,
      parentPeakRssBytes,
      candidatePeakRssBytes: parentPeakRssBytes * ratios.rss,
      requestsMeasured: 10,
      timeouts: 0,
    });
  }
  return blocks;
}

function makeRehearsal(): AnyRecord {
  return {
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
}

function makeComponents(
  overrides: { ratios?: Ratios; mutateTranscripts?: (t: AnyRecord) => void } = {},
): AnyRecord {
  const declarations = makeDeclarations();
  const transcripts = makeTranscripts();
  if (overrides.mutateTranscripts) overrides.mutateTranscripts(transcripts);
  const ratios = overrides.ratios ?? { warm: 1.01, cold: 1.02, rss: 1.02 };
  return {
    declarations,
    transcripts,
    blocks: makeBlocks(ratios),
    rehearsal: makeRehearsal(),
  };
}

type Builder = (c: AnyRecord) => AnyRecord;
const BUILDERS: Builder[] = [
  (c) => ({
    schema: SCHEMA,
    parentCommit: PARENT_COMMIT,
    candidateCommit: CANDIDATE_COMMIT,
    parentSeal: "seal108",
    declarations: c.declarations,
    transcripts: c.transcripts,
    parity: c.transcripts,
    cost: { blocks: c.blocks },
    blocks: c.blocks,
    costBlocks: c.blocks,
    rehearsal: c.rehearsal,
    nextChangeRehearsal: c.rehearsal,
    parentDeclarations: c.declarations.parent,
    candidateDeclarations: c.declarations.candidate,
    parentTranscripts: c.transcripts.parent,
    candidateTranscripts: c.transcripts.candidate,
  }),
  (c) => ({
    schema: SCHEMA,
    parentCommit: PARENT_COMMIT,
    candidateCommit: CANDIDATE_COMMIT,
    declarations: c.declarations,
    transcripts: c.transcripts,
    cost: { blocks: c.blocks },
    rehearsal: c.rehearsal,
  }),
  (c) => ({
    schema: SCHEMA,
    parentCommit: PARENT_COMMIT,
    candidateCommit: CANDIDATE_COMMIT,
    parentDeclarations: c.declarations.parent,
    candidateDeclarations: c.declarations.candidate,
    parentTranscripts: c.transcripts.parent,
    candidateTranscripts: c.transcripts.candidate,
    blocks: c.blocks,
    rehearsal: c.rehearsal,
  }),
  (c) => ({
    schema: SCHEMA,
    parentCommit: PARENT_COMMIT,
    candidateCommit: CANDIDATE_COMMIT,
    declarationSnapshots: c.declarations,
    transcriptResults: c.transcripts,
    pairBlocks: c.blocks,
    rehearsalInput: c.rehearsal,
  }),
];

let selectedBuilder: Builder | undefined;

function evaluateGate(components: AnyRecord): AnyRecord {
  const fn = mod.evaluateP109Equivalence;
  if (typeof fn !== "function") {
    throw new Error("p109-equivalence.ts must export evaluateP109Equivalence");
  }
  if (selectedBuilder === undefined) {
    const clean = makeComponents();
    const failures: string[] = [];
    for (const builder of BUILDERS) {
      let receipt: AnyRecord | undefined;
      try {
        receipt = fn(builder(clean));
      } catch (error) {
        failures.push(String(error));
        continue;
      }
      if (
        receipt !== null &&
        typeof receipt === "object" &&
        (receipt.decision === "accept_candidate" ||
          receipt.admit === true ||
          receipt.decision === "admit")
      ) {
        selectedBuilder = builder;
        break;
      }
      failures.push(
        `decision=${String(receipt?.decision)} admit=${String(receipt?.admit)}`,
      );
    }
    if (selectedBuilder === undefined) {
      throw new Error(
        `clean control was accepted by no gate input shape: ${failures.join("; ")}`,
      );
    }
  }
  return fn(selectedBuilder(components));
}

function gateReasons(receipt: AnyRecord, gateId?: string): string {
  const parts: string[] = [];
  if (Array.isArray(receipt.reasons)) parts.push(...receipt.reasons.map(String));
  const gates = receipt.gates;
  if (gateId && gates && typeof gates === "object" && gates[gateId]) {
    const gate = gates[gateId];
    if (Array.isArray(gate.reasons)) parts.push(...gate.reasons.map(String));
    else if (typeof gate.reason === "string") parts.push(gate.reason);
  }
  return parts.join(" | ");
}

function expectRetainParent(
  receipt: AnyRecord,
  gateId: string,
  reasonPattern: RegExp,
): void {
  expect(receipt).toBeDefined();
  expect(
    receipt.decision,
    "candidate with an extra query or breached upper bound must retain parent",
  ).toBe("retain_parent");
  expect(receipt.admit, "retained parent decision must expose admit:false").toBe(
    false,
  );
  expect(Array.isArray(receipt.reasons)).toBe(true);
  expect(receipt.reasons.length).toBeGreaterThan(0);
  const gates = receipt.gates;
  expect(gates !== null && typeof gates === "object").toBe(true);
  expect(
    gates[gateId]?.status,
    `${gateId} gate must fail rather than pass on the injected breach`,
  ).toBe("fail");
  expect(Array.isArray(gates[gateId]?.reasons)).toBe(true);
  expect(gates[gateId].reasons.length).toBeGreaterThan(0);
  expect(gateReasons(receipt, gateId)).toMatch(reasonPattern);
}

function expectAdmit(receipt: AnyRecord): void {
  expect(receipt).toBeDefined();
  expect(
    receipt.decision,
    "matched clean control inside every threshold must be admitted",
  ).toBe("accept_candidate");
  expect(receipt.admit, "admitted candidate must expose admit:true").toBe(true);
  const gates = receipt.gates;
  expect(gates !== null && typeof gates === "object").toBe(true);
  for (const gateId of GATE_IDS) {
    expect(
      gates[gateId]?.status,
      `${gateId} gate must pass on the matched clean control`,
    ).toBe("pass");
  }
}

describe("p109-32 Wave 109 equivalence gate economics negative controls", () => {
  test("matched clean control: zero extra SQL and inside-threshold warm/cold/RSS bounds admits candidate", () => {
    const receipt = evaluateGate(makeComponents());
    expectAdmit(receipt);
  });

  test("C1: +1 extra SQL statement per recall flips gate to retain_parent", () => {
    const receipt = evaluateGate(
      makeComponents({
        mutateTranscripts: (t) => {
          t.candidate = t.candidate.map((row: AnyRecord) =>
            row.requestId.startsWith("recall-")
              ? { ...row, sqlStatements: row.sqlStatements + 1 }
              : row,
          );
        },
      }),
    );
    expectRetainParent(receipt, "parity", /sql|query|statement|extra/i);
  });

  test("C1 matched recovery control: candidate SQL equal to or one fewer per recall admits", () => {
    const receipt = evaluateGate(
      makeComponents({
        mutateTranscripts: (t) => {
          t.candidate = t.candidate.map((row: AnyRecord) =>
            row.requestId === "recall-single-1"
              ? { ...row, sqlStatements: row.sqlStatements - 1 }
              : row,
          );
        },
      }),
    );
    expectAdmit(receipt);
  });

  test("C2: warm p95 upper 95% bound 1.04 > 1.02 flips gate to retain_parent", () => {
    const receipt = evaluateGate(
      makeComponents({ ratios: { warm: 1.04, cold: 1.02, rss: 1.02 } }),
    );
    expectRetainParent(receipt, "cost", /warm|p95|1\.02|upper|ratio/i);
  });

  test("C2 matched recovery control: warm p95 upper bound 1.01 <= 1.02 admits", () => {
    const receipt = evaluateGate(
      makeComponents({ ratios: { warm: 1.01, cold: 1.02, rss: 1.02 } }),
    );
    expectAdmit(receipt);
  });

  test("C3a: cold upper 95% bound 1.08 > 1.05 flips gate to retain_parent", () => {
    const receipt = evaluateGate(
      makeComponents({ ratios: { warm: 1.01, cold: 1.08, rss: 1.02 } }),
    );
    expectRetainParent(receipt, "cost", /cold|1\.05|upper|ratio/i);
  });

  test("C3b: peak-RSS upper 95% bound 1.08 > 1.05 flips gate to retain_parent", () => {
    const receipt = evaluateGate(
      makeComponents({ ratios: { warm: 1.01, cold: 1.02, rss: 1.08 } }),
    );
    expectRetainParent(receipt, "cost", /rss|peak|memory|1\.05|upper|ratio/i);
  });

  test("C3 matched recovery control: cold and RSS upper bounds 1.02 <= 1.05 admit", () => {
    const receipt = evaluateGate(
      makeComponents({ ratios: { warm: 1.01, cold: 1.02, rss: 1.02 } }),
    );
    expectAdmit(receipt);
  });
});

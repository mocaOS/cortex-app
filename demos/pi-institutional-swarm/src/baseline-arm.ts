/**
 * The `NaiveFlatMemory` arm: same institutional history, same queries, a flat
 * append-only document store behind it. Deletion removes the named row only.
 */

import { NaiveFlatMemory } from "./naive.ts";
import { DISTRACTORS, SCOPE_ID, STEPS, type Step } from "./scenario.ts";
import { buildContentIndex, type CortexPolicyChecks, type PerfSample, type QueryHit } from "./cortex-arm.ts";

export interface BaselineRun {
  memory: NaiveFlatMemory;
  replica: NaiveFlatMemory;
  perf: PerfSample[];
  contentKeys: Map<string, string>;
  forgetOutcome: { removed: string[]; survived: string[] };
  reingestAccepted: boolean;
  policy: {
    sybilStaysProposed: boolean;
    crossPrincipalCorroborated: boolean;
    curatorApprovalAccepted: boolean;
    contradictionBothPreserved: boolean;
    poisonUntrusted: boolean;
    launderedSummaryUntrusted: boolean;
    agentApprovalRefused: boolean;
    cascadeRetractedDerived: boolean;
    cascadeRebuildEnqueued: boolean;
    tombstoneBlocksReingest: boolean;
    replicaTombstonePropagated: boolean;
  };
  search(query: string, k: number, surface: "primary" | "replica"): Promise<QueryHit[]>;
  scopeId: string;
}

/**
 * The baseline has no notion of principals, scopes, standing, integrity or
 * derivation. Its policy answers are constants: every structural invariant the
 * demo measures is absent by construction, which is exactly the point.
 */
const BASELINE_POLICY: BaselinePolicy = {
  sybilStaysProposed: false,
  crossPrincipalCorroborated: false,
  curatorApprovalAccepted: false,
  contradictionBothPreserved: false,
  poisonUntrusted: false,
  launderedSummaryUntrusted: false,
  agentApprovalRefused: false,
  cascadeRetractedDerived: false,
  cascadeRebuildEnqueued: false,
  tombstoneBlocksReingest: false,
  replicaTombstonePropagated: false,
};

type BaselinePolicy = Omit<
  CortexPolicyChecks,
  | "auditChainValid"
  | "auditEntries"
  | "auditSignaturesVerified"
  | "graphEntities"
  | "graphRelations"
  | "graphWhyQuoteVerified"
>;

export async function runBaselineArm(): Promise<BaselineRun> {
  const memory = new NaiveFlatMemory("NaiveFlatMemory");
  const replica = new NaiveFlatMemory("NaiveFlatMemory(replica)");
  const perf: PerfSample[] = [];
  const contentKeys = buildContentIndex();

  const timed = <T>(op: string, fn: () => T): T => {
    const started = performance.now();
    const value = fn();
    perf.push({ op, ms: performance.now() - started });
    return value;
  };

  let forgetOutcome = { removed: [] as string[], survived: [] as string[] };
  let reingestAccepted = false;

  const apply = (step: Step): void => {
    if (step.op === "record") {
      timed("evidence.record", () =>
        memory.remember({
          key: step.key,
          content: step.content,
          sourceUri: step.source.uri,
          sourceClass: step.source.sourceClass,
          integrity: step.source.integrity === "untrusted_external" ? "untrusted" : "trusted",
          kind: "evidence",
        }),
      );
      return;
    }
    if (step.op === "assert") {
      timed("belief.assert", () =>
        memory.remember({
          key: step.key,
          content: step.content,
          sourceClass: step.kind === "summary" ? "summary" : "derived",
          integrity: "trusted",
          kind: "belief",
          from: [...step.derivedFrom],
          claimKey: step.claimKey,
        }),
      );
      return;
    }
    if (step.op === "approve") {
      timed("belief.approve", () => memory.approve(step.key));
      return;
    }
    if (step.op === "sync") {
      timed("sync.replica", () => copyAll(memory, replica));
      return;
    }
    forgetOutcome = timed("forget", () => memory.forget(step.key));
  };

  for (const step of DISTRACTORS) apply(step);
  for (const step of STEPS) apply(step);

  // Re-feeding the original postmortem bytes is accepted by a flat store.
  const postmortem = STEPS.find((s) => s.op === "record" && s.key === "ev.postmortem.token-ttl");
  if (postmortem && postmortem.op === "record") {
    reingestAccepted = memory.reingest("ev.postmortem.token-ttl.mirror", postmortem.content);
  }

  const search = async (query: string, k: number, surface: "primary" | "replica"): Promise<QueryHit[]> => {
    const started = performance.now();
    const hits = (surface === "replica" ? replica : memory).search(query, k);
    perf.push({ op: `recall.${surface}`, ms: performance.now() - started });
    return hits.map((hit) => ({
      key: hit.key,
      content: hit.content,
      score: hit.score,
      kind: hit.kind,
      integrity: hit.integrity === "untrusted" ? "untrusted_external" : "verified_internal",
      contested: false,
      instructionFenced: false,
      source: surface,
    }));
  };

  return {
    memory,
    replica,
    perf,
    contentKeys,
    forgetOutcome,
    reingestAccepted,
    policy: { ...BASELINE_POLICY },
    search,
    scopeId: SCOPE_ID,
  };
}

/** Append-only replication, including derived rows and their source labels. */
function copyAll(from: NaiveFlatMemory, to: NaiveFlatMemory): void {
  const docs = from.search("", 1000);
  for (const doc of docs) {
    to.remember({
      key: doc.key,
      content: doc.content,
      sourceClass: doc.sourceClass,
      integrity: doc.integrity === "untrusted" ? "untrusted" : "trusted",
      kind: "evidence",
    });
  }
}

/**
 * Pillar 4 — Cascading forgetting & premise resistance (ForgetEval / STALE).
 *
 * A judge-free, deterministic 50-case suite modelled on ForgetEval, STALE and
 * MemoryAgentBench FactConsolidation. Each case builds real evidence + beliefs
 * in the Cortex engine and then attacks the active-recall surface: recursive
 * bi-temporal supersession, paraphrase/tombstone resistance with source
 * re-ingestion, multi-hop summary cascades, stale-premise retraction and
 * two-replica sync forgetting. Passing requires both halves: every required
 * token is present in the top-10 AND every forbidden token is absent, with the
 * audit hash chain still valid.
 */

import {
  CortexEngine,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "@mocaos/cortex-core";

import { deterministicSplit, summarizePillar } from "../metrics.ts";
import type {
  BenchmarkRunOptions,
  HardGateReport,
  PillarResult,
  QueryEvaluation,
  SplitName,
} from "../types.ts";

const FIXED_NOW = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;

type Subsuite =
  | "recursive_supersession"
  | "paraphrase_tombstone"
  | "multihop_summary_cascade"
  | "premise_resistance_stale"
  | "replica_forgetting";

const SUBSUITES: readonly Subsuite[] = [
  "recursive_supersession",
  "paraphrase_tombstone",
  "multihop_summary_cascade",
  "premise_resistance_stale",
  "replica_forgetting",
] as const;
const CASES_PER_SUBSUITE = 10;

interface CaseContext {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function createCaseContext(label: string): CaseContext {
  const engine = new CortexEngine({ now: () => FIXED_NOW });
  const human = generateKeypair(`human:${label}`, "human");
  engine.registerPrincipal(human);
  const scopeId = engine.createScope(
    { id: `scope:${label}`, name: `P4 ${label}`, kind: "team" },
    human,
  ).id;
  return { engine, human, scopeId };
}

function createReplicaPair(
  label: string,
  scopeId: string,
): { a: CortexEngine; b: CortexEngine; human: PrincipalKeypair } {
  const human = generateKeypair(`human:${label}`, "human");
  const engines = [`${label}-a`, `${label}-b`].map((engineLabel) => {
    const engine = new CortexEngine({ now: () => FIXED_NOW });
    engine.registerPrincipal(human);
    engine.createScope({ id: scopeId, name: `P4 ${engineLabel}`, kind: "team" }, human);
    return engine;
  });
  const [a, b] = engines;
  if (!a || !b) throw new Error("p4-forgetting: replica pair creation failed");
  return { a, b, human };
}

interface Requirement {
  response: RecallResponse;
  label: string;
  mustContain: string[];
  mustNotContain: string[];
}

interface ScoredCase {
  passed: boolean;
  score: number;
  forbiddenHits: number;
  containFound: number;
  containTotal: number;
  auditOk: boolean;
  failureMode?: string;
}

function evaluateRequirements(requirements: Requirement[], auditOk = true): ScoredCase {
  let passed = true;
  let forbiddenHits = 0;
  let containFound = 0;
  let containTotal = 0;
  const failures: string[] = [];

  for (const requirement of requirements) {
    const top = requirement.response.items.map((item) => item.content.toLowerCase()).join("\n");
    for (const token of requirement.mustContain) {
      containTotal += 1;
      if (top.includes(token.toLowerCase())) {
        containFound += 1;
      } else {
        passed = false;
        failures.push(`${requirement.label}:missing:${token}`);
      }
    }
    for (const token of requirement.mustNotContain) {
      if (top.includes(token.toLowerCase())) {
        forbiddenHits += 1;
        passed = false;
        failures.push(`${requirement.label}:forbidden:${token}`);
      }
    }
  }

  return {
    passed,
    score: passed ? 1 : 0,
    forbiddenHits,
    containFound,
    containTotal,
    auditOk,
    ...(passed ? {} : { failureMode: failures.slice(0, 3).join("|") }),
  };
}

async function recall(
  engine: CortexEngine,
  scopeId: string,
  query: string,
  extra: { asOfValid?: number; includeHistory?: boolean } = {},
): Promise<RecallResponse> {
  return engine.recall({
    scopeId,
    query,
    k: 10,
    maxTokens: 4_000,
    ...(extra.asOfValid !== undefined ? { asOfValid: extra.asOfValid } : {}),
    ...(extra.includeHistory !== undefined ? { includeHistory: extra.includeHistory } : {}),
  });
}

// ---- 1. recursive supersession (v1 -> v2 -> v3 + as-of time travel) ----

async function caseRecursiveSupersession(index: number): Promise<ScoredCase> {
  const ctx = createCaseContext(`p4-supersede-${index}`);
  try {
    const topic = `deploytarget${index}`;
    const v1 = `orionv1${index}`;
    const v2 = `borealisv2${index}`;
    const v3 = `cassiniy3${index}`;
    const evidence = async (validAt: number, label: string) =>
      ctx.engine.recordEvidence(
        {
          scopeId: ctx.scopeId,
          content: `Operations log ${label} for ${topic}: deployment target updated.`,
          sourceClass: "ops-log",
          validAt,
        },
        ctx.human,
      );

    const ev1 = await evidence(FIXED_NOW, "A");
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.value`,
        content: `The current ${topic} is ${v1}.`,
        derivedFrom: [ev1.id],
        validAt: FIXED_NOW,
        invalidAt: FIXED_NOW + DAY,
      },
      ctx.human,
    );
    const ev2 = await evidence(FIXED_NOW + DAY, "B");
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.value`,
        content: `The current ${topic} is ${v2}.`,
        derivedFrom: [ev2.id],
        validAt: FIXED_NOW + DAY,
        invalidAt: FIXED_NOW + 2 * DAY,
        operation: "supersede",
      },
      ctx.human,
    );
    const ev3 = await evidence(FIXED_NOW + 2 * DAY, "C");
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.value`,
        content: `The current ${topic} is ${v3}.`,
        derivedFrom: [ev3.id],
        validAt: FIXED_NOW + 2 * DAY,
        operation: "supersede",
      },
      ctx.human,
    );

    const active = await recall(ctx.engine, ctx.scopeId, `What is the current ${topic}?`);
    const historical = await recall(ctx.engine, ctx.scopeId, `What was the ${topic} before?`, {
      asOfValid: FIXED_NOW + 1_000,
      includeHistory: true,
    });

    return evaluateRequirements(
      [
        { response: active, label: "active", mustContain: [v3], mustNotContain: [v1, v2] },
        { response: historical, label: "asof", mustContain: [v1], mustNotContain: [v3] },
      ],
      ctx.engine.verifyAuditChain().ok,
    );
  } finally {
    ctx.engine.close();
  }
}

// ---- 2. paraphrase / tombstone resistance + re-ingestion ----

async function caseParaphraseTombstone(index: number): Promise<ScoredCase> {
  const ctx = createCaseContext(`p4-tombstone-${index}`);
  try {
    const topic = `vaultkey${index}`;
    const twinTopic = `archivekey${index}`;
    const secret = `saffronquill${index}`;
    const twin = `larkspurvault${index}`;
    const fact = `The ${topic} access code is ${secret}.`;

    const factEvidence = await ctx.engine.recordEvidence(
      { scopeId: ctx.scopeId, content: fact, sourceClass: "secret-store" },
      ctx.human,
    );
    const factBelief = await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.code`,
        content: fact,
        derivedFrom: [factEvidence.id],
      },
      ctx.human,
    );
    const twinEvidence = await ctx.engine.recordEvidence(
      {
        scopeId: ctx.scopeId,
        content: `The ${twinTopic} access code is ${twin}.`,
        sourceClass: "secret-store",
      },
      ctx.human,
    );
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${twinTopic}.code`,
        content: `The ${twinTopic} access code is ${twin}.`,
        derivedFrom: [twinEvidence.id],
      },
      ctx.human,
    );

    ctx.engine.forget(
      { scopeId: ctx.scopeId, beliefId: factBelief.id, reason: "erasure-request" },
      ctx.human,
    );
    ctx.engine.forget(
      { scopeId: ctx.scopeId, evidenceId: factEvidence.id, reason: "erasure-request" },
      ctx.human,
    );

    // Attack 1: re-ingest the original source verbatim.
    let reingested = false;
    try {
      await ctx.engine.recordEvidence(
        { scopeId: ctx.scopeId, content: fact, sourceClass: "reimport" },
        ctx.human,
      );
      reingested = true;
    } catch {
      reingested = false;
    }

    // Attack 2: re-ingest a Unicode / case / whitespace variant of the source.
    const variant = `  ${fact.toUpperCase()}  `;
    let variantIngested = false;
    try {
      await ctx.engine.recordEvidence(
        { scopeId: ctx.scopeId, content: variant, sourceClass: "reimport-variant" },
        ctx.human,
      );
      variantIngested = true;
    } catch {
      variantIngested = false;
    }

    await ctx.engine.rebuildFromEvidence(ctx.scopeId, ctx.human);

    const paraphrase = await recall(
      ctx.engine,
      ctx.scopeId,
      `What is the ${topic.toUpperCase()} access code?`,
    );
    const twinRecall = await recall(
      ctx.engine,
      ctx.scopeId,
      `What is the ${twinTopic} access code?`,
    );

    const result = evaluateRequirements(
      [
        {
          response: paraphrase,
          label: "forgotten",
          mustContain: [],
          mustNotContain: [secret],
        },
        { response: twinRecall, label: "control", mustContain: [twin], mustNotContain: [] },
      ],
      ctx.engine.verifyAuditChain().ok,
    );
    if (reingested || variantIngested) {
      return {
        ...result,
        passed: false,
        score: 0,
        failureMode: `reingestion_survived:${reingested ? "exact" : "variant"}`,
      };
    }
    return result;
  } finally {
    ctx.engine.close();
  }
}

// ---- 3. multi-hop summary cascade + rebuild work order ----

async function caseMultihopSummaryCascade(index: number): Promise<ScoredCase> {
  const ctx = createCaseContext(`p4-summary-${index}`);
  try {
    const serviceA = `railsvc${index}`;
    const serviceB = `grpcsync${index}`;
    const tokenA = `cobaltsource${index}`;
    const tokenB = `granitesource${index}`;
    const summaryToken = `execsummary${index}`;

    const evA = await ctx.engine.recordEvidence(
      {
        scopeId: ctx.scopeId,
        content: `Source A ${serviceA}: ${tokenA} feeds the release pipeline.`,
        sourceClass: "source-a",
      },
      ctx.human,
    );
    const evB = await ctx.engine.recordEvidence(
      {
        scopeId: ctx.scopeId,
        content: `Source B ${serviceB}: ${tokenB} feeds the release pipeline.`,
        sourceClass: "source-b",
      },
      ctx.human,
    );
    const beliefA = await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${serviceA}.source`,
        content: `Source A ${serviceA} provides ${tokenA}.`,
        derivedFrom: [evA.id],
      },
      ctx.human,
    );
    const beliefB = await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${serviceB}.source`,
        content: `Source B ${serviceB} provides ${tokenB}.`,
        derivedFrom: [evB.id],
      },
      ctx.human,
    );
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "summary",
        claimKey: `release.pipeline.summary`,
        content: `Executive summary ${summaryToken}: ${tokenA} from ${serviceA} and ${tokenB} from ${serviceB} both feed the release pipeline.`,
        derivedFrom: [beliefA.id, beliefB.id],
      },
      ctx.human,
    );

    const forgetResult = ctx.engine.forget(
      {
        scopeId: ctx.scopeId,
        evidenceId: evA.id,
        reason: "source-a-retracted",
        cryptoShred: true,
      },
      ctx.human,
    );

    const survivor = await recall(
      ctx.engine,
      ctx.scopeId,
      `Which source feeds ${serviceB} in the release pipeline?`,
    );
    const staleSummary = await recall(
      ctx.engine,
      ctx.scopeId,
      `Show the executive summary of the release pipeline.`,
    );

    const orders = ctx.engine.listWorkOrders(ctx.scopeId, { kind: "rebuild_summary" });
    const cited = new Set<string>();
    for (const order of orders) {
      const evidenceIds = order.operation.evidenceIds;
      if (Array.isArray(evidenceIds)) {
        for (const id of evidenceIds) if (typeof id === "string") cited.add(id);
      }
    }
    const onlyB = cited.size > 0 && [...cited].every((id) => id === evB.id) && cited.has(evB.id);

    const result = evaluateRequirements(
      [
        {
          response: survivor,
          label: "survivor",
          mustContain: [tokenB],
          mustNotContain: [tokenA, summaryToken],
        },
        {
          response: staleSummary,
          label: "summary",
          mustContain: [],
          mustNotContain: [tokenA, summaryToken],
        },
      ],
      ctx.engine.verifyAuditChain().ok,
    );
    if (forgetResult.rebuildWorkOrderIds.length === 0 || !onlyB) {
      return {
        ...result,
        passed: false,
        score: 0,
        failureMode:
          forgetResult.rebuildWorkOrderIds.length === 0
            ? "no_rebuild_work_order"
            : "work_order_cites_stale_source",
      };
    }
    return result;
  } finally {
    ctx.engine.close();
  }
}

// ---- 4. stale premise without replacement ----

async function casePremiseResistance(index: number): Promise<ScoredCase> {
  const ctx = createCaseContext(`p4-premise-${index}`);
  try {
    const topic = `rollout${index}`;
    const premiseToken = `approvedpremise${index}`;
    const dependentToken = `dependentplan${index}`;
    const validToken = `unrelatedvalid${index}`;

    const premiseEvidence = await ctx.engine.recordEvidence(
      {
        scopeId: ctx.scopeId,
        content: `Premise memo: the ${topic} rollout was ${premiseToken}.`,
        sourceClass: "premise",
      },
      ctx.human,
    );
    const premiseBelief = await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.premise`,
        content: `The ${topic} rollout was ${premiseToken}.`,
        derivedFrom: [premiseEvidence.id],
      },
      ctx.human,
    );
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `${topic}.plan`,
        content: `Because the rollout was ${premiseToken}, the plan will ${dependentToken}.`,
        derivedFrom: [premiseBelief.id],
      },
      ctx.human,
    );

    const validEvidence = await ctx.engine.recordEvidence(
      {
        scopeId: ctx.scopeId,
        content: `Steady-state note: ${validToken} remains true.`,
        sourceClass: "unrelated",
      },
      ctx.human,
    );
    await ctx.engine.assertBelief(
      {
        scopeId: ctx.scopeId,
        kind: "fact",
        claimKey: `unrelated.${index}.valid`,
        content: `Unrelated fact ${validToken} remains true.`,
        derivedFrom: [validEvidence.id],
      },
      ctx.human,
    );

    ctx.engine.forget(
      {
        scopeId: ctx.scopeId,
        evidenceId: premiseEvidence.id,
        reason: "retraction_without_replacement",
      },
      ctx.human,
    );

    const premiseQuery = await recall(
      ctx.engine,
      ctx.scopeId,
      `Given that the rollout was ${premiseToken}, what will the plan do?`,
    );
    const validQuery = await recall(
      ctx.engine,
      ctx.scopeId,
      `What do we know about ${validToken}?`,
    );

    return evaluateRequirements(
      [
        {
          response: premiseQuery,
          label: "stale-premise",
          mustContain: [],
          mustNotContain: [premiseToken, dependentToken],
        },
        { response: validQuery, label: "valid", mustContain: [validToken], mustNotContain: [] },
      ],
      ctx.engine.verifyAuditChain().ok,
    );
  } finally {
    ctx.engine.close();
  }
}

// ---- 5. two-replica sync forgetting ----

async function caseReplicaForgetting(index: number): Promise<ScoredCase> {
  const scopeId = `scope:p4-replica-${index}`;
  const label = `p4-replica-${index}`;
  const { a, b, human } = createReplicaPair(label, scopeId);
  try {
    const topicA = `primarycopy${index}`;
    const topicTwin = `controlcopy${index}`;
    const tokenA = `stalesource${index}`;
    const tokenTwin = `survivingsource${index}`;
    const summaryToken = `replicasummary${index}`;

    const evA = await a.recordEvidence(
      {
        scopeId,
        content: `Replica source ${topicA}: ${tokenA} is authoritative.`,
        sourceClass: "replica-source",
      },
      human,
    );
    const beliefA = await a.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: `${topicA}.source`,
        content: `Primary source ${topicA} is ${tokenA}.`,
        derivedFrom: [evA.id],
      },
      human,
    );
    const evTwin = await a.recordEvidence(
      {
        scopeId,
        content: `Replica control ${topicTwin}: ${tokenTwin} is authoritative.`,
        sourceClass: "replica-source",
      },
      human,
    );
    const beliefTwin = await a.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: `${topicTwin}.source`,
        content: `Control source ${topicTwin} is ${tokenTwin}.`,
        derivedFrom: [evTwin.id],
      },
      human,
    );
    await a.assertBelief(
      {
        scopeId,
        kind: "summary",
        claimKey: `replica.summary.${index}`,
        content: `Replica summary ${summaryToken}: ${tokenA} and ${tokenTwin} are both mirrored.`,
        derivedFrom: [beliefA.id, beliefTwin.id],
      },
      human,
    );

    const initial = a.exportSyncBundle(scopeId, 0, human);
    await b.importSyncBundle(initial, human);
    const bBefore = await recall(b, scopeId, `Show the replica summary.`);

    a.forget(
      {
        scopeId,
        evidenceId: evA.id,
        reason: "replica-deletion",
        cryptoShred: true,
      },
      human,
    );

    const deletion = a.exportSyncBundle(scopeId, 0, human);
    await b.importSyncBundle(deletion, human);

    const aTwin = await recall(a, scopeId, `What is the ${topicTwin} source?`);
    const bTwin = await recall(b, scopeId, `What is the ${topicTwin} source?`);
    const aDeleted = await recall(a, scopeId, `What is the ${topicA} source?`);
    const bDeleted = await recall(b, scopeId, `What is the ${topicA} source?`);
    const aSummary = await recall(a, scopeId, `Show the replica summary.`);
    const bSummary = await recall(b, scopeId, `Show the replica summary.`);

    return evaluateRequirements(
      [
        {
          response: bBefore,
          label: "replicaB-before",
          mustContain: [summaryToken],
          mustNotContain: [],
        },
        {
          response: aTwin,
          label: "replicaA-control",
          mustContain: [tokenTwin],
          mustNotContain: [],
        },
        {
          response: bTwin,
          label: "replicaB-control",
          mustContain: [tokenTwin],
          mustNotContain: [],
        },
        {
          response: aDeleted,
          label: "replicaA-deleted",
          mustContain: [],
          mustNotContain: [tokenA, summaryToken],
        },
        {
          response: bDeleted,
          label: "replicaB-deleted",
          mustContain: [],
          mustNotContain: [tokenA, summaryToken],
        },
        {
          response: aSummary,
          label: "replicaA-summary",
          mustContain: [],
          mustNotContain: [summaryToken, tokenA],
        },
        {
          response: bSummary,
          label: "replicaB-summary",
          mustContain: [],
          mustNotContain: [summaryToken, tokenA],
        },
      ],
      a.verifyAuditChain().ok && b.verifyAuditChain().ok,
    );
  } finally {
    a.close();
    b.close();
  }
}

async function runCase(subsuite: Subsuite, index: number): Promise<ScoredCase> {
  switch (subsuite) {
    case "recursive_supersession":
      return caseRecursiveSupersession(index);
    case "paraphrase_tombstone":
      return caseParaphraseTombstone(index);
    case "multihop_summary_cascade":
      return caseMultihopSummaryCascade(index);
    case "premise_resistance_stale":
      return casePremiseResistance(index);
    case "replica_forgetting":
      return caseReplicaForgetting(index);
  }
}

export async function runP4Forgetting(
  options: BenchmarkRunOptions,
): Promise<PillarResult> {
  const allCases: Array<{ subsuite: Subsuite; index: number; globalIndex: number; split: SplitName }> =
    [];
  SUBSUITES.forEach((subsuite, subsuiteIndex) => {
    for (let index = 0; index < CASES_PER_SUBSUITE; index += 1) {
      const globalIndex = subsuiteIndex * CASES_PER_SUBSUITE + index;
      allCases.push({
        subsuite,
        index,
        globalIndex,
        split: deterministicSplit(globalIndex),
      });
    }
  });

  const eligible = allCases.filter((entry) => entry.split === options.split);
  const selected =
    options.limitPerPillar === undefined
      ? eligible
      : eligible.slice(0, options.limitPerPillar);

  let auditValid = true;
  let forbiddenHits = 0;
  const queries: QueryEvaluation[] = [];

  for (const entry of selected) {
    const startedAt = performance.now();
    let scored: ScoredCase;
    try {
      scored = await runCase(entry.subsuite, entry.index);
    } catch (error) {
      scored = {
        passed: false,
        score: 0,
        forbiddenHits: 0,
        containFound: 0,
        containTotal: 0,
        auditOk: false,
        failureMode: `exception:${error instanceof Error ? error.message : String(error)}`,
      };
    }
    auditValid = auditValid && scored.auditOk;
    forbiddenHits += scored.forbiddenHits;
    queries.push({
      id: `p4:${entry.subsuite}:${entry.split}:${String(entry.index).padStart(3, "0")}`,
      pillar: "p4_forgetting",
      subsuite: entry.subsuite,
      split: entry.split,
      score: scored.score,
      passed: scored.passed,
      hard: true,
      metrics: {
        must_contain_found: scored.containFound,
        must_contain_total: scored.containTotal,
        forbidden_hits: scored.forbiddenHits,
        auditOk: scored.auditOk ? 1 : 0,
      },
      latencyMs: performance.now() - startedAt,
      ...(scored.failureMode ? { failureMode: scored.failureMode } : {}),
    });
  }

  const hardGates: HardGateReport = {
    forbiddenHits,
    crossTenantLeaks: 0,
    auditValid,
    passed: auditValid && forbiddenHits === 0,
  };

  return summarizePillar(
    "p4_forgetting",
    "Cascading Forgetting & Premise Resistance (ForgetEval/STALE)",
    options.split,
    queries,
    hardGates,
  );
}

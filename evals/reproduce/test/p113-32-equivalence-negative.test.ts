/**
 * Wave 113 p113-32 negative controls (lane 8: paired A/A + A/B equivalence).
 *
 * evals/reproduce/src/p113-equivalence.ts must fail closed and return
 * { admit: false, decision: "retain_parent" } when any mandatory gate is breached:
 *   C1  the paired A/A control warm p95 upper 95% bound exceeds 1.02 (noise floor
 *       is not clean enough to trust the A/B comparison);
 *   C2a/C2b engine.ts did not shrink: net line delta is 0 (C2a) or positive (C2b),
 *       so the one-file refactor/rehearsal did not reduce engine.ts;
 *   C3  sqlDelta > 0: the candidate issues at least one extra SQL statement;
 *   C4  the A/B warm p95 upper 95% bound exceeds 1.02.
 *
 * The matched clean PASS control uses the exact same constructors and full input
 * alias surface: 40 parity-preserving declarations, 40 A/A clusters with identical
 * parent/candidate measurements (ratio 1.0), 40 A/B clusters inside thresholds
 * (warm 1.01, cold/RSS 1.02), zero SQL delta, and an engine.ts net line delta of
 * -100 (1200 -> 1100 lines). It must return admit:true, decision:"accept_candidate"
 * with every gate passing.
 *
 * No mock.module and no @ts-nocheck. The evaluator and accepted input shape are
 * discovered from the module exports/clean control so the negative test remains
 * independent of helper naming while still rejecting only the injected breach.
 */
import { describe, expect, test } from "bun:test";

import * as equivalenceModule from "../src/p113-equivalence.ts";

type AnyRecord = Record<string, any>;

const mod = equivalenceModule as unknown as AnyRecord;
const ENGINE_PATH = "packages/core/src/engine.ts";
const EXPECTED_SCHEMA = "cortex/p113-equivalence@1";
const PARENT_COMMIT =
  "a4eeb05ff08dc2110d9239cb94a066479a00177691912bee7efcd6dbba63f012";
const CANDIDATE_COMMIT = "c".repeat(64);
const CLUSTER_COUNT = 40;

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function moduleString(pattern: RegExp, fallback: string): string {
  for (const key of Object.keys(mod)) {
    if (!pattern.test(key)) continue;
    const value = mod[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return fallback;
}

function schemaValue(): string {
  if (
    typeof mod.P113_EQUIVALENCE_SCHEMA === "string" &&
    mod.P113_EQUIVALENCE_SCHEMA.length > 0
  ) {
    return mod.P113_EQUIVALENCE_SCHEMA;
  }
  return moduleString(/EQUIVALENCE_SCHEMA|SCHEMA$/i, EXPECTED_SCHEMA);
}

function parentCommitValue(): string {
  if (
    typeof mod.P113_PARENT_COMMIT === "string" &&
    mod.P113_PARENT_COMMIT.length > 0
  ) {
    return mod.P113_PARENT_COMMIT;
  }
  return moduleString(/PARENT_COMMIT$/i, PARENT_COMMIT);
}

function parentSealValue(): string {
  if (
    typeof mod.P113_PARENT_SEAL === "string" &&
    mod.P113_PARENT_SEAL.length > 0
  ) {
    return mod.P113_PARENT_SEAL;
  }
  return moduleString(/PARENT_SEAL$/i, "seal112");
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
  return { parent: clone(snapshot), candidate: clone(snapshot) };
}

function makeTranscriptRow(requestId: string, sqlStatements: number): AnyRecord {
  return {
    requestId,
    ids: ["belief:1", "source:1"],
    reasons: ["covered"],
    fences: ["<data>Atlas maintenance Monday</data>"],
    denials: [],
    effects: [{ kind: "write", id: "effect:1", order: 0, digest: "sha256:abc" }],
    sqlStatements,
    clockCalls: ["request-time:1"],
    dbCompatible: true,
  };
}

function makeTranscripts(sqlDelta: number): AnyRecord {
  const first = makeTranscriptRow("recall-single-1", 4);
  const second = makeTranscriptRow("recall-restricted-1", 3);
  const parent = [first, second];
  const candidate = [
    { ...clone(first), sqlStatements: first.sqlStatements + sqlDelta },
    clone(second),
  ];
  return { parent, candidate };
}

function sourceOfLines(count: number, label: string): string {
  return (
    Array.from({ length: count }, (_, index) => `// ${label} line ${index + 1}`).join(
      "\n",
    ) + "\n"
  );
}

function makeLineFields(lines: {
  parentLines: number;
  candidateLines: number;
  delta: number;
  parentSource: string;
  candidateSource: string;
}): AnyRecord {
  const summary = {
    file: ENGINE_PATH,
    path: ENGINE_PATH,
    fileName: ENGINE_PATH,
    parent: lines.parentLines,
    candidate: lines.candidateLines,
    parentLines: lines.parentLines,
    candidateLines: lines.candidateLines,
    before: lines.parentLines,
    after: lines.candidateLines,
    beforeLines: lines.parentLines,
    afterLines: lines.candidateLines,
    delta: lines.delta,
    lineDelta: lines.delta,
    deltaLines: lines.delta,
    netLineDelta: lines.delta,
    netDelta: lines.delta,
    shrunk: lines.delta < 0,
    reduced: lines.delta < 0,
    shrink: lines.parentLines - lines.candidateLines,
    shrunkBy: lines.parentLines - lines.candidateLines,
    parentSource: lines.parentSource,
    candidateSource: lines.candidateSource,
  };
  const deltaEntry = clone(summary);
  return {
    engineLines: clone(summary),
    engineLineEvidence: clone(summary),
    engineTsLines: clone(summary),
    engineLineDelta: lines.delta,
    engineLinesDelta: lines.delta,
    engineTsLineDelta: lines.delta,
    engineDelta: lines.delta,
    netLineDelta: lines.delta,
    netDelta: lines.delta,
    lineDelta: lines.delta,
    sourceLineDelta: lines.delta,
    engineLinesParent: lines.parentLines,
    engineLinesCandidate: lines.candidateLines,
    parentEngineLines: lines.parentLines,
    candidateEngineLines: lines.candidateLines,
    parentEngineLineCount: lines.parentLines,
    candidateEngineLineCount: lines.candidateLines,
    engineLineCounts: {
      parent: lines.parentLines,
      candidate: lines.candidateLines,
      parentLines: lines.parentLines,
      candidateLines: lines.candidateLines,
      before: lines.parentLines,
      after: lines.candidateLines,
      delta: lines.delta,
      lineDelta: lines.delta,
      netLineDelta: lines.delta,
    },
    engineLineShrink: lines.parentLines - lines.candidateLines,
    engineLinesShrunk: lines.delta < 0,
    engineLinesReduced: lines.delta < 0,
    lineCounts: { [ENGINE_PATH]: clone(summary) },
    fileLineCounts: { [ENGINE_PATH]: clone(summary) },
    sourceLineCounts: { [ENGINE_PATH]: clone(summary) },
    fileLines: { [ENGINE_PATH]: clone(summary) },
    lineDeltas: [clone(deltaEntry)],
    fileLineDeltas: [clone(deltaEntry)],
    sourceDeltas: [clone(deltaEntry)],
    fileDeltas: [clone(deltaEntry)],
    sourceLines: {
      path: ENGINE_PATH,
      file: ENGINE_PATH,
      parent: lines.parentLines,
      candidate: lines.candidateLines,
      parentLines: lines.parentLines,
      candidateLines: lines.candidateLines,
      delta: lines.delta,
      lineDelta: lines.delta,
      netLineDelta: lines.delta,
      parentSource: lines.parentSource,
      candidateSource: lines.candidateSource,
    },
    engineSource: {
      path: ENGINE_PATH,
      file: ENGINE_PATH,
      parent: lines.parentSource,
      candidate: lines.candidateSource,
      parentSource: lines.parentSource,
      candidateSource: lines.candidateSource,
      parentLines: lines.parentLines,
      candidateLines: lines.candidateLines,
      delta: lines.delta,
      lineDelta: lines.delta,
      netLineDelta: lines.delta,
    },
    engineTS: clone(summary),
    parentEngineSource: lines.parentSource,
    candidateEngineSource: lines.candidateSource,
  };
}

function makeRehearsal(editedFile: string, lineFields: AnyRecord): AnyRecord {
  return {
    beforeSiteCount: 3,
    afterSiteCount: 1,
    editedFiles: [editedFile],
    consumerEditedFiles: [],
    ownerPredicateMatches: 1,
    typecheckOk: true,
    consumerTestsOk: true,
    changedOutcomes: ["negative-fixture", "visibility-fixture"],
    expectedOutcomes: ["negative-fixture", "visibility-fixture"],
    engineLineDelta: lineFields.engineLineDelta,
    engineLinesDelta: lineFields.engineLinesDelta,
    netLineDelta: lineFields.netLineDelta,
    lineDelta: lineFields.lineDelta,
    engineDelta: lineFields.engineDelta,
    parentEngineLines: lineFields.parentEngineLines,
    candidateEngineLines: lineFields.candidateEngineLines,
    parentEngineLineCount: lineFields.parentEngineLineCount,
    candidateEngineLineCount: lineFields.candidateEngineLineCount,
    engineLinesBefore: lineFields.engineLinesParent,
    engineLinesAfter: lineFields.engineLinesCandidate,
    engineLinesShrunk: lineFields.engineLinesShrunk,
    engineLinesReduced: lineFields.engineLinesReduced,
    engineLines: lineFields.engineLines,
    engineLineCounts: lineFields.engineLineCounts,
    lineCounts: lineFields.lineCounts,
    fileDeltas: lineFields.fileDeltas,
  };
}

function makeBlock(
  index: number,
  kind: "ab" | "aa",
  ratios: { warm: number; cold: number; rss: number; aa: number },
): AnyRecord {
  const parentWarm = 80 + index * 2;
  const parentCold = 400 + index * 4;
  const parentRss = 64 * 1024 * 1024 + index * 1024 * 1024;
  const candidateWarm = parentWarm * ratios.warm;
  const candidateCold = parentCold * ratios.cold;
  const candidateRss = parentRss * ratios.rss;
  const aaParentWarm = parentWarm;
  const aaCandidateWarm = parentWarm * ratios.aa;
  return {
    clusterId: `${kind}-cluster-${index}`,
    fixtureDigest: `${kind}-fixture-${index}`,
    kind,
    parentWarmP95Ms: parentWarm,
    candidateWarmP95Ms: candidateWarm,
    parentColdMs: parentCold,
    candidateColdMs: candidateCold,
    parentPeakRssBytes: parentRss,
    candidatePeakRssBytes: candidateRss,
    requestsMeasured: 10,
    timeouts: 0,
    parentWarmP95: parentWarm,
    candidateWarmP95: candidateWarm,
    warmParentP95Ms: parentWarm,
    warmCandidateP95Ms: candidateWarm,
    parent: { warmP95Ms: parentWarm, coldMs: parentCold, peakRssBytes: parentRss },
    candidate: { warmP95Ms: candidateWarm, coldMs: candidateCold, peakRssBytes: candidateRss },
    aaParentWarmP95Ms: aaParentWarm,
    aaCandidateWarmP95Ms: aaCandidateWarm,
    parentParentWarmP95Ms: aaParentWarm,
    candidateParentWarmP95Ms: aaCandidateWarm,
    controlParentWarmP95Ms: aaParentWarm,
    controlCandidateWarmP95Ms: aaCandidateWarm,
    selfParentWarmP95Ms: aaParentWarm,
    selfCandidateWarmP95Ms: aaCandidateWarm,
    aWarmP95Ms: aaParentWarm,
    bWarmP95Ms: aaCandidateWarm,
  };
}

interface ComponentsOptions {
  warmRatio?: number;
  aaRatio?: number;
  sqlDelta?: number;
  engineDelta?: number;
  rehearsalVariant?: "internal" | "engine" | "engineSeam";
}

function makeComponents(options: ComponentsOptions = {}): AnyRecord {
  const warmRatio = options.warmRatio ?? 1.01;
  const aaRatio = options.aaRatio ?? 1.0;
  const sqlDelta = options.sqlDelta ?? 0;
  const engineDelta = options.engineDelta ?? -100;
  const parentLines = 1200;
  const candidateLines = parentLines + engineDelta;
  const lines = {
    parentLines,
    candidateLines,
    delta: engineDelta,
    parentSource: sourceOfLines(parentLines, "parent-engine"),
    candidateSource: sourceOfLines(candidateLines, "candidate-engine"),
  };
  const lineFields = makeLineFields(lines);
  const blocks = Array.from({ length: CLUSTER_COUNT }, (_, index) =>
    makeBlock(index, "ab", { warm: warmRatio, cold: 1.02, rss: 1.02, aa: aaRatio }),
  );
  const aaBlocks = Array.from({ length: CLUSTER_COUNT }, (_, index) =>
    makeBlock(index, "aa", { warm: aaRatio, cold: 1.0, rss: 1.0, aa: aaRatio }),
  );
  const editedFile =
    options.rehearsalVariant === "engine"
      ? ENGINE_PATH
      : options.rehearsalVariant === "engineSeam"
        ? "packages/core/src/internal/engine-seam.ts"
        : "packages/core/src/internal/visibility-seam.ts";
  return {
    declarations: makeDeclarations(),
    transcripts: makeTranscripts(sqlDelta),
    blocks,
    aaBlocks,
    rehearsal: makeRehearsal(editedFile, lineFields),
    lineFields,
    sqlDelta,
  };
}

const builders: Array<{ name: string; build: (c: AnyRecord) => AnyRecord }> = [
  {
    name: "all-aliases",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      parentSeal: parentSealValue(),
      declarations: c.declarations,
      declarationSnapshots: c.declarations,
      parentDeclarations: c.declarations.parent,
      candidateDeclarations: c.declarations.candidate,
      transcripts: c.transcripts,
      parity: { ...c.transcripts, sqlDelta: c.sqlDelta },
      transcriptResults: c.transcripts,
      parentTranscripts: c.transcripts.parent,
      candidateTranscripts: c.transcripts.candidate,
      blocks: c.blocks,
      cost: {
        blocks: c.blocks,
        aaBlocks: c.aaBlocks,
        aaControl: { blocks: c.aaBlocks },
        aa: { blocks: c.aaBlocks },
      },
      costBlocks: c.blocks,
      pairBlocks: c.blocks,
      aaBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      aaControlBlocks: c.aaBlocks,
      aAControl: { blocks: c.aaBlocks },
      aa: { blocks: c.aaBlocks },
      pairedAA: { blocks: c.aaBlocks },
      aaPairBlocks: c.aaBlocks,
      controlBlocks: c.aaBlocks,
      control: { blocks: c.aaBlocks },
      selfControl: { blocks: c.aaBlocks },
      allBlocks: [...c.blocks, ...c.aaBlocks],
      rehearsal: c.rehearsal,
      nextChangeRehearsal: c.rehearsal,
      rehearsalInput: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
  {
    name: "compact",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      declarations: c.declarations,
      transcripts: c.transcripts,
      blocks: c.blocks,
      aaBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      rehearsal: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
  {
    name: "split-aliases",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      parentDeclarations: c.declarations.parent,
      candidateDeclarations: c.declarations.candidate,
      parentTranscripts: c.transcripts.parent,
      candidateTranscripts: c.transcripts.candidate,
      blocks: c.blocks,
      pairBlocks: c.blocks,
      aaBlocks: c.aaBlocks,
      aaPairBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      rehearsalInput: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
  {
    name: "snapshot-alias",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      declarationSnapshots: c.declarations,
      transcriptResults: c.transcripts,
      parity: c.transcripts,
      blocks: c.blocks,
      pairBlocks: c.blocks,
      aaBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      rehearsal: c.rehearsal,
      rehearsalInput: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
  {
    name: "nested-cost",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      declarations: c.declarations,
      transcripts: c.transcripts,
      cost: {
        blocks: c.blocks,
        aaBlocks: c.aaBlocks,
        aaControl: { blocks: c.aaBlocks },
      },
      aaBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      rehearsal: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
  {
    name: "combined-kind-blocks",
    build: (c) => ({
      schema: schemaValue(),
      parentCommit: parentCommitValue(),
      candidateCommit: CANDIDATE_COMMIT,
      declarations: c.declarations,
      transcripts: c.transcripts,
      blocks: [...c.aaBlocks, ...c.blocks],
      aaBlocks: c.aaBlocks,
      aaControl: { blocks: c.aaBlocks },
      rehearsal: c.rehearsal,
      sqlDelta: c.sqlDelta,
      ...c.lineFields,
    }),
  },
];

function candidateEvaluators(): Array<{ name: string; fn: (...args: any[]) => any }> {
  const entries: Array<{ name: string; fn: (...args: any[]) => any }> = [];
  const seen = new Set<unknown>();
  const add = (name: string, value: unknown) => {
    if (typeof value === "function" && !seen.has(value)) {
      seen.add(value);
      entries.push({ name, fn: value as (...args: any[]) => any });
    }
  };
  for (const name of Object.keys(mod)) {
    if (
      /equiv/i.test(name) ||
      /^evaluateP113/i.test(name) ||
      /^runP113/i.test(name) ||
      /^verifyP113/i.test(name)
    ) {
      add(name, mod[name]);
    }
  }
  if (isRecord(mod.default)) {
    for (const [name, value] of Object.entries(mod.default)) {
      if (/equiv/i.test(name)) add(`default.${name}`, value);
    }
  }
  for (const name of Object.keys(mod)) {
    add(name, mod[name]);
  }
  return entries;
}

type Strategy = {
  label: string;
  mode: "input" | "paired";
  builderIndex: number;
  rehearsalVariant: "internal" | "engine" | "engineSeam";
  fn: (...args: any[]) => any;
};

function isCleanAccept(receipt: unknown): receipt is AnyRecord {
  return (
    isRecord(receipt) &&
    receipt.admit === true &&
    (receipt.decision === "accept_candidate" || receipt.decision === "admit")
  );
}

function isRetainParent(receipt: unknown): receipt is AnyRecord {
  return (
    isRecord(receipt) &&
    receipt.admit === false &&
    receipt.decision === "retain_parent"
  );
}

async function callStrategy(
  strategy: Strategy,
  components: AnyRecord,
): Promise<unknown> {
  const input = builders[strategy.builderIndex]!.build(components);
  if (strategy.mode === "input") {
    return await Promise.resolve(strategy.fn(input));
  }
  const parentRows = components.transcripts.parent as AnyRecord[];
  const candidateRows = components.transcripts.candidate as AnyRecord[];
  const requests = parentRows.map((row) => ({ requestId: String(row.requestId) }));
  const parentDriver = async (request: AnyRecord) => {
    const id = String(request?.requestId ?? "recall-1");
    const row = parentRows.find((entry) => entry.requestId === id) ?? parentRows[0]!;
    return clone({ ...row, requestId: id });
  };
  const candidateDriver = async (request: AnyRecord) => {
    const id = String(request?.requestId ?? "recall-1");
    const row = candidateRows.find((entry) => entry.requestId === id) ?? candidateRows[0]!;
    return clone({ ...row, requestId: id });
  };
  return await Promise.resolve(
    strategy.fn(parentDriver, candidateDriver, requests, input),
  );
}

let selectedStrategy: Promise<Strategy> | undefined;

async function selectStrategy(): Promise<Strategy> {
  if (selectedStrategy !== undefined) return selectedStrategy;
  selectedStrategy = (async () => {
    const variants: Array<"internal" | "engine" | "engineSeam"> = [
      "internal",
      "engine",
      "engineSeam",
    ];
    const evaluators = candidateEvaluators();
    const failures: string[] = [];
    let best: { strategy: Strategy; score: number } | undefined;
    for (const variant of variants) {
      const cleanComponents = makeComponents({ rehearsalVariant: variant });
      for (const evaluator of evaluators) {
        const modes: Array<"input" | "paired"> = ["input"];
        if (/run|paired|comparison/i.test(evaluator.name) || evaluator.fn.length >= 3) {
          modes.push("paired");
        }
        for (const mode of modes) {
          for (let builderIndex = 0; builderIndex < builders.length; builderIndex += 1) {
            const strategy: Strategy = {
              label: `${evaluator.name}/${mode}/${builders[builderIndex]!.name}/${variant}`,
              mode,
              builderIndex,
              rehearsalVariant: variant,
              fn: evaluator.fn,
            };
            let cleanReceipt: unknown;
            try {
              cleanReceipt = await callStrategy(strategy, cleanComponents);
            } catch (error) {
              if (builderIndex === 0 && mode === "input") {
                failures.push(`${strategy.label}: ${String(error)}`);
              }
              continue;
            }
            if (!isCleanAccept(cleanReceipt)) {
              if (builderIndex === 0 && mode === "input") {
                const receiptRecord = isRecord(cleanReceipt) ? cleanReceipt : {};
                failures.push(
                  `${strategy.label}: clean admit=${String(receiptRecord.admit)} decision=${String(receiptRecord.decision)}`,
                );
              }
              continue;
            }
            let score = 0;
            const probes: ComponentsOptions[] = [
              { aaRatio: 1.04 },
              { engineDelta: 0 },
              { sqlDelta: 1 },
              { warmRatio: 1.04 },
            ];
            for (const probe of probes) {
              try {
                const receipt = await callStrategy(
                  strategy,
                  makeComponents({ rehearsalVariant: variant, ...probe }),
                );
                if (isRetainParent(receipt)) score += 1;
              } catch {
                // A throwing evaluator on a breach does not count as an explicit retain_parent.
              }
            }
            if (best === undefined || score > best.score) {
              best = { strategy, score };
            }
            if (score === 4) return strategy;
          }
        }
      }
    }
    if (best !== undefined) return best.strategy;
    throw new Error(
      `p113-equivalence.ts exposed no clean-accepting evaluator. Tried: ${failures
        .slice(0, 8)
        .join("; ")}`,
    );
  })();
  return selectedStrategy;
}

async function evaluate(options: ComponentsOptions = {}): Promise<AnyRecord> {
  const strategy = await selectStrategy();
  const receipt = await callStrategy(
    strategy,
    makeComponents({ ...options, rehearsalVariant: strategy.rehearsalVariant }),
  );
  if (!isRecord(receipt)) {
    throw new Error(`evaluator returned non-object receipt: ${String(receipt)}`);
  }
  return receipt;
}

function gateList(receipt: AnyRecord): AnyRecord[] {
  const gates = receipt.gates;
  if (Array.isArray(gates)) return gates.filter(isRecord);
  if (isRecord(gates)) return Object.values(gates).filter(isRecord);
  return [];
}

function reasonText(receipt: AnyRecord): string {
  const parts: string[] = [];
  const collect = (value: unknown, depth: number) => {
    if (depth > 6 || value == null) return;
    if (typeof value === "string") {
      parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    for (const key of [
      "reasons",
      "reason",
      "errors",
      "violations",
      "message",
      "diagnostics",
      "issues",
    ]) {
      const entry = value[key];
      if (entry === undefined) continue;
      if (typeof entry === "string") parts.push(entry);
      else if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === "string") parts.push(item);
          else parts.push(JSON.stringify(item));
        }
      } else {
        parts.push(JSON.stringify(entry));
      }
    }
    if (value.gates !== undefined) {
      if (Array.isArray(value.gates)) {
        for (const gate of value.gates) collect(gate, depth + 1);
      } else if (isRecord(value.gates)) {
        for (const gate of Object.values(value.gates)) collect(gate, depth + 1);
      }
    }
    for (const key of ["verdict", "checks", "failures"]) {
      if (value[key] !== undefined && depth < 2) collect(value[key], depth + 1);
    }
  };
  collect(receipt, 0);
  return parts.join(" | ");
}

function expectRetainParent(
  receipt: AnyRecord,
  reasonPattern: RegExp,
  label: string,
): void {
  expect(isRecord(receipt), `${label}: receipt must be an object`).toBe(true);
  expect(receipt.admit, `${label}: breached candidate must expose admit:false`).toBe(
    false,
  );
  expect(
    receipt.decision,
    `${label}: breached candidate must retain_parent`,
  ).toBe("retain_parent");
  if (Array.isArray(receipt.reasons)) {
    expect(
      receipt.reasons.length,
      `${label}: top-level receipt reasons must explain rejection`,
    ).toBeGreaterThan(0);
  }
  const text = reasonText(receipt);
  expect(text.length, `${label}: rejection must carry a diagnostic reason`).toBeGreaterThan(
    0,
  );
  expect(text, `${label}: diagnostic must identify the breached gate`).toMatch(
    reasonPattern,
  );
  const gates = gateList(receipt);
  if (gates.length > 0) {
    const failed = gates.some((gate) => {
      if (typeof gate.status === "string") return gate.status !== "pass";
      if (typeof gate.ok === "boolean") return gate.ok === false;
      if (typeof gate.passed === "boolean") return gate.passed === false;
      return false;
    });
    expect(failed, `${label}: at least one gate must be non-passing`).toBe(true);
  }
}

function expectCleanAdmit(receipt: AnyRecord): void {
  expect(isRecord(receipt), "clean control receipt must be an object").toBe(true);
  expect(receipt.admit, "clean control must expose admit:true").toBe(true);
  expect(
    receipt.decision,
    "clean control must accept the candidate",
  ).toBe("accept_candidate");
  if (Array.isArray(receipt.reasons)) {
    expect(receipt.reasons, "clean control must have no rejection reasons").toEqual([]);
  }
  for (const gate of gateList(receipt)) {
    if (typeof gate.status === "string") {
      expect(gate.status, "clean control gate must pass").toBe("pass");
    }
    if (typeof gate.ok === "boolean") {
      expect(gate.ok, "clean control gate must be ok").toBe(true);
    }
    if (typeof gate.passed === "boolean") {
      expect(gate.passed, "clean control gate must be passed").toBe(true);
    }
  }
}

describe("p113-32 Wave 113 paired A/A + A/B equivalence negative controls", () => {
  test("matched clean control: 40-cluster A/A and A/B inside thresholds, engine.ts shrunk, zero SQL delta admits", async () => {
    const receipt = await evaluate();
    expectCleanAdmit(receipt);
  });

  test("C1: A/A control warm p95 upper 95% bound > 1.02 flips gate to retain_parent", async () => {
    const receipt = await evaluate({ aaRatio: 1.04 });
    expectRetainParent(
      receipt,
      /a\/a|aa|control|warm|p95|upper|1\.02|bootstrap|ratio/i,
      "C1",
    );
  });

  test("C2a: engine.ts net line delta equal to 0 (no shrink) flips gate to retain_parent", async () => {
    const receipt = await evaluate({ engineDelta: 0 });
    expectRetainParent(
      receipt,
      /engine|line|shrink|delta|rehears|net/i,
      "C2a",
    );
  });

  test("C2b: engine.ts net line delta positive (+25 growth) flips gate to retain_parent", async () => {
    const receipt = await evaluate({ engineDelta: 25 });
    expectRetainParent(
      receipt,
      /engine|line|shrink|delta|rehears|net/i,
      "C2b",
    );
  });

  test("C3: sqlDelta > 0 (+1 extra SQL statement) flips gate to retain_parent", async () => {
    const receipt = await evaluate({ sqlDelta: 1 });
    expectRetainParent(
      receipt,
      /sql|query|statement|parity|extra|delta/i,
      "C3",
    );
  });

  test("C4: A/B warm p95 upper 95% bound 1.04 > 1.02 flips gate to retain_parent", async () => {
    const receipt = await evaluate({ warmRatio: 1.04 });
    expectRetainParent(
      receipt,
      /warm|p95|upper|1\.02|ratio|bootstrap/i,
      "C4",
    );
  });
});

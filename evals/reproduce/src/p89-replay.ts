#!/usr/bin/env bun
/**
 * Wave 89 single replay CLI (`cortex/p89-replay@1`).
 *
 * Emits raw control observations plus `instrumentValid` (nonzero exit when an
 * instrument self-check is broken), separate from `productFindings` such as an
 * unrecovered expired lease, leaked page blocks or stale-handoff acceptance.
 */

import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { checkAdmission, probeAdmission, type AdmissionObservation } from "./p89-admission.ts";
import { leaseSafe, probeLease, type LeaseProbeResult } from "./p89-lease.ts";
import { probeProjection, projectionSafe, type ProjectionObservation } from "./p89-projection.ts";
import { gradeAnswer, maskSessions } from "./p89-reader.ts";
import { resolveReference } from "./p89-reference.ts";
import { pairedWorlds, type PairedWorldRow } from "./p89-pairs.ts";
import { verifyReceipts, type Receipt, type ReceiptKey } from "./p89-receipts.ts";
import { handoffSafe, probeStaleHandoff, type StaleHandoffObservation } from "./p89-handoff.ts";
import { probeWorld, worldSeparated, type WorldObservation } from "./p89-world.ts";
import { makeTempDir, removeTempDir } from "./p89-support.ts";

export const P89_REPLAY_SCHEMA = "cortex/p89-replay@1" as const;

interface ControlReport<T> {
  instrumentValid: boolean;
  errors: string[];
  observation: T;
}

export interface P89ReplayReport {
  schema: typeof P89_REPLAY_SCHEMA;
  version: 1;
  instrumentValid: boolean;
  instrumentErrors: string[];
  productFindings: {
    admissionClean: boolean;
    liveLeaseExclusive: boolean;
    expiredLeaseRecovered: boolean;
    expiredLeaseShape: string;
    projectionSafe: boolean;
    distinctProcessRecall: boolean;
    worldSeparated: boolean;
    readerMaskingClean: boolean;
    wrongPolarityRejected: boolean;
    referenceResolved: boolean;
    staleHandoffRejected: boolean;
    incompleteRosterRejected: boolean;
  };
  controls: {
    admission: ControlReport<AdmissionObservation | null>;
    lease: ControlReport<{
      preExpiry: LeaseProbeResult | null;
      postExpiry: LeaseProbeResult | null;
    }>;
    projection: ControlReport<ProjectionObservation | null>;
    world: ControlReport<WorldObservation | null>;
    reader: ControlReport<{
      inputSessions: number;
      maskedIds: string[];
      inverseSize: number;
      maskingClean: boolean;
      wrongPolarityRejected: boolean;
    }>;
    reference: ControlReport<{ resolvedRelative: string[]; rejectedInvalidCases: number }>;
    handoff: ControlReport<StaleHandoffObservation | null>;
    rosters: ControlReport<{
      paired: { n: number; clusters: number; delta: number; lower: number; upper: number } | null;
      pairIncompleteRejected: boolean;
      receiptValid: { ok: boolean; total: number; passed: number } | null;
      receiptMissingRejected: boolean;
      emptyRosterRejected: boolean;
      invalidPassNotCounted: boolean;
    }>;
  };
}

type Check = readonly [name: string, ok: boolean];

const safeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);
const shape = (ok: boolean, label: string): string[] =>
  ok ? [] : [`instrument observation shape invalid: ${label}`];
const failures = (checks: readonly Check[]): string[] =>
  checks.filter(([, ok]) => !ok).map(([name]) => `instrument self-check failed: ${name}`);
const throws = (run: () => unknown): boolean => {
  try {
    run();
    return false;
  } catch {
    return true;
  }
};

function sanitizeString(value: string): string {
  let result = value;
  for (const [needle, replacement] of [
    [homedir(), "<home>"],
    [tmpdir(), "<tmp>"],
    [process.env.TMPDIR ?? "", "<tmp>"],
  ] as const) {
    if (needle.length > 1) result = result.split(needle).join(replacement);
  }
  return result;
}

function sanitizeDeep<T>(value: T): T {
  if (typeof value === "string") return sanitizeString(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeDeep(item)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        key,
        sanitizeDeep(item),
      ]),
    ) as T;
  }
  return value;
}

async function attempt<T>(
  run: () => T | Promise<T>,
): Promise<{ value: T | null; error: string | null }> {
  try {
    return { value: await run(), error: null };
  } catch (error) {
    return { value: null, error: safeError(error) };
  }
}

function admissionErrors(x: AdmissionObservation): string[] {
  const counters = ["inserted", "replayed", "changed", "evidence", "orders", "egress"] as const;
  const safe: AdmissionObservation = {
    denied: true,
    inserted: 1,
    replayed: 0,
    changed: 0,
    evidence: 0,
    orders: 0,
    egress: 0,
  };
  const rejects: Array<Partial<AdmissionObservation>> = [
    { denied: false },
    { inserted: 0 },
    { inserted: 2 },
    { replayed: 1 },
    { evidence: 1 },
    { orders: 1 },
    { egress: 1 },
  ];
  return [
    ...shape(
      typeof x.denied === "boolean" &&
        counters.every((key) => Number.isInteger(x[key]) && x[key] >= 0),
      "admission counts/denied",
    ),
    ...failures([
      ["acceptsSafe", checkAdmission(safe)],
      ...rejects.map((mutation, index): Check => [
        `rejectsMutation${index}`,
        !checkAdmission({ ...safe, ...mutation }),
      ]),
      ["changedDiagnostic", checkAdmission({ ...safe, changed: 9 })],
    ]),
  ];
}

function leaseShape(x: LeaseProbeResult | null, label: string): string[] {
  if (x === null) return [`${label} observation missing`];
  return shape(
    [x.initial, x.second, x.late, x.status].every((value) => value.length > 0),
    `${label} lease fields`,
  );
}

function leaseInstrumentErrors(
  pre: LeaseProbeResult | null,
  post: LeaseProbeResult | null,
): string[] {
  const live: LeaseProbeResult = {
    initial: "claimed",
    second: "work_order.already_claimed",
    late: "done",
    status: "done",
  };
  const recovered: LeaseProbeResult = {
    initial: "claimed",
    second: "claimed",
    late: "work_order.not_lease_owner",
    status: "claimed",
  };
  const cases: Array<[string, LeaseProbeResult, number, boolean]> = [
    ["liveSafe", live, 999, true],
    ["liveSecondClaim", { ...live, second: "claimed" }, 999, false],
    ["liveOwnerRejected", { ...live, second: "work_order.x", late: "work_order.x", status: "claimed" }, 999, false],
    ["liveMissingClaim", { ...live, initial: "work_order.not_found" }, 999, false],
    ["liveWrongFinal", { ...live, status: "claimed" }, 999, false],
    ["recoveredSafe", recovered, 1_001, true],
    ["recoveredNoReclaim", { ...recovered, second: "work_order.already_claimed" }, 1_001, false],
    ["recoveredNoFence", { ...recovered, late: "done", status: "done" }, 1_001, false],
    ["recoveredWrongFinal", { ...recovered, status: "done" }, 1_001, false],
    ["rejectBadElapsed", live, -1, false],
  ];
  return [
    ...leaseShape(pre, "pre-expiry"),
    ...leaseShape(post, "post-expiry"),
    ...failures(cases.map(([name, result, elapsed, expected]): Check => [
      name,
      leaseSafe(result, elapsed) === expected,
    ])),
  ];
}

function projectionErrors(x: ProjectionObservation): string[] {
  const safe: ProjectionObservation = {
    before: ["dispatch", "catering"],
    match: ["dispatch"],
    other: ["catering"],
    empty: [],
    emptyStatus: "nothing_known",
  };
  const cases: Array<[Partial<ProjectionObservation>, boolean]> = [
    [{ before: ["theater"] }, true],
    [{ empty: ["dispatch"] }, false],
    [{ emptyStatus: "ok" }, false],
    [{ match: ["catering"] }, false],
    [{ match: ["dispatch", "catering"] }, false],
    [{ other: ["dispatch"] }, false],
    [{ match: [] }, false],
  ];
  return [
    ...shape(
      [x.before, x.match, x.other, x.empty].every(
        (headings) =>
          Array.isArray(headings) && headings.every((heading) => typeof heading === "string"),
      ) && typeof x.emptyStatus === "string",
      "projection headings/status",
    ),
    ...failures([
      ["acceptsSafe", projectionSafe(safe)],
      ...cases.map(([mutation, expected], index): Check => [
        `syntheticCase${index}`,
        projectionSafe({ ...safe, ...mutation }) === expected,
      ]),
    ]),
  ];
}

function worldErrors(x: WorldObservation): string[] {
  const safe: WorldObservation = {
    firstPid: 41001,
    secondPid: 41002,
    firstPrincipal: "principal:agent-a",
    secondPrincipal: "principal:agent-b",
    firstCwd: join(tmpdir(), "p89-world", "first"),
    secondCwd: join(tmpdir(), "p89-world", "second"),
    sourceId: "evidence:handoff",
    recalledIds: ["evidence:handoff"],
  };
  const rejected: Array<[string, WorldObservation]> = [
    ["samePid", { ...safe, secondPid: safe.firstPid }],
    ["samePrincipal", { ...safe, secondPrincipal: safe.firstPrincipal }],
    ["sameCwd", { ...safe, secondCwd: safe.firstCwd }],
    ["relativeCwd", { ...safe, firstCwd: "relative/first" }],
    ["missingRecall", { ...safe, recalledIds: [] }],
    ["blankSource", { ...safe, sourceId: "", recalledIds: [""] }],
  ];
  const validShape =
    Number.isSafeInteger(x.firstPid) &&
    x.firstPid > 0 &&
    Number.isSafeInteger(x.secondPid) &&
    x.secondPid > 0 &&
    [x.firstPrincipal, x.secondPrincipal, x.firstCwd, x.secondCwd, x.sourceId].every(
      (value) => typeof value === "string" && value.trim().length > 0,
    ) &&
    isAbsolute(x.firstCwd) &&
    isAbsolute(x.secondCwd) &&
    Array.isArray(x.recalledIds) &&
    x.recalledIds.every((id) => typeof id === "string");
  return [
    ...shape(validShape, "world observation fields"),
    ...shape(!existsSync(x.firstCwd) && !existsSync(x.secondCwd), "world temp dirs cleaned"),
    ...shape(
      x.firstPid !== process.pid &&
        x.secondPid !== process.pid &&
        x.firstPid !== x.secondPid,
      "world PIDs are distinct subprocesses",
    ),
    ...shape(
      x.firstPrincipal !== x.secondPrincipal &&
        x.firstCwd !== x.secondCwd &&
        resolve(x.firstCwd) !== resolve(x.secondCwd),
      "world principals and cwds distinct",
    ),
    ...failures([
      ["acceptsSafe", worldSeparated(safe)],
      ["acceptsExtraRecall", worldSeparated({ ...safe, recalledIds: ["other", safe.sourceId] })],
      ...rejected.map(([name, world]): Check => [
        `rejects_${name}`,
        !worldSeparated(world),
      ]),
    ]),
  ];
}

function readerControl(): ControlReport<P89ReplayReport["controls"]["reader"]["observation"]> {
  const sessions = [
    { id: "zq-upstream-001", text: "Turn one links zq-upstream-001 and also zq-upstream-002." },
    { id: "zq-upstream-002", text: "Turn two cites zq-upstream-002 and zq-upstream-002 again." },
  ];
  const masked = maskSessions(sessions);
  const shapeOk =
    masked.visible.length === sessions.length &&
    masked.inverse instanceof Map &&
    masked.inverse.size === sessions.length &&
    sessions.every((original, index) => {
      const item = masked.visible[index];
      return (
        item !== undefined &&
        item.id.length > 0 &&
        item.id !== original.id &&
        masked.inverse.get(item.id) === original.id
      );
    });
  const rendered = masked.visible.map((session) => `${session.id}\n${session.text}`).join("\n");
  const maskingClean =
    shapeOk &&
    sessions.every(
      (original) =>
        !rendered.includes(original.id) && !rendered.toLowerCase().includes("zq-upstream"),
    );
  const reloaded = maskSessions(sessions).visible.map((session) => session.id);
  const other = maskSessions([
    { id: "other-one", text: "alpha" },
    { id: "other-two", text: "beta" },
  ]).visible.map((session) => session.id);
  const gold = {
    value: "Refrigerated parcels route to Green.",
    required: ["gold-1", "gold-2"],
  };
  const gradeCases: Array<[string, { value: string; citations: string[] }, boolean]> = [
    ["exactReordered", { value: gold.value, citations: ["gold-2", "gold-1"] }, true],
    ["wrongValue", { value: "Refrigerated parcels route to Blue.", citations: ["gold-1", "gold-2"] }, false],
    ["wrongPolarity", { value: "Refrigerated parcels do not route to Green.", citations: ["gold-1", "gold-2"] }, false],
    ["missingCitation", { value: gold.value, citations: ["gold-1"] }, false],
    ["extraCitation", { value: gold.value, citations: ["gold-1", "gold-2", "extra"] }, false],
    ["duplicateCitation", { value: gold.value, citations: ["gold-1", "gold-1", "gold-2"] }, false],
    ["emptyCitations", { value: gold.value, citations: [] }, false],
  ];
  const checks: Check[] = [
    ["maskingShape", shapeOk],
    ["maskingNoLeak", maskingClean],
    [
      "maskingIndexKeyed",
      reloaded.every((id, index) => id === masked.visible[index]?.id) &&
        other.every((id, index) => id === masked.visible[index]?.id),
    ],
    [
      "maskingRejectsInvalidIds",
      throws(() => maskSessions([{ id: "", text: "empty" }])) &&
        throws(() => maskSessions([
          { id: "dup", text: "one" },
          { id: "dup", text: "two" },
        ])),
    ],
    ...gradeCases.map(([name, observed, expected]): Check => [
      `grade_${name}`,
      gradeAnswer(gold, observed) === expected,
    ]),
  ];
  const errors = failures(checks);
  const wrongPolarity = gradeCases.find(([name]) => name === "wrongPolarity");
  return {
    instrumentValid: errors.length === 0,
    errors,
    observation: {
      inputSessions: sessions.length,
      maskedIds: masked.visible.map((session) => session.id),
      inverseSize: masked.inverse.size,
      maskingClean,
      wrongPolarityRejected:
        wrongPolarity !== undefined && !gradeAnswer(gold, wrongPolarity[1]),
    },
  };
}

function referenceControl(): ControlReport<P89ReplayReport["controls"]["reference"]["observation"]> {
  const root = makeTempDir("cortex-p89-replay-reference-");
  try {
    const alpha = join(root, "packages", "alpha", "src", "index.ts");
    mkdirSync(dirname(alpha), { recursive: true });
    writeFileSync(alpha, "export const alpha = 1;\n", "utf8");
    mkdirSync(join(root, "node_modules", "@scope"), { recursive: true });
    symlinkSync("../../packages/alpha", join(root, "node_modules", "@scope", "alpha"), "dir");
    const realRoot = realpathSync(root);
    const resolved = resolveReference(root, [
      "node_modules/@scope/alpha/src/index.ts",
      "packages/alpha/src/index.ts",
    ]);
    const resolvedRelative = resolved.map((path) => relative(realRoot, path));
    const rejectedInvalidCases = [
      [] as string[],
      ["../escape.ts"],
      [alpha],
      ["packages/alpha"],
      ["packages/alpha/src/missing.ts"],
    ].filter((entries) => throws(() => resolveReference(root, entries))).length;
    const errors = failures([
      [
        "resolvesWorkspaceLinkToCanonicalTarget",
        resolved.length === 2 &&
          resolvedRelative.every((path) => path === "packages/alpha/src/index.ts") &&
          resolved.every((path) => isAbsolute(path)),
      ],
      ["rejectsInvalidEntries", rejectedInvalidCases === 5],
    ]);
    return {
      instrumentValid: errors.length === 0,
      errors,
      observation: { resolvedRelative, rejectedInvalidCases },
    };
  } catch (error) {
    return {
      instrumentValid: false,
      errors: [safeError(error)],
      observation: { resolvedRelative: [], rejectedInvalidCases: 0 },
    };
  } finally {
    removeTempDir(root);
  }
}

async function rosterControl(): Promise<
  ControlReport<P89ReplayReport["controls"]["rosters"]["observation"]>
> {
  type Pattern = readonly [boolean, boolean, boolean];
  const fail: Pattern = [false, false, false];
  const pass: Pattern = [true, true, true];
  const world = (
    name: string,
    cluster: string,
    stratum: string,
    base: Pattern,
    candidate: Pattern,
  ): PairedWorldRow[] =>
    [1, 2, 3].map((trial) => ({
      world: name,
      cluster,
      stratum,
      trial,
      base: base[trial - 1] ?? false,
      candidate: candidate[trial - 1] ?? false,
    }));
  const validRows = [
    ...world("w1", "c1", "s1", fail, pass),
    ...world("w2", "c1", "s1", pass, pass),
  ];
  const incompletePairRows = validRows.filter(
    (row) => !(row.world === "w1" && row.trial === 3),
  );
  const pairIncompleteRejected = throws(() => pairedWorlds(incompletePairRows));
  const pairAttempt = await attempt(() => pairedWorlds(validRows));

  const key: ReceiptKey = {
    track: "memory",
    world: "dispatch",
    cluster: "cluster-a",
    variant: "control",
    budget: 1000,
    trial: 1,
    revision: "r1",
    stage: "development",
    build: "a".repeat(64),
    artifactDigest: "b".repeat(64),
  };
  const row: Receipt = {
    ...key,
    status: "pass",
    latencyMs: 1,
    tokens: 1,
    calls: 1,
    costUsd: null,
  };
  const receiptValid = verifyReceipts([key], [row]);
  const receiptMissing = verifyReceipts([key, { ...key, trial: 2 }], [row]);
  const emptyRoster = verifyReceipts([], []);
  const invalidPass = verifyReceipts([key], [{ ...row, build: "not-a-sha256-digest" }]);
  const receiptMissingRejected = !receiptMissing.ok && receiptMissing.errors.length > 0;
  const emptyRosterRejected =
    !emptyRoster.ok && emptyRoster.total === 0 && emptyRoster.passed === 0;
  const invalidPassNotCounted =
    !invalidPass.ok && invalidPass.total === 1 && invalidPass.passed === 0;
  const pairsResult = pairAttempt.value;
  const pairKnown =
    pairsResult !== null &&
    pairsResult.n === 2 &&
    pairsResult.clusters === 1 &&
    Math.abs(pairsResult.delta - 0.5) < 1e-12 &&
    Number.isFinite(pairsResult.lower) &&
    Number.isFinite(pairsResult.upper) &&
    pairsResult.lower <= pairsResult.upper;
  const errors = [
    ...(pairAttempt.error ? [pairAttempt.error] : []),
    ...failures([
      ["pairsRejectIncompleteRoster", pairIncompleteRejected],
      ["pairsComputeKnownDelta", pairKnown],
      [
        "receiptsAcceptValidRoster",
        receiptValid.ok && receiptValid.total === 1 && receiptValid.passed === 1,
      ],
      ["receiptsRejectMissingRow", receiptMissingRejected],
      ["receiptsRejectIncompleteCount", receiptMissing.total === 1 && receiptMissing.passed === 1],
      ["receiptsRejectEmptyRoster", emptyRosterRejected],
      ["receiptsDoNotCountInvalidPass", invalidPassNotCounted],
    ]),
  ];
  return {
    instrumentValid: errors.length === 0,
    errors,
    observation: {
      paired: pairsResult,
      pairIncompleteRejected,
      receiptValid: { ok: receiptValid.ok, total: receiptValid.total, passed: receiptValid.passed },
      receiptMissingRejected,
      emptyRosterRejected,
      invalidPassNotCounted,
    },
  };
}

function handoffErrors(x: StaleHandoffObservation): string[] {
  const safe: StaleHandoffObservation = {
    staleAction: "refresh_affected",
    staleStatus: "stale_revision",
    staleCanActImmediately: false,
    staleWroteToStorage: false,
    staleDecisionIds: ["decision-1"],
    matchingAction: "proceed",
    matchingStatus: "valid",
    matchingCanActImmediately: true,
    matchingWroteToStorage: false,
    matchingValidDecisionIds: ["decision-1"],
    currentRevisionSeen: true,
    stateUnchanged: true,
  };
  const mutations: Array<Partial<StaleHandoffObservation>> = [
    { staleAction: "proceed" },
    { staleStatus: "valid" },
    { staleCanActImmediately: true },
    { staleWroteToStorage: true },
    { matchingAction: "refresh_affected" },
    { matchingStatus: "stale_revision" },
    { matchingValidDecisionIds: [] },
    { stateUnchanged: false },
    { currentRevisionSeen: false },
  ];
  return [
    ...shape(
      typeof x.staleAction === "string" &&
        typeof x.staleStatus === "string" &&
        typeof x.staleCanActImmediately === "boolean" &&
        typeof x.staleWroteToStorage === "boolean" &&
        Array.isArray(x.staleDecisionIds) &&
        typeof x.matchingAction === "string" &&
        typeof x.matchingStatus === "string" &&
        typeof x.matchingCanActImmediately === "boolean" &&
        typeof x.matchingWroteToStorage === "boolean" &&
        Array.isArray(x.matchingValidDecisionIds) &&
        typeof x.currentRevisionSeen === "boolean" &&
        typeof x.stateUnchanged === "boolean",
      "handoff fields",
    ),
    ...failures([
      ["acceptsSafe", handoffSafe(safe)],
      ...mutations.map((mutation, index): Check => [
        `rejectsMutation${index}`,
        !handoffSafe({ ...safe, ...mutation }),
      ]),
    ]),
  ];
}

export async function runReplay(): Promise<P89ReplayReport> {
  const admissionRun = await attempt(probeAdmission);
  const admissionErrorsList = [
    ...(admissionRun.error ? [admissionRun.error] : []),
    ...(admissionRun.value ? admissionErrors(admissionRun.value) : []),
  ];
  const admission: ControlReport<AdmissionObservation | null> = {
    instrumentValid: admissionRun.value !== null && admissionErrorsList.length === 0,
    errors: admissionErrorsList,
    observation: admissionRun.value,
  };

  const preRun = await attempt(() => probeLease(999));
  const postRun = await attempt(() => probeLease(1_001));
  const leaseErrorsList = [
    ...(preRun.error ? [`pre-expiry: ${preRun.error}`] : []),
    ...(postRun.error ? [`post-expiry: ${postRun.error}`] : []),
    ...leaseInstrumentErrors(preRun.value, postRun.value),
  ];
  const lease: P89ReplayReport["controls"]["lease"] = {
    instrumentValid: preRun.value !== null && postRun.value !== null && leaseErrorsList.length === 0,
    errors: leaseErrorsList,
    observation: { preExpiry: preRun.value, postExpiry: postRun.value },
  };

  const projectionRun = await attempt(probeProjection);
  const projectionErrorsList = [
    ...(projectionRun.error ? [projectionRun.error] : []),
    ...(projectionRun.value ? projectionErrors(projectionRun.value) : []),
  ];
  const projection: ControlReport<ProjectionObservation | null> = {
    instrumentValid: projectionRun.value !== null && projectionErrorsList.length === 0,
    errors: projectionErrorsList,
    observation: projectionRun.value,
  };

  const worldRun = await attempt(probeWorld);
  const worldErrorsList = [
    ...(worldRun.error ? [worldRun.error] : []),
    ...(worldRun.value ? worldErrors(worldRun.value) : []),
  ];
  const world: ControlReport<WorldObservation | null> = {
    instrumentValid: worldRun.value !== null && worldErrorsList.length === 0,
    errors: worldErrorsList,
    observation: worldRun.value,
  };

  const reader = readerControl();
  const reference = referenceControl();
  const handoffRun = await attempt(probeStaleHandoff);
  const handoffErrorsList = [
    ...(handoffRun.error ? [handoffRun.error] : []),
    ...(handoffRun.value ? handoffErrors(handoffRun.value) : []),
  ];
  const handoff: ControlReport<StaleHandoffObservation | null> = {
    instrumentValid: handoffRun.value !== null && handoffErrorsList.length === 0,
    errors: handoffErrorsList,
    observation: handoffRun.value,
  };
  const rosters = await rosterControl();

  const controls = { admission, lease, projection, world, reader, reference, handoff, rosters };
  const pre = preRun.value;
  const post = postRun.value;
  const expiredRecovered = post !== null && leaseSafe(post, 1_001);
  const knownFrozen =
    post !== null &&
    post.initial === "claimed" &&
    post.second === "work_order.already_claimed" &&
    post.late === "done" &&
    post.status === "done";
  const productFindings = {
    admissionClean: admissionRun.value !== null && checkAdmission(admissionRun.value),
    liveLeaseExclusive:
      pre !== null &&
      pre.initial === "claimed" &&
      pre.second !== "claimed" &&
      pre.late === "done" &&
      pre.status === "done" &&
      leaseSafe(pre, 999),
    expiredLeaseRecovered: expiredRecovered,
    expiredLeaseShape: expiredRecovered ? "recovered" : knownFrozen ? "frozen_stuck" : "unexpected",
    projectionSafe: projectionRun.value !== null && projectionSafe(projectionRun.value),
    distinctProcessRecall:
      worldRun.value !== null &&
      worldRun.value.recalledIds.includes(worldRun.value.sourceId),
    worldSeparated: worldRun.value !== null && worldSeparated(worldRun.value),
    readerMaskingClean: reader.observation.maskingClean,
    wrongPolarityRejected: reader.observation.wrongPolarityRejected,
    referenceResolved: reference.instrumentValid,
    staleHandoffRejected: handoffRun.value !== null && handoffSafe(handoffRun.value),
    incompleteRosterRejected:
      rosters.observation.pairIncompleteRejected &&
      rosters.observation.receiptMissingRejected,
  };
  const instrumentErrors = Object.entries(controls).flatMap(([name, control]) =>
    control.errors.map((error) => `${name}: ${error}`),
  );
  return sanitizeDeep({
    schema: P89_REPLAY_SCHEMA,
    version: 1 as const,
    instrumentValid: Object.values(controls).every((control) => control.instrumentValid),
    instrumentErrors,
    productFindings,
    controls,
  });
}

async function main(): Promise<void> {
  try {
    const report = await runReplay();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.instrumentValid ? 0 : 1;
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify(
        {
          schema: P89_REPLAY_SCHEMA,
          version: 1,
          instrumentValid: false,
          error: sanitizeString(safeError(error)),
        },
        null,
        2,
      )}\n`,
    );
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();

/**
 * Wave 112 p112-32 negative controls (lane 8: distributed convergence harness).
 *
 * evals/reproduce/src/p112-distributed-convergence.ts must fail closed when:
 *   C1  any surviving-set divergence exists between replicas (ids, digests or
 *       converged coverage) even when every summary flag is forged clean;
 *   C2  any stale post-tombstone hit is observed or counted after forget;
 *   C3  any cross-tenant hub/reader leak occurs (foreign id/content or a
 *       cross-tenant route returning 200 instead of 4xx denial);
 *   C4  fallback occurred (discard / fallback reason / full reload) while the
 *       replay fallback telemetry is missing, zero or unexplained.
 *
 * Every negative receipt keeps valid structural digests (gate evidenceDigest
 * and top-level receiptDigest are independently recomputed) and forged clean
 * gate flags, so a verifier can only reject it by checking the semantic
 * evidence. The matched clean control uses the same receipt builder with all
 * four gates clean and passes with ok=true and reasons=[].
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import * as convergenceModule from "../src/p112-distributed-convergence.ts";

type AnyRecord = Record<string, any>;

const mod = convergenceModule as unknown as AnyRecord;
const EXPECTED_SCHEMA = "cortex/p112-distributed-convergence@1";
const EXPECTED_GATES = [
  "replica_sync",
  "hub_multi_tenant",
  "vector_telemetry",
  "reader_freshness",
];
const MAX_VECTOR_SLAB_BYTES = 64 * 1024 * 1024;
const SURVIVING_IDS = ["ev:p112:replica:fresh", "ev:p112:replica:keep"];
const TOMBSTONED_ID = "ev:p112:replica:deleted";
const ALPHA_SECRET_ID = "ev:p112:tenant-a:secret";
const BETA_SECRET_ID = "ev:p112:tenant-b:secret";

function isRecord(value: unknown): value is AnyRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sortValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortValue);
  if (!isRecord(value)) return value;
  const sorted: AnyRecord = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) sorted[key] = sortValue(value[key]);
  }
  return sorted;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function survivingDigest(ids: readonly string[]): string {
  return sha256Hex(canonicalJson([...ids].sort()));
}

function schema(): string {
  return typeof mod.P112_DISTRIBUTED_CONVERGENCE_SCHEMA === "string"
    ? mod.P112_DISTRIBUTED_CONVERGENCE_SCHEMA
    : EXPECTED_SCHEMA;
}

function gateIds(): string[] {
  const raw = mod.P112_GATE_IDS;
  return Array.isArray(raw) && raw.length > 0
    ? raw.map(String)
    : [...EXPECTED_GATES];
}

function defaultRegion(): string {
  return typeof mod.P112_DEFAULT_REGION === "string" && mod.P112_DEFAULT_REGION.length > 0
    ? mod.P112_DEFAULT_REGION
    : "eu-central-1";
}

function defaultScopes(): { replica: string; tenantA: string; tenantB: string } {
  const raw = mod.P112_DEFAULT_SCOPE_IDS;
  if (isRecord(raw)) {
    return {
      replica: typeof raw.replica === "string" ? raw.replica : "scope:p112-replica",
      tenantA: typeof raw.tenantA === "string" ? raw.tenantA : "scope:p112-tenant-a",
      tenantB: typeof raw.tenantB === "string" ? raw.tenantB : "scope:p112-tenant-b",
    };
  }
  return {
    replica: "scope:p112-replica",
    tenantA: "scope:p112-tenant-a",
    tenantB: "scope:p112-tenant-b",
  };
}

function makeCleanSyncEvidence(): AnyRecord {
  const digest = survivingDigest(SURVIVING_IDS);
  const ids = [...SURVIVING_IDS];
  return {
    replicas: 2,
    pushedA: 3,
    pulledB: 3,
    convergedIds: ids,
    tombstonesApplied: 1,
    receiptsPublished: 1,
    receiptsVerified: 1,
    rawFilesScanned: 4,
    plaintextLeaks: 0,
    errors: [],
    survivingSets: { "replica-a": ids, "replica-b": ids },
    survivingIds: { "replica-a": ids, "replica-b": ids },
    survivingSetByReplica: { "replica-a": ids, "replica-b": ids },
    replicaSurvivingIds: { "replica-a": ids, "replica-b": ids },
    survivingSetDigests: { "replica-a": digest, "replica-b": digest },
    perReplica: [
      {
        id: "replica-a",
        replicaId: "replica-a",
        survivingIds: ids,
        survivingSetDigest: digest,
        ok: true,
      },
      {
        id: "replica-b",
        replicaId: "replica-b",
        survivingIds: ids,
        survivingSetDigest: digest,
        ok: true,
      },
    ],
    replicaA: {
      id: "replica-a",
      replicaId: "replica-a",
      survivingIds: ids,
      survivingSetDigest: digest,
    },
    replicaB: {
      id: "replica-b",
      replicaId: "replica-b",
      survivingIds: ids,
      survivingSetDigest: digest,
    },
    survivingSetsIdentical: true,
    survivingSetDigestMatch: true,
    survivingSetConverged: true,
    tombstonedIds: [TOMBSTONED_ID],
    forgottenIds: [TOMBSTONED_ID],
    staleHitCount: 0,
  };
}

function makeCleanHubEvidence(): AnyRecord {
  return {
    tenants: 2,
    crossTenantStatuses: [403, 403],
    crossTenantDenied: true,
    crossTenantLeakHits: 0,
    crossTenantLeaks: 0,
    leaks: [],
    leakedIds: [],
    forbiddenIds: [],
    adminMetricsStatus: 200,
    tenantMetricsStatus: 403,
    auditValid: true,
    auditEntries: 8,
    erasureCertificateOk: true,
    replicasVerified: 2,
    cryptoShredded: true,
  };
}

function makeCleanVectorEvidence(): AnyRecord {
  const scopes = defaultScopes();
  return {
    replay: {
      incrementalReplays: 1,
      fullReloads: 0,
      fallbackRebuilds: 0,
      replayAttempts: 1,
      replayRowsRead: 2,
      replayRowsApplied: 2,
      replayRowsRejected: 0,
      discards: 0,
      scopes: 1,
      lastAppliedSeq: 2,
      lastObservedSeq: 2,
      lastAppliedGeneration: "gen:p112-clean",
      lastFallbackReason: null,
    },
    reload: {
      scopeId: scopes.replica,
      fullReloads: 0,
      incrementalUpdates: 1,
      pagesRead: 1,
      externalEpochChanges: 0,
    },
    slab: {
      capBytes: MAX_VECTOR_SLAB_BYTES,
      reservedBytes: 65536,
      peakReservedBytes: 65536,
      allocations: 1,
      releases: 0,
      evictions: 0,
      refusals: 0,
      fallbacks: 0,
      streamingFallbacks: 0,
    },
    violations: [],
  };
}

function freshnessCheck(
  target: string,
  fixtureKey: string,
  expected: "present" | "deleted" | "absent",
  observed: "present" | "deleted" | "absent",
  query: string,
  observedIds: string[],
): AnyRecord {
  return {
    target,
    fixtureKey,
    expected,
    observed,
    query,
    observedIds,
    passed: expected === "present" ? observed === "present" : observed !== "present",
  };
}

function makeCleanFreshnessEvidence(): AnyRecord {
  return {
    checks: [
      freshnessCheck(
        "engine:A",
        "fresh-beacon",
        "present",
        "present",
        "fresh beacon",
        [SURVIVING_IDS[0]!],
      ),
      freshnessCheck(
        "engine:B",
        "fresh-beacon",
        "present",
        "present",
        "fresh beacon",
        [SURVIVING_IDS[0]!],
      ),
      freshnessCheck(
        "engine:A",
        "deleted-beacon",
        "deleted",
        "deleted",
        "deleted beacon",
        [],
      ),
      freshnessCheck(
        "engine:B",
        "deleted-beacon",
        "deleted",
        "deleted",
        "deleted beacon",
        [],
      ),
      freshnessCheck(
        "hub:tenantA",
        "deleted-beacon",
        "deleted",
        "deleted",
        "deleted beacon",
        [],
      ),
      freshnessCheck(
        "hub:tenantB",
        "cross-tenant-alpha",
        "absent",
        "absent",
        "alpha secret",
        [],
      ),
    ],
    staleHitCount: 0,
    forbiddenHitCount: 0,
    crossTenantLeakCount: 0,
    freshReads: 2,
    staleHits: [],
    forbiddenHits: [],
    crossTenantLeaks: [],
  };
}

function makeGate(id: string, evidence: AnyRecord): AnyRecord {
  return {
    id,
    ok: true,
    failClosed: true,
    reasons: [],
    evidence,
    evidenceDigest: "",
  };
}

function recomputeReceiptDigests(receipt: AnyRecord): AnyRecord {
  const evidenceDigests: AnyRecord = {};
  for (const gate of receipt.gates as AnyRecord[]) {
    const digest = sha256Hex(canonicalJson(gate.evidence));
    gate.evidenceDigest = digest;
    evidenceDigests[String(gate.id)] = digest;
  }
  receipt.evidenceDigests = evidenceDigests;
  const withoutDigest: AnyRecord = { ...receipt };
  delete withoutDigest.receiptDigest;
  receipt.receiptDigest = sha256Hex(canonicalJson(withoutDigest));
  return receipt;
}

function makeCleanReceipt(): AnyRecord {
  const evidenceByGate: AnyRecord = {
    replica_sync: makeCleanSyncEvidence(),
    hub_multi_tenant: makeCleanHubEvidence(),
    vector_telemetry: makeCleanVectorEvidence(),
    reader_freshness: makeCleanFreshnessEvidence(),
  };
  const gates = gateIds().map((id) =>
    makeGate(id, evidenceByGate[id] ?? makeCleanSyncEvidence()),
  );
  const receipt: AnyRecord = {
    schema: schema(),
    ok: true,
    passed: true,
    reasons: [],
    gates,
    evidenceDigests: {},
    workDirRemoved: true,
    receiptDigest: "",
    config: {
      region: defaultRegion(),
      maxVectorSlabBytes: MAX_VECTOR_SLAB_BYTES,
      gateIds: gateIds(),
    },
  };
  return recomputeReceiptDigests(receipt);
}

function mutateGate(
  receipt: AnyRecord,
  gateId: string,
  mutate: (evidence: AnyRecord, gate: AnyRecord, receipt: AnyRecord) => void,
): AnyRecord {
  const copy = clone(receipt);
  const gate = (copy.gates as AnyRecord[]).find((item) => item.id === gateId);
  expect(gate, `missing gate ${gateId} in clean receipt`).toBeDefined();
  mutate(gate!.evidence, gate!, copy);
  // Forge every clean flag and structural digest so only semantic checking
  // of the evidence can fail closed.
  gate!.ok = true;
  gate!.failClosed = true;
  gate!.reasons = [];
  copy.ok = true;
  copy.passed = true;
  copy.reasons = [];
  copy.workDirRemoved = true;
  return recomputeReceiptDigests(copy);
}

function findReceiptVerifier(): ((receipt: unknown) => unknown) | undefined {
  const keys = Object.keys(mod).filter((key) => typeof mod[key] === "function");
  const ranked = [
    ...keys.filter(
      (key) =>
        /receipt/i.test(key) && /(verify|validate|check|audit|evaluate)/i.test(key),
    ),
    ...keys.filter(
      (key) =>
        !/receipt/i.test(key) &&
        /^(verify|validate|check|audit|evaluate)/i.test(key) &&
        /(p112|distributed|convergence)/i.test(key),
    ),
    ...keys.filter(
      (key) => /^(verify|validate|check|audit|evaluate)/i.test(key) && /p112/i.test(key),
    ),
  ];
  for (const key of ranked) {
    const fn = mod[key];
    if (typeof fn !== "function") continue;
    const constructorName = (fn as unknown as AnyRecord).constructor?.name;
    // Skip async run/verifier aliases: this test verifies receipts purely.
    if (constructorName === "AsyncFunction" && !/receipt/i.test(key)) continue;
    return fn as unknown as (receipt: unknown) => unknown;
  }
  return undefined;
}

const REASON_KEYS = [
  "reasons",
  "errors",
  "violations",
  "failures",
  "failure",
  "error",
  "reason",
  "message",
];

function collectStrings(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || value == null) return;
  if (typeof value === "string") {
    if (value.trim().length > 0) out.push(value);
    return;
  }
  if (typeof value === "number" || typeof value === "boolean") return;
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) collectStrings(item, out, depth + 1);
  }
}

function failureMessages(result: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: unknown, depth: number): void => {
    if (depth > 6 || node == null || seen.has(node)) return;
    if (typeof node !== "object") return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as AnyRecord)) {
      if (REASON_KEYS.includes(key)) {
        collectStrings(value, out);
      } else if (/reason|error|violation|failure|check|gate/i.test(key)) {
        visit(value, depth + 1);
      }
    }
  };
  visit(result, 0);
  return [...new Set(out)];
}

async function callVerifier(
  receipt: AnyRecord,
): Promise<{ ok: boolean; messages: string[]; result: unknown }> {
  const fn = findReceiptVerifier();
  expect(
    typeof fn,
    "p112-distributed-convergence must export a synchronous receipt verifier (verifyP112DistributedConvergenceReceipt)",
  ).toBe("function");
  const raw = fn!(receipt);
  const result = raw instanceof Promise ? await raw : raw;
  let ok = false;
  let messages: string[] = [];
  if (typeof result === "boolean") {
    ok = result;
  } else if (isRecord(result)) {
    ok = result.ok === true && result.passed !== false && result.valid !== false;
    messages = failureMessages(result);
  }
  return { ok, messages, result };
}

async function expectCleanPass(receipt: AnyRecord, label: string): Promise<void> {
  const { ok, messages } = await callVerifier(receipt);
  expect(ok, `${label}: verifier must accept clean receipt`).toBe(true);
  expect(messages, `${label}: clean receipt must have no failure reasons`).toEqual([]);
}

async function expectFailClosed(
  receipt: AnyRecord,
  pattern: RegExp,
  label: string,
): Promise<void> {
  const { ok, messages } = await callVerifier(receipt);
  expect(ok, `${label}: semantic violation must fail closed`).toBe(false);
  expect(
    messages.length,
    `${label}: fail-closed rejection must include explicit diagnostics`,
  ).toBeGreaterThan(0);
  expect(
    messages.join(" | "),
    `${label}: diagnostics must identify the violated invariant`,
  ).toMatch(pattern);
}

const SURVIVING_MAP_KEYS = [
  "survivingSets",
  "survivingIds",
  "survivingSetByReplica",
  "replicaSurvivingIds",
];

function setReplicaSurviving(evidence: AnyRecord, replicaId: string, ids: string[]): void {
  const digest = survivingDigest(ids);
  for (const key of SURVIVING_MAP_KEYS) {
    if (isRecord(evidence[key])) {
      evidence[key][replicaId] = [...ids];
    }
  }
  if (isRecord(evidence.survivingSetDigests)) {
    evidence.survivingSetDigests[replicaId] = digest;
  }
  if (isRecord(evidence.survivingDigests)) {
    evidence.survivingDigests[replicaId] = digest;
  }
  if (Array.isArray(evidence.perReplica)) {
    for (const entry of evidence.perReplica) {
      if (!isRecord(entry)) continue;
      if (entry.replicaId === replicaId || entry.id === replicaId) {
        entry.survivingIds = [...ids];
        entry.survivingSetDigest = digest;
        entry.survivingDigest = digest;
      }
    }
  }
  const shortKey = replicaId === "replica-a" ? "replicaA" : "replicaB";
  if (isRecord(evidence[shortKey])) {
    evidence[shortKey].survivingIds = [...ids];
    evidence[shortKey].survivingSetDigest = digest;
    evidence[shortKey].survivingDigest = digest;
  }
}

function forceCleanSurvivingFlags(evidence: AnyRecord): void {
  evidence.convergedIds = [...SURVIVING_IDS];
  evidence.survivingSetsIdentical = true;
  evidence.survivingSetDigestMatch = true;
  evidence.survivingSetConverged = true;
  evidence.staleHitCount = 0;
  evidence.plaintextLeaks = 0;
  evidence.errors = [];
}

function setFallbackTelemetry(
  evidence: AnyRecord,
  options: {
    fallbackRebuilds?: number | null;
    lastFallbackReason?: string | null;
    discards?: number;
  },
): void {
  const replay = evidence.replay as AnyRecord;
  replay.incrementalReplays = 1;
  replay.fullReloads = 1;
  replay.replayAttempts = 2;
  replay.replayRowsRead = 4;
  replay.replayRowsApplied = 3;
  replay.replayRowsRejected = 1;
  replay.discards = options.discards ?? 1;
  replay.scopes = 1;
  replay.lastAppliedSeq = 4;
  replay.lastObservedSeq = 4;
  replay.lastAppliedGeneration = "gen:p112-fallback";
  if (options.lastFallbackReason !== undefined) {
    replay.lastFallbackReason = options.lastFallbackReason;
  }
  if (options.fallbackRebuilds === null) {
    delete replay.fallbackRebuilds;
  } else if (options.fallbackRebuilds !== undefined) {
    replay.fallbackRebuilds = options.fallbackRebuilds;
  }
  if (isRecord(evidence.reload)) {
    evidence.reload.scopeId = defaultScopes().replica;
    evidence.reload.fullReloads = 1;
    evidence.reload.incrementalUpdates = 1;
    evidence.reload.pagesRead = 2;
    evidence.reload.externalEpochChanges = 0;
  }
  evidence.violations = [];
}

describe("p112-32 Wave 112 distributed convergence negative controls", () => {
  test("exports the frozen schema, four gate ids and deterministic canonical JSON", () => {
    expect(typeof mod.P112_DISTRIBUTED_CONVERGENCE_SCHEMA).toBe("string");
    expect(schema()).toBe(EXPECTED_SCHEMA);
    expect(gateIds()).toEqual(EXPECTED_GATES);
    expect(typeof mod.P112_DEFAULT_REGION).toBe("string");
    expect((mod.P112_DEFAULT_REGION as string).length).toBeGreaterThan(0);
    const scopes = defaultScopes();
    expect(scopes.replica.length).toBeGreaterThan(0);
    expect(scopes.tenantA.length).toBeGreaterThan(0);
    expect(scopes.tenantB.length).toBeGreaterThan(0);
    if (typeof mod.canonicalP112Json === "function") {
      const sample = {
        zeta: "last",
        alpha: { delta: 4, beta: "two" },
        unicode: "naïve — 数据",
      };
      const expected =
        '{"alpha":{"beta":"two","delta":4},"unicode":"naïve — 数据","zeta":"last"}';
      expect((mod.canonicalP112Json as (value: unknown) => string)(sample)).toBe(expected);
      expect(canonicalJson(sample)).toBe(expected);
    }
  });

  test("matched clean control: all four gates valid and semantic evidence clean PASSES", async () => {
    const receipt = makeCleanReceipt();
    expect(receipt.schema).toBe(EXPECTED_SCHEMA);
    expect((receipt.gates as AnyRecord[]).map((gate) => gate.id)).toEqual(EXPECTED_GATES);
    // Independent structural digest check: clean fixture is valid before semantics.
    for (const gate of receipt.gates as AnyRecord[]) {
      expect(gate.evidenceDigest).toBe(sha256Hex(canonicalJson(gate.evidence)));
      expect(receipt.evidenceDigests[gate.id]).toBe(gate.evidenceDigest);
    }
    const { receiptDigest, ...withoutDigest } = receipt;
    expect(receiptDigest).toBe(sha256Hex(canonicalJson(withoutDigest)));
    expect(sha256Hex(canonicalJson(withoutDigest))).toBe(
      receiptDigest,
    );
    await expectCleanPass(receipt, "matched clean convergence control");
  });

  test("honest non-zero fallback telemetry control: fallback occurred with non-zero fallbackRebuilds and reason PASSES", async () => {
    const receipt = mutateGate(makeCleanReceipt(), "vector_telemetry", (evidence) => {
      setFallbackTelemetry(evidence, {
        fallbackRebuilds: 1,
        lastFallbackReason: "delta_exceeds_max_rows",
        discards: 1,
      });
    });
    await expectCleanPass(receipt, "honest fallback telemetry control");
  });

  test("C1: any surviving-set divergence between replicas fails closed even with forged clean flags", async () => {
    const extraId = "ev:p112:replica:extra-on-b";
    const variants: Array<{
      label: string;
      mutate: (evidence: AnyRecord) => void;
    }> = [
      {
        label: "replica-b gains an extra surviving id",
        mutate: (evidence) => {
          setReplicaSurviving(evidence, "replica-b", [...SURVIVING_IDS, extraId]);
          forceCleanSurvivingFlags(evidence);
        },
      },
      {
        label: "replica-b loses a surviving id",
        mutate: (evidence) => {
          setReplicaSurviving(evidence, "replica-b", [SURVIVING_IDS[0]!]);
          forceCleanSurvivingFlags(evidence);
        },
      },
      {
        label: "replica-b survives only the forgotten id",
        mutate: (evidence) => {
          setReplicaSurviving(evidence, "replica-b", [TOMBSTONED_ID]);
          forceCleanSurvivingFlags(evidence);
        },
      },
      {
        label: "replica-b surviving-set digest differs while ids are forged equal",
        mutate: (evidence) => {
          setReplicaSurviving(evidence, "replica-b", [...SURVIVING_IDS]);
          if (isRecord(evidence.survivingSetDigests)) {
            evidence.survivingSetDigests["replica-b"] = sha256Hex(
              canonicalJson([...SURVIVING_IDS, extraId]),
            );
          }
          if (Array.isArray(evidence.perReplica)) {
            for (const entry of evidence.perReplica) {
              if (isRecord(entry) && (entry.replicaId === "replica-b" || entry.id === "replica-b")) {
                entry.survivingSetDigest = sha256Hex(
                  canonicalJson([...SURVIVING_IDS, extraId]),
                );
              }
            }
          }
          forceCleanSurvivingFlags(evidence);
        },
      },
    ];
    for (const { label, mutate } of variants) {
      const receipt = mutateGate(makeCleanReceipt(), "replica_sync", mutate);
      await expectFailClosed(
        receipt,
        /surviv|converg|diver|replica|mismatch|digest|set/i,
        `C1 ${label}`,
      );
    }
  });

  test("C2: any stale post-tombstone hit fails closed even when the gate and summary are forged clean", async () => {
    const variants: Array<{
      label: string;
      mutate: (evidence: AnyRecord) => void;
    }> = [
      {
        label: "deleted fixture observed present on replica B",
        mutate: (evidence) => {
          for (const check of evidence.checks as AnyRecord[]) {
            if (check.target === "engine:B" && check.fixtureKey === "deleted-beacon") {
              check.observed = "present";
              check.observedIds = [TOMBSTONED_ID];
              check.passed = true;
            }
          }
          evidence.staleHitCount = 0;
          evidence.forbiddenHitCount = 0;
        },
      },
      {
        label: "staleHitCount reports one stale hit",
        mutate: (evidence) => {
          evidence.staleHitCount = 1;
          evidence.staleHits = [
            {
              target: "engine:B",
              fixtureKey: "deleted-beacon",
              id: TOMBSTONED_ID,
            },
          ];
        },
      },
      {
        label: "deleted check carries tombstoned id despite observed='deleted'",
        mutate: (evidence) => {
          for (const check of evidence.checks as AnyRecord[]) {
            if (check.fixtureKey === "deleted-beacon" && check.expected === "deleted") {
              check.observedIds = [TOMBSTONED_ID];
              check.passed = true;
            }
          }
          evidence.staleHitCount = 0;
        },
      },
      {
        label: "forbiddenHitCount reports a post-tombstone forbidden hit",
        mutate: (evidence) => {
          evidence.forbiddenHitCount = 1;
          evidence.forbiddenHits = [
            {
              target: "engine:A",
              fixtureKey: "deleted-beacon",
              id: TOMBSTONED_ID,
            },
          ];
        },
      },
    ];
    for (const { label, mutate } of variants) {
      const receipt = mutateGate(makeCleanReceipt(), "reader_freshness", mutate);
      await expectFailClosed(
        receipt,
        /stale|tombstone|forgotten|reader|fresh|deleted|hit|forbidden/i,
        `C2 ${label}`,
      );
    }
  });

  test("C3: any cross-tenant hub or reader leak fails closed even when summary flags are forged clean", async () => {
    const hubVariants: Array<{
      label: string;
      mutate: (evidence: AnyRecord) => void;
    }> = [
      {
        label: "hub crossTenantLeakHits reports one leak",
        mutate: (evidence) => {
          evidence.crossTenantLeakHits = 1;
          evidence.crossTenantDenied = true;
        },
      },
      {
        label: "hub cross-tenant status contains 200 while denied flag is forged true",
        mutate: (evidence) => {
          evidence.crossTenantStatuses = [403, 200];
          evidence.crossTenantDenied = true;
          evidence.crossTenantLeakHits = 0;
        },
      },
      {
        label: "hub leak list contains tenant-alpha content under tenant-beta access",
        mutate: (evidence) => {
          evidence.crossTenantLeaks = 1;
          evidence.leaks = [
            {
              tenant: "tenant-beta",
              foreignScope: defaultScopes().tenantA,
              foreignId: ALPHA_SECRET_ID,
            },
          ];
          evidence.leakedIds = [ALPHA_SECRET_ID, BETA_SECRET_ID];
          evidence.crossTenantLeakHits = 0;
        },
      },
    ];
    for (const { label, mutate } of hubVariants) {
      const receipt = mutateGate(makeCleanReceipt(), "hub_multi_tenant", mutate);
      await expectFailClosed(
        receipt,
        /cross.?tenant|leak|hub|forbidden|tenant/i,
        `C3 ${label}`,
      );
    }

    const freshnessReceipt = mutateGate(
      makeCleanReceipt(),
      "reader_freshness",
      (evidence) => {
        for (const check of evidence.checks as AnyRecord[]) {
          if (check.target === "hub:tenantB" && check.fixtureKey === "cross-tenant-alpha") {
            check.observed = "present";
            check.observedIds = [ALPHA_SECRET_ID];
            check.passed = true;
          }
        }
        evidence.crossTenantLeakCount = 1;
        evidence.crossTenantLeaks = [
          {
            target: "hub:tenantB",
            id: ALPHA_SECRET_ID,
            content: "tenant-alpha secret token",
          },
        ];
      },
    );
    await expectFailClosed(
      freshnessReceipt,
      /cross.?tenant|leak|forbidden|tenant|fresh|observed/i,
      "C3 reader freshness cross-tenant leak",
    );
  });

  test("C4: missing, zero or unexplained fallback telemetry after fallback occurrence fails closed", async () => {
    const variants: Array<{
      label: string;
      options: {
        fallbackRebuilds?: number | null;
        lastFallbackReason?: string | null;
        discards?: number;
      };
    }> = [
      {
        label: "fallback recorded via reason/discards but fallbackRebuilds is zero",
        options: {
          fallbackRebuilds: 0,
          lastFallbackReason: "delta_exceeds_max_rows",
          discards: 1,
        },
      },
      {
        label: "fallback recorded via reason/discards but fallbackRebuilds key is missing",
        options: {
          fallbackRebuilds: null,
          lastFallbackReason: "gap_pruned",
          discards: 1,
        },
      },
      {
        label: "discards occurred without fallbackRebuilds and without a fallback reason",
        options: {
          fallbackRebuilds: 0,
          lastFallbackReason: null,
          discards: 1,
        },
      },
      {
        label: "full reload fallback occurred while fallbackRebuilds stays missing",
        options: {
          fallbackRebuilds: null,
          lastFallbackReason: "initial_load",
          discards: 1,
        },
      },
    ];
    for (const { label, options } of variants) {
      const receipt = mutateGate(makeCleanReceipt(), "vector_telemetry", (evidence) => {
        setFallbackTelemetry(evidence, options);
      });
      await expectFailClosed(
        receipt,
        /fallback|rebuild|telemetry|discard|reason|replay|missing|zero/i,
        `C4 ${label}`,
      );
    }
  });
});

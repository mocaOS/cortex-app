/**
 * Wave 32 Slice 32F-5 — accountable TTL & pinning parity.
 *
 * Notion Lore / Letta / Cloudflare all pair a declared record lifetime with an
 * absolute "pinned" escape hatch. These tests pin the Cortex version of that
 * primitive (`pruneExpiredRecords`) against the two invariants it must respect:
 *
 * - **OB-02:** every mutation goes through `CortexEngine` — evidence expires via
 *   `supersedeEvidence()` (audited, no tombstone, re-ingestible) or `forget()`
 *   when `hardForget` is set; beliefs expire via `forget("ttl_expired")`.
 * - **OB-09:** the default evidence path writes *no* value tombstone, so the
 *   same phrase can be ingested again; `hardForget: true` bans it permanently.
 *
 * Plus the pin exemption: `metadata.pin` / `metadata.pinned` skips a record even
 * when every expiry rule fires, and `dryRun` reports the exact decision set
 * with zero mutations.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  CortexError,
  generateKeypair,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "../src/index.ts";
import {
  isRecordPinned,
  pruneExpiredRecords,
  resolveExpiryTimestamp,
  type PruneExpiredReport,
} from "../src/ttl-prune.ts";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const SCOPE = "scope:w32f-ttl-prune";

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(scopeId = SCOPE): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  const human = generateKeypair("human:w32f-ttl", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "ttl prune", kind: "team" }, human);
  return { engine, human, scopeId: scope.id };
}

/**
 * A fixture whose clock can move backwards, so a `kind: "task"` belief (which
 * takes its `recordedAt` from the engine clock) can be aged while a sibling
 * task stays fresh in the same scope.
 */
function setupTimed(scopeId = SCOPE): Fixture & { setClock: (value: number) => void } {
  let clock = NOW;
  const engine = new CortexEngine({ now: () => clock });
  const human = generateKeypair("human:w32f-ttl-timed", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "ttl prune timed", kind: "team" }, human);
  return { engine, human, scopeId: scope.id, setClock: (value: number) => (clock = value) };
}

function auditCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE scope_id = ?")
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

function auditTypeCount(engine: CortexEngine, scopeId: string, entryType: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE scope_id = ? AND entry_type = ?")
    .get<{ n: number }>(scopeId, entryType);
  return Number(row?.n ?? 0);
}

function tombstoneCount(engine: CortexEngine, scopeId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?")
    .get<{ n: number }>(scopeId);
  return Number(row?.n ?? 0);
}

/** Value tombstones that target one record id (an OB-09 ban for that record). */
function tombstonesForTarget(engine: CortexEngine, scopeId: string, targetId: string): number {
  const row = engine.db
    .prepare("SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ? AND target_id = ?")
    .get<{ n: number }>(scopeId, targetId);
  return Number(row?.n ?? 0);
}

function activeEvidenceIds(engine: CortexEngine, scopeId: string): string[] {
  return engine.listEvidence(scopeId).map((record: EvidenceRecord) => record.id);
}

function activeBeliefIds(engine: CortexEngine, scopeId: string): string[] {
  return engine.listBeliefs(scopeId).map((belief: BeliefRecord) => belief.id);
}

/** Record one evidence row with an explicit age / lifetime. */
async function record(
  fixture: Fixture,
  input: {
    content: string;
    metadata?: Record<string, unknown>;
    recordedAt?: number;
    sourceUri?: string;
  },
): Promise<EvidenceRecord> {
  return fixture.engine.recordEvidence(
    {
      scopeId: fixture.scopeId,
      content: input.content,
      ...(input.sourceUri ? { sourceUri: input.sourceUri } : {}),
      ...(input.recordedAt !== undefined ? { recordedAt: input.recordedAt } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
    fixture.human,
  );
}

/** Assert a belief derived from one parent evidence row (unique claim key). */
async function believe(
  fixture: Fixture,
  input: {
    parent: string;
    claimKey: string;
    content: string;
    kind?: BeliefRecord["kind"];
    invalidAt?: number;
    metadata?: Record<string, unknown>;
  },
): Promise<BeliefRecord> {
  return fixture.engine.assertBelief(
    {
      scopeId: fixture.scopeId,
      kind: input.kind ?? "fact",
      claimKey: input.claimKey,
      content: input.content,
      derivedFrom: [input.parent],
      ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
    fixture.human,
  );
}

function expectCounts(report: PruneExpiredReport, expected: Partial<PruneExpiredReport>): void {
  for (const [key, value] of Object.entries(expected)) {
    expect({ key, value: report[key as keyof PruneExpiredReport] }).toEqual({ key, value });
  }
}

// ---------------------------------------------------------------------------
// 1. The pure helpers: pin detection and the earliest declared expiry
// ---------------------------------------------------------------------------

describe("resolveExpiryTimestamp / isRecordPinned", () => {
  test("declared lifetimes resolve to the earliest applicable instant", () => {
    expect(resolveExpiryTimestamp(NOW, { staleAfter: NOW + 5_000 })).toBe(NOW + 5_000);
    expect(resolveExpiryTimestamp(NOW, { staleAfter: new Date(NOW + 9_000).toISOString() })).toBe(
      NOW + 9_000,
    );
    expect(resolveExpiryTimestamp(NOW, { ttlMs: 2_000 })).toBe(NOW + 2_000);
    expect(resolveExpiryTimestamp(NOW, undefined, NOW + 7_000)).toBe(NOW + 7_000);
    // The earliest source wins: an explicit expiredAt cannot extend a TTL.
    expect(
      resolveExpiryTimestamp(NOW, { staleAfter: NOW + 8_000, ttlMs: 1_000 }, NOW + 3_000),
    ).toBe(NOW + 1_000);
  });

  test("no lifetime, malformed ISO, zero/negative TTL and junk types declare nothing", () => {
    expect(resolveExpiryTimestamp(NOW, undefined)).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, {})).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, { staleAfter: "not a date" })).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, { ttlMs: 0 })).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, { ttlMs: -5_000 })).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, { ttlMs: "soon" })).toBeUndefined();
    expect(resolveExpiryTimestamp(NOW, { staleAfter: true })).toBeUndefined();
  });

  test("only boolean-true pin flags exempt a record", () => {
    expect(isRecordPinned(undefined)).toBe(false);
    expect(isRecordPinned({})).toBe(false);
    expect(isRecordPinned({ pin: true })).toBe(true);
    expect(isRecordPinned({ pinned: true })).toBe(true);
    expect(isRecordPinned({ pin: "true" })).toBe(false);
    expect(isRecordPinned({ pin: false })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. Dry run: exact decision set, zero mutations
// ---------------------------------------------------------------------------

describe("dry-run prune", () => {
  test("reports the exact expired ids and mutates nothing", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const staleEpoch = await record(fixture, {
      content: "Snapshot A: the vendor SLA review is due next Friday.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const staleIso = await record(fixture, {
      content: "Snapshot B: the staging cluster runs three replicas.",
      metadata: { staleAfter: new Date(NOW - MINUTE).toISOString() },
    });
    const staleTtl = await record(fixture, {
      content: "Snapshot C: the incident channel is #ops-oncall.",
      metadata: { ttlMs: 7 * DAY },
      recordedAt: NOW - 10 * DAY,
    });
    const fresh = await record(fixture, {
      content: "Snapshot D: the payments vendor SLA is 99.9%.",
      metadata: { ttlMs: 7 * DAY },
      recordedAt: NOW - DAY,
    });
    const pinned = await record(fixture, {
      content: "Snapshot E: the release freeze starts on the 20th.",
      metadata: { staleAfter: NOW - MINUTE, pin: true },
    });
    const pinnedAlias = await record(fixture, {
      content: "Snapshot F: the on-call rotation is weekly.",
      metadata: { staleAfter: NOW - MINUTE, pinned: true },
    });

    const staleBelief = await believe(fixture, {
      parent: fresh.id,
      claimKey: "ops.review#owner",
      content: "The vendor review is owned by platform.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const freshBelief = await believe(fixture, {
      parent: fresh.id,
      claimKey: "ops.cluster#replicas",
      content: "The staging cluster has three replicas.",
    });

    const beforeAudit = auditCount(engine, scopeId);
    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW, dryRun: true });

    expect(report.dryRun).toBe(true);
    expect(report.now).toBe(NOW);
    expect(report.expiredEvidenceIds).toEqual([staleEpoch.id, staleIso.id, staleTtl.id]);
    expect(report.expiredBeliefIds).toEqual([staleBelief.id]);
    expectCounts(report, {
      scannedEvidence: 6,
      scannedBeliefs: 2,
      pinnedSkipped: 2,
      prunedEvidenceCount: 0,
      prunedBeliefCount: 0,
    });

    // Nothing moved: every evidence row is still active, the belief still stands,
    // and no audit entry / tombstone was written.
    expect(activeEvidenceIds(engine, scopeId)).toEqual([
      staleEpoch.id,
      staleIso.id,
      staleTtl.id,
      fresh.id,
      pinned.id,
      pinnedAlias.id,
    ]);
    expect(activeBeliefIds(engine, scopeId)).toEqual([staleBelief.id, freshBelief.id]);
    expect(auditCount(engine, scopeId)).toBe(beforeAudit);
    expect(tombstoneCount(engine, scopeId)).toBe(0);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. Real prune: every declared lifetime, pins honoured, fresh kept
// ---------------------------------------------------------------------------

describe("real prune", () => {
  test("expires staleAfter (epoch + ISO), ttlMs and opted-in invalidAt; keeps fresh and pinned", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const staleEpoch = await record(fixture, {
      content: "Quarterly plan snapshot: hiring freeze after March.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const staleIso = await record(fixture, {
      content: "Deployment snapshot: v1.4.2 shipped on Tuesday.",
      metadata: { staleAfter: new Date(NOW - DAY).toISOString() },
    });
    const staleTtl = await record(fixture, {
      content: "Token snapshot: rotate the staging zzqtoken before Friday.",
      metadata: { ttlMs: 30 * MINUTE },
      recordedAt: NOW - 2 * DAY,
    });
    const freshTtl = await record(fixture, {
      content: "Current token snapshot: rotate the production token in May.",
      metadata: { ttlMs: 7 * DAY },
      recordedAt: NOW - DAY,
    });
    const freshPlain = await record(fixture, {
      content: "Evergreen fact: the company was founded in 2019.",
    });
    const pinned = await record(fixture, {
      content: "Pinned snapshot: the board deck template lives in Drive.",
      metadata: { staleAfter: NOW - MINUTE, pin: true },
    });

    const staleBelief = await believe(fixture, {
      parent: freshPlain.id,
      claimKey: "plan.hiring#state",
      content: "Hiring is frozen after March.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const invalidBelief = await believe(fixture, {
      parent: freshPlain.id,
      claimKey: "deploy.version#current",
      content: "The current deployment version is v1.4.2.",
      invalidAt: NOW - MINUTE,
      metadata: { autoExpireOnInvalidAt: true },
    });
    const noAutoExpire = await believe(fixture, {
      parent: freshPlain.id,
      claimKey: "history.version#shipped",
      content: "Version v1.0.0 shipped in 2019.",
      invalidAt: NOW - MINUTE,
    });
    const pinnedBelief = await believe(fixture, {
      parent: freshPlain.id,
      claimKey: "board.template#location",
      content: "The board deck template lives in Drive.",
      metadata: { staleAfter: NOW - MINUTE, pin: true },
    });

    const beforeSupersede = auditTypeCount(engine, scopeId, "evidence.supersede");
    const beforeForget = auditTypeCount(engine, scopeId, "forget");

    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW });

    expect(report.dryRun).toBe(false);
    expect(report.expiredEvidenceIds).toEqual([staleEpoch.id, staleIso.id, staleTtl.id]);
    expect(report.expiredBeliefIds).toEqual([staleBelief.id, invalidBelief.id]);
    expectCounts(report, {
      scannedEvidence: 6,
      scannedBeliefs: 4,
      pinnedSkipped: 2,
      prunedEvidenceCount: 3,
      prunedBeliefCount: 2,
    });

    // Evidence: the three expired rows are retracted (OB-02 supersede path).
    expect(activeEvidenceIds(engine, scopeId)).toEqual([freshTtl.id, freshPlain.id, pinned.id]);
    const allEvidence = engine.listEvidence(scopeId, true);
    for (const id of [staleEpoch.id, staleIso.id, staleTtl.id]) {
      const row = allEvidence.find((record) => record.id === id);
      expect(row?.status).toBe("retracted");
      // A clean expiry is not a ban: no value tombstone targets the row.
      expect(tombstonesForTarget(engine, scopeId, id)).toBe(0);
    }

    // Beliefs: expired claims are forgotten, everything else stands.
    expect(activeBeliefIds(engine, scopeId)).toEqual([
      noAutoExpire.id,
      pinnedBelief.id,
    ]);
    expect(engine.getBelief(staleBelief.id)?.standing).toBe("retracted");
    expect(engine.getBelief(invalidBelief.id)?.standing).toBe("retracted");
    expect(engine.getBelief(noAutoExpire.id)?.standing).not.toBe("retracted");
    expect(engine.getBelief(pinnedBelief.id)?.standing).not.toBe("retracted");

    // One audited supersede per expired evidence row, one signed forget per
    // expired belief — and a chain that still verifies end to end.
    expect(auditTypeCount(engine, scopeId, "evidence.supersede")).toBe(beforeSupersede + 3);
    expect(auditTypeCount(engine, scopeId, "forget")).toBe(beforeForget + 2);
    const chain = engine.verifyAuditChain();
    expect(chain.ok).toBe(true);
    expect(chain.failures).toEqual([]);

    // Documented consequence of the OB-09 path for beliefs: `forget` tombstones
    // the claim key + content, so the *same* claim + value cannot come back.
    let blocked: unknown;
    try {
      await believe(fixture, {
        parent: freshPlain.id,
        claimKey: "plan.hiring#state",
        content: "Hiring is frozen after March.",
      });
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(CortexError);
    expect((blocked as CortexError).code).toBe("tombstone_blocked");
  });

  test("a second sweep is a no-op and keeps the chain intact", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const stale = await record(fixture, {
      content: "Stale snapshot: the offsite is booked for Q3.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const fresh = await record(fixture, { content: "Fresh snapshot: the offsite venue is booked." });
    const staleBelief = await believe(fixture, {
      parent: fresh.id,
      claimKey: "offsite.date#quarter",
      content: "The offsite is in Q3.",
      metadata: { staleAfter: NOW - MINUTE },
    });

    const first = pruneExpiredRecords(engine, human, { scopeId, now: NOW });
    expect(first.prunedEvidenceCount).toBe(1);
    expect(first.prunedBeliefCount).toBe(1);
    expect(first.expiredEvidenceIds).toEqual([stale.id]);
    expect(first.expiredBeliefIds).toEqual([staleBelief.id]);

    const auditAfterFirst = auditCount(engine, scopeId);
    const second = pruneExpiredRecords(engine, human, { scopeId, now: NOW });
    expect(second.expiredEvidenceIds).toEqual([]);
    expect(second.expiredBeliefIds).toEqual([]);
    expectCounts(second, {
      scannedEvidence: 1,
      scannedBeliefs: 0,
      pinnedSkipped: 0,
      prunedEvidenceCount: 0,
      prunedBeliefCount: 0,
    });
    expect(auditCount(engine, scopeId)).toBe(auditAfterFirst);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Ephemeral `task` beliefs and their caller-supplied TTL
// ---------------------------------------------------------------------------

describe("taskTtlMs", () => {
  test("ages out ephemeral tasks only, keeping fresh tasks, facts and pins", async () => {
    const fixture = setupTimed();
    const { engine, human, scopeId, setClock } = fixture;
    const parent = await record(fixture, {
      content: "Standup notes: rotate the staging credentials before Friday.",
    });

    // Two days ago: an ephemeral task that outlived its usefulness, and a task
    // that is just as old but pinned — so the pin exemption truly bites.
    setClock(NOW - 2 * DAY);
    const agedTask = await believe(fixture, {
      parent: parent.id,
      kind: "task",
      claimKey: "task.rotate-credentials#status",
      content: "Rotate the staging credentials before Friday.",
    });
    const pinnedTask = await believe(fixture, {
      parent: parent.id,
      kind: "task",
      claimKey: "task.keep-forever#status",
      content: "Keep the migration checklist pinned.",
      metadata: { pin: true },
    });

    // Today: a fresh task and an evergreen fact.
    setClock(NOW);
    const freshTask = await believe(fixture, {
      parent: parent.id,
      kind: "task",
      claimKey: "task.review-pr#status",
      content: "Review the recall PR before Friday.",
    });
    const fact = await believe(fixture, {
      parent: parent.id,
      claimKey: "creds.rotation#policy",
      content: "Staging credentials rotate every Friday.",
    });

    // Sweep at NOW with a one-day task TTL: only the two-day-old unpinned task
    // expires; the equally old pinned task is the skip the counter reports.
    const report = pruneExpiredRecords(engine, human, {
      scopeId,
      now: NOW,
      taskTtlMs: DAY,
    });
    expect(report.expiredBeliefIds).toEqual([agedTask.id]);
    expectCounts(report, {
      scannedBeliefs: 4,
      pinnedSkipped: 1,
      prunedBeliefCount: 1,
      prunedEvidenceCount: 0,
    });
    expect(engine.getBelief(agedTask.id)?.standing).toBe("retracted");
    expect(activeBeliefIds(engine, scopeId)).toEqual([pinnedTask.id, freshTask.id, fact.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("a task without a taskTtlMs and no declared lifetime is never swept", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const parent = await record(fixture, { content: "Backlog note: ship the TTL sweep." });
    const task = await believe(fixture, {
      parent: parent.id,
      kind: "task",
      claimKey: "task.ship#status",
      content: "Ship the TTL sweep.",
    });

    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW + 365 * DAY });
    expect(report.expiredBeliefIds).toEqual([]);
    expect(report.expiredEvidenceIds).toEqual([]);
    expect(engine.getBelief(task.id)?.standing).not.toBe("retracted");
  });
});

// ---------------------------------------------------------------------------
// 5. Default expiry is re-ingestible; `hardForget` is an OB-09 ban
// ---------------------------------------------------------------------------

describe("supersede vs hardForget", () => {
  test("default evidence expiry lets the same phrase be ingested again", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const content = "Snapshot: the payments vendor SLA review is pending.";

    const stale = await record(fixture, {
      content,
      sourceUri: "doc://vendor/v1",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW });
    expect(report.prunedEvidenceCount).toBe(1);
    expect(tombstoneCount(engine, scopeId)).toBe(0);
    expect(engine.getEvidence(stale.id)?.status).toBe("retracted");

    // A later revision carries the exact same phrase and is accepted: a clean
    // expiry never bans the value (contrast with `forget()`).
    const reingested = await record(fixture, { content, sourceUri: "doc://vendor/v2" });
    expect(reingested.id).not.toBe(stale.id);
    expect(reingested.status).toBe("active");
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("hardForget retracts through forget() and bans the value permanently", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const content = "Retention snapshot: the retention deadline for this value has passed.";

    const stale = await record(fixture, {
      content,
      sourceUri: "doc://retention/v1",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const report = pruneExpiredRecords(engine, human, {
      scopeId,
      now: NOW,
      hardForget: true,
    });
    expect(report.prunedEvidenceCount).toBe(1);
    expect(report.expiredEvidenceIds).toEqual([stale.id]);
    expect(tombstoneCount(engine, scopeId)).toBeGreaterThan(0);
    expect(engine.getEvidence(stale.id)?.status).toBe("retracted");

    let blocked: unknown;
    try {
      await record(fixture, { content, sourceUri: "doc://retention/v2" });
    } catch (error) {
      blocked = error;
    }
    expect(blocked).toBeInstanceOf(CortexError);
    expect((blocked as CortexError).code).toBe("tombstone_blocked");
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 6. `limit` bounds one sweep, evidence first
// ---------------------------------------------------------------------------

describe("limit", () => {
  test("caps the sweep at the given number of records, evidence before beliefs", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const first = await record(fixture, {
      content: "Stale one: the vendor review is pending.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const second = await record(fixture, {
      content: "Stale two: the staging cluster is degraded.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const third = await record(fixture, {
      content: "Stale three: the incident channel moved.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const fresh = await record(fixture, { content: "Fresh: the vendor review owner is platform." });
    const staleBelief = await believe(fixture, {
      parent: fresh.id,
      claimKey: "vendor.review#state",
      content: "The vendor review is pending.",
      metadata: { staleAfter: NOW - MINUTE },
    });

    const dry = pruneExpiredRecords(engine, human, { scopeId, now: NOW, dryRun: true, limit: 2 });
    expect(dry.expiredEvidenceIds).toEqual([first.id, second.id]);
    expect(dry.expiredBeliefIds).toEqual([]);
    expectCounts(dry, { prunedEvidenceCount: 0, prunedBeliefCount: 0, scannedEvidence: 4 });

    const bounded = pruneExpiredRecords(engine, human, { scopeId, now: NOW, limit: 2 });
    expect(bounded.expiredEvidenceIds).toEqual([first.id, second.id]);
    expect(bounded.expiredBeliefIds).toEqual([]);
    expectCounts(bounded, { prunedEvidenceCount: 2, prunedBeliefCount: 0 });
    expect(activeEvidenceIds(engine, scopeId)).toEqual([third.id, fresh.id]);
    // The cap left the expired belief (and the third stale row) for the next run.
    expect(activeBeliefIds(engine, scopeId)).toEqual([staleBelief.id]);

    // The next sweep picks up what the cap left behind.
    const next = pruneExpiredRecords(engine, human, { scopeId, now: NOW, limit: 2 });
    expect(next.expiredEvidenceIds).toEqual([third.id]);
    expect(next.expiredBeliefIds).toEqual([staleBelief.id]);
    expectCounts(next, { prunedEvidenceCount: 1, prunedBeliefCount: 1 });
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. Scope isolation and argument validation
// ---------------------------------------------------------------------------

describe("scope isolation and validation", () => {
  test("only the requested scope is swept", async () => {
    const fixture = setup();
    const other = setup("scope:w32f-ttl-prune-other");
    try {
      const mine = await record(fixture, {
        content: "Scope A snapshot: the SLA review is pending.",
        metadata: { staleAfter: NOW - MINUTE },
      });
      const theirs = await record(other, {
        content: "Scope B snapshot: the SLA review is pending too.",
        metadata: { staleAfter: NOW - MINUTE },
      });

      const report = pruneExpiredRecords(fixture.engine, fixture.human, {
        scopeId: fixture.scopeId,
        now: NOW,
      });
      expect(report.expiredEvidenceIds).toEqual([mine.id]);
      expect(fixture.engine.getEvidence(mine.id)?.status).toBe("retracted");
      // The other scope's identical-looking snapshot is untouched: a sweep only
      // ever reads and mutates the scope it was asked about.
      expect(fixture.engine.listEvidence(fixture.scopeId, true).map((row) => row.id)).not.toContain(
        theirs.id,
      );
      expect(other.engine.getEvidence(theirs.id)?.status).toBe("active");
    } finally {
      other.engine.close();
    }
  });

  test("an empty scope id and a non-finite clock are rejected loudly", () => {
    const fixture = setup();
    try {
      expect(() =>
        pruneExpiredRecords(fixture.engine, fixture.human, { scopeId: "  " }),
      ).toThrow(/prune\.no_scope/u);
      expect(() =>
        pruneExpiredRecords(fixture.engine, fixture.human, {
          scopeId: fixture.scopeId,
          now: Number.NaN,
        }),
      ).toThrow(/prune\.invalid_now/u);
    } finally {
      fixture.engine.close();
    }
  });

  test("an unknown scope id throws scope.not_found instead of reporting all zeros", () => {
    const fixture = setup();
    try {
      let error: unknown;
      try {
        pruneExpiredRecords(fixture.engine, fixture.human, {
          scopeId: "scope:typo-does-not-exist",
          now: NOW,
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CortexError);
      expect((error as CortexError).code).toBe("scope.not_found");
    } finally {
      fixture.engine.close();
    }
  });

  test("a real mutation failure (unregistered signer) is re-thrown, not swallowed", async () => {
    const fixture = setup();
    try {
      const stale = await record(fixture, {
        content: "Stale snapshot: the vendor review is pending.",
        metadata: { staleAfter: NOW - MINUTE },
      });
      const stranger = generateKeypair("human:w32f-stranger", "human");

      let error: unknown;
      try {
        pruneExpiredRecords(fixture.engine, stranger, { scopeId: fixture.scopeId, now: NOW });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(CortexError);
      expect((error as CortexError).code).toBe("principal.not_registered");
      // The failed sweep left the row untouched: nothing was half-pruned.
      expect(fixture.engine.getEvidence(stale.id)?.status).toBe("active");
      expect(fixture.engine.verifyAuditChain().ok).toBe(true);
    } finally {
      fixture.engine.close();
    }
  });
});

// ---------------------------------------------------------------------------
// 8. A pinned belief protects the evidence it derives from
// ---------------------------------------------------------------------------

describe("pinned-belief protection", () => {
  test("expired evidence backing a pinned belief keeps both records active", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const parent = await record(fixture, {
      content: "Pinned snapshot: the board deck template lives in Drive.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const pinnedChild = await believe(fixture, {
      parent: parent.id,
      claimKey: "board.template#location",
      content: "The board deck template lives in Drive.",
      metadata: { pin: true },
    });
    // A second expired row with no pinned dependent proves the sweep still works.
    const unprotected = await record(fixture, {
      content: "Unpinned snapshot: the vendor review is pending.",
      metadata: { staleAfter: NOW - MINUTE },
    });

    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW });

    // The evidence the pinned belief needs was skipped (and reported as such),
    // so the TMS cascade had nothing to withdraw.
    expect(report.expiredEvidenceIds).toEqual([unprotected.id]);
    expectCounts(report, { pinnedSkipped: 1, prunedEvidenceCount: 1, prunedBeliefCount: 0 });
    expect(engine.getEvidence(parent.id)?.status).toBe("active");
    expect(engine.getEvidence(unprotected.id)?.status).toBe("retracted");
    expect(engine.getBelief(pinnedChild.id)?.standing).not.toBe("retracted");
    expect(activeBeliefIds(engine, scopeId)).toEqual([pinnedChild.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("protection is transitive through an intermediate belief", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const root = await record(fixture, {
      content: "Root snapshot: the SLA review is owned by platform.",
      metadata: { staleAfter: NOW - MINUTE },
    });
    const intermediate = await believe(fixture, {
      parent: root.id,
      claimKey: "sla.review#owner",
      content: "The SLA review is owned by platform.",
    });
    const pinnedLeaf = await believe(fixture, {
      parent: intermediate.id,
      claimKey: "sla.review#summary",
      content: "Platform owns the SLA review this quarter.",
      metadata: { pinned: true },
    });

    const report = pruneExpiredRecords(engine, human, { scopeId, now: NOW });

    // Expiring `root` would have cascaded `intermediate` → `pinnedLeaf`; the
    // transitive guard keeps the whole chain.
    expect(report.expiredEvidenceIds).toEqual([]);
    expectCounts(report, { pinnedSkipped: 1, prunedEvidenceCount: 0, prunedBeliefCount: 0 });
    expect(engine.getEvidence(root.id)?.status).toBe("active");
    expect(activeBeliefIds(engine, scopeId)).toEqual([intermediate.id, pinnedLeaf.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 9. `pinnedSkipped` counts only records the rules *would* have expired
// ---------------------------------------------------------------------------

describe("pinnedSkipped accuracy", () => {
  test("a pinned record with no declared lifetime is not a skip", async () => {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;

    const pinnedEvidence = await record(fixture, {
      content: "Evergreen pinned snapshot: the company was founded in 2019.",
      metadata: { pin: true },
    });
    const pinnedBelief = await believe(fixture, {
      parent: pinnedEvidence.id,
      claimKey: "company.founded#year",
      content: "The company was founded in 2019.",
      metadata: { pinned: true },
    });

    const report = pruneExpiredRecords(engine, human, {
      scopeId,
      now: NOW + 365 * DAY,
      taskTtlMs: DAY,
    });
    expectCounts(report, {
      scannedEvidence: 1,
      scannedBeliefs: 1,
      pinnedSkipped: 0,
      prunedEvidenceCount: 0,
      prunedBeliefCount: 0,
    });
    expect(engine.getEvidence(pinnedEvidence.id)?.status).toBe("active");
    expect(activeBeliefIds(engine, scopeId)).toEqual([pinnedBelief.id]);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

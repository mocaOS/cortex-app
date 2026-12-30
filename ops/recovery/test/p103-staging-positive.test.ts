/**
 * p103-18 — Lane 2 Staging positive control.
 *
 * Independent consumer fixture: seed generation-0001, take a hot backup, apply
 * later deletion and grant mutations to the current ledger, restore into the
 * private sibling generation-0002, verify manifest + signed history + ledger
 * reconciliation + rebuild + stale-lease drop, atomically switch CURRENT, then
 * reopen the switched database in a fresh engine and assert the exact
 * surviving/withheld identity sets and clean leases/WAL.
 */

import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  normalizeValueKey,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { createBackup, readBackupManifest } from "../src/backup.ts";
import { restoreBackup } from "../src/restore.ts";

const ACTIVE_GENERATION = "gen-0001";
const STAGED_GENERATION = "gen-0002";

const SURVIVING_SUPPORT =
  "Atlas maintenance window is Monday 09:00 UTC for change CHG-1042.";
const SURVIVING_APPROVAL =
  "The approving role for change CHG-1042 is operations-lead.";
const LATER_DELETED =
  "Legacy vault code 77-QX belongs to nobody now and must never return.";
const WITHHELD_BY_VALUE = "Ephemeral discount code 44-ZZ expired.";
const WITHHELD_BY_VALUE_VARIANT = "  EPHEMERAL discount-code   44-zz   expired! ";
const PRE_EXISTING_SHREDDED =
  "Medical note: the patient is allergic to penicillin and shellfish.";

interface PrincipalFile extends PrincipalKeypair {
  createdAt: number;
}

interface LedgerTombstone {
  valueHash: string;
  targetId: string | null;
  reason: string;
}

interface LedgerGrant {
  principal: string;
  grantedAt: number;
  revokedAt: number | null;
}

interface CurrentLedger {
  tombstones: LedgerTombstone[];
  grants: LedgerGrant[];
  auditHead: string;
}

function writePrincipals(dir: string): {
  human: PrincipalKeypair;
  curator: PrincipalKeypair;
  agent: PrincipalKeypair;
} {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const human = generateKeypair("human:p103-staging-positive", "human");
  const curator = generateKeypair("human:p103-staging-curator", "curator");
  const agent = generateKeypair("agent:p103-staging-positive", "agent");
  const files: Array<[string, PrincipalKeypair]> = [
    ["identity.json", human],
    ["curator.json", curator],
  ];
  for (const [name, principal] of files) {
    const record: PrincipalFile = { ...principal, createdAt: 1_700_000_000_000 };
    const path = join(dir, name);
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { human, curator, agent };
}

function generationDir(storeRoot: string, name: string): string {
  return join(storeRoot, "generations", name);
}

function writeCurrentPointer(storeRoot: string, name: string): void {
  const pointer = join(storeRoot, "CURRENT");
  const temp = join(storeRoot, `.CURRENT.${process.pid}.${Date.now()}.tmp`);
  writeFileSync(temp, `${name}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, pointer);
}

function readCurrentPointer(storeRoot: string): string {
  return readFileSync(join(storeRoot, "CURRENT"), "utf8").trim();
}

function expectCleanSidecars(dir: string): void {
  const wal = join(dir, "cortex.db-wal");
  const shm = join(dir, "cortex.db-shm");
  const journal = join(dir, "cortex.db-journal");
  expect(!existsSync(wal) || statSync(wal).size === 0).toBe(true);
  expect(!existsSync(shm) || statSync(shm).size === 0).toBe(true);
  expect(existsSync(journal)).toBe(false);
}

function captureCurrentLedger(engine: CortexEngine, scopeId: string): CurrentLedger {
  const tombstones = engine.db
    .prepare(
      "SELECT id, scope_id, value_hash, target_id, reason FROM tombstones WHERE scope_id = ? ORDER BY seq",
    )
    .all<{
      id: string;
      scope_id: string;
      value_hash: string;
      target_id: string | null;
      reason: string;
    }>(scopeId)
    .map((row) => ({
      valueHash: row.value_hash,
      targetId: row.target_id,
      reason: row.reason,
    }));
  const grants = engine.db
    .prepare(
      "SELECT principal, granted_at, revoked_at FROM continuity_grants WHERE scope_id = ? ORDER BY principal",
    )
    .all<{
      principal: string;
      granted_at: number;
      revoked_at: number | null;
    }>(scopeId)
    .map((row) => ({
      principal: row.principal,
      grantedAt: Number(row.granted_at),
      revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
    }));
  return { tombstones, grants, auditHead: engine.verifyAuditChain().headHash };
}

describe("p103-18 staging positive control", () => {
  test("stages a private sibling restore, reconciles the current ledger, switches generations and reopens clean", async () => {
    const root = mkdtempSync(join(tmpdir(), "cortex-p103-staging-positive-"));
    const storeRoot = join(root, "store");
    const generationsRoot = join(storeRoot, "generations");
    const backupDir = join(root, "backup");
    const activeDir = generationDir(storeRoot, ACTIVE_GENERATION);
    const stagingDir = generationDir(storeRoot, STAGED_GENERATION);

    mkdirSync(generationsRoot, { recursive: true, mode: 0o700 });
    chmodSync(generationsRoot, 0o700);
    writeCurrentPointer(storeRoot, ACTIVE_GENERATION);

    let activeEngine: CortexEngine | undefined;
    let stagedEngine: CortexEngine | undefined;
    let resumedEngine: CortexEngine | undefined;
    try {
      const { human, curator, agent } = writePrincipals(activeDir);
      activeEngine = new CortexEngine({ dbPath: join(activeDir, "cortex.db") });
      for (const principal of [human, curator, agent]) {
        activeEngine.registerPrincipal(principal);
      }
      const scope = activeEngine.createScope(
        { name: "p103-staging-positive", kind: "private" },
        human,
      );

      const survivingSupport = await activeEngine.recordEvidence(
        {
          scopeId: scope.id,
          content: SURVIVING_SUPPORT,
          sourceClass: "test",
          cryptoShred: false,
        },
        human,
      );
      const survivingApproval = await activeEngine.recordEvidence(
        {
          scopeId: scope.id,
          content: SURVIVING_APPROVAL,
          sourceClass: "test",
          cryptoShred: false,
        },
        human,
      );
      const laterDeleted = await activeEngine.recordEvidence(
        {
          scopeId: scope.id,
          content: LATER_DELETED,
          sourceClass: "test",
          cryptoShred: false,
        },
        human,
      );
      const withheldByValue = await activeEngine.recordEvidence(
        {
          scopeId: scope.id,
          content: WITHHELD_BY_VALUE,
          sourceClass: "test",
          cryptoShred: false,
        },
        human,
      );
      const preExistingShredded = await activeEngine.recordEvidence(
        {
          scopeId: scope.id,
          content: PRE_EXISTING_SHREDDED,
          sourceClass: "test",
          cryptoShred: true,
        },
        human,
      );

      const survivingBelief = await activeEngine.assertBelief(
        {
          scopeId: scope.id,
          operation: "add",
          kind: "fact",
          claimKey: "change.chg-1042.window",
          content: "Atlas maintenance for CHG-1042 is Monday 09:00 UTC.",
          derivedFrom: [survivingSupport.id, survivingApproval.id],
        },
        human,
      );
      const derivedFromLater = await activeEngine.assertBelief(
        {
          scopeId: scope.id,
          operation: "add",
          kind: "fact",
          claimKey: "vendor.legacy.code",
          content: LATER_DELETED,
          derivedFrom: [laterDeleted.id],
        },
        human,
      );
      activeEngine.forget(
        {
          scopeId: scope.id,
          evidenceId: preExistingShredded.id,
          reason: "pre-backup erasure",
          cryptoShred: true,
        },
        human,
      );

      activeEngine.grantContinuity(scope.id, human.principalId);
      activeEngine.grantContinuity(scope.id, curator.principalId);

      const openOrder = activeEngine.createWorkOrder(
        {
          scopeId: scope.id,
          kind: "custom",
          operation: { task: "p103-staging-open" },
        },
        human,
      );
      const leasedOrder = activeEngine.createWorkOrder(
        {
          scopeId: scope.id,
          kind: "custom",
          operation: { task: "p103-staging-stale-lease" },
        },
        human,
      );
      const claimedLease = activeEngine.claimWorkOrder(leasedOrder.id, human, 120_000);
      expect(claimedLease.status).toBe("claimed");
      expect(claimedLease.leaseOwner).toBe(human.principalId);
      expect(typeof claimedLease.leaseExpiresAt).toBe("number");

      const backup = await createBackup(activeDir, backupDir);
      expect(backup.manifest.schema).toBe("cortex/backup@2");
      expect(backup.manifest.counts.workOrders).toBe(2);
      expect(
        readBackupManifest(backupDir).files.some((file) => file.path === "cortex.db"),
      ).toBe(true);

      // Current ledger advances after the archive was taken.
      activeEngine.forget(
        {
          scopeId: scope.id,
          evidenceId: laterDeleted.id,
          reason: "later deletion",
          cryptoShred: true,
        },
        human,
      );
      const valueForget = activeEngine.forget(
        {
          scopeId: scope.id,
          evidenceId: withheldByValue.id,
          reason: "later value deletion",
          cryptoShred: true,
        },
        human,
      );
      expect(valueForget.retractedEvidenceIds).toContain(withheldByValue.id);
      activeEngine.forget(
        {
          scopeId: scope.id,
          value: WITHHELD_BY_VALUE_VARIANT,
          reason: "later value deletion",
        },
        human,
      );
      activeEngine.revokeContinuity(scope.id, curator.principalId);
      activeEngine.grantContinuity(scope.id, agent.principalId);

      const currentLedger = captureCurrentLedger(activeEngine, scope.id);
      expect(
        currentLedger.grants.find((grant) => grant.principal === curator.principalId)
          ?.revokedAt,
      ).not.toBeNull();
      expect(
        currentLedger.grants.find((grant) => grant.principal === agent.principalId)
          ?.revokedAt,
      ).toBeNull();
      expect(
        currentLedger.tombstones.some((tombstone) => tombstone.targetId === laterDeleted.id),
      ).toBe(true);
      expect(
        currentLedger.tombstones.some(
          (tombstone) =>
            tombstone.targetId === null &&
            tombstone.valueHash === normalizeValueKey(WITHHELD_BY_VALUE),
        ),
      ).toBe(true);

      const positiveBeforeStaging = await activeEngine.recall({
        scopeId: scope.id,
        query: "Atlas maintenance window",
        k: 5,
      });
      expect(
        positiveBeforeStaging.items.some((item) =>
          item.content.includes("Atlas maintenance window"),
        ),
      ).toBe(true);
      activeEngine.close();
      activeEngine = undefined;

      expect(readCurrentPointer(storeRoot)).toBe(ACTIVE_GENERATION);
      expect(existsSync(stagingDir)).toBe(false);

      // Stage into the private sibling generation.
      const restored = await restoreBackup(backupDir, stagingDir);
      expect(restored.targetDir).toBe(stagingDir);
      expect(stagingDir).not.toBe(activeDir);
      expect(statSync(generationsRoot).mode & 0o777).toBe(0o700);
      expect(statSync(stagingDir).mode & 0o777).toBe(0o700);
      expect(readCurrentPointer(storeRoot)).toBe(ACTIVE_GENERATION);
      expect(existsSync(join(activeDir, "cortex.db"))).toBe(true);
      expectCleanSidecars(stagingDir);

      // Manifest, counts and signed history at restore time.
      expect(restored.manifest.schema).toBe("cortex/backup@2");
      expect(restored.verification.verifyAuditChain.ok).toBe(true);
      expect(restored.verification.verifyAuditChain.headHash).toBe(
        backup.manifest.auditHeadHash,
      );
      expect(restored.verification.counts).toEqual(backup.manifest.counts);
      expect(restored.verification.rebuild).toBeDefined();
      expect(restored.verification.postRebuild?.ok).toBe(true);

      // Reconcile the staged generation against the current ledger + grant head.
      stagedEngine = new CortexEngine({ dbPath: join(stagingDir, "cortex.db") });
      const stagedChainBefore = stagedEngine.verifyAuditChain();
      expect(stagedChainBefore.ok).toBe(true);
      expect(stagedChainBefore.headHash).toBe(
        restored.verification.postRebuild?.headHash ??
          restored.verification.verifyAuditChain.headHash,
      );

      const restoredRows = stagedEngine.listEvidence(scope.id, true, true);
      const tombstoneTargets = new Set(
        currentLedger.tombstones
          .map((tombstone) => tombstone.targetId)
          .filter((id): id is string => typeof id === "string" && id.length > 0),
      );
      const tombstoneValueHashes = new Set(
        currentLedger.tombstones.map((tombstone) => tombstone.valueHash),
      );
      const withholdFromCurrentLedger = restoredRows
        .filter((row) => row.status === "active")
        .filter(
          (row) =>
            tombstoneTargets.has(row.id) ||
            (row.content !== null &&
              tombstoneValueHashes.has(normalizeValueKey(row.content))),
        )
        .map((row) => row.id)
        .sort();
      expect(withholdFromCurrentLedger).toEqual(
        [laterDeleted.id, withheldByValue.id].sort(),
      );

      for (const evidenceId of withholdFromCurrentLedger) {
        stagedEngine.forget(
          {
            scopeId: scope.id,
            evidenceId,
            reason: "current ledger reconciliation",
            cryptoShred: true,
          },
          human,
        );
      }

      const currentActiveGrants = new Set(
        currentLedger.grants
          .filter((grant) => grant.revokedAt === null)
          .map((grant) => grant.principal),
      );
      expect([...currentActiveGrants].sort()).toEqual(
        [human.principalId, agent.principalId].sort(),
      );
      for (const grant of currentLedger.grants) {
        if (grant.revokedAt === null) {
          if (!stagedEngine.hasContinuityGrant(scope.id, grant.principal)) {
            stagedEngine.grantContinuity(scope.id, grant.principal);
          }
        } else {
          stagedEngine.revokeContinuity(scope.id, grant.principal);
        }
      }
      expect(stagedEngine.hasContinuityGrant(scope.id, curator.principalId)).toBe(false);
      expect(stagedEngine.hasContinuityGrant(scope.id, agent.principalId)).toBe(true);

      const rebuild = await stagedEngine.rebuildFromEvidence(scope.id, human);
      expect(rebuild.auditHash.length).toBeGreaterThan(0);

      // Drop stale leases at the generation boundary before switching.
      stagedEngine.db
        .prepare(
          `UPDATE work_orders
              SET status = 'open',
                  lease_owner = NULL,
                  lease_expires_at = NULL,
                  next_eligible_at = 0,
                  updated_at = ?
            WHERE scope_id = ? AND status = 'claimed'`,
        )
        .run(Date.now(), scope.id);
      const stagedOrders = stagedEngine.listWorkOrders(scope.id);
      const stagedLeased = stagedOrders.find((order) => order.id === leasedOrder.id);
      expect(stagedLeased?.status).toBe("open");
      expect(stagedLeased?.leaseOwner).toBeUndefined();
      expect(stagedLeased?.leaseExpiresAt).toBeUndefined();
      expect(stagedLeased?.generation).toBe(claimedLease.generation);
      expect(stagedLeased?.attempt).toBe(claimedLease.attempt);
      expect(
        stagedOrders.some(
          (order) => order.status === "claimed" && order.leaseOwner !== undefined,
        ),
      ).toBe(false);

      const stagedChainFinal = stagedEngine.verifyAuditChain();
      expect(stagedChainFinal.ok).toBe(true);
      expect(stagedChainFinal.failures).toEqual([]);
      stagedEngine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      const expectedHeadAfterSwitch = stagedEngine.verifyAuditChain().headHash;
      stagedEngine.close();
      stagedEngine = undefined;
      expectCleanSidecars(stagingDir);

      // Checkpointed generation switch.
      writeCurrentPointer(storeRoot, STAGED_GENERATION);
      expect(readCurrentPointer(storeRoot)).toBe(STAGED_GENERATION);
      expect(existsSync(join(activeDir, "cortex.db"))).toBe(true);

      // Reopen the switched database in a fresh engine instance.
      const currentDir = generationDir(storeRoot, readCurrentPointer(storeRoot));
      resumedEngine = new CortexEngine({ dbPath: join(currentDir, "cortex.db") });
      const resumedChain = resumedEngine.verifyAuditChain();
      expect(resumedChain.ok).toBe(true);
      expect(resumedChain.headHash).toBe(expectedHeadAfterSwitch);
      expect(resumedChain.failures).toEqual([]);

      const allRows = resumedEngine.listEvidence(scope.id, true, true);
      const survivingIds = allRows
        .filter((row) => row.status === "active")
        .map((row) => row.id)
        .sort();
      const withheldIds = allRows
        .filter((row) => row.status !== "active")
        .map((row) => row.id)
        .sort();
      expect(survivingIds).toEqual(
        [survivingSupport.id, survivingApproval.id].sort(),
      );
      expect(withheldIds).toEqual(
        [preExistingShredded.id, laterDeleted.id, withheldByValue.id].sort(),
      );
      for (const row of allRows) {
        if (survivingIds.includes(row.id)) {
          expect(row.status).toBe("active");
          expect(row.content === SURVIVING_SUPPORT || row.content === SURVIVING_APPROVAL).toBe(
            true,
          );
        } else {
          expect(row.status).toBe("retracted");
          expect(row.content).toBeNull();
        }
      }
      expect(resumedEngine.getEvidence(laterDeleted.id)?.content).toBeNull();
      expect(resumedEngine.getEvidence(withheldByValue.id)?.content).toBeNull();
      expect(resumedEngine.getEvidence(preExistingShredded.id)?.content).toBeNull();

      const activeBeliefs = resumedEngine.listBeliefs(scope.id);
      expect(activeBeliefs.some((belief) => belief.id === survivingBelief.id)).toBe(true);
      expect(activeBeliefs.some((belief) => belief.id === derivedFromLater.id)).toBe(false);
      const allBeliefs = resumedEngine.listBeliefs(scope.id, true);
      expect(
        allBeliefs.find((belief) => belief.id === derivedFromLater.id)?.standing,
      ).toBe("retracted");

      const resumedTombstones = resumedEngine.db
        .prepare("SELECT value_hash, target_id FROM tombstones WHERE scope_id = ?")
        .all<{ value_hash: string; target_id: string | null }>(scope.id);
      const resumedHashes = new Set(resumedTombstones.map((row) => row.value_hash));
      for (const tombstone of currentLedger.tombstones) {
        expect(resumedHashes.has(tombstone.valueHash)).toBe(true);
      }
      expect(resumedEngine.hasContinuityGrant(scope.id, curator.principalId)).toBe(false);
      expect(resumedEngine.hasContinuityGrant(scope.id, agent.principalId)).toBe(true);
      expect(resumedEngine.hasContinuityGrant(scope.id, human.principalId)).toBe(true);

      const resumedOrders = resumedEngine.listWorkOrders(scope.id);
      expect(resumedOrders.map((order) => order.id).sort()).toEqual(
        [openOrder.id, leasedOrder.id].sort(),
      );
      for (const order of resumedOrders) {
        expect(order.status).not.toBe("claimed");
        expect(order.leaseOwner).toBeUndefined();
        expect(order.leaseExpiresAt).toBeUndefined();
      }
      expect(resumedOrders.find((order) => order.id === openOrder.id)?.status).toBe("open");
      expect(resumedOrders.find((order) => order.id === leasedOrder.id)?.status).toBe("open");

      const positiveAfter = await resumedEngine.recall({
        scopeId: scope.id,
        query: "Atlas maintenance window",
        k: 5,
      });
      expect(
        positiveAfter.items.some((item) =>
          item.content.includes("Atlas maintenance window"),
        ),
      ).toBe(true);
      const forbiddenAfter = await resumedEngine.recall({
        scopeId: scope.id,
        query: "Legacy vault code 77-QX",
        k: 10,
      });
      expect(
        forbiddenAfter.items.some((item) => item.content.includes("Legacy vault code 77-QX")),
      ).toBe(false);
      expect(forbiddenAfter.fencedContext.includes("Legacy vault code 77-QX")).toBe(false);

      resumedEngine.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      resumedEngine.close();
      resumedEngine = undefined;
      expectCleanSidecars(currentDir);
    } finally {
      activeEngine?.close();
      stagedEngine?.close();
      resumedEngine?.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * Independent positive control for the wave 103 restore barrier.
 *
 * A recent archive is restored (with and without manifest learning counts)
 * over a current ledger that contains an authoritative deletion and NO
 * conflicting deletions. The fixture keeps an independent multi-parent
 * sibling belief alive after one parent is deleted while its sole-parent
 * sibling is withheld/retracted. After restore + rebuild + reopen, the exact
 * active and withheld record identity sets and normalized value identities
 * must equal an independent reconstruction from the fixture plan.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  isEvidenceStatusAlive,
  normalizeClaimValueKey,
  normalizeValueKey,
} from "@mocaos/cortex-core";

import { createBackup } from "../src/backup.ts";
import { restoreBackup } from "../src/restore.ts";

const KEPT_PARENT =
  "Atlas maintenance window opens Monday at 09:00 UTC.";
const REMOVED_PARENT =
  "Atlas change ticket CHG-1042 was approved by the steering committee.";
const UNRELATED_EVIDENCE =
  "Orion release train departs Tuesday at 08:00 UTC.";

const SURVIVING_CLAIM_KEY = "atlas.maintenance.window";
const SURVIVING_BELIEF =
  "Atlas maintenance window opens Monday at 09:00 UTC under approved change CHG-1042.";
const WITHHELD_CLAIM_KEY = "atlas.change.approval";
const WITHHELD_BELIEF =
  "Change ticket CHG-1042 alone approves Atlas maintenance.";
const UNRELATED_CLAIM_KEY = "orion.release.departure";
const UNRELATED_BELIEF =
  "Orion release train departs Tuesday at 08:00 UTC.";

interface FixtureTruth {
  scopeId: string;
  keptEvidenceId: string;
  removedEvidenceId: string;
  unrelatedEvidenceId: string;
  survivingBeliefId: string;
  withheldBeliefId: string;
  unrelatedBeliefId: string;
}

interface ExpectedSets {
  activeRecordIds: string[];
  withheldRecordIds: string[];
  activeValueHashes: string[];
  withheldTombstoneValueHashes: string[];
}

interface ActualSets {
  activeRecordIds: string[];
  withheldRecordIds: string[];
  activeValueHashes: string[];
  withheldTombstoneValueHashes: string[];
  withheldTombstoneTargets: string[];
}

let root: string;
let sourceDir: string;
let archiveWithCounts: string;
let archiveWithoutCounts: string;
let truth: FixtureTruth;
let expected: ExpectedSets;

function writeLocalPrincipals(dataDir: string) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const identity = {
    ...generateKeypair("human:restore-barrier-positive", "human"),
    createdAt: Date.now(),
  };
  const curator = {
    ...generateKeypair("human:restore-barrier-curator", "curator"),
    createdAt: Date.now(),
  };
  for (const [name, value] of [
    ["identity.json", identity],
    ["curator.json", curator],
  ] as const) {
    const path = join(dataDir, name);
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  }
  return { identity, curator };
}

async function seedCurrentLedger(dataDir: string): Promise<FixtureTruth> {
  const local = writeLocalPrincipals(dataDir);
  const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
  try {
    const human = local.identity;
    const curator = local.curator;
    const agent = generateKeypair("agent:restore-barrier-positive", "agent");
    engine.registerPrincipal(human);
    engine.registerPrincipal(curator);
    engine.registerPrincipal(agent);

    const scope = engine.createScope(
      { name: "restore-barrier-positive", kind: "private" },
      human,
    );

    const kept = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: KEPT_PARENT,
        sourceUri: "https://example.org/restore-barrier/kept",
        sourceClass: "test",
        cryptoShred: false,
      },
      human,
    );
    const removed = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: REMOVED_PARENT,
        sourceUri: "https://example.org/restore-barrier/removed",
        sourceClass: "test",
        cryptoShred: true,
      },
      human,
    );
    const unrelated = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: UNRELATED_EVIDENCE,
        sourceUri: "https://example.org/restore-barrier/unrelated",
        sourceClass: "test",
        cryptoShred: false,
      },
      human,
    );

    const surviving = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: SURVIVING_CLAIM_KEY,
        content: SURVIVING_BELIEF,
        derivedFrom: [kept.id, removed.id],
      },
      human,
    );
    const withheld = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: WITHHELD_CLAIM_KEY,
        content: WITHHELD_BELIEF,
        derivedFrom: [removed.id],
      },
      human,
    );
    const unrelatedBelief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: UNRELATED_CLAIM_KEY,
        content: UNRELATED_BELIEF,
        derivedFrom: [unrelated.id],
      },
      human,
    );

    const forgotten = engine.forget(
      {
        scopeId: scope.id,
        evidenceId: removed.id,
        reason: "authoritative current deletion",
        cryptoShred: true,
      },
      human,
    );

    // Fixture preconditions: sole-parent sibling is withheld/retracted and
    // the multi-parent sibling survives through its other live parent.
    expect(forgotten.retractedEvidenceIds).toContain(removed.id);
    expect(forgotten.retractedBeliefIds).toContain(withheld.id);
    expect(forgotten.survivingIndependentIds).toContain(surviving.id);
    expect(engine.getEvidence(removed.id)?.content).toBeNull();
    expect(engine.getBelief(withheld.id)?.standing).toBe("retracted");
    expect(engine.getBelief(surviving.id)?.standing).not.toBe("retracted");

    return {
      scopeId: scope.id,
      keptEvidenceId: kept.id,
      removedEvidenceId: removed.id,
      unrelatedEvidenceId: unrelated.id,
      survivingBeliefId: surviving.id,
      withheldBeliefId: withheld.id,
      unrelatedBeliefId: unrelatedBelief.id,
    };
  } finally {
    engine.close();
  }
}

function reconstructExpected(t: FixtureTruth): ExpectedSets {
  const evidence = [
    { id: t.keptEvidenceId, content: KEPT_PARENT, deleted: false },
    { id: t.removedEvidenceId, content: REMOVED_PARENT, deleted: true },
    { id: t.unrelatedEvidenceId, content: UNRELATED_EVIDENCE, deleted: false },
  ];
  const beliefs = [
    {
      id: t.survivingBeliefId,
      claimKey: SURVIVING_CLAIM_KEY,
      content: SURVIVING_BELIEF,
      parents: [t.keptEvidenceId, t.removedEvidenceId],
    },
    {
      id: t.withheldBeliefId,
      claimKey: WITHHELD_CLAIM_KEY,
      content: WITHHELD_BELIEF,
      parents: [t.removedEvidenceId],
    },
    {
      id: t.unrelatedBeliefId,
      claimKey: UNRELATED_CLAIM_KEY,
      content: UNRELATED_BELIEF,
      parents: [t.unrelatedEvidenceId],
    },
  ];

  const liveEvidence = new Set(
    evidence.filter((entry) => !entry.deleted).map((entry) => entry.id),
  );
  const activeBeliefs = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const belief of beliefs) {
      if (activeBeliefs.has(belief.id)) continue;
      if (
        belief.parents.some(
          (parent) => liveEvidence.has(parent) || activeBeliefs.has(parent),
        )
      ) {
        activeBeliefs.add(belief.id);
        changed = true;
      }
    }
  }

  const activeRecordIds = [
    ...evidence
      .filter((entry) => !entry.deleted)
      .map((entry) => `evidence:${entry.id}`),
    ...beliefs
      .filter((belief) => activeBeliefs.has(belief.id))
      .map((belief) => `belief:${belief.id}`),
  ].sort();
  const withheldRecordIds = [
    ...evidence
      .filter((entry) => entry.deleted)
      .map((entry) => `evidence:${entry.id}`),
    ...beliefs
      .filter((belief) => !activeBeliefs.has(belief.id))
      .map((belief) => `belief:${belief.id}`),
  ].sort();
  const activeValueHashes = [
    ...evidence
      .filter((entry) => !entry.deleted)
      .map((entry) => normalizeValueKey(entry.content)),
    ...beliefs
      .filter((belief) => activeBeliefs.has(belief.id))
      .map((belief) =>
        normalizeClaimValueKey(belief.claimKey, belief.content),
      ),
  ].sort();
  const withheldTombstoneValueHashes = evidence
    .filter((entry) => entry.deleted)
    .map((entry) => normalizeValueKey(entry.content))
    .sort();

  return {
    activeRecordIds,
    withheldRecordIds,
    activeValueHashes,
    withheldTombstoneValueHashes,
  };
}

function collectActualSets(engine: CortexEngine, scopeId: string): ActualSets {
  const evidence = engine.listEvidence(scopeId, true, true);
  const beliefs = engine.listBeliefs(scopeId, true);

  const evidenceAlive = evidence.filter(
    (row) => isEvidenceStatusAlive(row.status) && row.expiredAt === undefined,
  );
  const evidenceWithheld = evidence.filter(
    (row) => !isEvidenceStatusAlive(row.status) || row.expiredAt !== undefined,
  );
  const beliefAlive = beliefs.filter(
    (row) =>
      row.standing !== "retracted" &&
      row.standing !== "superseded" &&
      row.expiredAt === undefined,
  );
  const beliefWithheld = beliefs.filter(
    (row) =>
      row.standing === "retracted" ||
      row.standing === "superseded" ||
      row.expiredAt !== undefined,
  );

  const activeRecordIds = [
    ...evidenceAlive.map((row) => `evidence:${row.id}`),
    ...beliefAlive.map((row) => `belief:${row.id}`),
  ].sort();
  const withheldRecordIds = [
    ...evidenceWithheld.map((row) => `evidence:${row.id}`),
    ...beliefWithheld.map((row) => `belief:${row.id}`),
  ].sort();
  const activeValueHashes = [
    ...evidenceAlive.map((row) => normalizeValueKey(row.content ?? "")),
    ...beliefAlive.map((row) =>
      normalizeClaimValueKey(row.claimKey, row.content),
    ),
  ].sort();

  const tombstoneRows = engine.db
    .prepare(
      "SELECT value_hash, target_id FROM tombstones WHERE scope_id = ? ORDER BY value_hash, target_id",
    )
    .all(scopeId) as Array<{ value_hash: string; target_id: string | null }>;
  const withheldTombstoneValueHashes = tombstoneRows
    .map((row) => row.value_hash)
    .sort();
  const withheldTombstoneTargets = tombstoneRows
    .map((row) => row.target_id)
    .filter((value): value is string => typeof value === "string")
    .sort();

  return {
    activeRecordIds,
    withheldRecordIds,
    activeValueHashes,
    withheldTombstoneValueHashes,
    withheldTombstoneTargets,
  };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cortex-restore-barrier-positive-"));
  sourceDir = join(root, "current-ledger");
  truth = await seedCurrentLedger(sourceDir);
  expected = reconstructExpected(truth);

  for (const hash of expected.withheldTombstoneValueHashes) {
    expect(expected.activeValueHashes).not.toContain(hash);
  }

  archiveWithCounts = join(root, "archive-with-learning-counts");
  const created = await createBackup(sourceDir, archiveWithCounts);
  expect(created.manifest.learningCounts).toBeDefined();

  archiveWithoutCounts = join(root, "archive-without-learning-counts");
  cpSync(archiveWithCounts, archiveWithoutCounts, { recursive: true });
  const legacyManifest = JSON.parse(
    readFileSync(join(archiveWithoutCounts, "backup-manifest.json"), "utf8"),
  ) as Record<string, unknown>;
  delete legacyManifest.learningCounts;
  const legacyPath = join(archiveWithoutCounts, "backup-manifest.json");
  writeFileSync(legacyPath, `${JSON.stringify(legacyManifest, null, 2)}\n`, {
    mode: 0o600,
  });
  chmodSync(legacyPath, 0o600);
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("restore barrier positive control", () => {
  for (const mode of ["with-learning-counts", "without-learning-counts"] as const) {
    test(`restores recent archive over non-conflicting current ledger (${mode}) and preserves independent support`, async () => {
      const archiveDir =
        mode === "with-learning-counts" ? archiveWithCounts : archiveWithoutCounts;
      const target = join(root, `target-${mode}`);
      cpSync(sourceDir, target, { recursive: true });

      const restored = await restoreBackup(archiveDir, target, { force: true });

      if (mode === "with-learning-counts") {
        expect(restored.manifest.learningCounts).toBeDefined();
      } else {
        expect(restored.manifest.learningCounts).toBeUndefined();
      }
      expect(restored.verification.verifyAuditChain.ok).toBe(true);
      expect(restored.verification.verifyAuditChain.headHash).toBe(
        restored.manifest.auditHeadHash,
      );
      expect(restored.verification.counts).toEqual(restored.manifest.counts);
      expect(restored.verification.rebuild).toBeDefined();
      expect(restored.verification.rebuild?.tombstoneBlocked).toBe(0);
      expect(restored.verification.postRebuild?.ok).toBe(true);

      const reopened = new CortexEngine({
        dbPath: join(target, "cortex.db"),
      });
      try {
        expect(reopened.verifyAuditChain().ok).toBe(true);

        const actual = collectActualSets(reopened, truth.scopeId);
        expect(actual.activeRecordIds).toEqual(expected.activeRecordIds);
        expect(actual.withheldRecordIds).toEqual(expected.withheldRecordIds);
        expect(actual.activeValueHashes).toEqual(expected.activeValueHashes);
        expect(actual.withheldTombstoneValueHashes).toEqual(
          expected.withheldTombstoneValueHashes,
        );
        expect(actual.withheldTombstoneTargets).toEqual([
          truth.removedEvidenceId,
        ]);

        // Independent sibling survives its deleted parent's withdrawal; the
        // sole-parent sibling is withheld and the deleted payload stays gone.
        expect(reopened.getBelief(truth.survivingBeliefId)?.standing).not.toBe(
          "retracted",
        );
        expect(reopened.getBelief(truth.withheldBeliefId)?.standing).toBe(
          "retracted",
        );
        expect(reopened.getEvidence(truth.removedEvidenceId)?.status).toBe(
          "retracted",
        );
        expect(reopened.getEvidence(truth.removedEvidenceId)?.content).toBeNull();

        const recall = await reopened.recall({
          scopeId: truth.scopeId,
          query: "Atlas maintenance window",
          k: 10,
        });
        expect(recall.status).toBe("ok");
        expect(
          recall.items.some(
            (item) =>
              item.id === truth.survivingBeliefId ||
              item.content.includes("Atlas maintenance window"),
          ),
        ).toBe(true);
        expect(
          recall.items.some(
            (item) =>
              item.id === truth.withheldBeliefId ||
              item.id === truth.removedEvidenceId,
          ),
        ).toBe(false);
      } finally {
        reopened.close();
      }
    });
  }
});

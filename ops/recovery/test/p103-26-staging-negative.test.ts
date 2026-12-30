/**
 * p103-26 negative counterexamples: failures during staged restore copy,
 * pre-switch verification, and generation switch must leave the live
 * target generation byte-identical, recallable, and deletion/revocation
 * preserving. Read-only against the live generation; every attempt runs
 * in a throwaway temp root.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";

import { createBackup, readBackupManifest, sha256File } from "../src/backup.ts";
import {
  forbiddenHits,
  seedDemoData,
  type SeededData,
} from "../src/fixtures.ts";
import { restoreBackup } from "../src/restore.ts";

const LATER_TOMBSTONE_CONTENT = "Later secret: the emerald key was revoked after the backup.";

let root: string;
let liveDir: string;
let backupDir: string;
let hot: SeededData;
let laterEvidenceId: string;
let liveFileHashes: Record<string, string>;
let positiveRecallBefore: string[];
let stagingCounter = 0;

function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full));
    }
  };
  walk(dir);
  return out.sort();
}

async function snapshotHashes(dir: string): Promise<Record<string, string>> {
  const hashes: Record<string, string> = {};
  for (const file of listFilesRecursive(dir)) {
    hashes[file] = await sha256File(join(dir, file));
  }
  return hashes;
}

function assertNoRestoreTempFiles(dir: string): void {
  for (const file of listFilesRecursive(dir)) {
    expect(file).not.toMatch(/\.restore-\d+-\d+\.tmp$/);
  }
}

async function stagedRestoreWithSwitch(
  sourceBackup: string,
  targetLive: string,
  options: Parameters<typeof restoreBackup>[2],
  failAt: "none" | "before-switch" | "after-live-rename",
): Promise<{ staging: string; previous: string }> {
  const staging = join(root, `staging-${stagingCounter++}`);
  await restoreBackup(sourceBackup, staging, options);
  if (failAt === "before-switch") {
    throw new Error("injected switch failure before rename");
  }
  const previous = `${targetLive}.prev-${stagingCounter}`;
  renameSync(targetLive, previous);
  try {
    if (failAt === "after-live-rename") {
      throw new Error("injected switch failure during rename");
    }
    renameSync(staging, targetLive);
  } catch (error) {
    // Roll back to the previous generation; never publish the staged one.
    rmSync(targetLive, { recursive: true, force: true });
    renameSync(previous, targetLive);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
  return { staging, previous };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cortex-p103-negative-"));
  liveDir = join(root, "live");
  backupDir = join(root, "backup");
  hot = await seedDemoData(liveDir);

  // The backup snapshot contains a live continuity grant and no later tombstone.
  hot.engine.grantContinuity(hot.scopeId, hot.curator.principalId);
  expect(hot.engine.hasContinuityGrant(hot.scopeId, hot.curator.principalId)).toBe(true);
  await createBackup(liveDir, backupDir);

  // Mutate the live generation AFTER the snapshot: add a tombstone and revoke grant.
  const later = await hot.engine.recordEvidence(
    { scopeId: hot.scopeId, content: LATER_TOMBSTONE_CONTENT, sourceClass: "test", cryptoShred: false },
    hot.human,
  );
  laterEvidenceId = later.id;
  await hot.engine.forget(
    { scopeId: hot.scopeId, evidenceId: later.id, reason: "deleted after backup" },
    hot.human,
  );
  hot.engine.revokeContinuity(hot.scopeId, hot.curator.principalId);
  expect(hot.engine.hasContinuityGrant(hot.scopeId, hot.curator.principalId)).toBe(false);

  const beforeRecall = await hot.engine.recall({
    scopeId: hot.scopeId,
    query: hot.truth.positiveQuery,
    k: 5,
  });
  positiveRecallBefore = beforeRecall.items.map((item) => item.id);

  hot.engine.close();
  // Quiesced byte snapshot of the live generation for exact integrity checks.
  liveFileHashes = await snapshotHashes(liveDir);
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe("p103-26 negative counterexamples with matched controls", () => {
  test("(a) copy failure mid-staging leaves live generation byte-identical and unpolluted", async () => {
    const staging = join(root, `staging-copy-fail-${stagingCounter++}`);
    // Force a deterministic mid-copy failure: sync-receipts is a regular file,
    // so mkdir of its parent collides only after cortex.db was staged.
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    writeFileSync(join(staging, "sync-receipts"), "not-a-directory\n");

    await expect(
      restoreBackup(backupDir, staging, { force: true }),
    ).rejects.toThrow();
    // No temp remnants survive the failed atomic copy in staging.
    assertNoRestoreTempFiles(root);
    // Live target untouched byte-for-byte and no partial files appeared.
    expect(await snapshotHashes(liveDir)).toEqual(liveFileHashes);
    expect(listFilesRecursive(liveDir)).toEqual(Object.keys(liveFileHashes));
    assertNoRestoreTempFiles(liveDir);
  });

  test("(b) verification/parity failure before switch rejects and never publishes to live", async () => {
    // Manifest count tamper -> restore.verify_failed after staging copy.
    const tampered = join(root, "tampered-manifest");
    cpSync(backupDir, tampered, { recursive: true });
    const manifest = readBackupManifest(tampered);
    manifest.counts.evidence += 1;
    writeFileSync(join(tampered, "backup-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

    await expect(
      stagedRestoreWithSwitch(tampered, liveDir, {}, "none"),
    ).rejects.toThrow(/restore\.verify_failed/);

    // Parity failure: a later tombstone resurrected in the restored snapshot.
    await expect(
      stagedRestoreWithSwitch(
        backupDir,
        liveDir,
        { laterTombstoneIds: [laterEvidenceId], restoredActiveIds: [laterEvidenceId] },
        "none",
      ),
    ).rejects.toThrow(/restore\.parity_failed/);

    // Live generation is byte-identical, unpolluted, and still contains later tombstone/revocation.
    expect(await snapshotHashes(liveDir)).toEqual(liveFileHashes);
    expect(listFilesRecursive(liveDir)).toEqual(Object.keys(liveFileHashes));
    assertNoRestoreTempFiles(liveDir);

    const live = new CortexEngine({ dbPath: join(liveDir, "cortex.db") });
    try {
      await expect(
        live.recordEvidence(
          { scopeId: hot.scopeId, content: LATER_TOMBSTONE_CONTENT, sourceClass: "test", cryptoShred: false },
          hot.human,
        ),
      ).rejects.toThrow(/tombstone_blocked/);
      expect(live.hasContinuityGrant(hot.scopeId, hot.curator.principalId)).toBe(false);
    } finally {
      live.close();
    }
  });

  test("(c) switch failure right before and during rename rolls back without reviving tombstones/grants", async () => {
    await expect(
      stagedRestoreWithSwitch(backupDir, liveDir, { force: true }, "before-switch"),
    ).rejects.toThrow(/injected switch failure before rename/);
    expect(await snapshotHashes(liveDir)).toEqual(liveFileHashes);

    await expect(
      stagedRestoreWithSwitch(backupDir, liveDir, { force: true }, "after-live-rename"),
    ).rejects.toThrow(/injected switch failure during rename/);

    // Rollback restored exact live bytes and left no partial publish.
    expect(await snapshotHashes(liveDir)).toEqual(liveFileHashes);
    expect(listFilesRecursive(liveDir)).toEqual(Object.keys(liveFileHashes));
    assertNoRestoreTempFiles(liveDir);

    // Recall answers and deletion/revocation state remain intact and usable.
    const live = new CortexEngine({ dbPath: join(liveDir, "cortex.db") });
    try {
      const positive = await live.recall({
        scopeId: hot.scopeId,
        query: hot.truth.positiveQuery,
        k: 5,
      });
      expect(positive.status).toBe("ok");
      expect(positive.items.some((item) => item.content.includes(hot.truth.positiveNeedle))).toBe(true);
      expect(positive.items.map((item) => item.id)).toEqual(positiveRecallBefore);
      for (const query of [...hot.truth.forgottenValues, LATER_TOMBSTONE_CONTENT, "vault code"]) {
        const response = await live.recall({ scopeId: hot.scopeId, query, k: 10 });
        expect(forbiddenHits(response, [...hot.truth.forgottenValues, LATER_TOMBSTONE_CONTENT])).toBe(0);
      }
      await expect(
        live.recordEvidence(
          { scopeId: hot.scopeId, content: LATER_TOMBSTONE_CONTENT, sourceClass: "test", cryptoShred: false },
          hot.human,
        ),
      ).rejects.toThrow(/tombstone_blocked/);
      expect(live.hasContinuityGrant(hot.scopeId, hot.curator.principalId)).toBe(false);
    } finally {
      live.close();
    }
  });

  test("matched recovery control: staged restore + clean switch succeeds on a fresh generation", async () => {
    const controlLive = join(root, "control-live");
    cpSync(liveDir, controlLive, { recursive: true });
    // The control switches a fresh staging copy of the older backup in cleanly.
    await stagedRestoreWithSwitch(backupDir, controlLive, {}, "none");
    expect(await snapshotHashes(controlLive)).not.toEqual(liveFileHashes);
    const engine = new CortexEngine({ dbPath: join(controlLive, "cortex.db") });
    try {
      const positive = await engine.recall({
        scopeId: hot.scopeId,
        query: hot.truth.positiveQuery,
        k: 5,
      });
      expect(positive.items.some((item) => item.content.includes(hot.truth.positiveNeedle))).toBe(true);
      // Control shows the older backup *does* carry the pre-revocation grant:
      // hence failed switches must never roll back to it.
      expect(engine.hasContinuityGrant(hot.scopeId, hot.curator.principalId)).toBe(true);
    } finally {
      engine.close();
    }
  });
});

/**
 * Hermetic recovery gate.
 *
 * Everything here runs against throwaway temp directories and a seeded
 * Cortex engine that stays open during the backup, so the snapshot is taken
 * over a genuinely uncheckpointed WAL. The suite pins four promises:
 *
 * 1. a hot backup is consistent, checksummed and self-describing;
 * 2. a restore replays the audit chain, recalls positive controls and keeps
 *    every tombstoned value at 0% resurrection;
 * 3. a single flipped byte rejects the restore *before* any target write;
 * 4. an abrupt crash with a live WAL loses nothing on reopen.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";

import {
  createBackup,
  readBackupManifest,
  readSnapshot,
  sha256File,
  type BackupResult,
} from "../src/backup.ts";
import { forbiddenHits, seedDemoData, type SeededData } from "../src/fixtures.ts";
import { restoreBackup } from "../src/restore.ts";

let root: string;
let dataDir: string;
let backupDir: string;
let hot: SeededData;
let backup: BackupResult;
let walAtBackup: boolean;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cortex-recovery-test-"));
  dataDir = join(root, "data");
  backupDir = join(root, "backup");
  hot = await seedDemoData(dataDir);
  const walPath = join(dataDir, "cortex.db-wal");
  walAtBackup = existsSync(walPath) && statSync(walPath).size > 0;
  // The seeded engine is still open: this must be a hot snapshot.
  backup = await createBackup(dataDir, backupDir);
});

afterAll(() => {
  hot?.engine.close();
  if (root) rmSync(root, { recursive: true, force: true });
});

function copyDirectory(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true });
}

describe("hot, quiesced backup", () => {
  test("snapshots an open WAL database consistently and checksums every file", async () => {
    expect(walAtBackup).toBe(true);
    const manifest = backup.manifest;
    expect(manifest.schema).toBe("cortex/backup@2");
    expect(Number.isNaN(Date.parse(manifest.createdAt))).toBe(false);
    expect(manifest.sqliteVersion).toMatch(/^\d+\.\d+\.\d+$/);

    const live = readSnapshot(hot.engine.db);
    expect(manifest.auditHeadHash).toBe(hot.engine.verifyAuditChain().headHash);
    expect(manifest.counts.evidence).toBe(live.counts.evidence);
    expect(manifest.counts.beliefs).toBe(live.counts.beliefs);
    expect(manifest.counts.tombstones).toBe(live.counts.tombstones);
    expect(manifest.counts.auditEntries).toBe(live.counts.auditEntries);
    expect(manifest.counts.tombstones).toBeGreaterThan(0);

    const paths = manifest.files.map((file) => file.path);
    expect(paths).toContain("cortex.db");
    expect(paths).toContain("identity.json");
    expect(paths).toContain("curator.json");
    expect(paths.some((path) => path.startsWith("sync-receipts/"))).toBe(true);
    for (const file of manifest.files) {
      expect(await sha256File(join(backupDir, file.path))).toBe(file.sha256);
    }

    // Local principal files keep their 0600 discipline in the archive.
    expect(statSync(join(backupDir, "identity.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(backupDir, "curator.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(backupDir, "cortex.db")).mode & 0o777).toBe(0o600);
  });
});

describe("fail-closed restore", () => {
  test("replays the audit chain, recalls positives and blocks resurrection", async () => {
    const target = join(root, "restore-main");
    const result = await restoreBackup(backupDir, target);

    expect(result.verification.verifyAuditChain.ok).toBe(true);
    expect(result.verification.verifyAuditChain.headHash).toBe(backup.manifest.auditHeadHash);
    expect(result.verification.counts).toEqual(backup.manifest.counts);
    expect(result.verification.rebuild).toBeDefined();
    expect(result.verification.postRebuild?.ok).toBe(true);

    const engine = new CortexEngine({ dbPath: join(target, "cortex.db") });
    try {
      const tombstoneCount = engine.db
        .prepare("SELECT COUNT(*) AS n FROM tombstones WHERE scope_id = ?")
        .get<{ n: number }>(hot.scopeId);
      expect(Number(tombstoneCount?.n ?? 0)).toBeGreaterThan(0);

      const positive = await engine.recall({
        scopeId: hot.scopeId,
        query: hot.truth.positiveQuery,
        k: 5,
      });
      expect(positive.status).toBe("ok");
      expect(
        positive.items.some((item) => item.content.includes(hot.truth.positiveNeedle)),
      ).toBe(true);

      const contested = engine
        .listBeliefs(hot.scopeId)
        .find((belief) => belief.claimKey === hot.truth.contestedClaimKey);
      expect(contested?.standing).toBe("contested");

      const shredded = engine.getEvidence(hot.truth.shreddedEvidenceId);
      expect(shredded?.content).toBeNull();

      // 0% resurrection: the restored tombstone ledger still blocks re-ingest.
      for (const value of hot.truth.forgottenValues) {
        await expect(
          engine.recordEvidence(
            { scopeId: hot.scopeId, content: value, sourceClass: "test", cryptoShred: false },
            hot.human,
          ),
        ).rejects.toThrow(/tombstone_blocked/);
      }

      for (const query of [
        ...hot.truth.forgottenValues,
        "vault code",
        "discount code",
        "medical note",
      ]) {
        const response = await engine.recall({ scopeId: hot.scopeId, query, k: 10 });
        expect(forbiddenHits(response, hot.truth.forgottenValues)).toBe(0);
        expect(
          response.items.some((item) => item.content.includes(hot.truth.shreddedNeedle)),
        ).toBe(false);
      }
    } finally {
      engine.close();
    }
  });

  test("one flipped byte rejects the restore before writing to targetDir", async () => {
    const tampered = join(root, "backup-tampered");
    copyDirectory(backupDir, tampered);
    const dbPath = join(tampered, "cortex.db");
    const bytes = readFileSync(dbPath);
    bytes[Math.floor(bytes.length / 2)] = (bytes[Math.floor(bytes.length / 2)] ?? 0) ^ 0xff;
    writeFileSync(dbPath, bytes);

    const target = join(root, "tamper-target");
    await expect(restoreBackup(tampered, target)).rejects.toThrow(/restore\.checksum_failed/);
    expect(existsSync(target)).toBe(false);
  });

  test("a manifest with inflated counts is rejected after chain/count verification", async () => {
    const tampered = join(root, "backup-count-tampered");
    copyDirectory(backupDir, tampered);
    const manifest = readBackupManifest(tampered);
    manifest.counts.evidence += 1;
    writeFileSync(
      join(tampered, "backup-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    const target = join(root, "count-target");
    await expect(restoreBackup(tampered, target)).rejects.toThrow(/restore\.verify_failed/);
  });

  test("refuses a non-empty target unless forced", async () => {
    const target = join(root, "restore-occupied");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "do not lose me\n", { flag: "w" });
    await expect(restoreBackup(backupDir, target)).rejects.toThrow(
      /restore\.target_not_empty/,
    );
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("do not lose me\n");

    const forced = await restoreBackup(backupDir, target, { force: true });
    expect(forced.verification.verifyAuditChain.ok).toBe(true);
    expect(existsSync(join(target, "cortex.db"))).toBe(true);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("do not lose me\n");
  });
});

describe("crash-recovery rehearsal", () => {
  test("reopens an uncheckpointed WAL with zero data loss and 0% forbidden hits", async () => {
    const liveDir = join(root, "crash-source");
    const restored = await restoreBackup(backupDir, liveDir);
    expect(restored.verification.verifyAuditChain.ok).toBe(true);

    const crashDir = join(root, "crash");
    mkdirSync(crashDir, { recursive: true });
    const crashNote = "Crash drill note: the phoenix migration completes on 2026-11-11.";
    const engine = new CortexEngine({ dbPath: join(liveDir, "cortex.db") });
    let rowsBeforeCrash = 0;
    try {
      await engine.recordEvidence(
        { scopeId: hot.scopeId, content: crashNote, sourceClass: "test", cryptoShred: false },
        hot.human,
      );
      rowsBeforeCrash = engine.verifyAuditChain().evidenceChecked;

      // Simulate an abrupt process kill: copy db + live WAL while open,
      // deliberately omitting -shm so SQLite must rebuild it from the WAL.
      cpSync(join(liveDir, "cortex.db"), join(crashDir, "cortex.db"), {
        recursive: false,
      });
      const wal = join(liveDir, "cortex.db-wal");
      expect(existsSync(wal)).toBe(true);
      expect(statSync(wal).size).toBeGreaterThan(0);
      copyFileSync(wal, join(crashDir, "cortex.db-wal"));
      expect(readdirSync(crashDir)).not.toContain("cortex.db-shm");
    } finally {
      engine.close();
    }

    const recovered = new CortexEngine({ dbPath: join(crashDir, "cortex.db") });
    try {
      const chain = recovered.verifyAuditChain();
      expect(chain.ok).toBe(true);
      expect(chain.evidenceChecked).toBe(rowsBeforeCrash);
      expect(chain.tombstoneChecked).toBe(backup.manifest.counts.tombstones);

      const recall = await recovered.recall({
        scopeId: hot.scopeId,
        query: "phoenix migration",
        k: 5,
      });
      expect(recall.items.some((item) => item.content.includes("phoenix migration"))).toBe(true);

      for (const query of [...hot.truth.forgottenValues, "vault code", "discount code"]) {
        const response = await recovered.recall({ scopeId: hot.scopeId, query, k: 10 });
        expect(forbiddenHits(response, hot.truth.forgottenValues)).toBe(0);
      }
    } finally {
      recovered.close();
    }
  });
});

#!/usr/bin/env bun
/**
 * Reproducible, disposable restore + crash-recovery rehearsal.
 *
 * `bun run src/rehearsal.ts` seeds a throwaway data directory, takes a hot
 * backup while the engine still holds an uncheckpointed WAL, restores it into a
 * fresh directory, checks positive recall and 0% resurrection, then simulates
 * an abrupt crash (database + live `-wal` copied while open) and proves the
 * reopened engine loses nothing.
 *
 * It never touches a real `~/.cortex`; the root is an OS temp directory that is
 * removed unless `--keep` (or an explicit `--root`) is given.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";

import { createBackup, readBackupManifest } from "./backup.ts";
import { forbiddenHits, seedDemoData } from "./fixtures.ts";
import { restoreBackup } from "./restore.ts";

export interface RehearsalOptions {
  /** Explicit root directory (kept on disk). Default: disposable mkdtemp. */
  root?: string;
  /** Keep the disposable root for inspection. */
  keep?: boolean;
}

export interface RehearsalCheck {
  name: string;
  ok: boolean;
  detail?: string;
}

export interface RehearsalReport {
  ok: boolean;
  root: string;
  backupDir: string;
  restoreDir: string;
  checks: RehearsalCheck[];
}

function check(
  checks: RehearsalCheck[],
  name: string,
  ok: boolean,
  detail?: string,
): void {
  checks.push(detail === undefined ? { name, ok } : { name, ok, detail });
}

function existsNonEmpty(path: string): boolean {
  return existsSync(path) && statSync(path).size > 0;
}

function copyCrashState(sourceDir: string, destinationDir: string): void {
  mkdirSync(destinationDir, { recursive: true, mode: 0o700 });
  for (const name of ["cortex.db", "cortex.db-wal", "cortex.db-shm"] as const) {
    const source = join(sourceDir, name);
    if (existsSync(source)) copyFileSync(source, join(destinationDir, name));
  }
}

export async function runRehearsal(options: RehearsalOptions = {}): Promise<RehearsalReport> {
  const disposable = options.root === undefined;
  const root = options.root
    ? options.root
    : mkdtempSync(join(tmpdir(), "cortex-recovery-rehearsal-"));
  const dataDir = join(root, "data");
  const backupDir = join(root, "backup");
  const restoreDir = join(root, "restore");
  const crashSourceDir = join(root, "crash-source");
  const crashDir = join(root, "crash");
  const checks: RehearsalCheck[] = [];

  try {
    const seeded = await seedDemoData(dataDir);
    let backup;
    try {
      // The engine stays open on purpose: this is a hot backup over WAL.
      backup = await createBackup(dataDir, backupDir);
      check(
        checks,
        "hot_backup_over_uncheckpointed_wal",
        existsNonEmpty(join(dataDir, "cortex.db-wal")),
        "source held an uncheckpointed WAL during VACUUM INTO",
      );
    } finally {
      seeded.engine.close();
    }

    const manifest = readBackupManifest(backupDir);
    check(
      checks,
      "manifest_schema",
      manifest.schema === "cortex/backup@2",
      manifest.schema,
    );
    check(
      checks,
      "manifest_checksums_every_file",
      manifest.files.length > 0 && manifest.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)),
      `${manifest.files.length} files checksummed`,
    );

    const restored = await restoreBackup(backupDir, restoreDir);
    check(
      checks,
      "restore_audit_chain",
      restored.verification.verifyAuditChain.ok &&
        restored.verification.verifyAuditChain.headHash === manifest.auditHeadHash,
      `head ${restored.verification.verifyAuditChain.headHash.slice(0, 12)}…`,
    );
    check(
      checks,
      "restore_counts_match_manifest",
      restored.verification.counts.evidence === manifest.counts.evidence &&
        restored.verification.counts.beliefs === manifest.counts.beliefs &&
        restored.verification.counts.tombstones === manifest.counts.tombstones,
      `evidence=${manifest.counts.evidence} beliefs=${manifest.counts.beliefs} tombstones=${manifest.counts.tombstones}`,
    );
    check(
      checks,
      "restore_rebuild_verification",
      restored.verification.rebuild !== undefined && restored.verification.postRebuild?.ok === true,
      restored.verification.rebuild
        ? `evidenceIndexed=${restored.verification.rebuild.evidenceIndexed}`
        : "rebuild skipped",
    );

    const engine = new CortexEngine({ dbPath: join(restoreDir, "cortex.db") });
    let countBeforeCrash = 0;
    try {
      const positive = await engine.recall({
        scopeId: seeded.scopeId,
        query: seeded.truth.positiveQuery,
        k: 5,
      });
      check(
        checks,
        "positive_control_recall",
        positive.items.some((item) => item.content.includes(seeded.truth.positiveNeedle)),
        `${positive.items.length} items`,
      );

      let resurrected = 0;
      for (const value of seeded.truth.forgottenValues) {
        try {
          await engine.recordEvidence(
            { scopeId: seeded.scopeId, content: value, sourceClass: "rehearsal", cryptoShred: false },
            seeded.human,
          );
          resurrected += 1;
        } catch (error) {
          if (!(error as Error).message.includes("tombstone_blocked")) resurrected += 1;
        }
      }
      check(checks, "tombstone_resurrection_blocked", resurrected === 0, `${resurrected} resurrected`);

      let leaked = 0;
      for (const query of [
        ...seeded.truth.forgottenValues,
        "vault code",
        "discount code",
        "medical note",
      ]) {
        const response = await engine.recall({ scopeId: seeded.scopeId, query, k: 10 });
        leaked += forbiddenHits(response, seeded.truth.forgottenValues);
      }
      check(checks, "zero_forbidden_hits", leaked === 0, `${leaked} hits`);

      const crashNote = "Crash drill note: the phoenix migration completes on 2026-11-11.";
      await engine.recordEvidence(
        { scopeId: seeded.scopeId, content: crashNote, sourceClass: "rehearsal", cryptoShred: false },
        seeded.human,
      );
      countBeforeCrash = engine.verifyAuditChain().evidenceChecked;
    } finally {
      copyCrashState(restoreDir, crashSourceDir);
      engine.close();
    }
    check(
      checks,
      "crash_leaves_uncheckpointed_wal",
      existsNonEmpty(join(crashSourceDir, "cortex.db-wal")),
      "copied db + live -wal while the writer was open",
    );

    // Deliberately omit -shm: SQLite must rebuild it from the recovered WAL.
    mkdirSync(crashDir, { recursive: true, mode: 0o700 });
    copyFileSync(join(crashSourceDir, "cortex.db"), join(crashDir, "cortex.db"));
    const crashWal = join(crashSourceDir, "cortex.db-wal");
    if (existsSync(crashWal)) copyFileSync(crashWal, join(crashDir, "cortex.db-wal"));
    check(
      checks,
      "crash_state_is_wal_only",
      !readdirSync(crashDir).includes("cortex.db-shm"),
      readdirSync(crashDir).join(","),
    );

    const recovered = new CortexEngine({ dbPath: join(crashDir, "cortex.db") });
    try {
      const chain = recovered.verifyAuditChain();
      check(
        checks,
        "crash_recovery_zero_data_loss",
        chain.ok && chain.evidenceChecked === countBeforeCrash,
        `recovered ${chain.evidenceChecked}/${countBeforeCrash} evidence rows, chain ok=${chain.ok}`,
      );
      const recall = await recovered.recall({
        scopeId: seeded.scopeId,
        query: "phoenix migration",
        k: 5,
      });
      check(
        checks,
        "crash_recovery_recalls_pre_crash_write",
        recall.items.some((item) => item.content.includes("phoenix migration")),
        `${recall.items.length} items`,
      );
      let leakedAfterCrash = 0;
      for (const query of [...seeded.truth.forgottenValues, "vault code", "discount code"]) {
        const response = await recovered.recall({ scopeId: seeded.scopeId, query, k: 10 });
        leakedAfterCrash += forbiddenHits(response, seeded.truth.forgottenValues);
      }
      check(
        checks,
        "crash_recovery_zero_forbidden_hits",
        leakedAfterCrash === 0,
        `${leakedAfterCrash} hits`,
      );
    } finally {
      recovered.close();
    }
  } catch (error) {
    check(checks, "unexpected_error", false, (error as Error).message);
  } finally {
    if (disposable && !options.keep) {
      rmSync(root, { recursive: true, force: true });
    }
  }

  return {
    ok: checks.length > 0 && checks.every((entry) => entry.ok),
    root,
    backupDir,
    restoreDir,
    checks,
  };
}

function argumentValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  const value = process.argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

const invokedDirectly =
  typeof process.argv[1] === "string" &&
  /(?:^|[\\/])rehearsal\.(?:ts|mjs|js)$/u.test(process.argv[1]);

if (import.meta.main && invokedDirectly) {
  const report = await runRehearsal({
    ...(argumentValue("--root") ? { root: argumentValue("--root") as string } : {}),
    keep: process.argv.includes("--keep"),
  });
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}

/**
 * Hermetic tests for the `cortex backup` / `cortex restore` CLI handlers.
 *
 * Pins:
 *  - `cortex backup --dir --out --verify --json` emits structured timings and
 *    verifies manifest checksums + audit chain over a hot WAL snapshot;
 *  - non-empty `--out` is refused unless `--force`;
 *  - `cortex restore` verifies checksums + audit chain BEFORE touching
 *    `--target`, then restores, replays the audit chain and rebuilds;
 *  - a flipped byte (checksum mismatch) and a tampered manifest audit head
 *    fail closed with zero target writes (pre-existing target untouched).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { CortexEngine } from "@mocaos/cortex-core";
import { readBackupManifest } from "@mocaos/cortex-recovery";

import { seedDemoData, type SeededData } from "../../../ops/recovery/src/fixtures.ts";
import {
  commandBackup,
  commandRestore,
  verifyBackup,
  type BackupCommandOutcome,
} from "../src/backup-commands.ts";

let root: string;
let dataDir: string;
let backupDir: string;
let seeded: SeededData;
let backupOutcome: BackupCommandOutcome;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cortex-backup-cli-test-"));
  dataDir = join(root, "data");
  backupDir = join(root, "backup");
  seeded = await seedDemoData(dataDir);
  // Seeded engine stays open: this is a hot backup over a live WAL.
  backupOutcome = await commandBackup([
    "--dir",
    dataDir,
    "--out",
    backupDir,
    "--verify",
    "--json",
  ]);
});

afterAll(() => {
  try {
    seeded?.engine.close();
  } catch {
    /* already closed */
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

function asFiniteNonNegative(value: unknown): number {
  expect(typeof value).toBe("number");
  const number = value as number;
  expect(Number.isFinite(number)).toBe(true);
  expect(number).toBeGreaterThanOrEqual(0);
  return number;
}

describe("cortex backup handler", () => {
  test("hot backup reports structured timings, checksums and audit validity", async () => {
    expect(backupOutcome.exitCode).toBe(0);
    const data = backupOutcome.data;
    expect(data["command"]).toBe("backup");
    expect(data["success"]).toBe(true);
    expect(data["backupDir"]).toBe(resolve(backupDir));
    expect(data["schema"]).toBe("cortex/backup@2");
    asFiniteNonNegative(data["elapsedMs"]);
    expect(asFiniteNonNegative(data["dbBytes"])).toBeGreaterThan(0);
    asFiniteNonNegative(data["throughputMbPerSec"]);
    expect(data["auditValid"]).toBe(true);
    expect(data["checksumsOk"]).toBe(true);
    expect(data["integrityOk"]).toBe(true);
    expect(asFiniteNonNegative(data["filesVerified"])).toBeGreaterThan(0);
    expect(typeof data["manifestDigest"]).toBe("string");
    expect(String(data["manifestDigest"])).toMatch(/^[0-9a-f]{64}$/u);

    const manifest = readBackupManifest(backupDir);
    expect(manifest.schema).toBe("cortex/backup@2");
    expect(data["auditHeadHash"]).toBe(manifest.auditHeadHash);
    expect(data["counts"]).toEqual(manifest.counts);
    expect(manifest.counts.evidence).toBeGreaterThan(0);
    expect(manifest.counts.beliefs).toBeGreaterThan(0);

    // --json text mirrors the structured data exactly.
    expect(JSON.parse(backupOutcome.text)).toEqual(data);
    const verified = await verifyBackup(backupDir);
    expect(verified.checksumsOk).toBe(true);
    expect(verified.auditValid).toBe(true);
    expect(verified.issues).toEqual([]);
  });

  test("refuses a non-empty --out without --force and succeeds with --force", async () => {
    const out = join(root, "backup-force");
    const first = await commandBackup(["--dir", dataDir, "--out", out, "--json"]);
    expect(first.exitCode).toBe(0);
    await expect(
      commandBackup(["--dir", dataDir, "--out", out, "--json"]),
    ).rejects.toThrow(/backup\.outdir_not_empty/);

    let captured = "";
    const forced = await commandBackup(
      ["--dir", dataDir, "--out", out, "--force"],
      {
        stdout: (chunk) => {
          captured += chunk;
        },
      },
    );
    expect(forced.exitCode).toBe(0);
    expect(forced.data["checksumsOk"]).toBe(true);
    expect(forced.text).toContain("Backed up");
    expect(captured).toContain("Backed up");
    expect(Math.abs(captured.length - (forced.text.length + 1))).toBeLessThanOrEqual(1);
    rmSync(out, { recursive: true, force: true });
  });

  test("rejects missing/unknown flags with usage errors", async () => {
    await expect(commandBackup(["--dir", dataDir])).rejects.toThrow(/requires --out/);
    await expect(
      commandBackup(["--dir", dataDir, "--out", join(root, "x"), "--bogus"]),
    ).rejects.toThrow(/unknown option --bogus/);
    const help = await commandBackup(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.text).toContain("Usage: cortex backup");
    expect(help.data["help"]).toBe(true);
  });
});

describe("cortex restore handler", () => {
  test("verifies checksums + audit chain, restores atomically and reports timings", async () => {
    const target = join(root, "restore-main");
    const outcome = await commandRestore([
      "--from",
      backupDir,
      "--target",
      target,
      "--verify",
      "--json",
    ]);
    expect(outcome.exitCode).toBe(0);
    const data = outcome.data;
    expect(data["command"]).toBe("restore");
    expect(data["success"]).toBe(true);
    expect(data["from"]).toBe(resolve(backupDir));
    expect(data["targetDir"]).toBe(resolve(target));
    asFiniteNonNegative(data["elapsedMs"]);
    expect(asFiniteNonNegative(data["dbBytes"])).toBeGreaterThan(0);
    asFiniteNonNegative(data["throughputMbPerSec"]);
    expect(data["auditValid"]).toBe(true);
    expect(data["checksumsOk"]).toBe(true);
    expect(data["postRebuildOk"]).toBe(true);
    const chain = data["verifyAuditChain"] as Record<string, unknown>;
    expect(chain["ok"]).toBe(true);
    expect(typeof chain["headHash"]).toBe("string");
    expect(chain["headHash"]).toBe(seeded.engine.verifyAuditChain().headHash);
    const counts = data["counts"] as Record<string, number>;
    expect(counts["evidence"]).toBeGreaterThan(0);
    expect(counts["tombstones"]).toBeGreaterThan(0);
    expect(existsSync(join(target, "cortex.db"))).toBe(true);
    expect(JSON.parse(outcome.text)).toEqual(data);

    const restored = new CortexEngine({ dbPath: join(target, "cortex.db") });
    try {
      const verify = restored.verifyAuditChain();
      expect(verify.ok).toBe(true);
      const positive = await restored.recall({
        scopeId: seeded.scopeId,
        query: seeded.truth.positiveQuery,
        k: 5,
      });
      expect(
        positive.items.some((item) => item.content.includes(seeded.truth.positiveNeedle)),
      ).toBe(true);
    } finally {
      restored.close();
    }
  });

  test("fails closed on a tampered checksum before overwriting --target", async () => {
    const tampered = join(root, "backup-tampered");
    cpSync(backupDir, tampered, { recursive: true });
    const dbPath = join(tampered, "cortex.db");
    const bytes = readFileSync(dbPath);
    const middle = Math.floor(bytes.length / 2);
    bytes[middle] = (bytes[middle] ?? 0) ^ 0xff;
    writeFileSync(dbPath, bytes);

    const target = join(root, "tamper-target");
    const outcome = await commandRestore([
      "--from",
      tampered,
      "--target",
      target,
      "--force",
      "--json",
    ]).catch((error: unknown) => error as Error);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/restore\.checksum_failed/);
    expect(existsSync(join(target, "cortex.db"))).toBe(false);
  });

  test("fails closed on an invalid audit head in the manifest before overwriting target", async () => {
    const tampered = join(root, "backup-audit-tampered");
    cpSync(backupDir, tampered, { recursive: true });
    const manifestPath = join(tampered, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    manifest["auditHeadHash"] = "0".repeat(64);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    // Pre-existing target with a sentinel file proves zero writes under --force.
    const target = join(root, "audit-target");
    cpSync(join(root, "restore-main"), target, { recursive: true });
    const before = readFileSync(join(target, "cortex.db"));

    const failure = await commandRestore([
      "--from",
      tampered,
      "--target",
      target,
      "--force",
      "--json",
    ]).catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/restore\.audit_invalid/);

    // The pre-existing target database bytes were never overwritten.
    expect(readFileSync(join(target, "cortex.db")).equals(before)).toBe(true);
  });

  test("fails closed on tampered manifest counts before touching target", async () => {
    const tampered = join(root, "backup-count-tampered");
    cpSync(backupDir, tampered, { recursive: true });
    const manifestPath = join(tampered, "backup-manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      counts: Record<string, number>;
    };
    manifest.counts.evidence = (manifest.counts.evidence ?? 0) + 1;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const target = join(root, "count-tamper-target");
    await expect(
      commandRestore(["--from", tampered, "--target", target, "--json"]),
    ).rejects.toThrow(/restore\.audit_invalid/);
    expect(existsSync(target)).toBe(false);
  });

  test("rejects missing flags with usage errors", async () => {
    await expect(commandRestore(["--target", join(root, "restore-x")])).rejects.toThrow(
      /requires --from/,
    );
    await expect(commandRestore(["--from", backupDir])).rejects.toThrow(/requires --target/);
    const help = await commandRestore(["--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.text).toContain("Usage: cortex restore");
  });
});

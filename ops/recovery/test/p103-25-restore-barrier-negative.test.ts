import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair, normalizeValueKey } from "@mocaos/cortex-core";

import { commandRestore } from "../../../packages/cli/src/backup-commands.ts";
import { createBackup, readBackupManifest } from "../src/backup.ts";
import { forbiddenHits, seedDemoData, type SeededData } from "../src/fixtures.ts";
import { RestoreError, restoreBackup } from "../src/restore.ts";

const LATER_SECRET = "Later deletion secret 91-AA.";
const LATER_VARIANT = "Later Variant-Code 55-BB";
const LATER_VARIANT_NORMALIZED_INPUT = "later variant code 55 bb";

let root: string;
let templateDir: string;
let b1Dir: string;
let b1NoLearningDir: string;
let b2Dir: string;
let seed: SeededData;
let liveAuditHead: string;

function digestTree(directory: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, prefix = ""): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
      } else if (entry.isFile()) {
        out[relative] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(directory);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function copyBackupWithoutLearningCounts(source: string, destination: string): void {
  cpSync(source, destination, { recursive: true });
  const manifestPath = join(destination, "backup-manifest.json");
  const raw = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  delete raw.learningCounts;
  writeFileSync(manifestPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  expect(readBackupManifest(destination).learningCounts).toBeUndefined();
}

async function captureRestoreError(operation: Promise<unknown>): Promise<RestoreError> {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(RestoreError);
    return error as RestoreError;
  }
  throw new Error("expected restore to refuse, but it resolved");
}

function cloneTarget(name: string): string {
  const target = join(root, name);
  cpSync(templateDir, target, { recursive: true });
  return target;
}

function assertLiveBarrier(engine: CortexEngine): void {
  const rows = engine.db
    .prepare(
      "SELECT value_hash FROM tombstones WHERE scope_id = ? AND value_hash IN (?, ?)",
    )
    .all<{ value_hash: string }>(
      seed.scopeId,
      normalizeValueKey(LATER_SECRET),
      normalizeValueKey(LATER_VARIANT),
    );
  expect(new Set(rows.map((row) => row.value_hash))).toEqual(
    new Set([
      normalizeValueKey(LATER_SECRET),
      normalizeValueKey(LATER_VARIANT),
    ]),
  );
}

async function assertForgottenCannotBecomeCurrent(engine: CortexEngine): Promise<void> {
  const chain = engine.verifyAuditChain();
  expect(chain.ok).toBe(true);
  expect(chain.headHash).toBe(liveAuditHead);
  assertLiveBarrier(engine);

  for (const query of [
    LATER_SECRET,
    LATER_VARIANT,
    LATER_VARIANT_NORMALIZED_INPUT,
  ]) {
    const recall = await engine.recall({ scopeId: seed.scopeId, query, k: 10 });
    expect(forbiddenHits(recall, [LATER_SECRET, LATER_VARIANT])).toBe(0);
    expect(
      recall.items.some(
        (item) =>
          item.content.includes("Later deletion secret") ||
          item.content.includes("Later Variant-Code"),
      ),
    ).toBe(false);
  }

  for (const value of [LATER_SECRET, LATER_VARIANT]) {
    await expect(
      engine.recordEvidence(
        { scopeId: seed.scopeId, content: value, sourceClass: "test", cryptoShred: false },
        seed.human,
      ),
    ).rejects.toThrow(/tombstone_blocked/);
  }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "cortex-p103-25-barrier-"));
  const dataDir = join(root, "live");
  seed = await seedDemoData(dataDir);

  const later = await seed.engine.recordEvidence(
    { scopeId: seed.scopeId, content: LATER_SECRET, sourceClass: "test", cryptoShred: false },
    seed.human,
  );
  const variant = await seed.engine.recordEvidence(
    { scopeId: seed.scopeId, content: LATER_VARIANT, sourceClass: "test", cryptoShred: false },
    seed.human,
  );

  b1Dir = join(root, "b1-under-test");
  await createBackup(dataDir, b1Dir);
  b1NoLearningDir = join(root, "b1-no-learning-counts");
  copyBackupWithoutLearningCounts(b1Dir, b1NoLearningDir);

  // The later deletion happens after B1 was taken. It records both a
  // target-keyed tombstone (evidence id) and a value-keyed tombstone whose
  // target_id is null and whose normalized value identity matches the restored
  // active item (case/punctuation/whitespace variant).
  seed.engine.forget(
    {
      scopeId: seed.scopeId,
      evidenceId: later.id,
      reason: "later right to be forgotten",
      cryptoShred: true,
    },
    seed.human,
  );
  seed.engine.forget(
    {
      scopeId: seed.scopeId,
      value: LATER_VARIANT_NORMALIZED_INPUT,
      reason: "later normalized value erasure",
    },
    seed.human,
  );

  // Baseline value-only forget records the tombstone without retracting active
  // evidence rows (required by the archive/unarchive tombstone_blocked contract),
  // so park the matching live row explicitly. The archive carries the active
  // variant from before the deletion and must still be blocked by the ledger.
  const archived = seed.engine.archiveEvidence(
    {
      scopeId: seed.scopeId,
      evidenceId: variant.id,
      reason: "park variant after value-only tombstone",
    },
    seed.human,
  );
  expect(archived.archived).toBe(1);
  expect(String(seed.engine.getEvidence(variant.id)?.status)).toBe("archived");

  const b1 = new Database(join(b1Dir, "cortex.db"), { readonly: true });
  try {
    const b1Variant = b1
      .prepare("SELECT status FROM evidence WHERE id = ?")
      .get(variant.id) as { status: string } | null;
    expect(b1Variant?.status).toBe("active");
  } finally {
    b1.close();
  }

  const byEvidence = seed.engine.db
    .prepare(
      "SELECT id, value_hash, target_id FROM tombstones WHERE scope_id = ? AND value_hash = ?",
    )
    .get<{ id: string; value_hash: string; target_id: string | null }>(
      seed.scopeId,
      normalizeValueKey(LATER_SECRET),
    );
  expect(byEvidence?.value_hash).toBe(normalizeValueKey(LATER_SECRET));
  expect(byEvidence?.target_id).toBe(later.id);
  expect(byEvidence?.id).not.toBe(later.id);

  const byValue = seed.engine.db
    .prepare(
      "SELECT id, value_hash, target_id FROM tombstones WHERE scope_id = ? AND value_hash = ?",
    )
    .get<{ id: string; value_hash: string; target_id: string | null }>(
      seed.scopeId,
      normalizeValueKey(LATER_VARIANT),
    );
  expect(normalizeValueKey(LATER_VARIANT_NORMALIZED_INPUT)).toBe(
    normalizeValueKey(LATER_VARIANT),
  );
  expect(byValue?.value_hash).toBe(normalizeValueKey(LATER_VARIANT));
  expect(byValue?.target_id ?? null).toBeNull();
  expect(byValue?.id).not.toBe(variant.id);

  for (const query of [LATER_VARIANT, LATER_VARIANT_NORMALIZED_INPUT]) {
    const recall = await seed.engine.recall({ scopeId: seed.scopeId, query, k: 10 });
    expect(forbiddenHits(recall, [LATER_VARIANT])).toBe(0);
  }

  // Matched recovery control archive: taken after the later deletions.
  b2Dir = join(root, "b2-recent-control");
  await createBackup(dataDir, b2Dir);
  liveAuditHead = seed.engine.verifyAuditChain().headHash;
  seed.engine.close();

  // B1 still carries the pre-deletion active variant, so restoring it over the
  // live target must detect both ledger entries: the target-id tombstone for
  // `later` and the normalized value-only tombstone for `variant`.
  const restoreError = await captureRestoreError(
    restoreBackup(b1Dir, dataDir, { force: true }),
  );
  expect(restoreError.code).toBe("restore.barrier_tombstone_conflict");
  expect(restoreError.message).toContain(`target_id ${later.id}`);
  expect(restoreError.message).toContain(
    `normalized value ${normalizeValueKey(LATER_VARIANT)}`,
  );

  templateDir = join(root, "frozen-live-template");
  cpSync(dataDir, templateDir, { recursive: true });
});

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

async function assertForceRestoreRefusesAndPreservesTarget(
  backupDir: string,
  caseName: string,
): Promise<void> {
  const target = cloneTarget(caseName);
  const before = digestTree(target);

  // No laterTombstoneIds / restoredActiveIds supplied: the restore must derive
  // the barrier from the actual current target ledger captured before any
  // overwrite. force must not waive it.
  const error = await captureRestoreError(
    restoreBackup(backupDir, target, { force: true }),
  );
  expect(error.code).toMatch(/^restore\./);
  expect(error.message).toMatch(/tombstone|resurrect|barrier|ledger|normalized/i);

  // Failure leaves the original live target bytes untouched.
  expect(digestTree(target)).toEqual(before);

  const engine = new CortexEngine({ dbPath: join(target, "cortex.db") });
  try {
    await assertForgottenCannotBecomeCurrent(engine);
  } finally {
    engine.close();
  }
}

test("force restore of B1 with learningCounts refuses a later deletion without caller arrays and preserves target bytes", async () => {
  await assertForceRestoreRefusesAndPreservesTarget(b1Dir, "target-b1-with-learning");
});

test("force restore of B1 without learningCounts follows the same current-ledger barrier", async () => {
  await assertForceRestoreRefusesAndPreservesTarget(
    b1NoLearningDir,
    "target-b1-without-learning",
  );
});

test("CLI force restore is not exempt: it refuses B1 and leaves the live target untouched", async () => {
  const target = cloneTarget("target-cli-force");
  const before = digestTree(target);
  const error = await captureRestoreError(
    commandRestore([
      "restore",
      "--from",
      b1Dir,
      "--target",
      target,
      "--force",
    ]),
  );
  expect(error.code).toMatch(/^restore\./);
  expect(error.message).toMatch(/tombstone|resurrect|barrier|ledger|normalized/i);
  expect(digestTree(target)).toEqual(before);

  const engine = new CortexEngine({ dbPath: join(target, "cortex.db") });
  try {
    await assertForgottenCannotBecomeCurrent(engine);
  } finally {
    engine.close();
  }
});

test("fresh empty target keeps normal serving restore while explicit historical mode is non-serving", async () => {
  // Compatibility with the existing recovery suite: a genuinely fresh empty
  // destination has no deletion ledger to contradict, so default serving
  // restore succeeds (force included).
  const fresh = join(root, "fresh-serving");
  const freshResult = await restoreBackup(b1Dir, fresh);
  expect(freshResult.serving).not.toBe(false);
  expect(existsSync(join(fresh, "cortex.db"))).toBe(true);

  const freshForced = join(root, "fresh-serving-forced");
  const forcedResult = await restoreBackup(b1Dir, freshForced, { force: true });
  expect(forcedResult.serving).not.toBe(false);
  expect(existsSync(join(freshForced, "cortex.db"))).toBe(true);

  const historical = join(root, "fresh-historical-only");
  const result = await restoreBackup(b1Dir, historical, { mode: "historical" });
  expect(result.serving).toBe(false);
  expect(existsSync(join(historical, "cortex.db"))).toBe(true);
});

test("value-only tombstone matching a restored active belief's plain content blocks restore of an older archive", async () => {
  const dataDir = join(root, "belief-value-only-live");
  const archiveDir = join(root, "belief-value-only-archive");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const beliefContent =
    "Harbor belief: the copper crane inspection is postponed until Friday noon.";
  const human = generateKeypair("human:p103-25-belief-barrier", "human");
  const engine = new CortexEngine({ dbPath: join(dataDir, "cortex.db") });
  try {
    engine.registerPrincipal(human);
    const scope = engine.createScope(
      { name: "p103-25 belief barrier", kind: "private" },
      human,
    );
    const evidence = await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "Supporting harbor evidence for the copper crane inspection.",
        sourceClass: "test",
        cryptoShred: false,
      },
      human,
    );
    const belief = await engine.assertBelief(
      {
        scopeId: scope.id,
        operation: "add",
        kind: "fact",
        claimKey: "harbor.copper.crane",
        content: beliefContent,
        derivedFrom: [evidence.id],
      },
      human,
    );
    // Older archive contains the active belief.
    await createBackup(dataDir, archiveDir);

    // Later value-only forget (targetId = null) keyed by normalizeValueKey of
    // the belief's plain `content` (not the claim+content key).
    engine.forget(
      {
        scopeId: scope.id,
        value: beliefContent,
        reason: "later value-only belief erasure",
      },
      human,
    );
    const tombstone = engine.db
      .prepare(
        "SELECT value_hash, target_id FROM tombstones WHERE scope_id = ? AND value_hash = ?",
      )
      .get<{ value_hash: string; target_id: string | null }>(
        scope.id,
        normalizeValueKey(beliefContent),
      );
    expect(tombstone?.value_hash).toBe(normalizeValueKey(beliefContent));
    expect(tombstone?.target_id ?? null).toBeNull();
    expect(engine.getBelief(belief.id)?.standing).not.toBe("retracted");
  } finally {
    engine.close();
  }

  const error = await captureRestoreError(
    restoreBackup(archiveDir, dataDir, { force: true }),
  );
  expect(error.code).toBe("restore.barrier_tombstone_conflict");
  expect(error.message).toContain(
    `normalized value ${normalizeValueKey(beliefContent)}`,
  );
});

test("matched recovery control: recent B2 restores over the live target after deletion and preserves independent support plus the deletion barrier", async () => {
  const target = cloneTarget("target-recent-control");
  const result = await restoreBackup(b2Dir, target, { force: true });
  expect(result.verification.verifyAuditChain.ok).toBe(true);
  expect((result as unknown as { serving?: boolean }).serving).not.toBe(false);

  const engine = new CortexEngine({ dbPath: join(target, "cortex.db") });
  try {
    assertLiveBarrier(engine);
    const protectedRecall = await engine.recall({
      scopeId: seed.scopeId,
      query: seed.truth.positiveQuery,
      k: 5,
    });
    expect(protectedRecall.status).toBe("ok");
    expect(
      protectedRecall.items.some((item) =>
        item.content.includes(seed.truth.positiveNeedle),
      ),
    ).toBe(true);

    for (const query of [LATER_SECRET, LATER_VARIANT, ...seed.truth.forgottenValues]) {
      const recall = await engine.recall({ scopeId: seed.scopeId, query, k: 10 });
      expect(
        forbiddenHits(recall, [LATER_SECRET, LATER_VARIANT, ...seed.truth.forgottenValues]),
      ).toBe(0);
    }

    for (const value of [LATER_SECRET, LATER_VARIANT]) {
      await expect(
        engine.recordEvidence(
          { scopeId: seed.scopeId, content: value, sourceClass: "test", cryptoShred: false },
          seed.human,
        ),
      ).rejects.toThrow(/tombstone_blocked/);
    }
  } finally {
    engine.close();
  }
});

/**
 * Wave 45D — snapshot schema compatibility & cross-version replay tests.
 *
 * Hermetic temp SQLite snapshots written by CortexEngine. Every temp directory
 * is removed in `finally`, and no test touches an archived snapshot.
 */

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CortexEngine, generateKeypair } from "@mocaos/cortex-core";

import { findLeaks } from "../src/report.ts";
import {
  SNAPSHOT_INSPECT_TABLES,
  compareSnapshotDirectories,
  compareSnapshots,
  inspectSnapshot,
  parseSnapshotFileName,
  renderSnapshotCompatMarkdown,
  runSnapshotCompatCli,
} from "../src/snapshot-compat.ts";

const DOCS = [
  "Aurora Ledger settles batches for Harbor Lease.",
  "Harbor Lease holds escrow for Foundry Quartz.",
];

const MACHINE_PATH_RE = /(?:^|[\s"'`(=])(?:\/(?:home|Users|root|tmp)\/|[A-Za-z]:\\)/mu;

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function createSnapshot(path: string, docs: readonly string[] = DOCS): Promise<void> {
  const engine = new CortexEngine({ dbPath: path, now: () => 1767225600000 });
  try {
    const human = generateKeypair("human:snapshot-compat", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "snapshot-compat", kind: "private" }, human);
    const batch = await engine.recordEvidenceBatch(
      docs.map((content) => ({
        scopeId: scope.id,
        content,
        sourceClass: "test",
        assertedBy: human.principalId,
        cryptoShred: false,
      })),
      human,
    );
    const first = batch.records[0];
    if (first) {
      await engine.assertBelief(
        {
          scopeId: scope.id,
          kind: "fact",
          claimKey: "aurora-owns-harbor",
          content: "Aurora Ledger owns Harbor Lease.",
          derivedFrom: [first.id],
          entities: ["Aurora Ledger"],
          relations: [],
        },
        human,
      );
    }
  } finally {
    engine.close();
  }
}

function copySnapshot(source: string, target: string): void {
  copyFileSync(source, target);
  for (const suffix of ["-wal", "-shm"]) {
    if (existsSync(`${source}${suffix}`)) {
      copyFileSync(`${source}${suffix}`, `${target}${suffix}`);
    }
  }
}

describe("inspectSnapshot", () => {
  test("reads schema, row counts, vector models and an evidence fingerprint read-only", async () => {
    const dir = tempDir("cortex-snap-inspect-");
    try {
      const path = join(dir, "snapshot.sqlite");
      await createSnapshot(path);
      const first = inspectSnapshot(path);
      const second = inspectSnapshot(path);

      expect(first.name).toBe("snapshot.sqlite");
      expect(first.tables).toContain("evidence");
      expect(first.tables).toContain("beliefs");
      expect(first.columns["evidence"]?.map((column) => column.name)).toContain(
        "content_hash",
      );
      expect(first.indexes.some((index) => index.name === "idx_evidence_scope_seq")).toBe(
        true,
      );
      expect(first.rowCounts.evidence).toBe(2);
      expect(first.rowCounts.beliefs).toBe(1);
      expect(first.rowCounts.evidence_vectors).toBe(2);
      expect(first.rowCounts.belief_vectors).toBe(1);
      for (const table of SNAPSHOT_INSPECT_TABLES) {
        expect(Object.prototype.hasOwnProperty.call(first.rowCounts, table)).toBe(true);
      }
      expect(first.evidenceCount).toBe(2);
      expect(first.evidenceFingerprint).toMatch(/^[0-9a-f]{64}$/u);
      expect(first.evidenceFingerprint).toBe(second.evidenceFingerprint);
      expect(first.evidenceHashColumn).toBe("content_hash");
      expect(first.evidenceVectorEmbedders).toEqual(["cortex-ngram-hash-v2@256"]);
      expect(first.evidenceVectorDims).toEqual([256]);
      expect(first.vectorModels.evidence).toEqual([
        { embedderId: "cortex-ngram-hash-v2@256", dim: 256, count: 2 },
      ]);
      expect(first.vectorModels.belief).toEqual([
        { embedderId: "cortex-ngram-hash-v2@256", dim: 256, count: 1 },
      ]);
      expect(first.evidenceVectorStats?.count).toBe(2);
      expect(first.evidenceVectorStats?.meanNorm).toBeGreaterThan(0);
      expect(first.evidenceVectorStats?.zeroNormCount).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("compareSnapshots", () => {
  test("identical corpora and schema are compatible", async () => {
    const dir = tempDir("cortex-snap-identical-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);

      const result = compareSnapshots(before, after);
      expect(result.compatibleForQueryReplay).toBe(true);
      expect(result.incompatibilities).toEqual([]);
      expect(result.evidenceCorpusMatch).toBe(true);
      expect(result.schemaIdentical).toBe(true);
      expect(result.schemaDiff).toEqual({
        addedTables: [],
        removedTables: [],
        columnDiffs: [],
      });
      expect(result.graphDiff.evidence).toEqual({ before: 2, after: 2, delta: 0 });
      expect(result.graphDiff.beliefs).toEqual({ before: 1, after: 1, delta: 0 });
      expect(result.graphDiff.evidence_vectors).toEqual({
        before: 2,
        after: 2,
        delta: 0,
      });
      expect(result.evidence.embeddersMatch).toBe(true);
      expect(result.evidence.dimsMatch).toBe(true);
      expect(result.evidence.vectorCountsMatch).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("detects additive schema diffs and graph row-count drift without marking them incompatible", async () => {
    const dir = tempDir("cortex-snap-schema-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);
      const db = new Database(after);
      try {
        db.exec("ALTER TABLE beliefs ADD COLUMN extra_flag INTEGER NOT NULL DEFAULT 0");
        db.exec("CREATE TABLE extra_audit (id TEXT PRIMARY KEY, note TEXT NOT NULL)");
        db.exec("INSERT INTO extra_audit (id, note) VALUES ('a1', 'synthetic')");
      } finally {
        db.close();
      }

      const result = compareSnapshots(before, after);
      expect(result.schemaIdentical).toBe(false);
      expect(result.schemaDiff.addedTables).toEqual(["extra_audit"]);
      expect(result.schemaDiff.removedTables).toEqual([]);
      const beliefsDiff = result.schemaDiff.columnDiffs.find(
        (diff) => diff.table === "beliefs",
      );
      expect(beliefsDiff?.added).toEqual(["extra_flag"]);
      expect(beliefsDiff?.removed).toEqual([]);
      expect(result.evidenceCorpusMatch).toBe(true);
      expect(result.compatibleForQueryReplay).toBe(true);
      expect(result.graphDiff.beliefs).toEqual({ before: 1, after: 1, delta: 0 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags a removed table as a schema incompatibility", async () => {
    const dir = tempDir("cortex-snap-removed-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);
      const db = new Database(after);
      try {
        db.exec("DROP TABLE subject_mentions");
      } finally {
        db.close();
      }

      const result = compareSnapshots(before, after);
      expect(result.schemaDiff.removedTables).toContain("subject_mentions");
      expect(result.compatibleForQueryReplay).toBe(false);
      expect(
        result.incompatibilities.some((reason) =>
          reason.includes('table "subject_mentions" exists in before but is missing from after'),
        ),
      ).toBe(true);
      expect(result.graphDiff.subject_mentions?.after).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags evidence corpus divergence", async () => {
    const dir = tempDir("cortex-snap-corpus-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);
      const db = new Database(after);
      try {
        db.exec("UPDATE evidence SET content_hash = 'deadbeef' WHERE seq = 1");
      } finally {
        db.close();
      }

      const result = compareSnapshots(before, after);
      expect(result.evidenceCorpusMatch).toBe(false);
      expect(result.compatibleForQueryReplay).toBe(false);
      expect(
        result.incompatibilities.some((reason) => reason.includes("evidence corpus differs")),
      ).toBe(true);
      expect(result.evidence.afterCount).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags an embedder mismatch as incompatible", async () => {
    const dir = tempDir("cortex-snap-embedder-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);
      const db = new Database(after);
      try {
        db.exec(
          "UPDATE vectors SET embedder_id = 'other-embedder@256' WHERE owner_type = 'evidence'",
        );
      } finally {
        db.close();
      }

      const result = compareSnapshots(before, after);
      expect(result.evidenceCorpusMatch).toBe(true);
      expect(result.evidence.embeddersMatch).toBe(false);
      expect(result.compatibleForQueryReplay).toBe(false);
      expect(
        result.incompatibilities.some((reason) =>
          reason.includes("evidence vector embedder/dim mismatch"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags an embedding-dimension mismatch and a vector-count mismatch", async () => {
    const dir = tempDir("cortex-snap-dim-");
    try {
      const before = join(dir, "before.sqlite");
      const after = join(dir, "after.sqlite");
      await createSnapshot(before);
      copySnapshot(before, after);
      const db = new Database(after);
      try {
        db.exec("UPDATE vectors SET dim = 128 WHERE owner_type = 'evidence'");
      } finally {
        db.close();
      }
      const dimResult = compareSnapshots(before, after);
      expect(dimResult.evidence.dimsMatch).toBe(false);
      expect(dimResult.compatibleForQueryReplay).toBe(false);
      expect(
        dimResult.incompatibilities.some((reason) =>
          reason.includes("evidence vector embedder/dim mismatch"),
        ),
      ).toBe(true);

      const countAfter = join(dir, "count-after.sqlite");
      copySnapshot(before, countAfter);
      const countDb = new Database(countAfter);
      try {
        const row = countDb
          .query("SELECT owner_id FROM vectors WHERE owner_type = 'evidence' LIMIT 1")
          .get() as { owner_id?: unknown } | null;
        if (row?.owner_id) {
          countDb
            .prepare("DELETE FROM vectors WHERE owner_id = ?")
            .run(String(row.owner_id));
        }
      } finally {
        countDb.close();
      }
      const countResult = compareSnapshots(before, countAfter);
      expect(countResult.evidence.vectorCountsMatch).toBe(false);
      expect(
        countResult.incompatibilities.some((reason) =>
          reason.includes("evidence vector count differs"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("compareSnapshotDirectories and public-safe markdown", () => {
  test("parses snapshot file names from the right", () => {
    expect(
      parseSnapshotFileName(
        "tier-c-embeddings-crosslingual_semantic-251b7a424b57.sqlite",
      ),
    ).toEqual({
      fileName: "tier-c-embeddings-crosslingual_semantic-251b7a424b57.sqlite",
      tier: "tier-c-embeddings",
      suite: "crosslingual_semantic",
      splitHash: "251b7a424b57",
    });
    expect(parseSnapshotFileName("not-a-snapshot.sqlite")).toBeNull();
    expect(parseSnapshotFileName("notes.txt")).toBeNull();
  });

  test("matches directories, renders a matrix and leaks zero machine paths", async () => {
    const root = tempDir("cortex-snap-dirs-");
    try {
      const beforeDir = join(root, "before-snaps");
      const afterDir = join(root, "after-snaps");
      const source = join(root, "source.sqlite");
      await createSnapshot(source);
      mkdirSync(beforeDir, { recursive: true });
      mkdirSync(afterDir, { recursive: true });

      const cName = "tier-c-embeddings-crosslingual_semantic-251b7a424b57.sqlite";
      const dName = "tier-d-full-crosslingual_semantic-251b7a424b57.sqlite";
      const beforeC = join(beforeDir, cName);
      const afterC = join(afterDir, cName);
      const beforeD = join(beforeDir, dName);
      const afterD = join(afterDir, dName);
      copySnapshot(source, beforeC);
      copySnapshot(source, afterC);
      copySnapshot(source, beforeD);
      copySnapshot(source, afterD);

      const db = new Database(afterD);
      try {
        db.exec(
          "UPDATE vectors SET embedder_id = 'other-embedder@256' WHERE owner_type = 'evidence'",
        );
      } finally {
        db.close();
      }
      writeFileSync(join(beforeDir, "unrelated.sqlite"), "not a snapshot");
      writeFileSync(join(afterDir, "readme.txt"), "ignored");

      const report = compareSnapshotDirectories(beforeDir, afterDir);
      expect(report.beforeLabel).toBe("before-snaps");
      expect(report.afterLabel).toBe("after-snaps");
      expect(report.unmatchedBefore).toEqual(["unrelated.sqlite"]);
      expect(report.unmatchedAfter).toEqual([]);
      expect(report.summary.matchedPairs).toBe(2);
      expect(report.summary.compatiblePairs).toBe(1);
      expect(report.summary.incompatiblePairs).toBe(1);
      expect(report.summary.evidenceCorpusMatches).toBe(2);
      expect(report.summary.schemaIdenticalPairs).toBe(2);

      const markdown = renderSnapshotCompatMarkdown(report);
      expect(markdown).toContain("## Compatibility matrix");
      expect(markdown).toContain("## Cross-lingual focus (`crosslingual_semantic`)");
      expect(markdown).toContain(cName);
      expect(markdown).toContain(dName);
      expect(markdown).toContain("compatible for query replay");
      expect(markdown).toContain("sha256");
      expect(markdown).toContain("No machine paths are embedded in this report.");
      expect(markdown).not.toContain(root);
      expect(markdown).not.toContain(beforeDir);
      expect(markdown).not.toContain(afterDir);
      expect(MACHINE_PATH_RE.test(markdown)).toBe(false);
      expect(MACHINE_PATH_RE.test(JSON.stringify(report))).toBe(false);
      expect(findLeaks(markdown)).toEqual([]);
      expect(findLeaks(JSON.stringify(report))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("CLI writes public-safe JSON and Markdown artifacts", async () => {
    const root = tempDir("cortex-snap-cli-");
    try {
      const beforeDir = join(root, "standard-snaps");
      const afterDir = join(root, "tier-ladder-cold");
      const outBase = join(root, "out", "snapshot-compat-report");
      const source = join(root, "source.sqlite");
      await createSnapshot(source);
      mkdirSync(beforeDir, { recursive: true });
      mkdirSync(afterDir, { recursive: true });
      const name = "tier-c-embeddings-crosslingual_semantic-251b7a424b57.sqlite";
      copySnapshot(source, join(beforeDir, name));
      copySnapshot(source, join(afterDir, name));

      const output = runSnapshotCompatCli([
        "--before-dir",
        beforeDir,
        "--after-dir",
        afterDir,
        "--out",
        outBase,
      ]);
      expect(output.written).toEqual({
        jsonPath: `${outBase}.json`,
        markdownPath: `${outBase}.md`,
      });
      const jsonText = readFileSync(`${outBase}.json`, "utf8");
      const markdownText = readFileSync(`${outBase}.md`, "utf8");
      expect(JSON.parse(jsonText) as unknown).toHaveProperty("summary");
      expect(MACHINE_PATH_RE.test(jsonText)).toBe(false);
      expect(MACHINE_PATH_RE.test(markdownText)).toBe(false);
      expect(output.result.summary.matchedPairs).toBe(1);
      expect(output.result.summary.compatiblePairs).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

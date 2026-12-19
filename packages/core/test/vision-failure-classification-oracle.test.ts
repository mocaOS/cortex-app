/**
 * Wave V (oracle) — V3 failure classification, additive lazy migration and
 * queue-coverage invariants for the core vision store.
 *
 * The pre-V tree has no `failure_code` / `failure_class` columns and every
 * `failed` row is treated as retryable forever. These tests are written from
 * the V contract only and intentionally fail on v2.1.1:
 *
 *  1. an old `vision_images` table (without the two new columns) is readable
 *     without DDL: coverage/document counts/list/count treat legacy `failed`
 *     rows as retryable unknowns (`failureClass: null`, never inferred from
 *     `"HTTP 400"` prose); the first write adds the columns and existing legacy
 *     rows keep `failure_class = NULL`;
 *  2. 8,117 captioned + 97 skipped + 1 permanent failed + 0 pending is settled
 *     (`visionSettled: true`) yet not complete (`visionComplete: false`);
 *  3. a zero-image scope (and an absent vision table) is neither complete nor
 *     settled;
 *  4. `markCaptioned` clears `failure_code` / `failure_class`;
 *  5. `listPendingImages` and `countPendingImages` agree for `includeFailed`,
 *     `retryImageId`, `sourceUri` and >200-row paging (permanent rows excluded
 *     from bulk retry, explicit id still selects one failed row);
 *  6. `listFailedImages` returns a bounded, sanitized, scope-isolated sample;
 *  7. strict `forget()` cascades failed image rows, blobs and captions.
 */

import { afterAll, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  generateKeypair,
  openDatabase,
  readVisionCoverage,
  readVisionDocumentCounts,
  sha256Hex,
  VisionStore,
  type DatabaseHandle,
  type EvidenceRecord,
  type PrincipalKeypair,
  type VisionImageRecord,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:v3-oracle";
const SCOPE_B = "scope:v3-oracle-b";
const DOC_A = "upload://v3-oracle/doc-a.pdf";
const DOC_B = "upload://v3-oracle/doc-b.pdf";
const LEAK_BASE64 = Buffer.from("CORPUS-IMAGE-BYTES-SHOULD-NOT-LEAK").toString("base64");

const dbs: DatabaseHandle[] = [];
const engines: CortexEngine[] = [];

afterAll(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
});

/* --------------------------------------------------------------- old schema */

/** Exact v2.1.1 `vision_images` DDL: no failure_code / failure_class columns. */
const OLD_VISION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS vision_images (
  id TEXT PRIMARY KEY,
  scope_id TEXT NOT NULL,
  parent_evidence_id TEXT NOT NULL,
  parent_source_uri TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  page_number INTEGER,
  media_name TEXT,
  byte_length INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  derived_evidence_id TEXT,
  error TEXT,
  media_key_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_status
  ON vision_images (scope_id, status);
CREATE INDEX IF NOT EXISTS idx_vision_images_scope_doc
  ON vision_images (scope_id, parent_source_uri);
CREATE TABLE IF NOT EXISTS vision_blobs (
  scope_id TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  data_b64 TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, image_sha256)
);
CREATE TABLE IF NOT EXISTS vision_captions (
  scope_id TEXT NOT NULL,
  image_sha256 TEXT NOT NULL,
  model_id TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  caption_json TEXT NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, image_sha256, model_id, prompt_hash)
);
`;

function newDb(): DatabaseHandle {
  const db = openDatabase(":memory:");
  dbs.push(db);
  return db;
}

function columnNames(db: DatabaseHandle, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all<{ name: string }>()
    .map((row) => row.name);
}

function tableNames(db: DatabaseHandle): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>()
    .map((row) => row.name);
}

function count(db: DatabaseHandle, sql: string, ...params: (string | number)[]): number {
  return Number(db.prepare(sql).get<{ n: number }>(...params)?.n ?? 0);
}

interface OldRow {
  id: string;
  scopeId?: string;
  sha: string;
  sourceUri?: string;
  status: string;
  error?: string | null;
  parentEvidenceId?: string;
  createdAt?: number;
}

function insertOldRow(db: DatabaseHandle, row: OldRow): void {
  db.prepare(
    `INSERT INTO vision_images
       (id, scope_id, parent_evidence_id, parent_source_uri, image_sha256, mime_type,
        byte_length, status, derived_evidence_id, error, media_key_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'image/jpeg', 1024, ?, NULL, ?, NULL, ?, ?)`,
  ).run(
    row.id,
    row.scopeId ?? SCOPE,
    row.parentEvidenceId ?? "ev_parent_old",
    row.sourceUri ?? DOC_A,
    row.sha,
    row.status,
    row.error ?? null,
    row.createdAt ?? NOW,
    row.createdAt ?? NOW,
  );
}

interface NewRow {
  id: string;
  scopeId?: string;
  sha: string;
  sourceUri?: string;
  status: string;
  failureCode?: string | null;
  failureClass?: string | null;
  error?: string | null;
  parentEvidenceId?: string;
  createdAt?: number;
}

function insertNewRow(db: DatabaseHandle, row: NewRow): void {
  db.prepare(
    `INSERT INTO vision_images
       (id, scope_id, parent_evidence_id, parent_source_uri, image_sha256, mime_type,
        byte_length, status, derived_evidence_id, error, media_key_id, created_at, updated_at,
        failure_code, failure_class)
     VALUES (?, ?, ?, ?, ?, 'image/jpeg', 1024, ?, NULL, ?, NULL, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.scopeId ?? SCOPE,
    row.parentEvidenceId ?? "ev_parent_new",
    row.sourceUri ?? DOC_A,
    row.sha,
    row.status,
    row.error ?? null,
    row.createdAt ?? NOW,
    row.createdAt ?? NOW,
    row.failureCode ?? null,
    row.failureClass ?? null,
  );
}

interface FailureSample {
  id?: string;
  imageId?: string;
  sourceUri?: string;
  failureCode?: string | null;
  failureClass?: string | null;
  message?: string;
  error?: string;
  [key: string]: unknown;
}

interface ExtendedStore {
  listFailedImages?(scopeId: string, options?: Record<string, unknown>): FailureSample[];
  countPendingImages(
    scopeId: string,
    options?: { sourceUri?: string; includeFailed?: boolean; retryImageId?: string },
  ): number;
  listPendingImages(
    scopeId: string,
    options?: {
      sourceUri?: string;
      limit?: number;
      includeFailed?: boolean;
      offset?: number;
      afterId?: string;
      retryImageId?: string;
    },
  ): Array<VisionImageRecord & { failureCode?: string | null; failureClass?: string | null }>;
}

function extended(store: VisionStore): ExtendedStore {
  return store as unknown as ExtendedStore;
}

function recordId(row: { id?: string; imageId?: string }): string {
  return String(row.id ?? row.imageId ?? "");
}

/* ---------------------------------------------- 1. lazy additive migration */

describe("V3 — additive lazy migration", () => {
  test("old-schema reads work without DDL and treat legacy failed rows as retryable unknowns", () => {
    const db = newDb();
    db.exec(OLD_VISION_SCHEMA_SQL);
    insertOldRow(db, {
      id: "vi_old_pending",
      sha: sha256Hex("old-pending"),
      sourceUri: DOC_A,
      status: "pending",
    });
    insertOldRow(db, {
      id: "vi_old_failed",
      sha: sha256Hex("old-failed"),
      sourceUri: DOC_A,
      status: "failed",
      // Deliberate prose bait: classification must never be inferred from it.
      error: "llm.http_error: vision endpoint answered HTTP 400 invalid_image permanent 0x99",
    });
    insertOldRow(db, {
      id: "vi_old_failed_doc_b",
      sha: sha256Hex("old-failed-b"),
      sourceUri: DOC_B,
      status: "failed",
      error: "legacy failure",
    });

    const beforeTables = tableNames(db);
    const beforeColumns = columnNames(db, "vision_images");
    expect(beforeColumns).not.toContain("failure_code");
    expect(beforeColumns).not.toContain("failure_class");

    // ---- every read is side-effect free on the old schema ----
    const coverage = readVisionCoverage(db, SCOPE) as unknown as Record<string, unknown>;
    expect(coverage.imagesTotal).toBe(3);
    expect(coverage.imagesPending).toBe(1);
    expect(coverage.imagesFailed).toBe(2);
    expect(coverage.imagesFailedRetryable).toBe(2);
    expect(coverage.imagesFailedPermanent).toBe(0);
    expect(coverage.visionComplete).toBe(false);
    expect(coverage.visionSettled).toBe(false);

    const docCounts = readVisionDocumentCounts(db, SCOPE, [DOC_A, DOC_B]) as unknown as Map<
      string,
      Record<string, unknown>
    >;
    expect(docCounts.get(DOC_A)).toMatchObject({
      imagesTotal: 2,
      imagesFailed: 1,
      imagesFailedRetryable: 1,
      imagesFailedPermanent: 0,
    });
    expect(docCounts.get(DOC_B)).toMatchObject({
      imagesTotal: 1,
      imagesFailed: 1,
      imagesFailedRetryable: 1,
      imagesFailedPermanent: 0,
    });

    const store = new VisionStore(db, { now: () => NOW });
    const ext = extended(store);
    expect(store.countPendingImages(SCOPE)).toBe(1);
    expect(ext.countPendingImages(SCOPE, { includeFailed: true })).toBe(3);

    const pendingOnly = store.listPendingImages(SCOPE);
    expect(pendingOnly.map((row) => row.id)).toEqual(["vi_old_pending"]);
    const withFailed = ext.listPendingImages(SCOPE, { includeFailed: true });
    expect(withFailed).toHaveLength(3);
    for (const row of withFailed) {
      expect(row.failureClass ?? null).toBeNull();
    }

    // A bounded failure sample must be readable on the old schema too, with
    // legacy rows still reported as unknown/retryable.
    expect(typeof ext.listFailedImages).toBe("function");
    const sample = ext.listFailedImages?.(SCOPE) ?? [];
    expect(sample.length).toBeGreaterThanOrEqual(2);
    for (const entry of sample) {
      expect(entry.failureClass ?? null).toBeNull();
    }

    // Reads never mutated the schema.
    expect(tableNames(db)).toEqual(beforeTables);
    expect(columnNames(db, "vision_images")).toEqual(beforeColumns);
  });

  test("first write adds failure_code/failure_class; existing legacy failed rows stay NULL (null = retryable, never inferred from HTTP 400 prose)", () => {
    const db = newDb();
    db.exec(OLD_VISION_SCHEMA_SQL);
    insertOldRow(db, {
      id: "vi_legacy_failed",
      sha: sha256Hex("legacy-failed"),
      sourceUri: DOC_A,
      status: "failed",
      error: "llm.http_error: vision endpoint answered HTTP 400 provider_specific_fields invalid_image",
    });
    insertOldRow(db, {
      id: "vi_legacy_pending",
      sha: sha256Hex("legacy-pending"),
      sourceUri: DOC_A,
      status: "pending",
    });

    const store = new VisionStore(db, { now: () => NOW });
    store.markFailed("vi_legacy_pending", "llm.http_error: vision endpoint answered HTTP 503", NOW + 5);

    const columns = columnNames(db, "vision_images");
    expect(columns).toContain("failure_code");
    expect(columns).toContain("failure_class");

    const legacy = db
      .prepare(
        `SELECT status, error, failure_code, failure_class
           FROM vision_images WHERE id = 'vi_legacy_failed'`,
      )
      .get<{
        status: string;
        error: string | null;
        failure_code: string | null;
        failure_class: string | null;
      }>();
    expect(legacy?.status).toBe("failed");
    expect(legacy?.failure_class).toBeNull();
    expect(legacy?.failure_code).toBeNull();

    const coverage = readVisionCoverage(db, SCOPE) as unknown as Record<string, unknown>;
    expect(coverage.imagesFailed).toBe(2);
    expect(coverage.imagesFailedPermanent).toBe(0);
    expect(coverage.imagesFailedRetryable).toBe(2);
    expect(coverage.visionSettled).toBe(false);

    // registerImage is also a valid lazy write upgrade path.
    const db2 = newDb();
    db2.exec(OLD_VISION_SCHEMA_SQL);
    insertOldRow(db2, {
      id: "vi_legacy_failed_2",
      sha: sha256Hex("legacy-failed-2"),
      status: "failed",
      error: "old HTTP 400 prose",
    });
    const store2 = new VisionStore(db2, { now: () => NOW });
    store2.registerImage({
      scopeId: SCOPE,
      parentEvidenceId: "ev_parent_old",
      parentSourceUri: DOC_A,
      imageSha256: sha256Hex("new-pending"),
      mimeType: "image/png",
      byteLength: 16,
      now: NOW + 10,
    });
    expect(columnNames(db2, "vision_images")).toContain("failure_code");
    expect(columnNames(db2, "vision_images")).toContain("failure_class");
    const legacy2 = db2
      .prepare("SELECT failure_class FROM vision_images WHERE id = 'vi_legacy_failed_2'")
      .get<{ failure_class: string | null }>();
    expect(legacy2?.failure_class).toBeNull();
  });
});

/* -------------------------------------- 2. permanent vs transient accounting */

describe("V3 — coverage accounting", () => {
  test("8117 captioned + 97 skipped + 1 permanent failed + 0 pending → settled, incomplete, permanent=1", () => {
    const db = newDb();
    const store = new VisionStore(db, { now: () => NOW });
    store.ensureSchema();

    const captioned = 8117;
    const skipped = 97;
    db.transaction(() => {
      const stmt = db.prepare(
        `INSERT INTO vision_images
           (id, scope_id, parent_evidence_id, parent_source_uri, image_sha256, mime_type,
            byte_length, status, derived_evidence_id, error, created_at, updated_at,
            failure_code, failure_class)
         VALUES (?, ?, ?, ?, ?, 'image/png', 64, ?, ?, ?, ?, ?, ?, ?)`,
      );
      let index = 0;
      for (; index < captioned; index += 1) {
        stmt.run(
          `vi_cap_${index}`,
          SCOPE,
          "ev_parent_bulk",
          DOC_A,
          sha256Hex(`cap-${index}`),
          "captioned",
          `ev_derived_${index}`,
          null,
          NOW + index,
          NOW + index,
          null,
          null,
        );
      }
      for (let s = 0; s < skipped; s += 1, index += 1) {
        stmt.run(
          `vi_skip_${s}`,
          SCOPE,
          "ev_parent_bulk",
          DOC_A,
          sha256Hex(`skip-${s}`),
          "skipped_low_signal",
          null,
          "low_signal",
          NOW + index,
          NOW + index,
          null,
          null,
        );
      }
      stmt.run(
        "vi_perm_0",
        SCOPE,
        "ev_parent_bulk",
        DOC_A,
        sha256Hex("perm-0"),
        "failed",
        null,
        "invalid_image: Unsupported marker type 0x99",
        NOW + index,
        NOW + index,
        "vision.invalid_image",
        "permanent",
      );
    });

    const coverage = readVisionCoverage(db, SCOPE) as unknown as Record<string, unknown>;
    expect(coverage.documentsWithImages).toBe(1);
    expect(coverage.imagesTotal).toBe(8215);
    expect(coverage.imagesCaptioned).toBe(8117);
    expect(coverage.imagesSkippedLowSignal).toBe(97);
    expect(coverage.imagesFailed).toBe(1);
    expect(coverage.imagesPending).toBe(0);
    expect(coverage.imagesFailedRetryable).toBe(0);
    expect(coverage.imagesFailedPermanent).toBe(1);
    expect(coverage.visionComplete).toBe(false);
    expect(coverage.visionSettled).toBe(true);

    const docCounts = readVisionDocumentCounts(db, SCOPE, [DOC_A]) as unknown as Map<
      string,
      Record<string, unknown>
    >;
    expect(docCounts.get(DOC_A)).toMatchObject({
      imagesTotal: 8215,
      imagesCaptioned: 8117,
      imagesSkippedLowSignal: 97,
      imagesFailed: 1,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 1,
    });

    // Bulk selection/count exclude the permanent failure.
    const ext = extended(store);
    expect(ext.listPendingImages(SCOPE, { includeFailed: true })).toEqual([]);
    expect(ext.countPendingImages(SCOPE, { includeFailed: true })).toBe(0);
  });

  test("zero-image scope and absent table are neither complete nor settled", () => {
    const emptyDb = newDb();
    const noTables = readVisionCoverage(emptyDb, SCOPE) as unknown as Record<string, unknown>;
    expect(noTables.imagesTotal).toBe(0);
    expect(noTables.visionComplete).toBe(false);
    expect(noTables.visionSettled).toBe(false);
    expect(noTables.imagesFailedRetryable).toBe(0);
    expect(noTables.imagesFailedPermanent).toBe(0);

    const db = newDb();
    const store = new VisionStore(db, { now: () => NOW });
    store.ensureSchema();
    const zero = readVisionCoverage(db, "scope:zero-images") as unknown as Record<string, unknown>;
    expect(zero.imagesTotal).toBe(0);
    expect(zero.visionComplete).toBe(false);
    expect(zero.visionSettled).toBe(false);
    expect(zero.imagesFailedRetryable).toBe(0);
    expect(zero.imagesFailedPermanent).toBe(0);

    const docZero = readVisionDocumentCounts(db, "scope:zero-images", [DOC_A]);
    expect(docZero.size).toBe(0);
  });

  test("markCaptioned clears failure_code and failure_class", () => {
    const db = newDb();
    const store = new VisionStore(db, { now: () => NOW });
    store.ensureSchema();
    insertNewRow(db, {
      id: "vi_repair_me",
      sha: sha256Hex("repair-me"),
      sourceUri: DOC_A,
      status: "failed",
      failureCode: "vision.invalid_image",
      failureClass: "permanent",
      error: "invalid_image: Unsupported marker type 0x99",
    });
    store.markCaptioned("vi_repair_me", "ev_repaired_caption", NOW + 20);

    const row = db
      .prepare(
        `SELECT status, derived_evidence_id, error, failure_code, failure_class
           FROM vision_images WHERE id = 'vi_repair_me'`,
      )
      .get<{
        status: string;
        derived_evidence_id: string | null;
        error: string | null;
        failure_code: string | null;
        failure_class: string | null;
      }>();
    expect(row?.status).toBe("captioned");
    expect(row?.derived_evidence_id).toBe("ev_repaired_caption");
    expect(row?.failure_code).toBeNull();
    expect(row?.failure_class).toBeNull();
    expect(row?.error).toBeNull();

    const coverage = readVisionCoverage(db, SCOPE) as unknown as Record<string, unknown>;
    expect(coverage.imagesFailed).toBe(0);
    expect(coverage.imagesFailedPermanent).toBe(0);
    expect(coverage.imagesFailedRetryable).toBe(0);
    expect(coverage.visionSettled).toBe(true);
    expect(coverage.visionComplete).toBe(true);
  });
});

/* ------------------------------------- 3. list/count selection parity + paging */

describe("V3 — pending list/count selection parity", () => {
  test("includeFailed, retryImageId and sourceUri agree between list and count, including >200-row paging", () => {
    const db = newDb();
    const store = new VisionStore(db, { now: () => NOW });
    store.ensureSchema();

    insertNewRow(db, { id: "vi_p1", sha: sha256Hex("p1"), sourceUri: DOC_A, status: "pending" });
    insertNewRow(db, { id: "vi_p2", sha: sha256Hex("p2"), sourceUri: DOC_A, status: "pending" });
    insertNewRow(db, { id: "vi_pb1", sha: sha256Hex("pb1"), sourceUri: DOC_B, status: "pending" });
    insertNewRow(db, {
      id: "vi_transient",
      sha: sha256Hex("transient"),
      sourceUri: DOC_A,
      status: "failed",
      failureCode: "llm.http_error",
      failureClass: "transient",
      error: "vision endpoint answered HTTP 503",
    });
    insertNewRow(db, {
      id: "vi_legacy",
      sha: sha256Hex("legacy"),
      sourceUri: DOC_A,
      status: "failed",
      failureCode: null,
      failureClass: null,
      error: "legacy HTTP 400 prose",
    });
    insertNewRow(db, {
      id: "vi_permanent",
      sha: sha256Hex("permanent"),
      sourceUri: DOC_B,
      status: "failed",
      failureCode: "vision.invalid_image",
      failureClass: "permanent",
      error: "invalid_image: Unsupported marker type 0x99",
    });
    insertNewRow(db, {
      id: "vi_scope_b_failed",
      scopeId: SCOPE_B,
      sha: sha256Hex("scope-b-failed"),
      sourceUri: DOC_A,
      status: "failed",
      failureCode: "vision.invalid_image",
      failureClass: "permanent",
    });

    const ext = extended(store);
    const assertParity = (
      options: Parameters<ExtendedStore["listPendingImages"]>[1],
      expectedIds: string[],
      label: string,
    ): void => {
      const list = ext.listPendingImages(SCOPE, options);
      const ids = list.map((row) => row.id).sort();
      const counter = ext.countPendingImages(SCOPE, options as { sourceUri?: string; includeFailed?: boolean; retryImageId?: string });
      expect({ label, ids }).toEqual({ label, ids: [...expectedIds].sort() });
      expect({ label, count: counter }).toEqual({ label, count: expectedIds.length });
    };

    assertParity(undefined, ["vi_p1", "vi_p2", "vi_pb1"], "pending");
    assertParity({ sourceUri: DOC_A }, ["vi_p1", "vi_p2"], "pending-doc-a");
    assertParity({ sourceUri: DOC_B }, ["vi_pb1"], "pending-doc-b");
    assertParity(
      { includeFailed: true },
      ["vi_p1", "vi_p2", "vi_pb1", "vi_transient", "vi_legacy"],
      "includeFailed",
    );
    assertParity(
      { includeFailed: true, sourceUri: DOC_A },
      ["vi_p1", "vi_p2", "vi_transient", "vi_legacy"],
      "includeFailed-doc-a",
    );
    assertParity({ includeFailed: true, sourceUri: DOC_B }, ["vi_pb1"], "includeFailed-doc-b");
    assertParity({ retryImageId: "vi_permanent" }, ["vi_permanent"], "retryImageId-permanent");
    assertParity({ retryImageId: "vi_transient" }, ["vi_transient"], "retryImageId-transient");
    assertParity({ retryImageId: "vi_unknown" }, [], "retryImageId-unknown");
    assertParity({ retryImageId: "vi_scope_b_failed" }, [], "retryImageId-foreign-scope");

    // >200-item paging: pending and includeFailed drain without duplicates,
    // and the final drained total equals the count reader's answer.
    const pageScope = "scope:v3-oracle-pages";
    db.transaction(() => {
      for (let index = 0; index < 205; index += 1) {
        insertNewRow(db, {
          id: `vi_page_${index}`,
          scopeId: pageScope,
          sha: sha256Hex(`page-${index}`),
          sourceUri: index % 2 === 0 ? DOC_A : DOC_B,
          status: "pending",
          createdAt: NOW + index,
        });
      }
      for (let index = 0; index < 3; index += 1) {
        insertNewRow(db, {
          id: `vi_page_failed_${index}`,
          scopeId: pageScope,
          sha: sha256Hex(`page-failed-${index}`),
          sourceUri: DOC_A,
          status: "failed",
          failureCode: "llm.http_error",
          failureClass: "transient",
          createdAt: NOW + 1000 + index,
        });
      }
      insertNewRow(db, {
        id: "vi_page_permanent",
        scopeId: pageScope,
        sha: sha256Hex("page-permanent"),
        sourceUri: DOC_A,
        status: "failed",
        failureCode: "vision.invalid_image",
        failureClass: "permanent",
        createdAt: NOW + 2000,
      });
    });

    const pageExt = extended(store);
    const drain = (
      options: { includeFailed?: boolean; sourceUri?: string },
      limit: number,
    ): Array<VisionImageRecord & { failureCode?: string | null; failureClass?: string | null }> => {
      const collected: Array<
        VisionImageRecord & { failureCode?: string | null; failureClass?: string | null }
      > = [];
      let offset = 0;
      for (;;) {
        const page = pageExt.listPendingImages(pageScope, { ...options, limit, offset });
        if (page.length === 0) break;
        collected.push(...page);
        offset += page.length;
        if (page.length < limit) break;
      }
      return collected;
    };

    const pendingAll = drain({}, 60);
    expect(pendingAll).toHaveLength(205);
    expect(new Set(pendingAll.map((row) => row.id)).size).toBe(205);
    expect(pageExt.countPendingImages(pageScope)).toBe(205);

    const withFailedAll = drain({ includeFailed: true }, 80);
    expect(withFailedAll).toHaveLength(208);
    expect(new Set(withFailedAll.map((row) => row.id)).size).toBe(208);
    expect(withFailedAll.some((row) => row.id === "vi_page_permanent")).toBe(false);
    expect(pageExt.countPendingImages(pageScope, { includeFailed: true })).toBe(208);

    const docA = drain({ includeFailed: true, sourceUri: DOC_A }, 50);
    expect(pageExt.countPendingImages(pageScope, { includeFailed: true, sourceUri: DOC_A })).toBe(
      docA.length,
    );
    expect(docA.every((row) => row.parentSourceUri === DOC_A)).toBe(true);
    expect(docA.some((row) => row.id === "vi_page_permanent")).toBe(false);
  });
});

/* ------------------------------------------- 4. bounded failure sample + isolation */

describe("V3 — listFailedImages", () => {
  test("returns a bounded, sanitized, scope-isolated diagnostic sample", () => {
    const db = newDb();
    const store = new VisionStore(db, { now: () => NOW });
    store.ensureSchema();
    const ext = extended(store);
    expect(typeof ext.listFailedImages).toBe("function");

    const leakyError =
      `litellm.BadRequestError: OpenAIException invalid JPEG: Unsupported marker type 0x99 ` +
      `https://secret.internal/v1 sk-secret-123 raw=${LEAK_BASE64}`;

    db.transaction(() => {
      for (let index = 0; index < 250; index += 1) {
        insertNewRow(db, {
          id: `vi_fail_${index}`,
          sha: sha256Hex(`fail-${index}`),
          sourceUri: DOC_A,
          status: "failed",
          failureCode: index % 2 === 0 ? "vision.invalid_image" : "llm.http_error",
          failureClass: index % 2 === 0 ? "permanent" : "transient",
          error: leakyError,
          createdAt: NOW + index,
        });
      }
      insertNewRow(db, {
        id: "vi_fail_other_1",
        scopeId: SCOPE_B,
        sha: sha256Hex("other-fail-1"),
        sourceUri: DOC_B,
        status: "failed",
        failureCode: "vision.invalid_image",
        failureClass: "permanent",
        error: "invalid_image: Unsupported marker type 0x99",
      });
      insertNewRow(db, {
        id: "vi_fail_other_2",
        scopeId: SCOPE_B,
        sha: sha256Hex("other-fail-2"),
        sourceUri: DOC_B,
        status: "failed",
        failureCode: "llm.http_error",
        failureClass: "transient",
        error: "http 503",
      });
    });

    const sample = ext.listFailedImages?.(SCOPE) ?? [];
    expect(sample.length).toBeGreaterThan(0);
    expect(sample.length).toBeLessThan(250);
    const ids = sample.map(recordId);
    expect(ids.every((id) => !id.includes("other"))).toBe(true);

    const serialized = JSON.stringify(sample);
    expect(serialized).not.toContain("https://");
    expect(serialized).not.toContain("sk-secret-123");
    expect(serialized).not.toContain(LEAK_BASE64);
    expect(serialized).not.toContain("provider_specific_fields");
    expect(serialized).toContain("invalid_image");
    for (const entry of sample) {
      for (const value of Object.values(entry)) {
        if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(500);
      }
    }

    const other = ext.listFailedImages?.(SCOPE_B) ?? [];
    expect(other).toHaveLength(2);
    expect(other.map(recordId).sort()).toEqual(["vi_fail_other_1", "vi_fail_other_2"]);
    expect(JSON.stringify(other)).not.toContain("vi_fail_0");

    expect(ext.listFailedImages?.("scope:no-failures") ?? []).toEqual([]);
  });
});

/* ------------------------------------------- 5. strict forget cascade on failed rows */

describe("V3 — strict forget cascade scrubs failed rows, blobs and captions", () => {
  test("forget(parent) removes a permanent failed image row plus its blob and cached caption", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    engines.push(engine);
    const human: PrincipalKeypair = generateKeypair("human:v3-oracle", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: SCOPE, name: "v3 oracle", kind: "team" }, human);
    const doc = (await engine.recordEvidence(
      {
        scopeId: scope.id,
        content: "Parent document carrying one permanently failed figure.",
        sourceUri: DOC_A,
        sourceClass: "upload",
      },
      human,
    )) as EvidenceRecord;

    const sha = sha256Hex("failed-figure");
    const image = engine.visionStore.registerImage({
      scopeId: scope.id,
      parentEvidenceId: doc.id,
      parentSourceUri: DOC_A,
      imageSha256: sha,
      mimeType: "image/jpeg",
      byteLength: 512,
      dataBase64: LEAK_BASE64,
      mediaName: "failed-figure.jpg",
      now: NOW,
    });
    engine.visionStore.markFailed(image.id, "invalid_image: Unsupported marker type 0x99", NOW + 1);
    engine.db
      .prepare(
        `UPDATE vision_images
            SET failure_code = 'vision.invalid_image', failure_class = 'permanent'
          WHERE id = ?`,
      )
      .run(image.id);
    engine.visionStore.putCachedCaption({
      scopeId: scope.id,
      imageSha256: sha,
      modelId: "oracle-vision",
      promptHash: "prompt-v1",
      captionJson: JSON.stringify({ title: "Unused caption" }),
      inputTokens: 3,
      outputTokens: 2,
      now: NOW + 2,
    });

    // Positive controls before the forget.
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scope.id)).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scope.id)).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scope.id)).toBe(1);
    const before = readVisionCoverage(engine.db, scope.id) as unknown as Record<string, unknown>;
    expect(before.imagesFailedPermanent).toBe(1);
    expect(before.visionSettled).toBe(true);

    engine.forget(
      {
        scopeId: scope.id,
        evidenceId: doc.id,
        reason: "strict forget cascade of failed image",
        cryptoShred: true,
      },
      human,
    );

    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scope.id)).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scope.id)).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scope.id)).toBe(0);
    const after = readVisionCoverage(engine.db, scope.id) as unknown as Record<string, unknown>;
    expect(after.imagesTotal).toBe(0);
    expect(after.imagesFailed).toBe(0);
    expect(after.imagesFailedRetryable).toBe(0);
    expect(after.imagesFailedPermanent).toBe(0);
    expect(after.visionComplete).toBe(false);
    expect(after.visionSettled).toBe(false);
    expect(extended(engine.visionStore).listFailedImages?.(scope.id) ?? []).toEqual([]);
  });
});

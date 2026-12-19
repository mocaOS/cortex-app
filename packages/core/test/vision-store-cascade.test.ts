/**
 * V1b — vision provenance, caption cache, document vision coverage and the
 * strict evidence→evidence deletion cascade.
 *
 * The contracts pinned here:
 *
 *  1. **Additive, lazily created storage.** A fresh engine carries no
 *     `vision_images` / `vision_blobs` / `vision_captions` table; a *read*
 *     (`getScopeVisionCoverage`, `listScopeDocuments`, `/health`-style probes)
 *     answers zeros without creating anything; the first vision *write* creates
 *     exactly those three tables and no core column moves.
 *  2. **Registration, backfill blobs, pending queue, caption cache.**
 *     Idempotent deterministic ids, EXIF-clean raster bytes kept per
 *     `(scope, content hash)`, a `sourceUri`-filtered pending queue and a caption
 *     cache keyed by `(image_sha256, model_id, prompt_hash)`.
 *  3. **Strict evidence→evidence cascade on `forget()` AND
 *     `forgetEvidenceBatch()`.** A derived evidence row follows the chunk it was
 *     derived from in the SAME transaction: tombstoned, crypto-shredded, dropped
 *     from FTS/vectors/auto links, scrubbed out of the vision layer together
 *     with any then-orphaned blob **and cached caption**, and its beliefs
 *     retracted. `supersedeEvidence()` runs the same closure without the ban.
 *  4. **Counterfactual survival (`OB-08`).** Forgetting document A never takes
 *     document B's evidence, B's image row, the shared blob or the still-cached
 *     caption B needs; a derived row with any live evidence parent survives.
 *  5. **Document coverage.** `GET /v1/documents` reports per-document vision
 *     counts and a scope `coverage.vision` whose `visionComplete` is independent
 *     of the text `graphComplete`, before and after captioning and after a
 *     forget.
 *  6. **No core `process.env` read.** The new store never touches the
 *     environment (the `arch.env_budget` invariant stays untouched).
 *  7. **Content-level erasure (`OB-10`) and DAG hygiene.** Once the last
 *     document referencing an image hash is erased, its caption plaintext and
 *     raster bytes are gone in the same transaction; a `child → parent` edge
 *     that would close a cycle is refused with `derivation.cycle`; and a
 *     connection that probed the database before the vision tables existed sees
 *     them as soon as another connection creates them.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  countCanonicalScopeDocuments,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  openDatabase,
  sha256Hex,
  visionImageIdFor,
  VisionStore,
  type DatabaseHandle,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "../src/index.ts";
import { issueDeletionCertificate, verifyDeletionCertificate } from "../src/deletion-cert.ts";
import { listScopeDocuments } from "../src/graph-queries.ts";
import { CortexError } from "../src/types.ts";

const NOW = 1_700_000_000_000;
const SCOPE = "scope:v1b-vision";
const DOC_A = "upload://vision/doc-a.pdf";
const DOC_B = "upload://vision/doc-b.pdf";

const ENGINES: CortexEngine[] = [];

interface Fixture {
  engine: CortexEngine;
  human: PrincipalKeypair;
  scopeId: string;
}

function setup(): Fixture {
  const engine = new CortexEngine({ now: () => NOW });
  ENGINES.push(engine);
  const human = generateKeypair("human:v1b-vision", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: SCOPE, name: "vision", kind: "team" }, human);
  return { engine, human, scopeId: scope.id };
}

afterAll(() => {
  for (const engine of ENGINES) engine.close();
});

function count(db: DatabaseHandle, sql: string, ...params: (string | number)[]): number {
  return Number(db.prepare(sql).get<{ n: number }>(...params)?.n ?? 0);
}

function tableNames(db: DatabaseHandle): string[] {
  return db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all<{ name: string }>()
    .map((row) => row.name);
}

/** Content hash of the clean raster bytes (opaque to the store). */
function imageSha(label: string): string {
  return sha256Hex(`raster:${label}`);
}

function imageBase64(label: string): string {
  return Buffer.from(`PNG-RASTER:${label}`, "utf8").toString("base64");
}

function encryptionKeys(db: DatabaseHandle, evidenceId: string): number {
  return count(db, "SELECT COUNT(*) AS n FROM encryption_keys WHERE evidence_id = ?", evidenceId);
}

async function recordDoc(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  content: string,
  sourceClass = "upload",
): Promise<EvidenceRecord> {
  return engine.recordEvidence({ scopeId, content, sourceUri, sourceClass }, human);
}

// ---------------------------------------------------------------------------
// 1 — additive storage, registration, blobs, pending queue, caption cache
// ---------------------------------------------------------------------------

describe("vision store", () => {
  test("is additive: no table before a write, exactly three after, no core column moves", async () => {
    const { engine, scopeId, human } = setup();
    const doc = await recordDoc(engine, human, scopeId, DOC_A, "A document with one embedded figure.");
    const evidenceColumns = engine.db
      .prepare("PRAGMA table_info(evidence)")
      .all<{ name: string }>()
      .map((row) => row.name)
      .sort();
    const before = tableNames(engine.db);

    // ---- reads never create anything ----
    expect(engine.visionStore.hasSchema()).toBe(false);
    expect(engine.visionStore.getScopeVisionCoverage(scopeId)).toEqual({
      documentsWithImages: 0,
      imagesTotal: 0,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
      imagesPending: 0,
      visionComplete: false,
      visionSettled: false,
    });
    expect(engine.visionStore.listPendingImages(scopeId)).toEqual([]);
    expect(engine.visionStore.getImageBlob(scopeId, imageSha("a"))).toBeUndefined();
    expect(engine.visionStore.getCachedCaption(scopeId, imageSha("a"), "m", "p")).toBeUndefined();
    expect(engine.visionStore.scrubEvidence(scopeId, [doc.id])).toBe(0);
    // A read-only listing must not create the tables either.
    listScopeDocuments(engine.db, scopeId);
    expect(tableNames(engine.db)).toEqual(before);
    expect(before).not.toContain("vision_images");

    // ---- the first write creates exactly the three additive tables ----
    engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: doc.id,
      parentSourceUri: DOC_A,
      imageSha256: imageSha("a"),
      mimeType: "image/png",
      byteLength: 12,
      now: NOW,
    });
    const after = tableNames(engine.db);
    expect(after.filter((name) => !before.includes(name)).sort()).toEqual([
      "vision_blobs",
      "vision_captions",
      "vision_images",
    ]);
    expect(engine.visionStore.hasSchema()).toBe(true);
    expect(
      engine.db
        .prepare("PRAGMA table_info(evidence)")
        .all<{ name: string }>()
        .map((row) => row.name)
        .sort(),
    ).toEqual(evidenceColumns);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("registers images idempotently, keeps backfill blobs, queues pending work and caches captions", async () => {
    const { engine, human, scopeId } = setup();
    const docA = await recordDoc(engine, human, scopeId, DOC_A, "Doc A carries two embedded figures.");
    const docB = await recordDoc(engine, human, scopeId, DOC_B, "Doc B carries one embedded figure.");
    const store = engine.visionStore;

    const shaA1 = imageSha("A1");
    const shaA2 = imageSha("A2");
    const shaB1 = imageSha("B1");

    const first = store.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: shaA1,
      mimeType: "image/png",
      byteLength: 321,
      width: 640,
      height: 480,
      pageNumber: 1,
      mediaName: "figure-1.png",
      dataBase64: imageBase64("A1"),
      now: NOW,
    });
    // Deterministic id: same (scope, document, bytes, page) → same row.
    expect(first.id).toBe(visionImageIdFor(scopeId, DOC_A, shaA1, 1));
    expect(first.id).toStartWith("vi_");
    expect(first.status).toBe("pending");

    const replay = store.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: shaA1,
      mimeType: "image/png",
      byteLength: 321,
      width: 640,
      height: 480,
      pageNumber: 1,
      mediaName: "figure-1.png",
      dataBase64: imageBase64("A1"),
      now: NOW + 5,
    });
    expect(replay.id).toBe(first.id);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images")).toBe(1);

    const second = store.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: shaA2,
      mimeType: "image/jpeg",
      byteLength: 64,
      pageNumber: 2,
      now: NOW + 1,
    });
    const third = store.registerImage({
      scopeId,
      parentEvidenceId: docB.id,
      parentSourceUri: DOC_B,
      imageSha256: shaB1,
      mimeType: "image/png",
      byteLength: 99,
      dataBase64: imageBase64("B1"),
      now: NOW + 2,
    });

    // ---- pending queue ----
    expect(store.listPendingImages(scopeId).map((row) => row.id)).toEqual([
      first.id,
      second.id,
      third.id,
    ]);
    expect(
      store.listPendingImages(scopeId, { sourceUri: DOC_A }).map((row) => row.id),
    ).toEqual([first.id, second.id]);
    expect(store.listPendingImages(scopeId, { limit: 1 }).map((row) => row.id)).toEqual([first.id]);
    expect(store.listPendingImages(scopeId, { sourceUri: "upload://nope" })).toEqual([]);
    expect(store.listPendingImages("scope:other")).toEqual([]);

    // ---- backfill blobs are content-addressed per scope ----
    expect(store.getImageBlob(scopeId, shaA1)).toEqual({
      mimeType: "image/png",
      dataBase64: imageBase64("A1"),
      byteLength: 321,
    });
    // Registered without bytes → no blob, honest undefined.
    expect(store.getImageBlob(scopeId, shaA2)).toBeUndefined();
    expect(store.getImageBlob("scope:other", shaA1)).toBeUndefined();

    // ---- caption cache keyed by (sha, model, prompt) ----
    const promptHash = sha256Hex("caption-prompt@v1");
    const captionJson = JSON.stringify({ text: "A red square on a white field.", tags: ["square"] });
    expect(store.getCachedCaption(scopeId, shaA1, "openai/gpt-vision", promptHash)).toBeUndefined();
    store.putCachedCaption({
      scopeId,
      imageSha256: shaA1,
      modelId: "openai/gpt-vision",
      promptHash,
      captionJson,
      inputTokens: 120,
      outputTokens: 18,
      now: NOW,
    });
    const cached = store.getCachedCaption(scopeId, shaA1, "openai/gpt-vision", promptHash);
    expect(cached?.captionJson).toBe(captionJson);
    expect(cached?.inputTokens).toBe(120);
    expect(cached?.outputTokens).toBe(18);
    // A different model, a different prompt or a different scope must re-caption.
    expect(store.getCachedCaption(scopeId, shaA1, "other/vision-v2", promptHash)).toBeUndefined();
    expect(
      store.getCachedCaption(scopeId, shaA1, "openai/gpt-vision", sha256Hex("caption-prompt@v2")),
    ).toBeUndefined();
    expect(
      store.getCachedCaption("scope:other", shaA1, "openai/gpt-vision", promptHash),
    ).toBeUndefined();
    // Re-captioning the same key overwrites in place.
    store.putCachedCaption({
      scopeId,
      imageSha256: shaA1,
      modelId: "openai/gpt-vision",
      promptHash,
      captionJson: JSON.stringify({ text: "refined" }),
      inputTokens: 130,
      outputTokens: 20,
      now: NOW + 1,
    });
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions")).toBe(1);
    expect(store.getCachedCaption(scopeId, shaA1, "openai/gpt-vision", promptHash)?.captionJson).toBe(
      JSON.stringify({ text: "refined" }),
    );

    // ---- status transitions drive the queue and the coverage ----
    const captionEvidence = await recordDoc(
      engine,
      human,
      scopeId,
      `${DOC_A}#page=1`,
      "Caption: a red square on a white field.",
      "vision_caption",
    );
    store.markCaptioned(first.id, captionEvidence.id, NOW + 10);
    expect(store.getImage(first.id)?.status).toBe("captioned");
    expect(store.getImage(first.id)?.derivedEvidenceId).toBe(captionEvidence.id);
    store.markSkippedLowSignal(second.id, "flat-colour page furniture", NOW + 11);
    store.markFailed(third.id, "vision endpoint returned 503", NOW + 12);
    expect(store.getImage(third.id)?.status).toBe("failed");
    expect(store.getImage(third.id)?.error).toContain("503");

    expect(store.listPendingImages(scopeId)).toEqual([]);
    expect(store.listPendingImages(scopeId, { includeFailed: true }).map((row) => row.id)).toEqual([
      third.id,
    ]);

    const coverage = store.getScopeVisionCoverage(scopeId);
    expect(coverage).toEqual({
      documentsWithImages: 2,
      imagesTotal: 3,
      imagesCaptioned: 1,
      imagesSkippedLowSignal: 1,
      imagesFailed: 1,
      imagesFailedRetryable: 1,
      imagesFailedPermanent: 0,
      imagesPending: 0,
      // a `failed` image is NOT terminal, so the scope is not vision-complete
      visionComplete: false,
      visionSettled: false,
    });

    // A retry that succeeds makes the scope vision-complete.
    store.markCaptioned(third.id, captionEvidence.id, NOW + 13);
    expect(store.getScopeVisionCoverage(scopeId)).toMatchObject({
      imagesCaptioned: 2,
      imagesFailed: 0,
      visionComplete: true,
    });
  });

  test("a second connection on the same database sees tables another connection created", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-vision-two-conn-"));
    const dbPath = join(dir, "cortex.db");
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    const earlyDb = openDatabase(dbPath);
    const lateDb = openDatabase(dbPath);
    try {
      const human = generateKeypair("human:v1b-two-conn", "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope({ id: "scope:v1b-two-conn", name: "two conn", kind: "team" }, human);
      const doc = await recordDoc(engine, human, scope.id, DOC_A, "Two-connection document body.");

      // A handle that probed *before* the tables existed must not pin a
      // permanent "no vision layer" verdict on itself.
      const earlyStore = new VisionStore(earlyDb, { now: () => NOW });
      expect(earlyStore.hasSchema()).toBe(false);
      expect(earlyStore.getScopeVisionCoverage(scope.id).imagesTotal).toBe(0);

      engine.visionStore.registerImage({
        scopeId: scope.id,
        parentEvidenceId: doc.id,
        parentSourceUri: DOC_A,
        imageSha256: imageSha("two-conn"),
        mimeType: "image/png",
        byteLength: 16,
        now: NOW,
      });

      // Same handle, after another connection created the tables: visible now.
      expect(earlyStore.hasSchema()).toBe(true);
      expect(earlyStore.getScopeVisionCoverage(scope.id).imagesTotal).toBe(1);
      expect(earlyStore.listPendingImages(scope.id)).toHaveLength(1);

      // A connection opened after the write sees them immediately as well.
      const lateStore = new VisionStore(lateDb, { now: () => NOW });
      expect(lateStore.hasSchema()).toBe(true);
      expect(lateStore.getCachedCaption(scope.id, imageSha("two-conn"), "m", "p")).toBeUndefined();
    } finally {
      earlyDb.close();
      lateDb.close();
      engine.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2 — strict evidence→evidence cascade on BOTH forget paths
// ---------------------------------------------------------------------------

interface CascadeFixture extends Fixture {
  doc: EvidenceRecord;
  caption: EvidenceRecord;
  beliefId: string;
  imageId: string;
  sha: string;
}

async function seededCascade(): Promise<CascadeFixture> {
  const fixture = setup();
  const { engine, human, scopeId } = fixture;
  const doc = await recordDoc(
    engine,
    human,
    scopeId,
    DOC_A,
    "Quarterly report body. The hero figure on page 1 plots revenue by month.",
  );
  const caption = await recordDoc(
    engine,
    human,
    scopeId,
    `${DOC_A}#page=1`,
    "Caption: a bar chart of monthly revenue, one bar highlighted in amber.",
    "vision_caption",
  );
  engine.linkEvidenceDerivation(scopeId, caption.id, doc.id, "strict");
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind: "fact",
      claimKey: "vision.chart.revenue",
      content: "The page-1 figure is a bar chart of monthly revenue.",
      derivedFrom: [caption.id],
      quotes: ["Caption: a bar chart of monthly revenue"],
    },
    human,
  );
  const sha = imageSha("doc-a-page-1");
  const image = engine.visionStore.registerImage({
    scopeId,
    parentEvidenceId: doc.id,
    parentSourceUri: DOC_A,
    imageSha256: sha,
    mimeType: "image/png",
    byteLength: 512,
    pageNumber: 1,
    derivedEvidenceId: caption.id,
    dataBase64: imageBase64("doc-a-page-1"),
    now: NOW,
  });
  return { ...fixture, doc, caption, beliefId: belief.id, imageId: image.id, sha };
}

function expectCascadeScrubbed(fixture: CascadeFixture, result: {
  retractedEvidenceIds: string[];
  retractedBeliefIds: string[];
  cryptoShredded: boolean;
}): void {
  const { engine, scopeId, doc, caption, beliefId } = fixture;
  expect([...result.retractedEvidenceIds].sort()).toEqual([caption.id, doc.id].sort());
  expect(result.cryptoShredded).toBe(true);
  for (const evidenceId of [doc.id, caption.id]) {
    expect(engine.getEvidence(evidenceId)?.status).toBe("retracted");
    expect(engine.getEvidence(evidenceId)?.content).toBeNull();
    // Crypto-shredded: the per-record AES key is gone, so the plaintext is
    // unrecoverable even by the engine itself.
    expect(encryptionKeys(engine.db, evidenceId)).toBe(0);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", evidenceId),
    ).toBe(0);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?", evidenceId),
    ).toBe(0);
  }
  // The belief that cited the derived evidence cascaded with it.
  expect(result.retractedBeliefIds).toContain(beliefId);
  expect(engine.getBeliefRow(beliefId)?.standing).toBe("retracted");
  // Vision layer: the image row and its now-orphaned blob are scrubbed.
  expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scopeId)).toBe(0);
  expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(0);
  expect(engine.visionStore.getScopeVisionCoverage(scopeId).imagesTotal).toBe(0);
  expect(engine.verifyAuditChain().ok).toBe(true);
}

describe("strict evidence→evidence cascade", () => {
  test("forget() retracts, crypto-shreds and scrubs a strictly derived evidence row", async () => {
    const fixture = await seededCascade();
    const { engine, human, scopeId, doc, caption } = fixture;

    // ---- positive controls before the forget ----
    expect(engine.getEvidence(caption.id)?.status).toBe("active");
    expect(encryptionKeys(engine.db, caption.id)).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scopeId)).toBe(1);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(1);

    // ---- act ----
    const result = engine.forget(
      { scopeId, evidenceId: doc.id, reason: "GDPR erasure of the source report", cryptoShred: true },
      human,
    );

    expectCascadeScrubbed(fixture, result);
    // Both rows got their own value-keyed tombstone.
    expect(result.tombstoneIds.length).toBeGreaterThanOrEqual(2);

    // ---- the signed deletion certificate still verifies ----
    const tombstoneId = result.tombstoneIds[0];
    expect(tombstoneId).toBeDefined();
    const cert = issueDeletionCertificate(engine, human, { tombstoneId: tombstoneId as string });
    expect(cert.cryptoShredded).toBe(true);
    expect(cert.auditChainVerified).toBe(true);
    expect(verifyDeletionCertificate(cert).valid).toBe(true);
    expect(verifyDeletionCertificate(cert, human.publicKeyPem).valid).toBe(true);
    // No deleted plaintext crosses into the certificate.
    expect(JSON.stringify(cert)).not.toContain("bar chart");
  });

  test("forgetEvidenceBatch() performs the identical evidence→evidence cascade", async () => {
    const fixture = await seededCascade();
    const { engine, human, scopeId, doc } = fixture;

    const result = engine.forgetEvidenceBatch(
      {
        scopeId,
        evidenceIds: [doc.id],
        reason: "bulk erasure of the source report",
        cryptoShred: true,
      },
      human,
    );

    expect(result.failedEvidenceIds).toEqual([]);
    expectCascadeScrubbed(fixture, result);
    expect(result.tombstoneIds.length).toBeGreaterThanOrEqual(2);
    expect(result.signature.length).toBeGreaterThan(0);
  });

  test("linkEvidenceDerivation validates both rows, the scope and self-reference", async () => {
    const { engine, human, scopeId } = setup();
    const parent = await recordDoc(engine, human, scopeId, DOC_A, "Parent chunk text for validation.");
    const child = await recordDoc(engine, human, scopeId, `${DOC_A}#p1`, "Child caption text.", "vision_caption");
    const otherScope = engine.createScope({ name: "other", kind: "team" }, human);
    const foreign = await recordDoc(
      engine,
      human,
      otherScope.id,
      "upload://vision/foreign.pdf",
      "Foreign document text.",
    );

    const code = (fn: () => void): string => {
      try {
        fn();
      } catch (err) {
        return (err as CortexError).code;
      }
      return "no_error";
    };

    expect(code(() => engine.linkEvidenceDerivation(scopeId, child.id, parent.id, "strict"))).toBe(
      "no_error",
    );
    expect(code(() => engine.linkEvidenceDerivation(scopeId, child.id, child.id))).toBe(
      "derivation.self_reference",
    );
    expect(code(() => engine.linkEvidenceDerivation(scopeId, "ev_missing", parent.id))).toBe(
      "derivation.child_not_found",
    );
    expect(code(() => engine.linkEvidenceDerivation(scopeId, child.id, "ev_missing"))).toBe(
      "derivation.parent_not_found",
    );
    expect(code(() => engine.linkEvidenceDerivation(scopeId, child.id, foreign.id))).toBe(
      "derivation.scope_mismatch",
    );
    // The one real edge landed in `derivations` as evidence→evidence.
    const edge = engine.db
      .prepare(
        `SELECT parent_type, edge_strength FROM derivations
          WHERE child_id = ? AND parent_id = ?`,
      )
      .get<{ parent_type: string; edge_strength: string }>(child.id, parent.id);
    expect(edge).toEqual({ parent_type: "evidence", edge_strength: "strict" });
  });

  test("linkEvidenceDerivation keeps the graph a DAG (derivation.cycle)", async () => {
    const { engine, human, scopeId } = setup();
    const a = await recordDoc(engine, human, scopeId, "upload://vision/dag-a.md", "Chunk A.");
    const b = await recordDoc(engine, human, scopeId, "upload://vision/dag-b.md", "Chunk B.");
    const c = await recordDoc(engine, human, scopeId, "upload://vision/dag-c.md", "Chunk C.");
    const d = await recordDoc(engine, human, scopeId, "upload://vision/dag-d.md", "Chunk D.");

    const code = (fn: () => void): string => {
      try {
        fn();
      } catch (err) {
        return (err as CortexError).code;
      }
      return "no_error";
    };

    // B is derived from A, C from B: A → B → C.
    expect(code(() => engine.linkEvidenceDerivation(scopeId, b.id, a.id))).toBe("no_error");
    expect(code(() => engine.linkEvidenceDerivation(scopeId, c.id, b.id))).toBe("no_error");

    // The direct reverse edge would close a two-node cycle.
    expect(code(() => engine.linkEvidenceDerivation(scopeId, a.id, b.id))).toBe("derivation.cycle");
    // A transitive cycle is refused too: A is already an ancestor of C.
    expect(code(() => engine.linkEvidenceDerivation(scopeId, a.id, c.id))).toBe(
      "derivation.cycle",
    );
    expect(code(() => engine.linkEvidenceDerivation(scopeId, a.id, c.id, "weak"))).toBe(
      "derivation.cycle",
    );
    // A fourth, unrelated chunk can still be derived from C.
    expect(code(() => engine.linkEvidenceDerivation(scopeId, d.id, c.id))).toBe("no_error");

    const evidenceEdges = engine.db
      .prepare(
        `SELECT child_id, parent_id FROM derivations
          WHERE scope_id = ? AND parent_type = 'evidence'
          ORDER BY child_id, parent_id`,
      )
      .all<{ child_id: string; parent_id: string }>(scopeId);
    expect(evidenceEdges.map((row) => [row.child_id, row.parent_id])).toEqual(
      [
        [b.id, a.id],
        [c.id, b.id],
        [d.id, c.id],
      ].sort((left, right) =>
        String(left[0]).localeCompare(String(right[0])) ||
        String(left[1]).localeCompare(String(right[1])),
      ),
    );
    // A cycle would also break the closure walk, which must stay finite.
    expect(engine.forget({ scopeId, evidenceId: a.id, reason: "rtbf", cryptoShred: true }, human)
      .retractedEvidenceIds.length).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// 3 — counterfactual survival
// ---------------------------------------------------------------------------

describe("counterfactual survival (OB-08)", () => {
  test("forgetting document A keeps document B's evidence, image row and shared blob", async () => {
    const { engine, human, scopeId } = setup();
    const docA = await recordDoc(engine, human, scopeId, DOC_A, "Doc A body text.");
    const docB = await recordDoc(engine, human, scopeId, DOC_B, "Doc B body text.");
    const capA = await recordDoc(engine, human, scopeId, `${DOC_A}#p1`, "Caption for doc A figure.", "vision_caption");
    const capB = await recordDoc(engine, human, scopeId, `${DOC_B}#p1`, "Caption for doc B figure.", "vision_caption");
    // A synthesis row supported strictly by A and *weakly* by B.
    const synthesis = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/synthesis.md",
      "Cross-document synthesis of the two figures.",
      "synthesis",
    );
    // A row corroborated only weakly by A — no dependency, but no other support.
    const weakOnly = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/weak-only.md",
      "A weakly corroborated aside.",
      "aside",
    );

    engine.linkEvidenceDerivation(scopeId, capA.id, docA.id, "strict");
    engine.linkEvidenceDerivation(scopeId, capB.id, docB.id, "strict");
    engine.linkEvidenceDerivation(scopeId, synthesis.id, docA.id, "strict");
    engine.linkEvidenceDerivation(scopeId, synthesis.id, docB.id, "weak");
    engine.linkEvidenceDerivation(scopeId, weakOnly.id, docA.id, "weak");

    // The SAME raster bytes embedded by both documents.
    const sharedSha = imageSha("shared-hero-figure");
    const imageA = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: sharedSha,
      mimeType: "image/png",
      byteLength: 2048,
      pageNumber: 1,
      derivedEvidenceId: capA.id,
      dataBase64: imageBase64("shared-hero-figure"),
      now: NOW,
    });
    const imageB = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: docB.id,
      parentSourceUri: DOC_B,
      imageSha256: sharedSha,
      mimeType: "image/png",
      byteLength: 2048,
      pageNumber: 1,
      derivedEvidenceId: capB.id,
      dataBase64: imageBase64("shared-hero-figure"),
      now: NOW,
    });
    expect(imageA.id).not.toBe(imageB.id);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(1);

    const result = engine.forget(
      { scopeId, evidenceId: docA.id, reason: "erasure of document A", cryptoShred: true },
      human,
    );

    // ---- A and its strict child and its weak-only orphan go ----
    expect([...result.retractedEvidenceIds].sort()).toEqual(
      [docA.id, capA.id, weakOnly.id].sort(),
    );
    // ---- B, B's derived caption and the cross-supported synthesis survive ----
    expect(result.retractedEvidenceIds).not.toContain(docB.id);
    expect(result.retractedEvidenceIds).not.toContain(capB.id);
    expect(result.retractedEvidenceIds).not.toContain(synthesis.id);
    for (const survivors of [docB, capB, synthesis]) {
      expect(engine.getEvidence(survivors.id)?.status).toBe("active");
    }
    expect(engine.getEvidence(weakOnly.id)?.status).toBe("retracted");

    // ---- exactly B's image row survives, and so does the shared blob ----
    const remaining = engine.db
      .prepare("SELECT id, scope_id, parent_source_uri, image_sha256 FROM vision_images WHERE scope_id = ?")
      .all<{ id: string; scope_id: string; parent_source_uri: string; image_sha256: string }>(scopeId);
    expect(remaining).toEqual([
      {
        id: imageB.id,
        scope_id: scopeId,
        parent_source_uri: DOC_B,
        image_sha256: sharedSha,
      },
    ]);
    expect(engine.visionStore.getImage(imageA.id)).toBeUndefined();
    expect(engine.visionStore.getImage(imageB.id)?.derivedEvidenceId).toBe(capB.id);
    expect(engine.visionStore.getImageBlob(scopeId, sharedSha)?.byteLength).toBe(2048);
    expect(engine.visionStore.getScopeVisionCoverage(scopeId)).toMatchObject({
      documentsWithImages: 1,
      imagesTotal: 1,
      visionComplete: false,
    });
    expect(engine.verifyAuditChain().ok).toBe(true);

    // ---- forgetting B afterwards takes the last reference and the blob ----
    engine.forget({ scopeId, evidenceId: docB.id, reason: "erasure of document B", cryptoShred: true }, human);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scopeId)).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(0);
    expect(engine.visionStore.getImageBlob(scopeId, sharedSha)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 3b — OB-10: caption plaintext is content-addressed and erased with the last
//      document that referenced its image
// ---------------------------------------------------------------------------

describe("vision caption erasure (OB-10)", () => {
  const CAPTION_PLAINTEXT =
    "CAPTION-PLAINTEXT-4f2a: Renate Hütter signs the 2026 contract in Frankfurt";

  test("a shared caption survives the first erasure and is scrubbed by the last one", async () => {
    const { engine, human, scopeId } = setup();
    const docA = await recordDoc(engine, human, scopeId, DOC_A, "Document A body with a shared figure.");
    const docB = await recordDoc(engine, human, scopeId, DOC_B, "Document B body with the same figure.");
    const sha = imageSha("shared-captioned-figure");
    const promptHash = sha256Hex("caption-prompt@v1");
    const modelId = "openai/gpt-vision";
    const captionJson = JSON.stringify({ text: CAPTION_PLAINTEXT, tags: ["contract"] });

    for (const doc of [docA, docB]) {
      engine.visionStore.registerImage({
        scopeId,
        parentEvidenceId: doc.id,
        parentSourceUri: doc.sourceUri ?? DOC_A,
        imageSha256: sha,
        mimeType: "image/png",
        byteLength: 4096,
        dataBase64: imageBase64("shared-captioned-figure"),
        now: NOW,
      });
    }
    engine.visionStore.putCachedCaption({
      scopeId,
      imageSha256: sha,
      modelId,
      promptHash,
      captionJson,
      inputTokens: 210,
      outputTokens: 24,
      now: NOW,
    });

    // ---- positive control: the caption plaintext really is on disk ----
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scopeId),
    ).toBe(1);
    expect(
      engine.db
        .prepare("SELECT caption_json FROM vision_captions WHERE scope_id = ? AND image_sha256 = ?")
        .get<{ caption_json: string }>(scopeId, sha)?.caption_json,
    ).toContain(CAPTION_PLAINTEXT);

    // ---- erasure of A: B still references the hash, so the cache survives ----
    engine.forget(
      { scopeId, evidenceId: docA.id, reason: "erasure of document A", cryptoShred: true },
      human,
    );
    expect(engine.visionStore.getCachedCaption(scopeId, sha, modelId, promptHash)?.captionJson).toBe(
      captionJson,
    );
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scopeId)).toBe(1);

    // ---- erasure of B: last reference gone → caption AND blob scrubbed ----
    engine.forget(
      { scopeId, evidenceId: docB.id, reason: "erasure of document B", cryptoShred: true },
      human,
    );
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scopeId),
    ).toBe(0);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE caption_json LIKE ?", `%${CAPTION_PLAINTEXT}%`),
    ).toBe(0);
    expect(engine.visionStore.getCachedCaption(scopeId, sha, modelId, promptHash)).toBeUndefined();
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(0);
    expect(engine.visionStore.getImageBlob(scopeId, sha)).toBeUndefined();
    // A caption cached under another prompt/model key for the same bytes goes too.
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE image_sha256 = ?", sha),
    ).toBe(0);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });

  test("a caption for bytes no surviving image row references is scrubbed with its parent", async () => {
    const { engine, human, scopeId } = setup();
    const doc = await recordDoc(engine, human, scopeId, DOC_A, "Single-document vision page.");
    const sha = imageSha("solo-figure");
    engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: doc.id,
      parentSourceUri: DOC_A,
      imageSha256: sha,
      mimeType: "image/png",
      byteLength: 1024,
      dataBase64: imageBase64("solo-figure"),
      now: NOW,
    });
    // Two cache keys for the same bytes: both are content-addressed, both go.
    for (const [modelId, promptHash] of [
      ["openai/gpt-vision", sha256Hex("caption-prompt@v1")],
      ["local/vision-mini", sha256Hex("caption-prompt@v2")],
    ] as const) {
      engine.visionStore.putCachedCaption({
        scopeId,
        imageSha256: sha,
        modelId,
        promptHash,
        captionJson: JSON.stringify({ text: `${CAPTION_PLAINTEXT} (${modelId})` }),
        now: NOW,
      });
    }
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scopeId),
    ).toBe(2);

    engine.forget(
      { scopeId, evidenceId: doc.id, reason: "single erasure", cryptoShred: true },
      human,
    );
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scopeId),
    ).toBe(0);
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE caption_json LIKE '%CAPTION-PLAINTEXT%'"),
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3c — supersedeEvidence() runs the same evidence→evidence closure
// ---------------------------------------------------------------------------

describe("supersede evidence cascade", () => {
  test("superseding a chunk retracts the derived evidence that lost its only parent", async () => {
    const { engine, human, scopeId } = setup();
    const parent = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/edited.md",
      "Revision 1 body text of the edited document.",
    );
    const otherChunk = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/other.md",
      "An unrelated chunk that also supports the shared caption.",
    );
    const orphan = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/edited.md#p1",
      "Caption of the revision-1 figure, derived only from revision 1.",
      "vision_caption",
    );
    const shared = await recordDoc(
      engine,
      human,
      scopeId,
      "upload://vision/shared-caption.md",
      "Caption supported by the edited chunk and an unrelated chunk.",
      "vision_caption",
    );
    engine.linkEvidenceDerivation(scopeId, orphan.id, parent.id, "strict");
    engine.linkEvidenceDerivation(scopeId, shared.id, parent.id, "strict");
    engine.linkEvidenceDerivation(scopeId, shared.id, otherChunk.id, "strict");

    const image = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: parent.id,
      parentSourceUri: "upload://vision/edited.md",
      imageSha256: imageSha("revision-1-page-1"),
      mimeType: "image/png",
      byteLength: 2048,
      pageNumber: 1,
      derivedEvidenceId: orphan.id,
      dataBase64: imageBase64("revision-1-page-1"),
      now: NOW,
    });

    const result = engine.supersedeEvidence(
      { scopeId, evidenceId: parent.id, reason: "file edited upstream" },
      human,
    );

    expect(result.supersededEvidenceId).toBe(parent.id);
    expect(engine.getEvidence(parent.id)?.status).toBe("retracted");
    // The orphaned derived row went with its only parent …
    expect(engine.getEvidence(orphan.id)?.status).toBe("retracted");
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM evidence_fts WHERE id = ?", orphan.id),
    ).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vectors WHERE owner_id = ?", orphan.id)).toBe(0);
    // … while the row with a second live evidence parent survives.
    expect(engine.getEvidence(shared.id)?.status).toBe("active");
    // An edit is not a ban: the derived row is not tombstoned either.
    expect(
      count(engine.db, "SELECT COUNT(*) AS n FROM tombstones WHERE target_id = ?", orphan.id),
    ).toBe(0);
    // The vision row of the replaced chunk AND of its derived caption authority
    // is scrubbed with it, and so is the now-orphaned blob.
    expect(engine.visionStore.getImage(image.id)).toBeUndefined();
    expect(engine.visionStore.getScopeVisionCoverage(scopeId).imagesTotal).toBe(0);
    expect(engine.visionStore.getImageBlob(scopeId, imageSha("revision-1-page-1"))).toBeUndefined();
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4 — document vision coverage on GET /v1/documents
// ---------------------------------------------------------------------------

describe("document vision coverage", () => {
  test("reports per-document vision counts and keeps graphComplete independent", async () => {
    const { engine, human, scopeId } = setup();
    const docA = await recordDoc(engine, human, scopeId, DOC_A, "Document A carries two figures.");
    const docB = await recordDoc(engine, human, scopeId, DOC_B, "Document B carries one figure.");

    const imageA1 = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: imageSha("cov-a1"),
      mimeType: "image/png",
      byteLength: 10,
      pageNumber: 1,
      now: NOW,
    });
    const imageA2 = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: docA.id,
      parentSourceUri: DOC_A,
      imageSha256: imageSha("cov-a2"),
      mimeType: "image/png",
      byteLength: 11,
      pageNumber: 2,
      now: NOW,
    });
    const imageB1 = engine.visionStore.registerImage({
      scopeId,
      parentEvidenceId: docB.id,
      parentSourceUri: DOC_B,
      imageSha256: imageSha("cov-b1"),
      mimeType: "image/png",
      byteLength: 12,
      now: NOW,
    });

    // ---- pending images, text not enriched: both halves incomplete ----
    let listing = listScopeDocuments(engine.db, scopeId);
    const docRowA = listing.documents.find((row) => row.sourceUri === DOC_A);
    const docRowB = listing.documents.find((row) => row.sourceUri === DOC_B);
    expect(docRowA?.vision).toEqual({
      imagesTotal: 2,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
    });
    expect(docRowB?.vision).toEqual({
      imagesTotal: 1,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
    });
    expect(listing.coverage.vision).toEqual({
      documentsWithImages: 2,
      imagesTotal: 3,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
      imagesPending: 3,
      visionComplete: false,
      visionSettled: false,
    });
    expect(listing.coverage.graphComplete).toBe(false);
    // A document without images never grows a `vision` field.
    const plainDoc = await recordDoc(engine, human, scopeId, "upload://vision/plain.md", "No figures here.");
    listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.documents.find((row) => row.sourceUri === "upload://vision/plain.md")?.vision).toBeUndefined();
    expect(plainDoc.id.length).toBeGreaterThan(0);

    // ---- all images terminal while text is still basic → vision complete,
    //      text NOT complete: the two flags are independent ----
    engine.visionStore.markCaptioned(imageA1.id, docA.id, NOW + 1);
    engine.visionStore.markSkippedLowSignal(imageA2.id, "page-number strip", NOW + 2);
    engine.visionStore.markCaptioned(imageB1.id, docB.id, NOW + 3);
    listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.coverage.vision).toMatchObject({
      imagesTotal: 3,
      imagesCaptioned: 2,
      imagesSkippedLowSignal: 1,
      imagesPending: 0,
      visionComplete: true,
    });
    expect(listing.coverage.graphComplete).toBe(false);
    expect(listing.documents.find((row) => row.sourceUri === DOC_A)?.vision).toEqual({
      imagesTotal: 2,
      imagesCaptioned: 1,
      imagesSkippedLowSignal: 1,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
    });

    // ---- text Tier D completes: graphComplete flips, vision stays complete ----
    for (const record of [docA, docB, plainDoc]) {
      engine.enrichmentStore.markEvidenceEnriched({
        evidenceId: record.id,
        scopeId,
        contentHash: record.contentHash,
        modelId: "mock/model-tier-d",
        entitiesExtracted: 1,
        relationsExtracted: 1,
        beliefsExtracted: 1,
        now: NOW,
      });
    }
    listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.coverage.graphComplete).toBe(true);
    expect(listing.coverage.vision?.visionComplete).toBe(true);

    // ---- forget document A: its row and its images go, B stays ----
    engine.forget(
      { scopeId, evidenceId: docA.id, reason: "erasure of document A", cryptoShred: true },
      human,
    );
    listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.documents.map((row) => row.sourceUri).sort()).toEqual(
      [DOC_B, "upload://vision/plain.md"].sort(),
    );
    expect(listing.coverage.vision).toEqual({
      documentsWithImages: 1,
      imagesTotal: 1,
      imagesCaptioned: 1,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
      imagesPending: 0,
      visionComplete: true,
      visionSettled: true,
    });
    // The text half is unaffected by the vision scrub and stays complete for the
    // documents that remain.
    expect(listing.coverage.graphComplete).toBe(true);
    expect(listing.coverage.totalDocuments).toBe(2);
  });

  test("a legacy database without the vision tables reports no vision block at all", async () => {
    const engine = new CortexEngine({ now: () => NOW });
    ENGINES.push(engine);
    const human = generateKeypair("human:v1b-legacy", "human");
    engine.registerPrincipal(human);
    const record = await engine.recordEvidence(
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content: "Legacy document without any vision layer." },
      human,
    );
    expect(record.id.startsWith("ev_")).toBe(true);

    const listing = listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID);
    expect(listing.coverage.vision).toBeUndefined();
    expect(listing.documents.every((row) => row.vision === undefined)).toBe(true);
    expect(tableNames(engine.db)).not.toContain("vision_images");
    // Reading coverage twice through the memo keeps the absent field absent.
    expect(listScopeDocuments(engine.db, DEFAULT_PRIVATE_SCOPE_ID).coverage.vision).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 4b — B6: vision:// caption evidence groups under its parent document
// ---------------------------------------------------------------------------

describe("vision caption document grouping (B6)", () => {
  const PARENT_DOC = "upload://manual.pdf";

  interface GroupedVisionFixture extends Fixture {
    chunks: [EvidenceRecord, EvidenceRecord];
    captions: EvidenceRecord[];
    shas: string[];
    imageIds: string[];
  }

  async function seedGroupedVision(): Promise<GroupedVisionFixture> {
    const fixture = setup();
    const { engine, human, scopeId } = fixture;
    const parentMetadata = { title: "Operator Manual", format: "pdf", byteLength: 2048 };
    const chunk1 = await engine.recordEvidence(
      {
        scopeId,
        content: "Manual chapter one: safety instructions for the operator.",
        sourceUri: PARENT_DOC,
        sourceClass: "upload",
        metadata: parentMetadata,
        cryptoShred: true,
      },
      human,
    );
    const chunk2 = await engine.recordEvidence(
      {
        scopeId,
        content: "Manual chapter two: operating procedure for the device.",
        sourceUri: PARENT_DOC,
        sourceClass: "upload",
        metadata: parentMetadata,
        cryptoShred: true,
      },
      human,
    );

    const captions: EvidenceRecord[] = [];
    const shas: string[] = [];
    const imageIds: string[] = [];
    for (let page = 1; page <= 3; page += 1) {
      const sha = imageSha(`manual-figure-${page}`);
      shas.push(sha);
      const caption = await engine.recordEvidence(
        {
          scopeId,
          content: `Image: figure${page}.png shows a labelled diagram.`,
          sourceUri: `vision://${PARENT_DOC}#${sha.slice(0, 16)}`,
          sourceClass: "vision_caption",
          metadata: {
            parentSourceUri: PARENT_DOC,
            parentEvidenceId: chunk1.id,
            imageSha256: sha,
            pageNumber: page,
            title: `Image: figure${page}.png`,
            format: "png",
            byteLength: 999_999,
          },
          cryptoShred: true,
        },
        human,
      );
      captions.push(caption);
      engine.linkEvidenceDerivation(scopeId, caption.id, chunk1.id, "strict");

      const image = engine.visionStore.registerImage({
        scopeId,
        parentEvidenceId: chunk1.id,
        parentSourceUri: PARENT_DOC,
        imageSha256: sha,
        mimeType: "image/png",
        byteLength: 128 + page,
        pageNumber: page,
        dataBase64: imageBase64(`manual-figure-${page}`),
        now: NOW + page,
      });
      imageIds.push(image.id);
      engine.visionStore.putCachedCaption({
        scopeId,
        imageSha256: sha,
        modelId: "openai/gpt-vision",
        promptHash: sha256Hex("caption-prompt@v1"),
        captionJson: JSON.stringify({ text: `figure${page} caption` }),
        now: NOW + page,
      });
      engine.visionStore.markCaptioned(image.id, caption.id, NOW + 10 + page);
    }
    return { ...fixture, chunks: [chunk1, chunk2], captions, shas, imageIds };
  }

  test("groups three vision:// captions under the single parent document row", async () => {
    const { engine, scopeId } = await seedGroupedVision();

    const listing = listScopeDocuments(engine.db, scopeId);
    // One real document, not 1 parent + 3 synthetic vision:// rows.
    expect(listing.total).toBe(1);
    expect(listing.documents).toHaveLength(1);
    expect(listing.coverage.totalDocuments).toBe(1);

    const row = listing.documents[0];
    expect(row).toBeDefined();
    expect(row?.sourceUri).toBe(PARENT_DOC);
    // Parent metadata/title/filename/format/sourceType win over the caption rows
    // (whose metadata claimed title "Image: figure1.png", format "png", etc.).
    expect(row?.title).toBe("Operator Manual");
    expect(row?.filename).toBe("manual.pdf");
    expect(row?.format).toBe("pdf");
    expect(row?.sourceType).toBe("upload");
    expect(row?.totalBytes).toBe(2048);
    // All chunks roll up honestly: 2 text chunks + 3 vision caption chunks.
    expect(row?.chunkCount).toBe(5);
    expect(row?.vision).toEqual({
      imagesTotal: 3,
      imagesCaptioned: 3,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
    });
    expect(listing.coverage.totalChunks).toBe(5);
    expect(listing.coverage.vision).toEqual({
      documentsWithImages: 1,
      imagesTotal: 3,
      imagesCaptioned: 3,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesFailedRetryable: 0,
      imagesFailedPermanent: 0,
      imagesPending: 0,
      visionComplete: true,
      visionSettled: true,
    });

    // Search and source-type filters still resolve the single parent document.
    expect(listScopeDocuments(engine.db, scopeId, { query: "manual" }).total).toBe(1);
    const uploads = listScopeDocuments(engine.db, scopeId, { sourceType: "upload" });
    expect(uploads.total).toBe(1);
    expect(uploads.documents[0]?.sourceUri).toBe(PARENT_DOC);

    // F2: the stats document count folds vision:// captions under the parent
    // exactly like /v1/documents does — one document, not 1 parent + 3 captions.
    expect(countCanonicalScopeDocuments(engine.db, scopeId)).toBe(1);
    expect(engine.graphInspect(scopeId).stats.documents).toBe(1);
    expect(engine.listDocuments(scopeId).total).toBe(1);
  });

  test("keeps graphComplete false until the vision caption chunks are enriched", async () => {
    const { engine, scopeId, chunks, captions } = await seedGroupedVision();

    // Enrich the two text chunks only: the 3 vision caption chunks are still
    // unenriched, so the graph is honestly incomplete.
    for (const record of chunks) {
      engine.enrichmentStore.markEvidenceEnriched({
        evidenceId: record.id,
        scopeId,
        contentHash: record.contentHash,
        modelId: "mock/model-tier-d",
        entitiesExtracted: 1,
        relationsExtracted: 1,
        beliefsExtracted: 1,
        now: NOW,
      });
    }

    let listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.coverage.totalDocuments).toBe(1);
    expect(listing.coverage.totalChunks).toBe(5);
    expect(listing.coverage.enrichedChunks).toBe(2);
    expect(listing.coverage.unenrichedChunks).toBe(3);
    expect(listing.coverage.graphComplete).toBe(false);
    expect(listing.documents[0]?.enrichmentStatus).toBe("partial");

    // Enrich the 3 vision caption chunks: coverage closes honestly.
    for (const record of captions) {
      engine.enrichmentStore.markEvidenceEnriched({
        evidenceId: record.id,
        scopeId,
        contentHash: record.contentHash,
        modelId: "mock/model-tier-d",
        entitiesExtracted: 1,
        relationsExtracted: 1,
        beliefsExtracted: 1,
        now: NOW + 1,
      });
    }

    listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.coverage.totalDocuments).toBe(1);
    expect(listing.coverage.totalChunks).toBe(5);
    expect(listing.coverage.enrichedChunks).toBe(5);
    expect(listing.coverage.unenrichedChunks).toBe(0);
    expect(listing.coverage.graphComplete).toBe(true);
    expect(listing.coverage.tierDDocuments).toBe(1);
    expect(listing.documents[0]?.enrichmentStatus).toBe("tier_d");
  });

  test("forgetting the parent document cascades and scrubs all vision captions and rows", async () => {
    const { engine, human, scopeId, chunks, captions } = await seedGroupedVision();

    const result = engine.forgetEvidenceBatch(
      {
        scopeId,
        evidenceIds: chunks.map((record) => record.id),
        reason: "GDPR erasure of the parent manual",
        cryptoShred: true,
      },
      human,
    );
    expect(result.failedEvidenceIds).toEqual([]);
    expect([...result.retractedEvidenceIds].sort()).toEqual(
      [...chunks, ...captions].map((record) => record.id).sort(),
    );

    for (const record of [...chunks, ...captions]) {
      expect(engine.getEvidence(record.id)?.status).toBe("retracted");
      expect(engine.getEvidence(record.id)?.content).toBeNull();
      expect(encryptionKeys(engine.db, record.id)).toBe(0);
    }

    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_images WHERE scope_id = ?", scopeId)).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_blobs WHERE scope_id = ?", scopeId)).toBe(0);
    expect(count(engine.db, "SELECT COUNT(*) AS n FROM vision_captions WHERE scope_id = ?", scopeId)).toBe(0);

    const listing = listScopeDocuments(engine.db, scopeId);
    expect(listing.total).toBe(0);
    expect(listing.documents).toEqual([]);
    expect(listing.coverage.totalDocuments).toBe(0);
    expect(listing.coverage.totalChunks).toBe(0);
    expect(listing.coverage.graphComplete).toBe(false);
    expect(listing.coverage.vision?.imagesTotal).toBe(0);
    expect(engine.verifyAuditChain().ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 5 — the new source never reads the environment
// ---------------------------------------------------------------------------

describe("vision layer hygiene", () => {
  test("vision-store.ts and the touched core readers never read process.env", () => {
    const root = join(import.meta.dir, "..", "src");
    for (const file of [
      "vision-store.ts",
      "graph-queries.ts",
      "enrichment-store.ts",
      "engine.ts",
      "index.ts",
    ]) {
      const source = readFileSync(join(root, file), "utf8");
      expect({ file, readsEnv: source.includes("process.env") }).toEqual({ file, readsEnv: false });
    }
  });
});

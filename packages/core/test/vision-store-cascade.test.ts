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
 *     with any then-orphaned blob, and its beliefs retracted.
 *  4. **Counterfactual survival (`OB-08`).** Forgetting document A never takes
 *     document B's evidence, B's image row or a blob B still needs; a derived row
 *     with any live evidence parent survives.
 *  5. **Document coverage.** `GET /v1/documents` reports per-document vision
 *     counts and a scope `coverage.vision` whose `visionComplete` is independent
 *     of the text `graphComplete`, before and after captioning and after a
 *     forget.
 *  6. **No core `process.env` read.** The new store never touches the
 *     environment (the `arch.env_budget` invariant stays untouched).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  sha256Hex,
  visionImageIdFor,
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
      imagesPending: 0,
      visionComplete: false,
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
      imagesPending: 0,
      // a `failed` image is NOT terminal, so the scope is not vision-complete
      visionComplete: false,
    });

    // A retry that succeeds makes the scope vision-complete.
    store.markCaptioned(third.id, captionEvidence.id, NOW + 13);
    expect(store.getScopeVisionCoverage(scopeId)).toMatchObject({
      imagesCaptioned: 2,
      imagesFailed: 0,
      visionComplete: true,
    });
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
    });
    expect(docRowB?.vision).toEqual({
      imagesTotal: 1,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
    });
    expect(listing.coverage.vision).toEqual({
      documentsWithImages: 2,
      imagesTotal: 3,
      imagesCaptioned: 0,
      imagesSkippedLowSignal: 0,
      imagesFailed: 0,
      imagesPending: 3,
      visionComplete: false,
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
      imagesPending: 0,
      visionComplete: true,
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

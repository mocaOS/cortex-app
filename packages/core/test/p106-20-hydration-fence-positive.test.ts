import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  generateKeypair,
  type Embedder,
} from "../src/index.ts";
import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
} from "../src/embedder.ts";

const NOW = 1_760_000_000_000;
const DIM = 32;
const INITIAL_ROWS = 6_000;
const SCOPE = "scope:p106-20-hydration-fence";
const PRE_TARGET_ID = "ev_p106_20_pre_target";
const FORGOTTEN_TARGET_ID = "ev_p106_20_forgotten_target";
const PRE_CONTENT =
  "zephyrpre HYDRATION_FENCE pre-hydration evidence survives publication";
const FORGOTTEN_CONTENT =
  "nebulaforget HYDRATION_FENCE retracted mid-hydration must leave zero stale hits";
const ADDED_CONTENT =
  "quartzadd HYDRATION_FENCE governed add committed while hydration is in flight";
const QUERY_PRE = "zephyrpre probe record";
const QUERY_FORGOTTEN = "nebulaforget probe record";
const QUERY_ADDED = "quartzadd probe record";

function basis(index: number): Float32Array {
  const vec = new Float32Array(DIM);
  vec[index] = 1;
  return vec;
}

function vectorBlobs(vec: Float32Array) {
  return {
    binary: uint32ToBytes(quantizeBinary(vec)),
    int8: int8ToBytes(quantizeInt8(vec)),
    float: float32ToBytes(vec),
  };
}

function fillerId(n: number): string {
  return `ev_p106_20_filler_${String(n).padStart(5, "0")}`;
}

function topIndexHitIds(
  index: CortexEngine["vectorIndex"],
  embedderId: string,
  query: Float32Array,
  vectorFor: (id: string) => Float32Array,
): string[] {
  return index
    .search({
      scopeId: SCOPE,
      embedderId,
      dim: DIM,
      itemType: "evidence",
      vector: query,
      topK: 5,
      shortlistK: 64,
      minCosine: 0.5,
      exactVectors: (candidates) => {
        const out = new Map<string, Float32Array>();
        for (const candidate of candidates) {
          out.set(
            `${candidate.itemType}:${candidate.itemId}`,
            new Float32Array(vectorFor(candidate.itemId)),
          );
        }
        return out;
      },
    })
    .hits.map((hit) => hit.itemId);
}

test(
  "p106-20 positive: mid-hydration governed add + forget survive cooperative publication and match a cold reopened reference",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p106-20-"));
    const dbPath = join(dir, "hydration-fence.sqlite");
    let live: CortexEngine | undefined;
    let cold: CortexEngine | undefined;
    try {
      const vecPre = basis(0);
      const vecFiller = basis(1);
      const vecForgotten = basis(2);
      const vecAdded = basis(3);
      const embedFor = (text: string): Float32Array => {
        if (text.includes("zephyrpre")) return new Float32Array(vecPre);
        if (text.includes("nebulaforget")) return new Float32Array(vecForgotten);
        if (text.includes("quartzadd")) return new Float32Array(vecAdded);
        return new Float32Array(vecFiller);
      };
      const embedder: Embedder = {
        id: "test:p106-20-hydration-fence",
        dim: DIM,
        minCosine: 0.45,
        async embed(text: string) {
          return embedFor(text);
        },
        async embedBatch(texts: string[]) {
          return texts.map((text) => embedFor(text));
        },
      };

      const engine = new CortexEngine({ dbPath, embedder });
      live = engine;
      const signer = generateKeypair("human:p106-20", "human");
      engine.registerPrincipal(signer);
      engine.createScope({ id: SCOPE, name: "p106-20 hydration fence", kind: "private" }, signer);

      const evidenceStmt = engine.db.prepare(`
        INSERT INTO evidence
          (id, scope_id, content, content_hash, source_uri, source_class,
           recorded_by, asserted_by, retrieved_at, recorded_at, status,
           integrity, embedder_id, dim, crypto_shred, signature, seq)
        VALUES
          (?, ?, ?, ?, ?, 'seed', ?, ?, ?, ?, 'active',
           'verified_internal', ?, ?, 0, 'sig', ?)
      `);
      const vectorStmt = engine.db.prepare(`
        INSERT INTO vectors
          (owner_id, owner_type, scope_id, embedder_id, dim, binary, int8, float)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertRawEvidence = (
        id: string,
        vec: Float32Array,
        seq: number,
        content: string,
      ): void => {
        evidenceStmt.run(
          id,
          SCOPE,
          content,
          `content_hash_${id}`,
          `doc://p106-20/${id}`,
          signer.principalId,
          signer.principalId,
          NOW,
          NOW,
          embedder.id,
          DIM,
          seq,
        );
        const blobs = vectorBlobs(vec);
        vectorStmt.run(
          id,
          "evidence",
          SCOPE,
          embedder.id,
          DIM,
          blobs.binary,
          blobs.int8,
          blobs.float,
        );
      };

      // Seed a large but sub-eager-cap scope (>4,096 activates binary shortlist;
      // <=10,000 makes the cold reopened engine hydrate through its independent
      // eager SQLite scan instead of the cooperative path under test).
      engine.db.transaction(() => {
        insertRawEvidence(PRE_TARGET_ID, vecPre, 1, PRE_CONTENT);
        insertRawEvidence(FORGOTTEN_TARGET_ID, vecForgotten, 2, FORGOTTEN_CONTENT);
        for (let n = 0; n < INITIAL_ROWS - 2; n += 1) {
          insertRawEvidence(
            fillerId(n),
            vecFiller,
            n + 3,
            `archive filler passage number ${n}`,
          );
        }
      });

      expect(engine.vectorIndex.size(SCOPE, embedder.id)).toBe(0);

      type Gateway = {
        get(sql: string, params?: unknown[]): unknown;
        all(sql: string, params?: unknown[]): unknown;
      };
      const gw = engine.writeGateway as unknown as Gateway;
      const originalAll = engine.writeGateway.all.bind(engine.writeGateway) as (
        sql: string,
        params?: unknown[],
      ) => unknown;

      let triggered = false;
      let pageCount = 0;
      let indexEmptyAtForgetTrigger = false;
      let forgetCommittedWhileIndexEmpty = false;
      let addCommittedBeforePublication = false;
      let midAddId = "";
      let writeFailure: unknown;
      let addPromise: Promise<void> | undefined;
      let forgetResult: ReturnType<CortexEngine["forget"]> | undefined;

      gw.all = (sql: string, params: unknown[] = []) => {
        const page = originalAll(sql, params);
        const isBinaryScopePage =
          /FROM vectors v/i.test(sql) && /v\.rowid\s+AS\s+rowid/i.test(sql);
        if (isBinaryScopePage) {
          pageCount += 1;
          if (!triggered) {
            triggered = true;
            // Page 1 has already been fetched from SQLite, including the row
            // that the governed forget below retracts. The hydration loop has
            // not published staged rows yet.
            indexEmptyAtForgetTrigger =
              engine.vectorIndex.size(SCOPE, embedder.id) === 0;

            // Governed add: begins while cooperative hydration is mid-flight;
            // it commits on the microtask boundary during the forced yield.
            const add = engine.recordEvidence(
              {
                scopeId: SCOPE,
                content: ADDED_CONTENT,
                sourceUri: "doc://p106-20/mid-add",
                sourceClass: "human_document",
                integrity: "trusted_human",
              },
              signer,
            );
            addPromise = add.then(
              (record) => {
                midAddId = record.id;
                addCommittedBeforePublication =
                  !engine.vectorIndex.has(PRE_TARGET_ID) &&
                  engine.vectorIndex.size(SCOPE, embedder.id) <
                    INITIAL_ROWS / 2;
              },
              (error: unknown) => {
                writeFailure = error;
              },
            );

            // Governed forget: synchronous commit landing mid-hydration, after
            // the forgotten row was read into the current page but before the
            // staged index is published.
            forgetResult = engine.forget(
              {
                evidenceId: FORGOTTEN_TARGET_ID,
                reason: "p106-20 mid-hydration forget",
                cryptoShred: false,
              },
              signer,
            );
            forgetCommittedWhileIndexEmpty =
              engine.vectorIndex.size(SCOPE, embedder.id) === 0;

            // Cross the 8 ms cooperative yield threshold deterministically so
            // the hydration loop yields to the event loop and the governed add
            // commits before staged publication.
            const spinUntil = performance.now() + 25;
            while (performance.now() < spinUntil) {
              /* busy wait to force the cooperative yield */
            }
          }
        }
        return page;
      };

      let triggerRecall: Awaited<ReturnType<CortexEngine["recall"]>>;
      try {
        triggerRecall = await engine.recall({
          scopeId: SCOPE,
          query: QUERY_PRE,
          k: 5,
        });
        await addPromise;
      } finally {
        gw.all = originalAll;
      }
      expect(triggerRecall.status).toBe("ok");

      expect(writeFailure).toBeUndefined();
      expect(triggered).toBe(true);
      expect(pageCount).toBeGreaterThanOrEqual(2);
      expect(midAddId.length).toBeGreaterThan(0);
      expect(forgetResult?.retractedEvidenceIds).toContain(FORGOTTEN_TARGET_ID);
      expect(indexEmptyAtForgetTrigger).toBe(true);
      expect(forgetCommittedWhileIndexEmpty).toBe(true);
      expect(addCommittedBeforePublication).toBe(true);

      const expectedPublishedRows = INITIAL_ROWS - 1 + 1;
      const expectPublishedIndex = (candidate: CortexEngine): void => {
        expect(candidate.vectorIndex.size(SCOPE, embedder.id)).toBe(
          expectedPublishedRows,
        );
        expect(candidate.vectorIndex.has(PRE_TARGET_ID)).toBe(true);
        expect(candidate.vectorIndex.has(midAddId)).toBe(true);
        expect(candidate.vectorIndex.has(FORGOTTEN_TARGET_ID)).toBe(false);
        expect(candidate.vectorIndex.has(fillerId(0))).toBe(true);
        expect(candidate.vectorIndex.has(fillerId(INITIAL_ROWS - 3))).toBe(true);
      };
      expectPublishedIndex(engine);

      const vectorFor = (id: string): Float32Array => {
        if (id === PRE_TARGET_ID) return vecPre;
        if (id === FORGOTTEN_TARGET_ID) return vecForgotten;
        if (id === midAddId) return vecAdded;
        return vecFiller;
      };
      const snapshotIndex = (candidate: CortexEngine) => ({
        size: candidate.vectorIndex.size(SCOPE, embedder.id),
        hasPreTarget: candidate.vectorIndex.has(PRE_TARGET_ID),
        hasMidAdd: candidate.vectorIndex.has(midAddId),
        hasForgottenTarget: candidate.vectorIndex.has(FORGOTTEN_TARGET_ID),
        hasFirstFiller: candidate.vectorIndex.has(fillerId(0)),
        hasLastFiller: candidate.vectorIndex.has(fillerId(INITIAL_ROWS - 3)),
        preSearch: topIndexHitIds(
          candidate.vectorIndex,
          embedder.id,
          vecPre,
          vectorFor,
        ),
        addedSearch: topIndexHitIds(
          candidate.vectorIndex,
          embedder.id,
          vecAdded,
          vectorFor,
        ),
        forgottenSearch: topIndexHitIds(
          candidate.vectorIndex,
          embedder.id,
          vecForgotten,
          vectorFor,
        ),
      });

      const warmIndexSnapshot = snapshotIndex(engine);
      expect(warmIndexSnapshot.preSearch[0]).toBe(PRE_TARGET_ID);
      expect(warmIndexSnapshot.addedSearch[0]).toBe(midAddId);
      expect(warmIndexSnapshot.forgottenSearch).not.toContain(FORGOTTEN_TARGET_ID);

      const preRecall = await engine.recall({
        scopeId: SCOPE,
        query: QUERY_PRE,
        k: 5,
      });
      const addedRecall = await engine.recall({
        scopeId: SCOPE,
        query: QUERY_ADDED,
        k: 5,
      });
      const forgottenRecall = await engine.recall({
        scopeId: SCOPE,
        query: QUERY_FORGOTTEN,
        k: 5,
      });

      expect(preRecall.items.some((item) => item.id === PRE_TARGET_ID)).toBe(true);
      expect(addedRecall.items.some((item) => item.id === midAddId)).toBe(true);
      expect(addedRecall.stats.vector?.bestScore ?? 0).toBeGreaterThan(0.99);
      expect(
        forgottenRecall.items.some((item) => item.id === FORGOTTEN_TARGET_ID),
      ).toBe(false);

      const warmRecallIds = {
        pre: preRecall.items.map((item) => item.id),
        added: addedRecall.items.map((item) => item.id),
        forgotten: forgottenRecall.items.map((item) => item.id),
      };

      engine.close();
      live = undefined;

      // Cold reopened reference: a fresh engine on the same persisted database.
      // At 6,000 vectors it hydrates via constructor eager SQLite scan, an
      // independent path from the cooperative publication under test.
      const coldEngine = new CortexEngine({ dbPath, embedder });
      cold = coldEngine;
      expectPublishedIndex(coldEngine);
      const coldIndexSnapshot = snapshotIndex(coldEngine);
      expect(coldIndexSnapshot).toEqual(warmIndexSnapshot);

      const coldPreRecall = await coldEngine.recall({
        scopeId: SCOPE,
        query: QUERY_PRE,
        k: 5,
      });
      const coldAddedRecall = await coldEngine.recall({
        scopeId: SCOPE,
        query: QUERY_ADDED,
        k: 5,
      });
      const coldForgottenRecall = await coldEngine.recall({
        scopeId: SCOPE,
        query: QUERY_FORGOTTEN,
        k: 5,
      });

      expect(coldPreRecall.items.some((item) => item.id === PRE_TARGET_ID)).toBe(true);
      expect(coldAddedRecall.items.some((item) => item.id === midAddId)).toBe(true);
      expect(
        coldForgottenRecall.items.some(
          (item) => item.id === FORGOTTEN_TARGET_ID,
        ),
      ).toBe(false);

      expect({
        pre: coldPreRecall.items.map((item) => item.id),
        added: coldAddedRecall.items.map((item) => item.id),
        forgotten: coldForgottenRecall.items.map((item) => item.id),
      }).toEqual(warmRecallIds);
    } finally {
      try {
        live?.close();
      } catch {
        // already closed after the warm phase
      }
      try {
        cold?.close();
      } catch {
        // already closed
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30_000,
);

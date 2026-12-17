/**
 * Wave 43 slice B — zero-LLM entity-provenance relation grounding.
 *
 * `linkRelationEvidence` only bridges a relation whose own provenance already
 * spans two chunks, so a typed relation extracted from a single chunk yields
 * no `relation_grounded` link even when its two endpoints are minted in
 * different documents. These proofs pin the new provenance pass and the
 * sentence cache that keeps it linear:
 *
 *  1. **Cross-document bridge.** Chunk A names `Helios Engine` (entity e1),
 *     chunk B names `Meridian Vault` (entity e2), and the typed relation
 *     `e1 --DEPENDS_ON--> e2` cites only `[chunkA]`. The pass writes an A→B
 *     `relation_grounded` link at confidence 0.75 with a verified sentence
 *     offset.
 *  2. **Hub gate.** An endpoint whose evidence df is 15 (> 8) produces zero
 *     provenance links — a generic hub cannot flood the graph quadratically.
 *  3. **I11 negative control.** If chunk B is `untrusted_external`, the link
 *     carries `untrusted_external` and is excluded by `excludeUntrusted`; the
 *     identical trusted chunks return under the same query.
 *  4. **`forget()` scrub.** Forgetting chunk A deletes every derived
 *     `relation_grounded` link touching it.
 *  5. **Sentence cache.** Each distinct evidence chunk is split/folded once per
 *     pass, and the cache is cleared when the run finishes.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  splitIntoSentences,
  type EvidenceRecord,
  type IntegrityLevel,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
  type CompilerLlmClient,
} from "../src/index.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(): {
  engine: CortexEngine;
  human: PrincipalKeypair;
  agent: PrincipalKeypair;
  scopeId: string;
} {
  const engine = new CortexEngine();
  engines.push(engine);
  ensureGraphEnrichmentSchema(engine.db);
  const human = generateKeypair("human:wave43-w43b", "human");
  const agent = generateKeypair("agent:wave43-w43b", "agent", "machine-1", "human:wave43-w43b");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function stubLlm(): CompilerLlmClient {
  return {
    model: "stub:w43b-relation-grounding",
    endpointLabel: "stub://w43b",
    async completeJson() {
      return { json: {}, usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
}

interface WorkerInternals {
  linkEntityProvenanceRelationsPhase(): Promise<void>;
  linkRelationEvidence(input: {
    relationId: string;
    predicate: string;
    isCanonical: boolean;
    source: string;
    target: string;
    evidenceIds: readonly string[];
  }): void;
  finish(phase: "completed"): unknown;
  run(): Promise<unknown>;
  sentenceSpanCache: Map<string, unknown>;
}

function internalsOf(worker: GraphEnrichmentWorker): WorkerInternals {
  return worker as unknown as WorkerInternals;
}

async function record(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  input: {
    content: string;
    sourceUri: string;
    integrity?: IntegrityLevel;
  },
): Promise<EvidenceRecord> {
  return engine.recordEvidence(
    {
      scopeId,
      content: input.content,
      sourceUri: input.sourceUri,
      sourceClass: "internal",
      ...(input.integrity !== undefined ? { integrity: input.integrity } : {}),
      cryptoShred: false,
    },
    human,
  );
}

function mintEntity(
  engine: CortexEngine,
  scopeId: string,
  name: string,
  evidenceIds: readonly string[],
  kind = "Technology",
): string {
  return engine.enrichmentStore.upsertEnrichedEntity({
    scopeId,
    name,
    kind,
    evidenceIds: [...evidenceIds],
    modelId: "test:w43b",
  }).id;
}

function mintRelation(
  engine: CortexEngine,
  scopeId: string,
  fromEntityId: string,
  toEntityId: string,
  predicate: string,
  evidenceIds: readonly string[],
): { id: string; predicate: string } {
  const relation = engine.enrichmentStore.upsertEnrichedRelation({
    scopeId,
    fromEntityId,
    toEntityId,
    predicate,
    evidenceIds: [...evidenceIds],
  });
  return { id: relation.id, predicate: relation.predicate };
}

function workerFor(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
): WorkerInternals {
  return internalsOf(
    new GraphEnrichmentWorker({
      engine,
      signer,
      llm: stubLlm(),
      scopeId,
    }),
  );
}

/* ------------------------------------------- 1. cross-document bridge proof */

const HELIOS_CHUNK =
  "Architecture memo. Helios Engine orchestrates the settlement queue for the ledger.";
const MERIDIAN_CHUNK =
  "Vault design note. Meridian Vault stores every envelope behind one write path.";

describe("Wave 43B — entity-provenance relation co-grounding", () => {
  test("bridges a single-chunk typed relation across two documents with a verified sentence offset", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunkA = await record(engine, human, scopeId, {
      content: HELIOS_CHUNK,
      sourceUri: "doc://w43b/helios",
    });
    const chunkB = await record(engine, human, scopeId, {
      content: MERIDIAN_CHUNK,
      sourceUri: "doc://w43b/meridian",
    });
    const e1 = mintEntity(engine, scopeId, "Helios Engine", [chunkA.id]);
    const e2 = mintEntity(engine, scopeId, "Meridian Vault", [chunkB.id]);
    // The relation's own provenance is the single chunk it was extracted from.
    const relation = mintRelation(
      engine,
      scopeId,
      e1,
      e2,
      "DEPENDS_ON",
      [chunkA.id],
    );

    const internals = workerFor(engine, agent, scopeId);
    await internals.linkEntityProvenanceRelationsPhase();

    const links = engine.enrichmentStore
      .listEvidenceLinksFrom(scopeId, [chunkA.id, chunkB.id], {
        kind: "relation_grounded",
      })
      .filter((link) => link.relationId === relation.id);
    expect(links).toHaveLength(1);
    const link = links[0]!;
    expect(link.srcEvidenceId).toBe(chunkA.id);
    expect(link.dstEvidenceId).toBe(chunkB.id);
    expect(link.predicate).toBe(relation.predicate);
    expect(link.confidence).toBe(0.75);
    expect(link.integrity).toBe("verified_internal");
    expect(typeof link.sentenceOffset).toBe("number");

    // The offset lands inside a sentence that names one of the relation's
    // endpoints (the subject is named in the source chunk).
    const offset = link.sentenceOffset as number;
    const sentence = splitIntoSentences(HELIOS_CHUNK).find(
      (span) => span.startOffset <= offset && offset < span.endOffset,
    );
    expect(sentence).toBeDefined();
    expect(sentence!.text.toLowerCase()).toContain("helios engine");

    // Replaying the pass is idempotent.
    await internals.linkEntityProvenanceRelationsPhase();
    const replayed = engine.enrichmentStore.listEvidenceLinksFrom(
      scopeId,
      [chunkA.id, chunkB.id],
      { kind: "relation_grounded" },
    );
    expect(replayed).toHaveLength(1);
  });

  /* --------------------------------------------------------- 2. hub gate */

  test("skips a hub entity whose evidence df exceeds the ceiling (no quadratic flood)", async () => {
    const { engine, human, agent, scopeId } = setup();
    const hubChunks: EvidenceRecord[] = [];
    for (let index = 0; index < 15; index += 1) {
      hubChunks.push(
        await record(engine, human, scopeId, {
          content: `Bulletin ${index}. United States regulates the Helios Engine market segment ${index}.`,
          sourceUri: `doc://w43b/hub-${index}`,
        }),
      );
    }
    const targetChunk = await record(engine, human, scopeId, {
      content: "Vault design note. Meridian Vault stores every envelope behind one write path.",
      sourceUri: "doc://w43b/hub-target",
    });
    const hub = mintEntity(
      engine,
      scopeId,
      "United States",
      hubChunks.map((chunk) => chunk.id),
      "Location",
    );
    const target = mintEntity(engine, scopeId, "Meridian Vault", [targetChunk.id]);
    const relation = mintRelation(engine, scopeId, hub, target, "REGULATES", [
      hubChunks[0]!.id,
    ]);

    const internals = workerFor(engine, agent, scopeId);
    await internals.linkEntityProvenanceRelationsPhase();

    const links = engine.enrichmentStore
      .listEvidenceLinksFrom(
        scopeId,
        [...hubChunks.map((chunk) => chunk.id), targetChunk.id],
        { kind: "relation_grounded" },
      )
      .filter((link) => link.relationId === relation.id);
    expect(links).toHaveLength(0);
  });

  /* --------------------------------------------------- 3. I11 negative control */

  test("I11: an untrusted endpoint stamps untrusted_external and excludeUntrusted hides the link", async () => {
    const runScenario = async (
      integrityB: IntegrityLevel,
    ): Promise<{
      linkCount: number;
      trustedLinkCount: number;
      linkIntegrity: string | undefined;
    }> => {
      const { engine, human, agent, scopeId } = setup();
      const chunkA = await record(engine, human, scopeId, {
        content: HELIOS_CHUNK,
        sourceUri: "doc://w43b/i11-a",
        integrity: "verified_internal",
      });
      const chunkB = await record(engine, human, scopeId, {
        content: MERIDIAN_CHUNK,
        sourceUri: "doc://w43b/i11-b",
        integrity: integrityB,
      });
      const e1 = mintEntity(engine, scopeId, "Helios Engine", [chunkA.id]);
      const e2 = mintEntity(engine, scopeId, "Meridian Vault", [chunkB.id]);
      const relation = mintRelation(engine, scopeId, e1, e2, "DEPENDS_ON", [chunkA.id]);

      await workerFor(engine, agent, scopeId).linkEntityProvenanceRelationsPhase();

      const all = engine.enrichmentStore
        .listEvidenceLinksFrom(scopeId, [chunkA.id, chunkB.id], {
          kind: "relation_grounded",
        })
        .filter((link) => link.relationId === relation.id);
      const trusted = engine.enrichmentStore
        .listEvidenceLinksFrom(scopeId, [chunkA.id, chunkB.id], {
          kind: "relation_grounded",
          excludeUntrusted: true,
        })
        .filter((link) => link.relationId === relation.id);
      // Every link touching chunk B must carry the weaker endpoint integrity.
      for (const link of all) {
        if (link.srcEvidenceId === chunkB.id || link.dstEvidenceId === chunkB.id) {
          expect(link.integrity).toBe(integrityB === "untrusted_external" ? "untrusted_external" : "verified_internal");
        }
      }
      return {
        linkCount: all.length,
        trustedLinkCount: trusted.length,
        linkIntegrity: all[0]?.integrity,
      };
    };

    // Negative control: chunk B is external poison.
    const untrusted = await runScenario("untrusted_external");
    expect(untrusted.linkCount).toBe(1);
    expect(untrusted.linkIntegrity).toBe("untrusted_external");
    expect(untrusted.trustedLinkCount).toBe(0);

    // Positive control: identical chunks, both trusted.
    const trusted = await runScenario("verified_internal");
    expect(trusted.linkCount).toBe(1);
    expect(trusted.linkIntegrity).toBe("verified_internal");
    expect(trusted.trustedLinkCount).toBe(1);
  });

  /* ----------------------------------------------------- 4. forget() scrub */

  test("forget() scrubs every derived relation_grounded link touching the forgotten chunk", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunkA = await record(engine, human, scopeId, {
      content: HELIOS_CHUNK,
      sourceUri: "doc://w43b/forget-a",
    });
    const chunkB = await record(engine, human, scopeId, {
      content: MERIDIAN_CHUNK,
      sourceUri: "doc://w43b/forget-b",
    });
    const e1 = mintEntity(engine, scopeId, "Helios Engine", [chunkA.id]);
    const e2 = mintEntity(engine, scopeId, "Meridian Vault", [chunkB.id]);
    mintRelation(engine, scopeId, e1, e2, "DEPENDS_ON", [chunkA.id]);

    await workerFor(engine, agent, scopeId).linkEntityProvenanceRelationsPhase();
    const before = engine.enrichmentStore.listEvidenceLinksFrom(
      scopeId,
      [chunkA.id, chunkB.id],
      { kind: "relation_grounded" },
    );
    expect(before.length).toBeGreaterThan(0);

    engine.forget(
      { scopeId, evidenceId: chunkA.id, reason: "wave43 forget proof", cryptoShred: false },
      human,
    );

    const remainingRows = engine.db
      .prepare(
        `SELECT COUNT(*) AS n FROM evidence_links
          WHERE scope_id = ? AND (src_evidence_id = ? OR dst_evidence_id = ?)`,
      )
      .get<{ n: number }>(scopeId, chunkA.id, chunkA.id);
    expect(Number(remainingRows?.n ?? 0)).toBe(0);
    const after = engine.enrichmentStore
      .listEvidenceLinksFrom(scopeId, [chunkA.id, chunkB.id], {
        kind: "relation_grounded",
      })
      .filter(
        (link) =>
          link.srcEvidenceId === chunkA.id || link.dstEvidenceId === chunkA.id,
      );
    expect(after).toHaveLength(0);
  });

  /* ------------------------------------------------ 5. sentence cache bound */

  test("sentenceOffsetFor caches each evidence chunk once and clears the cache at run end", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunks: EvidenceRecord[] = [];
    for (let index = 0; index < 3; index += 1) {
      chunks.push(
        await record(engine, human, scopeId, {
          content: `Note ${index}. Helios Engine depends on Meridian Vault on lane ${index}.`,
          sourceUri: `doc://w43b/cache-${index}`,
        }),
      );
    }
    const internals = workerFor(engine, agent, scopeId);
    internals.linkRelationEvidence({
      relationId: "rel_w43_cache",
      predicate: "DEPENDS_ON",
      isCanonical: true,
      source: "Helios Engine",
      target: "Meridian Vault",
      evidenceIds: chunks.map((chunk) => chunk.id),
    });
    const links = engine.enrichmentStore.listEvidenceLinksFrom(
      scopeId,
      chunks.map((chunk) => chunk.id),
      { kind: "relation_grounded" },
    );
    expect(links).toHaveLength(6);
    // One cached span list per distinct evidence id, not per ordered pair.
    expect(internals.sentenceSpanCache.size).toBe(3);
    for (const link of links) {
      expect(typeof link.sentenceOffset).toBe("number");
    }
    // A second pass over the same chunks reuses the cache.
    internals.linkRelationEvidence({
      relationId: "rel_w43_cache_2",
      predicate: "DEPENDS_ON",
      isCanonical: false,
      source: "Helios Engine",
      target: "Meridian Vault",
      evidenceIds: chunks.map((chunk) => chunk.id),
    });
    expect(internals.sentenceSpanCache.size).toBe(3);

    internals.finish("completed");
    expect(internals.sentenceSpanCache.size).toBe(0);
  });

  test("a phase throwing inside run() still clears the sentence cache (try/finally)", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunkA = await record(engine, human, scopeId, {
      content: HELIOS_CHUNK,
      sourceUri: "doc://w43b/throw-a",
    });
    const chunkB = await record(engine, human, scopeId, {
      content: MERIDIAN_CHUNK,
      sourceUri: "doc://w43b/throw-b",
    });
    const internals = workerFor(engine, agent, scopeId);
    internals.linkRelationEvidence({
      relationId: "rel_w43_throw",
      predicate: "DEPENDS_ON",
      isCanonical: true,
      source: "Helios Engine",
      target: "Meridian Vault",
      evidenceIds: [chunkA.id, chunkB.id],
    });
    expect(internals.sentenceSpanCache.size).toBeGreaterThan(0);

    // Inject an uncaught phase failure into run().
    (internals as unknown as Record<string, unknown>).extractPhase = () => {
      throw new Error("w43 injected phase failure");
    };
    await expect(internals.run()).rejects.toThrow("w43 injected phase failure");
    expect(internals.sentenceSpanCache.size).toBe(0);
  });

  /* --------------------------- 6. existing direct link is never downgraded */

  test("preserves an existing 0.9 direct relation_grounded link verbatim (no downgrade to 0.75)", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunkA = await record(engine, human, scopeId, {
      content: HELIOS_CHUNK,
      sourceUri: "doc://w43b/direct-a",
    });
    const chunkB = await record(engine, human, scopeId, {
      content: MERIDIAN_CHUNK,
      sourceUri: "doc://w43b/direct-b",
    });
    const e1 = mintEntity(engine, scopeId, "Helios Engine", [chunkA.id]);
    const e2 = mintEntity(engine, scopeId, "Meridian Vault", [chunkB.id]);
    const relation = mintRelation(engine, scopeId, e1, e2, "DEPENDS_ON", [chunkA.id]);
    const direct = engine.enrichmentStore.upsertEvidenceLink({
      scopeId,
      srcEvidenceId: chunkA.id,
      dstEvidenceId: chunkB.id,
      kind: "relation_grounded",
      relationId: relation.id,
      predicate: "DIRECT_ANCHOR",
      sentenceOffset: 123,
      confidence: 0.9,
      integrity: "verified_internal",
    });

    await workerFor(engine, agent, scopeId).linkEntityProvenanceRelationsPhase();

    const links = engine.enrichmentStore
      .listEvidenceLinksFrom(scopeId, [chunkA.id, chunkB.id], {
        kind: "relation_grounded",
      })
      .filter((link) => link.relationId === relation.id);
    expect(links).toHaveLength(1);
    const link = links[0]!;
    expect(link.id).toBe(direct);
    expect(link.confidence).toBe(0.9);
    expect(link.predicate).toBe("DIRECT_ANCHOR");
    expect(link.sentenceOffset).toBe(123);
    expect(link.integrity).toBe("verified_internal");
  });

  /* ------------------- 7. provenance anchoring + forget() over all chunks */

  test("anchors links to relation provenance (no C<->D drift) and forget() of the provenance chunk scrubs them all", async () => {
    const { engine, human, agent, scopeId } = setup();
    const chunkA = await record(engine, human, scopeId, {
      content: HELIOS_CHUNK,
      sourceUri: "doc://w43b/anchor-a",
    });
    const chunkB = await record(engine, human, scopeId, {
      content: MERIDIAN_CHUNK,
      sourceUri: "doc://w43b/anchor-b",
    });
    const chunkC = await record(engine, human, scopeId, {
      content:
        "Second Helios note. Helios Engine also watches the settlement queue for drift.",
      sourceUri: "doc://w43b/anchor-c",
    });
    const chunkD = await record(engine, human, scopeId, {
      content:
        "Second Vault note. Meridian Vault mirrors every envelope to a standby region.",
      sourceUri: "doc://w43b/anchor-d",
    });
    const e1 = mintEntity(engine, scopeId, "Helios Engine", [chunkA.id, chunkC.id]);
    const e2 = mintEntity(engine, scopeId, "Meridian Vault", [chunkB.id, chunkD.id]);
    const relation = mintRelation(engine, scopeId, e1, e2, "DEPENDS_ON", [chunkA.id]);

    await workerFor(engine, agent, scopeId).linkEntityProvenanceRelationsPhase();

    const links = engine.enrichmentStore
      .listEvidenceLinksFrom(
        scopeId,
        [chunkA.id, chunkB.id, chunkC.id, chunkD.id],
        { kind: "relation_grounded" },
      )
      .filter((link) => link.relationId === relation.id);
    const pairs = new Set(
      links.map((link) => `${link.srcEvidenceId}->${link.dstEvidenceId}`),
    );
    // Only pairs anchored to the relation's own provenance chunk A exist.
    expect(pairs).toEqual(
      new Set([`${chunkA.id}->${chunkB.id}`, `${chunkA.id}->${chunkD.id}`]),
    );
    // The unanchored C<->D (and C<->B) pairs never drift into links.
    expect(pairs.has(`${chunkC.id}->${chunkD.id}`)).toBe(false);
    expect(pairs.has(`${chunkC.id}->${chunkB.id}`)).toBe(false);
    for (const link of links) {
      expect(
        link.srcEvidenceId === chunkA.id || link.dstEvidenceId === chunkA.id,
      ).toBe(true);
    }

    engine.forget(
      { scopeId, evidenceId: chunkA.id, reason: "wave43 anchor forget proof", cryptoShred: false },
      human,
    );
    const remaining = engine.enrichmentStore.listEvidenceLinksFrom(
      scopeId,
      [chunkA.id, chunkB.id, chunkC.id, chunkD.id],
      { kind: "relation_grounded" },
    );
    expect(remaining).toHaveLength(0);
  });
});

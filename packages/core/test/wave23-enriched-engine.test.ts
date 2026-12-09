/**
 * Wave 23A — enriched entities, aliases, community summaries, re-embed and
 * provenance scrubbing wired through `CortexEngine`.
 *
 * Black-box over a real in-memory engine: the LLM enrichment store writes
 * descriptions/aliases/typed relations, then the *engine* read surfaces
 * (lookup, neighborhood, community search, forget cascade, re-embed) must use
 * them. Tier-0 recall stays identical when no enriched rows exist.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const MODEL = "anthropic/claude-wave23";

function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function l2Normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (sum === 0) return vector;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vector.length; i += 1) vector[i] = (vector[i] ?? 0) * inv;
  return vector;
}

/** Bag-of-hashed-tokens vector: lexical overlap turns into cosine similarity. */
function semanticVector(text: string, dim: number): Float32Array {
  const vector = new Float32Array(dim);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const token of tokens) {
    const index = fnv1a(token) % dim;
    vector[index] = (vector[index] ?? 0) + 1;
  }
  return l2Normalize(vector);
}

class SemanticMockEmbedder implements Embedder {
  readonly id = "mock-semantic@512";
  readonly dim = 512;
  /** Calibrated floor: keeps the dense leg at peer weight in recall fusion. */
  readonly minCosine = 0.2;

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    return vector as Float32Array;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => semanticVector(text, this.dim));
  }
}

function setup(embedder: Embedder = new SemanticMockEmbedder()) {
  const engine = new CortexEngine({ now: () => NOW, embedder });
  const human = generateKeypair("human:wave23", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

describe("wave23 enriched engine", () => {
  test("alias lookup and neighborhood resolve the canonical entity with descriptions", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art (MOCA) was co-founded by Colborn Bell in April 2020 as a virtual museum.",
      },
      human,
    );

    const org = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Museum of Crypto Art",
      kind: "Organization",
      description: "Virtual museum founded in 2020",
      aliases: ["MOCA"],
      evidenceIds: [evidence.id],
      modelId: MODEL,
    });
    const person = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Colborn Bell",
      kind: "Person",
      evidenceIds: [evidence.id],
      modelId: MODEL,
    });
    engine.enrichmentStore.upsertEnrichedRelation({
      scopeId,
      fromEntityId: org.id,
      toEntityId: person.id,
      predicate: "FOUNDED",
      description: "Co-founded MOCA in April 2020",
      evidenceIds: [evidence.id],
    });

    // Alias surface form must rank the canonical entity first.
    const lookup = engine.lookupEntity(scopeId, "MOCA");
    const match = lookup.matches.find((entry) => entry.id === org.id);
    expect(match).toBeDefined();
    expect(match?.name).toBe("Museum of Crypto Art");
    expect(match?.description).toBe("Virtual museum founded in 2020");
    expect(match?.aliases).toContain("MOCA");
    const neighbor = match?.neighbors.find((entry) => entry.name === "Colborn Bell");
    expect(neighbor?.predicate).toBe("FOUNDED");
    expect(neighbor?.description).toBe("Co-founded MOCA in April 2020");

    // Neighborhood resolution by alias, with enriched node/edge fields.
    const hood = engine.graphNeighborhood(scopeId, { entity: "MOCA" });
    expect(hood.center?.id).toBe(org.id);
    expect(hood.center?.name).toBe("Museum of Crypto Art");
    expect(hood.center?.description).toBe("Virtual museum founded in 2020");
    expect(hood.center?.aliases).toEqual(["MOCA"]);
    expect(hood.nodes.some((node) => node.name === "Colborn Bell")).toBe(true);
    const edge = hood.edges.find((entry) => entry.predicate === "FOUNDED");
    expect(edge).toBeDefined();
    expect(edge?.description).toBe("Co-founded MOCA in April 2020");
  });

  test("stored community summaries score on prose and surface in graphInspect", async () => {
    const { engine, human, scopeId } = setup();
    const docs = [
      "# Grain Society\nGrain Society coordinates with Kinetic Studio on the spring exhibition.",
      "# Grain Society\nGrain Society presents new installations with Kinetic Studio in Berlin.",
      "# Kinetic Studio\nKinetic Studio tours with Grain Society across three German cities.",
      "# Kinetic Studio\nKinetic Studio and Grain Society share a workshop programme.",
    ];
    for (const content of docs) {
      await engine.recordEvidence({ scopeId, content }, human);
    }

    const before = engine.graphInspect(scopeId);
    const detected = before.communities?.[0];
    expect(detected).toBeDefined();
    if (!detected) throw new Error("expected at least one detected community");

    engine.enrichmentStore.upsertCommunitySummary({
      scopeId,
      communityId: detected.id,
      title: "Shared Studio",
      summary: "An avant-garde circle staging boundary-pushing installations with Kinetic Studio.",
      entityNames: detected.entityNames,
      evidenceIds: detected.evidenceIds,
      size: detected.size,
      cohesion: detected.cohesion,
      modelId: MODEL,
    });
    // A curated summary whose cluster id no longer exists must stay searchable.
    engine.enrichmentStore.upsertCommunitySummary({
      scopeId,
      communityId: "community:nocturne-salon",
      title: "Nocturne Salon",
      summary: "Late-night gatherings for avant-garde film and sound.",
      entityNames: ["Nocturne Salon"],
      evidenceIds: [],
      size: 4,
      cohesion: 0.5,
      modelId: MODEL,
    });

    // No entity name carries the query words: only summary prose can score.
    for (const name of detected.entityNames) {
      expect(name.toLowerCase()).not.toContain("avant");
      expect(name.toLowerCase()).not.toContain("garde");
    }
    const search = engine.searchCommunities(scopeId, "avant-garde");
    const hit = search.matches.find((entry) => entry.id === detected.id);
    expect(hit).toBeDefined();
    expect(hit?.label).toBe("Shared Studio");
    expect(hit?.summary).toContain("avant-garde");
    expect(hit?.score).toBeGreaterThan(0);

    // Stored summaries outside the detected head are returned directly.
    const direct = engine.searchCommunities(scopeId, "nocturne");
    expect(direct.matches.some((entry) => entry.id === "community:nocturne-salon")).toBe(true);

    const after = engine.graphInspect(scopeId);
    const inspected = after.communities?.find((entry) => entry.id === detected.id);
    expect(inspected?.label).toBe("Shared Studio");
    expect(inspected?.summary).toContain("avant-garde");
  });

  test("forget() scrubs relation provenance and removes only the orphaned claim", async () => {
    const { engine, human, scopeId } = setup();
    const ev1 = await engine.recordEvidence(
      { scopeId, content: "Alpha Labs was founded by Dana Reed in 2019." },
      human,
    );
    const ev2 = await engine.recordEvidence(
      { scopeId, content: "Records confirm Dana Reed founded Alpha Labs." },
      human,
    );
    const org = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Alpha Labs",
      kind: "Organization",
      evidenceIds: [ev1.id, ev2.id],
      modelId: MODEL,
    });
    const founder = engine.enrichmentStore.upsertEnrichedEntity({
      scopeId,
      name: "Dana Reed",
      kind: "Person",
      evidenceIds: [ev1.id, ev2.id],
      modelId: MODEL,
    });
    const relation = engine.enrichmentStore.upsertEnrichedRelation({
      scopeId,
      fromEntityId: founder.id,
      toEntityId: org.id,
      predicate: "FOUNDED",
      evidenceIds: [ev1.id, ev2.id],
    });

    const relationRow = () =>
      engine.writeGateway.get<{ id: string; source_evidence_ids_json: string }>(
        "SELECT id, source_evidence_ids_json FROM relations WHERE id = ?",
        [relation.id],
      );

    engine.forget({ scopeId, evidenceId: ev1.id, reason: "wave23 scrub" }, human);
    const survived = relationRow();
    expect(survived).toBeDefined();
    expect(JSON.parse(survived?.source_evidence_ids_json ?? "[]")).toEqual([ev2.id]);

    engine.forget({ scopeId, evidenceId: ev2.id, reason: "wave23 scrub" }, human);
    expect(relationRow() ?? undefined).toBeUndefined();
  });

  test("engine.reembedScope backfills crypto-shredded rows and unlocks dense recall", async () => {
    const embedder = new SemanticMockEmbedder();
    const { engine, human, scopeId } = setup(embedder);
    const ids: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: `Archive record ${index} covers subject${index}x for project atlas.`,
          cryptoShred: true,
        },
        human,
      );
      ids.push(record.id);
    }

    const shredded = engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND content IS NULL",
      [scopeId],
    );
    expect(shredded?.n).toBe(20);

    // Simulate a scope that never got vectors written (foreign / legacy import).
    engine.writeGateway.clearIndexes(scopeId);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(0);

    const progress = await engine.reembedScope(scopeId, { batchSize: 8, concurrency: 4 });
    expect(progress).toMatchObject({
      scopeId,
      total: 20,
      processed: 20,
      embedded: 20,
      skipped: 0,
      failed: 0,
      embedderId: embedder.id,
      dim: 512,
    });
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(20);

    const recall = await engine.recall({ scopeId, query: "subject12x", k: 5 });
    expect(recall.status).toBe("ok");
    expect(recall.items[0]?.id).toBe(ids[12] as string);
  });
});

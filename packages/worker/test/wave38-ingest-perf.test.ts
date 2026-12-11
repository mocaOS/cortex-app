/**
 * Wave 38 slice 38-2 — zero-loss Tier D ingestion speedups.
 *
 * Three proofs, all hermetic (in-memory SQLite, scripted model, zero network):
 *
 *  1. **O(1) community belief lookup.** `assertCommunityBelief` used to call
 *     `listBeliefs(scope)` inside every community's write loop (143 × 6,321
 *     rows on the Wave 37 corpus). A 21-community run must read the scope's
 *     beliefs **once** per run and still insert/supersede every community
 *     belief exactly as before.
 *  2. **Singleton entity embedding triage.** Above
 *     `SINGLETON_TRIAGE_MIN_SCOPE_ENTITIES` (250) only graph-active entities
 *     are embedded (any relation endpoint, claim subject, *genuine secondary*
 *     alias — the own-name alias row every extraction registers does not
 *     count —, `>= 2` distinct evidence mentions or `>= 2` provenance evidence
 *     ids); on a `<= 250`-entity scope every entity is still embedded, so small
 *     fixtures and governance/crosslingual scopes keep 100% of their vectors.
 *  3. **Explicit wire preamble (restored).** `EXTRACTION_WIRE_PREAMBLE` pins
 *     the Wave 37 wording — `"answer in indexed wire form"`, the `Shape:`
 *     line and the 5-slot verbatim quote rule — instead of a slimmer text:
 *     live Wave 38 telemetry showed the shrunken preamble silently pushed
 *     models back to legacy JSON (`523 → 14` wire answers for `local-agent`,
 *     `0/33` for `qwen-4-35b-a3b` and `deepseek-v4-1-flash-1017-uncensored`,
 *     beliefs `6,321 → 3,079`).
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  ensureGraphEnrichmentSchema,
  type CompilerLlmClient,
} from "../src/index.ts";
import { EXTRACTION_WIRE_PREAMBLE } from "../src/wire-format.ts";

/* ------------------------------------------------------------------ fixtures */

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
  const human = generateKeypair("human:wave38-ingest", "human");
  const agent = generateKeypair("agent:wave38-ingest", "agent", "machine-1", "human:wave38-ingest");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

function mockLlm(handle: (call: MockCall) => unknown): {
  client: CompilerLlmClient;
  calls: MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave38-ingest-v1",
    endpointLabel: "mock://wave38-ingest",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      return { json: handle(call), usage: { inputTokens: 20, outputTokens: 8 } };
    },
  };
  return { client, calls };
}

/** Fenced chunks of one prompt: the fence index and the exact text sent. */
function fencedChunkEntries(prompt: string): Array<{ index: number; text: string }> {
  const out: Array<{ index: number; text: string }> = [];
  const regex = /<<<CORTEX_CHUNK_(\d+)(?:\s+source="[^"]*")?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/gu;
  for (const match of prompt.matchAll(regex)) {
    out.push({ index: Number(match[1]), text: match[2] ?? "" });
  }
  return out;
}

/* --------------------------------------- 1. O(1) community belief lookup */

const CLUSTER_ROOTS = [
  "Aurora",
  "Borealis",
  "Cinder",
  "Delta",
  "Ember",
  "Fathom",
  "Granite",
  "Harbor",
  "Ion",
  "Jasper",
  "Kestrel",
  "Lumen",
  "Maple",
  "Nimbus",
  "Orchid",
  "Pine",
  "Quartz",
  "Rivera",
  "Sable",
  "Tundra",
  "Umber",
] as const;

/** Four member names of cluster `index`, all lexically disjoint per cluster. */
function clusterNames(index: number): [string, string, string, string] {
  const root = CLUSTER_ROOTS[index] ?? `Cluster${index}`;
  return [`${root} Ledger`, `${root} Trust`, `${root} Works`, `${root} Systems`];
}

function clusterDoc(index: number): string {
  const [alpha, beta, gamma, delta] = clusterNames(index);
  return `Cluster ${index} operations note. ${alpha} founded ${beta} for the programme. ${beta} works for ${gamma} across every regional rollout. ${gamma} owns ${delta} in the shared ledger, and the team records each entry with its owner and audit status.`;
}

/** One component per cluster: entities and relations live in one chunk only. */
function clusterPayload(userPrompt: string): unknown {
  const entities: Array<Record<string, unknown>> = [];
  const relations: Array<Record<string, unknown>> = [];
  const chunks = fencedChunkEntries(userPrompt);
  for (let index = 0; index < CLUSTER_ROOTS.length; index += 1) {
    const names = clusterNames(index);
    const hosting = chunks.find((chunk) => chunk.text.includes(names[0]));
    if (hosting === undefined) continue;
    for (const name of names) {
      if (!hosting.text.includes(name)) continue;
      entities.push({ name, type: "Organization", chunks: [hosting.index] });
    }
    for (let slot = 0; slot + 1 < names.length; slot += 1) {
      relations.push({
        source: names[slot],
        target: names[slot + 1],
        predicate: "PART_OF",
        chunks: [hosting.index],
      });
    }
  }
  return { entities, relations, claims: [] };
}

const COMMUNITY_COUNT = 21;

function communityDigestLlm(revision: number): { client: CompilerLlmClient; calls: MockCall[] } {
  return mockLlm((call) => {
    if (call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
      const ids = [...call.userPrompt.matchAll(/^community: (\S+)$/gm)].map((match) => match[1]!);
      if (call.userPrompt.includes("Batched mode")) {
        return {
          summaries: ids.map((id) => ({
            id,
            title: `Theme ${id} rev${revision}`,
            summary: `Revision ${revision} covers the cluster entities and their relations.`,
          })),
        };
      }
      return {
        title: `Theme ${ids[0] ?? "single"} rev${revision}`,
        summary: `Revision ${revision} covers the cluster entities.`,
      };
    }
    return clusterPayload(call.userPrompt);
  });
}

/** Wraps `listBeliefs` so a test can assert the phase read the scope only once. */
function spyListBeliefs(engine: CortexEngine): { calls: () => number } {
  const original = engine.listBeliefs.bind(engine);
  let count = 0;
  engine.listBeliefs = ((
    scopeId: string,
    includeRetracted?: boolean,
  ): ReturnType<CortexEngine["listBeliefs"]> => {
    count += 1;
    return original(scopeId, includeRetracted);
  }) as CortexEngine["listBeliefs"];
  return { calls: () => count };
}

function communityBeliefStandings(
  engine: CortexEngine,
  scopeId: string,
): { live: number; superseded: number } {
  const row = engine.db
    .prepare(
      `SELECT
         SUM(CASE WHEN standing NOT IN ('retracted','superseded') THEN 1 ELSE 0 END) AS live,
         SUM(CASE WHEN standing = 'superseded' THEN 1 ELSE 0 END) AS superseded
       FROM beliefs WHERE scope_id = ? AND kind = 'community'`,
    )
    .get<{ live: number | null; superseded: number | null }>(scopeId);
  return { live: Number(row?.live ?? 0), superseded: Number(row?.superseded ?? 0) };
}

describe("Wave 38 — one belief read per communities phase", () => {
  test("21 communities read the scope's beliefs once and still insert every belief", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < COMMUNITY_COUNT; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: clusterDoc(index),
          sourceUri: `https://docs.example.com/w38/cluster-${index}.md`,
        },
        human,
      );
    }
    const beliefSpy = spyListBeliefs(engine);
    const llm = communityDigestLlm(1);
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();

    expect(result.communitiesSummarized).toBe(COMMUNITY_COUNT);
    // Wave 37 behaviour was one full-scope read per community (21 here, 143
    // live); Wave 38 preloads once for the whole phase.
    expect(beliefSpy.calls()).toBe(1);
    expect(communityBeliefStandings(engine, scopeId)).toEqual({
      live: COMMUNITY_COUNT,
      superseded: 0,
    });
  }, 60_000);

  test("a refresh supersedes each prior community belief through the same map", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < COMMUNITY_COUNT; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: clusterDoc(index),
          sourceUri: `https://docs.example.com/w38/refresh-${index}.md`,
        },
        human,
      );
    }
    const first = communityDigestLlm(1);
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: first.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
    }).run();
    expect(communityBeliefStandings(engine, scopeId)).toEqual({
      live: COMMUNITY_COUNT,
      superseded: 0,
    });

    const beliefSpy = spyListBeliefs(engine);
    const second = communityDigestLlm(2);
    const refreshed = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: second.client,
      scopeId,
      concurrency: 1,
      minCommunitySize: 2,
      mode: "communities",
    }).run();

    expect(refreshed.communitiesSummarized).toBe(COMMUNITY_COUNT);
    // The preload is the phase's only full-scope read on the refresh too.
    expect(beliefSpy.calls()).toBe(1);
    // Every prior digest is superseded exactly once, every community keeps one
    // live belief: byte-identical to the Wave 34 per-community read path.
    expect(communityBeliefStandings(engine, scopeId)).toEqual({
      live: COMMUNITY_COUNT,
      superseded: COMMUNITY_COUNT,
    });
    const contents = engine.db
      .prepare(
        `SELECT content FROM beliefs
         WHERE scope_id = ? AND kind = 'community' AND standing NOT IN ('retracted','superseded')`,
      )
      .all<{ content: string }>(scopeId)
      .map((row) => row.content);
    expect(contents).toHaveLength(COMMUNITY_COUNT);
    for (const content of contents) expect(content).toContain("Revision 2");
  }, 60_000);
});

/* ------------------------------------------ 2. singleton entity triage */

interface VectorizeHook {
  vectorizeEntities: (
    embedder: Embedder,
    options?: { onlyUnvectorized?: boolean },
  ) => Promise<void>;
}

/** A deterministic embedder that records every text it was asked to embed. */
function countingEmbedder(): { embedder: Embedder; texts: string[] } {
  const texts: string[] = [];
  const vector = (): Float32Array => Float32Array.from([1, 0, 0, 0]);
  const embedder: Embedder = {
    id: "counting-w38",
    dim: 4,
    async embed(text: string) {
      texts.push(text);
      return vector();
    },
    async embedBatch(batch: readonly string[]) {
      texts.push(...batch);
      return batch.map(() => vector());
    },
  };
  return { embedder, texts };
}

function seedEntity(
  engine: CortexEngine,
  scopeId: string,
  id: string,
  name: string,
  options?: { evidenceIds?: readonly string[]; aliases?: readonly string[] },
): void {
  const normalizedName = name.toLowerCase();
  engine.db
    .prepare(
      `INSERT INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, 'Organization', ?, 'llm:mock-w38', NULL, NULL, ?)`,
    )
    .run(
      id,
      scopeId,
      name,
      normalizedName,
      Date.now(),
      options?.evidenceIds === undefined ? null : JSON.stringify([...options.evidenceIds]),
    );
  // Production shape (`upsertEntity`, enricher.ts:4171-4179): every extracted
  // entity registers its **own** normalized name as an `entity_aliases` row.
  seedAlias(engine, scopeId, id, normalizedName, name);
  for (const alias of options?.aliases ?? []) {
    const normalizedAlias = alias.toLowerCase();
    if (normalizedAlias === normalizedName) continue;
    seedAlias(engine, scopeId, id, normalizedAlias, alias);
  }
}

function seedAlias(
  engine: CortexEngine,
  scopeId: string,
  entityId: string,
  normalizedAlias: string,
  display: string,
): void {
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO entity_aliases
       (scope_id, normalized_alias, entity_id, alias_display)
       VALUES (?, ?, ?, ?)`,
    )
    .run(scopeId, normalizedAlias, entityId, display);
}

function seedEvidenceMention(
  engine: CortexEngine,
  scopeId: string,
  entityId: string,
  evidenceId: string,
  suffix: string,
): void {
  engine.db
    .prepare(
      `INSERT INTO subject_mentions
       (id, scope_id, evidence_id, sentence_index, start_offset, end_offset,
        entity_id, surface, normalized_surface, mention_class, sentence_text, created_at)
       VALUES (?, ?, ?, 0, 0, 4, ?, 'Seed', 'seed', 'subject', 'Seed mention.', ?)`,
    )
    .run(`sm_w38_${suffix}`, scopeId, evidenceId, entityId, Date.now());
}

function vectorizedEntityIds(engine: CortexEngine, scopeId: string): Set<string> {
  const rows = engine.db
    .prepare(`SELECT entity_id FROM entity_vectors WHERE scope_id = ?`)
    .all<{ entity_id: string }>(scopeId);
  return new Set(rows.map((row) => row.entity_id));
}

function makeWorker(
  engine: CortexEngine,
  agent: PrincipalKeypair,
  scopeId: string,
): GraphEnrichmentWorker {
  const llm = mockLlm(() => ({ entities: [], relations: [], claims: [] }));
  return new GraphEnrichmentWorker({
    engine,
    signer: agent,
    llm: llm.client,
    scopeId,
    concurrency: 1,
  });
}

describe("Wave 38 — singleton entity embedding triage", () => {
  test("a >250-entity scope embeds only graph-active entities", async () => {
    const { engine, agent, scopeId } = setup();
    ensureGraphEnrichmentSchema(engine.db);

    // 300 isolated, single-chunk entities, each carrying the production
    // own-name `entity_aliases` row (`enricher.ts:4171-4179`) — the exact shape
    // that made an unfiltered alias probe match 100% of entities.
    for (let index = 0; index < 300; index += 1) {
      seedEntity(engine, scopeId, `ent_filler_${index}`, `Filler Entity ${index}`);
    }
    // One entity per activation rule, all with their own-name alias row.
    seedEntity(engine, scopeId, "ent_relation", "Relation Hub");
    seedEntity(engine, scopeId, "ent_relation_peer", "Relation Peer");
    seedEntity(engine, scopeId, "ent_claim", "Claim Subject");
    seedEntity(engine, scopeId, "ent_secondary_alias", "Secondary Alias Target", {
      aliases: ["Distinct Alternate Name"],
    });
    seedEntity(engine, scopeId, "ent_mentions", "Twice Mentioned");
    seedEntity(engine, scopeId, "ent_provenance", "Provenance Pair", {
      evidenceIds: ["ev_w38_a", "ev_w38_b"],
    });
    // ...and the negative twin of each: single evidence, no relation, no claim,
    // no distinct alias — only the canonical own-name alias row.
    seedEntity(engine, scopeId, "ent_once", "Once Mentioned");
    seedEntity(engine, scopeId, "ent_own_alias_only", "Own Alias Only");

    engine.db
      .prepare(
        `INSERT INTO relations
         (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight,
          created_at, description, source_evidence_ids_json, schema_version)
         VALUES ('rel_w38', ?, 'ent_relation', 'ent_relation_peer', 'PART_OF', NULL, 1, ?, NULL, '[]', 'cortex/relation-schema@1')`,
      )
      .run(scopeId, Date.now());
    engine.db
      .prepare(
        `INSERT INTO claim_facets
         (id, scope_id, evidence_id, belief_id, subject_entity_id, claim_key, attribute,
          value_summary, supersedes_claim_id, content_hash, created_at)
         VALUES ('cf_w38', ?, 'ev_w38_a', NULL, 'ent_claim', 'claim subject#state', 'state',
                 'active', NULL, 'hash_w38', ?)`,
      )
      .run(scopeId, Date.now());
    seedEvidenceMention(engine, scopeId, "ent_mentions", "ev_w38_a", "mentions_a");
    seedEvidenceMention(engine, scopeId, "ent_mentions", "ev_w38_b", "mentions_b");
    seedEvidenceMention(engine, scopeId, "ent_once", "ev_w38_a", "once_a");

    const { embedder, texts } = countingEmbedder();
    const worker = makeWorker(engine, agent, scopeId) as unknown as VectorizeHook;
    // Exactly the pre-resolution pass (`onlyUnvectorized: true`).
    await worker.vectorizeEntities(embedder, { onlyUnvectorized: true });

    const embedded = vectorizedEntityIds(engine, scopeId);
    expect(embedded).toEqual(
      new Set([
        "ent_relation",
        "ent_relation_peer",
        "ent_claim",
        "ent_secondary_alias",
        "ent_mentions",
        "ent_provenance",
      ]),
    );
    expect(texts).toHaveLength(6);
    // No isolated single-chunk entity paid an embedding call — even though all
    // 300 carry an own-name alias row.
    for (let index = 0; index < 300; index += 1) {
      expect(embedded.has(`ent_filler_${index}`)).toBe(false);
    }
    expect(embedded.has("ent_once")).toBe(false);
    expect(embedded.has("ent_own_alias_only")).toBe(false);

    // The graph pass reuses the same triage: nothing new to embed.
    await (worker as unknown as VectorizeHook).vectorizeEntities(embedder);
    expect(texts).toHaveLength(6);
  }, 60_000);

  test("a <=250-entity scope embeds 100% of its entities, isolated ones included", async () => {
    const { engine, agent, scopeId } = setup();
    ensureGraphEnrichmentSchema(engine.db);
    for (let index = 0; index < 40; index += 1) {
      seedEntity(engine, scopeId, `ent_small_${index}`, `Small Entity ${index}`);
    }

    const { embedder, texts } = countingEmbedder();
    const worker = makeWorker(engine, agent, scopeId) as unknown as VectorizeHook;
    await worker.vectorizeEntities(embedder, { onlyUnvectorized: true });

    const embedded = vectorizedEntityIds(engine, scopeId);
    expect(embedded.size).toBe(40);
    expect(texts).toHaveLength(40);
  }, 30_000);

  test("the 250/251 boundary is exact: 250 embeds every singleton, 251 skips them", async () => {
    // 250 isolated entities (own-name alias rows only): triage is inert.
    const atThreshold = setup();
    ensureGraphEnrichmentSchema(atThreshold.engine.db);
    for (let index = 0; index < 250; index += 1) {
      seedEntity(
        atThreshold.engine,
        atThreshold.scopeId,
        `ent_edge_${index}`,
        `Edge Entity ${index}`,
      );
    }
    const atEmbedder = countingEmbedder();
    const atWorker = makeWorker(
      atThreshold.engine,
      atThreshold.agent,
      atThreshold.scopeId,
    ) as unknown as VectorizeHook;
    await atWorker.vectorizeEntities(atEmbedder.embedder, { onlyUnvectorized: true });
    expect(vectorizedEntityIds(atThreshold.engine, atThreshold.scopeId).size).toBe(250);
    expect(atEmbedder.texts).toHaveLength(250);

    // 251 isolated entities: one above the threshold, every singleton skipped.
    const aboveThreshold = setup();
    ensureGraphEnrichmentSchema(aboveThreshold.engine.db);
    for (let index = 0; index < 251; index += 1) {
      seedEntity(
        aboveThreshold.engine,
        aboveThreshold.scopeId,
        `ent_edge_${index}`,
        `Edge Entity ${index}`,
      );
    }
    const aboveEmbedder = countingEmbedder();
    const aboveWorker = makeWorker(
      aboveThreshold.engine,
      aboveThreshold.agent,
      aboveThreshold.scopeId,
    ) as unknown as VectorizeHook;
    await aboveWorker.vectorizeEntities(aboveEmbedder.embedder, { onlyUnvectorized: true });
    expect(vectorizedEntityIds(aboveThreshold.engine, aboveThreshold.scopeId).size).toBe(0);
    expect(aboveEmbedder.texts).toHaveLength(0);
  }, 60_000);
});

/* ---------------------------- 3. explicit wire-form preamble (restored) */

describe("Wave 38 — explicit extraction wire preamble (restored in 38.1)", () => {
  /** Byte length of the Wave 37 preamble — the text that achieved 523/535. */
  const WAVE_37_PREAMBLE_CHARS = 1288;

  /**
   * Wave 38-2 cut the preamble to 75% by removing the explicit instruction
   * (`"answer in indexed wire form"`) and the `Shape:` line. Live Wave 38 and
   * Venice A/B telemetry proved the models then silently fell back to the
   * legacy JSON answer: `local-agent` wire answers `523 → 14`,
   * `qwen-4-35b-a3b` `0/33` wire, `deepseek-v4-1-flash-1017-uncensored` `0/33`
   * wire — doubling output bloat and halving beliefs (`6,321 → 3,079`).
   *
   * So this test pins the **explicit wire-form contract** (the restored Wave
   * 37 text, byte for byte) instead of minimising the length.
   */
  test("pins the explicit wire-form contract the models actually obey", () => {
    // The restored Wave 37 text, exactly — not a re-shrunk variant.
    expect(EXTRACTION_WIRE_PREAMBLE.length).toBe(WAVE_37_PREAMBLE_CHARS);
    expect(EXTRACTION_WIRE_PREAMBLE.startsWith("cortex/extract-wire@1")).toBe(true);
    // The two lines Wave 38-2 dropped and the live telemetry proved load-bearing.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("answer in indexed wire form");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("Shape:");
    // Structural invariants the prompt-fence tests already rely on.
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain('source="');
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain("<<<CORTEX_CHUNK");
    // `v: 1`, the E/N scaffold, relation shape and claim shape survive.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('"v":1');
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('"e":[["N1","Exact Name","Type"');
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('"t":[["E1","E2","PREDICATE",0]]');
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('"c":[["E1","attribute"');
    // The 5-slot verbatim-quote claim is the explicit default instruction.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain(
      '["E1","attribute","claim text","exact verbatim quote from chunk",chunk]',
    );
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("copied character-for-character");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("never drop the quote");
    expect(EXTRACTION_WIRE_PREAMBLE).not.toContain("Prefer the compact 4-slot claim");
    // Every rule, not every word: new entities, closed schema, 0-based chunk,
    // one-chunk omission, no invented refs.
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("Never redefine an E-ref");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("at most 16");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("closed Cortex relation schema");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("0-based chunk index");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain('0 or "0"');
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("one-chunk pack");
    expect(EXTRACTION_WIRE_PREAMBLE).toContain("lowest ref number that fits");
  });
});

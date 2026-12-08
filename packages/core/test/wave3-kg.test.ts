/**
 * Wave 3 — compositional multi-hop bridge chaining, IDF rare-term weighting,
 * temporal intent, deterministic communities and global sensemaking diversity.
 *
 * Every assertion is black-box over the public engine API: the tests build a
 * tiny corpus, call `recall()` / `graphInspect()` / the exported parsers and
 * check the ranking the user actually sees.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  detectCommunities,
  generateKeypair,
  idfRareWeight,
  parseTemporalIntent,
  type PrincipalKeypair,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function setup() {
  const engine = new CortexEngine();
  const human = generateKeypair("human:wave3-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave3", kind: "private" }, human);
  return { engine, human, scopeId: scope.id };
}

async function add(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  content: string,
  extra: Record<string, unknown> = {},
) {
  return engine.recordEvidence(
    {
      scopeId,
      content,
      sourceClass: "test",
      assertedBy: signer.principalId,
      cryptoShred: false,
      ...extra,
    },
    signer,
  );
}

describe("compositional bridge chaining", () => {
  test("round-2 pairs hidden bridge entities with unmatched query terms", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const hop1 = await add(
        engine,
        human,
        scopeId,
        "Cinderlight\nCinderlight is a film by Hollingsworth Pictures, directed by Robert Zemeckis.",
      );
      // The hidden bridge: only this passage and hop-1 mention Zemeckis, and
      // this one answers the county / birthplace part of the question.
      const hop2 = await add(
        engine,
        human,
        scopeId,
        "Robert Zemeckis\nRobert Zemeckis was born in Cook County; his birthplace is Cook County, Illinois.",
      );
      // A second passage naming the studio keeps both bridge names at a
      // document frequency of 2, which is the rarity band a round-2 hop needs.
      await add(
        engine,
        human,
        scopeId,
        "Hollingsworth Pictures\nHollingsworth Pictures is a studio based in Burbank.",
      );
      const distractors = [
        "County report\nBirthplace records for Cook County list many residents.",
        "Birthplace registry\nBirthplace of a director in another county, county file.",
        "County archive\nBirthplace county notes about a director born elsewhere.",
        "Cook County overview\nA county of Illinois with a birthplace monument.",
      ];
      for (const text of distractors) await add(engine, human, scopeId, text);

      const response = await engine.recall({
        scopeId,
        query:
          "Which county seat records the birthplace, cemetery, population, courthouse, museum, railway, library and station of the director of the Hollingsworth Pictures film Cinderlight?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      // Hop-1 stays #1: the targeted round-2 leg must never displace the direct
      // evidence the question already named.
      expect(response.items[0]?.id).toBe(hop1.id);
      const rank = response.items.findIndex((item) => item.id === hop2.id);
      expect(rank).toBeGreaterThan(0);
      expect(rank).toBeLessThanOrEqual(3);
    } finally {
      engine.close();
    }
  });
});

describe("IDF rare-term weighting", () => {
  test("one ultra-rare term outweighs four boilerplate words numerically", () => {
    const totalDocs = 5_000;
    const ultraRare = idfRareWeight(1, totalDocs);
    const generic = idfRareWeight(800, totalDocs);
    expect(ultraRare).toBeGreaterThan(generic * 4);
    expect(generic).toBeGreaterThan(0);
    // A token absent from the corpus contributes the floor, never a negative.
    expect(idfRareWeight(totalDocs * 2, totalDocs)).toBeGreaterThanOrEqual(0.05);
  });

  test("one ultra-rare term outranks boilerplate study vocabulary", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const boilerplate =
        "Study patients risk levels treatment protein associated cells study patients risk levels treatment associated.";
      for (let i = 0; i < 56; i += 1) {
        await add(engine, human, scopeId, `${boilerplate} Cohort ${i}.`);
      }
      const rare = await add(
        engine,
        human,
        scopeId,
        "Hepcidin study: hepcidin regulates iron; patients risk levels treatment.",
      );
      const repeaters: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const record = await add(
          engine,
          human,
          scopeId,
          `${boilerplate} ${boilerplate} ${boilerplate} Boilerplate ${i}.`,
        );
        repeaters.push(record.id);
      }

      const response = await engine.recall({
        scopeId,
        query: "hepcidin study patients risk levels treatment",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.id).toBe(rare.id);
      const repeaterIds = new Set(repeaters);
      const bestRepeater = response.items
        .filter((item) => repeaterIds.has(item.id))
        .reduce((best, item) => Math.max(best, item.score), 0);
      expect(response.items[0]!.score).toBeGreaterThan(bestRepeater);
    } finally {
      engine.close();
    }
  });
});

describe("temporal intent", () => {
  test("parses freshness, historical and explicit period cues", () => {
    const fresh = parseTemporalIntent("What is the current provider now?");
    expect(fresh.preferRecent).toBe(true);
    expect(fresh.preferOlder).toBe(false);
    expect(fresh.hasCue).toBe(true);

    const older = parseTemporalIntent("Who was the original director previously?");
    expect(older.preferOlder).toBe(true);
    expect(older.preferRecent).toBe(false);

    const month = parseTemporalIntent("What changed in May 2023?");
    expect(month.targetStartMs).toBe(Date.UTC(2023, 4, 1, 0, 0, 0, 0));
    expect(month.targetEndMs).toBe(Date.UTC(2023, 5, 0, 23, 59, 59, 999));

    const year = parseTemporalIntent("Which plant opened in 2019?");
    expect(year.targetStartMs).toBe(Date.UTC(2019, 0, 1, 0, 0, 0, 0));
    expect(year.targetEndMs).toBe(Date.UTC(2019, 11, 31, 23, 59, 59, 999));

    const none = parseTemporalIntent("Hepcidin regulates iron metabolism");
    expect(none.hasCue).toBe(false);
    expect(none.targetStartMs).toBeUndefined();
  });

  test("knowledge-update query ranks the updated session above the outdated one", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const outdated = await add(engine, human, scopeId, "The provider is Contoso. Provider account.", {
        validAt: Date.UTC(2022, 0, 15),
        recordedAt: Date.UTC(2022, 0, 15),
      });
      const updated = await add(engine, human, scopeId, "The provider is Northwind. Provider account.", {
        validAt: Date.UTC(2024, 5, 10),
        recordedAt: Date.UTC(2024, 5, 10),
      });
      const response = await engine.recall({
        scopeId,
        query: "What is the current provider now?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const updatedRank = response.items.findIndex((item) => item.id === updated.id);
      const outdatedRank = response.items.findIndex((item) => item.id === outdated.id);
      expect(updatedRank).toBeGreaterThanOrEqual(0);
      expect(updatedRank).toBeLessThan(outdatedRank === -1 ? Number.POSITIVE_INFINITY : outdatedRank);
    } finally {
      engine.close();
    }
  });
});

describe("deterministic graph communities", () => {
  test("label propagation finds multi-cluster graphs deterministically", () => {
    const graph = {
      nodes: [
        { id: "a1", type: "entity" as const, label: "Aurora Payment Service" },
        { id: "a2", type: "entity" as const, label: "Aurora Payment Gateway" },
        { id: "a3", type: "entity" as const, label: "Aurora Merchant" },
        { id: "e1", type: "evidence" as const },
        { id: "b1", type: "entity" as const, label: "Baltic Steel Works" },
        { id: "b2", type: "entity" as const, label: "Baltic Furnace" },
        { id: "b3", type: "entity" as const, label: "Baltic Foundry" },
        { id: "e2", type: "evidence" as const },
      ],
      edges: [
        { source: "a1", target: "e1", weight: 2 },
        { source: "a2", target: "e1", weight: 2 },
        { source: "a3", target: "e1", weight: 1 },
        { source: "b1", target: "e2", weight: 2 },
        { source: "b2", target: "e2", weight: 2 },
        { source: "b3", target: "e2", weight: 1 },
      ],
    };
    const first = detectCommunities(graph);
    const second = detectCommunities(graph);
    expect(first.length).toBe(2);
    expect(first).toEqual(second);
    expect(new Set(first.map((community) => community.label)).size).toBe(2);
    for (const community of first) {
      expect(community.entityNames.length).toBeGreaterThan(0);
      expect(community.evidenceIds.length).toBeGreaterThan(0);
    }
  });

  test("engine exposes communities on graphInspect", async () => {
    const { engine, human, scopeId } = setup();
    try {
      for (let i = 0; i < 3; i += 1) {
        await add(
          engine,
          human,
          scopeId,
          `Aurora Payment Service\nAurora Payment Service handles settlement ${i}.`,
        );
        await add(
          engine,
          human,
          scopeId,
          `Baltic Steel Works\nBaltic Steel Works supplies furnaces ${i}.`,
        );
      }
      const direct = engine.detectCommunities(scopeId);
      expect(direct.length).toBeGreaterThanOrEqual(2);
      const inspected = engine.graphInspect(scopeId);
      expect(inspected.communities).toBeDefined();
      expect(inspected.communities!.length).toBeGreaterThanOrEqual(2);
      expect(inspected.communities!.map((entry) => entry.id)).toEqual(
        direct.slice(0, inspected.communities!.length).map((entry) => entry.id),
      );
    } finally {
      engine.close();
    }
  });
});

describe("global sensemaking diversity", () => {
  test("distinct sources are covered instead of repeating one source", async () => {
    const { engine, human, scopeId } = setup();
    try {
      const shared =
        "Main risks across all plants: the risk overview lists every plant.";
      const repeated = [];
      for (let i = 0; i < 3; i += 1) {
        repeated.push(
          await add(engine, human, scopeId, `${shared} Chunk ${i}.`, {
            sourceUri: "https://one.example.org/doc/supply",
          }),
        );
      }
      const distinctOne = await add(
        engine,
        human,
        scopeId,
        `${shared} Labour review.`,
        { sourceUri: "https://two.example.org/doc/labour" },
      );
      const distinctTwo = await add(
        engine,
        human,
        scopeId,
        `${shared} Carbon review.`,
        { sourceUri: "https://three.example.org/doc/carbon" },
      );

      const response = await engine.recall({
        scopeId,
        query: "What are the main risks across all plants?",
        k: 5,
        maxTokens: 100_000,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      const ids = response.items.map((item) => item.id);
      const repeatedIds = new Set(repeated.map((record) => record.id));
      expect(ids).toContain(distinctOne.id);
      expect(ids).toContain(distinctTwo.id);
      // The third chunk from the same source must rank behind both distinct
      // sources instead of crowding them out of a global overview.
      const repeatedRanks = ids
        .map((id, index) => ({ id, index }))
        .filter((entry) => repeatedIds.has(entry.id))
        .map((entry) => entry.index);
      const distinctRanks = [ids.indexOf(distinctOne.id), ids.indexOf(distinctTwo.id)];
      expect(repeatedRanks.length).toBe(3);
      expect(Math.max(...repeatedRanks)).toBeGreaterThan(Math.max(...distinctRanks));
    } finally {
      engine.close();
    }
  });
});

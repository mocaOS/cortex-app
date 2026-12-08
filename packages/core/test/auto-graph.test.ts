/**
 * Auto-extracted knowledge graph regressions.
 *
 * LazyGraphRAG / HippoRAG-2 zero-LLM graph: raw ingested evidence must produce
 * its own `passage <-> entity` links so multi-hop recall works without any
 * curated `assertBelief` / `upsertEntity` call. These tests pin the extractor
 * (title, proper nouns, German umlauts, acronyms/identifiers, stopword
 * stripping), the 2-hop / 3-hop bridge expansion, and deletion safety.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  extractAutoEntities,
  generateKeypair,
  type EvidenceRecord,
} from "../src/index.ts";

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-auto-graph-test-"));
  cleanups.push(dir);
  return dir;
}

function names(content: string): string[] {
  return extractAutoEntities(content).map((mention) => mention.normalizedName);
}

function mention(content: string, normalizedName: string) {
  return extractAutoEntities(content).find((entry) => entry.normalizedName === normalizedName);
}

describe("extractAutoEntities", () => {
  test("reads a plain first-line title and its disambiguated base form", () => {
    const content =
      "Mercury (planet)\nMercury is the smallest planet in the Solar System and orbits the Sun.";
    const title = mention(content, "mercury planet");
    expect(title?.isTitle).toBe(true);
    expect(title?.weight).toBe(2);
    const base = mention(content, "mercury");
    expect(base?.isTitle).toBe(true);
    expect(base?.weight).toBeGreaterThan(1.5);
    expect(names(content)).toContain("solar system");
  });

  test("reads a Markdown heading and keeps multi-word proper-noun spans", () => {
    const content = [
      "## Back to the Future",
      "Robert Zemeckis directed the film. Michael J. Fox starred as Marty McFly.",
    ].join("\n");
    const result = names(content);
    expect(result).toContain("back to the future");
    expect(result).toContain("robert zemeckis");
    expect(mention(content, "back to the future")?.isTitle).toBe(true);
    // A sentence is never mistaken for a title.
    expect(names("The film was a hit. It starred Michael J. Fox.")).not.toContain(
      "the film was a hit",
    );
  });

  test("keeps German umlauts, German names and bilingual acronyms", () => {
    const content = [
      "Zürcher Kantonalbank",
      "Die Zürcher Kantonalbank meldet die DSGVO-konforme Verarbeitung für die Überwachung.",
    ].join("\n");
    const result = names(content);
    expect(result).toContain("zürcher kantonalbank");
    expect(result).toContain("dsgvo");
    expect(result).not.toContain("die");
    expect(result).not.toContain("für");
  });

  test("captures acronyms and hyphenated scientific identifiers", () => {
    const result = names(
      "IL-6 and SARS-CoV-2 were measured; ATP, DNA and RNA stayed stable in the EU cohort.",
    );
    expect(result).toContain("il-6");
    expect(result).toContain("sars-cov");
    expect(result).toContain("atp");
    expect(result).toContain("dna");
    expect(result).toContain("eu");
  });

  test("strips sentence-start stopwords and caps the mention list", () => {
    expect(names("The Federal Reserve raised rates. In West Germany it mattered.")).toContain(
      "federal reserve",
    );
    expect(names("In West Germany the reform passed.")).toContain("west germany");
    const noisy = Array.from({ length: 40 }, (_, index) => `Organization Number${index} met.`).join(" ");
    const extracted = extractAutoEntities(noisy);
    expect(extracted.length).toBeLessThanOrEqual(24);
    expect(new Set(extracted.map((entry) => entry.normalizedName)).size).toBe(extracted.length);
  });

  test("returns nothing for empty or entity-free text", () => {
    expect(extractAutoEntities("")).toEqual([]);
    expect(extractAutoEntities("   \n  \n")).toEqual([]);
    expect(extractAutoEntities("the quick brown fox jumps over the lazy dog.")).toEqual([]);
  });
});

interface Chain {
  engine: CortexEngine;
  scopeId: string;
  human: ReturnType<typeof generateKeypair>;
  docA: EvidenceRecord;
  docB: EvidenceRecord;
  docC: EvidenceRecord;
  distractors: EvidenceRecord[];
}

/**
 * Three raw documents, zero curation:
 *
 *   A  titled "Osprey Network"    mentions Halvard Institute
 *   B  titled "Halvard Institute" mentions Corvid Protocol
 *   C  titled "Corvid Protocol"   holds the answer
 *
 * The query shares no content token with C, so C can only enter top-5 through
 * the 2-hop / 3-hop bridge chain.
 */
async function buildChain(): Promise<Chain> {
  const engine = new CortexEngine({ dbPath: join(tempDir(), "auto-graph.sqlite") });
  const human = generateKeypair("human:auto-graph", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "auto graph chain", kind: "private" }, human);

  const write = async (content: string): Promise<EvidenceRecord> =>
    engine.recordEvidence(
      {
        scopeId: scope.id,
        content,
        sourceClass: "test:auto-graph",
        assertedBy: human.principalId,
        integrity: "verified_internal",
        cryptoShred: false,
      },
      human,
    );

  const docA = await write(
    [
      "Osprey Network",
      "The Osprey Network logs every courier drop. Its archive is operated by the Halvard Institute.",
    ].join("\n"),
  );
  const docB = await write(
    [
      "Halvard Institute",
      "The Halvard Institute curates the courier archive. Handlers rekey courier drops under the Corvid Protocol.",
    ].join("\n"),
  );
  const docC = await write(
    [
      "Corvid Protocol",
      "Handlers swap keys every ninety days and the ledger is reissued at each swap.",
    ].join("\n"),
  );

  const distractors: EvidenceRecord[] = [];
  for (const [title, body] of [
    ["Glacier Retreat", "Alpine glacier retreat accelerated after the 1990 thermal anomaly."],
    ["Photosynthesis", "Chloroplast thylakoid membranes convert photon energy into chemical bonds."],
    ["Tram Schedules", "Night trams depart every thirty minutes from the central interchange."],
    ["Bee Colonies", "Varroa mite infestations reduced overwintering bee colony survival."],
    ["Volcanic Ash", "Ash plumes disrupted aviation across the northern corridor."],
    ["Bond Yields", "Long-dated bond yields inverted against short maturities."],
    ["Coral Bleaching", "Thermal stress bleached shallow coral reefs for three seasons."],
    ["Bicycle Lanes", "Protected bicycle lanes reduced cyclist injuries in dense districts."],
    ["Coffee Rust", "Coffee leaf rust spread through shaded plantations after heavy rainfall."],
    ["Tidal Turbines", "Tidal turbine arrays generated predictable baseload electricity."],
  ] as const) {
    distractors.push(await write(`${title}\n${body}`));
  }

  return { engine, scopeId: scope.id, human, docA, docB, docC, distractors };
}

function topIds(response: Awaited<ReturnType<CortexEngine["recall"]>>): string[] {
  return response.items.map((item) => item.id);
}

describe("automatic multi-hop graph", () => {
  test("a 2-hop/3-hop raw-document chain surfaces every hop in top-5", async () => {
    const chain = await buildChain();
    try {
      // Zero curation: the graph must come from raw ingest alone.
      const entityLinks = chain.engine.db
        .prepare("SELECT COUNT(*) AS count FROM entities")
        .get<{ count: number }>();
      expect(entityLinks?.count).toBe(0);
      const autoLinks = chain.engine.db
        .prepare("SELECT COUNT(*) AS count FROM auto_entity_links WHERE scope_id = ?")
        .get<{ count: number }>(chain.scopeId);
      expect((autoLinks?.count ?? 0) > 0).toBe(true);

      const response = await chain.engine.recall({
        scopeId: chain.scopeId,
        query: "Which cadence does the courier service described by the Osprey Network use?",
        k: 5,
        maxTokens: 4000,
      });
      const ids = topIds(response);
      expect(response.status).toBe("ok");
      expect(ids).toContain(chain.docA.id);
      expect(ids).toContain(chain.docB.id);
      // Hop-3: doc C shares no query token, only the bridge entities.
      expect(ids).toContain(chain.docC.id);
      expect(ids.indexOf(chain.docC.id)).toBeLessThanOrEqual(4);
      expect(ids).not.toContain(chain.distractors[0]?.id as string);
    } finally {
      chain.engine.close();
    }
  });

  test("forget() drops the derived links and breaks no positive control", async () => {
    const chain = await buildChain();
    try {
      const before = await chain.engine.recall({
        scopeId: chain.scopeId,
        query: "Which cadence does the courier service described by the Osprey Network use?",
        k: 5,
        maxTokens: 4000,
      });
      expect(topIds(before)).toContain(chain.docC.id);

      const forgotten = chain.engine.forget(
        { evidenceId: chain.docB.id, reason: "deletion baseline" },
        chain.human,
      );
      expect(forgotten.retractedEvidenceIds).toContain(chain.docB.id);

      const orphaned = chain.engine.db
        .prepare("SELECT COUNT(*) AS count FROM auto_entity_links WHERE owner_id = ?")
        .get<{ count: number }>(chain.docB.id);
      expect(orphaned?.count).toBe(0);

      const after = await chain.engine.recall({
        scopeId: chain.scopeId,
        query: "Which cadence does the courier service described by the Osprey Network use?",
        k: 5,
        maxTokens: 4000,
      });
      const ids = topIds(after);
      expect(ids).not.toContain(chain.docB.id);
      // The bridge is gone, so the 3rd hop must not be reachable any more.
      expect(ids).not.toContain(chain.docC.id);
      // The first hop is untouched.
      expect(ids).toContain(chain.docA.id);
    } finally {
      chain.engine.close();
    }
  });

  test("unknown topics still abstain honestly", async () => {
    const chain = await buildChain();
    try {
      const response = await chain.engine.recall({
        scopeId: chain.scopeId,
        query: "What did the Zephyrine Quorum decide about lunar kelp tariffs?",
        k: 5,
        maxTokens: 4000,
      });
      expect(response.status).toBe("nothing_known");
      expect(response.items).toHaveLength(0);
    } finally {
      chain.engine.close();
    }
  });
});

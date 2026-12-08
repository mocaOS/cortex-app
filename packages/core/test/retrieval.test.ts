/**
 * Retrieval hygiene regressions: bilingual stopword handling, FTS5 porter
 * stemming, hyphenated alphanumeric codes and the deterministic embedder's
 * content-word features.
 *
 * These tests pin the behaviours that made the lexical and dense legs noisy on
 * long real-world corpora: function words turned into prefix wildcards, no
 * morphological matching, and n-gram vectors that scored unrelated passages as
 * similar.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CortexEngine,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  openDatabase,
  type ScopeKind,
} from "../src/index.ts";

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length > 0) {
    rmSync(cleanups.pop() as string, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-retrieval-test-"));
  cleanups.push(dir);
  return dir;
}

function setup(kind: ScopeKind = "private") {
  const engine = new CortexEngine();
  const human = generateKeypair("human:curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: `retrieval ${kind}`, kind }, human);
  return { engine, human, scopeId: scope.id };
}

/** FTS-only recall: a foreign `embedderId` skips the dense leg entirely. */
const FTS_ONLY = { embedderId: "test:fts-only" };

describe("lexical retrieval hygiene", () => {
  test("a document matching every distinctive query term outranks a common-term repeater", async () => {
    const { engine, human, scopeId } = setup();
    const target = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Homozygous alpha thalassemia trait raises microerythrocyte count and severe anemia vulnerability.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const repeaterOne = await engine.recordEvidence(
      {
        scopeId,
        content: `The count of the trait is a count in the of a the count. ${"count ".repeat(200)}`,
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const repeaters = [repeaterOne];
    for (let i = 0; i < 4; i += 1) {
      repeaters.push(
        await engine.recordEvidence(
          {
            scopeId,
            content: `Count number ${i}: the count of a trait is in the of the count and the count.`,
            sourceClass: "test",
            assertedBy: human.principalId,
          },
          human,
        ),
      );
    }
    const response = await engine.recall({
      scopeId,
      query: "high microerythrocyte count raises vulnerability of severe anemia in homozygous alpha thalassemia trait",
      k: 5,
      maxTokens: 100_000,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    expect(response.items[0]?.id).toBe(target.id);
    const repeaterIds = new Set(repeaters.map((record) => record.id));
    const bestRepeater = response.items
      .filter((item) => repeaterIds.has(item.id))
      .reduce<number>((best, item) => Math.max(best, item.score), 0);
    expect(response.items[0]!.score).toBeGreaterThan(bestRepeater);
    engine.close();
  });

  test("FTS5 porter stemming matches morphological variants", async () => {
    const { engine, human, scopeId } = setup();
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: "The protein inhibits replication of the viral genome.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    for (const query of ["inhibition", "replicated", "inhibiting"]) {
      const response = await engine.recall({
        scopeId,
        query,
        k: 5,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.items[0]?.id).toBe(record.id);
    }
    engine.close();
  });

  test("hyphenated alphanumeric codes stay searchable through their parts and joined form", async () => {
    const { engine, human, scopeId } = setup();
    const hyphenated = await engine.recordEvidence(
      {
        scopeId,
        content: "Serum IL-6 levels rose after the intervention.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const joined = await engine.recordEvidence(
      {
        scopeId,
        content: "The IL6 receptor was blocked by the antibody.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const split = await engine.recall({ scopeId, query: "il-6", k: 5, ...FTS_ONLY });
    expect(split.status).toBe("ok");
    expect(new Set(split.items.map((item) => item.id))).toEqual(
      new Set([hyphenated.id, joined.id]),
    );
    const code = await engine.recall({ scopeId, query: "IL6", k: 5, ...FTS_ONLY });
    expect(code.status).toBe("ok");
    expect(code.items[0]?.id).toBe(joined.id);
    engine.close();
  });

  test("stopword-only queries still search through the unfiltered fallback", async () => {
    const { engine, human, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: "Was ist das für ein Ding?",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    const response = await engine.recall({ scopeId, query: "was ist das?", k: 5, ...FTS_ONLY });
    expect(response.status).toBe("ok");
    expect(response.items.length).toBeGreaterThan(0);
    engine.close();
  });

  test("unrelated queries abstain cleanly over a real-size-nothing corpus", async () => {
    const { engine, human, scopeId } = setup();
    for (const content of [
      "The quarterly budget was approved by finance on Tuesday.",
      "Penguins migrate across the southern ocean each autumn.",
      "The launch window opens on Friday morning.",
    ]) {
      await engine.recordEvidence({ scopeId, content, sourceClass: "test", assertedBy: human.principalId }, human);
    }
    const response = await engine.recall({
      scopeId,
      query: "zzq karyotype thixotropy borborygmus",
      k: 5,
    });
    expect(response.status).toBe("nothing_known");
    expect(response.items).toHaveLength(0);
    engine.close();
  });

  test("a noisy dense hit cannot seed graph expansion into an unrelated answer", async () => {
    const { engine, human, scopeId } = setup();
    const evidence = await engine.recordEvidence(
      {
        scopeId,
        content: "Customer refunds are capped at 500 EUR per order.",
        sourceClass: "test",
        assertedBy: human.principalId,
      },
      human,
    );
    await engine.assertBelief(
      {
        scopeId,
        kind: "fact",
        claimKey: "payments.refund_limit",
        content: "Refunds are capped at 500 EUR per order.",
        derivedFrom: [evidence.id],
        entities: [{ name: "Refund cap", kind: "policy" }],
      },
      human,
    );
    const response = await engine.recall({
      scopeId,
      query: "Neptune kombucha brewery?",
      k: 5,
    });
    expect(response.status).toBe("nothing_known");
    engine.close();
  });
});

describe("FTS5 tokenizer migration", () => {
  test("rebuilds a legacy unicode61 evidence_fts table in place", async () => {
    const dbPath = join(tempDir(), "legacy.db");
    const seed = new CortexEngine({ dbPath });
    const human = generateKeypair("human:legacy", "human");
    seed.registerPrincipal(human);
    const scope = seed.createScope({ name: "legacy", kind: "private" }, human);
    const record = await seed.recordEvidence(
      {
        scopeId: scope.id,
        content: "The compound inhibits inflammatory signalling.",
        sourceClass: "test",
        assertedBy: human.principalId,
        cryptoShred: false,
      },
      human,
    );
    seed.close();

    // Simulate a database written before the porter tokenizer existed.
    const legacy = openDatabase(dbPath);
    legacy.exec("DROP TABLE evidence_fts");
    legacy.exec(
      `CREATE VIRTUAL TABLE evidence_fts USING fts5(
         id UNINDEXED, scope_id UNINDEXED, content,
         tokenize = 'unicode61 remove_diacritics 2'
       )`,
    );
    legacy.exec(
      `INSERT INTO evidence_fts (id, scope_id, content)
       SELECT id, scope_id, content FROM evidence WHERE content IS NOT NULL`,
    );
    legacy.close();

    const upgraded = new CortexEngine({ dbPath });
    const schema = upgraded.db
      .prepare("SELECT sql FROM sqlite_master WHERE name = 'evidence_fts'")
      .get<{ sql: string }>()?.sql ?? "";
    expect(schema).toContain("porter");
    expect(
      upgraded.db.prepare("SELECT COUNT(*) AS n FROM evidence_fts").get<{ n: number }>()?.n,
    ).toBe(1);
    const response = await upgraded.recall({
      scopeId: scope.id,
      query: "inflammation",
      k: 5,
      ...FTS_ONLY,
    });
    expect(response.items[0]?.id).toBe(record.id);
    upgraded.close();
  });
});

describe("deterministic embedder content features", () => {
  const embedder = new DeterministicMultilingualEmbedder(256);

  const cosine = (a: Float32Array, b: Float32Array): number => {
    let dot = 0;
    for (let i = 0; i < a.length; i += 1) dot += (a[i] ?? 0) * (b[i] ?? 0);
    return dot;
  };

  test("keeps paraphrase similarity while separating unrelated passages", () => {
    const a = embedder.embedSync("The quarterly budget was approved by finance.");
    const b = embedder.embedSync("Finance approved the quarterly budget.");
    const c = embedder.embedSync("Penguins migrate across the southern ocean.");
    expect(cosine(a, b)).toBeGreaterThan(0.6);
    expect(cosine(a, c)).toBeLessThan(0.15);
  });

  test("stopword-only input still embeds (fallback)", () => {
    const vec = embedder.embedSync("the of and is in a");
    expect(vec.length).toBe(256);
    expect(vec.some((value) => value !== 0)).toBe(true);
  });

  test("German compounds stay close through char grams", () => {
    const a = embedder.embedSync("Die Betriebsvereinbarung regelt die Arbeitszeiterfassung.");
    const b = embedder.embedSync("Arbeitszeiterfassung laut Betriebsvereinbarung.");
    const c = embedder.embedSync("Der Urlaubsantrag wurde genehmigt.");
    expect(cosine(a, b)).toBeGreaterThan(cosine(a, c));
  });

  test("embedSync stays under the 0.3 ms feature-building budget", () => {
    const passage =
      "Homozygous alpha thalassemia trait raises microerythrocyte count and severe anemia vulnerability in carriers.";
    embedder.embedSync(passage);
    const iterations = 500;
    const started = performance.now();
    for (let i = 0; i < iterations; i += 1) embedder.embedSync(passage);
    const perCall = (performance.now() - started) / iterations;
    expect(perCall).toBeLessThan(0.3);
  });
});

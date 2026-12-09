/**
 * Wave 5 — transcript entity hygiene + post-rerank global diversity.
 *
 * Two honest regressions are pinned here:
 *
 * 1. Diarised sessions ("User: …", "Assistant: …") and calendar words must not
 *    become auto-graph entities: those fake names bridge unrelated
 *    conversations and drown genuine anchors in personal-memory recall.
 * 2. A broad/global query must stay theme-diverse even when a cross-encoder
 *    reranker clusters its top-10 onto one dominant source.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  decomposeQuery,
  extractAutoEntities,
  generateKeypair,
  type PrincipalKeypair,
  type Reranker,
  type RerankResult,
} from "../src/index.ts";

const FTS_ONLY = { embedderId: "test:fts-only" };

function names(content: string): string[] {
  return extractAutoEntities(content).map((mention) => mention.normalizedName);
}

function setup(options: { reranker?: Reranker } = {}) {
  const engine = new CortexEngine(options.reranker ? { reranker: options.reranker } : {});
  const human = generateKeypair("human:wave5-curator", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ name: "wave5", kind: "private" }, human);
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

describe("transcript entity hygiene", () => {
  test("dialog roles, weekday and interjections never become entities", () => {
    const extracted = names(
      "User: Hey Monday!\nAssistant: Sure, let's check Aurora in Frankfurt.",
    );
    expect(extracted).toContain("aurora");
    expect(extracted).toContain("frankfurt");
    for (const noise of ["user", "assistant", "monday", "hey", "sure"]) {
      expect(extracted).not.toContain(noise);
    }
  });

  test("German calendar words and role labels are dropped too", () => {
    const extracted = names(
      "Session 2024-03-04:\nSystem: Montag, 4. März.\nHuman: Danke, der Termin bei Aurora bleibt.",
    );
    expect(extracted).toContain("aurora");
    for (const noise of ["system", "montag", "human", "march"]) {
      expect(extracted).not.toContain(noise);
    }
  });
});

describe("first-person memory recall stays simple", () => {
  test("personal question is not split into synthetic nested clauses", () => {
    const decomposition = decomposeQuery("What did I tell my doctor about my knee in May?");
    expect(decomposition.kind).toBe("simple");
    expect(decomposition.subQueries).toEqual([]);
  });

  test("explicit two-arm comparison still decomposes", () => {
    expect(decomposeQuery("Which of my films, Alpha or Beta, came first?").kind).not.toBe("simple");
  });
});

/**
 * Adversarial reranker: it ignores retrieval evidence and pushes every chunk
 * of the dominant source to the head of its list, exactly like a cross-encoder
 * that over-fits a repeated header block.
 */
class DominantSourceReranker implements Reranker {
  readonly id = "test:dominant-source";
  async rerank(_query: string, documents: string[]): Promise<RerankResult[]> {
    return documents
      .map((document, index) => ({
        index,
        score: document.includes("dominant-theme") ? 1 : 0.1,
      }))
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}

describe("post-rerank global diversity", () => {
  test("diversity holds even when the reranker clusters one source at the top", async () => {
    const { engine, human, scopeId } = setup({ reranker: new DominantSourceReranker() });
    try {
      const shared =
        "Main risks across all plants: the risk overview lists every plant and every risk.";
      const dominantUri = "https://one.example.org/doc/supply";
      const dominant = [];
      for (let i = 0; i < 5; i += 1) {
        dominant.push(
          await add(engine, human, scopeId, `${shared} dominant-theme chunk ${i}.`, {
            sourceUri: dominantUri,
          }),
        );
      }
      const distinctUris = [
        "https://two.example.org/doc/labour",
        "https://three.example.org/doc/carbon",
        "https://four.example.org/doc/water",
        "https://five.example.org/doc/logistics",
      ];
      for (const [index, uri] of distinctUris.entries()) {
        await add(engine, human, scopeId, `${shared} distinct theme ${index}.`, {
          sourceUri: uri,
        });
      }

      const response = await engine.recall({
        scopeId,
        query: "What are the main risks across all plants?",
        k: 6,
        maxTokens: 100_000,
        rerank: true,
        ...FTS_ONLY,
      });
      expect(response.status).toBe("ok");
      expect(response.stats.reranked).toBe(true);
      const uris = response.items.map((item) => item.sourceUri ?? "");
      expect(uris.filter((uri) => uri === dominantUri).length).toBeLessThanOrEqual(2);
      expect(new Set(uris).size).toBeGreaterThanOrEqual(4);
      expect(dominant.length).toBe(5);
    } finally {
      engine.close();
    }
  });
});

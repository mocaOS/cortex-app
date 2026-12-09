/**
 * Wave 27 — asymmetric instruction-aware query formatting.
 *
 * Pins the query-side-only contract for known public embedding families and
 * the opt-in qwen3 reranker instruction. Documents are never prefixed here, so
 * every assertion is about the query string alone. Idempotency and the
 * reranker's default-off stance are both load-bearing: a stacked instruction or
 * a double server-side template silently wrecks ranking.
 */

import { describe, expect, test } from "bun:test";

import {
  DEFAULT_QWEN3_EMBED_INSTRUCTION,
  DEFAULT_QWEN3_RERANK_INSTRUCTION,
  detectEmbedderFamily,
  type EmbedderModelFamily,
  formatQueryForEmbedder,
  formatQueryForReranker,
  isQwen3RerankerModel,
  type QueryPrefixOptions,
} from "../src/query-prefix.ts";

const QWEN3 = "Qwen/Qwen3-Embedding-4B";
const E5 = "intfloat/multilingual-e5-large";
const BGE = "BAAI/bge-large-en-v1.5";
const NOMIC = "nomic-embed-text-v1.5";
const UNKNOWN = "text-embedding-3-small";

describe("detectEmbedderFamily", () => {
  const qwen3Ids = [
    "Qwen/Qwen3-Embedding-4B",
    "qwen3-embedding-0.6b",
    "QWEN3-EMBEDDING-8B",
    "qwen3-embed-0.6b",
  ];
  for (const id of qwen3Ids) {
    test(`qwen3: ${id}`, () => {
      expect(detectEmbedderFamily(id)).toBe<EmbedderModelFamily>("qwen3");
    });
  }

  for (const id of ["qwen3-vl-embedding-2b", "qwen3_vl_embedding_2b", "Qwen/Qwen3-VL-Embedding-2B"]) {
    test(`qwen3-vl stays unprefixed (none): ${id}`, () => {
      expect(detectEmbedderFamily(id)).toBe<EmbedderModelFamily>("none");
    });
  }

  const e5Ids = [
    "intfloat/multilingual-e5-large",
    "e5-large-v2",
    "E5-SMALL-V2",
    "sentence-transformers/e5-base",
    "org/multilingual-e5-small",
  ];
  for (const id of e5Ids) {
    test(`e5: ${id}`, () => {
      expect(detectEmbedderFamily(id)).toBe<EmbedderModelFamily>("e5");
    });
  }

  const bgeIds = ["BAAI/bge-large-en-v1.5", "bge-m3", "bge-small-zh-v1.5"];
  for (const id of bgeIds) {
    test(`bge: ${id}`, () => {
      expect(detectEmbedderFamily(id)).toBe<EmbedderModelFamily>("bge");
    });
  }

  const nomicIds = ["nomic-embed-text-v1.5", "NOMIC_EMBED_TEXT", "nomic-embed-v1"];
  for (const id of nomicIds) {
    test(`nomic: ${id}`, () => {
      expect(detectEmbedderFamily(id)).toBe<EmbedderModelFamily>("nomic");
    });
  }

  test("unknown and empty ids map to none", () => {
    expect(detectEmbedderFamily(null)).toBe<EmbedderModelFamily>("none");
    expect(detectEmbedderFamily(undefined)).toBe<EmbedderModelFamily>("none");
    expect(detectEmbedderFamily("")).toBe<EmbedderModelFamily>("none");
    expect(detectEmbedderFamily("   ")).toBe<EmbedderModelFamily>("none");
    expect(detectEmbedderFamily(UNKNOWN)).toBe<EmbedderModelFamily>("none");
    expect(detectEmbedderFamily("deterministic-ngram-hash")).toBe<EmbedderModelFamily>(
      "none",
    );
    // "bge" without a separator is not a bge model id.
    expect(detectEmbedderFamily("bge")).toBe<EmbedderModelFamily>("none");
    // "e5x" has no word boundary after e5.
    expect(detectEmbedderFamily("e5x")).toBe<EmbedderModelFamily>("none");
  });
});

describe("isQwen3RerankerModel", () => {
  test("matches qwen3 reranker ids", () => {
    expect(isQwen3RerankerModel("Qwen/Qwen3-Reranker-0.6B")).toBe(true);
    expect(isQwen3RerankerModel("qwen3-reranker-8b")).toBe(true);
    expect(isQwen3RerankerModel("QWEN3_RERANKER_4B")).toBe(true);
  });

  test("rejects non-reranker and empty ids", () => {
    expect(isQwen3RerankerModel("Qwen/Qwen3-Embedding-4B")).toBe(false);
    expect(isQwen3RerankerModel("bge-reranker-v2-m3")).toBe(false);
    expect(isQwen3RerankerModel(null)).toBe(false);
    expect(isQwen3RerankerModel(undefined)).toBe(false);
    expect(isQwen3RerankerModel("")).toBe(false);
  });
});

describe("default instructions", () => {
  test("are the documented retrieval instruction", () => {
    const expected =
      "Given a web search query, retrieve relevant passages that answer the query";
    expect(DEFAULT_QWEN3_EMBED_INSTRUCTION).toBe(expected);
    expect(DEFAULT_QWEN3_RERANK_INSTRUCTION).toBe(expected);
  });
});

describe("formatQueryForEmbedder", () => {
  const query = "who founded the museum of crypto art";

  test("qwen3 gets the Instruct/Query template", () => {
    expect(formatQueryForEmbedder(query, QWEN3)).toBe(
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: ${query}`,
    );
  });

  test("e5 gets the query: role prefix", () => {
    expect(formatQueryForEmbedder(query, E5)).toBe(`query: ${query}`);
  });

  test("bge gets the sentence instruction", () => {
    expect(formatQueryForEmbedder(query, BGE)).toBe(
      `Represent this sentence for searching relevant passages: ${query}`,
    );
  });

  test("nomic gets the search_query: role prefix", () => {
    expect(formatQueryForEmbedder(query, NOMIC)).toBe(`search_query: ${query}`);
  });

  test("unknown family leaves the query untouched", () => {
    expect(formatQueryForEmbedder(query, UNKNOWN)).toBe(query);
    expect(formatQueryForEmbedder(query, null)).toBe(query);
    expect(formatQueryForEmbedder(query, undefined)).toBe(query);
    expect(formatQueryForEmbedder(query, "")).toBe(query);
  });

  test("custom instruction overrides the qwen3 default (trimmed)", () => {
    const options: QueryPrefixOptions = { instruction: "  Retrieve the answer  " };
    expect(formatQueryForEmbedder(query, QWEN3, options)).toBe(
      `Instruct: Retrieve the answer\nQuery: ${query}`,
    );
  });

  test("blank custom instruction falls back to the default", () => {
    expect(
      formatQueryForEmbedder(query, QWEN3, { instruction: "   " }),
    ).toBe(`Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: ${query}`);
    expect(formatQueryForEmbedder(query, QWEN3, { instruction: "" })).toBe(
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: ${query}`,
    );
  });

  test("custom instruction is ignored for non-qwen3 families", () => {
    expect(formatQueryForEmbedder(query, E5, { instruction: "ignored" })).toBe(
      `query: ${query}`,
    );
  });

  test("enabled: false disables formatting for every family", () => {
    for (const model of [QWEN3, E5, BGE, NOMIC]) {
      expect(formatQueryForEmbedder(query, model, { enabled: false })).toBe(query);
    }
  });

  test("enabled: undefined still formats (embedder default on)", () => {
    expect(formatQueryForEmbedder(query, E5, {})).toBe(`query: ${query}`);
    expect(formatQueryForEmbedder(query, QWEN3)).toBe(
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: ${query}`,
    );
  });

  test("blank queries are returned unchanged", () => {
    expect(formatQueryForEmbedder("", QWEN3)).toBe("");
    expect(formatQueryForEmbedder("   ", E5)).toBe("   ");
    expect(formatQueryForEmbedder("\n\t ", NOMIC)).toBe("\n\t ");
  });

  test("idempotent for every family when already prefixed", () => {
    const cases: Array<[string, string]> = [
      [QWEN3, `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: ${query}`],
      [E5, `query: ${query}`],
      [BGE, `Represent this sentence for searching relevant passages: ${query}`],
      [NOMIC, `search_query: ${query}`],
    ];
    for (const [model, formatted] of cases) {
      expect(formatQueryForEmbedder(formatted, model)).toBe(formatted);
    }
  });

  test("idempotency is case-insensitive and tolerant of leading space", () => {
    expect(formatQueryForEmbedder(`  query: ${query}`, E5)).toBe(`  query: ${query}`);
    expect(formatQueryForEmbedder(`SEARCH_QUERY: ${query}`, NOMIC)).toBe(
      `SEARCH_QUERY: ${query}`,
    );
  });

  test("idempotency is per-family: a foreign prefix still gets wrapped", () => {
    // An e5-style prefix on a qwen3 model is not qwen3's prefix.
    expect(formatQueryForEmbedder(`query: ${query}`, QWEN3)).toBe(
      `Instruct: ${DEFAULT_QWEN3_EMBED_INSTRUCTION}\nQuery: query: ${query}`,
    );
  });

  test("preserves the original query verbatim inside the template", () => {
    const messy = "  Colborn Bell — founder?  ";
    expect(formatQueryForEmbedder(messy, E5)).toBe(`query: ${messy}`);
  });
});

describe("formatQueryForReranker", () => {
  const query = "who founded the museum of crypto art";
  const rerankModel = "Qwen/Qwen3-Reranker-0.6B";
  const expected = `Instruct: ${DEFAULT_QWEN3_RERANK_INSTRUCTION}\nQuery: ${query}`;

  test("default is opt-out: qwen3 reranker stays untouched without enabled", () => {
    expect(formatQueryForReranker(query, rerankModel)).toBe(query);
    expect(formatQueryForReranker(query, rerankModel, {})).toBe(query);
    expect(formatQueryForReranker(query, rerankModel, { enabled: false })).toBe(query);
    expect(
      formatQueryForReranker(query, rerankModel, {
        instruction: "custom but disabled",
      }),
    ).toBe(query);
  });

  test("enabled: true formats a qwen3 reranker query", () => {
    expect(formatQueryForReranker(query, rerankModel, { enabled: true })).toBe(expected);
  });

  test("enabled: true on a non-reranker model leaves the query untouched", () => {
    for (const model of [QWEN3, E5, BGE, NOMIC, UNKNOWN, null, undefined, ""]) {
      expect(formatQueryForReranker(query, model, { enabled: true })).toBe(query);
    }
    // A qwen3 embedding model is not a reranker.
    expect(formatQueryForReranker(query, QWEN3, { enabled: true })).toBe(query);
  });

  test("custom instruction overrides the rerank default (trimmed)", () => {
    expect(
      formatQueryForReranker(query, rerankModel, {
        enabled: true,
        instruction: "  Rank by direct answer  ",
      }),
    ).toBe(`Instruct: Rank by direct answer\nQuery: ${query}`);
  });

  test("blank custom instruction falls back to the rerank default", () => {
    expect(
      formatQueryForReranker(query, rerankModel, { enabled: true, instruction: "   " }),
    ).toBe(expected);
  });

  test("idempotent when already Instruct: or <Instruct>: prefixed", () => {
    const already = `Instruct: ${DEFAULT_QWEN3_RERANK_INSTRUCTION}\nQuery: ${query}`;
    expect(formatQueryForReranker(already, rerankModel, { enabled: true })).toBe(already);

    const angle = `<Instruct>: rank these\nQuery: ${query}`;
    expect(formatQueryForReranker(angle, rerankModel, { enabled: true })).toBe(angle);
  });

  test("blank queries stay unchanged even when enabled", () => {
    expect(formatQueryForReranker("", rerankModel, { enabled: true })).toBe("");
    expect(formatQueryForReranker("   ", rerankModel, { enabled: true })).toBe("   ");
  });
});

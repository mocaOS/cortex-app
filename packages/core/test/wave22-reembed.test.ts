import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  HttpOpenAIEmbedder,
  type Embedder,
} from "../src/index.ts";
import {
  reembedScopeVectors,
  type ReembedProgress,
} from "../src/reembed.ts";

const NOW = 1_700_000_000_000;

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
  inFlight = 0;
  peakInFlight = 0;
  batchCalls = 0;
  embeddedTexts = 0;

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    return vector as Float32Array;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batchCalls += 1;
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      // A real network hop: yields so sibling workers can overlap.
      await new Promise((resolve) => setTimeout(resolve, 2));
      this.embeddedTexts += texts.length;
      return texts.map((text) => semanticVector(text, this.dim));
    } finally {
      this.inFlight -= 1;
    }
  }
}

function setupScope(embedder: Embedder, contents: string[]) {
  const engine = new CortexEngine({ now: () => NOW, embedder });
  const human = generateKeypair("human:reembed", "human");
  engine.registerPrincipal(human);
  return { engine, human, scopeId: DEFAULT_PRIVATE_SCOPE_ID, contents };
}

async function recordAll(
  engine: CortexEngine,
  human: ReturnType<typeof generateKeypair>,
  scopeId: string,
  count: number,
  cryptoShred: boolean,
): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: `Archive record ${i} covers subject${i}x for project atlas.`,
        cryptoShred,
      },
      human,
    );
    ids.push(record.id);
  }
  return ids;
}

function mockFetch(handler: (body: Record<string, unknown>) => unknown) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = (async (input: string | URL, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    return new Response(JSON.stringify(handler(body)), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function wideEmbedding(dim: number): number[] {
  return Array.from({ length: dim }, (_, index) => Math.sin(index * 0.1) + 0.5);
}

describe("wave22 re-embedder", () => {
  test("parallel backfill embeds 100 crypto-shredded evidence rows and dense recall finds them", async () => {
    const embedder = new SemanticMockEmbedder();
    const { engine, human, scopeId } = setupScope(embedder, []);
    const ids = await recordAll(engine, human, scopeId, 100, true);

    // Crypto-shredded rows keep the plaintext column NULL; the resolver decrypts.
    const shredded = engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND content IS NULL",
      [scopeId],
    );
    expect(shredded?.n).toBe(100);

    // Simulate a scope that never got vectors written (foreign / legacy import).
    engine.writeGateway.clearIndexes(scopeId);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(0);

    const progressEvents: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 16,
      concurrency: 8,
      resolveEvidenceContent: (id) => engine.getEvidence(id)?.content ?? null,
      onProgress: (progress) => progressEvents.push(progress),
    });

    expect(result).toMatchObject({
      scopeId,
      total: 100,
      processed: 100,
      embedded: 100,
      skipped: 0,
      failed: 0,
      embedderId: embedder.id,
      dim: 512,
    });
    expect(embedder.peakInFlight).toBeGreaterThan(1);
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents.at(-1)?.embedded).toBe(100);

    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(100);
    expect(engine.vectorIndex.has(ids[42] as string)).toBe(true);
    const stamped = engine.writeGateway.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM evidence WHERE scope_id = ? AND embedder_id = ? AND dim = 512",
      [scopeId, embedder.id],
    );
    expect(stamped?.n).toBe(100);

    // Lexical legs are empty after clearIndexes, so only the dense leg can answer.
    const recall = await engine.recall({ scopeId, query: "subject42x", k: 5 });
    expect(recall.status).toBe("ok");
    expect(recall.items[0]?.id).toBe(ids[42] as string);
    expect(recall.items[0]?.content).toContain("Archive record 42");
  });

  test("re-running without force skips every already-embedded row", async () => {
    const embedder = new SemanticMockEmbedder();
    const { engine, human, scopeId } = setupScope(embedder, []);
    await recordAll(engine, human, scopeId, 100, false);
    engine.writeGateway.clearIndexes(scopeId);

    const request = {
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 16,
      concurrency: 8,
    } as const;

    const first = await reembedScopeVectors({ ...request });
    expect(first.embedded).toBe(100);
    expect(first.skipped).toBe(0);
    const callsAfterFirst = embedder.batchCalls;
    const textsAfterFirst = embedder.embeddedTexts;

    const second = await reembedScopeVectors({ ...request });
    expect(second).toMatchObject({ total: 100, processed: 0, embedded: 0, skipped: 100, failed: 0 });
    expect(embedder.batchCalls).toBe(callsAfterFirst);
    expect(embedder.embeddedTexts).toBe(textsAfterFirst);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(100);
  });

  test("HttpOpenAIEmbedder clamps long input and only sends dimensions on request", async () => {
    const original = globalThis.fetch;
    try {
      const auto = mockFetch(() => ({ data: [{ index: 0, embedding: wideEmbedding(2048) }] }));
      globalThis.fetch = auto.fetch;
      const fixedDim = new HttpOpenAIEmbedder({
        baseUrl: "https://llm.example.test/v1",
        model: "qwen3-vl-embedding-2b",
        dim: 2048,
      });
      const longInput = "x".repeat(25_000);
      const vector = await fixedDim.embed(longInput);

      expect(auto.calls).toHaveLength(1);
      const body = auto.calls[0]?.body ?? {};
      expect(body.dimensions).toBeUndefined();
      expect((body.input as string[])[0]?.length).toBe(20_000);
      // The fixed 2048-d model's width is adopted, not rejected or truncated.
      expect(vector).toHaveLength(2048);
      expect(fixedDim.dim).toBe(2048);

      const mrl = mockFetch(() => ({ data: [{ index: 0, embedding: wideEmbedding(2048) }] }));
      globalThis.fetch = mrl.fetch;
      const requested = new HttpOpenAIEmbedder({
        baseUrl: "https://llm.example.test/v1",
        model: "mrl-embed",
        dim: 1024,
        sendDimensions: true,
        maxInputChars: 1_000,
      });
      const truncated = await requested.embed("y".repeat(4_096));

      expect(mrl.calls[0]?.body.dimensions).toBe(1024);
      expect((mrl.calls[0]?.body.input as string[])[0]?.length).toBe(1_000);
      expect(truncated).toHaveLength(1024);
      expect(requested.dim).toBe(1024);
    } finally {
      globalThis.fetch = original;
    }
  });
});

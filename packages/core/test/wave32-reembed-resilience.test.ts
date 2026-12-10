/**
 * Wave 32 — re-embed resilience.
 *
 * Live bug on a 68,863-chunk backfill (`qwen3-vl-embedding-2b`, batchSize 32):
 * one poison chunk (oversized text or a transient 502/timeout) made a single
 * `embedBatch()` rejection mark all 32 chunks failed, with no bisection and no
 * retry. These tests pin the fix: bisection down to single items, one retry,
 * a truncated fallback for oversized chunks, and exact accounting through it all.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type Embedder,
} from "../src/index.ts";
import { reembedScopeVectors, type ReembedProgress } from "../src/reembed.ts";

const NOW = 1_700_000_000_000;
const DIM = 8;

function hashText(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function vectorFor(text: string): Float32Array {
  const vector = new Float32Array(DIM);
  vector[hashText(text) % DIM] = 1;
  return vector;
}

class SeedEmbedder implements Embedder {
  readonly id = "seed-mock@8";
  readonly dim = DIM;

  async embed(text: string): Promise<Float32Array> {
    return vectorFor(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    return texts.map((text) => vectorFor(text));
  }
}

/** Seed rows with a never-failing embedder so the mock under test is the only variable. */
async function seedEvidence(contents: string[]) {
  const engine = new CortexEngine({ now: () => NOW, embedder: new SeedEmbedder() });
  const human = generateKeypair("human:wave32-resilience", "human");
  engine.registerPrincipal(human);
  for (const content of contents) {
    await engine.recordEvidence(
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content, cryptoShred: false },
      human,
    );
  }
  // Drop every vector/index: the re-embed pass must rebuild from scratch.
  engine.writeGateway.clearIndexes(DEFAULT_PRIVATE_SCOPE_ID);
  return { engine, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

function plainContents(count: number, label: string): string[] {
  return Array.from(
    { length: count },
    (_, index) => `${label} row ${index} covers subject${index}x for project atlas.`,
  );
}

function expectExactAccounting(events: ReembedProgress[]): void {
  for (const event of events) expect(event.processed).toBe(event.embedded + event.failed);
}

describe("wave32 re-embed resilience", () => {
  test("one poison chunk in a 32-item batch fails alone; its 31 neighbours embed", async () => {
    const contents = plainContents(32, "batch");
    contents[13] = "batch row 13 POISON chunk that always throws.";
    const { engine, scopeId } = await seedEvidence(contents);

    const batchSizes: number[] = [];
    const embedder: Embedder = {
      id: "poison-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        batchSizes.push(texts.length);
        if (texts.some((text) => text.includes("POISON"))) {
          throw new Error("400 context_length_exceeded");
        }
        return texts.map((text) => vectorFor(text));
      },
    };

    const events: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 0,
      onProgress: (progress) => events.push(progress),
    });

    expect(result).toMatchObject({
      total: 32,
      processed: 32,
      embedded: 31,
      skipped: 0,
      failed: 1,
    });
    expectExactAccounting(events);
    expectExactAccounting([result]);

    // The batch really was bisected (16/16 … down to the single poison item)
    // instead of failing all 32 at once.
    expect(batchSizes[0]).toBe(32);
    expect(batchSizes).toContain(16);
    expect(batchSizes).toContain(1);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(31);
  });

  test("an oversized 40,000-char chunk is truncated and embedded; all 32 succeed", async () => {
    const oversized = "OVERSIZED " + "a".repeat(39_990);
    expect(oversized.length).toBeGreaterThan(24_000);
    const contents = plainContents(32, "oversized");
    contents[7] = oversized;
    const { engine, scopeId } = await seedEvidence(contents);

    let longestAcceptedInput = 0;
    let sawTruncated = false;
    const embedder: Embedder = {
      id: "context-limit-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        // Mirrors a model that rejects anything past its context window.
        if (texts.some((text) => text.length > 24_000)) {
          throw new Error("400 input exceeds the model context length");
        }
        for (const text of texts) {
          longestAcceptedInput = Math.max(longestAcceptedInput, text.length);
          if (text.startsWith("OVERSIZED ")) sawTruncated = true;
        }
        return texts.map((text) => vectorFor(text));
      },
    };

    const events: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 0,
      onProgress: (progress) => events.push(progress),
    });

    expect(result).toMatchObject({ total: 32, processed: 32, embedded: 32, failed: 0 });
    expectExactAccounting(events);
    expectExactAccounting([result]);
    // The fallback carried the item's head into the vector space.
    expect(sawTruncated).toBe(true);
    expect(longestAcceptedInput).toBeLessThanOrEqual(24_000);
    expect(longestAcceptedInput).toBeGreaterThan(8_000);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(32);
  });

  test("a transient first-attempt failure is retried at single-item breadth and succeeds", async () => {
    const contents = plainContents(32, "flaky");
    contents[21] = "flaky row 21 FLAKY chunk whose first attempt is transient.";
    const { engine, scopeId } = await seedEvidence(contents);

    const batchSizes: number[] = [];
    let singleItemAttempts = 0;
    const embedder: Embedder = {
      id: "transient-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        batchSizes.push(texts.length);
        if (texts.some((text) => text.includes("FLAKY"))) {
          // Any batch containing the flaky chunk fails until it is isolated.
          if (texts.length > 1) throw new Error("502 upstream timeout");
          singleItemAttempts += 1;
          if (singleItemAttempts === 1) throw new Error("502 upstream timeout");
        }
        return texts.map((text) => vectorFor(text));
      },
    };

    const events: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 0,
      onProgress: (progress) => events.push(progress),
    });

    expect(singleItemAttempts).toBe(2); // one failure, exactly one retry
    expect(batchSizes).toContain(1);
    expect(result).toMatchObject({ total: 32, processed: 32, embedded: 32, failed: 0 });
    expectExactAccounting(events);
    expectExactAccounting([result]);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(32);
  });

  test("abort mid-bisection stops cleanly with processed === embedded + failed", async () => {
    const contents = plainContents(32, "abort");
    // Last slot: the right-most leaf only, so the abort happens *during* bisection.
    contents[31] = "abort row 31 POISON chunk that cancels the run.";
    const { engine, scopeId } = await seedEvidence(contents);

    const controller = new AbortController();
    const embedder: Embedder = {
      id: "abort-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        if (texts.some((text) => text.includes("POISON"))) {
          // Once bisection has narrowed the blame to one leaf, the operator
          // cancels the job; the failed call and the abort land together.
          if (texts.length <= 8) controller.abort(new Error("cancelled"));
          throw new Error("400 context_length_exceeded");
        }
        return texts.map((text) => vectorFor(text));
      },
    };

    const events: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 0,
      signal: controller.signal,
      onProgress: (progress) => events.push(progress),
    });

    // Two 16-wide halves: the healthy one (16) plus its healthy quarter (8) are
    // committed; the aborting quarter is left unprocessed, never double-counted.
    expect(result.processed).toBe(24);
    expect(result.embedded).toBe(24);
    expect(result.failed).toBe(0);
    expect(result.total).toBe(32);
    expect(result.processed).toBe(result.embedded + result.failed);
    expect(result.processed).toBeLessThan(result.total);
    expectExactAccounting(events);
    expectExactAccounting([result]);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(result.embedded);
    expect(controller.signal.aborted).toBe(true);
  });

  test("retryDelayMs is honoured on the first single-item retry (no un-delayed extra call)", async () => {
    const contents = ["delay row 0 FLAKY single item whose first call is transient."];
    const { engine, scopeId } = await seedEvidence(contents);

    const callTimes: number[] = [];
    const embedder: Embedder = {
      id: "delay-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        callTimes.push(Date.now());
        // Only the very first attempt is transient; the retry succeeds.
        if (callTimes.length === 1 && texts.some((text) => text.includes("FLAKY"))) {
          throw new Error("502 upstream timeout");
        }
        return texts.map((text) => vectorFor(text));
      },
    };

    const events: ReembedProgress[] = [];
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 40,
      onProgress: (progress) => events.push(progress),
    });

    // Exactly two attempts: the original call plus the one delayed retry.
    // A pre-check attempt would make this three, the second one un-delayed.
    expect(callTimes.length).toBe(2);
    const gap = (callTimes[1] as number) - (callTimes[0] as number);
    expect(gap).toBeGreaterThanOrEqual(30);
    expect(result).toMatchObject({ total: 1, processed: 1, embedded: 1, failed: 0 });
    expectExactAccounting(events);
    expectExactAccounting([result]);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(1);
  });

  test("aborting during the retry delay wakes immediately and counts no failure", async () => {
    const contents = ["abort-sleep row 0 always-throws chunk."];
    const { engine, scopeId } = await seedEvidence(contents);

    const controller = new AbortController();
    let attempts = 0;
    const embedder: Embedder = {
      id: "abort-sleep-mock@8",
      dim: DIM,
      async embed(text: string): Promise<Float32Array> {
        const [vector] = await this.embedBatch([text]);
        return vector as Float32Array;
      },
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        attempts += 1;
        if (attempts === 1) {
          // The operator cancels while the backfill sits in its 5s retry sleep.
          setTimeout(() => controller.abort(new Error("cancelled")), 20);
        }
        throw new Error("502 upstream timeout");
      },
    };

    const events: ReembedProgress[] = [];
    const startedAt = Date.now();
    const result = await reembedScopeVectors({
      gateway: engine.writeGateway,
      embedder,
      scopeId,
      batchSize: 32,
      concurrency: 1,
      retryDelayMs: 5_000,
      signal: controller.signal,
      onProgress: (progress) => events.push(progress),
    });
    const elapsed = Date.now() - startedAt;

    expect(controller.signal.aborted).toBe(true);
    // Woken by the abort, not by the 5s timer.
    expect(elapsed).toBeLessThan(1_000);
    expect(attempts).toBe(1);
    expect(result).toMatchObject({ total: 1, processed: 0, embedded: 0, failed: 0 });
    expectExactAccounting(events);
    expectExactAccounting([result]);
    expect(engine.vectorIndex.size(scopeId, embedder.id)).toBe(0);
  });
});

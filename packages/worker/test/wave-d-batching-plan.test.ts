/**
 * Wave D2 — operator P1: enrichment batching, dry-run planning, source filters
 * and post-run belief integrity.
 *
 * Every proof is hermetic (in-memory SQLite, scripted model, zero network):
 *
 *  1. **Base-document grouping.** Six chunks addressed as
 *     `doc://report.md#chunk-0..5` are one document: they pack into **one**
 *     call, not six single-chunk documents (the shipped Wave 34 grouping used
 *     the raw `sourceUri`, so every fragment looked like its own document).
 *  2. **Configurable packing budgets.** `longDocumentTriggerChars` +
 *     `maxBatchChars` let three 4k-char chunks of one document share a call;
 *     `packWindowedDocs` packs the windows of one long document together while
 *     never mixing two documents.
 *  3. **O(n²)-free coherent packing.** 5,000 single-chunk documents cluster in
 *     well under 200 ms (the exhaustive greedy walk took minutes).
 *  4. **Dry-run == real run.** `planEnrichment()` spends zero LLM calls and its
 *     batch/chunk counts match the actual `GraphEnrichmentWorker.run()`; the
 *     path-boundary include/exclude filters are the run's own filters and
 *     exclude wins over include.
 *  5. **One surface index per run.** The `E1..Ek` scaffold reuses one curated
 *     `SurfaceResolutionIndex` across extraction batches instead of rebuilding
 *     it per call.
 *  6. **Belief integrity.** A run reports `verifyOk` / `verifyFailures` over the
 *     beliefs it wrote, and a corrupted `payload_hash` is caught immediately.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  normalizeAutoEntityName,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  clusterCoherentChunks,
  ensureGraphEnrichmentSchema,
  matchesSourcePrefix,
  planEnrichment,
  type CompilerLlmClient,
} from "../src/index.ts";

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
  const human = generateKeypair("human:wave-d2", "human");
  const agent = generateKeypair("agent:wave-d2", "agent", "machine-1", "human:wave-d2");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

function mockLlm(handle?: (call: MockCall) => unknown): {
  client: CompilerLlmClient;
  calls: MockCall[];
  extractionCalls: () => MockCall[];
} {
  const calls: MockCall[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave-d2-v1",
    endpointLabel: "mock://wave-d2",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      const call = { systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 };
      calls.push(call);
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Wave D2 cluster", summary: "A cluster summary for the Wave D2 proofs." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return {
        json: handle !== undefined ? handle(call) : { entities: [], relations: [], claims: [] },
        usage: { inputTokens: 30, outputTokens: 8 },
      };
    },
  };
  return {
    client,
    calls,
    extractionCalls: () => calls.filter((call) => call.systemPrompt !== COMMUNITY_SUMMARY_SYSTEM_PROMPT),
  };
}

function fencedChunks(userPrompt: string): Array<{ index: number; source?: string; text: string }> {
  return [
    ...userPrompt.matchAll(
      /<<<CORTEX_CHUNK_(\d+)(?:\s+source="([^"]*)")?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/g,
    ),
  ].map((match) => ({
    index: Number(match[1]),
    ...(match[2] !== undefined ? { source: match[2] } : {}),
    text: match[3] ?? "",
  }));
}

/** One ~1,500-char prose chunk with a unique marker. */
function reportChunk(index: number, marker = "entry"): string {
  let text = `${marker} ${String(index).padStart(2, "0")}: the operations team records every settlement with its reference, owner and audit status. `;
  while (text.length < 1_500) {
    text += "The ledger entry keeps its version, its reviewer and the release decision of the regional rollout. ";
  }
  return text;
}

/** One prose document of at least `chars` characters. */
function longDoc(marker: string, chars: number): string {
  let text = `${marker} rollout transcript. The release team records every decision with its owner and date. `;
  while (text.length < chars) {
    text += "Each paragraph describes one release step, the owner, the audit status and the observed outcome in production. ";
  }
  return text;
}

/* ------------------------------------------------- 1. base-document packing */

describe("Wave D2 — base-document grouping", () => {
  test("six #chunk-N fragments of one document pack into one call", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < 6; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: reportChunk(index),
          sourceUri: `doc://report.md#chunk-${index}`,
        },
        human,
      );
    }
    const llm = mockLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(6);
    const calls = llm.extractionCalls();
    // One document, six chunks (~9,000 chars) → exactly one call.
    expect(calls).toHaveLength(1);
    const chunks = fencedChunks(calls[0]!.userPrompt);
    expect(chunks).toHaveLength(6);
    for (let index = 0; index < 6; index += 1) {
      expect(chunks.some((chunk) => chunk.text.startsWith(`entry ${String(index).padStart(2, "0")}:`))).toBe(
        true,
      );
    }
    // Same-document pack: the plain single-source header, no per-chunk source.
    expect(calls[0]!.userPrompt).toContain("source: doc://report.md#chunk-0");
    expect(calls[0]!.userPrompt).not.toContain('source="');
  }, 30_000);
});

/* --------------------------------------------- 2. configurable packing */

describe("Wave D2 — configurable packing budgets", () => {
  test("longDocumentTriggerChars + maxBatchChars pack three 4k chunks into one call", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < 3; index += 1) {
      const text = `${longDoc(`step${index}`, 4_000)}\nMarker ${index}.`;
      await engine.recordEvidence(
        { scopeId, content: text, sourceUri: "https://docs.example.com/d2/runbook.md" },
        human,
      );
    }

    // Default: 4,000 > 3,200 trigger → every chunk is its own windowed call.
    const defaultLlm = mockLlm();
    await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: defaultLlm.client,
      scopeId,
      concurrency: 1,
    }).run();
    expect(defaultLlm.extractionCalls()).toHaveLength(3);
    for (const call of defaultLlm.extractionCalls()) {
      expect(fencedChunks(call.userPrompt)).toHaveLength(1);
    }

    // Fresh scope, same corpus, configured budgets: one same-document call.
    const second = setup();
    for (let index = 0; index < 3; index += 1) {
      const text = `${longDoc(`step${index}`, 4_000)}\nMarker ${index}.`;
      await second.engine.recordEvidence(
        { scopeId: second.scopeId, content: text, sourceUri: "https://docs.example.com/d2/runbook.md" },
        second.human,
      );
    }
    const configuredLlm = mockLlm();
    const configured = await new GraphEnrichmentWorker({
      engine: second.engine,
      signer: second.agent,
      llm: configuredLlm.client,
      scopeId: second.scopeId,
      concurrency: 1,
      longDocumentTriggerChars: 6_000,
      maxBatchChars: 14_000,
    }).run();
    expect(configured.failedChunks).toBe(0);
    const calls = configuredLlm.extractionCalls();
    expect(calls).toHaveLength(1);
    expect(fencedChunks(calls[0]!.userPrompt)).toHaveLength(3);
  }, 30_000);

  test("packWindowedDocs packs one document's windows and never mixes documents", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: longDoc("ALPHA-DOC", 12_000), sourceUri: "https://docs.example.com/d2/alpha.md" },
      human,
    );
    await engine.recordEvidence(
      { scopeId, content: longDoc("BETA-DOC", 9_000), sourceUri: "https://docs.example.com/d2/beta.md" },
      human,
    );

    const packedLlm = mockLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: packedLlm.client,
      scopeId,
      concurrency: 1,
      packWindowedDocs: true,
    }).run();
    expect(result.failedChunks).toBe(0);
    expect(result.processedChunks).toBe(2);

    const calls = packedLlm.extractionCalls();
    // ALPHA has 3 windows (2 + 1 calls), BETA has 2 windows (1 + 1 calls):
    // packing cuts the five single-window calls down without ever mixing docs.
    expect(calls.length).toBeLessThan(5);
    let maxChunksPerCall = 0;
    for (const call of calls) {
      const chunks = fencedChunks(call.userPrompt);
      maxChunksPerCall = Math.max(maxChunksPerCall, chunks.length);
      const carriesAlpha = call.userPrompt.includes("ALPHA-DOC");
      const carriesBeta = call.userPrompt.includes("BETA-DOC");
      expect(carriesAlpha && carriesBeta).toBe(false);
      for (const chunk of chunks) {
        const alpha = chunk.text.includes("ALPHA-DOC");
        const beta = chunk.text.includes("BETA-DOC");
        expect(alpha || beta).toBe(true);
        expect(alpha && beta).toBe(false);
      }
    }
    expect(maxChunksPerCall).toBeGreaterThanOrEqual(2);
  }, 30_000);
});

/* ------------------------------------------- 3. O(n²)-free coherent packing */

describe("Wave D2 — coherent packing is not quadratic", () => {
  test("5,000 single-chunk documents pack in well under 200 ms", () => {
    const chunks: Array<{ id: string; content: string }> = [];
    for (let index = 0; index < 5_000; index += 1) {
      const topic = index % 3;
      chunks.push({
        id: `doc-${index}`,
        content:
          `Settlement note ${index} for the topic-${topic} programme. ` +
          `The operations team records each settlement of topic-${topic} with its reference and owner. ` +
          `Token-${index % 97} appears in the shared ledger review.`,
      });
    }
    // Warm the JIT on a small input first; the measurement is the 5,000
    // documents, not Bun's first-call compile.
    clusterCoherentChunks(chunks.slice(0, 64));
    const started = performance.now();
    const packs = clusterCoherentChunks(chunks);
    const elapsed = performance.now() - started;
    expect(packs.flat()).toHaveLength(5_000);
    for (const pack of packs) {
      expect(pack.length).toBeLessThanOrEqual(4);
      expect(pack.reduce((sum, chunk) => sum + chunk.content.length, 0)).toBeLessThanOrEqual(7_500);
    }
    expect(elapsed).toBeLessThan(200);
  });

  test("the exhaustive walk is unchanged for the fixtures it always saw", () => {
    const docs = Array.from({ length: 12 }, (_, index) => ({
      id: `doc-${index}`,
      content: `Topic ${index % 2} runbook ${index}. Operators of topic ${index % 2} record every entry.`,
    }));
    const packs = clusterCoherentChunks(docs);
    expect(packs).toHaveLength(3);
    for (const pack of packs) expect(pack).toHaveLength(4);
  });
});

/* --------------------------------------------------- 4. dry-run estimator */

describe("Wave D2 — planEnrichment dry run", () => {
  test("zero LLM calls and exact batch/chunk parity with the real run", async () => {
    const { engine, human, agent, scopeId } = setup();
    const keepSource = (index: number): string =>
      `https://docs.example.com/d2/report/keep-${index}.md`;
    const skipSource = (index: number): string =>
      `https://docs.example.com/d2/archive/skip-${index}.md`;
    for (let index = 0; index < 5; index += 1) {
      await engine.recordEvidence(
        { scopeId, content: reportChunk(index, "keep"), sourceUri: keepSource(index) },
        human,
      );
    }
    for (let index = 0; index < 3; index += 1) {
      await engine.recordEvidence(
        { scopeId, content: reportChunk(index, "skip"), sourceUri: skipSource(index) },
        human,
      );
    }
    // One low-signal stub the run stamps terminally.
    const stub = await engine.recordEvidence(
      { scopeId, content: "|---|:--:|---|", sourceUri: keepSource(99) },
      human,
    );
    // One chunk already enriched at its current content hash.
    const enriched = await engine.recordEvidence(
      { scopeId, content: reportChunk(42, "keep"), sourceUri: keepSource(42) },
      human,
    );
    engine.db
      .prepare(
        `INSERT OR REPLACE INTO enrichment_state
         (evidence_id, scope_id, content_hash, model_id, status, enriched_at)
         VALUES (?, ?, ?, 'seed', 'enriched', ?)`,
      )
      .run(enriched.id, scopeId, enriched.contentHash, Date.now());

    const llm = mockLlm();
    const filters = { includeSourcePrefixes: ["https://docs.example.com/d2/report/"] } as const;
    const plan = planEnrichment(engine, scopeId, {
      ...filters,
      concurrency: 2,
      chunksPerCall: 12,
    });

    // Zero LLM calls: the planner is pure.
    expect(llm.calls).toHaveLength(0);
    expect(plan.skippedFiltered).toBe(3);
    expect(plan.enrichedChunks).toBe(1);
    expect(plan.estimatedLowSignalSkips).toBe(1);
    expect(plan.lowSignalEstimated).toBe(false);
    expect(plan.plannedChunks).toBe(5);
    expect(plan.eligibleChunks).toBe(6);

    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
      ...filters,
    }).run();

    const calls = llm.extractionCalls();
    expect(plan.estimatedBatches).toBe(calls.length);
    expect(plan.plannedChunks).toBe(result.processedChunks);
    expect(result.processedChunks).toBe(5);
    expect(result.failedChunks).toBe(0);
    // The filtered-out archive and the already-enriched chunk never ran.
    const prompts = calls.map((call) => call.userPrompt).join("\n");
    expect(prompts).not.toContain("skip 00");
    expect(prompts).not.toContain("keep 42");
    // The low-signal stub was stamped, so the next dry run counts it as such.
    const after = planEnrichment(engine, scopeId, filters);
    expect(after.skippedLowSignalChunks).toBe(1);
    expect(after.eligibleChunks).toBe(0);
    expect(after.estimatedBatches).toBe(0);
    const stubState = engine.db
      .prepare(`SELECT status FROM enrichment_state WHERE evidence_id = ?`)
      .get<{ status: string }>(stub.id);
    expect(stubState?.status).toBe("skipped_low_signal");
  }, 30_000);

  test("exclude wins over include and prefixes stop on path boundaries", async () => {
    const { engine, human, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: reportChunk(0, "keep"),
        sourceUri: "https://docs.example.com/d2/report/keep-0.md",
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content: reportChunk(1, "skip"),
        sourceUri: "gitlab://org/repo-ab/README.md",
      },
      human,
    );

    // The repo-a prefix must not match repo-ab.
    expect(matchesSourcePrefix("gitlab://org/repo-a/CHANGELOG.md", "gitlab://org/repo-a")).toBe(true);
    expect(matchesSourcePrefix("gitlab://org/repo-ab/README.md", "gitlab://org/repo-a")).toBe(false);

    const excluded = planEnrichment(engine, scopeId, {
      includeSourcePrefixes: ["https://docs.example.com/d2/report/", "gitlab://org/repo-ab"],
      excludeSourcePrefixes: ["gitlab://org/repo-ab"],
    });
    expect(excluded.plannedChunks).toBe(1);
    expect(excluded.byDocument.map((entry) => entry.documentKey)).toEqual([
      "https://docs.example.com/d2/report/keep-0.md",
    ]);

    // Include-only-of-the-excluded prefix: exclude wins, nothing is planned.
    const allExcluded = planEnrichment(engine, scopeId, {
      includeSourcePrefixes: ["gitlab://org/repo-ab"],
      excludeSourcePrefixes: ["gitlab://org"],
    });
    expect(allExcluded.plannedChunks).toBe(0);
    expect(allExcluded.estimatedBatches).toBe(0);
    expect(allExcluded.skippedFiltered).toBe(2);
  }, 30_000);
});

/* ------------------------------------------- 5. one surface index per run */

describe("Wave D2 — cached surface index", () => {
  test("one curated SurfaceResolutionIndex serves every extraction batch", async () => {
    const { engine, human, agent, scopeId } = setup();
    engine.db.exec(`CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY, scope_id TEXT NOT NULL, name TEXT NOT NULL,
      normalized_name TEXT NOT NULL, kind TEXT, created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL, description TEXT, aliases_json TEXT,
      source_evidence_ids_json TEXT, UNIQUE(scope_id, normalized_name, kind))`);
    const insertEntity = engine.db.prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, '[]', '[]')`,
    );
    const now = Date.now();
    engine.db.transaction(() => {
      for (let index = 0; index < 40; index += 1) {
        const name = `Ledger Node ${index}`;
        insertEntity.run(
          `ent_llm_d2_${index}`,
          scopeId,
          name,
          normalizeAutoEntityName(name),
          "Technology",
          now,
          "llm:seed",
        );
      }
    });

    for (let index = 0; index < 3; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: `Ledger Node ${index} records settlements. ${reportChunk(index, "doc")}`,
          sourceUri: `https://docs.example.com/d2/cache-${index}.md`,
        },
        human,
      );
    }

    const llm = mockLlm();
    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      // Force one document per call so the run really issues several batches.
      maxCrossDocChunks: 1,
    });
    const result = await worker.run();

    expect(result.failedChunks).toBe(0);
    expect(llm.extractionCalls().length).toBeGreaterThan(1);
    // The curated universe never changed between calls: exactly one build.
    expect(worker.surfaceIndexBuildCount).toBe(1);
  }, 30_000);
});

/* ---------------------------------------- 6. post-run payload hash check */

describe("Wave D2 — belief payload_hash verification", () => {
  test("a clean run reports verifyOk with zero failures", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: reportChunk(0, "verify"), sourceUri: "https://docs.example.com/d2/verify.md" },
      human,
    );
    const llm = mockLlm(({ userPrompt }) => {
      const chunk = fencedChunks(userPrompt)[0];
      if (chunk === undefined) return { entities: [], relations: [], claims: [] };
      const quote = chunk.text.slice(0, 60);
      return {
        entities: [{ name: "Ledger Nine", type: "Technology", chunks: [0] }],
        relations: [],
        claims: [
          {
            claimKey: "ledger_nine#audit_status",
            kind: "fact",
            content: quote,
            quote,
            chunk: 0,
          },
        ],
      };
    });
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.beliefsAsserted).toBeGreaterThan(0);
    expect(result.verifyOk).toBe(true);
    expect(result.verifyFailures).toBe(0);
  }, 30_000);

  test("a corrupted payload_hash is caught by the run's own verification", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: reportChunk(0, "corrupt"), sourceUri: "https://docs.example.com/d2/corrupt.md" },
      human,
    );
    // Simulate downstream drift: the belief is written correctly, then its
    // stored payload hash is rewritten before the run finishes.
    const original = engine.assertBeliefBatch.bind(engine);
    engine.assertBeliefBatch = (async (...args: Parameters<CortexEngine["assertBeliefBatch"]>) => {
      const batch = await original(...args);
      const first = batch.beliefs[0];
      if (first !== undefined) {
        engine.db
          .prepare(`UPDATE beliefs SET payload_hash = 'corrupted' WHERE id = ?`)
          .run(first.id);
      }
      return batch;
    }) as CortexEngine["assertBeliefBatch"];

    const llm = mockLlm(({ userPrompt }) => {
      const chunk = fencedChunks(userPrompt)[0];
      if (chunk === undefined) return { entities: [], relations: [], claims: [] };
      const quote = chunk.text.slice(0, 60);
      return {
        entities: [{ name: "Ledger Ten", type: "Technology", chunks: [0] }],
        relations: [],
        claims: [
          { claimKey: "ledger_ten#audit_status", kind: "fact", content: quote, quote, chunk: 0 },
        ],
      };
    });
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();

    expect(result.verifyOk).toBe(false);
    expect(result.verifyFailures).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

/* ------------------------- 7. B-1 idempotent corroboration is not a drift */

describe("Wave D2 — corroborated beliefs verify clean", () => {
  const SHARED_QUOTE =
    "The ledger keeps its audit status and owner for every settlement.";

  function corroborationContent(marker: string): string {
    return `${marker} ${SHARED_QUOTE} Reviewers sign every entry of the ${marker} rollout.`;
  }

  /**
   * Two independent chunks re-assert the same claim/value/author. `maxCrossDocChunks: 1`
   * forces two extraction calls, so the second assertion goes through
   * `commitIdempotentBelief` (B-1): one belief row, a second derivations row,
   * one idempotent audit entry, and the original author-signed payload hash.
   */
  async function runCorroboration(tamper: boolean): Promise<{
    verifyOk: boolean | undefined;
    verifyFailures: number | undefined;
    beliefCount: number;
    derivationCount: number;
  }> {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: corroborationContent("alpha"),
        sourceUri: "https://docs.example.com/d2/corr-alpha.md",
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content: corroborationContent("beta"),
        sourceUri: "https://docs.example.com/d2/corr-beta.md",
      },
      human,
    );

    let assertionCalls = 0;
    const original = engine.assertBeliefBatch.bind(engine);
    engine.assertBeliefBatch = (async (...args: Parameters<CortexEngine["assertBeliefBatch"]>) => {
      const batch = await original(...args);
      assertionCalls += 1;
      const first = batch.beliefs[0];
      // Tamper after the *corroborating* write, i.e. once the signed row and
      // its second evidence root exist and before the verification pass reads
      // the row back.
      if (tamper && assertionCalls === 2 && first !== undefined) {
        engine.db
          .prepare(`UPDATE beliefs SET content = ? WHERE id = ?`)
          .run("tampered content that the author never signed", first.id);
      }
      return batch;
    }) as CortexEngine["assertBeliefBatch"];

    const llm = mockLlm(() => ({
      entities: [{ name: "Ledger Eleven", type: "Technology", chunks: [0] }],
      relations: [],
      claims: [
        {
          claimKey: "ledger_eleven#audit_status",
          kind: "fact",
          content: SHARED_QUOTE,
          quote: SHARED_QUOTE,
          chunk: 0,
        },
      ],
    }));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxCrossDocChunks: 1,
    }).run();

    const beliefCount = Number(
      (
        engine.db
          .prepare(`SELECT COUNT(*) AS n FROM beliefs WHERE scope_id = ?`)
          .get<{ n: number }>(scopeId)?.n ?? 0
      ),
    );
    const derivationCount = Number(
      (
        engine.db
          .prepare(
            `SELECT COUNT(*) AS n FROM derivations d
             JOIN beliefs b ON b.id = d.child_id WHERE b.scope_id = ?`,
          )
          .get<{ n: number }>(scopeId)?.n ?? 0
      ),
    );
    return {
      verifyOk: result.verifyOk,
      verifyFailures: result.verifyFailures,
      beliefCount,
      derivationCount,
    };
  }

  test("two chunks corroborating one belief report verifyOk with zero failures", async () => {
    const outcome = await runCorroboration(false);
    // B-1 really happened: one memory unit, two evidence roots.
    expect(outcome.beliefCount).toBe(1);
    expect(outcome.derivationCount).toBe(2);
    expect(outcome.verifyOk).toBe(true);
    expect(outcome.verifyFailures).toBe(0);
  }, 30_000);

  test("tampered belief content still fails verification", async () => {
    const outcome = await runCorroboration(true);
    expect(outcome.beliefCount).toBe(1);
    expect(outcome.derivationCount).toBe(2);
    expect(outcome.verifyOk).toBe(false);
    expect(outcome.verifyFailures).toBe(1);
  }, 30_000);
});

/* ------------------------------ 8. bounded maxChunks, per-document counts */

describe("Wave D2 — dry-run bounds and breakdown", () => {
  test("maxChunks is applied exactly like a bounded run", async () => {
    const { engine, human, agent, scopeId } = setup();
    for (let index = 0; index < 20; index += 1) {
      await engine.recordEvidence(
        {
          scopeId,
          content: reportChunk(index, "bounded"),
          sourceUri: `https://docs.example.com/d2/bounded-${String(index).padStart(2, "0")}.md`,
        },
        human,
      );
    }
    const plan = planEnrichment(engine, scopeId, { maxChunks: 5 });
    expect(plan.plannedChunks).toBe(5);

    const llm = mockLlm();
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxChunks: 5,
    }).run();

    expect(plan.estimatedBatches).toBe(llm.extractionCalls().length);
    expect(plan.plannedChunks).toBe(result.processedChunks);
    expect(result.processedChunks).toBe(5);
  }, 30_000);

  test("byDocument counts unique chunks, not batches", async () => {
    const { engine, human, scopeId } = setup();
    for (let index = 0; index < 6; index += 1) {
      await engine.recordEvidence(
        { scopeId, content: reportChunk(index), sourceUri: `doc://report.md#chunk-${index}` },
        human,
      );
    }
    const plan = planEnrichment(engine, scopeId);
    expect(plan.byDocument).toHaveLength(1);
    expect(plan.byDocument[0]).toMatchObject({ chunks: 6, batches: 1 });
  }, 30_000);

  test("a multi-byte document is classified by characters, not bytes", async () => {
    const { engine, human } = setup();
    const below = "記録".repeat(1_575); // 3,150 characters, 9,450 UTF-8 bytes
    const above = "記録".repeat(1_625); // 3,250 characters
    await engine.recordEvidence(
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content: below, sourceUri: "https://docs.example.com/d2/cjk-below.md" },
      human,
    );
    await engine.recordEvidence(
      { scopeId: DEFAULT_PRIVATE_SCOPE_ID, content: above, sourceUri: "https://docs.example.com/d2/cjk-above.md" },
      human,
    );
    const plan = planEnrichment(engine, DEFAULT_PRIVATE_SCOPE_ID, {
      sourceUris: ["https://docs.example.com/d2/cjk-below.md"],
    });
    // 3,150 characters is below the 3,200-character trigger even though it is
    // 9,450 bytes: one call, no window.
    expect(plan.plannedChunks).toBe(1);
    expect(plan.estimatedWindows).toBe(0);
    expect(plan.estimatedBatches).toBe(1);

    const windowed = planEnrichment(engine, DEFAULT_PRIVATE_SCOPE_ID, {
      sourceUris: ["https://docs.example.com/d2/cjk-above.md"],
    });
    expect(windowed.estimatedWindows).toBeGreaterThanOrEqual(1);
  }, 30_000);
});

/* --------------- 9. pre-D1 migrated corroboration on the D1 schema */

describe("Wave D2 — migrated corroboration edges", () => {
  const SHARED_QUOTE =
    "The ledger keeps its audit status and owner for every settlement.";
  const CLAIM_KEY = "ledger_twelve#audit_status";

  /**
   * Adds D1's additive columns to a database created before the merge.
   *
   * On merged `main` a fresh engine already creates them, so each `ALTER` is
   * gated on `PRAGMA table_info`: the helper is a no-op on the D1 schema and a
   * real migration only on a pre-D1 database. Either way the semantics the
   * tests rely on hold, because both the `ALTER TABLE` default and D1's
   * `CREATE TABLE` default are `attached_after_sign = 0` / `signed_invalid_at_set
   * = 0`.
   */
  function migrateToD1Schema(engine: CortexEngine): void {
    const hasColumn = (table: string, column: string): boolean =>
      engine.db
        .prepare(`PRAGMA table_info(${table})`)
        .all<{ name: string }>()
        .some((row) => row.name === column);
    const addColumn = (table: string, column: string, ddl: string): void => {
      if (!hasColumn(table, column)) engine.db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    };
    addColumn(
      "derivations",
      "attached_after_sign",
      "attached_after_sign INTEGER NOT NULL DEFAULT 0",
    );
    addColumn("beliefs", "signed_invalid_at", "signed_invalid_at INTEGER");
    addColumn(
      "beliefs",
      "signed_invalid_at_set",
      "signed_invalid_at_set INTEGER NOT NULL DEFAULT 0",
    );
  }

  function chunkContent(marker: string): string {
    return `${marker} ${SHARED_QUOTE} Reviewers sign every entry of the ${marker} rollout.`;
  }

  type MigratedTamper =
    | "content"
    | "payload_hash"
    | "attached_metadata_ok"
    | "attached_metadata_bad"
    | null;

  /**
   * e1 = the signed original, e2 = an **unmarked legacy** corroboration
   * (`attached_after_sign = 0`, the `ALTER TABLE` default), e3 = a chunk that
   * re-asserts the belief after the migration (`attached_after_sign = 1`).
   */
  async function runMigratedCorroboration(tamper: MigratedTamper): Promise<{
    firstVerifyOk: boolean | undefined;
    verifyOk: boolean | undefined;
    verifyFailures: number | undefined;
    beliefCount: number;
    derivationCount: number;
  }> {
    const { engine, human, agent, scopeId } = setup();
    migrateToD1Schema(engine);
    const alpha = await engine.recordEvidence(
      { scopeId, content: chunkContent("alpha"), sourceUri: "https://docs.example.com/d2/mig-alpha.md" },
      human,
    );
    const beta = await engine.recordEvidence(
      { scopeId, content: chunkContent("beta"), sourceUri: "https://docs.example.com/d2/mig-beta.md" },
      human,
    );
    const gamma = await engine.recordEvidence(
      { scopeId, content: chunkContent("gamma"), sourceUri: "https://docs.example.com/d2/mig-gamma.md" },
      human,
    );

    const payload = () => ({
      entities: [{ name: "Ledger Twelve", type: "Technology", chunks: [0] }],
      relations: [],
      claims: [
        { claimKey: CLAIM_KEY, kind: "fact", content: SHARED_QUOTE, quote: SHARED_QUOTE, chunk: 0 },
      ],
    });
    const firstLlm = mockLlm(payload);
    const first = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: firstLlm.client,
      scopeId,
      concurrency: 1,
      maxCrossDocChunks: 1,
      sourceUris: [alpha.sourceUri ?? "", beta.sourceUri ?? ""],
    }).run();

    // Real D1 writes: the corroboration replay (second chunk) marks its edge
    // `attached_after_sign = 1` and records the attached parent in the signed
    // `belief.assert` metadata. A database that was corroborated *before* D1,
    // then migrated, instead shows the `ALTER TABLE … DEFAULT 0` marker on
    // both edges and a replay without the `attachedParentIds` binding. Rewind
    // exactly those two facts — never the author-signed `payload_hash` — so the
    // tests exercise the real legacy state on the merged schema.
    const firstDerivations = engine.db
      .prepare(`SELECT child_id, parent_id, attached_after_sign FROM derivations`)
      .all<{ child_id: string; parent_id: string; attached_after_sign: number }>();
    expect(firstDerivations).toHaveLength(2);
    const corroboratedBeliefId = firstDerivations[0]?.child_id ?? "";
    expect(corroboratedBeliefId).not.toBe("");
    engine.db
      .prepare(`UPDATE derivations SET attached_after_sign = 0 WHERE child_id = ?`)
      .run(corroboratedBeliefId);
    for (const replay of engine.db
      .prepare(
        `SELECT seq, metadata_json FROM audit_log
         WHERE entry_type = 'belief.assert' AND target_id = ?`,
      )
      .all<{ seq: number; metadata_json: string | null }>(corroboratedBeliefId)) {
      const metadata = JSON.parse(replay.metadata_json ?? "{}") as Record<string, unknown>;
      if (metadata["idempotent"] !== true || !("attachedParentIds" in metadata)) continue;
      delete metadata["attachedParentIds"];
      engine.db
        .prepare(`UPDATE audit_log SET metadata_json = ? WHERE seq = ?`)
        .run(JSON.stringify(metadata), replay.seq);
    }
    const legacyDerivations = engine.db
      .prepare(`SELECT attached_after_sign FROM derivations WHERE child_id = ?`)
      .all<{ attached_after_sign: number }>(corroboratedBeliefId);
    expect(legacyDerivations).toHaveLength(2);
    expect(legacyDerivations.every((edge) => edge.attached_after_sign === 0)).toBe(true);
    const legacyReplays = engine.db
      .prepare(
        `SELECT metadata_json FROM audit_log
         WHERE entry_type = 'belief.assert' AND target_id = ?`,
      )
      .all<{ metadata_json: string | null }>(corroboratedBeliefId)
      .map((row) => JSON.parse(row.metadata_json ?? "{}") as Record<string, unknown>)
      .filter((metadata) => metadata["idempotent"] === true);
    expect(legacyReplays).toHaveLength(1);
    expect("attachedParentIds" in (legacyReplays[0] ?? {})).toBe(false);

    let assertionCalls = 0;
    const original = engine.assertBeliefBatch.bind(engine);
    engine.assertBeliefBatch = (async (...args: Parameters<CortexEngine["assertBeliefBatch"]>) => {
      const batch = await original(...args);
      assertionCalls += 1;
      const belief = batch.beliefs[0];
      if (belief === undefined) return batch;
      // The post-migration re-assertion: D1 marks its edge as attached.
      engine.db
        .prepare(`UPDATE derivations SET attached_after_sign = 1 WHERE child_id = ? AND parent_id = ?`)
        .run(belief.id, gamma.id);
      if (tamper === "content") {
        engine.db
          .prepare(`UPDATE beliefs SET content = ? WHERE id = ?`)
          .run("tampered content that the author never signed", belief.id);
      } else if (tamper === "payload_hash") {
        engine.db.prepare(`UPDATE beliefs SET payload_hash = 'corrupted' WHERE id = ?`).run(belief.id);
      } else if (tamper === "attached_metadata_ok" || tamper === "attached_metadata_bad") {
        const latest = engine.db
          .prepare(
            `SELECT seq, metadata_json FROM audit_log
             WHERE scope_id = ? AND entry_type = 'belief.assert' AND target_id = ?
             ORDER BY seq DESC LIMIT 1`,
          )
          .get<{ seq: number; metadata_json: string | null }>(scopeId, belief.id);
        if (latest !== undefined) {
          const metadata = JSON.parse(latest.metadata_json ?? "{}") as Record<string, unknown>;
          metadata.attachedParentIds =
            tamper === "attached_metadata_ok" ? [gamma.id] : ["ev_not_the_attached_parent"];
          engine.db
            .prepare(`UPDATE audit_log SET metadata_json = ? WHERE seq = ?`)
            .run(JSON.stringify(metadata), latest.seq);
        }
      }
      return batch;
    }) as CortexEngine["assertBeliefBatch"];

    const secondLlm = mockLlm(payload);
    const second = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: secondLlm.client,
      scopeId,
      concurrency: 1,
      maxCrossDocChunks: 1,
      sourceUris: [gamma.sourceUri ?? ""],
    }).run();

    expect(assertionCalls).toBe(1);
    // The claim belief only: a community digest is a separate `kind`.
    const beliefCount = Number(
      engine.db
        .prepare(`SELECT COUNT(*) AS n FROM beliefs WHERE scope_id = ? AND kind = 'fact'`)
        .get<{ n: number }>(scopeId)?.n ?? 0,
    );
    const derivationCount = Number(
      engine.db
        .prepare(
          `SELECT COUNT(*) AS n FROM derivations d
           JOIN beliefs b ON b.id = d.child_id
           WHERE b.scope_id = ? AND b.kind = 'fact'`,
        )
        .get<{ n: number }>(scopeId)?.n ?? 0,
    );
    return {
      firstVerifyOk: first.verifyOk,
      verifyOk: second.verifyOk,
      verifyFailures: second.verifyFailures,
      beliefCount,
      derivationCount,
    };
  }

  test("legacy unmarked corroboration + a D1 replay verifies clean", async () => {
    const outcome = await runMigratedCorroboration(null);
    expect(outcome.beliefCount).toBe(1);
    expect(outcome.derivationCount).toBe(3);
    // The run that produced the legacy flag-0 corroboration also verifies.
    expect(outcome.firstVerifyOk).toBe(true);
    expect(outcome.verifyOk).toBe(true);
    expect(outcome.verifyFailures).toBe(0);
  }, 30_000);

  test("a D1 replay whose attachedParentIds prove the edge still verifies", async () => {
    const outcome = await runMigratedCorroboration("attached_metadata_ok");
    expect(outcome.verifyOk).toBe(true);
    expect(outcome.verifyFailures).toBe(0);
  }, 30_000);

  test("tampered content, payload_hash or attachedParentIds still fail", async () => {
    for (const tamper of ["content", "payload_hash", "attached_metadata_bad"] as const) {
      const outcome = await runMigratedCorroboration(tamper);
      expect(outcome.verifyOk).toBe(false);
      expect(outcome.verifyFailures).toBe(1);
    }
  }, 60_000);

  test("a forged 0 marker on a post-D1 replay is not recovered as a legacy subset", async () => {
    // Distinguishes the legacy gate: the replay's signed `belief.assert`
    // metadata *does* carry `attachedParentIds` (so `hasLegacyReplay` is
    // false), yet the attached edge's marker is forged back to 0. The direct
    // signed-set hash cannot match, and only the old "any replay" gate would
    // reconstruct a subset and wrongly pass.
    const { engine, human, agent, scopeId } = setup();
    const alpha = await engine.recordEvidence(
      {
        scopeId,
        content: chunkContent("alpha"),
        sourceUri: "https://docs.example.com/d2/forged-alpha.md",
      },
      human,
    );
    const beta = await engine.recordEvidence(
      {
        scopeId,
        content: chunkContent("beta"),
        sourceUri: "https://docs.example.com/d2/forged-beta.md",
      },
      human,
    );
    const payload = () => ({
      entities: [{ name: "Ledger Twelve", type: "Technology", chunks: [0] }],
      relations: [],
      claims: [
        { claimKey: CLAIM_KEY, kind: "fact", content: SHARED_QUOTE, quote: SHARED_QUOTE, chunk: 0 },
      ],
    });

    let assertionCalls = 0;
    const original = engine.assertBeliefBatch.bind(engine);
    engine.assertBeliefBatch = (async (...args: Parameters<CortexEngine["assertBeliefBatch"]>) => {
      const batch = await original(...args);
      assertionCalls += 1;
      const belief = batch.beliefs[0];
      if (belief === undefined) return batch;
      // Post-D1 replay wrote `attached_after_sign = 1`; forge it back to the
      // legacy default while leaving the `attachedParentIds` metadata intact.
      engine.db
        .prepare(`UPDATE derivations SET attached_after_sign = 0 WHERE child_id = ? AND parent_id = ?`)
        .run(belief.id, beta.id);
      return batch;
    }) as CortexEngine["assertBeliefBatch"];

    const llm = mockLlm(payload);
    const run = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      maxCrossDocChunks: 1,
      sourceUris: [alpha.sourceUri ?? "", beta.sourceUri ?? ""],
    }).run();

    expect(assertionCalls).toBeGreaterThanOrEqual(1);
    const edges = engine.db
      .prepare(`SELECT parent_id, attached_after_sign FROM derivations`)
      .all<{ parent_id: string; attached_after_sign: number }>();
    expect(edges).toHaveLength(2);
    expect(edges.every((edge) => edge.attached_after_sign === 0)).toBe(true);
    const replay = engine.db
      .prepare(
        `SELECT metadata_json FROM audit_log
         WHERE entry_type = 'belief.assert'
           AND metadata_json LIKE '%"attachedParentIds"%'`,
      )
      .get<{ metadata_json: string | null }>();
    // The gate is genuinely exercised: the replay is post-D1 (binding present).
    const metadata = JSON.parse(replay?.metadata_json ?? "{}") as { attachedParentIds?: unknown };
    expect(metadata.attachedParentIds).toEqual([beta.id]);

    expect(run.verifyOk).toBe(false);
    expect(run.verifyFailures).toBe(1);
  }, 30_000);
});

/* ------------------- 10. the idempotent audit probe is indexed */

describe("Wave D2 — audit probe index", () => {
  test("the verification's (scope, type, target) probe seeks an index", () => {
    const { engine } = setup();
    ensureGraphEnrichmentSchema(engine.db);
    const plan = engine.db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT target_id, metadata_json FROM audit_log
         WHERE scope_id = ? AND entry_type = 'belief.assert' AND target_id IN (?, ?)`,
      )
      .all<{ detail: string }>(DEFAULT_PRIVATE_SCOPE_ID, "bl_a", "bl_b");
    const details = plan.map((row) => row.detail).join("\n");
    // A 200k-row audit_log must not be scanned once per 400 beliefs.
    expect(details).toContain("idx_audit_log_scope_type_target");
    expect(details).not.toContain("SCAN audit_log");
  });
});

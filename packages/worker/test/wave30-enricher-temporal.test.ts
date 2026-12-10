/**
 * Wave 30 slice J — write-side temporal extraction, worker-level regression.
 *
 * The core resolver has its own unit suite; this file proves the *wiring* in
 * `GraphEnrichmentWorker.assertClaims` against a real `CortexEngine` and a
 * scripted LLM (zero network, zero model downloads):
 *
 *  - a claim with no model-supplied `validAt` gets the deterministic bound
 *    resolved from its own words, against `chunk.recordedAt` as the clock;
 *  - `"Signed by Dana on 2025-01-01."` is an authorship clause, so it must set
 *    `validAt` and leave `invalidAt` undefined (bare `by` is not an expiry);
 *  - `"The licence expired on 2025-12-31."` sets `invalidAt` only;
 *  - a plausible model-supplied `validAt` is preserved verbatim and never
 *    overwritten by the resolver;
 *  - an implausible model `validAt` (`1e300`, negative) is ignored, so the
 *    model cannot pin a belief to an absurd instant;
 *  - a non-temporal claim (`"Cortex uses SQLite WAL."`) invents nothing and
 *    keeps `validAt`/`invalidAt` unset, i.e. it stays governed by `recordedAt`.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  type CompilerLlmClient,
} from "../src/index.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(): { engine: CortexEngine; human: PrincipalKeypair; agent: PrincipalKeypair } {
  const engine = new CortexEngine();
  engines.push(engine);
  const human = generateKeypair("human:wave30-j", "human");
  const agent = generateKeypair("agent:wave30-j", "agent", "machine-1", "human:wave30-j");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent };
}

/** One evidence document; every claim quote below is a substring of it. */
const EVIDENCE_CONTENT = [
  "Signed by Dana on 2025-01-01.",
  "The licence expired on 2025-12-31.",
  "Retention is 30 days since 2024-03-01.",
  "Cortex uses SQLite WAL.",
].join(" ");

interface ClaimSpec {
  claimKey: string;
  content: string;
  quote: string;
  validAt?: number;
}

/** Scripted extraction model: returns the given claims for the single chunk. */
function mockLlm(claims: readonly ClaimSpec[]): CompilerLlmClient {
  return {
    model: "mock-temporal-v1",
    endpointLabel: "mock://temporal",
    async completeJson(systemPrompt) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Temporal probe", summary: "One document about Cortex retention." },
          usage: { inputTokens: 40, outputTokens: 12 },
        };
      }
      expect(systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
      return {
        json: {
          entities: [
            { name: "Cortex", type: "Product", description: "Graph engine.", chunks: [0] },
          ],
          relations: [],
          claims: claims.map((claim) => ({
            kind: "fact",
            chunk: 0,
            ...claim,
          })),
        },
        usage: { inputTokens: 120, outputTokens: 48 },
      };
    },
  };
}

async function enrich(
  engine: CortexEngine,
  agent: PrincipalKeypair,
  claims: readonly ClaimSpec[],
): Promise<void> {
  const scopeId = DEFAULT_PRIVATE_SCOPE_ID;
  const human = generateKeypair("human:wave30-j-seed", "human");
  engine.registerPrincipal(human);
  await engine.recordEvidence(
    {
      scopeId,
      content: EVIDENCE_CONTENT,
      sourceUri: "https://docs.example.com/wave30-temporal.md",
    },
    human,
  );
  const worker = new GraphEnrichmentWorker({
    engine,
    signer: agent,
    llm: mockLlm(claims),
    scopeId,
    concurrency: 1,
    chunksPerCall: 1,
  });
  const summary = await worker.run();
  expect(summary.failedChunks).toBe(0);
  expect(summary.beliefsAsserted).toBe(claims.length);
}

/** Fetches one belief by its (cleaned) content; content is unique per test. */
function beliefFor(engine: CortexEngine, content: string) {
  const belief = engine
    .listBeliefs(DEFAULT_PRIVATE_SCOPE_ID)
    .find((candidate) => candidate.content === content);
  expect(belief).toBeDefined();
  return belief;
}

describe("GraphEnrichmentWorker — write-side temporal bounds", () => {
  test("resolves claim time deterministically and never overwrites a model validAt", async () => {
    const { engine, agent } = setup();
    const retentionValidAt = Date.UTC(2023, 5, 1);

    await enrich(engine, agent, [
      {
        claimKey: "cortex.legal_signer",
        content: "Signed by Dana on 2025-01-01.",
        quote: "Signed by Dana on 2025-01-01",
      },
      {
        claimKey: "cortex.licence_expiry",
        content: "The licence expired on 2025-12-31.",
        quote: "The licence expired on 2025-12-31",
      },
      {
        claimKey: "cortex.retention",
        content: "Retention is 30 days since 2024-03-01.",
        quote: "Retention is 30 days since 2024-03-01",
        validAt: retentionValidAt,
      },
      {
        claimKey: "cortex.storage_engine",
        content: "Cortex uses SQLite WAL.",
        quote: "Cortex uses SQLite WAL",
      },
    ]);

    // Authorship clause: a start, never an expiry.
    const signer = beliefFor(engine, "Signed by Dana on 2025-01-01.");
    expect(signer?.validAt).toBe(Date.UTC(2025, 0, 1));
    expect(signer?.invalidAt).toBeUndefined();

    // Explicit expiry: an end, no invented start.
    const licence = beliefFor(engine, "The licence expired on 2025-12-31.");
    expect(licence?.validAt).toBeUndefined();
    expect(licence?.invalidAt).toBe(Date.UTC(2025, 11, 31, 23, 59, 59, 999));

    // Model-supplied and plausible: preserved verbatim, not replaced by the
    // resolver's `since 2024-03-01`.
    const retention = beliefFor(engine, "Retention is 30 days since 2024-03-01.");
    expect(retention?.validAt).toBe(retentionValidAt);

    // Non-temporal: nothing invented.
    const storage = beliefFor(engine, "Cortex uses SQLite WAL.");
    expect(storage?.validAt).toBeUndefined();
    expect(storage?.invalidAt).toBeUndefined();
  });

  test("ignores implausible model validAt values and falls back to the resolver", async () => {
    const { engine, agent } = setup();

    await enrich(engine, agent, [
      {
        claimKey: "cortex.storage_engine_bogus",
        content: "Cortex uses SQLite WAL.",
        quote: "Cortex uses SQLite WAL",
        validAt: 1e300,
      },
      {
        claimKey: "cortex.legal_signer_negative",
        content: "Signed by Dana on 2025-01-01.",
        quote: "Signed by Dana on 2025-01-01",
        // 1800-01-01 is a negative epoch and outside the 1900..2200 window.
        validAt: Date.UTC(1800, 0, 1),
      },
    ]);

    // `1e300` is not an instant any clock can hold: ignored, and the claim's
    // own words carry no date, so the belief stays governed by `recordedAt`.
    const storage = beliefFor(engine, "Cortex uses SQLite WAL.");
    expect(storage?.validAt).toBeUndefined();
    expect(storage?.invalidAt).toBeUndefined();

    // An 1800 epoch is equally implausible: dropped, then resolved from the
    // text — `validAt`, not `invalidAt` (bare `by` is authorship).
    const signer = beliefFor(engine, "Signed by Dana on 2025-01-01.");
    expect(signer?.validAt).toBe(Date.UTC(2025, 0, 1));
    expect(signer?.invalidAt).toBeUndefined();
  });
});

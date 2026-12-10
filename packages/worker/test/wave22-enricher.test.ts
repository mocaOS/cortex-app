import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
  normalizeAutoEntityName,
  type Embedder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GRAPH_EXTRACT_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  OpenAICompatibleCompilerClient,
  stripThinkingBlocks,
  type CompilerFetch,
  type CompilerLlmClient,
} from "../src/index.ts";

import {
  SEMANTIC_GAIN_SYSTEM_PROMPT,
  ensureGraphEnrichmentSchema,
} from "../src/enricher.ts";

const engines: CortexEngine[] = [];

afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(embedder?: Embedder) {
  const engine = new CortexEngine(embedder ? { embedder } : {});
  engines.push(engine);
  const human = generateKeypair("human:alice", "human");
  const agent = generateKeypair("agent:enricher", "agent", "machine-1", "human:alice");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

const CLAIM_QUOTE = "Colborn Bell founded the Museum of Crypto Art in 2020.";

function docContent(index: number): string {
  return [
    `Museum of Crypto Art research note ${index}.`,
    `${CLAIM_QUOTE} The virtual institution curates digital artwork and`,
    `organizes themed exhibitions inside a browser-based gallery space ${index}.`,
    `MOCA also publishes interviews, essays and collector guides each season.`,
  ].join(" ");
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

interface MockLlm {
  client: CompilerLlmClient;
  calls: MockCall[];
  peakInFlight: () => number;
  extractionCalls: () => number;
}

function mockEnricherLlm(latencyMs = 0): MockLlm {
  const calls: MockCall[] = [];
  let inFlight = 0;
  let peak = 0;
  let extraction = 0;
  let counter = 0;

  const client: CompilerLlmClient = {
    model: "mock-enricher-v1",
    endpointLabel: "mock://enricher",
    async completeJson(systemPrompt, userPrompt, maxTokens = 1_024) {
      const call: MockCall = { systemPrompt, userPrompt, maxTokens };
      calls.push(call);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      try {
        if (latencyMs > 0) await new Promise((resolve) => setTimeout(resolve, latencyMs));
        if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
          return {
            json: {
              title: "Crypto art museum governance",
              summary:
                "The cluster centres on the Museum of Crypto Art and its founder Colborn Bell.",
            },
            usage: { inputTokens: 120, outputTokens: 32 },
          };
        }
        expect(systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
        extraction += 1;
        counter += 1;
        // Tier D packs short chunks across documents too, and a cross-document
        // batch tags each fence with its own `source` attribute.
        const markers = [
          ...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)(?:\s+source="[^"]*")?>>>/g),
        ].map((match) => Number(match[1]));
        const chunks = markers.length > 0 ? markers : [0];
        return {
          json: {
            entities: [
              {
                name: "Colborn Bell",
                type: "Person",
                aliases: ["Bell"],
                description: "Founder and director of the Museum of Crypto Art.",
                chunks,
              },
              {
                name: "Museum of Crypto Art",
                type: "Organization",
                aliases: ["MOCA"],
                description: "Virtual museum for crypto art, founded in 2020.",
                chunks,
              },
            ],
            relations: [
              {
                source: "Colborn Bell",
                target: "Museum of Crypto Art",
                predicate: "founded",
                description: "Co-founded MOCA in 2020.",
                chunks,
              },
            ],
            claims: chunks.map((chunk) => ({
              claimKey: `moca.founded.${counter}.${chunk}`,
              kind: "fact",
              content: CLAIM_QUOTE,
              quote: CLAIM_QUOTE,
              chunk,
            })),
          },
          usage: { inputTokens: 180, outputTokens: 64 },
        };
      } finally {
        inFlight -= 1;
      }
    },
  };

  return {
    client,
    calls,
    peakInFlight: () => peak,
    extractionCalls: () => extraction,
  };
}

async function seedDocuments(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  count: number,
  prefix = "moca",
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await engine.recordEvidence(
      {
        scopeId,
        content: docContent(index),
        sourceUri: `https://docs.example.com/${prefix}-${index}.md`,
      },
      signer,
    );
  }
}

describe("GraphEnrichmentWorker", () => {
  test("32-way parallel extraction upgrades entities, relations, beliefs and communities", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedDocuments(engine, human, scopeId, 40);

    const llm = mockEnricherLlm(25);
    const phases: string[] = [];
    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 32,
      chunksPerCall: 2,
      onProgress: (progress) => {
        if (phases[phases.length - 1] !== progress.phase) phases.push(progress.phase);
      },
    });

    const result = await worker.run();

    expect(result.concurrency).toBe(32);
    expect(result.totalChunks).toBe(40);
    expect(result.processedChunks).toBe(40);
    expect(result.failedChunks).toBe(0);
    expect(result.entitiesUpserted).toBeGreaterThanOrEqual(2);
    expect(result.relationsUpserted).toBeGreaterThan(0);
    expect(result.beliefsAsserted).toBe(40);
    expect(result.communitiesSummarized).toBeGreaterThan(0);
    expect(result.inputTokens).toBeGreaterThan(0);
    expect(result.outputTokens).toBeGreaterThan(0);
    // Real parallelism: a 25 ms mock with 32 workers must overlap far beyond 8.
    expect(llm.peakInFlight()).toBeGreaterThan(8);
    expect(phases).toContain("extracting");
    expect(phases).toContain("consolidating");
    expect(phases).toContain("communities");
    expect(result.phase).toBe("completed");

    const person = engine.db
      .prepare(
        `SELECT id, kind, description, aliases_json FROM entities
         WHERE scope_id = ? AND normalized_name = 'colborn bell'`,
      )
      .get<{ id: string; kind: string; description: string; aliases_json: string }>(scopeId);
    expect(person).toBeDefined();
    expect(person?.kind).toBe("Person");
    expect(person?.description).toContain("Founder");

    const organization = engine.db
      .prepare(
        `SELECT id, kind, description, aliases_json FROM entities
         WHERE scope_id = ? AND normalized_name = 'museum of crypto art'`,
      )
      .get<{ id: string; kind: string; description: string; aliases_json: string }>(scopeId);
    expect(organization).toBeDefined();
    expect(organization?.kind).toBe("Organization");
    expect(organization?.description).toContain("museum");
    expect(JSON.parse(organization?.aliases_json ?? "[]")).toContain("MOCA");

    const alias = engine.db
      .prepare(
        `SELECT entity_id FROM entity_aliases WHERE scope_id = ? AND normalized_alias = 'moca'`,
      )
      .get<{ entity_id: string }>(scopeId);
    expect(alias?.entity_id).toBe(organization?.id);

    const relation = engine.db
      .prepare(
        `SELECT predicate, source_evidence_ids_json FROM relations
         WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ?`,
      )
      .get<{ predicate: string; source_evidence_ids_json: string }>(
        scopeId,
        person?.id ?? "",
        organization?.id ?? "",
      );
    expect(relation?.predicate).toBe("FOUNDED");
    expect(JSON.parse(relation?.source_evidence_ids_json ?? "[]").length).toBe(40);

    const facts = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.kind === "fact" && belief.content === CLAIM_QUOTE);
    expect(facts.length).toBe(40);
    expect(facts[0]?.metadata?.quotes).toEqual([CLAIM_QUOTE]);

    const summaries = engine.db
      .prepare(
        `SELECT community_id, title, summary, belief_id FROM community_summaries WHERE scope_id = ?`,
      )
      .all<{ community_id: string; title: string; summary: string; belief_id: string | null }>(
        scopeId,
      );
    expect(summaries.length).toBeGreaterThan(0);
    expect(summaries[0]?.title.length).toBeGreaterThan(0);
    expect(summaries[0]?.summary.length).toBeGreaterThan(0);
    expect(summaries[0]?.belief_id).toBeTruthy();

    const communityBeliefs = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.kind === "community");
    expect(communityBeliefs.length).toBeGreaterThan(0);
    const citations = engine.db
      .prepare(`SELECT COUNT(*) AS n FROM derivations WHERE child_id = ? AND parent_type = 'evidence'`)
      .get<{ n: number }>(communityBeliefs[0]?.id ?? "");
    expect(citations?.n ?? 0).toBeGreaterThan(0);
  }, 30_000);

  test("re-running is incremental: zero extraction calls, then only the new document", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedDocuments(engine, human, scopeId, 2);

    const llm = mockEnricherLlm(0);
    const first = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 4,
    }).run();
    expect(first.processedChunks).toBe(2);
    const callsAfterFirst = llm.extractionCalls();
    // Two short 1-chunk documents pack into a single cross-document call.
    expect(callsAfterFirst).toBe(1);

    const second = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 4,
    }).run();
    expect(llm.extractionCalls()).toBe(callsAfterFirst);
    expect(second.processedChunks).toBe(0);
    expect(second.skippedChunks).toBe(second.totalChunks);

    await engine.recordEvidence(
      {
        scopeId,
        content: docContent(99),
        sourceUri: "https://docs.example.com/moca-new.md",
      },
      human,
    );

    const third = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 4,
    }).run();
    expect(llm.extractionCalls()).toBe(callsAfterFirst + 1);
    expect(third.processedChunks).toBe(1);
    expect(third.totalChunks - third.skippedChunks).toBe(1);
    expect(third.failedChunks).toBe(0);
  }, 30_000);

  test("skips garbled stubs and honours maxChunks", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      { scopeId, content: ".... 1234 ---- !!!!", sourceUri: "https://docs.example.com/garbled.md" },
      human,
    );
    await seedDocuments(engine, human, scopeId, 3, "cap");

    const llm = mockEnricherLlm(0);
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
      maxChunks: 2,
    }).run();

    expect(result.processedChunks).toBe(2);
    expect(result.skippedChunks).toBeGreaterThanOrEqual(1);
    // The two capped candidates pack into one cross-document call.
    expect(llm.extractionCalls()).toBe(1);
  }, 30_000);
});

describe("OpenAICompatibleCompilerClient thinking-off mode", () => {
  function jsonResponse(content: unknown, status = 200): Response {
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      }),
      { status, headers: { "content-type": "application/json" } },
    );
  }

  test("strips <think> blocks and retries without chat_template_kwargs on HTTP 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: CompilerFetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({ error: { message: "unknown parameter: chat_template_kwargs" } }),
          { status: 400, headers: { "content-type": "application/json" } },
        );
      }
      return jsonResponse('<think>reasoning about the schema...</think>{"entities":[]}');
    };
    const client = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "mock-reasoner",
      fetch: fetchImpl,
    });

    const first = await client.completeJson("system", "user");
    expect(first.json).toEqual({ entities: [] });
    expect(bodies.length).toBe(2);
    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(bodies[1]?.chat_template_kwargs).toBeUndefined();

    // The rejection is remembered: the next call skips the doomed parameter.
    const second = await client.completeJson("system", "user-2");
    expect(second.json).toEqual({ entities: [] });
    expect(bodies.length).toBe(3);
    expect(bodies[2]?.chat_template_kwargs).toBeUndefined();
  });

  test("sends the flag by default and can be turned off", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: CompilerFetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({ ok: true });
    };

    const on = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "m",
      fetch: fetchImpl,
    });
    await on.completeJson("s", "u");
    expect(bodies[0]?.chat_template_kwargs).toEqual({ enable_thinking: false });

    const off = new OpenAICompatibleCompilerClient({
      baseUrl: "https://llm.example.com/v1",
      model: "m",
      fetch: fetchImpl,
      disableThinking: false,
    });
    await off.completeJson("s", "u");
    expect(bodies[1]?.chat_template_kwargs).toBeUndefined();
  });

  test("stripThinkingBlocks removes closed and multi-block reasoning only", () => {
    expect(stripThinkingBlocks("<think>a</think>{\"x\":1}")).toBe('{"x":1}');
    expect(
      stripThinkingBlocks("<thinking>a</thinking> {\"x\":1} <think>b</think>"),
    ).toBe('{"x":1}');
    expect(stripThinkingBlocks('{"x":1}')).toBe('{"x":1}');
  });
});

/* ------------------------------------------------------------------ wave 27 */

const LONG_DOC_TAIL_QUOTE =
  "The final decision was to archive the crypto art collection before the 2026 audit.";

const BRIEF_QUOTES = [
  "MOCA published its first collector guide in the spring season.",
  "Colborn Bell framed the museum as a browser-based institution.",
  "The curators scheduled three themed exhibitions for the autumn.",
  "A governance vote approved the digital preservation budget.",
];

function longDocContent(): string {
  const filler = [
    "The research team reviewed the museum governance notes and collector correspondence.",
    "Curators debated exhibition schedules, storage costs and digital preservation budgets.",
    "Each paragraph repeats context so the document grows well past the window trigger size.",
    "Analysts summarised the interview transcripts and recorded the recurring themes.",
  ];
  const parts: string[] = [];
  let size = 0;
  while (size < 12_000) {
    const line = filler[parts.length % filler.length] as string;
    parts.push(line);
    size += line.length + 1;
  }
  parts.push(LONG_DOC_TAIL_QUOTE);
  return parts.join("\n");
}

function briefContent(): string {
  return ["Museum of Crypto Art internal briefing.", ...BRIEF_QUOTES].join(" ");
}

interface ScriptedLlm {
  client: CompilerLlmClient;
  extractionCalls: () => number;
  extractionPrompts: () => string[];
}

/**
 * Extraction mock whose answer depends on the fenced window it receives: only
 * the window that actually contains `tailQuote` returns the tail claim.
 */
function mockWindowedLlm(tailQuote: string): ScriptedLlm {
  let extraction = 0;
  const prompts: string[] = [];
  const client: CompilerLlmClient = {
    model: "mock-windowed-v1",
    endpointLabel: "mock://windowed",
    async completeJson(systemPrompt, userPrompt, _maxTokens = 1_024) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "Windowed session", summary: "A long research session." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      extraction += 1;
      prompts.push(userPrompt);
      if (!userPrompt.includes(tailQuote)) {
        return { json: {}, usage: { inputTokens: 50, outputTokens: 4 } };
      }
      return {
        json: {
          claims: [
            {
              claimKey: "archive.final.decision",
              kind: "fact",
              content: tailQuote,
              quote: tailQuote,
              chunk: 0,
            },
          ],
        },
        usage: { inputTokens: 50, outputTokens: 12 },
      };
    },
  };
  return {
    client,
    extractionCalls: () => extraction,
    extractionPrompts: () => [...prompts],
  };
}

/** Extraction mock that returns a contextual header plus four verifiable claims. */
function mockBriefingLlm(contextText: string, options: { contexts?: boolean } = {}): ScriptedLlm {
  let extraction = 0;
  const client: CompilerLlmClient = {
    model: "mock-briefing-v1",
    endpointLabel: "mock://briefing",
    async completeJson(systemPrompt, _userPrompt, _maxTokens = 1_024) {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return {
          json: { title: "MOCA briefing", summary: "The briefing covers MOCA activity." },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      extraction += 1;
      return {
        json: {
          entities: [
            {
              name: "Colborn Bell",
              type: "Person",
              aliases: ["Bell"],
              description: "Founder and director of the Museum of Crypto Art.",
              chunks: [0],
            },
            {
              name: "Museum of Crypto Art",
              type: "Organization",
              aliases: ["MOCA"],
              description: "Virtual museum for crypto art, founded in 2020.",
              chunks: [0],
            },
          ],
          relations: [
            {
              source: "Colborn Bell",
              target: "Museum of Crypto Art",
              predicate: "founded",
              description: "Co-founded MOCA in 2020.",
              chunks: [0],
            },
          ],
          claims: BRIEF_QUOTES.map((quote, index) => ({
            claimKey: `moca.briefing.${index}`,
            kind: "fact",
            content: quote,
            quote,
            chunk: 0,
          })),
          ...(options.contexts === false
            ? {}
            : { contexts: [{ chunk: 0, context: contextText }] }),
        },
        usage: { inputTokens: 90, outputTokens: 40 },
      };
    },
  };
  return { client, extractionCalls: () => extraction, extractionPrompts: () => [] };
}

class CountingEmbedder implements Embedder {
  readonly id = "counting-embedder@256";
  readonly dim = 256;
  readonly batches: string[][] = [];
  private readonly inner = new DeterministicMultilingualEmbedder(256);

  async embed(text: string): Promise<Float32Array> {
    return this.inner.embedSync(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    this.batches.push([...texts]);
    return texts.map((text) => this.inner.embedSync(text));
  }
}

describe("GraphEnrichmentWorker Wave 27 upgrades", () => {
  test("splits a 12k-char document into windows and commits a quote from the tail", async () => {
    const { engine, human, agent, scopeId } = setup();
    const content = longDocContent();
    expect(content.length).toBeGreaterThan(12_000);
    expect(content.endsWith(LONG_DOC_TAIL_QUOTE)).toBe(true);
    await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/long-session.md" },
      human,
    );

    const llm = mockWindowedLlm(LONG_DOC_TAIL_QUOTE);
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 4,
    }).run();

    // One evidence chunk, several windows, one exact progress unit.
    expect(llm.extractionCalls()).toBeGreaterThan(1);
    expect(llm.extractionCalls()).toBeLessThanOrEqual(12);
    expect(result.totalChunks).toBe(1);
    expect(result.processedChunks).toBe(1);
    expect(result.skippedChunks).toBe(0);
    expect(result.processedChunks).toBe(result.totalChunks - result.skippedChunks);
    expect(result.failedChunks).toBe(0);
    expect(result.beliefsAsserted).toBe(1);

    const tailBeliefs = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.content === LONG_DOC_TAIL_QUOTE);
    expect(tailBeliefs.length).toBe(1);
    expect(tailBeliefs[0]?.metadata?.quotes).toEqual([LONG_DOC_TAIL_QUOTE]);

    const enrichmentRows = engine.db
      .prepare("SELECT COUNT(*) AS n FROM enrichment_state WHERE scope_id = ?")
      .get<{ n: number }>(scopeId);
    expect(enrichmentRows?.n).toBe(1);

    // The tail quote reached the model only inside a late window.
    const promptsWithTail = llm
      .extractionPrompts()
      .filter((prompt) => prompt.includes(LONG_DOC_TAIL_QUOTE));
    expect(promptsWithTail.length).toBe(1);
  }, 30_000);

  test("stores the contextual header in evidence_context, FTS and vector bytes without touching evidence", async () => {
    const { engine, human, agent, scopeId } = setup();
    const content = docContent(0);
    const header =
      "Research note on the Museum of Crypto Art, its founder Colborn Bell and its 2020 founding.";
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/context.md" },
      human,
    );

    const llm = mockBriefingLlm(header);
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
    }).run();
    expect(result.processedChunks).toBe(1);

    const stored = engine.enrichmentStore.getEvidenceContext(evidence.id);
    expect(stored?.contextText).toBe(header);
    expect(stored?.modelId).toBe(llm.client.model);
    expect(stored?.embedderId).toBe(engine.embedder.id);
    expect(stored?.dim).toBe(engine.embedder.dim);
    expect(stored?.binary?.length).toBe(Math.ceil(engine.embedder.dim / 32) * 4);
    expect(stored?.float?.length).toBe(engine.embedder.dim * 4);

    const fts = engine.db
      .prepare("SELECT content FROM evidence_context_fts WHERE evidence_id = ?")
      .get<{ content: string }>(evidence.id);
    expect(fts?.content).toBe(header);

    // Signed evidence stays byte-identical: only the derived context moved.
    const parent = engine.getEvidence(evidence.id);
    expect(parent?.content).toBe(content);
    expect(parent?.contentHash).toBe(evidence.contentHash);
  }, 30_000);

  test("populates entity, triple, community FTS and community vectors after run()", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedDocuments(engine, human, scopeId, 6);

    const llm = mockEnricherLlm(0);
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 4,
    }).run();
    expect(result.processedChunks).toBe(6);
    expect(result.communitiesSummarized).toBeGreaterThan(0);

    const embedderId = engine.embedder.id;
    const entityVectors = engine.db
      .prepare("SELECT COUNT(*) AS n FROM entity_vectors WHERE scope_id = ? AND embedder_id = ?")
      .get<{ n: number }>(scopeId, embedderId);
    expect(entityVectors?.n).toBeGreaterThan(0);

    const tripleVectors = engine.db
      .prepare("SELECT COUNT(*) AS n FROM triple_vectors WHERE scope_id = ? AND embedder_id = ?")
      .get<{ n: number }>(scopeId, embedderId);
    expect(tripleVectors?.n).toBeGreaterThan(0);

    const summaryRows = engine.db
      .prepare("SELECT COUNT(*) AS n FROM community_summaries WHERE scope_id = ?")
      .get<{ n: number }>(scopeId);
    expect(summaryRows?.n).toBeGreaterThan(0);

    const summaryFts = engine.db
      .prepare("SELECT COUNT(*) AS n FROM community_summaries_fts WHERE scope_id = ?")
      .get<{ n: number }>(scopeId);
    expect(summaryFts?.n).toBe(summaryRows?.n);

    const summaryVectors = engine.db
      .prepare(
        "SELECT COUNT(*) AS n FROM community_summary_vectors WHERE scope_id = ? AND embedder_id = ?",
      )
      .get<{ n: number }>(scopeId, embedderId);
    expect(summaryVectors?.n).toBeGreaterThan(0);

    const triple = engine.db
      .prepare(
        "SELECT triple_text, length(float) AS float_len FROM triple_vectors WHERE scope_id = ? LIMIT 1",
      )
      .get<{ triple_text: string; float_len: number }>(scopeId);
    expect(triple?.triple_text.toLowerCase()).toContain("colborn bell");
    expect(triple?.float_len).toBe(engine.embedder.dim * 4);
  }, 30_000);

  test("assertBeliefBatch embeds all belief contents in one batch, not one HTTP call each", async () => {
    const embedder = new CountingEmbedder();
    const { engine, human, agent, scopeId } = setup(embedder);
    await engine.recordEvidence(
      { scopeId, content: briefContent(), sourceUri: "https://docs.example.com/briefing.md" },
      human,
    );

    const llm = mockBriefingLlm("unused header");
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
    }).run();
    expect(result.beliefsAsserted).toBe(BRIEF_QUOTES.length);

    const beliefs = engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact");
    expect(beliefs.length).toBe(BRIEF_QUOTES.length);

    const beliefBatches = embedder.batches.filter((batch) =>
      batch.some((text) => BRIEF_QUOTES.includes(text)),
    );
    expect(beliefBatches.length).toBe(1);
    expect(beliefBatches[0]?.length).toBe(BRIEF_QUOTES.length);
    // Batching proof: exactly one embedBatch wave carries the four belief
    // contents, instead of one single-text embedding per belief.
    const multiTextBatches = embedder.batches.filter(
      (batch) => batch.length >= BRIEF_QUOTES.length,
    );
    expect(multiTextBatches.length).toBe(1);
  }, 30_000);
});

/* ------------------------------------------------------------------ wave 28 */

interface Wave28Call {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

function mockWave28Llm(
  handle: (call: { systemPrompt: string; userPrompt: string }) => unknown,
): { client: CompilerLlmClient; calls: Wave28Call[] } {
  const calls: Wave28Call[] = [];
  const client: CompilerLlmClient = {
    model: "mock-wave28-v1",
    endpointLabel: "mock://wave28",
    async completeJson(systemPrompt, userPrompt, maxTokens = 1_024) {
      calls.push({ systemPrompt, userPrompt, maxTokens });
      return {
        json: handle({ systemPrompt, userPrompt }),
        usage: { inputTokens: 60, outputTokens: 20 },
      };
    },
  };
  return { client, calls };
}

/** Seeds one curated scope entity + its aliases (the coref/claim subject). */
function seedCuratedEntity(
  engine: CortexEngine,
  scopeId: string,
  input: { id: string; name: string; kind: string; aliases?: string[] },
): void {
  ensureGraphEnrichmentSchema(engine.db);
  engine.db
    .prepare(
      `INSERT OR REPLACE INTO entities
       (id, scope_id, name, normalized_name, kind, created_at, created_by,
        description, aliases_json, source_evidence_ids_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.id,
      scopeId,
      input.name,
      normalizeAutoEntityName(input.name),
      input.kind,
      Date.now(),
      "llm:seed",
      "Seeded curated entity.",
      JSON.stringify(input.aliases ?? []),
      "[]",
    );
  const registerAlias = engine.db.prepare(
    `INSERT OR REPLACE INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display)
     VALUES (?, ?, ?, ?)`,
  );
  for (const alias of [input.name, ...(input.aliases ?? [])]) {
    const normalized = normalizeAutoEntityName(alias);
    if (normalized.length === 0) continue;
    registerAlias.run(scopeId, normalized, input.id, alias);
  }
}

/** Chunk markers a mock echo back as `chunks` indices. */
function chunkMarkers(userPrompt: string): number[] {
  // Cross-document batches carry a per-chunk `source` attribute on the fence.
  const markers = [
    ...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)(?:\s+source="[^"]*")?>>>/g),
  ].map((match) => Number(match[1]));
  return markers.length > 0 ? markers : [0];
}

describe("GraphEnrichmentWorker Wave 28 upgrades", () => {
  test("L7: injects a deterministic coreference preamble into the prompt only", async () => {
    const { engine, human, agent, scopeId } = setup();
    seedCuratedEntity(engine, scopeId, {
      id: "ent_seed_colborn_bell",
      name: "Colborn Bell",
      kind: "Person",
      aliases: ["Bell"],
    });
    const content = [
      "Colborn Bell founded the Museum of Crypto Art in 2020.",
      "He later stepped back from daily operations while the virtual museum kept expanding its collection.",
    ].join(" ");
    const evidence = await engine.recordEvidence(
      { scopeId, content, sourceUri: "https://docs.example.com/coref.md" },
      human,
    );

    const llm = mockWave28Llm(() => ({}));
    const result = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();
    expect(result.processedChunks).toBe(1);

    const call = llm.calls[0];
    expect(call?.systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
    expect(call?.userPrompt).toContain('"He" -> Colborn Bell');
    const preambleAt = call?.userPrompt.indexOf("Coreference grounding") ?? -1;
    const fenceAt = call?.userPrompt.indexOf("<<<CORTEX_CHUNK_0>>>") ?? -1;
    expect(preambleAt).toBeGreaterThan(-1);
    expect(fenceAt).toBeGreaterThan(preambleAt);

    // Prompt scaffolding only: the signed evidence is byte-identical.
    const stored = engine.getEvidence(evidence.id);
    expect(stored?.content).toBe(content);
    expect(stored?.contentHash).toBe(evidence.contentHash);
  }, 30_000);

  test("L7: normalizes predicates onto cortex/relation-schema@1 and drops junk", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content: [
          "Museum of Crypto Art governance note on founders and marriages.",
          "Colborn Bell founded the virtual museum in 2020 and later married Alice Okafor in Cologne.",
        ].join(" "),
        sourceUri: "https://docs.example.com/schema.md",
      },
      human,
    );

    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Schema note", summary: "A note about the museum founders." };
      }
      const chunks = chunkMarkers(userPrompt);
      return {
        entities: [
          { name: "Colborn Bell", type: "Person", chunks },
          { name: "Museum of Crypto Art", type: "Organization", aliases: ["MOCA"], chunks },
          { name: "Alice Okafor", type: "Person", chunks },
          { name: "Cologne", type: "Location", chunks },
        ],
        relations: [
          { source: "Colborn Bell", target: "Museum of Crypto Art", predicate: "founded", chunks },
          {
            source: "Colborn Bell",
            target: "Museum of Crypto Art",
            predicate: "co_occurs",
            chunks,
          },
          {
            source: "Colborn Bell",
            target: "Alice Okafor",
            predicate: "related_to",
            chunks,
          },
          {
            source: "Alice Okafor",
            target: "Cologne",
            predicate: "mentions",
            chunks,
          },
          {
            source: "Colborn Bell",
            target: "Alice Okafor",
            predicate: "married to",
            chunks,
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
    expect(result.processedChunks).toBe(1);

    const relations = engine.db
      .prepare(
        `SELECT predicate, schema_version FROM relations
         WHERE scope_id = ? ORDER BY predicate ASC`,
      )
      .all<{ predicate: string; schema_version: string | null }>(scopeId);
    expect(relations.map((row) => row.predicate)).toEqual(["FOUNDED", "OTHER:married_to"]);
    for (const relation of relations) {
      expect(relation.schema_version).toBe("cortex/relation-schema@1");
    }
    // Junk predicates never reach the graph at all.
    const junk = relations.filter((row) =>
      ["CO_OCCURS", "RELATED_TO", "MENTIONS"].includes(row.predicate),
    );
    expect(junk).toEqual([]);
  }, 30_000);

  test("L7: upgrades a generic claim key to <entity>#<attribute> with claim_facets", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Brown adipose tissue study note: the trial enrolled 128 participants in the winter cohort.",
        sourceUri: "https://docs.example.com/facet-a.md",
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Brown adipose tissue study update: the trial enrolled 512 participants after the winter extension.",
        sourceUri: "https://docs.example.com/facet-b.md",
      },
      human,
    );

    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Sample sizes", summary: "Two sample sizes of one study." };
      }
      const chunks = chunkMarkers(userPrompt);
      const extended = userPrompt.includes("512");
      return {
        entities: [
          {
            name: "Brown Adipose Tissue Study",
            type: "Concept",
            description: "A cohort study of brown adipose tissue.",
            chunks,
          },
        ],
        claims: [
          {
            claimKey: "study.sample_size",
            kind: "fact",
            content: extended
              ? "The brown adipose tissue study enrolled 512 participants."
              : "The brown adipose tissue study enrolled 128 participants.",
            quote: extended ? "enrolled 512 participants" : "enrolled 128 participants",
            chunk: chunks[0] ?? 0,
          },
        ],
      };
    });

    const worker = new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
      // One document per call, so each sample size is asserted on its own
      // chunk instead of being merged into one cross-document batch.
      chunksPerCall: 1,
    });
    const first = await worker.run();
    expect(first.beliefsAsserted).toBe(2);

    const keyed = engine
      .listBeliefs(scopeId)
      .filter((belief) => belief.kind === "fact")
      .map((belief) => belief.claimKey);
    expect(new Set(keyed)).toEqual(new Set(["brown_adipose_tissue_study#sample_size"]));

    const facets = engine.enrichmentStore.listClaimFacets(scopeId);
    expect(facets.length).toBe(2);
    for (const facet of facets) {
      expect(facet.claimKey).toBe("brown_adipose_tissue_study#sample_size");
      expect(facet.attribute).toBe("sample_size");
      expect(facet.subjectEntityId).toBeTruthy();
      expect(facet.beliefId).toBeTruthy();
    }
    const subject = engine.db
      .prepare(
        `SELECT id FROM entities WHERE scope_id = ? AND normalized_name = 'brown adipose tissue study'`,
      )
      .get<{ id: string }>(scopeId);
    expect(facets.every((facet) => facet.subjectEntityId === subject?.id)).toBe(true);

    const superseded = facets.filter((facet) => facet.supersedesClaimId !== undefined);
    expect(superseded.length).toBe(1);
    const original = facets.find((facet) => facet.id !== superseded[0]?.id);
    expect(superseded[0]?.supersedesClaimId).toBe(original?.id);
    expect(superseded[0]?.contentHash).not.toBe(original?.contentHash);

    // Idempotent replay: a re-recorded document asserting the same value
    // rewrites the same deterministic facet row instead of growing the table.
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Brown adipose tissue study update: the trial enrolled 512 participants after the winter extension. See the appendix.",
        sourceUri: "https://docs.example.com/facet-b-replay.md",
      },
      human,
    );
    const replay = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 1,
    }).run();
    expect(replay.processedChunks).toBe(1);
    expect(engine.enrichmentStore.listClaimFacets(scopeId).length).toBe(2);
  }, 30_000);

  test("L7: rejects a generic claim key when the chunk names no concrete subject", async () => {
    const { engine, human, agent, scopeId } = setup();
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Interim report section covers methodology notes and confirms the trial enrolled 128 participants in the winter cohort.",
        sourceUri: "https://docs.example.com/generic.md",
      },
      human,
    );

    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Interim report", summary: "A report without a named subject." };
      }
      const chunks = chunkMarkers(userPrompt);
      return {
        entities: [],
        claims: [
          {
            claimKey: "study.sample_size",
            kind: "fact",
            content: "The study enrolled 128 participants.",
            quote: "enrolled 128 participants",
            chunk: chunks[0] ?? 0,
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
    expect(result.processedChunks).toBe(1);
    expect(result.beliefsAsserted).toBe(0);
    expect(engine.listBeliefs(scopeId).filter((belief) => belief.kind === "fact")).toEqual([]);
    expect(engine.enrichmentStore.listClaimFacets(scopeId)).toEqual([]);
  }, 30_000);

  test("L7 + I11: writes relation_grounded and endpoint_alignment links with integrity", async () => {
    const { engine, human, agent, scopeId } = setup();
    const sourceUri = "https://docs.example.com/link-notes.md";
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art governance note one. Colborn Bell founded the virtual museum in 2020 and hired curators.",
        sourceUri,
      },
      human,
    );
    await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art governance note two. The curators scheduled themed exhibitions for the autumn season.",
        sourceUri,
      },
      human,
    );
    const untrusted = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art external summary. An anonymous page repeats the 2020 founding claim without any sourcing.",
        sourceUri: "https://external.example.com/moca-summary.md",
        integrity: "untrusted_external",
      },
      human,
    );

    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Museum governance", summary: "Museum governance notes." };
      }
      const chunks = chunkMarkers(userPrompt);
      return {
        entities: [
          { name: "Museum of Crypto Art", type: "Organization", aliases: ["MOCA"], chunks },
          { name: "Colborn Bell", type: "Person", chunks },
        ],
        relations: [
          {
            source: "Colborn Bell",
            target: "Museum of Crypto Art",
            predicate: "founded",
            description: "Founded the virtual museum in 2020.",
            chunks,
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
      // Keep the verified document's two chunks in one batch and the untrusted
      // document in its own, so the grounded links never cross integrity.
      chunksPerCall: 2,
    }).run();
    // FOUNDED plus the non-canonical OTHER:married_to verb; the three junk
    // predicates never become relations.
    expect(result.relationsUpserted).toBe(2);

    const grounded = engine.db
      .prepare(
        `SELECT src_evidence_id AS src, dst_evidence_id AS dst, predicate, sentence_offset AS offset,
                confidence, integrity, relation_id AS relationId
         FROM evidence_links WHERE scope_id = ? AND kind = 'relation_grounded'
         ORDER BY src_evidence_id ASC`,
      )
      .all<{
        src: string;
        dst: string;
        predicate: string;
        offset: number | null;
        confidence: number;
        integrity: string;
        relationId: string | null;
      }>(scopeId);
    expect(grounded.length).toBe(2);
    for (const link of grounded) {
      expect(link.predicate).toBe("FOUNDED");
      expect(link.confidence).toBe(0.9);
      expect(link.integrity).toBe("verified_internal");
      expect(link.relationId).toBeTruthy();
      expect(link.offset).not.toBeNull();
      expect(link.src).not.toBe(link.dst);
      expect(link.src).not.toBe(untrusted.id);
      expect(link.dst).not.toBe(untrusted.id);
    }

    const alignment = engine.db
      .prepare(
        `SELECT src_evidence_id AS src, dst_evidence_id AS dst, entity_id AS entityId, integrity
         FROM evidence_links WHERE scope_id = ? AND kind = 'endpoint_alignment'`,
      )
      .all<{ src: string; dst: string; entityId: string | null; integrity: string }>(scopeId);
    expect(alignment.length).toBeGreaterThan(0);
    const touchingUntrusted = alignment.filter(
      (link) => link.src === untrusted.id || link.dst === untrusted.id,
    );
    expect(touchingUntrusted.length).toBeGreaterThan(0);
    for (const link of touchingUntrusted) {
      // I11: the weakest endpoint decides the link integrity.
      expect(link.integrity).toBe("untrusted_external");
    }
    for (const link of alignment) {
      expect(link.entityId).toBeTruthy();
      expect(link.src).not.toBe(link.dst);
    }
  }, 30_000);

  test("L6 + I11: SG²RAG gain edges batch two chunks per call, stamp integrity, and replay for free", async () => {
    const { engine, human, agent, scopeId } = setup();
    const shared = [
      "Museum of Crypto Art weekly operations note.",
      "The board reviewed collector guides, interview series and the digital preservation budget.",
    ];
    const alpha = "Colborn Bell founded the virtual institution in 2020 and curators scheduled themed exhibitions for the autumn season.";
    const provenance = "Provenance records list every donated artwork with its mint date and wallet origin.";
    const audit = "The audit committee examined archive migration timelines, storage costs and compliance deadlines.";
    const governance = "Governance votes are recorded with the quorum, the voter register and the final tally.";
    const docs: Array<{ content: string; sourceUri: string; integrity?: "untrusted_external" }> = [
      {
        content: [...shared, alpha, provenance].join(" "),
        sourceUri: "https://docs.example.com/gain-a.md",
      },
      {
        content: [...shared, alpha, governance].join(" "),
        sourceUri: "https://docs.example.com/gain-b.md",
      },
      {
        content: [...shared, audit, provenance].join(" "),
        sourceUri: "https://docs.example.com/gain-c.md",
        integrity: "untrusted_external",
      },
      {
        content: [...shared, audit, governance].join(" "),
        sourceUri: "https://docs.example.com/gain-d.md",
      },
    ];
    const recorded: string[] = [];
    for (const doc of docs) {
      const evidence = await engine.recordEvidence(
        {
          scopeId,
          content: doc.content,
          sourceUri: doc.sourceUri,
          ...(doc.integrity ? { integrity: doc.integrity } : {}),
        },
        human,
      );
      recorded.push(evidence.id);
    }
    const untrustedId = recorded[2] as string;

    const gainCalls: string[] = [];
    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        return { title: "Operations", summary: "Weekly operations notes." };
      }
      if (systemPrompt === SEMANTIC_GAIN_SYSTEM_PROMPT) {
        gainCalls.push(userPrompt);
        const pairs = [...userPrompt.matchAll(/\{"src":"([^"]+)","dst":"([^"]+)"\}/g)];
        return {
          assessments: pairs.map((match) => ({
            src: match[1],
            dst: match[2],
            forward: "Significant",
            backward: "Minor",
          })),
        };
      }
      expect(systemPrompt).toBe(GRAPH_EXTRACT_SYSTEM_PROMPT);
      return {};
    });

    const first = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
      semanticGain: true,
    }).run();

    // Four chunks, four uncached cross-document pairs -> two batched calls.
    expect(gainCalls.length).toBe(2);
    for (const prompt of gainCalls) {
      const blocks = prompt.match(/\[chunk #\d+/g) ?? [];
      expect(blocks.length).toBeLessThanOrEqual(2);
      expect(blocks.length).toBeGreaterThanOrEqual(1);
    }
    const totalBlocks = gainCalls.reduce(
      (sum, prompt) => sum + (prompt.match(/\[chunk #\d+/g) ?? []).length,
      0,
    );
    expect(totalBlocks).toBeGreaterThan(gainCalls.length);

    const edges = engine.db
      .prepare(
        `SELECT src_evidence_id AS src, dst_evidence_id AS dst, gain, integrity, model_id AS modelId
         FROM semantic_gain_edges WHERE scope_id = ?`,
      )
      .all<{ src: string; dst: string; gain: number; integrity: string; modelId: string }>(
        scopeId,
      );
    expect(edges.length).toBe(4);
    expect(first.semanticGainEdgesUpserted).toBe(4);
    for (const edge of edges) {
      expect(edge.gain).toBe(0.6);
      expect(edge.src).not.toBe(edge.dst);
      expect(edge.modelId).toBe(llm.client.model);
      if (edge.src === untrustedId || edge.dst === untrustedId) {
        expect(edge.integrity).toBe("untrusted_external");
      } else {
        expect(edge.integrity).toBe("verified_internal");
      }
    }
    const edgesTouchingUntrusted = edges.filter(
      (edge) => edge.src === untrustedId || edge.dst === untrustedId,
    );
    expect(edgesTouchingUntrusted.length).toBeGreaterThan(0);

    // Idempotence: every pair is cached, so the replay makes zero gain calls.
    const afterFirst = gainCalls.length;
    const second = await new GraphEnrichmentWorker({
      engine,
      signer: agent,
      llm: llm.client,
      scopeId,
      concurrency: 2,
      semanticGain: true,
    }).run();
    expect(gainCalls.length).toBe(afterFirst);
    expect(second.semanticGainEdgesUpserted).toBe(0);
    expect(second.processedChunks).toBe(0);
    const edgeCount = engine.db
      .prepare("SELECT COUNT(*) AS n FROM semantic_gain_edges WHERE scope_id = ?")
      .get<{ n: number }>(scopeId);
    expect(edgeCount?.n).toBe(4);
  }, 30_000);

  test("I11: excludes untrusted_external evidence from community summaries", async () => {
    const { engine, human, agent, scopeId } = setup();
    const verifiedAlpha = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The founding year was 2020 and the curator roster is reviewed each season.",
        sourceUri: "https://docs.example.com/community-alpha.md",
      },
      human,
    );
    const verifiedBeta = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art operations note. The exhibition schedule and the preservation budget were reviewed by the board.",
        sourceUri: "https://docs.example.com/community-beta.md",
      },
      human,
    );
    const poisoned = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Museum of Crypto Art external page. A reseller claims the collection was sold to an unnamed collector last spring.",
        sourceUri: "https://external.example.com/community-gamma.md",
        integrity: "untrusted_external",
      },
      human,
    );
    const poisonedOnly = await engine.recordEvidence(
      {
        scopeId,
        content:
          "Kollektiv Cologne venue memo. Heating repairs and the winter programme were approved by the venue team after inspection.",
        sourceUri: "https://external.example.com/community-delta.md",
        integrity: "untrusted_external",
      },
      human,
    );

    const summaryPrompts: string[] = [];
    const llm = mockWave28Llm(({ systemPrompt, userPrompt }) => {
      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        summaryPrompts.push(userPrompt);
        return { title: "Crypto art museum", summary: "Museum operations and exhibitions." };
      }
      const chunks = chunkMarkers(userPrompt);
      const kollektiv = userPrompt.includes("Kollektiv");
      return {
        entities: [
          kollektiv
            ? { name: "Kollektiv Cologne", type: "Organization", chunks }
            : {
                name: "Museum of Crypto Art",
                type: "Organization",
                aliases: ["MOCA"],
                chunks,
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
      minCommunitySize: 2,
    }).run();
    expect(result.processedChunks).toBe(4);
    // Only the museum community has eligible evidence; the all-untrusted venue
    // community is skipped instead of laundered into a digest.
    expect(result.communitiesSummarized).toBe(1);

    const summaries = engine.db
      .prepare(
        `SELECT evidence_ids_json AS evidenceIds FROM community_summaries WHERE scope_id = ?`,
      )
      .all<{ evidenceIds: string }>(scopeId);
    expect(summaries.length).toBe(1);
    const cited = JSON.parse(summaries[0]?.evidenceIds ?? "[]") as string[];
    expect(cited).toContain(verifiedAlpha.id);
    expect(cited).toContain(verifiedBeta.id);
    expect(cited).not.toContain(poisoned.id);
    expect(cited).not.toContain(poisonedOnly.id);
    for (const prompt of summaryPrompts) {
      expect(prompt).not.toContain("unnamed collector");
      expect(prompt).not.toContain("Heating repairs");
    }
  }, 30_000);
});

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  DeterministicMultilingualEmbedder,
  generateKeypair,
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
        const markers = [...userPrompt.matchAll(/<<<CORTEX_CHUNK_(\d+)>>>/g)].map((match) =>
          Number(match[1]),
        );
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
    expect(callsAfterFirst).toBe(2);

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
    expect(llm.extractionCalls()).toBe(2);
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

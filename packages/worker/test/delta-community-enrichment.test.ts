/**
 * Wave 36 slice E-12 — delta-only community summaries + a `forget()`-safe
 * extraction cache.
 *
 * The proofs are hermetic (in-memory SQLite, scripted model, zero network) and
 * every positive control observes a *call count* of the mock transport, never a
 * reconstructed estimate:
 *
 *  1. **Zero-cost rerun.** A multi-community scope is enriched once; an
 *     immediate second `mode: "full"` run with nothing changed issues **zero**
 *     model calls of any kind (extraction, SG²RAG or community),
 *     `communitySummariesReused` equals the digests the first run generated and
 *     the stored rows/`enrichment_state` are byte-identical.
 *  2. **Surgical delta.** A new document that touches only community A makes A
 *     regenerate while community B's fingerprint is unchanged: B is reused at
 *     0 LLM calls, A pays exactly one community call.
 *  3. **`forget()` cascade + rebuild.** Forgetting a document in A retracts A's
 *     digest (and scrubs its `enrichment_state` row); B is reused untouched while
 *     A rebuilds from surviving evidence, and no forgotten token survives in
 *     any summary or live community belief.
 *  4. **Prompt/ontology invalidation.** `enrichment_state.prompt_hash` re-opens
 *     exactly the chunks whose extraction prompt changed when the caller opts
 *     into `recomputeOnOntologyChange`; without the flag the cache still holds.
 *
 * The fingerprint itself is proven pure: canonical order, stable across runs
 * and sensitive to membership, evidence content, supporting beliefs and the
 * digest prompt.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  ONTOLOGY_SCHEMA_VERSION,
  type PrincipalKeypair,
  type ScopeOntology,
} from "@mocaos/cortex-core";

import {
  COMMUNITY_SUMMARY_SYSTEM_PROMPT,
  GraphEnrichmentWorker,
  communityFingerprint,
  type CompilerLlmClient,
  type GraphEnrichmentOptions,
} from "../src/index.ts";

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
  const human = generateKeypair("human:wave36-e12", "human");
  const agent = generateKeypair("agent:wave36-e12", "agent", "machine-1", "human:wave36-e12");
  engine.registerPrincipal(human);
  engine.registerPrincipal(agent);
  return { engine, human, agent, scopeId: DEFAULT_PRIVATE_SCOPE_ID };
}

interface MockCall {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
}

/** Fenced chunk blocks a prompt actually carries. */
function fencedChunks(userPrompt: string): Array<{ index: number; text: string }> {
  return [
    ...userPrompt.matchAll(
      /<<<CORTEX_CHUNK_(\d+)(?:[^>]*)?>>>\n([\s\S]*?)\n<<<END_CHUNK_\d+>>>/g,
    ),
  ].map((match) => ({ index: Number(match[1]), text: match[2] ?? "" }));
}

/**
 * The scripted model: legacy extraction answers (transparently decoded by the
 * worker) keyed by document theme, plus a per-community digest whose revision
 * and quoted markers expose a regeneration from the stored row.
 */
function mockLlm(): {
  client: CompilerLlmClient;
  calls: MockCall[];
  extractionCalls: () => MockCall[];
  communityCalls: () => MockCall[];
} {
  const calls: MockCall[] = [];
  const revisions = new Map<string, number>();

  const digestFor = (block: string, id: string): { id: string; title: string; summary: string } => {
    const revision = (revisions.get(id) ?? 0) + 1;
    revisions.set(id, revision);
    const markers = [...new Set([...block.matchAll(/marker-(?:museum|harbor)-\d+/g)].map((m) => m[0]))];
    const summary =
      `Digest ${id} revision ${revision}` +
      (markers.length > 0 ? ` covering ${markers.sort().join(", ")}.` : ".");
    return { id, title: `Cluster ${id}`, summary };
  };

  const client: CompilerLlmClient = {
    model: "mock-wave36-e12-v1",
    endpointLabel: "mock://wave36-e12",
    async completeJson(systemPrompt, userPrompt, maxTokens) {
      calls.push({ systemPrompt, userPrompt, maxTokens: maxTokens ?? 0 });

      if (systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT) {
        const ids = [...userPrompt.matchAll(/^community: (.+)$/gm)].map((match) =>
          String(match[1]).trim(),
        );
        const answers = ids.map((id) => {
          const start = userPrompt.indexOf(`community: ${id}`);
          const next =
            start === -1
              ? -1
              : userPrompt.indexOf("\ncommunity: ", start + 1);
          const block = start === -1 ? "" : userPrompt.slice(start, next === -1 ? undefined : next);
          return digestFor(block, id);
        });
        if (userPrompt.includes("Batched mode") || answers.length > 1) {
          return {
            json: { summaries: answers },
            usage: { inputTokens: 10, outputTokens: 5 },
          };
        }
        const only = answers[0];
        return {
          json: { title: only?.title ?? "Cluster", summary: only?.summary ?? "" },
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }

      // Extraction: one legacy payload for the whole pack. The two themes share
      // no entity name, so the detected communities stay disjoint.
      const chunks = fencedChunks(userPrompt);
      const museum = chunks
        .filter((chunk) => chunk.text.includes("Museum of Crypto Art"))
        .map((chunk) => chunk.index);
      const harbor = chunks
        .filter((chunk) => chunk.text.includes("Harbor Logistics Guild"))
        .map((chunk) => chunk.index);
      return {
        json: {
          entities: [
            ...(museum.length > 0
              ? [
                  { name: "Museum of Crypto Art", type: "Organization", chunks: museum },
                  { name: "Digital Art Network", type: "Organization", chunks: museum },
                ]
              : []),
            ...(harbor.length > 0
              ? [
                  { name: "Harbor Logistics Guild", type: "Organization", chunks: harbor },
                  { name: "Port Authority", type: "Organization", chunks: harbor },
                ]
              : []),
          ],
          relations: [
            ...(museum.length > 0
              ? [
                  {
                    source: "Museum of Crypto Art",
                    target: "Digital Art Network",
                    predicate: "MEMBER_OF",
                    chunks: museum,
                  },
                ]
              : []),
            ...(harbor.length > 0
              ? [
                  {
                    source: "Harbor Logistics Guild",
                    target: "Port Authority",
                    predicate: "MEMBER_OF",
                    chunks: harbor,
                  },
                ]
              : []),
          ],
          claims: [],
        },
        usage: { inputTokens: 30, outputTokens: 10 },
      };
    },
  };

  return {
    client,
    calls,
    extractionCalls: (): MockCall[] =>
      calls.filter((call) => call.systemPrompt.includes("You are the Cortex graph extractor")),
    communityCalls: (): MockCall[] =>
      calls.filter((call) => call.systemPrompt === COMMUNITY_SUMMARY_SYSTEM_PROMPT),
  };
}

async function recordDoc(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
  theme: "museum" | "harbor",
  index: number,
): Promise<string> {
  const body =
    theme === "museum"
      ? "the exhibition archive entry lists Museum of Crypto Art and Digital Art Network as the winter programme partners."
      : "the docking ledger entry lists Harbor Logistics Guild and Port Authority as the berth rotation partners.";
  const evidence = await engine.recordEvidence(
    {
      scopeId,
      content: `marker-${theme}-${index} ${body}`,
      sourceUri: `https://docs.example.com/w36-e12/${theme}-${index}.md`,
    },
    human,
  );
  return evidence.id;
}

async function seedTwoCommunities(
  engine: CortexEngine,
  human: PrincipalKeypair,
  scopeId: string,
): Promise<{ museum: string[]; harbor: string[] }> {
  const museum: string[] = [];
  const harbor: string[] = [];
  museum.push(await recordDoc(engine, human, scopeId, "museum", 0));
  museum.push(await recordDoc(engine, human, scopeId, "museum", 1));
  harbor.push(await recordDoc(engine, human, scopeId, "harbor", 0));
  harbor.push(await recordDoc(engine, human, scopeId, "harbor", 1));
  return { museum, harbor };
}

interface CommunityRow {
  community_id: string;
  title: string;
  summary: string;
  entity_names_json: string;
  evidence_ids_json: string;
  belief_id: string | null;
  updated_at: number;
}

function communityRows(engine: CortexEngine, scopeId: string): CommunityRow[] {
  return engine.db
    .prepare(
      `SELECT community_id, title, summary, entity_names_json, evidence_ids_json,
              belief_id, updated_at
       FROM community_summaries WHERE scope_id = ? ORDER BY community_id ASC`,
    )
    .all<CommunityRow>(scopeId);
}

function communityBeliefs(
  engine: CortexEngine,
  scopeId: string,
): Array<{ id: string; content: string; standing: string; metadata_json: string | null }> {
  return engine.db
    .prepare(
      `SELECT id, content, standing, metadata_json FROM beliefs
       WHERE scope_id = ? AND kind = 'community' ORDER BY id ASC`,
    )
    .all<{ id: string; content: string; standing: string; metadata_json: string | null }>(scopeId);
}

/** Split the stored rows by the theme their digest = the evidence they cite. */
function rowsByTheme(rows: readonly CommunityRow[]): {
  museum: CommunityRow | undefined;
  harbor: CommunityRow | undefined;
} {
  return {
    museum: rows.find((row) => row.summary.includes("marker-museum-")),
    harbor: rows.find((row) => row.summary.includes("marker-harbor-")),
  };
}

function worker(
  engine: CortexEngine,
  agent: PrincipalKeypair,
  llm: CompilerLlmClient,
  scopeId: string,
  extra: Partial<GraphEnrichmentOptions> = {},
): GraphEnrichmentWorker {
  return new GraphEnrichmentWorker({
    engine,
    signer: agent,
    llm,
    scopeId,
    concurrency: 1,
    minCommunitySize: 2,
    ...extra,
  });
}

function ontology(label: string): ScopeOntology {
  return {
    schemaVersion: ONTOLOGY_SCHEMA_VERSION,
    entityTypes: {
      Organization: { description: `A company or institution (${label}).` },
    },
    edgeTypes: {
      MEMBER_OF: { description: `Membership edge (${label}).` },
    },
    edgeTypeMap: [
      {
        sourceType: "Organization",
        targetType: "Organization",
        allowedPredicates: ["MEMBER_OF"],
      },
    ],
    allowOtherPredicates: false,
  };
}

/* ---------------------------------- 1. the fingerprint is pure and canonical */

describe("Wave 36 E-12 — community fingerprint", () => {
  test("is canonical, order-independent and sensitive to every input", () => {
    const base = {
      level: "community",
      memberEntityIds: ["ent_b", "ent_a"],
      supportingEvidence: [
        { id: "ev_2", contentSha256: "bbbb" },
        { id: "ev_1", contentSha256: "aaaa" },
      ],
      supportingBeliefs: [
        { id: "belief_2", payloadHash: "dddd" },
        { id: "belief_1", payloadHash: "cccc" },
      ],
      promptHash: "prompt",
    } as const;
    const fingerprint = communityFingerprint(base);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    // Duplicated, re-ordered inputs are the same identity.
    expect(
      communityFingerprint({
        ...base,
        memberEntityIds: ["ent_a", "ent_b", "ent_a"],
        supportingEvidence: [...base.supportingEvidence].reverse(),
        supportingBeliefs: [...base.supportingBeliefs].reverse(),
      }),
    ).toBe(fingerprint);
    // A changed member, chunk hash, belief payload or prompt is a new one.
    expect(communityFingerprint({ ...base, memberEntityIds: ["ent_a"] })).not.toBe(fingerprint);
    expect(
      communityFingerprint({
        ...base,
        supportingEvidence: [{ id: "ev_1", contentSha256: "aaaa" }],
      }),
    ).not.toBe(fingerprint);
    expect(
      communityFingerprint({
        ...base,
        supportingBeliefs: [{ id: "belief_1", payloadHash: "cccc" }],
      }),
    ).not.toBe(fingerprint);
    expect(communityFingerprint({ ...base, promptHash: "prompt-v2" })).not.toBe(fingerprint);
  });
});

/* ---------------------------------------- 2. positive control 1: zero-cost rerun */

describe("Wave 36 E-12 — zero-cost rerun", () => {
  test("a second full run with nothing changed spends zero calls and reuses every digest", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedTwoCommunities(engine, human, scopeId);
    const llm = mockLlm();

    const first = await worker(engine, agent, llm.client, scopeId).run();

    expect(first.communitiesSummarized).toBeGreaterThanOrEqual(2);
    expect(first.communitySummariesGenerated).toBe(first.communitiesSummarized);
    expect(first.communitySummariesReused).toBe(0);
    expect(first.phaseCalls?.communities).toBeGreaterThan(0);
    expect(llm.extractionCalls().length).toBeGreaterThan(0);
    expect(llm.communityCalls().length).toBeGreaterThan(0);

    // Every generated digest belief carries the stamped identity.
    const beliefs = communityBeliefs(engine, scopeId);
    expect(beliefs.length).toBeGreaterThanOrEqual(2);
    for (const belief of beliefs) {
      const metadata = JSON.parse(String(belief.metadata_json)) as Record<string, unknown>;
      expect(typeof metadata.communityId).toBe("string");
      expect(String(metadata.communityId)).toContain("community:");
      expect(String(metadata.communityFingerprint)).toMatch(/^[0-9a-f]{64}$/);
    }

    const rowsBefore = communityRows(engine, scopeId);
    const enrichedBefore = engine.db
      .prepare(
        `SELECT evidence_id, content_hash, status, prompt_hash FROM enrichment_state
         WHERE scope_id = ? ORDER BY evidence_id ASC`,
      )
      .all<Record<string, unknown>>(scopeId);
    expect(rowsBefore.length).toBeGreaterThanOrEqual(2);
    const callsAfterFirst = llm.calls.length;
    const extractionAfterFirst = llm.extractionCalls().length;
    const communitiesAfterFirst = llm.communityCalls().length;

    const second = await worker(engine, agent, llm.client, scopeId).run();

    // Zero calls of ANY kind: extraction, SG²RAG and communities are all cached.
    expect(llm.calls.length).toBe(callsAfterFirst);
    expect(llm.extractionCalls().length).toBe(extractionAfterFirst);
    expect(llm.communityCalls().length).toBe(communitiesAfterFirst);
    expect(second.processedChunks).toBe(0);
    expect(second.phaseCalls?.extract).toBe(0);
    expect(second.phaseCalls?.communities).toBe(0);
    expect(second.phaseCalls?.semanticGainLlm).toBe(0);
    expect(second.communitiesSummarized).toBe(0);
    expect(second.communitySummariesGenerated).toBe(0);
    // Every digest the first run generated was reused, not regenerated.
    expect(second.communitySummariesReused).toBe(first.communitySummariesGenerated);

    expect(communityRows(engine, scopeId)).toEqual(rowsBefore);
    expect(
      engine.db
        .prepare(
          `SELECT evidence_id, content_hash, status, prompt_hash FROM enrichment_state
           WHERE scope_id = ? ORDER BY evidence_id ASC`,
        )
        .all<Record<string, unknown>>(scopeId),
    ).toEqual(enrichedBefore);
  }, 30_000);
});

/* --------------------------- 3. positive control 2: surgical delta on addition */

describe("Wave 36 E-12 — surgical delta", () => {
  test("a new document in community A regenerates A and reuses community B at zero calls", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedTwoCommunities(engine, human, scopeId);
    const llm = mockLlm();

    const first = await worker(engine, agent, llm.client, scopeId).run();
    const before = rowsByTheme(communityRows(engine, scopeId));
    expect(before.museum).toBeDefined();
    expect(before.harbor).toBeDefined();
    expect(first.communitySummariesGenerated).toBeGreaterThanOrEqual(2);
    const harborBefore = before.harbor as CommunityRow;
    const communityCallsBefore = llm.communityCalls().length;
    const extractionBefore = llm.extractionCalls().length;

    // One incremental Museum document: only community A's evidence changes.
    const added = await recordDoc(engine, human, scopeId, "museum", 2);

    const delta = await worker(engine, agent, llm.client, scopeId).run();

    // Exactly the unchanged cluster is reused; exactly the touched one pays.
    expect(delta.communitySummariesReused).toBe(1);
    expect(delta.communitySummariesGenerated).toBe(1);
    const newCommunityCalls = llm.communityCalls().slice(communityCallsBefore);
    expect(newCommunityCalls).toHaveLength(1);
    expect(newCommunityCalls[0]?.userPrompt).toContain(String(before.museum?.community_id));
    expect(newCommunityCalls[0]?.userPrompt).not.toContain(String(before.harbor?.community_id));
    // Only the new chunk was extracted.
    expect(llm.extractionCalls().length - extractionBefore).toBe(1);

    const after = rowsByTheme(communityRows(engine, scopeId));
    // Community B is byte-identical: same prose, inputs, belief and timestamp.
    expect(after.harbor).toEqual(harborBefore);
    // Community A was regenerated from the wider evidence set.
    expect(after.museum?.summary).toContain("revision 2");
    expect(after.museum?.summary).toContain("marker-museum-2");
    expect(after.museum?.summary).toContain("marker-museum-0");
    expect(JSON.parse(String(after.museum?.evidence_ids_json)) as string[]).toContain(added);
    // The fingerprint of A moved; B's did not.
    const beliefs = communityBeliefs(engine, scopeId);
    const live = beliefs.filter((belief) => belief.standing !== "retracted" && belief.standing !== "superseded");
    const fingerprintsByContent = live.map((belief) => {
      const metadata = JSON.parse(String(belief.metadata_json)) as Record<string, unknown>;
      return { content: belief.content, fingerprint: String(metadata.communityFingerprint) };
    });
    expect(new Set(fingerprintsByContent.map((entry) => entry.fingerprint)).size).toBe(2);
  }, 30_000);
});

/* ------------------- 4. positive control 3: forget() cascade + clean rebuild */

describe("Wave 36 E-12 — forget() cascade", () => {
  test("forgetting a document in A retracts A, reuses B and never resurrects the token", async () => {
    const { engine, human, agent, scopeId } = setup();
    const ids = await seedTwoCommunities(engine, human, scopeId);
    const llm = mockLlm();

    const first = await worker(engine, agent, llm.client, scopeId).run();
    const before = rowsByTheme(communityRows(engine, scopeId));
    expect(before.museum).toBeDefined();
    expect(before.harbor).toBeDefined();
    expect(before.museum?.summary).toContain("marker-museum-1");
    const harborBefore = before.harbor as CommunityRow;
    const communityCallsBefore = llm.communityCalls().length;

    // Forget the Museum document that carries `marker-museum-1`. `forget()` also
    // scrubs its enrichment_state row and cascades the community belief.
    engine.forget(
      { scopeId, evidenceId: ids.museum[1]!, reason: "wave36-e12 forget cascade proof" },
      human,
    );
    expect(
      engine.db
        .prepare(`SELECT COUNT(*) AS n FROM enrichment_state WHERE evidence_id = ?`)
        .get<{ n: number }>(ids.museum[1]!)?.n,
    ).toBe(0);

    const delta = await worker(engine, agent, llm.client, scopeId).run();

    // Community B is untouched and reused at zero calls; A rebuilds from doc 0.
    expect(delta.communitySummariesReused).toBe(1);
    expect(delta.communitySummariesGenerated).toBe(1);
    const newCommunityCalls = llm.communityCalls().slice(communityCallsBefore);
    expect(newCommunityCalls).toHaveLength(1);
    // `forget()` re-partitions A (its hub label may change), but the call is A.
    expect(newCommunityCalls[0]?.userPrompt).toContain("Museum of Crypto Art");
    expect(newCommunityCalls[0]?.userPrompt).not.toContain("Harbor Logistics Guild");

    const after = rowsByTheme(communityRows(engine, scopeId));
    expect(after.harbor).toEqual(harborBefore);
    expect(after.museum).toBeDefined();
    // `forget()` re-partitions A (its id changes); the rebuild is a fresh digest
    // written from the surviving chunk only.
    expect(after.museum?.summary).toContain("marker-museum-0");
    expect(after.museum?.summary).not.toContain("marker-museum-1");
    expect(JSON.parse(String(after.museum?.evidence_ids_json)) as string[]).not.toContain(
      ids.museum[1]!,
    );
    // The orphaned pre-forget digest row is gone (not merely trimmed).
    expect(
      communityRows(engine, scopeId).some(
        (row) => row.community_id === before.museum?.community_id,
      ),
    ).toBe(false);

    // Zero forgotten tokens in any stored summary or live community belief.
    const allSummaries = communityRows(engine, scopeId).map((row) => row.summary).join("\n");
    const liveBeliefText = communityBeliefs(engine, scopeId)
      .filter((belief) => belief.standing !== "retracted" && belief.standing !== "superseded")
      .map((belief) => belief.content)
      .join("\n");
    expect(allSummaries).not.toContain("marker-museum-1");
    expect(liveBeliefText).not.toContain("marker-museum-1");

    // Re-running after the rebuild is a zero-call no-op again.
    const callsAfterDelta = llm.calls.length;
    const rerun = await worker(engine, agent, llm.client, scopeId).run();
    expect(llm.calls.length).toBe(callsAfterDelta);
    expect(rerun.communitySummariesReused).toBe(2);
    expect(rerun.communitySummariesGenerated).toBe(0);
  }, 30_000);
});

/* ---------------------------- 6. an edited document re-runs only its cluster */

describe("Wave 36 E-12 — edited document", () => {
  test("a supersede + re-record in community A reuses B and re-extracts one chunk", async () => {
    const { engine, human, agent, scopeId } = setup();
    const ids = await seedTwoCommunities(engine, human, scopeId);
    const llm = mockLlm();

    const first = await worker(engine, agent, llm.client, scopeId).run();
    const before = rowsByTheme(communityRows(engine, scopeId));
    expect(before.museum).toBeDefined();
    expect(before.harbor).toBeDefined();
    const harborBefore = before.harbor as CommunityRow;
    const communityCallsBefore = llm.communityCalls().length;
    const extractionBefore = llm.extractionCalls().length;

    // The edited file: the old chunk is retracted (no tombstone, an edit) and
    // the same source is re-recorded with new content, so the content hash — and
    // therefore the cluster fingerprint — changes for A only.
    engine.supersedeEvidence(
      { scopeId, evidenceId: ids.museum[1]!, reason: "wave36-e12 edit proof" },
      human,
    );
    const edited = await engine.recordEvidence(
      {
        scopeId,
        content:
          "marker-museum-9 the exhibition archive revision lists Museum of Crypto Art and Digital Art Network as the spring programme partners.",
        sourceUri: "https://docs.example.com/w36-e12/museum-1.md",
      },
      human,
    );

    const delta = await worker(engine, agent, llm.client, scopeId).run();

    expect(delta.communitySummariesReused).toBe(1);
    expect(delta.communitySummariesGenerated).toBe(1);
    // Only the edited chunk's content was extracted again.
    expect(llm.extractionCalls().length - extractionBefore).toBe(1);
    const newCommunityCalls = llm.communityCalls().slice(communityCallsBefore);
    expect(newCommunityCalls).toHaveLength(1);
    expect(newCommunityCalls[0]?.userPrompt).toContain("Museum of Crypto Art");
    expect(newCommunityCalls[0]?.userPrompt).toContain("marker-museum-9");
    expect(newCommunityCalls[0]?.userPrompt).not.toContain("marker-museum-1");
    expect(newCommunityCalls[0]?.userPrompt).not.toContain("Harbor Logistics Guild");

    const after = rowsByTheme(communityRows(engine, scopeId));
    expect(after.harbor).toEqual(harborBefore);
    expect(after.museum).toBeDefined();
    expect(after.museum?.summary).toContain("marker-museum-9");
    expect(after.museum?.summary).not.toContain("marker-museum-1");
    const cited = JSON.parse(String(after.museum?.evidence_ids_json)) as string[];
    expect(cited).toContain(edited.id);
    expect(cited).not.toContain(ids.museum[1]!);
  }, 30_000);
});

/* --------------------------- 5. prompt/ontology invalidation of the cache */

describe("Wave 36 E-12 — prompt-aware extraction cache", () => {
  test("recomputeOnOntologyChange re-opens exactly the chunks whose prompt changed", async () => {
    const { engine, human, agent, scopeId } = setup();
    await seedTwoCommunities(engine, human, scopeId);
    const llm = mockLlm();

    const first = await worker(engine, agent, llm.client, scopeId).run();
    expect(first.communitySummariesGenerated).toBeGreaterThanOrEqual(2);
    const extractionAfterFirst = llm.extractionCalls().length;

    // A new ontology WITHOUT the opt-in leaves the cache alone (pre-36 default).
    await worker(engine, agent, llm.client, scopeId, { ontology: ontology("alpha") }).run();
    expect(llm.extractionCalls().length).toBe(extractionAfterFirst);

    // The same ontology WITH the opt-in re-extracts the stored corpus once…
    const recompute = await worker(engine, agent, llm.client, scopeId, {
      ontology: ontology("alpha"),
      recomputeOnOntologyChange: true,
    }).run();
    expect(llm.extractionCalls().length).toBeGreaterThan(extractionAfterFirst);
    // …and the graph those chunks describe did not change, so every community
    // digest is still reused rather than re-summarized.
    expect(recompute.communitySummariesReused).toBe(first.communitySummariesGenerated);
    const callsAfterRecompute = llm.calls.length;

    // A second run under the same prompt is cached again: zero calls.
    const cached = await worker(engine, agent, llm.client, scopeId, {
      ontology: ontology("alpha"),
      recomputeOnOntologyChange: true,
    }).run();
    expect(llm.calls.length).toBe(callsAfterRecompute);
    expect(cached.communitySummariesReused).toBe(first.communitySummariesGenerated);

    // A *different* ontology is a new prompt: the chunks re-open exactly once.
    await worker(engine, agent, llm.client, scopeId, {
      ontology: ontology("beta"),
      recomputeOnOntologyChange: true,
    }).run();
    expect(llm.calls.length).toBeGreaterThan(callsAfterRecompute);
  }, 30_000);
});

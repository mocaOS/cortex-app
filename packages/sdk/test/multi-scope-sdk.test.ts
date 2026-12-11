/**
 * Multi-scope SDK support (`cortex/multi-scope@1`, Slice W2D).
 *
 * Both clients must follow the same read rules: an explicit concrete scope (or
 * a pinned client) stays strictly single-scope, `"*"` / an explicit list
 * searches that set, and an unpinned client with no scope parameters searches
 * every authorized scope. Writes stay strictly single-scope and reject `"*"`.
 *
 * The remote client runs against a recording mock `fetch`, so this suite proves
 * the exact wire encoding without depending on the daemon's W2A routes.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexError,
  CortexHttpClient,
  createLocalCortex,
  DEFAULT_PRIVATE_SCOPE_ID,
  type HttpFetch,
  type LocalCortexClient,
  type RecallItem,
  type RecallResponse,
} from "../src/index.ts";

const SCOPE_A = "scope:repo-a";
const SCOPE_B = "scope:repo-b";
const SCOPE_C = "scope:repo-c";
const ALL_SCOPES = [SCOPE_A, SCOPE_B, SCOPE_C];
/** Every scope in a fresh local store: the engine always seeds `scope:private`. */
const ALL_EXISTING_SCOPES = [DEFAULT_PRIVATE_SCOPE_ID, SCOPE_A, SCOPE_B, SCOPE_C];

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(overrides: Parameters<typeof createLocalCortex>[0] = {}): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    ...overrides,
  });
  clients.push(client);
  return client;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

async function createScopes(client: LocalCortexClient): Promise<void> {
  await client.createScope({ id: SCOPE_A, name: "Repo A", kind: "team" });
  await client.createScope({ id: SCOPE_B, name: "Repo B", kind: "team" });
  await client.createScope({ id: SCOPE_C, name: "Repo C", kind: "team" });
}

/** Seed one distinct document per scope; only A and B match "ledger invoice". */
async function seedRecall(client: LocalCortexClient): Promise<void> {
  await client.record({
    scopeId: SCOPE_A,
    content: "Aurora Alpha keeps the ledger batch in Frankfurt.",
    sourceUri: "repo://a/ledger.md",
  });
  await client.record({
    scopeId: SCOPE_B,
    content: "Borealis Beta issues the invoice ledger from Oslo.",
    sourceUri: "repo://b/invoice.md",
  });
  await client.record({
    scopeId: SCOPE_C,
    content: "Cinder Gamma runs payroll in Lima.",
    sourceUri: "repo://c/payroll.md",
  });
}

/** Seed three co-occurring documents per scope so `promoteAutoGraph` builds nodes. */
async function seedGraph(client: LocalCortexClient): Promise<void> {
  for (let index = 0; index < 3; index += 1) {
    await client.record({
      scopeId: SCOPE_A,
      content: `Aurora Alpha coordinates with Atlas Alpha on ledger batch ${index} in Frankfurt.`,
      sourceUri: `repo://a/graph-${index}.md`,
    });
    await client.record({
      scopeId: SCOPE_B,
      content: `Borealis Beta coordinates with Atlas Beta on invoice batch ${index} in Oslo.`,
      sourceUri: `repo://b/graph-${index}.md`,
    });
  }
}

function scopesOf(items: readonly RecallItem[]): string[] {
  return [...new Set(items.map((item) => item.scopeId))].sort();
}

const writeError = (error: unknown): CortexError => {
  expect(error).toBeInstanceOf(CortexError);
  const typed = error as CortexError;
  expect(typed.code).toBe("invalid_request");
  return typed;
};

// ---------------------------------------------------------------------------
// Embedded client
// ---------------------------------------------------------------------------

describe("LocalCortexClient — multi-scope reads", () => {
  test("an unpinned client recalls every scope and reports scopesQueried/scopeFacets", async () => {
    const client = newLocal();
    await createScopes(client);
    await seedRecall(client);

    const response = await client.recall({ query: "ledger invoice", k: 10 });
    expect(response.status).toBe("ok");
    expect(scopesOf(response.items)).toEqual([SCOPE_A, SCOPE_B]);
    expect(response.items.some((item) => item.scopeId === SCOPE_C)).toBe(false);
    expect(response.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
    expect(response.scopeFacets?.map((facet) => facet.scopeId).sort()).toEqual([
      SCOPE_A,
      SCOPE_B,
    ]);
    expect(response.stats.scopeId).toBe("*");
  });

  test("an explicit concrete scopeId stays strictly single-scope", async () => {
    const client = newLocal();
    await createScopes(client);
    await seedRecall(client);

    const response = await client.recall({
      scopeId: SCOPE_A,
      query: "ledger invoice",
      k: 10,
    });
    expect(response.status).toBe("ok");
    expect(response.items.length).toBeGreaterThan(0);
    expect(response.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
    expect(response.scopesQueried).toBeUndefined();
  });

  test("an explicit scopeIds list returns exactly those scopes and nothing from C", async () => {
    const client = newLocal();
    await createScopes(client);
    await seedRecall(client);

    const response = await client.recall({
      scopeIds: [SCOPE_A, SCOPE_B],
      query: "ledger invoice",
      k: 10,
    });
    expect(response.status).toBe("ok");
    expect(scopesOf(response.items)).toEqual([SCOPE_A, SCOPE_B]);
    expect(response.items.some((item) => item.scopeId === SCOPE_C)).toBe(false);
    expect(response.scopesQueried).toEqual([SCOPE_A, SCOPE_B]);
  });

  test('explicit scopeIds "*" and scopeId "*" search all scopes', async () => {
    const client = newLocal();
    await createScopes(client);
    await seedRecall(client);

    const byPlural = await client.recall({ scopeIds: "*", query: "payroll", k: 10 });
    expect(byPlural.items.some((item) => item.scopeId === SCOPE_C)).toBe(true);
    expect(byPlural.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);

    const bySingular = await client.recall({ scopeId: "*", query: "payroll", k: 10 });
    expect(bySingular.items.some((item) => item.scopeId === SCOPE_C)).toBe(true);
    expect(bySingular.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
  });

  test("a pinned client defaults reads to its scope and explicit scopeIds override the pin", async () => {
    const client = newLocal({ scopeId: SCOPE_A });
    await createScopes(client);
    await seedRecall(client);

    const pinned = await client.recall({ query: "ledger invoice", k: 10 });
    expect(pinned.status).toBe("ok");
    expect(pinned.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
    expect(pinned.scopesQueried).toBeUndefined();

    const overridden = await client.recall({
      scopeIds: "*",
      query: "ledger invoice",
      k: 10,
    });
    expect(overridden.items.some((item) => item.scopeId === SCOPE_B)).toBe(true);
    expect(overridden.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
  });

  test("listDocuments, graphCore, lookupEntity and searchCommunities read across scopes", async () => {
    const client = newLocal();
    await createScopes(client);
    await seedGraph(client);
    client.engine.promoteAutoGraph(SCOPE_A, { minCooccurrence: 2 });
    client.engine.promoteAutoGraph(SCOPE_B, { minCooccurrence: 2 });

    const documents = await client.listDocuments();
    expect(documents.scopeId).toBe("*");
    expect(documents.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
    expect(documents.total).toBe(6);
    expect([...new Set(documents.documents.map((document) => document.scopeId))].sort()).toEqual([
      SCOPE_A,
      SCOPE_B,
    ]);

    const subset = await client.listDocuments({ scopeIds: [SCOPE_A, SCOPE_B] });
    expect(subset.scopeId).toBe("*");
    expect(subset.scopesQueried).toEqual([SCOPE_A, SCOPE_B]);
    expect(subset.total).toBe(6);
    expect(subset.documents.every((document) => document.scopeId !== SCOPE_C)).toBe(true);

    const single = await client.listDocuments({ scope: SCOPE_A });
    expect(single.scopeId).toBe(SCOPE_A);
    expect(single.total).toBe(3);
    expect(single.scopesQueried).toBeUndefined();

    const core = await client.graphCore();
    expect(core.scopeId).toBe("*");
    expect(core.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
    expect([...new Set(core.nodes.map((node) => node.scopeId))].sort()).toEqual([
      SCOPE_A,
      SCOPE_B,
    ]);
    expect(Array.isArray(core.edges)).toBe(true);

    const pinnedCore = await client.graphCore({ scopeIds: [SCOPE_A] });
    expect(pinnedCore.scopeId).toBe("*");
    expect(pinnedCore.scopesQueried).toEqual([SCOPE_A]);
    expect(pinnedCore.nodes.every((node) => node.scopeId === SCOPE_A)).toBe(true);

    const lookup = await client.lookupEntity("Aurora Alpha");
    expect(lookup.scopeId).toBe("*");
    expect(lookup.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
    expect(lookup.matches.some((match) => match.scopeId === SCOPE_A)).toBe(true);

    const communities = await client.searchCommunities("Aurora");
    expect(communities.scopeId).toBe("*");
    expect(communities.scopesQueried?.slice().sort()).toEqual(ALL_EXISTING_SCOPES);
    expect(typeof communities.totalCommunities).toBe("number");
  });

  test("R1 invalid read combinations throw invalid_request", async () => {
    const client = newLocal();
    await createScopes(client);

    writeError(
      await caught(
        client.recall({ scopeId: SCOPE_A, scopeIds: [SCOPE_A], query: "ledger" }),
      ),
    );
    writeError(await caught(client.recall({ scopeIds: [], query: "ledger" })));
    writeError(await caught(client.recall({ scopeIds: [SCOPE_A, "*"], query: "ledger" })));
    writeError(
      await caught(
        client.listDocuments({ scope: SCOPE_A, scopeIds: [SCOPE_A] }),
      ),
    );
    writeError(await caught(client.listDocuments({ scopeIds: [] })));
    writeError(await caught(client.graphCore({ scopeIds: [SCOPE_A, "*"] })));
    writeError(
      await caught(client.lookupEntity("Aurora", { scope: SCOPE_A, scopeIds: [SCOPE_A] })),
    );
    writeError(await caught(client.searchCommunities("Aurora", { scopeIds: [] })));
  });

  test("writes reject scopeId '*' and default to scope:private on an unpinned client", async () => {
    const client = newLocal();
    await createScopes(client);

    const evidence = await client.record({ content: "Default writes stay single-scope." });
    expect(evidence.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    writeError(await caught(client.record({ scopeId: "*", content: "wildcard write" })));

    const privateDocuments = await client.listDocuments({ scope: DEFAULT_PRIVATE_SCOPE_ID });
    expect(privateDocuments.total).toBe(1);

    writeError(
      await caught(
        client.assert({
          scopeId: "*",
          kind: "fact",
          claimKey: "belief.wildcard",
          content: "wildcard belief",
          derivedFrom: [evidence.id],
        }),
      ),
    );
    const belief = await client.assert({
      kind: "fact",
      claimKey: "belief.single",
      content: "single-scope belief",
      derivedFrom: [evidence.id],
    });
    expect(belief.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    writeError(await caught(client.forget({ scopeId: "*", evidenceId: evidence.id, reason: "test" })));

    const watch = await client.createWatch({ query: "ledger" });
    expect(watch.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    writeError(await caught(client.createWatch({ scopeId: "*", query: "ledger" })));
  });

  test("a fresh one-scope store reports the multi-scope projection, matching HTTP", async () => {
    const client = newLocal();

    const documents = await client.listDocuments();
    expect(documents.scopeId).toBe("*");
    expect(documents.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);

    const core = await client.graphCore();
    expect(core.scopeId).toBe("*");
    expect(core.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);

    const lookup = await client.lookupEntity("Aurora Alpha");
    expect(lookup.scopeId).toBe("*");
    expect(lookup.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);

    const communities = await client.searchCommunities("Aurora");
    expect(communities.scopeId).toBe("*");
    expect(communities.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);
  });

  test("scopeIds entries are trimmed/deduplicated and blank entries are rejected", async () => {
    const client = newLocal();
    await createScopes(client);
    await seedRecall(client);

    const trimmed = await client.recall({
      scopeIds: [" scope:repo-a ", "scope:repo-a"],
      query: "ledger invoice",
      k: 10,
    });
    expect(trimmed.items.length).toBeGreaterThan(0);
    expect(trimmed.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);
    expect(trimmed.scopesQueried).toEqual([SCOPE_A]);

    writeError(await caught(client.recall({ scopeIds: ["   "], query: "ledger" })));
    writeError(await caught(client.listDocuments({ scopeIds: ["\t"] })));
    writeError(
      await caught(client.recall({ scopeIds: ["scope:repo-a", "  "], query: "ledger" })),
    );
  });

  test("local reads normalize bare scope aliases like the daemon", async () => {
    const client = newLocal();
    await createScopes(client);
    await client.record({ content: "The private alias note lives here." });
    await client.record({
      scopeId: SCOPE_A,
      content: "The repo alias note lives there.",
      sourceUri: "repo://a/alias.md",
    });

    const barePrivate = await client.recall({ scopeId: "private", query: "alias note", k: 10 });
    expect(barePrivate.items.length).toBeGreaterThan(0);
    expect(barePrivate.items.every((item) => item.scopeId === DEFAULT_PRIVATE_SCOPE_ID)).toBe(
      true,
    );
    expect(barePrivate.scopesQueried).toBeUndefined();

    const barePrivateDocuments = await client.listDocuments({ scope: "private" });
    expect(barePrivateDocuments.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(barePrivateDocuments.total).toBe(1);

    const bareRepo = await client.recall({ scopeId: "repo-a", query: "alias note", k: 10 });
    expect(bareRepo.items.length).toBeGreaterThan(0);
    expect(bareRepo.items.every((item) => item.scopeId === SCOPE_A)).toBe(true);

    const prefixedPrivate = await client.recall({
      scopeIds: ["private"],
      query: "alias note",
      k: 10,
    });
    expect(prefixedPrivate.scopesQueried).toEqual([DEFAULT_PRIVATE_SCOPE_ID]);
    expect(
      prefixedPrivate.items.every((item) => item.scopeId === DEFAULT_PRIVATE_SCOPE_ID),
    ).toBe(true);
  });

  test("CortexProfile stays strictly pinned to its own scope", async () => {
    const client = newLocal();
    await createScopes(client);
    await client.record({
      scopeId: SCOPE_A,
      content: "Aurora Alpha holds the ledger secret in scope A.",
      sourceUri: "repo://a/secret.md",
    });

    const profile = client.profile("pinned");
    await profile.remember("Borealis Beta keeps the invoice secret in the profile scope.");

    const recall = await profile.recall("secret", { k: 10 });
    expect(recall.items.length).toBeGreaterThan(0);
    expect(recall.items.every((item) => item.scopeId === profile.scopeId)).toBe(true);
    expect(recall.items.some((item) => item.scopeId === SCOPE_A)).toBe(false);

    const list = await profile.list();
    expect(list.scopeId).toBe(profile.scopeId);
    expect(list.total).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Remote client — a recording mock, no daemon dependency
// ---------------------------------------------------------------------------

interface RecordedCall {
  method: string;
  url: URL;
  body: Record<string, unknown> | undefined;
}

const RECALL_FIXTURES: ReadonlyArray<{ scopeId: string; id: string; content: string }> = [
  { scopeId: SCOPE_A, id: "ev_a", content: "Aurora Alpha keeps the ledger batch in Frankfurt." },
  { scopeId: SCOPE_B, id: "ev_b", content: "Borealis Beta issues the invoice ledger from Oslo." },
  { scopeId: SCOPE_C, id: "ev_c", content: "Cinder Gamma runs payroll in Lima." },
];

function recallItem(scopeId: string, id: string, content: string): RecallItem {
  return {
    id,
    type: "evidence",
    scopeId,
    score: 1,
    content,
    instruction: false,
    contentHash: `hash_${id}`,
    integrity: "untrusted_external",
    recordedAt: 1_700_000_000_000,
  };
}

function recallResponse(query: string, scopes: readonly string[]): RecallResponse {
  const items = RECALL_FIXTURES.filter((fixture) => scopes.includes(fixture.scopeId)).map(
    (fixture) => recallItem(fixture.scopeId, fixture.id, fixture.content),
  );
  const facets = [...new Set(items.map((item) => item.scopeId))].map((scopeId) => ({
    scopeId,
    count: items.filter((item) => item.scopeId === scopeId).length,
  }));
  return {
    status: items.length > 0 ? "ok" : "nothing_known",
    items,
    watchDeltas: [],
    fencedContext: "",
    instruction: false,
    scopesQueried: [...scopes],
    scopeFacets: facets,
    stats: {
      scopeId: "*",
      query,
      k: 8,
      fts: { candidates: items.length, bestScore: items.length > 0 ? 1 : 0 },
      vector: { candidates: 0, bestScore: 0 },
      ppr: { candidates: 0, bestScore: 0 },
      fusedCandidates: items.length,
      returned: items.length,
      abstained: items.length === 0,
      elapsedMs: 1,
      scopesQueried: [...scopes],
    },
  };
}

function scopesFromBody(call: RecordedCall): string[] {
  const rawScopeIds = call.body?.scopeIds;
  if (Array.isArray(rawScopeIds)) {
    return rawScopeIds.filter((value): value is string => typeof value === "string");
  }
  if (rawScopeIds === "*") return ALL_SCOPES;
  const rawScope = call.body?.scope;
  if (typeof rawScope === "string") {
    return rawScope === "*" ? ALL_SCOPES : [rawScope];
  }
  return ALL_SCOPES;
}

function scopesFromQuery(url: URL): string[] {
  const plural = url.searchParams.get("scopes");
  if (plural !== null) return plural.split(",").filter((value) => value.length > 0);
  const singular = url.searchParams.get("scope");
  if (singular !== null) return singular === "*" ? ALL_SCOPES : [singular];
  return ALL_SCOPES;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createRecordingFetch(): { fetch: HttpFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: HttpFetch = async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined;
    const call: RecordedCall = { method, url, body };
    calls.push(call);

    switch (`${method} ${url.pathname}`) {
      case "POST /v1/recall":
        return json(recallResponse(String(body?.query ?? ""), scopesFromBody(call)));
      case "POST /v1/record":
        return json({
          evidence: {
            id: `ev_${String(body?.scope)}`,
            scopeId: body?.scope,
            content: body?.content,
            sourceUri: body?.source_uri,
            recordedAt: 1_700_000_000_000,
          },
        });
      case "POST /v1/assert":
        return json({
          belief: {
            id: "bel_1",
            scopeId: body?.scope,
            claimKey: body?.claim_key,
            content: body?.content,
          },
        });
      case "POST /v1/forget":
        return json({
          forget: {
            scopeId: body?.scope,
            tombstoneIds: [],
            retractedEvidenceIds: [],
            retractedBeliefIds: [],
            survivingIndependentIds: [],
            rebuildWorkOrderIds: [],
          },
        });
      case "POST /v1/watch":
        return json({ watch: { id: "w_1", scopeId: body?.scope, query: body?.query } });
      case "POST /v1/work":
        return json({ workOrder: { id: "wo_1", scopeId: body?.scope, status: "open" } });
      case "POST /v1/scopes":
        return json({ scope: { id: body?.id, name: body?.name, kind: body?.kind } });
      case "GET /v1/documents": {
        const scopes = scopesFromQuery(url);
        return json({
          scopeId: scopes.length === 1 ? scopes[0] : "*",
          scopesQueried: scopes,
          total: scopes.length,
          offset: 0,
          limit: 50,
          documents: scopes.map((scopeId) => ({
            sourceUri: `repo://${scopeId.slice("scope:".length)}/doc.md`,
            filename: "doc.md",
            title: `doc in ${scopeId}`,
            sourceType: "upload",
            format: "md",
            chunkCount: 1,
            embeddedChunks: 0,
            enrichedChunks: 0,
            skippedLowSignalChunks: 0,
            enrichmentStatus: "basic",
            totalBytes: 10,
            recordedAt: 1_700_000_000_000,
            scopeId,
          })),
        });
      }
      case "GET /v1/graph/core": {
        const scopes = scopesFromQuery(url);
        return json({
          scopeId: scopes.length === 1 ? scopes[0] : "*",
          scopesQueried: scopes,
          connectedOnly: url.searchParams.get("connectedOnly") === "true",
          limit: Number(url.searchParams.get("limit") ?? 120),
          nodes: scopes.map((scopeId) => ({
            id: `entity:${scopeId}`,
            scopeId,
            name: scopeId,
            normalizedName: scopeId,
            degree: 1,
            docFreq: 1,
          })),
          edges: [],
          stats: {
            documents: scopes.length,
            evidence: scopes.length,
            beliefs: 0,
            entities: scopes.length,
            relations: 0,
            connectedEntities: scopes.length,
          },
        });
      }
      case "GET /v1/graph/entity": {
        const scopes = scopesFromQuery(url);
        return json({
          scopeId: scopes.length === 1 ? scopes[0] : "*",
          scopesQueried: scopes,
          query: url.searchParams.get("q") ?? "",
          matches: scopes.map((scopeId) => ({
            id: `entity:${scopeId}`,
            scopeId,
            name: "Aurora Alpha",
            normalizedName: "aurora alpha",
            relationCount: 1,
            docFreq: 1,
            aliases: [],
          })),
        });
      }
      case "GET /v1/graph/communities/search": {
        const scopes = scopesFromQuery(url);
        return json({
          scopeId: scopes.length === 1 ? scopes[0] : "*",
          scopesQueried: scopes,
          query: url.searchParams.get("q") ?? "",
          totalCommunities: scopes.length,
          matches: scopes.map((scopeId) => ({
            id: `community:${scopeId}`,
            scopeId,
            label: `community in ${scopeId}`,
            score: 1,
            size: 1,
          })),
        });
      }
      default:
        return json({ error: `unhandled ${method} ${url.pathname}` }, 404);
    }
  };
  return { fetch: fetchImpl, calls };
}

function newHttp(
  options: { scopeId?: string } = {},
): { client: CortexHttpClient; calls: RecordedCall[] } {
  const { fetch, calls } = createRecordingFetch();
  const client = new CortexHttpClient({
    baseUrl: "http://cortex.test",
    fetch,
    maxRetries: 0,
    ...(options.scopeId !== undefined ? { scopeId: options.scopeId } : {}),
  });
  return { client, calls };
}

const lastCall = (calls: readonly RecordedCall[], path: string): RecordedCall => {
  const matching = calls.filter((call) => call.url.pathname === path);
  const call = matching[matching.length - 1];
  if (!call) throw new Error(`no call to ${path}`);
  return call;
};

describe("CortexHttpClient — multi-scope reads", () => {
  test("an unpinned client omits scope on every read and receives the full scope", async () => {
    const { client, calls } = newHttp();

    const recall = await client.recall({ query: "ledger invoice", k: 10 });
    const recallCall = lastCall(calls, "/v1/recall");
    expect(recallCall.body?.scope).toBeUndefined();
    expect(recallCall.body?.scopeIds).toBeUndefined();
    expect(scopesOf(recall.items)).toEqual([SCOPE_A, SCOPE_B, SCOPE_C]);

    await client.listDocuments();
    const documentCall = lastCall(calls, "/v1/documents");
    expect(documentCall.url.searchParams.get("scope")).toBeNull();
    expect(documentCall.url.searchParams.get("scopes")).toBeNull();

    await client.graphCore();
    const coreCall = lastCall(calls, "/v1/graph/core");
    expect(coreCall.url.searchParams.get("scope")).toBeNull();
    expect(coreCall.url.searchParams.get("scopes")).toBeNull();

    await client.lookupEntity("Aurora Alpha");
    const entityCall = lastCall(calls, "/v1/graph/entity");
    expect(entityCall.url.searchParams.get("scope")).toBeNull();
    expect(entityCall.url.searchParams.get("scopes")).toBeNull();

    await client.searchCommunities("Aurora");
    const communityCall = lastCall(calls, "/v1/graph/communities/search");
    expect(communityCall.url.searchParams.get("scope")).toBeNull();
    expect(communityCall.url.searchParams.get("scopes")).toBeNull();
  });

  test("an explicit concrete scope stays strictly single-scope", async () => {
    const { client, calls } = newHttp();

    const recall = await client.recall({ scopeId: SCOPE_A, query: "ledger invoice", k: 10 });
    const recallCall = lastCall(calls, "/v1/recall");
    expect(recallCall.body?.scope).toBe(SCOPE_A);
    expect(recallCall.body?.scopeIds).toBeUndefined();
    expect(scopesOf(recall.items)).toEqual([SCOPE_A]);

    await client.listDocuments({ scope: SCOPE_A });
    expect(lastCall(calls, "/v1/documents").url.searchParams.get("scope")).toBe(SCOPE_A);

    await client.graphCore({ scope: SCOPE_A });
    expect(lastCall(calls, "/v1/graph/core").url.searchParams.get("scope")).toBe(SCOPE_A);

    await client.lookupEntity("Aurora Alpha", { scope: SCOPE_A });
    expect(lastCall(calls, "/v1/graph/entity").url.searchParams.get("scope")).toBe(SCOPE_A);

    await client.searchCommunities("Aurora", { scope: SCOPE_A });
    expect(lastCall(calls, "/v1/graph/communities/search").url.searchParams.get("scope")).toBe(
      SCOPE_A,
    );
  });

  test("an explicit scopeIds list sends scopeIds and ?scopes=a,b, never C", async () => {
    const { client, calls } = newHttp();

    const recall = await client.recall({
      scopeIds: [SCOPE_A, SCOPE_B],
      query: "ledger invoice",
      k: 10,
    });
    const recallCall = lastCall(calls, "/v1/recall");
    expect(recallCall.body?.scopeIds).toEqual([SCOPE_A, SCOPE_B]);
    expect(recallCall.body?.scope).toBeUndefined();
    expect(scopesOf(recall.items)).toEqual([SCOPE_A, SCOPE_B]);
    expect(recall.items.some((item) => item.scopeId === SCOPE_C)).toBe(false);

    await client.listDocuments({ scopeIds: [SCOPE_A, SCOPE_B] });
    const documentCall = lastCall(calls, "/v1/documents");
    expect(documentCall.url.searchParams.get("scopes")).toBe(`${SCOPE_A},${SCOPE_B}`);
    expect(documentCall.url.searchParams.get("scope")).toBeNull();

    await client.graphCore({ scopeIds: [SCOPE_A, SCOPE_B] });
    expect(lastCall(calls, "/v1/graph/core").url.searchParams.get("scopes")).toBe(
      `${SCOPE_A},${SCOPE_B}`,
    );

    await client.lookupEntity("Aurora Alpha", { scopeIds: [SCOPE_A, SCOPE_B] });
    expect(lastCall(calls, "/v1/graph/entity").url.searchParams.get("scopes")).toBe(
      `${SCOPE_A},${SCOPE_B}`,
    );

    await client.searchCommunities("Aurora", { scopeIds: [SCOPE_A, SCOPE_B] });
    expect(lastCall(calls, "/v1/graph/communities/search").url.searchParams.get("scopes")).toBe(
      `${SCOPE_A},${SCOPE_B}`,
    );
  });

  test('explicit scopeIds "*" and scopeId "*" encode a wildcard read', async () => {
    const { client, calls } = newHttp();

    const byPlural = await client.recall({ scopeIds: "*", query: "ledger invoice", k: 10 });
    const pluralCall = lastCall(calls, "/v1/recall");
    expect(pluralCall.body?.scopeIds).toBe("*");
    expect(pluralCall.body?.scope).toBeUndefined();
    expect(byPlural.items.some((item) => item.scopeId === SCOPE_C)).toBe(true);

    await client.recall({ scopeId: "*", query: "ledger invoice", k: 10 });
    const singularCall = lastCall(calls, "/v1/recall");
    expect(singularCall.body?.scope).toBe("*");
    expect(singularCall.body?.scopeIds).toBeUndefined();

    await client.listDocuments({ scopeIds: "*" });
    expect(lastCall(calls, "/v1/documents").url.searchParams.get("scope")).toBe("*");
    expect(lastCall(calls, "/v1/documents").url.searchParams.get("scopes")).toBeNull();

    await client.graphCore({ scope: "*" });
    expect(lastCall(calls, "/v1/graph/core").url.searchParams.get("scope")).toBe("*");

    await client.lookupEntity("Aurora Alpha", { scopeIds: "*" });
    expect(lastCall(calls, "/v1/graph/entity").url.searchParams.get("scope")).toBe("*");

    await client.searchCommunities("Aurora", { scope: "*" });
    expect(lastCall(calls, "/v1/graph/communities/search").url.searchParams.get("scope")).toBe("*");
  });

  test("a pinned client defaults reads to its scope and scopeIds override the pin", async () => {
    const { client, calls } = newHttp({ scopeId: SCOPE_A });

    const recall = await client.recall({ query: "ledger invoice", k: 10 });
    const pinnedCall = lastCall(calls, "/v1/recall");
    expect(pinnedCall.body?.scope).toBe(SCOPE_A);
    expect(pinnedCall.body?.scopeIds).toBeUndefined();
    expect(scopesOf(recall.items)).toEqual([SCOPE_A]);

    await client.listDocuments();
    expect(lastCall(calls, "/v1/documents").url.searchParams.get("scope")).toBe(SCOPE_A);

    await client.graphCore();
    expect(lastCall(calls, "/v1/graph/core").url.searchParams.get("scope")).toBe(SCOPE_A);

    const overridden = await client.recall({ scopeIds: "*", query: "ledger invoice", k: 10 });
    const overrideCall = lastCall(calls, "/v1/recall");
    expect(overrideCall.body?.scopeIds).toBe("*");
    expect(overrideCall.body?.scope).toBeUndefined();
    expect(overridden.items.some((item) => item.scopeId === SCOPE_B)).toBe(true);

    await client.listDocuments({ scopeIds: [SCOPE_A, SCOPE_B] });
    expect(lastCall(calls, "/v1/documents").url.searchParams.get("scopes")).toBe(
      `${SCOPE_A},${SCOPE_B}`,
    );
  });

  test("R1 invalid read combinations throw invalid_request before any request", async () => {
    const { client, calls } = newHttp();

    const before = calls.length;
    writeError(
      await caught(
        client.recall({ scopeId: SCOPE_A, scopeIds: [SCOPE_A], query: "ledger" }),
      ),
    );
    writeError(await caught(client.recall({ scopeIds: [], query: "ledger" })));
    writeError(await caught(client.recall({ scopeIds: [SCOPE_A, "*"], query: "ledger" })));
    writeError(
      await caught(client.listDocuments({ scope: SCOPE_A, scopeIds: [SCOPE_A] })),
    );
    writeError(await caught(client.listDocuments({ scopeIds: [] })));
    writeError(await caught(client.graphCore({ scopeIds: [SCOPE_A, "*"] })));
    writeError(
      await caught(client.lookupEntity("Aurora", { scope: SCOPE_A, scopeIds: [SCOPE_A] })),
    );
    writeError(await caught(client.searchCommunities("Aurora", { scopeIds: [] })));
    expect(calls.length).toBe(before);
  });

  test("writes reject scopeId '*' and default to scope:private on an unpinned client", async () => {
    const { client, calls } = newHttp();

    const evidence = await client.record({ content: "Default writes stay single-scope." });
    expect(lastCall(calls, "/v1/record").body?.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(evidence.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    const before = calls.length;
    writeError(await caught(client.record({ scopeId: "*", content: "wildcard write" })));
    writeError(
      await caught(
        client.assert({
          scopeId: "*",
          kind: "fact",
          claimKey: "belief.wildcard",
          content: "wildcard belief",
          derivedFrom: [evidence.id],
        }),
      ),
    );
    writeError(await caught(client.forget({ scopeId: "*", evidenceId: evidence.id, reason: "test" })));
    writeError(await caught(client.createWatch({ scopeId: "*", query: "ledger" })));
    expect(calls.length).toBe(before);

    await client.assert({
      kind: "fact",
      claimKey: "belief.single",
      content: "single-scope belief",
      derivedFrom: [evidence.id],
    });
    expect(lastCall(calls, "/v1/assert").body?.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    await client.forget({ evidenceId: evidence.id, reason: "cleanup" });
    expect(lastCall(calls, "/v1/forget").body?.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);

    const watch = await client.createWatch({ query: "ledger" });
    expect(lastCall(calls, "/v1/watch").body?.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(watch.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
  });

  test("a pinned client writes to its pinned scope by default", async () => {
    const { client, calls } = newHttp({ scopeId: SCOPE_A });
    await client.record({ content: "Pinned write." });
    expect(lastCall(calls, "/v1/record").body?.scope).toBe(SCOPE_A);
  });

  test("listDocuments fallback labels an omitted scopeId as '*' for wildcard reads", async () => {
    const fetchImpl: HttpFetch = async () =>
      json({ total: 0, offset: 0, limit: 50, documents: [] });
    const client = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      maxRetries: 0,
    });

    expect((await client.listDocuments()).scopeId).toBe("*");
    expect((await client.listDocuments({ scope: SCOPE_A })).scopeId).toBe(SCOPE_A);
    expect((await client.listDocuments({ scopeIds: [SCOPE_A, SCOPE_B] })).scopeId).toBe("*");

    const pinned = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      scopeId: SCOPE_B,
      fetch: fetchImpl,
      maxRetries: 0,
    });
    expect((await pinned.listDocuments()).scopeId).toBe(SCOPE_B);
  });

  test("CortexProfile stays strictly pinned to its own scope over HTTP", async () => {
    const { client, calls } = newHttp();
    const profile = client.profile("remote-project");
    expect(profile.scopeId).toBe("scope:profile:remote-project");

    await profile.recall("remote topic");
    const recallCall = lastCall(calls, "/v1/recall");
    expect(recallCall.body?.scope).toBe(profile.scopeId);
    expect(recallCall.body?.scopeIds).toBeUndefined();

    await profile.list();
    const documentCall = lastCall(calls, "/v1/documents");
    expect(documentCall.url.searchParams.get("scope")).toBe(profile.scopeId);
    expect(documentCall.url.searchParams.get("scopes")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// R5 — every write entry point stays strictly single-scope
// ---------------------------------------------------------------------------

describe("R5 — writes stay strictly single-scope", () => {
  test("every LocalCortexClient write entry point rejects scope '*'", async () => {
    const client = newLocal();
    await createScopes(client);

    const writes: Array<[string, () => Promise<unknown>]> = [
      ["record", () => client.record({ scopeId: "*", content: "wildcard" })],
      [
        "assert",
        () =>
          client.assert({
            scopeId: "*",
            kind: "fact",
            claimKey: "wildcard.claim",
            content: "wildcard",
            derivedFrom: ["ev_missing"],
          }),
      ],
      ["forget", () => client.forget({ scopeId: "*", reason: "wildcard" })],
      ["deleteDocument", () => client.deleteDocument("upload://x.md", { scope: "*" })],
      ["createWatch", () => client.createWatch({ scopeId: "*", query: "wildcard" })],
      [
        "createWorkOrder",
        () => client.createWorkOrder({ scopeId: "*", kind: "review", operation: {} }),
      ],
      [
        "createIntent",
        () =>
          client.createIntent({
            scopeId: "*",
            subject: "wildcard",
            content: "wildcard",
            ttlMs: 1_000,
          }),
      ],
      [
        "createHandoff",
        () =>
          client.createHandoff({
            scopeId: "*",
            toPrincipal: "agent:on-call",
            beliefIds: [],
          }),
      ],
      ["reembedScope", () => client.reembedScope({ scopeId: "*" })],
      ["pruneExpired", () => client.pruneExpired({ scopeId: "*", dryRun: true })],
      [
        "createPage",
        () =>
          client.createPage({
            scopeId: "*",
            slug: "wildcard",
            title: "Wildcard",
            sections: [],
          }),
      ],
      ["patchPage", () => client.patchPage("wildcard", { scopeId: "*", ops: [] })],
      [
        "resolveConflict",
        () =>
          client.resolveConflict({
            scopeId: "*",
            claimKey: "wildcard.claim",
            action: "retract_both",
            reason: "wildcard",
          }),
      ],
      ["updateScope", () => client.updateScope("*", { name: "Wildcard" })],
      ["rebuild", () => client.rebuild("*")],
    ];

    for (const [operation, run] of writes) {
      const error = await caught(run());
      writeError(error);
      expect((error as Error).message).toContain(`${operation}()`);
    }
  });

  test("every CortexHttpClient write entry point rejects scope '*' before any request", async () => {
    const { client, calls } = newHttp();
    const before = calls.length;

    const writes: Array<[string, () => Promise<unknown>]> = [
      ["record", () => client.record({ scopeId: "*", content: "wildcard" })],
      [
        "assert",
        () =>
          client.assert({
            scopeId: "*",
            kind: "fact",
            claimKey: "wildcard.claim",
            content: "wildcard",
            derivedFrom: ["ev_missing"],
          }),
      ],
      ["forget", () => client.forget({ scopeId: "*", reason: "wildcard" })],
      ["deleteDocument", () => client.deleteDocument("upload://x.md", { scope: "*" })],
      ["createWatch", () => client.createWatch({ scopeId: "*", query: "wildcard" })],
      [
        "createWorkOrder",
        () => client.createWorkOrder({ scopeId: "*", kind: "review", operation: {} }),
      ],
      ["enrichScope", () => client.enrichScope({ scopeId: "*" })],
      ["reembedScope", () => client.reembedScope({ scopeId: "*" })],
      ["pruneExpired", () => client.pruneExpired({ scopeId: "*", dryRun: true })],
      [
        "createPage",
        () =>
          client.createPage({
            scopeId: "*",
            slug: "wildcard",
            title: "Wildcard",
            sections: [],
          }),
      ],
      ["patchPage", () => client.patchPage("wildcard", { scopeId: "*", ops: [] })],
      [
        "resolveConflict",
        () =>
          client.resolveConflict({
            scopeId: "*",
            claimKey: "wildcard.claim",
            action: "retract_both",
            reason: "wildcard",
          }),
      ],
      [
        "createWebhook",
        () =>
          client.createWebhook({
            scopeId: "*",
            url: "https://example.test/cortex-hook",
          }),
      ],
      [
        "connectGithubSource",
        () =>
          client.connectGithubSource({
            scopeId: "*",
            repoUrl: "https://github.com/acme/wildcard",
          }),
      ],
      [
        "connectGitSource",
        () =>
          client.connectGitSource({
            scopeId: "*",
            repoUrl: "https://github.com/acme/wildcard",
          }),
      ],
      [
        "connectConnectorSource",
        () =>
          client.connectConnectorSource({
            scopeId: "*",
            pluginId: "wildcard",
            name: "wildcard",
            config: {},
          }),
      ],
      ["abortEnrich", () => client.abortEnrich({ scopeId: "*" })],
      ["abortReembed", () => client.abortReembed({ scopeId: "*" })],
    ];

    for (const [operation, run] of writes) {
      const error = await caught(run());
      writeError(error);
      expect((error as Error).message).toContain(`${operation}()`);
    }
    expect(calls.length).toBe(before);
  });
});

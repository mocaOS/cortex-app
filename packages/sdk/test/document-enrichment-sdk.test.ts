/**
 * SDK parity for the Tier D document/enrichment surface.
 *
 * The remote client must forward the targeted-enrichment selector verbatim
 * (`sourceUri` is one filename, never a comma list) and must never promote a
 * single page of documents into a scope-wide `graphComplete: true` claim.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  type HttpFetch,
  type ScopeDocumentSummary,
} from "../src/index.ts";

const SCOPE = "scope:enrichment-sdk";

interface Call {
  method: string;
  path: string;
  body: Record<string, unknown> | undefined;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function remote(respond: (call: Call) => Response): {
  client: CortexHttpClient;
  calls: Call[];
} {
  const calls: Call[] = [];
  const fetchImpl: HttpFetch = async (input, init) => {
    const url = new URL(input);
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : undefined;
    const call: Call = { method: (init?.method ?? "GET").toUpperCase(), path: url.pathname, body };
    calls.push(call);
    return respond(call);
  };
  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test",
    scopeId: SCOPE,
    fetch: fetchImpl,
    maxRetries: 0,
  });
  return { client, calls };
}

const enrichStarted = (call: Call): Response =>
  jsonResponse(
    {
      success: true,
      jobId: "enrich_1",
      scopeId: SCOPE,
      status: "running",
      ...(call.body?.sourceUris ? { sourceUris: call.body.sourceUris } : {}),
    },
    202,
  );

describe("CortexHttpClient.enrichScope targeted sources", () => {
  test("forwards a single sourceUri verbatim, commas and all", async () => {
    const { client, calls } = remote(enrichStarted);
    const job = await client.enrichScope({ sourceUri: "upload://notes, part 2.md" });

    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.path).toBe("/v1/enrich");
    // One filename, not `["upload://notes", "part 2.md"]`.
    expect(call.body).toEqual({
      scopeId: SCOPE,
      sourceUri: "upload://notes, part 2.md",
    });
    expect(job.jobId).toBe("enrich_1");
    expect(job.sourceUris).toBeUndefined();
  });

  test("forwards a sourceUris array as an array", async () => {
    const { client, calls } = remote(enrichStarted);
    const job = await client.enrichScope({
      sourceUris: ["upload://a.md", "upload://b.md"],
    });

    const call = calls[0]!;
    expect(call.body).toEqual({
      scopeId: SCOPE,
      sourceUris: ["upload://a.md", "upload://b.md"],
    });
    expect(job.sourceUris).toEqual(["upload://a.md", "upload://b.md"]);
  });
});

function pageDocument(
  overrides: Partial<ScopeDocumentSummary> & Pick<ScopeDocumentSummary, "sourceUri">,
): ScopeDocumentSummary {
  return {
    filename: overrides.sourceUri.split("/").pop() ?? overrides.sourceUri,
    title: overrides.sourceUri,
    sourceType: "upload",
    format: "md",
    chunkCount: 1,
    totalBytes: 10,
    recordedAt: 1_700_000_000_000,
    embeddedChunks: 0,
    enrichedChunks: 0,
    skippedLowSignalChunks: 0,
    enrichmentStatus: "basic",
    ...overrides,
  };
}

describe("CortexHttpClient.listDocuments coverage fallback", () => {
  test("a fully enriched page never claims graphComplete", async () => {
    const documents = [
      pageDocument({
        sourceUri: "upload://done/one.md",
        chunkCount: 2,
        enrichedChunks: 2,
        enrichmentStatus: "tier_d",
      }),
      pageDocument({
        sourceUri: "upload://done/two.md",
        chunkCount: 1,
        enrichedChunks: 1,
        enrichmentStatus: "tier_d",
      }),
    ];
    // An older daemon: no scope-wide `coverage` block at all.
    const { client } = remote(() =>
      jsonResponse({ scopeId: SCOPE, total: 2, offset: 0, limit: 50, documents }),
    );

    const result = await client.listDocuments();
    expect(result.coverage.totalDocuments).toBe(2);
    expect(result.coverage.tierDDocuments).toBe(2);
    expect(result.coverage.enrichedChunks).toBe(3);
    expect(result.coverage.unenrichedChunks).toBe(0);
    // Scope-wide truth is unknowable from one page, so the fallback stays honest.
    expect(result.coverage.graphComplete).toBe(false);
  });

  test("a paginated page still reports graphComplete false", async () => {
    const documents = [pageDocument({ sourceUri: "upload://paged/one.md" })];
    const { client, calls } = remote(() =>
      jsonResponse({ scopeId: SCOPE, total: 40, offset: 20, limit: 1, documents }),
    );

    const result = await client.listDocuments({ offset: 20, limit: 1 });
    expect(calls[0]!.path).toBe("/v1/documents");
    expect(result.total).toBe(40);
    expect(result.coverage.totalDocuments).toBe(1);
    expect(result.coverage.unenrichedDocuments).toBe(1);
    expect(result.coverage.graphComplete).toBe(false);
  });
});

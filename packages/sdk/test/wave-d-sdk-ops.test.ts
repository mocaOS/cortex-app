/**
 * Source-lifecycle and operator-surface parity for both SDK clients.
 *
 * The remote half records every request a mocked `fetch` receives, so the
 * exact JSON body / query string is asserted end-to-end: recall source filters,
 * sync and async `POST /v1/forget/by-source`, job status/abort, archive and
 * unarchive, the `POST /v1/enrich` dry-run/batching envelope and `GET /v1/stats`.
 *
 * The embedded half runs a real in-memory `CortexEngine`, so archive hides a
 * row from recall while it stays a citation anchor, unarchive restores it,
 * source-prefix forget retracts the whole prefix, and the counters are summed
 * from real rows rather than stubbed.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexError,
  CortexHttpClient,
  createLocalCortex,
  type ForgetBySourceJobResult,
  type ForgetBySourceResult,
  type HttpFetch,
  type LocalCortexClient,
} from "../src/index.ts";

const SCOPE = "scope:d5b";
const DEFAULT_SCOPE = "scope:private";

interface RecordedCall {
  method: string;
  url: URL;
  body: unknown;
  headers: Record<string, string>;
}

type JsonPayload = Record<string, unknown>;

function recordingFetch(
  answer: (call: { method: string; url: URL; body: unknown }) => { status?: number; payload: unknown },
): { fetchImpl: HttpFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined;
    calls.push({
      method,
      url,
      body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const result = answer({ method, url, body });
    return {
      ok: (result.status ?? 200) < 400,
      status: result.status ?? 200,
      text: async () => JSON.stringify(result.payload),
    } as Response;
  }) as HttpFetch;
  return { fetchImpl, calls };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

/** The 200 answer of `POST /v1/forget/by-source`. */
const FORGET_SYNC: ForgetBySourceResult = {
  scopeId: SCOPE,
  sourcePrefix: "upload://notes/",
  matched: 3,
  retracted: 3,
  failed: 0,
  evidenceIds: ["ev_1", "ev_2", "ev_3"],
};

/** The 202 answer of `POST /v1/forget/by-source { async: true }`. */
const FORGET_JOB: ForgetBySourceJobResult = {
  success: true,
  jobId: "fjob_1",
  scopeId: SCOPE,
  sourcePrefix: "upload://notes/",
  status: "running",
  matched: 120,
  processed: 40,
  retracted: 40,
  failed: 0,
  evidenceIds: [],
  startedAt: 1_700_000_000_000,
};

function httpClient(answer: (call: {
  method: string;
  url: URL;
  body: unknown;
}) => { status?: number; payload: unknown }): { client: CortexHttpClient; calls: RecordedCall[] } {
  const { fetchImpl, calls } = recordingFetch(answer);
  const client = new CortexHttpClient({
    baseUrl: "http://daemon.test",
    apiKey: "cortex_rw_d5b",
    scopeId: SCOPE,
    fetch: fetchImpl,
    maxRetries: 0,
    timeoutMs: 5_000,
  });
  return { client, calls };
}

const clients: LocalCortexClient[] = [];

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
});

function newLocal(options: Parameters<typeof createLocalCortex>[0] = {}): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    principalId: "agent:d5b-sdk",
    ...options,
  });
  clients.push(client);
  return client;
}

// ---------------------------------------------------------------------------
// Remote: recall source filters
// ---------------------------------------------------------------------------

describe("CortexHttpClient.recall — source filters", () => {
  test("forwards sourcePrefix and include/exclude lists in the JSON body", async () => {
    const { client, calls } = httpClient(() => ({
      payload: { status: "ok", items: [], watchDeltas: [], fencedContext: "", stats: {} },
    }));

    await client.recall({
      query: "deploy cadence",
      sourcePrefix: "upload://notes/",
      includeSourcePrefixes: ["upload://notes/weekly/"],
      excludeSourcePrefixes: ["upload://notes/drafts/"],
    });

    const body = calls[0]?.body as JsonPayload;
    expect(body["sourcePrefix"]).toBe("upload://notes/");
    expect(body["includeSourcePrefixes"]).toEqual(["upload://notes/weekly/"]);
    expect(body["excludeSourcePrefixes"]).toEqual(["upload://notes/drafts/"]);
    expect(body["query"]).toBe("deploy cadence");
  });

  test("a recall that names no filter sends exactly the old body", async () => {
    const { client, calls } = httpClient(() => ({
      payload: { status: "ok", items: [], watchDeltas: [], fencedContext: "", stats: {} },
    }));

    await client.recall({ query: "deploy cadence" });

    const body = calls[0]?.body as JsonPayload;
    expect(body["sourcePrefix"]).toBeUndefined();
    expect(body["includeSourcePrefixes"]).toBeUndefined();
    expect(body["excludeSourcePrefixes"]).toBeUndefined();
    expect(body).toEqual({ query: "deploy cadence", scope: SCOPE });
  });
});

// ---------------------------------------------------------------------------
// Remote: forget by source, sync and async
// ---------------------------------------------------------------------------

describe("CortexHttpClient.forgetBySource — sync and async", () => {
  test("sync call posts the concrete prefix and returns the sync result", async () => {
    const { client, calls } = httpClient((call) =>
      call.url.pathname === "/v1/forget/by-source"
        ? { payload: FORGET_SYNC }
        : { status: 404, payload: {} },
    );

    const result = await client.forgetBySource({
      sourcePrefix: " upload://notes/ ",
      reason: "bucket retired",
      limit: 500,
      cryptoShred: true,
    });

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/forget/by-source");
    expect(call.body).toEqual({
      scope: SCOPE,
      sourcePrefix: "upload://notes/",
      reason: "bucket retired",
      limit: 500,
      cryptoShred: true,
    });
    expect(result).toEqual(FORGET_SYNC);
  });

  test("async call sends async: true and returns the job payload", async () => {
    const { client, calls } = httpClient(() => ({ status: 202, payload: FORGET_JOB }));

    const result = (await client.forgetBySource({
      sourcePrefix: "upload://notes/",
      async: true,
    })) as ForgetBySourceJobResult;

    expect((calls[0]?.body as JsonPayload)["async"]).toBe(true);
    expect(result.jobId).toBe("fjob_1");
    expect(result.status).toBe("running");
    expect(result.retracted).toBe(40);
  });

  test("rejects a wildcard prefix and a scope array before any request", async () => {
    const { client, calls } = httpClient(() => ({ payload: FORGET_SYNC }));

    const wildcard = await caught(client.forgetBySource({ sourcePrefix: "*" }));
    expect(wildcard).toBeInstanceOf(CortexError);
    expect((wildcard as CortexError).code).toBe("invalid_request");

    const arrayScope = await caught(
      client.forgetBySource({
        sourcePrefix: "upload://notes/",
        scopeId: ["scope:a"] as unknown as string,
      }),
    );
    expect(arrayScope).toBeInstanceOf(CortexError);
    expect((arrayScope as CortexError).code).toBe("invalid_request");

    const empty = await caught(client.forgetBySource({ sourcePrefix: "   " }));
    expect((empty as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  test("forgetStatus and forgetAbort target the named job and the scope", async () => {
    const { client, calls } = httpClient((call) => {
      if (call.url.pathname === "/v1/forget/status") {
        return { payload: { success: true, job: { ...FORGET_JOB, status: "running" } } };
      }
      return { payload: { success: true, aborted: true, status: "cancelled", jobId: "fjob_1" } };
    });

    const status = await client.forgetStatus({ jobId: "fjob_1" });
    expect(status.job?.jobId).toBe("fjob_1");

    const abort = await client.forgetAbort({ jobId: "fjob_1", scopeId: SCOPE });
    expect(abort.aborted).toBe(true);
    expect(abort.status).toBe("cancelled");

    const statusCall = calls[0] as RecordedCall;
    expect(statusCall.method).toBe("GET");
    expect(statusCall.url.pathname).toBe("/v1/forget/status");
    expect(statusCall.url.searchParams.get("jobId")).toBe("fjob_1");
    expect(statusCall.url.searchParams.get("scope")).toBeNull();

    const abortCall = calls[1] as RecordedCall;
    expect(abortCall.method).toBe("POST");
    expect(abortCall.url.pathname).toBe("/v1/forget/abort");
    expect(abortCall.body).toEqual({ jobId: "fjob_1", scope: SCOPE });
  });

  test("forgetStatus without a jobId reports the newest job of the write scope", async () => {
    const { client, calls } = httpClient(() => ({ payload: { success: true } }));

    await client.forgetStatus();
    await client.forgetAbort();

    expect(calls[0]?.url.searchParams.get("scope")).toBe(SCOPE);
    expect(calls[0]?.url.searchParams.get("jobId")).toBeNull();
    expect(calls[1]?.body).toEqual({ scope: SCOPE });
  });
});

// ---------------------------------------------------------------------------
// Remote: archive / unarchive
// ---------------------------------------------------------------------------

describe("CortexHttpClient.archive / unarchive", () => {
  const ARCHIVE = { scopeId: SCOPE, archived: 1, evidenceIds: ["ev_1"], auditHash: "a".repeat(64) };
  const UNARCHIVE = {
    scopeId: SCOPE,
    restored: 1,
    evidenceIds: ["ev_1"],
    skippedTombstoned: [],
    auditHash: "b".repeat(64),
  };

  test("archive(evidenceId) posts the single-row route", async () => {
    const { client, calls } = httpClient((call) =>
      call.url.pathname === "/v1/archive" ? { payload: ARCHIVE } : { status: 404, payload: {} },
    );

    const result = await client.archive({ evidenceId: "ev_1", reason: "superseded" });
    expect(result.archived).toBe(1);

    const call = calls[0] as RecordedCall;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/v1/archive");
    expect(call.body).toEqual({ scope: SCOPE, evidenceId: "ev_1", reason: "superseded" });
  });

  test("archive(sourcePrefix) delegates to the by-source route", async () => {
    const { client, calls } = httpClient(() => ({ payload: ARCHIVE }));

    await client.archive({ sourcePrefix: "upload://notes/", limit: 100 });
    expect((calls[0] as RecordedCall).url.pathname).toBe("/v1/archive/by-source");
    expect(calls[0]?.body).toEqual({
      scope: SCOPE,
      sourcePrefix: "upload://notes/",
      limit: 100,
    });
  });

  test("archiveBySource posts the concrete prefix and never fans out", async () => {
    const { client, calls } = httpClient(() => ({ payload: ARCHIVE }));

    await client.archiveBySource({ sourcePrefix: "gitlab://org/repo-a", reason: "quiet" });
    expect((calls[0] as RecordedCall).url.pathname).toBe("/v1/archive/by-source");
    expect(calls[0]?.body).toEqual({
      scope: SCOPE,
      sourcePrefix: "gitlab://org/repo-a",
      reason: "quiet",
    });

    const wildcard = await caught(client.archiveBySource({ sourcePrefix: "*" }));
    expect((wildcard as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(1);
  });

  test("archive requires exactly one target and rejects wildcard/array scopes", async () => {
    const { client, calls } = httpClient(() => ({ payload: ARCHIVE }));

    const none = await caught(client.archive());
    expect((none as CortexError).code).toBe("archive.no_target");

    const both = await caught(client.archive({ evidenceId: "ev_1", sourcePrefix: "upload://notes/" }));
    expect((both as CortexError).code).toBe("invalid_request");

    const arrayScope = await caught(
      client.archive({ evidenceId: "ev_1", scopeId: ["scope:a"] as unknown as string }),
    );
    expect((arrayScope as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(0);
  });

  test("unarchive routes one row or a prefix and validates the target", async () => {
    const { client, calls } = httpClient(() => ({ payload: UNARCHIVE }));

    const one = await client.unarchive({ evidenceId: "ev_1" });
    expect(one.restored).toBe(1);
    expect((calls[0] as RecordedCall).url.pathname).toBe("/v1/unarchive");
    expect(calls[0]?.body).toEqual({ scope: SCOPE, evidenceId: "ev_1" });

    await client.unarchive({ sourcePrefix: "upload://notes/", limit: 50 });
    expect(calls[1]?.body).toEqual({
      scope: SCOPE,
      sourcePrefix: "upload://notes/",
      limit: 50,
    });

    const none = await caught(client.unarchive());
    expect((none as CortexError).code).toBe("archive.no_target");
    const wildcard = await caught(client.unarchive({ sourcePrefix: "*" }));
    expect((wildcard as CortexError).code).toBe("invalid_request");
    expect(calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// Remote: enrich dry run, batching knobs and stats
// ---------------------------------------------------------------------------

describe("CortexHttpClient.enrich / enrichPlan / stats", () => {
  test("the default enrich body is unchanged", async () => {
    const { client, calls } = httpClient(() => ({
      status: 202,
      payload: { success: true, jobId: "job_1", scopeId: SCOPE, status: "running" },
    }));

    await client.enrich();
    expect(calls[0]?.body).toEqual({ scopeId: SCOPE });
  });

  test("dryRun and every batching knob are forwarded", async () => {
    const { client, calls } = httpClient(() => ({
      status: 202,
      payload: { success: true, jobId: "job_plan", scopeId: SCOPE, status: "running", dryRun: true },
    }));

    const result = await client.enrichPlan({
      dryRun: false,
      chunksPerCall: 8,
      maxBatchChars: 24_000,
      maxCrossDocPackChars: 60_000,
      longDocumentTriggerChars: 120_000,
      packWindowedDocs: true,
      includeSourcePrefixes: ["gitlab://org/repo-a"],
      excludeSourcePrefixes: ["gitlab://org/repo-secret"],
      maxChunks: 500,
      force: true,
    });

    expect(result.dryRun).toBe(true);
    expect(calls[0]?.body).toEqual({
      scopeId: SCOPE,
      chunksPerCall: 8,
      maxChunks: 500,
      dryRun: true,
      maxBatchChars: 24_000,
      maxCrossDocPackChars: 60_000,
      longDocumentTriggerChars: 120_000,
      packWindowedDocs: true,
      includeSourcePrefixes: ["gitlab://org/repo-a"],
      excludeSourcePrefixes: ["gitlab://org/repo-secret"],
      force: true,
    });
  });

  test("enrichScope remains the same wire call", async () => {
    const { client, calls } = httpClient(() => ({
      status: 202,
      payload: { success: true, jobId: "job_1", scopeId: SCOPE, status: "running" },
    }));

    await client.enrichScope({ concurrency: 4, retireAutoScaffolding: true });
    expect(calls[0]?.body).toEqual({
      scopeId: SCOPE,
      concurrency: 4,
      retireAutoScaffolding: true,
    });
  });

  test("stats reads one scope, an explicit list and the wildcard", async () => {
    const { client, calls } = httpClient(() => ({
      payload: {
        success: true,
        scopeId: SCOPE,
        scopesQueried: [SCOPE],
        counts: { evidence: 3, beliefs: 1, entities: 2 },
      },
    }));

    await client.stats();
    await client.stats({ scopeIds: ["scope:a", "scope:b"] });
    await client.stats({ scopeIds: "*" });

    const [single, multi, wildcard] = calls as [RecordedCall, RecordedCall, RecordedCall];
    expect(single.url.pathname).toBe("/v1/stats");
    expect(single.url.searchParams.get("scope")).toBe(SCOPE);
    expect(multi.url.searchParams.get("scopes")).toBe("scope:a,scope:b");
    expect(multi.url.searchParams.get("scope")).toBeNull();
    expect(wildcard.url.searchParams.get("scope")).toBe("*");
  });
});

// ---------------------------------------------------------------------------
// Embedded: real engine, same operations
// ---------------------------------------------------------------------------

describe("LocalCortexClient — source filters, archive, forget and stats", () => {
  test("recall narrows to a prefix and never leaks excluded content through the fence", async () => {
    const client = newLocal({ scopeId: SCOPE });
    await client.createScope({ id: SCOPE, name: "D5B", kind: "team" });
    await client.record({
      scopeId: SCOPE,
      content: "Repo A ledger reconciles in Frankfurt.",
      sourceUri: "gitlab://org/repo-a/README.md",
    });
    await client.record({
      scopeId: SCOPE,
      content: "Repo AB ledger reconciles in Oslo.",
      sourceUri: "gitlab://org/repo-ab/README.md",
    });
    await client.record({
      scopeId: SCOPE,
      content: "Upload ledger reconciles in Lima.",
      sourceUri: "upload://notes/ledger.md",
    });

    const narrowed = await client.recall({
      query: "ledger reconcile",
      sourcePrefix: "gitlab://org/repo-a",
    });
    expect(narrowed.items.length).toBeGreaterThan(0);
    expect(narrowed.items.every((item) => item.sourceUri?.startsWith("gitlab://org/repo-a"))).toBe(
      true,
    );
    expect(narrowed.fencedContext).toContain("Frankfurt");
    expect(narrowed.fencedContext).not.toContain("Oslo");
    expect(narrowed.fencedContext).not.toContain("Lima");

    const excluded = await client.recall({
      query: "ledger reconcile",
      excludeSourcePrefixes: ["upload://"],
    });
    expect(excluded.items.some((item) => item.sourceUri === "upload://notes/ledger.md")).toBe(false);
    expect(excluded.fencedContext).not.toContain("Lima");

    const nothing = await client.recall({
      query: "ledger reconcile",
      includeSourcePrefixes: ["s3://nowhere/"],
    });
    expect(nothing.items).toEqual([]);
    expect(nothing.status).toBe("nothing_known");
    expect(nothing.abstentionReason).toBe("source_filter");
    expect(nothing.fencedContext).not.toContain("Frankfurt");
    expect(nothing.stats.returned).toBe(0);
  });

  test("archive hides a row from recall and documents, then unarchive restores it", async () => {
    const client = newLocal({ scopeId: SCOPE });
    await client.createScope({ id: SCOPE, name: "D5B", kind: "team" });
    const evidence = await client.record({
      scopeId: SCOPE,
      content: "Quarterly ledger closes on Friday.",
      sourceUri: "upload://d5b/ledger.md",
    });

    const before = await client.recall({ query: "quarterly ledger" });
    expect(before.items.some((item) => item.id === evidence.id)).toBe(true);
    expect((await client.listDocuments({ scope: SCOPE })).documents).toHaveLength(1);

    const archived = await client.archive({ evidenceId: evidence.id });
    expect(archived.archived).toBe(1);
    expect(archived.evidenceIds).toEqual([evidence.id]);

    const hidden = await client.recall({ query: "quarterly ledger" });
    expect(hidden.items.some((item) => item.id === evidence.id)).toBe(false);
    expect((await client.listDocuments({ scope: SCOPE })).documents).toHaveLength(0);
    const parked = await client.stats();
    expect(parked.counts.archivedEvidence).toBe(1);

    const restored = await client.unarchive({ evidenceId: evidence.id });
    expect(restored.restored).toBe(1);
    const back = await client.recall({ query: "quarterly ledger" });
    expect(back.items.some((item) => item.id === evidence.id)).toBe(true);
    expect((await client.stats()).counts.archivedEvidence).toBe(0);
  });

  test("archiveBySource parks exactly the named prefix and rejects '*'", async () => {
    const client = newLocal({ scopeId: SCOPE });
    await client.createScope({ id: SCOPE, name: "D5B", kind: "team" });
    await client.record({
      scopeId: SCOPE,
      content: "Aurora batch ledger one.",
      sourceUri: "upload://d5b/a.md",
    });
    await client.record({
      scopeId: SCOPE,
      content: "Aurora batch ledger two.",
      sourceUri: "upload://d5b/b.md",
    });
    await client.record({
      scopeId: SCOPE,
      content: "Aurora batch ledger three.",
      sourceUri: "upload://other/c.md",
    });

    const result = await client.archiveBySource({ sourcePrefix: "upload://d5b/" });
    expect(result.archived).toBe(2);

    const stats = await client.stats();
    expect(stats.counts.archivedEvidence).toBe(2);
    expect(stats.counts.evidence).toBe(1);

    const wildcard = await caught(client.archiveBySource({ sourcePrefix: "*" }));
    expect((wildcard as CortexError).code).toBe("invalid_request");
    const arrayScope = await caught(
      client.archiveBySource({
        sourcePrefix: "upload://other/",
        scopeId: ["scope:a"] as unknown as string,
      }),
    );
    expect((arrayScope as CortexError).code).toBe("invalid_request");
  });

  test("forgetBySource retracts the whole prefix and rejects '*' or a scope array", async () => {
    const client = newLocal({ scopeId: SCOPE });
    await client.createScope({ id: SCOPE, name: "D5B", kind: "team" });
    await client.record({
      scopeId: SCOPE,
      content: "Retire the beta ledger note.",
      sourceUri: "upload://retire/beta.md",
    });
    await client.record({
      scopeId: SCOPE,
      content: "Keep the gamma ledger note.",
      sourceUri: "upload://keep/gamma.md",
    });

    const result = (await client.forgetBySource({
      sourcePrefix: "upload://retire/",
      reason: "bucket retired",
    })) as ForgetBySourceResult;
    expect(result.matched).toBe(1);
    expect(result.retracted).toBe(1);

    const after = await client.recall({ query: "ledger note" });
    expect(after.items.some((item) => item.sourceUri === "upload://retire/beta.md")).toBe(false);
    expect(after.items.some((item) => item.sourceUri === "upload://keep/gamma.md")).toBe(true);

    const wildcard = await caught(client.forgetBySource({ sourcePrefix: "*" }));
    expect((wildcard as CortexError).code).toBe("invalid_request");
    const arrayScope = await caught(
      client.forgetBySource({
        sourcePrefix: "upload://keep/",
        scopeId: ["scope:a"] as unknown as string,
      }),
    );
    expect((arrayScope as CortexError).code).toBe("invalid_request");
  });

  test("stats sums every authorized scope on a wildcard read and names the scopes", async () => {
    const client = newLocal();
    await client.createScope({ id: SCOPE, name: "D5B", kind: "team" });
    await client.record({ scopeId: DEFAULT_SCOPE, content: "Private ledger row." });
    await client.record({ scopeId: SCOPE, content: "Team ledger row." });

    const single = await client.stats({ scopeId: SCOPE });
    expect(single.scopeId).toBe(SCOPE);
    expect(single.scopesQueried).toEqual([SCOPE]);
    expect(single.counts.evidence).toBe(1);

    const all = await client.stats();
    expect(all.scopeId).toBe("*");
    expect([...all.scopesQueried].sort()).toEqual([DEFAULT_SCOPE, SCOPE].sort());
    expect(all.counts.evidence).toBe(2);

    const subset = await client.stats({ scopeIds: [SCOPE] });
    expect(subset.scopeId).toBe("*");
    expect(subset.scopesQueried).toEqual([SCOPE]);

    const missing = await caught(client.stats({ scopeId: "scope:missing" }));
    expect((missing as CortexError).code).toBe("scope.not_found");
  });
});

/**
 * Wave 46 — TS SDK unified jobs client (`listJobs`, `getJob`).
 *
 * The remote client must forward the exact query string for
 * `GET /v1/jobs` (`kind`, `status`, `scopeId`, `limit`, `offset`), decode the
 * unified job view (including live/durable flags) without leaking unknown
 * fields away, path-encode `GET /v1/jobs/:id`, and surface non-2xx answers as
 * `CortexHttpError`. Everything runs against an injected fetch; no network.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  CortexHttpError,
  type DaemonJobView,
  type HttpFetch,
  type ListJobsResponse,
} from "../src/index.ts";

interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
}

function recordingFetch(
  answer: (call: RecordedCall) => { status?: number; payload: unknown },
): { fetchImpl: HttpFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = String(init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(
      (init?.headers ?? {}) as Record<string, string>,
    )) {
      headers[key.toLowerCase()] = value;
    }
    const call: RecordedCall = { method, url, headers };
    calls.push(call);
    const result = answer(call);
    return {
      ok: (result.status ?? 200) < 400,
      status: result.status ?? 200,
      text: async () => JSON.stringify(result.payload),
    } as Response;
  }) as HttpFetch;
  return { fetchImpl, calls };
}

function newClient(fetchImpl: HttpFetch): CortexHttpClient {
  return new CortexHttpClient({
    baseUrl: "http://cortex.test",
    apiKey: "test-key",
    fetch: fetchImpl,
    maxRetries: 0,
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

const JOB_VIEW = {
  jobId: "job-a-2",
  scopeId: "scope:jobs-a",
  kind: "enrich",
  status: "failed",
  lastStatus: "failed",
  phase: "extract",
  progress: { totalChunks: 4, processedChunks: 2 },
  result: null,
  error: "provider exploded",
  createdAt: 2_000,
  startedAt: 2_100,
  heartbeatAt: 2_200,
  finishedAt: 2_300,
  durable: true,
  live: false,
};

const LIST_PAYLOAD = {
  success: true,
  jobs: [JOB_VIEW],
  total: 3,
  limit: 1,
  offset: 1,
  hasMore: true,
};

describe("CortexHttpClient.listJobs", () => {
  test("calls GET /v1/jobs with no query by default and decodes the page", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: LIST_PAYLOAD }));
    const client = newClient(fetchImpl);

    const result = await client.listJobs();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url.pathname).toBe("/v1/jobs");
    expect(calls[0]!.url.search).toBe("");
    expect(calls[0]!.headers["x-api-key"]).toBe("test-key");
    expect(result).toEqual(LIST_PAYLOAD as ListJobsResponse);
    const job = result.jobs[0] as DaemonJobView;
    expect(job.jobId).toBe("job-a-2");
    expect(job.live).toBe(false);
    expect(job.durable).toBe(true);
    expect(job.progress).toEqual({ totalChunks: 4, processedChunks: 2 });
    expect(job.error).toBe("provider exploded");
  });

  test("forwards kind, status, scopeId, limit and offset verbatim", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({ payload: LIST_PAYLOAD }));
    const client = newClient(fetchImpl);

    await client.listJobs({
      kind: "enrich",
      status: "failed",
      scopeId: "scope:jobs-a",
      limit: 1,
      offset: 1,
    });

    const url = calls[0]!.url;
    expect(url.pathname).toBe("/v1/jobs");
    expect(url.searchParams.get("kind")).toBe("enrich");
    expect(url.searchParams.get("status")).toBe("failed");
    expect(url.searchParams.get("scopeId")).toBe("scope:jobs-a");
    expect(url.searchParams.get("limit")).toBe("1");
    expect(url.searchParams.get("offset")).toBe("1");
  });

  test("tolerates a payload with missing pagination metadata", async () => {
    const { fetchImpl } = recordingFetch(() => ({
      payload: { success: true, jobs: [JOB_VIEW] },
    }));
    const client = newClient(fetchImpl);

    const result = await client.listJobs({ limit: 5, offset: 2 });
    expect(result.jobs).toHaveLength(1);
    expect(result.total).toBe(1);
    expect(result.limit).toBe(5);
    expect(result.offset).toBe(2);
    expect(result.hasMore).toBe(false);
  });
});

describe("CortexHttpClient.getJob", () => {
  test("calls GET /v1/jobs/:id, path-encoding the id, and returns the job", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: { success: true, job: { ...JOB_VIEW, live: true } },
    }));
    const client = newClient(fetchImpl);

    const result = await client.getJob("job/with space");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("GET");
    expect(calls[0]!.url.pathname).toBe("/v1/jobs/job%2Fwith%20space");
    expect(result.success).toBe(true);
    expect(result.job.jobId).toBe("job-a-2");
    expect(result.job.live).toBe(true);
    expect(result.job.status).toBe("failed");
  });

  test("rejects an empty job id before sending a request", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      payload: { success: true, job: JOB_VIEW },
    }));
    const client = newClient(fetchImpl);

    const error = await caught(client.getJob("   "));
    expect(calls).toHaveLength(0);
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("invalid_request");
  });

  test("surfaces a 404 as a non-retryable CortexHttpError", async () => {
    const { fetchImpl, calls } = recordingFetch(() => ({
      status: 404,
      payload: { success: false, code: "not_found", error: "unknown job job_missing" },
    }));
    const client = newClient(fetchImpl);

    const error = await caught(client.getJob("job_missing"));
    expect(calls).toHaveLength(1);
    expect(error).toBeInstanceOf(CortexHttpError);
    const httpError = error as CortexHttpError;
    expect(httpError.status).toBe(404);
    expect(httpError.retryable).toBe(false);
  });

  test("rejects a response without a job object", async () => {
    const { fetchImpl } = recordingFetch(() => ({ payload: { success: true } }));
    const client = newClient(fetchImpl);

    const error = await caught(client.getJob("job_1"));
    expect(error).toBeInstanceOf(Error);
    expect((error as { code?: string }).code).toBe("invalid_response");
  });
});

/**
 * Spec 28 SDK transport controls — caller abort vs timeout and retry behavior.
 *
 * These tests pin the public CortexHttpClient.recall request path against a
 * deterministic fetch stub: already-aborted signals never call fetch, caller
 * abort during a stalled body rejects promptly with `aborted` and no retry,
 * caller abort during retry backoff rejects with `aborted` before a second
 * request, and a short overall timeout with a stalled body rejects with a
 * non-retryable `timeout` (never `aborted`).
 */
import { describe, expect, test } from "bun:test";

import {
  CortexHttpClient,
  CortexHttpError,
  type HttpFetch,
} from "../src/index.ts";

const SCOPE = "scope:live102-abort";
const QUERY = "abort controls";

function stalledResponse(initial = '{"partial":'): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(initial));
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("condition was not reached before test deadline");
    }
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function expectCode(error: unknown, code: string): CortexHttpError {
  expect(error).toBeInstanceOf(Error);
  expect(error).toBeInstanceOf(CortexHttpError);
  const httpError = error as CortexHttpError;
  expect(httpError.code).toBe(code);
  return httpError;
}

describe("live102 SDK abort controls", () => {
  test("already-aborted caller signal rejects before fetch", async () => {
    const controller = new AbortController();
    controller.abort();
    let fetchCalls = 0;
    const fetchImpl: HttpFetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ success: true, status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new CortexHttpClient({
      baseUrl: "http://cortex-abort.test",
      apiKey: "abort-key",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      timeoutMs: 1_000,
    });

    const error = await caught(
      client.recall({
        scopeId: SCOPE,
        query: QUERY,
        k: 5,
        maxTokens: 1000,
        signal: controller.signal,
      }),
    );
    const httpError = expectCode(error, "aborted");
    expect(httpError.retryable).toBe(false);
    expect(fetchCalls).toBe(0);
  });

  test("caller abort while response body is stalled rejects promptly with aborted and no retry", async () => {
    const controller = new AbortController();
    let fetchCalls = 0;
    const fetchImpl: HttpFetch = async () => {
      fetchCalls += 1;
      return stalledResponse();
    };
    const client = new CortexHttpClient({
      baseUrl: "http://cortex-abort.test",
      apiKey: "abort-key",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1_000,
      timeoutMs: 5_000,
    });

    const started = Date.now();
    const pending = client.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 1000,
      signal: controller.signal,
    });
    await waitFor(() => fetchCalls === 1);
    controller.abort();
    const error = await caught(pending);
    const httpError = expectCode(error, "aborted");
    expect(httpError.code).not.toBe("timeout");
    expect(httpError.retryable).toBe(false);
    expect(fetchCalls).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("caller abort during retry backoff after retryable 503 rejects with aborted and no second request", async () => {
    const controller = new AbortController();
    let fetchCalls = 0;
    const fetchImpl: HttpFetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ error: "service unavailable" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    };
    const client = new CortexHttpClient({
      baseUrl: "http://cortex-abort.test",
      apiKey: "abort-key",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1_000,
      timeoutMs: 5_000,
    });

    const started = Date.now();
    const pending = client.recall({
      scopeId: SCOPE,
      query: QUERY,
      k: 5,
      maxTokens: 1000,
      signal: controller.signal,
    });
    await waitFor(() => fetchCalls === 1);
    // Let the 503 body finish so the request loop enters the retry backoff.
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const error = await caught(pending);
    const httpError = expectCode(error, "aborted");
    expect(httpError.retryable).toBe(false);
    expect(fetchCalls).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("short timeout with stalled body rejects with non-retryable timeout, not aborted", async () => {
    let fetchCalls = 0;
    let requestSignal: AbortSignal | undefined;
    const fetchImpl: HttpFetch = async (_input, init) => {
      fetchCalls += 1;
      requestSignal = init?.signal ?? undefined;
      return stalledResponse();
    };
    const client = new CortexHttpClient({
      baseUrl: "http://cortex-abort.test",
      apiKey: "abort-key",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 10,
      timeoutMs: 30,
    });

    const started = Date.now();
    const error = await caught(
      client.recall({
        scopeId: SCOPE,
        query: QUERY,
        k: 5,
        maxTokens: 1000,
      }),
    );
    const httpError = expectCode(error, "timeout");
    expect(httpError.code).not.toBe("aborted");
    expect(httpError.retryable).toBe(false);
    expect(fetchCalls).toBe(1);
    expect(requestSignal?.aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

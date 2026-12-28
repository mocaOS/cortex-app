import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexError, CortexHttpClient, createLocalCortex, resolveAnswerCapabilities, type HttpFetch, type RecallResponse } from "../src/index.ts";

describe("p94-31 HTTP answer capability negative controls", () => {
  test("effective capabilities keep local extractive and refuse absent remote modes", () => {
    const absent = resolveAnswerCapabilities(undefined);
    expect([absent.localExtractive, absent.remoteSufficiency, typeof absent.localVerifierAllowed]).toEqual([true, false, "boolean"]);
    const remote = resolveAnswerCapabilities({ mode: "http", transport: "http", remoteSufficiency: true, localVerifierAllowed: false } as never);
    expect(remote).toEqual({ localExtractive: true, remoteSufficiency: true, localVerifierAllowed: false });
    const local = resolveAnswerCapabilities({ mode: "local", transport: "local", localVerifierAllowed: true } as never);
    expect(local).toEqual({ localExtractive: true, remoteSufficiency: false, localVerifierAllowed: true });
  });

  test("HTTP recall rejects a local sufficiencyVerifier function without serializing it", async () => {
    let fetchCalls = 0;
    const fetchImpl = (async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ status: "ok", items: [] }), { status: 200 });
    }) as unknown as HttpFetch;
    const http = new CortexHttpClient({ baseUrl: "http://cortex.test", fetch: fetchImpl, maxRetries: 0 });
    const verifier = async () => ({ route: "answer", confidence: 1 });
    const error = await http.recall({ scopeId: "scope:private", query: "refrigerated parcels", sufficiencyVerifier: verifier } as never).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(CortexError);
    expect((error as CortexError).code).toBe("unsupported_capability");
    expect(fetchCalls).toBe(0);
  });

  test("embedded and HTTP clients agree on proof while HTTP sends no verifier", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p94-31-"));
    const local = createLocalCortex({ dbPath: join(dir, "cortex.db"), identityPath: false });
    try {
      await local.record({ scopeId: "scope:private", content: "Refrigerated parcels go to Green.", sourceUri: "note://dispatch" });
      const proof = await local.recall({ scopeId: "scope:private", query: "refrigerated parcels", k: 3 });
      let sent: Record<string, unknown> | undefined;
      const fetchImpl = (async (_input: string, init?: RequestInit) => {
        sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(JSON.stringify(proof), { status: 200 });
      }) as unknown as HttpFetch;
      const http = new CortexHttpClient({ baseUrl: "http://cortex.test", fetch: fetchImpl, maxRetries: 0 });
      const remote = (await http.recall({ scopeId: "scope:private", query: "refrigerated parcels", k: 3 })) as RecallResponse;
      expect([remote.status, remote.items, remote.fencedContext]).toEqual([proof.status, proof.items, proof.fencedContext]);
      expect([sent?.scope, sent?.query, Object.hasOwn(sent ?? {}, "sufficiencyVerifier")]).toEqual(["scope:private", "refrigerated parcels", false]);
    } finally {
      local.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

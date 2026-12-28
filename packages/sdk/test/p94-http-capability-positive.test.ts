import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { CortexError, createLocalCortex, type HttpFetch } from "../src/index.ts";
import { CortexHttpClient, resolveAnswerCapabilities } from "../src/http.ts";

const QUERY = "Where do refrigerated parcels go?";

describe("p94-23 answer capability and proof parity", () => {
  test("resolveAnswerCapabilities negotiates effective answer modes", () => {
    const absent = resolveAnswerCapabilities(undefined);
    expect(absent.localExtractive).toBe(true);
    expect(absent.remoteSufficiency).toBe(false);
    expect(typeof absent.localVerifierAllowed).toBe("boolean");
    const advertised = resolveAnswerCapabilities({
      schema: "cortex/answer@1",
      supportedSchemas: ["cortex/answer@1"],
      operations: ["answer", "sufficiency"],
      remoteSufficiency: true,
      localVerifierAllowed: true,
      modes: { localExtractive: true, remoteSufficiency: true, localVerifier: true },
    });
    expect(advertised.localExtractive).toBe(true);
    expect(advertised.remoteSufficiency).toBe(true);
    expect(typeof advertised.localVerifierAllowed).toBe("boolean");
  });

  test("HTTP recall rejects local verifier and matches embedded proof", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p94-23-"));
    const cortex = createLocalCortex({ dbPath: join(dir, "cortex.db"), markdownDir: join(dir, "export"), identityPath: false });
    try {
      await cortex.record({ content: "Refrigerated parcels go to Green.", sourceUri: "note://dispatch" });
      let verifierCalls = 0;
      const verifier = { judge: () => { verifierCalls += 1; return { route: "answer" as const, confidence: 1 }; } };
      const verified = await cortex.recall({ query: QUERY, sufficiencyVerifier: verifier });
      expect(verifierCalls).toBe(1);
      expect(verified.status).toBe("ok");
      const embedded = await cortex.recall({ query: QUERY });
      expect(embedded.items.length).toBeGreaterThan(0);
      const calls: Array<Record<string, unknown>> = [];
      const fetchImpl = (async (_input: string, init?: RequestInit) => {
        calls.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return { ok: true, status: 200, text: async () => JSON.stringify(embedded) } as Response;
      }) as HttpFetch;
      const http = new CortexHttpClient({ baseUrl: "http://cortex.test", fetch: fetchImpl, maxRetries: 0 });
      let rejected: unknown;
      try {
        await http.recall({ query: QUERY, sufficiencyVerifier: verifier });
      } catch (error) {
        rejected = error;
      }
      expect(rejected).toBeInstanceOf(CortexError);
      expect((rejected as CortexError).code).toBe("unsupported_capability");
      expect(calls.length).toBe(0);
      const remote = await http.recall({ query: QUERY });
      expect(calls.length).toBe(1);
      expect(calls[0]).not.toHaveProperty("sufficiencyVerifier");
      const proof = (response: typeof embedded) => response.items.map((item) => ({
        id: item.id, contentHash: item.contentHash,
        citations: (item.citations ?? []).map((citation) => ({ evidenceId: citation.evidenceId, quote: citation.quote, quoteDigest: citation.quoteDigest ?? null })),
      }));
      expect(proof(remote)).toEqual(proof(embedded));
    } finally {
      cortex.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

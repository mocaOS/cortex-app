import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeyStore, CortexEngine, generateKeypair } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) (cleanups.pop() as () => void)(); });

async function call(server: CortexHttpServer, method: string, path: string, key: string, body?: unknown) {
  const response = await server.handle(new Request(`http://daemon.test${path}`, {
    method,
    headers: { "x-api-key": key, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

describe("question HTTP surface", () => {
  test("define, read, preview, guarded refresh and freshness gaps", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-question-http-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.UTC(2026, 11, 28, 12);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
    cleanups.push(() => engine.close());
    const human = generateKeypair("human:p92-http", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p92-http", name: "p92 http", kind: "private" }, human);
    engine.grantContinuity(scope.id, human.principalId);
    const key = new ApiKeyStore(engine.db).create({ name: "p92", role: "write", scopes: [scope.id], principalId: human.principalId }).key;
    const server = createCortexHttpServer(engine, human);

    const seed = async (claimKey: string, content: string) => {
      const evidence = await engine.recordEvidence({ scopeId: scope.id, content, sourceUri: `https://p92.example/${claimKey}` }, human);
      return engine.assertBelief({ scopeId: scope.id, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, human);
    };
    const ordinary = await seed("dispatch.ordinary", "Ordinary parcels route through Blue.");
    const question = {
      slug: "routes", title: "Dispatch routes", question: "Where do parcels route?",
      sections: [{ sectionKey: "routes", heading: "Routes", claimKeys: ["dispatch.ordinary", "dispatch.cold"] }],
    };
    const defined = await call(server, "POST", "/v1/pages", key, { scopeId: scope.id, question });
    expect(defined.status).toBe(201);
    expect(typeof defined.json.revision).toBe("string");
    expect(defined.json.question.slug).toBe("routes");

    const preview = await call(server, "GET", `/v1/pages/routes/preview?scope=${scope.id}`, key);
    expect(preview.status).toBe(200);
    expect(typeof preview.json.preview.revision).toBe("string");
    const dry = await call(server, "PATCH", "/v1/pages/routes", key, { scopeId: scope.id, dry_run: true });
    expect(dry.status).toBe(200);
    expect(dry.json.dry_run).toBe(true);

    const named = await call(server, "GET", `/v1/pages/routes?scope=${scope.id}`, key);
    expect(named.status).toBe(200);
    expect(named.json.question.sections[0]).toMatchObject({ sectionKey: "routes", status: "unknown", text: null });

    const fresh = await call(server, "GET", `/v1/pages/routes/freshness?scope=${scope.id}`, key);
    expect(fresh.status).toBe(200);
    expect(typeof fresh.json.coveredRevision).toBe("string");
    expect(fresh.json.gaps.map((gap: { sectionKey: string }) => gap.sectionKey)).toContain("routes");

    const cold = await seed("dispatch.cold", "Cold parcels route through Green.");
    const changed = await call(server, "GET", `/v1/pages/routes/preview?scope=${scope.id}`, key);
    expect(changed.json.changed).toContain("routes");
    expect(changed.json.preview.revision).not.toBe(preview.json.preview.revision);
    const stale = await call(server, "POST", "/v1/pages/routes/refresh", key, {
      scopeId: scope.id, expected_revision: preview.json.preview.revision,
    });
    expect(stale.status).toBe(409);
    expect(stale.json.code).toBe("question.stale_preview");
    const refreshed = await call(server, "POST", "/v1/pages/routes/refresh", key, {
      scopeId: scope.id, expected_revision: changed.json.preview.revision,
    });
    expect(refreshed.status).toBe(200);
    const section = refreshed.json.question.sections.find((entry: { sectionKey: string }) => entry.sectionKey === "routes");
    expect(section.status).toBe("active");
    expect([...section.supportIds].sort()).toEqual([ordinary.id, cold.id].sort());
    const after = await call(server, "GET", `/v1/pages/routes/freshness?scope=${scope.id}`, key);
    expect(after.status).toBe(200);
    expect(after.json.gaps).toEqual([]);
  });
});

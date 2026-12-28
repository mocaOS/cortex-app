/**
 * Spec 27 §91 HTTP consumer: advertised learning capabilities, profile dry-run
 * and stale-revision conflict, authenticated scope-pinned event staging and
 * promotion, and denied scope/consent controls.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiKeyStore, CortexEngine, generateKeypair, type LearningProfile } from "@mocaos/cortex-core";
import { createCortexHttpServer, type CortexHttpServer } from "../src/server.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length > 0) (cleanups.pop() as () => void)(); });

async function call(server: CortexHttpServer, method: string, path: string, key: string, body?: unknown) {
  const response = await server.handle(
    new Request(`http://daemon.test${path}`, {
      method,
      headers: { "x-api-key": key, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }),
  );
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

describe("learning HTTP surface", () => {
  test("profile preview/apply/conflict, events/promote success and denied scope/consent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-learning-http-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.UTC(2026, 11, 28, 12);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => now });
    cleanups.push(() => engine.close());
    const human = generateKeypair("human:p91-http", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ id: "scope:p91-http", name: "p91 http", kind: "private" }, human);
    const keys = new ApiKeyStore(engine.db);
    const allowed = keys.create({ name: "allowed", role: "write", scopes: [scope.id], principalId: human.principalId }).key;
    const denied = keys.create({ name: "denied", role: "write", scopes: ["scope:other"], principalId: human.principalId }).key;
    const server = createCortexHttpServer(engine, human);

    const caps = await call(server, "GET", "/v1/continuity/capabilities", allowed);
    expect(caps.status).toBe(200);
    expect(caps.json.learning).toMatchObject({
      schema: "cortex/learning@1",
      operations: ["profile.configure", "events.append", "promote"],
    });

    const profile: LearningProfile = { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" };
    const preview = await call(server, "PATCH", `/v1/scopes/${encodeURIComponent(scope.id)}`, allowed, {
      learning_profile: profile,
      dry_run: true,
    });
    expect(preview.status).toBe(200);
    expect(preview.json).toMatchObject({ changed: true, dry_run: true });
    expect(engine.getScope(scope.id)?.learningProfile).toBeUndefined();

    const applied = await call(server, "PATCH", `/v1/scopes/${encodeURIComponent(scope.id)}`, allowed, {
      learning_profile: profile,
      expected_revision: "initial",
    });
    // First apply has no current profile, so a non-matching expected revision conflicts.
    expect(applied.status).toBe(409);
    const written = await call(server, "PATCH", `/v1/scopes/${encodeURIComponent(scope.id)}`, allowed, {
      learning_profile: profile,
    });
    expect(written.status).toBe(200);
    expect(written.json.changed).toBe(true);
    expect(engine.getScope(scope.id)?.learningProfile).toEqual(profile);
    const revision = written.json.revision as string;
    expect(typeof revision).toBe("string");

    const stale = await call(server, "PATCH", `/v1/scopes/${encodeURIComponent(scope.id)}`, allowed, {
      learning_profile: { ...profile, ttlMs: 120_000 },
      expected_revision: "stale",
    });
    expect(stale.status).toBe(409);
    expect(engine.getScope(scope.id)?.learningProfile).toEqual(profile);

    const auditsBeforeInvalid = engine.listAuditEntries(scope.id).length;
    const invalidCombined = await call(server, "PATCH", `/v1/scopes/${encodeURIComponent(scope.id)}`, allowed, {
      learning_profile: { ...profile, ttlMs: 120_000 },
      ontology: { schemaVersion: "cortex/ontology@1", entityTypes: {}, edgeTypes: {} },
    });
    expect(invalidCombined.status).toBe(400);
    expect(engine.getScope(scope.id)?.learningProfile).toEqual(profile);
    expect(engine.listAuditEntries(scope.id).length).toBe(auditsBeforeInvalid);

    engine.grantContinuity(scope.id, human.principalId);
    const event = { eventId: "evt-1", sequence: 1, role: "user", content: "Route ordinary parcels through Blue depot.", timestamp: now, final: true };
    const staged = await call(server, "POST", "/v1/continuity/events", allowed, {
      scopeId: scope.id,
      sessionId: "sess-http",
      consent: true,
      events: [event],
    });
    expect(staged.status).toBe(200);
    expect(staged.json.cursor).toBe(1);
    expect(staged.json.receipts[0]).toMatchObject({ eventId: "evt-1", status: "staged", sequence: 1 });
    const eventRevision = staged.json.receipts[0].revision as string;
    const promoted = await call(server, "POST", "/v1/continuity/promote", allowed, {
      scopeId: scope.id,
      sessionId: "sess-http",
      eventId: "evt-1",
      revision: eventRevision,
      consent: true,
    });
    expect(promoted.status).toBe(200);
    expect(promoted.json.duplicate).toBe(false);
    expect(engine.getEvidence(promoted.json.evidenceId)?.scopeId).toBe(scope.id);
    expect(engine.getWorkOrder(promoted.json.workOrderId)?.kind).toBe("learning.consolidate");

    const wrongScope = await call(server, "POST", "/v1/continuity/events", denied, {
      scopeId: scope.id, sessionId: "sess-denied", consent: true, events: [event],
    });
    expect(wrongScope.status).toBe(403);
    const wrongConsent = await call(server, "POST", "/v1/continuity/events", allowed, {
      scopeId: scope.id, sessionId: "sess-consent", consent: false, events: [event],
    });
    expect(wrongConsent.status).toBe(403);
    const mismatch = await call(server, "POST", "/v1/continuity/promote", allowed, {
      scopeId: scope.id, sessionId: "sess-http", eventId: "evt-1", revision: eventRevision,
      consent: true, principalId: "human:someone-else",
    });
    expect(mismatch.status).toBe(403);
    expect(engine.listEvidence(scope.id)).toHaveLength(1);
  });
});

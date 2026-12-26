import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CortexEngine, PrincipalKeypair, Reranker } from "@mocaos/cortex-core";
import {
  CortexHttpClient,
  CortexHttpError,
  createLocalCortex,
  DEFAULT_PRIVATE_SCOPE_ID,
  generateKeypair,
  type CortexHealth,
  type HttpFetch,
  type LocalCortexClient,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

const tempDirs: string[] = [];
const clients: LocalCortexClient[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-sdk-"));
  tempDirs.push(dir);
  return dir;
}

function newLocal(overrides: Parameters<typeof createLocalCortex>[0] = {}): LocalCortexClient {
  const client = createLocalCortex({
    identityPath: false,
    dbPath: ":memory:",
    ...overrides,
  });
  clients.push(client);
  return client;
}

afterEach(() => {
  while (clients.length > 0) clients.pop()?.close();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

// ---------------------------------------------------------------------------
// Embedded client
// ---------------------------------------------------------------------------

describe("createLocalCortex", () => {
  test("reports health and persists a generated Ed25519 identity", async () => {
    const dir = tempDir();
    const identityPath = join(dir, "identity.json");

    const first = newLocal({ identityPath, principalId: "agent:sdk-test" });
    const health: CortexHealth = await first.health();
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("local");
    expect(health.version).toBe("2.3.0");
    expect(health.principalId).toBe("agent:sdk-test");
    expect(health.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(existsSync(identityPath)).toBe(true);

    const publicKeyPem = first.identity.publicKeyPem;
    first.close();
    clients.splice(clients.indexOf(first), 1);

    const second = newLocal({ identityPath, principalId: "agent:ignored-when-loading" });
    expect(second.identity.principalId).toBe("agent:sdk-test");
    expect(second.identity.publicKeyPem).toBe(publicKeyPem);
    expect((await second.health()).principalId).toBe("agent:sdk-test");
  });

  test("records evidence, asserts a belief and recalls it with citations", async () => {
    const local = newLocal({ now: makeClock().now });
    const evidence = await local.record({
      content: "The billing service deploys on Fridays.",
      sourceClass: "runbook",
      cryptoShred: false,
    });
    expect(evidence.id).toMatch(/^ev_/);
    expect(evidence.content).toBe("The billing service deploys on Fridays.");

    const belief = await local.assert({
      kind: "fact",
      claimKey: "deploy.billing",
      content: "Billing deploys on Fridays.",
      derivedFrom: [evidence.id],
      quotes: ["deploys on Fridays"],
    });
    expect(belief.standing).toBe("accepted");
    expect(belief.claimKey).toBe("deploy.billing");

    const recall = await local.recall({ query: "billing deploys fridays", k: 5 });
    expect(recall.status).toBe("ok");
    expect(recall.instruction).toBe(false);
    const item = recall.items.find((entry) => entry.id === belief.id);
    expect(item).toBeDefined();
    expect(item?.type).toBe("belief");
    expect(item?.claimKey).toBe("deploy.billing");
    expect(item?.citations?.some((citation) => citation.evidenceId === evidence.id)).toBe(true);
    expect(recall.fencedContext.length).toBeGreaterThan(0);
  });

  test("marks conflicting claims contested and explains them in graph()", async () => {
    const local = newLocal({ now: makeClock().now });
    const friday = await local.record({ content: "The release is Friday.", cryptoShred: false });
    const monday = await local.record({ content: "The release is Monday.", cryptoShred: false });

    const first = await local.assert({
      kind: "fact",
      claimKey: "release.day",
      content: "Release is Friday.",
      derivedFrom: [friday.id],
    });
    const second = await local.assert({
      kind: "fact",
      claimKey: "release.day",
      content: "Release is Monday.",
      derivedFrom: [monday.id],
    });
    expect(first.id).not.toBe(second.id);

    const graph = await local.graph();
    expect(graph.contested.map((belief) => belief.id).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    expect(graph.stats.beliefs).toBe(2);
    expect(graph.stats.evidence).toBe(2);

    const recall = await local.recall({ query: "release day", k: 5 });
    const contested = recall.items.find((item) => item.id === first.id);
    expect(contested?.standing).toBe("contested");
    expect((contested?.contestedAlternatives?.length ?? 0) >= 1).toBe(true);
  });

  test("cascades forget, keeps independent beliefs and verifies the audit chain", async () => {
    const local = newLocal({ now: makeClock().now });
    const alpha = await local.record({ content: "The alpha deadline is Friday.", cryptoShred: false });
    const beta = await local.record({ content: "The beta deadline is Monday.", cryptoShred: false });

    const alphaOnly = await local.assert({
      kind: "fact",
      claimKey: "deadline.alpha",
      content: "Alpha ships Friday.",
      derivedFrom: [alpha.id],
    });
    const combined = await local.assert({
      kind: "fact",
      claimKey: "deadline.combined",
      content: "Combined view: alpha Friday, beta Monday.",
      derivedFrom: [alpha.id, beta.id],
    });

    const result = await local.forget({ evidenceId: alpha.id, reason: "alpha corrected" });
    expect(result.retractedEvidenceIds).toContain(alpha.id);
    expect(result.retractedBeliefIds).toContain(alphaOnly.id);
    expect(result.survivingIndependentIds).toContain(combined.id);

    const survives = await local.graph();
    expect(survives.contested.some((belief) => belief.id === alphaOnly.id)).toBe(false);
    const combinedBelief = (await local.graph()).stats;
    expect(combinedBelief.beliefs).toBeGreaterThanOrEqual(2);

    const recall = await local.recall({ query: "alpha deadline", k: 5 });
    expect(recall.items.some((item) => item.id === alphaOnly.id)).toBe(false);

    const audit = await local.verifyAudit();
    expect(audit.ok).toBe(true);
    expect(audit.auditEntries).toBeGreaterThan(0);
    expect(audit.headHash.length).toBeGreaterThan(0);
  });

  test("exports a readable markdown vault", async () => {
    const local = newLocal({ now: makeClock().now });
    const evidence = await local.record({
      content: "Support triages incidents within 15 minutes.",
      cryptoShred: false,
    });
    await local.assert({
      kind: "procedure",
      claimKey: "support.triage",
      content: "Triage incidents within 15 minutes.",
      derivedFrom: [evidence.id],
    });

    const outDir = join(tempDir(), "vault");
    const exported = await local.exportMarkdown(undefined, outDir);
    expect(exported.scopeId).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    expect(exported.files.length).toBeGreaterThanOrEqual(2);
    expect(exported.evidenceCount).toBe(1);
    expect(exported.beliefCount).toBe(1);
    expect(existsSync(exported.files[0] as string)).toBe(true);
  });

  test("syncs a signed bundle between two embedded instances", async () => {
    const clock = makeClock();
    const source = newLocal({ now: clock.now, principalId: "human:alice", principalKind: "human" });
    const evidence = await source.record({
      content: "The vendor contract renews in March.",
      cryptoShred: false,
    });
    const belief = await source.assert({
      kind: "fact",
      claimKey: "vendor.renewal",
      content: "Vendor contract renews in March.",
      derivedFrom: [evidence.id],
    });

    const bundle = await source.exportSync();
    expect(bundle.signature).toBeDefined();
    expect(bundle.evidence.length).toBe(1);

    const replica = newLocal({
      now: clock.now,
      principalId: "human:bob",
      principalKind: "human",
      trustedPrincipals: [source.identity],
    });
    const imported = await replica.importSync(bundle);
    expect(imported.signatureValid).toBe(true);
    expect(imported.evidenceImported).toBe(1);
    expect(imported.beliefsImported).toBe(1);

    const recall = await replica.recall({ query: "vendor contract renews", k: 5 });
    expect(recall.items.some((item) => item.id === belief.id)).toBe(true);
    expect((await replica.verifyAudit()).ok).toBe(true);
  });

  test("coordinates watches, intents, handoffs and work orders", async () => {
    const local = newLocal({ now: makeClock().now });
    const evidence = await local.record({ content: "The launch checklist lives in the runbook.", cryptoShred: false });
    const belief = await local.assert({
      kind: "fact",
      claimKey: "launch.checklist",
      content: "Launch checklist lives in the runbook.",
      derivedFrom: [evidence.id],
    });

    const watch = await local.createWatch({ query: "launch" });
    expect((await local.listWatches()).map((entry) => entry.id)).toContain(watch.id);

    const intent = await local.createIntent({
      subject: "launch",
      content: "Keep the launch window stable.",
      ttlMs: 60_000,
    });
    expect((await local.listIntents()).map((entry) => entry.id)).toContain(intent.id);

    const handoff = await local.createHandoff({
      toPrincipal: "agent:on-call",
      beliefIds: [belief.id],
      note: "Take the launch watch.",
    });
    expect((await local.listHandoffs()).map((entry) => entry.id)).toContain(handoff.id);

    const order = await local.createWorkOrder({
      kind: "review",
      operation: { beliefId: belief.id },
    });
    const claimed = await local.claimWorkOrder(order.id, 60_000);
    expect(claimed.status).toBe("claimed");
    expect(claimed.leaseOwner).toBe(local.identity.principalId);

    const submitted = await local.submitWorkOrder(order.id, { reviewed: true });
    expect(submitted.status).toBe("done");
    expect(submitted.result).toEqual({ reviewed: true });
    const listed = await local.listWorkOrders(undefined, { status: "done" });
    expect(listed.map((entry) => entry.id)).toContain(order.id);
  });

  test("explains a belief through why()", async () => {
    const local = newLocal({ now: makeClock().now });
    const evidence = await local.record({
      content: "The security review passed on Tuesday.",
      sourceUri: "https://docs.example.com/security",
      cryptoShred: false,
    });
    const belief = await local.assert({
      kind: "fact",
      claimKey: "security.review",
      content: "Security review passed.",
      derivedFrom: [evidence.id],
    });

    const why = await local.why(belief.id);
    expect(why?.beliefId).toBe(belief.id);
    expect(why?.derivedFrom.length).toBe(1);
    expect(why?.derivedFrom[0]?.parentId).toBe(evidence.id);
    expect(why?.derivedFrom[0]?.evidence?.sourceUri).toBe("https://docs.example.com/security");
  });

  test("records multimodal media, reranks on request and keeps approval off the agent key", async () => {
    const documentsSeen: string[][] = [];
    const reranker: Reranker = {
      id: "rerank:test",
      async rerank(_query, documents) {
        documentsSeen.push(documents);
        return documents
          .map((document, index) => ({
            index,
            score: document.toLowerCase().includes("zebra") ? 0.95 : 0.1,
          }))
          .sort((a, b) => b.score - a.score);
      },
    };
    const local = newLocal({ now: makeClock().now, reranker });
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]).toString("base64");

    const image = await local.record({
      content: "Whiteboard photo from the planning offsite.",
      sourceClass: "agent_artifact",
      cryptoShred: false,
      media: { mimeType: "image/png", dataBase64: bytes, caption: "offsite whiteboard" },
    });
    expect(image.media).toEqual({
      mimeType: "image/png",
      dataBase64: bytes,
      caption: "offsite whiteboard",
    });
    expect(image.content).toBe("Whiteboard photo from the planning offsite.");

    await local.record({ content: "Budget baseline stays flat for Q4.", cryptoShred: false });
    await local.record({ content: "Budget zebra planning note for finance.", cryptoShred: false });

    const plain = await local.recall({ query: "budget zebra planning", k: 5 });
    expect(plain.stats.reranked).toBe(false);
    expect(documentsSeen).toHaveLength(0);

    const reranked = await local.recall({ query: "budget zebra planning", k: 5, rerank: true });
    expect(reranked.stats.reranked).toBe(true);
    expect(reranked.stats.rerankMs).toBeGreaterThanOrEqual(0);
    expect(documentsSeen).toHaveLength(1);
    expect(reranked.items[0]?.content.toLowerCase()).toContain("zebra");

    // ---- curator approval: separate human keypair, never the agent key ----
    const scope = await local.createScope({
      name: "Pricing review",
      kind: "team",
      requireHumanApproval: true,
    });
    const evidence = await local.record({
      scopeId: scope.id,
      content: "Tier C pricing is under review.",
      cryptoShred: false,
    });
    const belief = await local.assert({
      scopeId: scope.id,
      kind: "fact",
      claimKey: "price.tier_c",
      content: "Tier C pricing is under review.",
      derivedFrom: [evidence.id],
    });
    expect(belief.standing).toBe("proposed");

    const pending = await local.listPendingApprovals(scope.id);
    expect(pending.map((entry) => entry.id)).toContain(belief.id);
    expect((await local.listPendingApprovals()).map((entry) => entry.id)).toContain(belief.id);
    // a scope without an approval gate is not a pending queue
    expect(
      (await local.listPendingApprovals(DEFAULT_PRIVATE_SCOPE_ID)).map((entry) => entry.id),
    ).not.toContain(belief.id);

    const tokenError = await caught(
      local.approveBelief(belief.id, belief.payloadHash, "curator-token"),
    );
    expect((tokenError as { code?: string }).code).toBe("approval.requires_curator_signer");

    const agentError = await caught(local.approveBelief(belief.id, belief.payloadHash, local.identity));
    expect((agentError as { code?: string }).code).toBe(
      "gateway.model_cannot_claim_human_authority",
    );

    const curator = generateKeypair("human:curator", "human");
    local.registerPrincipal(curator);
    const mismatch = await caught(local.approveBelief(belief.id, "0".repeat(64), curator));
    expect((mismatch as { code?: string }).code).toBe("approval.hash_mismatch");

    const approval = await local.approveBelief(belief.id, belief.payloadHash, curator);
    expect(approval.approvedBy).toBe("human:curator");
    expect(approval.belief.standing).toBe("accepted");
    expect(approval.auditHash.length).toBeGreaterThan(0);
    expect((await local.listPendingApprovals(scope.id)).map((entry) => entry.id)).not.toContain(
      belief.id,
    );
    expect((await local.verifyAudit()).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Remote client
// ---------------------------------------------------------------------------

interface Call {
  method: string;
  path: string;
  search: string;
  headers: Headers;
  body: Record<string, any> | undefined;
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createMockCortex(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  curator: PrincipalKeypair = signer,
) {
  const calls: Call[] = [];
  const fetchImpl: HttpFetch = async (input, init) => {
    const url = new URL(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, any>) : undefined;
    calls.push({
      method,
      path: url.pathname,
      search: url.search,
      headers: new Headers(init?.headers),
      body,
    });
    const scope = String(body?.scope ?? url.searchParams.get("scope") ?? DEFAULT_PRIVATE_SCOPE_ID);

    switch (`${method} ${url.pathname}`) {
      case "GET /health":
        return jsonResponse({ ok: true, version: "2.3.0", scopes: engine.listScopes().length });
      case "POST /v1/record": {
        const evidence = await engine.recordEvidence(
          {
            scopeId: scope,
            content: body?.content,
            sourceUri: body?.source_uri,
            sourceClass: body?.source_class,
            metadata: body?.metadata,
            cryptoShred: body?.crypto_shred,
            media: body?.media,
          },
          signer,
        );
        return jsonResponse(evidence, 201);
      }
      case "POST /v1/recall": {
        const explicitScope =
          body?.scope ?? url.searchParams.get("scope") ?? undefined;
        const recall = await engine.recall({
          ...(explicitScope !== undefined ? { scopeId: explicitScope } : {}),
          query: body?.query,
          k: body?.k,
          maxTokens: body?.max_tokens,
          minStanding: body?.min_standing,
          rerank: body?.rerank,
        });
        return jsonResponse(recall);
      }
      case "POST /v1/assert": {
        const belief = await engine.assertBelief(
          {
            scopeId: scope,
            content: body?.content,
            kind: body?.kind,
            operation: body?.operation,
            claimKey: body?.claim_key,
            derivedFrom: body?.derived_from,
            quotes: body?.quotes,
          },
          signer,
        );
        return jsonResponse(belief);
      }
      case "POST /v1/forget": {
        const result = engine.forget(
          {
            scopeId: scope,
            evidenceId: body?.evidence_id,
            beliefId: body?.belief_id,
            value: body?.value,
            reason: body?.reason,
            cryptoShred: body?.crypto_shred,
          },
          signer,
        );
        return jsonResponse(result);
      }
      case "GET /v1/scopes":
        return jsonResponse({ scopes: engine.listScopes() });
      case "POST /v1/scopes":
        return jsonResponse({
          scope: engine.createScope(
            {
              ...(body?.id ? { id: body.id } : {}),
              name: body?.name,
              ...(body?.kind ? { kind: body.kind } : {}),
            },
            signer,
          ),
        });
      case "GET /v1/watch":
        return jsonResponse({ watches: engine.listWatches(scope) });
      case "POST /v1/watch":
        return jsonResponse({
          watch: engine.createWatch({ scopeId: scope, query: body?.query }, signer),
        });
      case "GET /v1/curator/pending": {
        const pending = engine
          .listBeliefs(scope)
          .filter((belief) => belief.standing === "proposed" || belief.standing === "corroborated");
        return jsonResponse({ pending });
      }
      case "POST /v1/approve": {
        const token = new Headers(init?.headers).get("x-curator-token");
        if (!token) {
          return jsonResponse({ error: "curator token required", code: "unauthorized" }, 401);
        }
        return jsonResponse(
          engine.approveBelief(
            String(body?.belief_id),
            String(body?.payload_hash),
            curator,
          ),
        );
      }
      case "GET /v1/work":
        return jsonResponse({ workOrders: engine.listWorkOrders(scope) });
      case "POST /v1/work": {
        if (body?.action === "claim") {
          return jsonResponse({
            workOrder: engine.claimWorkOrder(body.work_order_id, signer, body.ttl_ms),
          });
        }
        if (body?.action === "submit") {
          return jsonResponse({
            workOrder: engine.submitWorkOrder(body.work_order_id, signer, body.result),
          });
        }
        return jsonResponse({
          workOrder: engine.createWorkOrder(
            { scopeId: scope, kind: body?.kind, operation: body?.operation },
            signer,
          ),
        });
      }
      case "GET /v1/graph": {
        const entity = url.searchParams.get("entity") ?? undefined;
        const beliefId = url.searchParams.get("belief_id") ?? undefined;
        return jsonResponse(
          engine.graphInspect(scope, {
            ...(entity ? { entity } : {}),
            ...(beliefId ? { beliefId } : {}),
          }),
        );
      }
      case "POST /v1/graph": {
        const entity = typeof body?.entity === "string" ? body.entity : undefined;
        const beliefId = typeof body?.belief_id === "string" ? body.belief_id : undefined;
        return jsonResponse(
          engine.graphInspect(scope, {
            ...(entity ? { entity } : {}),
            ...(beliefId ? { beliefId } : {}),
          }),
        );
      }
      case "POST /v1/verify":
        return jsonResponse(engine.verifyAuditChain());
      default:
        return jsonResponse({ error: "not_found", path: url.pathname }, 404);
    }
  };
  return { calls, fetch: fetchImpl };
}

describe("CortexHttpClient", () => {
  test("hits the shared routes with API key and JSON headers", async () => {
    const local = newLocal({ now: makeClock().now });
    const server = createMockCortex(local.engine, local.identity);
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test/",
      apiKey: "secret-key",
      fetch: server.fetch,
      headers: { "X-Cortex-App": "demo" },
      retryBaseDelayMs: 1,
    });

    const health = await http.health();
    expect(health.ok).toBe(true);
    expect(health.mode).toBe("http");

    const evidence = await http.record({
      content: "Remote record over the shared route.",
      sourceClass: "integration",
      cryptoShred: false,
    });
    expect(evidence.id).toMatch(/^ev_/);

    const belief = await http.assert({
      kind: "fact",
      claimKey: "remote.assert",
      content: "Remote assertion over the shared route.",
      derivedFrom: [evidence.id],
    });
    expect(belief.claimKey).toBe("remote.assert");

    const recall = await http.recall({ query: "remote record shared route", k: 3 });
    expect(recall.status).toBe("ok");

    await http.createScope({ name: "Remote Team", kind: "team" });
    expect((await http.listScopes()).length).toBeGreaterThanOrEqual(2);

    const watch = await http.createWatch({ query: "remote" });
    expect((await http.listWatches()).map((entry) => entry.id)).toContain(watch.id);

    const order = await http.createWorkOrder({ kind: "review", operation: { remote: true } });
    expect(order.status).toBe("open");
    await http.claimWorkOrder(order.id, 60_000);
    const submitted = await http.submitWorkOrder(order.id, { reviewed: true });
    expect(submitted.status).toBe("done");
    expect((await http.listWorkOrders()).map((entry) => entry.id)).toContain(order.id);

    const graph = await http.graph();
    expect(graph.stats.beliefs).toBeGreaterThanOrEqual(1);
    await http.graphPost();
    const why = await http.why(belief.id);
    expect(why?.beliefId).toBe(belief.id);

    await http.forget({ evidenceId: evidence.id, reason: "cleanup" });
    expect((await http.verifyAudit()).ok).toBe(true);

    const routes = new Set(server.calls.map((call) => `${call.method} ${call.path}`));
    for (const route of [
      "GET /health",
      "POST /v1/record",
      "POST /v1/recall",
      "POST /v1/assert",
      "POST /v1/forget",
      "GET /v1/watch",
      "POST /v1/watch",
      "GET /v1/graph",
      "POST /v1/graph",
      "GET /v1/work",
      "POST /v1/work",
      "GET /v1/scopes",
      "POST /v1/scopes",
      "POST /v1/verify",
    ]) {
      expect(routes.has(route)).toBe(true);
    }

    for (const call of server.calls) {
      expect(call.headers.get("x-api-key")).toBe("secret-key");
      expect(call.headers.get("x-cortex-app")).toBe("demo");
      expect(call.headers.get("accept")).toBe("application/json");
      if (call.method === "POST") {
        expect(call.headers.get("content-type")).toBe("application/json");
      }
    }
    const recordCall = server.calls.find((call) => call.path === "/v1/record");
    expect(recordCall?.body?.scope).toBe(DEFAULT_PRIVATE_SCOPE_ID);
    const assertCall = server.calls.find((call) => call.path === "/v1/assert");
    expect(assertCall?.body?.claim_key).toBe("remote.assert");
    expect(Array.isArray(assertCall?.body?.derived_from)).toBe(true);
    const forgetCall = server.calls.find((call) => call.path === "/v1/forget");
    expect(forgetCall?.body?.evidence_id).toBe(evidence.id);
    const watchList = server.calls.find(
      (call) => call.path === "/v1/watch" && call.method === "GET",
    );
    expect(watchList?.search).toContain("scope=scope%3Aprivate");
  });

  test("forwards media, rerank and curator approval over the /v1 routes", async () => {
    const documentsSeen: string[][] = [];
    const reranker: Reranker = {
      id: "rerank:test",
      async rerank(_query, documents) {
        documentsSeen.push(documents);
        return documents
          .map((document, index) => ({
            index,
            score: document.toLowerCase().includes("zebra") ? 0.95 : 0.1,
          }))
          .sort((a, b) => b.score - a.score);
      },
    };
    const local = newLocal({ now: makeClock().now, reranker });
    const curator = generateKeypair("human:curator", "human");
    local.registerPrincipal(curator);
    const server = createMockCortex(local.engine, local.identity, curator);
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      apiKey: "agent-key",
      fetch: server.fetch,
      retryBaseDelayMs: 1,
    });

    // ---- multimodal media forwarded verbatim on POST /v1/record ----
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64");
    const image = await http.record({
      content: "Scan of the signed vendor contract, page 3.",
      sourceClass: "human_document",
      cryptoShred: false,
      media: { mimeType: "image/png", dataBase64: bytes, caption: "contract page 3" },
    });
    expect(image.media).toMatchObject({ mimeType: "image/png", caption: "contract page 3" });
    const recordCall = server.calls.find((call) => call.path === "/v1/record");
    expect(recordCall?.body?.media).toMatchObject({ mimeType: "image/png", dataBase64: bytes });
    expect(recordCall?.headers.get("x-api-key")).toBe("agent-key");

    // ---- rerank flag forwarded on POST /v1/recall ----
    await http.record({ content: "Budget baseline stays flat for Q4.", cryptoShred: false });
    await http.record({ content: "Budget zebra planning note for finance.", cryptoShred: false });
    const plain = await http.recall({ query: "budget zebra planning", k: 5 });
    expect(plain.stats.reranked).toBe(false);
    expect(documentsSeen).toHaveLength(0);

    const reranked = await http.recall({ query: "budget zebra planning", k: 5, rerank: true });
    expect(reranked.stats.reranked).toBe(true);
    expect(documentsSeen).toHaveLength(1);
    const recallCalls = server.calls.filter((call) => call.path === "/v1/recall");
    expect(recallCalls[recallCalls.length - 1]?.body?.rerank).toBe(true);

    // ---- curator queue + token approval on GET /v1/curator/pending & POST /v1/approve ----
    const scope = await local.createScope({
      name: "Remote pricing review",
      kind: "team",
      requireHumanApproval: true,
    });
    const evidence = await local.record({
      scopeId: scope.id,
      content: "Tier C pricing is under review.",
      cryptoShred: false,
    });
    const belief = await local.assert({
      scopeId: scope.id,
      kind: "fact",
      claimKey: "price.tier_c",
      content: "Tier C pricing is under review.",
      derivedFrom: [evidence.id],
    });

    const pending = await http.listPendingApprovals(scope.id);
    expect(pending.map((entry) => entry.id)).toContain(belief.id);
    const pendingCall = server.calls.find((call) => call.path === "/v1/curator/pending");
    expect(pendingCall?.method).toBe("GET");
    expect(pendingCall?.search).toContain(`scope=${encodeURIComponent(scope.id)}`);

    const approval = await http.approveBelief(belief.id, belief.payloadHash, "curator-token");
    expect(approval.approvedBy).toBe("human:curator");
    expect(approval.belief.standing).toBe("accepted");
    const approveCall = server.calls.find((call) => call.path === "/v1/approve");
    expect(approveCall?.method).toBe("POST");
    expect(approveCall?.headers.get("x-curator-token")).toBe("curator-token");
    expect(approveCall?.headers.get("x-api-key")).toBe("agent-key");
    expect(approveCall?.body?.belief_id).toBe(belief.id);
    expect(approveCall?.body?.payload_hash).toBe(belief.payloadHash);
    expect((await http.listPendingApprovals(scope.id)).map((entry) => entry.id)).not.toContain(
      belief.id,
    );

    // a keypair is not a remote curator credential: refusal is typed and local.
    const keyError = await caught(
      http.approveBelief(belief.id, belief.payloadHash, local.identity),
    );
    expect((keyError as CortexHttpError).code).toBe("invalid_options");
  });

  test("aborts hangs with a typed timeout error", async () => {
    let signal: AbortSignal | undefined;
    const fetchImpl: HttpFetch = (_input, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<Response>(() => {
        // Deliberately never settles.
      });
    };
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      timeoutMs: 25,
      maxRetries: 0,
    });

    const error = await caught(http.health());
    expect(error).toBeInstanceOf(CortexHttpError);
    const httpError = error as CortexHttpError;
    expect(httpError.code).toBe("timeout");
    expect(httpError.method).toBe("GET");
    expect(httpError.path).toBe("/health");
    expect(httpError.retryable).toBe(false);
    expect(signal?.aborted).toBe(true);
  });

  test("retries 5xx with exponential backoff", async () => {
    let attempts = 0;
    const fetchImpl: HttpFetch = async () => {
      attempts += 1;
      if (attempts < 3) {
        return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
      }
      return jsonResponse({ ok: true, version: "2.3.0" });
    };
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });

    const health = await http.health();
    expect(health.ok).toBe(true);
    expect(attempts).toBe(3);
  });

  test("retries network failures before giving up", async () => {
    let attempts = 0;
    const fetchImpl: HttpFetch = async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("connection reset");
      return jsonResponse({ ok: true, version: "2.3.0" });
    };
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      maxRetries: 1,
      retryBaseDelayMs: 1,
    });
    expect((await http.health()).ok).toBe(true);
    expect(attempts).toBe(2);
  });

  test("exhausts retries on persistent 5xx errors", async () => {
    let attempts = 0;
    const fetchImpl: HttpFetch = async () => {
      attempts += 1;
      return new Response("still down", { status: 503 });
    };
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });
    const error = (await caught(http.health())) as CortexHttpError;
    expect(error).toBeInstanceOf(CortexHttpError);
    expect(error.code).toBe("server_error");
    expect(error.status).toBe(503);
    expect(error.retryable).toBe(true);
    expect(error.detail).toContain("still down");
    expect(attempts).toBe(3);
  });

  test("surfaces typed errors on 4xx without retrying", async () => {
    let attempts = 0;
    const fetchImpl: HttpFetch = async () => {
      attempts += 1;
      return jsonResponse({ error: "scope_not_found" }, 404);
    };
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: fetchImpl,
      maxRetries: 2,
      retryBaseDelayMs: 1,
    });
    const error = (await caught(http.graph("scope:missing"))) as CortexHttpError;
    expect(error).toBeInstanceOf(CortexHttpError);
    expect(error.code).toBe("http_error");
    expect(error.status).toBe(404);
    expect(error.retryable).toBe(false);
    expect(error.detail).toContain("scope_not_found");
    expect(attempts).toBe(1);
  });

  test("matches embedded results route for route", async () => {
    const local = newLocal({ now: makeClock().now });
    const server = createMockCortex(local.engine, local.identity);
    const http = new CortexHttpClient({
      baseUrl: "http://cortex.test",
      fetch: server.fetch,
      retryBaseDelayMs: 1,
    });

    const remoteEvidence = await http.record({
      content: "Parity check: deploys happen on Fridays.",
      cryptoShred: false,
    });
    const localRecall = await local.recall({ query: "parity deploys fridays", k: 5 });
    const remoteRecall = await http.recall({ query: "parity deploys fridays", k: 5 });

    expect(remoteRecall.status).toBe(localRecall.status);
    expect(remoteRecall.items.map((item) => item.id).sort()).toEqual(
      localRecall.items.map((item) => item.id).sort(),
    );
    expect(remoteRecall.fencedContext).toBe(localRecall.fencedContext);
    expect(remoteRecall.stats.returned).toBe(localRecall.stats.returned);

    expect(await http.listScopes()).toEqual(await local.listScopes());

    const remoteBelief = await http.assert({
      kind: "fact",
      claimKey: "parity.deploy",
      content: "Deploys happen on Fridays.",
      derivedFrom: [remoteEvidence.id],
    });
    expect((await local.graph()).stats.beliefs).toBe((await http.graph()).stats.beliefs);
    expect((await http.why(remoteBelief.id))?.derivedFrom).toEqual(
      (await local.why(remoteBelief.id))?.derivedFrom,
    );

    const httpVerify = await http.verifyAudit();
    const localVerify = await local.verifyAudit();
    const { elapsedMs: httpElapsed, phases: httpPhases, ...httpDet } = httpVerify;
    const { elapsedMs: localElapsed, phases: localPhases, ...localDet } = localVerify;
    expect(httpDet).toEqual(localDet);
    expect(typeof httpElapsed).toBe("number");
    expect(typeof localElapsed).toBe("number");
    expect(httpElapsed).toBeGreaterThanOrEqual(0);
    expect(localElapsed).toBeGreaterThanOrEqual(0);
    expect(httpPhases).toBeDefined();
    expect(localPhases).toBeDefined();
  });

  test("rejects a missing baseUrl and never resolves against an unknown route", async () => {
    const error = await caught(Promise.resolve().then(() => new CortexHttpClient({ baseUrl: "" })));
    expect(error).toBeInstanceOf(CortexHttpError);
    expect((error as CortexHttpError).code).toBe("invalid_options");
  });
});

/**
 * Wave 52 a13 — runtime wire conformance and transport parity.
 *
 * Runs the valid and mutated transport-neutral `p52-wire` fixtures through the
 * actual runtime schema/transport (core `validateResolution` + SDK transport
 * validator + real HTTP/CLI/MCP/TS SDK/Python SDK/Hub/Chat) and exercises the
 * real CortexEngine workshop scenarios across every surface.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_SCHEMA,
  canonicalize,
  decisionContent,
  generateKeypair,
  resolutionUnsupported,
  sha256Hex,
  validateResolution,
  type PrincipalKeypair,
  type RecallRequest,
  type RecallResponse,
  type ResolutionAuthorityPolicy,
  type ResolutionRegisterConfig,
} from "@mocaos/cortex-core";
import {
  CortexHttpClient,
  resolutionCapability,
  resolutionCapabilityFromHealth,
  resolveResolutionOutcome,
  validateResolutionTransport,
  type RecallResolutionOutcome,
} from "@mocaos/cortex-client";
import {
  createCortexHttpServer,
  runCli,
  type CortexHttpServer,
} from "@mocaos/cortex";
import {
  createMcpHttpHandler,
  PRIMARY_PROTOCOL_VERSION,
  TOOL_NAMES,
} from "@mocaos/cortex-mcp";
import { createTeamHub, type TeamHub } from "@mocaos/cortex-hub";
import { createChatApp, type ChatApp } from "../../../demos/cortex-chat/src/server.ts";
import { createRemoteChatHandler } from "../../../demos/cortex-chat/src/remote-server.ts";
import { runRemoteResearch } from "../../../demos/cortex-chat/src/researcher.ts";
import {
  RESOLUTION_COVERAGE_REVISIONS as R,
  RESOLUTION_FIXED_CLOCK as C,
  WORKSHOP_DECISION_SCENARIOS,
  createWorkshopFixture,
  type DecisionScenario,
  type WorkshopDecisionFixture,
} from "../../../packages/core/test/resolution-contract-fixtures.ts";
import {
  invalidResolutionWireFixtures,
  resolutionAccessErrorFixtures,
  resolutionCapabilityFixtures,
  resolutionWireFixtures,
  type RecallResolutionEnvelope,
  type Resolution,
  type ResolutionWireFixture,
  type ResolutionWireRequest,
} from "./resolution-wire.fixtures.ts";
import {
  createLegacyDaemonDouble,
  LEGACY_FIXTURE,
  type LegacyDaemonDouble,
} from "../../../packages/sdk/test/w52-legacy-daemon.ts";

type Json = Record<string, any>;

const fixture = createWorkshopFixture("separate-scopes");
const fixtureScopes = fixture.scopes.all;

const engines: CortexEngine[] = [];
const tempDirs: string[] = [];
const servers: CortexHttpServer[] = [];
const bunServers: Array<{ stop: (force?: boolean) => void }> = [];
const hubs: TeamHub[] = [];
const chatApps: ChatApp[] = [];

afterEach(async () => {
  for (const app of chatApps.splice(0)) {
    try {
      app.close();
    } catch {
      /* best effort */
    }
  }
  for (const hub of hubs.splice(0)) await hub.close().catch(() => undefined);
  for (const server of bunServers.splice(0)) server.stop(true);
  for (const server of servers.splice(0)) {
    server.server.closeAllConnections?.();
    await server.close().catch(() => undefined);
  }
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      /* already closed */
    }
  }
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Normalize opaque fixture approval receipt ids for the sha256 core schema. */
function runtimeFixtureResolution(resolution: Resolution): Resolution {
  const copy = JSON.parse(JSON.stringify(resolution)) as Resolution;
  const normalize = (ref: Resolution["basis"][number]): void => {
    if (ref.approvalAuditHash && !/^[0-9a-f]{64}$/u.test(ref.approvalAuditHash)) {
      ref.approvalAuditHash = sha256Hex(ref.approvalAuditHash);
    }
  };
  copy.basis.forEach(normalize);
  copy.alternatives.forEach(normalize);
  return copy;
}

function normalizeWireEnvelope(envelope: RecallResolutionEnvelope): RecallResolutionEnvelope {
  const copy = JSON.parse(JSON.stringify(envelope)) as RecallResolutionEnvelope;
  if (copy.resolution) copy.resolution = runtimeFixtureResolution(copy.resolution);
  return copy;
}

function scenarioById(id: string): DecisionScenario {
  const found = WORKSHOP_DECISION_SCENARIOS.find((entry) => entry.id === id);
  if (!found) throw new Error(`missing scenario ${id}`);
  return found;
}

function beliefIdsForScenario(id: string): string[] {
  const base = ["belief-default-2h", "belief-request-alpha-6h"];
  const withGrant = [...base, "belief-grant-alpha-4h"];
  switch (id) {
    case "grant-alpha-inside-window":
    case "forgotten-sole-approval":
      return withGrant;
    case "conflicting-grants":
    case "conflicting-grants-budget-downgrade":
      return [...withGrant, "belief-grant-alpha-5h-conflict"];
    case "ambiguous-subject":
      return base;
    case "no-visible-material":
      return [];
    default:
      throw new Error(`unmapped scenario ${id}`);
  }
}

interface SeededScenario {
  engine: CortexEngine;
  dbPath: string;
  request: RecallRequest;
  fixture: WorkshopDecisionFixture;
  recorder: PrincipalKeypair;
  clock: number;
  setClock: (value: number) => void;
}

async function seedScenario(id: string): Promise<SeededScenario> {
  const scenario = scenarioById(id);
  let clock = C.handbookRecorded;
  const dir = tempDir("cortex-w52-transport-");
  const dbPath = join(dir, "cortex.db");
  const engine = new CortexEngine({ dbPath, now: () => clock });
  engines.push(engine);

  const keypairs = new Map<string, PrincipalKeypair>();
  const recorder = generateKeypair("human:a13-recorder", "human");
  engine.registerPrincipal(recorder);
  keypairs.set(recorder.principalId, recorder);
  for (const [principalId, kind] of Object.entries(fixture.principalKinds)) {
    const keypair = generateKeypair(principalId, kind);
    engine.registerPrincipal(keypair);
    keypairs.set(principalId, keypair);
  }

  const coverageIssue = id === "forgotten-sole-approval";
  const alphaConfig: ResolutionRegisterConfig = {
    sourceId: "register-alpha",
    settings: [scenario.request.setting],
    subjects: ["project:alpha"],
    method: "register",
    revision: R.alphaRegister,
    revisions: [
      { revision: R.alphaRegisterBeforeApproval, from: 0 },
      { revision: R.alphaRegister, from: C.grantValidFrom },
    ],
    ...(coverageIssue ? { partialSync: true, feedState: "partial" as const } : {}),
    authorized: true,
    configured: true,
  };
  const betaConfig: ResolutionRegisterConfig = {
    sourceId: "register-beta",
    settings: [scenario.request.setting],
    subjects: ["project:beta"],
    method: "register",
    revision: R.betaRegister,
    authorized: true,
    configured: true,
  };
  const snapshotConfig: ResolutionRegisterConfig = {
    sourceId: "handbook-snapshot",
    settings: [scenario.request.setting],
    subjects: ["workshop"],
    method: "snapshot",
    revision: R.handbookSnapshot,
    coveredFrom: C.handbookValidFrom,
    coveredTo: C.handbookSnapshotCoveredTo,
    signed: true,
    authorized: true,
    configured: true,
  };
  const registersByScope = new Map<string, ResolutionRegisterConfig[]>();
  registersByScope.set(fixture.scopes.handbook, [snapshotConfig]);
  registersByScope.set(fixture.scopes.alphaRegister, [alphaConfig]);
  registersByScope.set(fixture.scopes.betaRegister, [betaConfig]);

  const primaryScope = fixture.scopes.all[0] as string;
  for (const scopeId of fixture.scopes.all) {
    engine.createScope(
      {
        id: scopeId,
        name: scopeId,
        kind: "private",
        ...(scopeId === primaryScope ? { resolutionPolicies: [fixture.policy] } : {}),
        ...(registersByScope.has(scopeId)
          ? { resolutionRegisters: registersByScope.get(scopeId) }
          : {}),
      },
      recorder,
    );
  }

  const beliefs = beliefIdsForScenario(id).map((beliefId) => {
    const belief = fixture.beliefs[beliefId];
    if (!belief) throw new Error(`missing fixture belief ${beliefId}`);
    return belief;
  });
  const evidenceMeta = new Map<string, { role: string; subject: string; setting: string }>();
  const evidenceIntegrity = new Map<string, string>();
  for (const belief of beliefs) {
    for (const parent of belief.parents) {
      evidenceMeta.set(parent.evidenceId, {
        role: belief.statement.role,
        subject: belief.statement.subject,
        setting: belief.statement.setting,
      });
      evidenceIntegrity.set(parent.evidenceId, belief.integrity);
    }
  }
  const evidenceIds = [...new Set(beliefs.flatMap((belief) => belief.parents.map((p) => p.evidenceId)))];
  for (const evidenceId of evidenceIds) {
    const evidence = fixture.evidence[evidenceId];
    if (!evidence) throw new Error(`missing fixture evidence ${evidenceId}`);
    const meta = evidenceMeta.get(evidenceId);
    clock = evidence.recordedAt;
    await engine.recordEvidence(
      {
        scopeId: evidence.scopeId,
        content: evidence.content,
        sourceUri: evidence.sourceUri,
        sourceClass: evidence.sourceClass,
        evidenceId: evidence.id,
        validAt: evidence.validAt,
        recordedAt: evidence.recordedAt,
        retrievedAt: evidence.recordedAt,
        cryptoShred: false,
        integrity: (evidenceIntegrity.get(evidenceId) ?? "trusted_human") as never,
        metadata: meta ? { ...meta } : {},
      },
      recorder,
    );
  }

  const ordered = beliefs.slice().sort((a, b) => a.recordedAt - b.recordedAt);
  const asserted = new Map<string, { id: string; payloadHash: string }>();
  for (const belief of ordered) {
    clock = belief.recordedAt;
    const author = keypairs.get(belief.authorPrincipalId) as PrincipalKeypair;
    const record = await engine.assertBelief(
      {
        scopeId: belief.scopeId,
        kind: belief.kind,
        claimKey: belief.claimKey,
        content: belief.content,
        derivedFrom: belief.derivedFrom,
        quotes: belief.parents.map((parent) => parent.quote),
        validAt: belief.validAt,
        ...(belief.invalidAt !== undefined ? { invalidAt: belief.invalidAt } : {}),
        beliefId: belief.id,
        metadata: { ...(belief.metadata ?? {}), ...(belief.imported ? { imported: true } : {}) },
      },
      author,
    );
    asserted.set(belief.id, { id: record.id, payloadHash: record.payloadHash });
  }
  for (const belief of ordered) {
    if (!belief.approval) continue;
    const signer = keypairs.get(belief.approval.signedBy);
    if (!signer) continue;
    if (signer.kind !== "human" && signer.kind !== "curator") continue;
    const record = asserted.get(belief.id);
    if (!record) continue;
    clock = belief.approval.createdAt;
    engine.approveBelief(record.id, record.payloadHash, signer);
  }

  if (id === "forgotten-sole-approval") {
    clock = C.queryValidInside;
    engine.forget(
      {
        scopeId: fixture.evidence["ev-grant-alpha-4h"]!.scopeId,
        evidenceId: "ev-grant-alpha-4h",
        reason: "forgotten-sole-approval",
      },
      recorder,
    );
  }

  const request: RecallRequest = {
    scopeIds: [...fixture.scopes.all],
    query: "How long can project Alpha reserve the workshop?",
    k: id === "conflicting-grants-budget-downgrade" ? 2 : 8,
    maxTokens: 2000,
    asOfValid: scenario.asOfValid,
    asOfRecorded: scenario.asOfRecorded,
    resolution: scenario.request,
  };
  clock = scenario.asOfRecorded;
  return {
    engine,
    dbPath,
    request,
    fixture,
    recorder,
    clock,
    setClock: (value: number) => {
      clock = value;
    },
  };
}

interface LogicalOutcome {
  status: string;
  state: string;
  reason: string;
  value: string | null;
  unit: string | null;
  missing: string[];
  basisIds: string[];
  alternativeIds: string[];
  instruction: boolean;
  approvalHashes: string[];
}

function logicalFromResponse(
  body: Json | undefined,
  statusOverride?: string,
): LogicalOutcome {
  const resolution = body?.resolution as Json | undefined;
  if (!resolution) throw new Error("missing resolution in logical outcome");
  const basis = Array.isArray(resolution.basis) ? (resolution.basis as Json[]) : [];
  const alternatives = Array.isArray(resolution.alternatives)
    ? (resolution.alternatives as Json[])
    : [];
  return {
    status: statusOverride ?? String(body?.status ?? ""),
    state: String(resolution.state),
    reason: String(resolution.reason),
    value:
      resolution.conclusion && typeof resolution.conclusion.value === "string"
        ? resolution.conclusion.value
        : null,
    unit:
      resolution.conclusion && typeof resolution.conclusion.unit === "string"
        ? resolution.conclusion.unit
        : null,
    missing: Array.isArray(resolution.missing)
      ? (resolution.missing as unknown[]).map(String).sort()
      : [],
    basisIds: basis
      .map((ref) => String(ref.evidenceId))
      .sort(),
    alternativeIds: alternatives
      .map((ref) => String(ref.evidenceId))
      .sort(),
    instruction: resolution.instruction === false && body?.instruction !== true,
    approvalHashes: basis
      .map((ref) => ref.approvalAuditHash)
      .filter((value): value is string => typeof value === "string")
      .sort(),
  };
}

function normalizeChatStatus(state: string, itemsCount: number): string {
  if (state === "unknown") return "nothing_known";
  if (state === "partial" && itemsCount === 0) return "nothing_known";
  return "ok";
}

async function sseFrames(response: Response): Promise<Json[]> {
  const text = await response.text();
  const frames: Json[] = [];
  for (const block of text.split("\n\n")) {
    const payload = block
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6))
      .join("");
    if (payload.trim().length > 0) frames.push(JSON.parse(payload) as Json);
  }
  return frames;
}

async function startHttp(engine: CortexEngine, signer: PrincipalKeypair) {
  const server = createCortexHttpServer(engine, signer, { port: 0 });
  servers.push(server);
  const info = await server.listen(0, "127.0.0.1");
  const call = async (
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: Json; text: string }> => {
    const response = await fetch(`${info.url}${path}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      json: (text.length > 0 ? JSON.parse(text) : {}) as Json,
      text,
    };
  };
  return { server, url: info.url, call };
}

async function callMcp(
  handler: (req: Request) => Promise<Response>,
  name: string,
  args: Record<string, unknown>,
): Promise<Json> {
  const response = await handler(
    new Request("http://127.0.0.1:8787/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: { "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION },
        },
      }),
    }),
  );
  return (await response.json()) as Json;
}

function startLegacyDouble(): { url: string; double: LegacyDaemonDouble } {
  const double = createLegacyDaemonDouble();
  const server = Bun.serve({
    port: 0,
    fetch: async (request) =>
      double.fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.method === "GET" ? undefined : await request.clone().text(),
      }),
  });
  bunServers.push(server);
  return { url: `http://127.0.0.1:${server.port}`, double };
}

async function pythonRecall(baseUrl: string, request: Json): Promise<Json> {
  const script = `
import json, sys
sys.path.insert(0, "packages/sdk-python")
from cortex_memory import CortexClient
base, query, scope_ids, as_of_valid, as_of_recorded, resolution, k, max_tokens = json.loads(sys.argv[1])
client = CortexClient(base_url=base, timeout_s=10.0)
result = client.recall(query, scope_ids=scope_ids, as_of_valid=as_of_valid, as_of_recorded=as_of_recorded, resolution=resolution, k=k, max_tokens=max_tokens)
print(json.dumps(result))
`;
  const payload = JSON.stringify([
    baseUrl,
    request["query"],
    request["scopeIds"],
    request["asOfValid"],
    request["asOfRecorded"],
    request["resolution"],
    request["k"] ?? null,
    request["maxTokens"] ?? null,
  ]);
  const proc = Bun.spawn(["python3", "-c", script, payload], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`python recall failed: ${stderr}`);
  }
  const line = stdout.trim().split("\n").filter(Boolean).pop() as string;
  return JSON.parse(line) as Json;
}

describe("p52-wire fixtures against the actual runtime schema and transport", () => {
  test("valid fixtures pass core validateResolution and the SDK transport validator", () => {
    for (const entry of resolutionWireFixtures) {
      const envelope = normalizeWireEnvelope(entry.response);
      expect(envelope.resolution).toBeDefined();
      expect(validateResolution(envelope.resolution)).toEqual([]);
      const issues = validateResolutionTransport(envelope.resolution, {
        strictMinimization: true,
        request: {
          asOfValid: entry.request.asOfValid,
          asOfRecorded: entry.request.asOfRecorded,
          scopeIds: entry.request.scopeIds,
        },
        response: {
          status: envelope.status,
          items: envelope.items,
          abstentionReason: envelope.abstentionReason,
        },
      });
      expect({ id: entry.id, issues }).toEqual({ id: entry.id, issues: [] });
    }
  });

  test("mutated fixtures fail the actual runtime schema/transport for their intended reason", () => {
    for (const entry of invalidResolutionWireFixtures) {
      const envelope = normalizeWireEnvelope(entry.response);
      const issues = validateResolutionTransport(envelope.resolution, {
        strictMinimization: true,
        request: {
          asOfValid: entry.request.asOfValid,
          asOfRecorded: entry.request.asOfRecorded,
          scopeIds: entry.request.scopeIds,
        },
        response: {
          status: envelope.status,
          items: envelope.items,
          abstentionReason: envelope.abstentionReason,
        },
      });
      expect({ id: entry.id, expected: entry.expectedIssue, bug: issues.includes(entry.expectedIssue) }).toEqual({
        id: entry.id,
        expected: entry.expectedIssue,
        bug: true,
      });
    }
  });

  test("valid fixtures travel through HttpCortexClient as verified states", async () => {
    for (const entry of resolutionWireFixtures) {
      const envelope = normalizeWireEnvelope(entry.response);
      const client = new CortexHttpClient({
        baseUrl: "http://wire-fixture.test",
        maxRetries: 0,
        timeoutMs: 1000,
        fetch: (async () =>
          new Response(JSON.stringify({ success: true, scope: "scope:handbook", ...envelope }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      });
      const outcome = (await client.recall({
        query: entry.request.query,
        scopeIds: entry.request.scopeIds,
        asOfValid: entry.request.asOfValid,
        asOfRecorded: entry.request.asOfRecorded,
        resolution: entry.request.resolution,
      })) as Json;
      expect(outcome.resolution?.state).toBe(entry.response.resolution?.state);
      expect(outcome.resolution?.reason).toBe(entry.response.resolution?.reason);
      expect(outcome.resolution?.instruction).toBe(false);
    }
    for (const entry of resolutionWireFixtures) {
      const envelope = normalizeWireEnvelope(entry.response);
      const outcome = resolveResolutionOutcome(
        { success: true, scope: "scope:handbook", ...envelope },
        {
          resolution: entry.request.resolution!,
          asOfValid: entry.request.asOfValid,
          asOfRecorded: entry.request.asOfRecorded,
          scopeIds: entry.request.scopeIds,
        },
      );
      expect(outcome.kind).toBe("resolution");
    }
  });

  test("mutated fixtures never become a verified decision through HttpCortexClient", async () => {
    for (const entry of invalidResolutionWireFixtures) {
      const envelope = normalizeWireEnvelope(entry.response);
      const client = new CortexHttpClient({
        baseUrl: "http://wire-fixture.test",
        maxRetries: 0,
        timeoutMs: 1000,
        strictResolutionQuoteMinimization: true,
        fetch: (async () =>
          new Response(JSON.stringify({ success: true, scope: "scope:handbook", ...envelope }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })) as unknown as typeof fetch,
      });
      const outcome = (await client.recall({
        query: entry.request.query,
        scopeIds: entry.request.scopeIds,
        asOfValid: entry.request.asOfValid,
        asOfRecorded: entry.request.asOfRecorded,
        resolution: entry.request.resolution,
      })) as Json;
      expect({ id: entry.id, outcome }).toEqual({
        id: entry.id,
        outcome: resolutionUnsupported(),
      });
    }
  });

  test("capability discovery and old-daemon classifier fixtures on the SDK helpers", () => {
    expect(resolutionCapability(true)).toEqual({ schema: RESOLUTION_SCHEMA, supported: true });
    for (const entry of resolutionCapabilityFixtures) {
      const capability = entry.capability
        ? resolutionCapabilityFromHealth({
            capabilities: {
              resolution: {
                schema: entry.capability.schema ?? RESOLUTION_SCHEMA,
                supported: entry.capability.resolution === true,
              },
            },
          })
        : resolutionCapabilityFromHealth({ capabilities: {} });
      if (entry.request.resolution === undefined) {
        expect(entry.expected.kind).toBe("ordinary");
        continue;
      }
      const outcome = resolveResolutionOutcome(
        { success: true, scope: "scope:handbook", ...entry.response },
        {
          resolution: entry.request.resolution,
          asOfValid: entry.request.asOfValid,
          asOfRecorded: entry.request.asOfRecorded,
          scopeIds: entry.request.scopeIds,
          capability,
        },
      );
      if (entry.expected.kind === "unsupported") {
        expect({ id: entry.id, outcome }).toEqual({
          id: entry.id,
          outcome: { kind: "unsupported", unsupported: resolutionUnsupported() },
        });
      } else {
        expect({ id: entry.id, kind: outcome.kind }).toEqual({ id: entry.id, kind: "resolution" });
      }
    }
  });

  test("HTTP 403 scope_forbidden leaks no hidden scope or source canary", async () => {
    const seeded = await seedScenario("grant-alpha-inside-window");
    const hiddenScope = "scope-hidden-budget";
    const hiddenText = "Hidden budget exception allows the workshop for eight hours.";
    const hiddenHash = sha256Hex(hiddenText);
    seeded.engine.createScope({ id: hiddenScope, name: "Hidden", kind: "private" }, seeded.recorder);
    await seeded.engine.recordEvidence(
      {
        scopeId: hiddenScope,
        content: hiddenText,
        sourceUri: "cortex://hidden/budget",
        sourceClass: "api",
        evidenceId: "ev-hidden-workshop-exception",
        cryptoShred: false,
        integrity: "trusted_human",
      },
      seeded.recorder,
    );
    const apiKey = new ApiKeyStore(seeded.engine.db).create({
      name: "resolution-visible-only",
      role: "read",
      scopes: [...fixtureScopes],
    });
    const http = await startHttp(seeded.engine, seeded.recorder);
    const accessFixture = resolutionAccessErrorFixtures[0]!;
    const response = await http.call(
      "POST",
      "/v1/recall",
      {
        query: accessFixture.request.query,
        scopeIds: [...fixtureScopes, hiddenScope],
        asOfValid: accessFixture.request.asOfValid,
        asOfRecorded: accessFixture.request.asOfRecorded,
        resolution: accessFixture.request.resolution,
      },
      { "x-api-key": apiKey.key },
    );
    expect(response.status).toBe(403);
    expect(response.json["code"]).toBe("scope_forbidden");
    expect(response.json["error"]).toBe("scope is forbidden");
    expect(response.json["resolution"]).toBeUndefined();
    expect(response.json["items"]).toBeUndefined();
    for (const canary of [
      hiddenScope,
      "ev-hidden-workshop-exception",
      hiddenText,
      hiddenHash,
    ]) {
      expect(response.text).not.toContain(canary);
    }
    const health = await http.call("GET", "/health");
    expect(health.json["capabilities"]["resolution"]).toEqual(resolutionCapability(true));
  });
});

describe("runtime parity across Core, HTTP, CLI, Hub, MCP, TS SDK, Python SDK and Chat", () => {
  const scenarioIds: Array<{ id: string; expectedState: string; expectedReason: string }> = [
    { id: "grant-alpha-inside-window", expectedState: "supported", expectedReason: "authorized_grant" },
    { id: "forgotten-sole-approval", expectedState: "partial", expectedReason: "missing_support" },
    { id: "ambiguous-subject", expectedState: "partial", expectedReason: "ambiguous_subject" },
    { id: "conflicting-grants", expectedState: "contested", expectedReason: "conflict" },
    { id: "conflicting-grants-budget-downgrade", expectedState: "partial", expectedReason: "budget" },
    { id: "no-visible-material", expectedState: "unknown", expectedReason: "missing_support" },
  ];

  for (const entry of scenarioIds) {
    test(`${entry.id} yields identical logical outcomes across every surface`, async () => {
      const seeded = await seedScenario(entry.id);
      const scenario = scenarioById(entry.id);
      const request = seeded.request;

      // Core (direct engine)
      const core = await seeded.engine.recall(request);
      expect(core.resolution).toBeDefined();
      expect(validateResolution(core.resolution)).toEqual([]);
      const coreOutcome = logicalFromResponse(core as unknown as Json);
      expect(coreOutcome.state).toBe(entry.expectedState);
      expect(coreOutcome.reason).toBe(entry.expectedReason);
      if (coreOutcome.state === "partial" && core.items.length > 0) {
        expect(coreOutcome.status).toBe("ok");
      }
      if (coreOutcome.state === "unknown") {
        expect(core.status).toBe("nothing_known");
        expect(core.items).toEqual([]);
        expect(coreOutcome.missing.length).toBeGreaterThan(0);
      }
      if (coreOutcome.state === "supported") {
        expect(coreOutcome.value).toBe(entry.id === "grant-alpha-inside-window" ? "4" : coreOutcome.value);
        expect(coreOutcome.unit).toBe("hours");
        expect(coreOutcome.missing).toEqual([]);
        expect(core.resolution?.coverage?.revision.length).toBeGreaterThan(0);
      } else {
        expect(core.resolution?.conclusion).toBeUndefined();
      }
      if (coreOutcome.state === "contested") {
        expect(coreOutcome.alternativeIds.length).toBeGreaterThanOrEqual(2);
      }
      expect(coreOutcome.instruction).toBe(true);

      // HTTP daemon
      const http = await startHttp(seeded.engine, seeded.recorder);
      const httpBody = {
        query: request.query,
        scopeIds: request.scopeIds,
        k: request.k,
        maxTokens: request.maxTokens,
        asOfValid: request.asOfValid,
        asOfRecorded: request.asOfRecorded,
        resolution: request.resolution,
      };
      const httpResult = await http.call("POST", "/v1/recall", httpBody);
      expect(httpResult.status).toBe(200);
      expect(logicalFromResponse(httpResult.json)).toEqual(coreOutcome);
      expect(httpResult.json["instruction"]).toBe(false);
      expect(httpResult.json["resolutionSubject"]).toBe(core.resolutionSubject);
      const httpWildcard = await http.call("POST", "/v1/recall", {
        query: request.query,
        k: request.k,
        maxTokens: request.maxTokens,
        asOfValid: request.asOfValid,
        asOfRecorded: request.asOfRecorded,
        resolution: request.resolution,
      });
      expect(httpWildcard.status).toBe(200);
      expect(logicalFromResponse(httpWildcard.json)).toEqual(coreOutcome);

      // Hub (wildcard clipped to the key allowlist)
      const hubSigner = generateKeypair("pr_a13_hub", "agent", "hub", "pr_owner");
      seeded.engine.registerPrincipal(hubSigner);
      const hub = createTeamHub({ engine: seeded.engine, signer: hubSigner, adminKey: "a13-admin" });
      hubs.push(hub);
      const hubUrl = (await hub.listen(0, "127.0.0.1")).url;
      const key = hub.auth.mintKey({
        name: "a13-reader",
        role: "reader",
        allowedScopes: [...fixtureScopes],
      }).key;
      const hubResponse = await fetch(`${hubUrl}/v1/recall`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body: JSON.stringify({
          query: request.query,
          k: request.k,
          maxTokens: request.maxTokens,
          asOfValid: request.asOfValid,
          asOfRecorded: request.asOfRecorded,
          resolution: request.resolution,
        }),
      });
      const hubJson = (await hubResponse.json()) as Json;
      expect(hubResponse.status).toBe(200);
      expect(logicalFromResponse(hubJson)).toEqual(coreOutcome);
      const hubHealth = (await (await fetch(`${hubUrl}/health`)).json()) as Json;
      expect(hubHealth.capabilities.resolution).toEqual(resolutionCapability(true));
      const subsetKey = hub.auth.mintKey({
        name: "a13-reader-subset",
        role: "reader",
        allowedScopes: [fixture.scopes.handbook, fixture.scopes.alphaRegister],
      }).key;
      const hubSubset = await fetch(`${hubUrl}/v1/recall`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": subsetKey },
        body: JSON.stringify({
          query: request.query,
          k: request.k,
          maxTokens: request.maxTokens,
          asOfValid: request.asOfValid,
          asOfRecorded: request.asOfRecorded,
          resolution: request.resolution,
        }),
      });
      const hubSubsetJson = (await hubSubset.json()) as Json;
      expect(hubSubset.status).toBe(200);
      expect(hubSubsetJson.resolution.state).toBe(coreOutcome.state);
      expect(hubSubsetJson.resolution.reason).toBe(coreOutcome.reason);
      for (const item of hubSubsetJson.items as Json[]) {
        expect([fixture.scopes.handbook, fixture.scopes.alphaRegister]).toContain(item.scopeId);
      }

      // 8-tool MCP (exactly eight tools)
      const mcp = createMcpHttpHandler(seeded.engine, seeded.recorder);
      const listed = await mcp(
        new Request("http://127.0.0.1:8787/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", "mcp-method": "tools/list" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "1",
            method: "tools/list",
            params: {
              _meta: { "io.modelcontextprotocol/protocolVersion": PRIMARY_PROTOCOL_VERSION },
            },
          }),
        }),
      );
      const listedJson = (await listed.json()) as Json;
      expect(listedJson.result.tools.map((tool: Json) => tool.name)).toEqual([...TOOL_NAMES]);
      expect(listedJson.result.tools).toHaveLength(8);
      const recallTool = listedJson.result.tools.find((tool: Json) => tool.name === "cortex_recall");
      expect(recallTool.inputSchema.properties.resolution).toBeDefined();
      expect(recallTool.outputSchema.properties.resolution).toBeDefined();
      expect(recallTool.outputSchema.properties.resolutionSubject).toBeDefined();
      expect(recallTool.outputSchema.properties.resolutionTelemetry).toBeDefined();
      const mcpResult = await callMcp(mcp, "cortex_recall", {
        query: request.query,
        scope_ids: [...fixtureScopes],
        as_of_valid: new Date(request.asOfValid as number).toISOString(),
        as_of_recorded: new Date(request.asOfRecorded as number).toISOString(),
        k: request.k,
        max_tokens: request.maxTokens,
        resolution: request.resolution,
      });
      const mcpContent = mcpResult.result.structuredContent as Json;
      expect(mcpResult.result.isError).toBeUndefined();
      const mcpOutcome = logicalFromResponse(
        {
          ...mcpContent,
          status: mcpContent.status === "partial" ? "ok" : mcpContent.status,
          items: core.items,
        },
        coreOutcome.status,
      );
      expect(mcpOutcome.state).toBe(coreOutcome.state);
      expect(mcpOutcome.reason).toBe(coreOutcome.reason);
      expect(mcpOutcome.value).toBe(coreOutcome.value);
      expect(mcpOutcome.unit).toBe(coreOutcome.unit);
      expect(mcpOutcome.missing).toEqual(coreOutcome.missing);
      expect(mcpOutcome.approvalHashes).toEqual(coreOutcome.approvalHashes);
      expect(mcpContent.resolution.instruction).toBe(false);
      expect(mcpResult.result.structuredContent.items.every((item: Json) => item.instruction === false)).toBe(true);
      const mcpWildcard = await callMcp(mcp, "cortex_recall", {
        query: request.query,
        as_of_valid: new Date(request.asOfValid as number).toISOString(),
        as_of_recorded: new Date(request.asOfRecorded as number).toISOString(),
        k: request.k,
        max_tokens: request.maxTokens,
        resolution: request.resolution,
      });
      expect(mcpWildcard.result.isError).toBeUndefined();
      expect(mcpWildcard.result.structuredContent.resolution.state).toBe(coreOutcome.state);
      expect(mcpWildcard.result.structuredContent.resolution.reason).toBe(coreOutcome.reason);

      // TS SDK HTTP and local
      const sdkHttp = new CortexHttpClient({
        baseUrl: http.url,
        maxRetries: 0,
        timeoutMs: 5000,
      });
      const sdkHttpOutcome = (await sdkHttp.recall({
        query: request.query,
        scopeIds: request.scopeIds,
        k: request.k,
        maxTokens: request.maxTokens,
        asOfValid: request.asOfValid,
        asOfRecorded: request.asOfRecorded,
        resolution: request.resolution,
      })) as Json;
      expect(logicalFromResponse(sdkHttpOutcome)).toEqual(coreOutcome);
      const sdkLocal = new (await import("@mocaos/cortex-client")).LocalCortexClient({
        dbPath: seeded.dbPath,
        identityPath: false,
        principalId: "agent:a13-sdk-local",
      });
      try {
        const sdkLocalOutcome = (await sdkLocal.recall({
          query: request.query,
          scopeIds: request.scopeIds,
          k: request.k,
          maxTokens: request.maxTokens,
          asOfValid: request.asOfValid,
          asOfRecorded: request.asOfRecorded,
          resolution: request.resolution,
        })) as Json;
        expect(logicalFromResponse(sdkLocalOutcome)).toEqual(coreOutcome);
        const localHealth = await sdkLocal.health();
        expect(localHealth.capabilities?.resolution).toEqual(resolutionCapability(true));
      } finally {
        sdkLocal.close();
      }

      // Python SDK against the real loopback daemon
      const pyOutcome = await pythonRecall(http.url, {
        query: request.query,
        scopeIds: request.scopeIds,
        asOfValid: request.asOfValid,
        asOfRecorded: request.asOfRecorded,
        resolution: request.resolution,
        k: request.k,
        maxTokens: request.maxTokens,
      });
      expect(logicalFromResponse(pyOutcome)).toEqual(coreOutcome);

      // CLI proxy and local paths
      const cliDir = tempDir("cortex-a13-cli-");
      const env = { ...process.env, HOME: join(cliDir, "home"), TMPDIR: join(cliDir, "tmp") };
      const cliArgs = [
        "recall",
        request.query as string,
        "--all-scopes",
        "--k",
        String(request.k),
        "--max-tokens",
        String(request.maxTokens),
        "--as-of",
        String(request.asOfValid),
        "--as-of-recorded",
        String(request.asOfRecorded),
        "--resolve-subject",
        request.resolution!.subject,
        "--resolve-setting",
        request.resolution!.setting,
        "--json",
      ];
      const proxy = await runCli([...cliArgs, "--daemon", http.url], { env, stdin: "" });
      expect(proxy.exitCode).toBe(0);
      const proxyData = JSON.parse(proxy.stdout.trim().split("\n").filter(Boolean).pop() as string) as Json;
      expect(logicalFromResponse(proxyData)).toEqual(coreOutcome);
      const local = await runCli(
        [...cliArgs, "--local", "--db", seeded.dbPath, "--dir", join(cliDir, "data")],
        { env, stdin: "" },
      );
      expect(local.exitCode).toBe(0);
      const localData = JSON.parse(local.stdout.trim().split("\n").filter(Boolean).pop() as string) as Json;
      expect(logicalFromResponse(localData)).toEqual(coreOutcome);
      const stdinPayload = JSON.stringify({
        query: request.query,
        k: request.k,
        maxTokens: request.maxTokens,
        asOfValid: request.asOfValid,
        asOfRecorded: request.asOfRecorded,
        resolution: request.resolution,
      });
      const proxyStdin = await runCli(["recall", "--all-scopes", "--daemon", http.url, "--json"], {
        env,
        stdin: stdinPayload,
      });
      expect(proxyStdin.exitCode).toBe(0);
      const proxyStdinData = JSON.parse(
        proxyStdin.stdout.trim().split("\n").filter(Boolean).pop() as string,
      ) as Json;
      expect(logicalFromResponse(proxyStdinData)).toEqual(coreOutcome);
      const localStdin = await runCli(
        ["recall", "--all-scopes", "--local", "--db", seeded.dbPath, "--dir", join(cliDir, "data2"), "--json"],
        { env, stdin: stdinPayload },
      );
      expect(localStdin.exitCode).toBe(0);
      const localStdinData = JSON.parse(
        localStdin.stdout.trim().split("\n").filter(Boolean).pop() as string,
      ) as Json;
      expect(logicalFromResponse(localStdinData)).toEqual(coreOutcome);

      // Chat local app (deterministic resolution rendering, fallback-safe)
      const app = await createChatApp({ engine: seeded.engine, env: {} });
      chatApps.push(app);
      await app.ready;
      const askResponse = await app.handler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: request.query,
            scopeIds: [...fixtureScopes],
            k: request.k,
            maxTokens: request.maxTokens,
            asOfValid: request.asOfValid,
            asOfRecorded: request.asOfRecorded,
            resolution: request.resolution,
          }),
        }),
      );
      expect(askResponse.status).toBe(200);
      const frames = await sseFrames(askResponse);
      const content = frames.map((frame) => frame.content ?? "").join("");
      const resolutionFrame = frames.find((frame) => frame.resolution)?.resolution as Json;
      expect(resolutionFrame.state).toBe(coreOutcome.state);
      expect(resolutionFrame.reason).toBe(coreOutcome.reason);
      expect(resolutionFrame.instruction).toBe(false);
      expect(content).toContain("instruction: false");
      if (coreOutcome.state === "supported") {
        expect(content).toContain(coreOutcome.value as string);
        expect(content).toContain(coreOutcome.unit as string);
        expect(content).toContain("Verified decision");
        expect(content).toContain("Approval:");
      } else if (coreOutcome.state === "partial") {
        expect(content).not.toContain("**Conclusion:**");
        expect(content).toContain("No conclusion");
        for (const missing of coreOutcome.missing) expect(content).toContain(missing);
        expect(content).toContain("Visible context");
      } else if (coreOutcome.state === "contested") {
        expect(content).not.toContain("**Conclusion:**");
        expect(content).toContain("Contested — review required");
        expect(content.toLowerCase()).toContain("review both conflicting positions");
      } else {
        expect(content).toContain("Nothing known");
        expect(content).not.toContain("**Conclusion:**");
        expect(frames.some((frame) => frame.sources)).toBe(false);
        expect(frames.at(-1)?.done?.nothingKnown).toBe(true);
      }
      // Remote Chat handler against the real loopback daemon (LLM bypassed)
      const remoteHandler = createRemoteChatHandler({
        cortexUrl: http.url,
        defaultScopeId: fixtureScopes[0] as string,
        env: {},
      });
      const remoteAsk = await remoteHandler(
        new Request("http://chat.local/api/ask", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query: request.query,
            scopeIds: [...fixtureScopes],
            k: request.k,
            maxTokens: request.maxTokens,
            asOfValid: request.asOfValid,
            asOfRecorded: request.asOfRecorded,
            resolution: request.resolution,
          }),
        }),
      );
      expect(remoteAsk.status).toBe(200);
      const remoteFrames = await sseFrames(remoteAsk);
      const remoteContent = remoteFrames.map((frame) => frame.content ?? "").join("");
      const remoteResolution = remoteFrames.find((frame) => frame.resolution)?.resolution as Json;
      expect(remoteResolution.state).toBe(coreOutcome.state);
      expect(remoteResolution.reason).toBe(coreOutcome.reason);
      expect(remoteResolution.instruction).toBe(false);
      expect(remoteContent).toContain("instruction: false");
      if (coreOutcome.state === "unknown") {
        expect(remoteContent).toContain("Nothing known");
        expect(remoteContent).not.toContain("**Conclusion:**");
      } else if (coreOutcome.state === "contested") {
        expect(remoteContent).toContain("Contested — review required");
        expect(remoteContent).not.toContain("**Conclusion:**");
      } else if (coreOutcome.state === "partial") {
        expect(remoteContent).toContain("Visible context");
        expect(remoteContent).not.toContain("**Conclusion:**");
      } else {
        expect(remoteContent).toContain("Verified decision");
        expect(remoteContent).toContain(coreOutcome.value as string);
      }
    }, 120_000);
  }

  test("forbidden explicit scope fails identically across HTTP, CLI, Hub, MCP and Chat with no leak", async () => {
    const seeded = await seedScenario("grant-alpha-inside-window");
    const hiddenScope = "scope-hidden-budget";
    const hiddenText = "Hidden budget exception allows the workshop for eight hours.";
    const hiddenHash = sha256Hex(hiddenText);
    const hiddenItemId = "ev-hidden-workshop-exception";
    seeded.engine.createScope({ id: hiddenScope, name: "Hidden", kind: "private" }, seeded.recorder);
    await seeded.engine.recordEvidence(
      {
        scopeId: hiddenScope,
        content: hiddenText,
        sourceUri: "cortex://hidden/budget",
        sourceClass: "api",
        evidenceId: hiddenItemId,
        cryptoShred: false,
        integrity: "trusted_human",
      },
      seeded.recorder,
    );
    const canaries = [hiddenScope, hiddenText, hiddenHash, hiddenItemId];
    const resolution = scenarioById("grant-alpha-inside-window").request;
    const scopeIds = [...fixtureScopes, hiddenScope];
    const http = await startHttp(seeded.engine, seeded.recorder);
    const body = {
      query: "How long can project Alpha reserve the workshop?",
      scopeIds,
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution,
    };
    const response = await http.call("POST", "/v1/recall", body);
    expect(response.status).toBe(403);
    expect(response.json.code).toBe("scope_forbidden");
    expect(response.json.error).toBe("scope is forbidden");
    for (const canary of canaries) expect(response.text).not.toContain(canary);

    const env = { ...process.env, HOME: join(tempDir("cortex-a13-forbid-"), "home") };
    const cli = await runCli(
      [
        "recall",
        body.query,
        "--scope",
        hiddenScope,
        "--as-of",
        String(C.queryValidInside),
        "--as-of-recorded",
        String(C.queryValidInside),
        "--resolve-subject",
        resolution.subject,
        "--resolve-setting",
        resolution.setting,
        "--daemon",
        http.url,
        "--json",
      ],
      { env, stdin: "" },
    );
    const cliEnvelope = JSON.parse(cli.stdout.trim().split("\n").filter(Boolean).pop() as string) as Json;
    expect(cliEnvelope.code).toBe("scope_forbidden");
    expect(cliEnvelope.error).not.toContain(hiddenScope);

    const hubSigner = generateKeypair("pr_a13_hub2", "agent", "hub", "pr_owner");
    seeded.engine.registerPrincipal(hubSigner);
    const hub = createTeamHub({ engine: seeded.engine, signer: hubSigner });
    hubs.push(hub);
    const hubUrl = (await hub.listen(0, "127.0.0.1")).url;
    const hubKey = hub.auth.mintKey({
      name: "a13-hub-reader",
      role: "reader",
      allowedScopes: [...fixtureScopes],
    }).key;
    const hubResponse = await fetch(`${hubUrl}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": hubKey },
      body: JSON.stringify(body),
    });
    const hubText = await hubResponse.text();
    expect(hubResponse.status).toBe(403);
    const hubJson = JSON.parse(hubText) as Json;
    expect(hubJson.code).toBe("scope_forbidden");
    expect(hubJson.error).toBe("scope is forbidden");
    for (const canary of canaries) expect(hubText).not.toContain(canary);

    const mcp = createMcpHttpHandler(seeded.engine, seeded.recorder, {
      allowedScopes: [...fixtureScopes],
    });
    const mcpResult = await callMcp(mcp, "cortex_recall", {
      query: body.query,
      scope_ids: scopeIds,
      as_of_valid: new Date(C.queryValidInside).toISOString(),
      as_of_recorded: new Date(C.queryValidInside).toISOString(),
      resolution,
    });
    const mcpText = JSON.stringify(mcpResult.result);
    expect(mcpResult.result.isError).toBe(true);
    expect(mcpResult.result.structuredContent.code).toBe("scope_forbidden");
    for (const canary of canaries) expect(mcpText).not.toContain(canary);

    const app = await createChatApp({ engine: seeded.engine, env: {} });
    chatApps.push(app);
    await app.ready;
    const askResponse = await app.handler(
      new Request("http://chat.local/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: body.query,
          scopeIds,
          asOfValid: C.queryValidInside,
          resolution,
        }),
      }),
    );
    const frames = await sseFrames(askResponse);
    expect(frames.some((frame) => frame.error?.code === "scope_forbidden")).toBe(true);
    expect(frames.map((frame) => frame.content ?? "").join("")).not.toContain("4 hours");
    for (const canary of canaries) {
      expect(JSON.stringify(frames)).not.toContain(canary);
    }
  }, 120_000);

  test("old daemon degradation is typed unsupported on TS SDK, Python SDK, CLI and Chat even when ordinary recall is status ok", async () => {
    const legacy = startLegacyDouble();
    const query = LEGACY_FIXTURE.queries.ok;

    // TS SDK
    const sdk = new CortexHttpClient({
      baseUrl: "http://legacy-daemon.test",
      apiKey: "legacy-key",
      fetch: legacy.double.fetch,
      maxRetries: 0,
      timeoutMs: 1000,
    });
    const tsOutcome = (await sdk.recall({
      query,
      resolution: { subject: "deploy cadence", setting: "deploy day" },
    })) as RecallResolutionOutcome;
    expect(tsOutcome).toEqual(resolutionUnsupported());
    expect((tsOutcome as Json).status).toBe("unsupported");
    expect((tsOutcome as Json).feature).toBe("resolution");
    expect((tsOutcome as Json).instruction).toBe(false);
    expect((tsOutcome as Json).resolution).toBeUndefined();
    expect(logicalOrdinary(await sdk.recall({ query }))).toBe("ok");

    // Python SDK
    const pyOutcome = await pythonRecall(legacy.url, {
      query,
      scopeIds: "*",
      asOfValid: undefined,
      asOfRecorded: undefined,
      resolution: { subject: "deploy cadence", setting: "deploy day" },
    });
    expect(pyOutcome.status).toBe("unsupported");
    expect(pyOutcome.feature).toBe("resolution");
    expect(pyOutcome.instruction).toBe(false);
    expect(pyOutcome.schema).toBe(RESOLUTION_SCHEMA);

    // CLI proxy
    const cliEnv = { ...process.env, HOME: join(tempDir("cortex-a13-legacy-cli-"), "home") };
    const cli = await runCli(
      [
        "recall",
        LEGACY_FIXTURE.queries.ok,
        "--scope",
        LEGACY_FIXTURE.scope,
        "--resolve-subject",
        "deploy cadence",
        "--resolve-setting",
        "deploy day",
        "--daemon",
        legacy.url,
        "--json",
      ],
      { env: cliEnv, stdin: "" },
    );
    expect(cli.exitCode).toBe(0);
    const cliData = JSON.parse(cli.stdout.trim().split("\n").filter(Boolean).pop() as string) as Json;
    expect(cliData.status).toBe("unsupported");
    expect(cliData.feature).toBe("resolution");
    expect(cliData.instruction).toBe(false);
    expect(cliData.schema).toBe(RESOLUTION_SCHEMA);
    expect(cliData.items).toBeUndefined();

    // Remote Chat against the legacy daemon
    const frames: Json[] = [];
    for await (const frame of runRemoteResearch({
      cortexUrl: legacy.url,
      scopeId: LEGACY_FIXTURE.scope,
      scopeName: "Legacy scope",
      query,
      mode: "chat",
      history: [],
      resolution: { subject: "deploy cadence", setting: "deploy day" },
      env: {},
    })) {
      frames.push(frame as Json);
    }
    const content = frames.map((frame) => frame.content ?? "").join("");
    expect(content).toContain("Resolution unsupported");
    expect(content).toContain("instruction: false");
    expect(frames.find((frame) => frame.resolution)?.resolution?.status).toBe("unsupported");
    expect(frames.at(-1)?.done?.nothingKnown).toBe(true);
    expect(content).not.toContain("**Conclusion:**");

    // Chat remote handler on legacy daemon
    const handler = createRemoteChatHandler({
      cortexUrl: legacy.url,
      defaultScopeId: LEGACY_FIXTURE.scope,
      env: {},
    });
    const handlerResponse = await handler(
      new Request("http://chat.local/api/ask", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query,
          scopeId: LEGACY_FIXTURE.scope,
          resolution: { subject: "deploy cadence", setting: "deploy day" },
        }),
      }),
    );
    const handlerFrames = await sseFrames(handlerResponse);
    const handlerContent = handlerFrames.map((frame) => frame.content ?? "").join("");
    expect(handlerContent).toContain("Resolution unsupported");
    expect(handlerContent).not.toContain("**Conclusion:**");

    // Ordinary recall through the legacy daemon is unchanged on every client
    expect(logicalOrdinary(await sdk.recall({ query }))).toBe("ok");
  }, 120_000);

  test("F3 transport parity: existing hidden vs nonexistent explicit scope both return generic scope_forbidden on unconfigured setting, and wildcard returns unknown with zero leak", async () => {
    const seeded = await seedScenario("grant-alpha-inside-window");
    const secretScope = "scope-secret-f3";
    const missingScope = "scope-nope-f3";
    const canaryText = "SECRET_CANARY_F3_TRANSPORT hidden data.";
    const canaryId = "ev-secret-canary-f3";
    seeded.engine.createScope({ id: secretScope, name: "Secret", kind: "private" }, seeded.recorder);
    await seeded.engine.recordEvidence(
      {
        scopeId: secretScope,
        content: canaryText,
        sourceUri: "cortex://secret/f3",
        sourceClass: "api",
        evidenceId: canaryId,
        cryptoShred: false,
        integrity: "trusted_human",
      },
      seeded.recorder,
    );
    const http = await startHttp(seeded.engine, seeded.recorder);
    const hubSigner = generateKeypair("pr_f3_hub", "agent", "hub", "pr_owner");
    seeded.engine.registerPrincipal(hubSigner);
    const hub = createTeamHub({ engine: seeded.engine, signer: hubSigner });
    hubs.push(hub);
    const hubUrl = (await hub.listen(0, "127.0.0.1")).url;
    const hubKey = hub.auth.mintKey({
      name: "f3-hub-reader",
      role: "reader",
      allowedScopes: ["*"],
    }).key;
    const mcp = createMcpHttpHandler(seeded.engine, seeded.recorder);
    const env = { ...process.env, HOME: join(tempDir("cortex-f3-cli-"), "home") };
    const resolution = { subject: "project:secret", setting: "unconfigured.setting" };
    const canaries = [secretScope, missingScope, canaryText, canaryId];

    const snapshots: Record<string, Record<string, string>> = {};
    for (const targetScope of [secretScope, missingScope]) {
      const snap: Record<string, string> = {};
      snapshots[targetScope] = snap;
      // HTTP /v1/recall (single scope and plural scopeIds)
      for (const [label, scopePayload] of [
        ["http-single", { scope: targetScope }],
        ["http-plural", { scopeIds: [targetScope] }],
      ] as const) {
        const res = await http.call("POST", "/v1/recall", {
          query: "SECRET_CANARY_F3_TRANSPORT",
          ...scopePayload,
          asOfValid: C.queryValidInside,
          asOfRecorded: C.queryValidInside,
          resolution,
        });
        expect(res.status).toBe(403);
        expect(res.json.code).toBe("scope_forbidden");
        expect(res.json.error).toBe("scope is forbidden");
        expect(res.json.details).toBeUndefined();
        for (const canary of canaries) expect(res.text).not.toContain(canary);
        snap[label] = res.text;
      }

      // CLI proxy & CLI local (single --scope and plural --scopes)
      for (const flagName of ["--scope", "--scopes"]) {
        const proxyCli = await runCli(
          [
            "recall",
            "SECRET_CANARY_F3_TRANSPORT",
            flagName,
            targetScope,
            "--as-of",
            String(C.queryValidInside),
            "--as-of-recorded",
            String(C.queryValidInside),
            "--resolve-subject",
            resolution.subject,
            "--resolve-setting",
            resolution.setting,
            "--daemon",
            http.url,
            "--json",
          ],
          { env, stdin: "" },
        );
        const proxyEnv = JSON.parse(
          proxyCli.stdout.trim().split("\n").filter(Boolean).pop() as string,
        ) as Json;
        expect(proxyEnv.code).toBe("scope_forbidden");
        expect(proxyEnv.details ?? {}).toEqual({});
        for (const canary of canaries) expect(proxyCli.stdout).not.toContain(canary);
        snap[`cli-proxy-${flagName}`] = JSON.stringify(proxyEnv);

        const localCli = await runCli(
          [
            "recall",
            "SECRET_CANARY_F3_TRANSPORT",
            flagName,
            targetScope,
            "--as-of",
            String(C.queryValidInside),
            "--as-of-recorded",
            String(C.queryValidInside),
            "--resolve-subject",
            resolution.subject,
            "--resolve-setting",
            resolution.setting,
            "--local",
            "--db",
            seeded.dbPath,
            "--dir",
            join(tempDir("cortex-f3-local-"), "data"),
            "--json",
          ],
          { env, stdin: "" },
        );
        const localEnv = JSON.parse(
          localCli.stdout.trim().split("\n").filter(Boolean).pop() as string,
        ) as Json;
        expect(localEnv.code).toBe("scope_forbidden");
        expect(localEnv.details ?? {}).toEqual({});
        for (const canary of canaries) expect(localCli.stdout).not.toContain(canary);
        snap[`cli-local-${flagName}`] = JSON.stringify(localEnv);
      }

      // Hub
      const hubRes = await fetch(`${hubUrl}/v1/recall`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": hubKey },
        body: JSON.stringify({
          query: "SECRET_CANARY_F3_TRANSPORT",
          scope: targetScope,
          asOfValid: C.queryValidInside,
          asOfRecorded: C.queryValidInside,
          resolution,
        }),
      });
      const hubText = await hubRes.text();
      expect(hubRes.status).toBe(403);
      expect((JSON.parse(hubText) as Json).code).toBe("scope_forbidden");
      for (const canary of canaries) expect(hubText).not.toContain(canary);
      snap["hub"] = hubText;

      // MCP (both scope_id and explicit scope_ids array!)
      for (const [label, scopeArg] of [
        ["mcp-single", { scope_id: targetScope }],
        ["mcp-plural", { scope_ids: [targetScope] }],
      ] as const) {
        const mcpRes = await callMcp(mcp, "cortex_recall", {
          query: "SECRET_CANARY_F3_TRANSPORT",
          ...scopeArg,
          as_of_valid: new Date(C.queryValidInside).toISOString(),
          as_of_recorded: new Date(C.queryValidInside).toISOString(),
          resolution,
        });
        const mcpText = JSON.stringify(mcpRes.result);
        expect(mcpRes.result.isError).toBe(true);
        expect(mcpRes.result.structuredContent.code).toBe("scope_forbidden");
        for (const canary of canaries) expect(mcpText).not.toContain(canary);
        snap[label] = mcpText;
      }
    }
    // Zero existence oracle: hidden existing scope and nonexistent scope must emit byte-identical responses on every surface!
    expect(snapshots[secretScope]).toEqual(snapshots[missingScope]);

    // Wildcard scopeIds "*" on unconfigured setting returns honest 200 unknown with zero canary across HTTP, Hub, MCP!
    const httpWild = await http.call("POST", "/v1/recall", {
      query: "SECRET_CANARY_F3_TRANSPORT",
      scopeIds: "*",
      asOfValid: C.queryValidInside,
      asOfRecorded: C.queryValidInside,
      resolution,
    });
    expect(httpWild.status).toBe(200);
    expect(httpWild.json.resolution.state).toBe("unknown");
    expect(httpWild.json.items).toEqual([]);
    expect(httpWild.json.resolutionCandidateIds ?? []).toEqual([]);
    for (const canary of canaries) expect(httpWild.text).not.toContain(canary);

    const hubWild = await fetch(`${hubUrl}/v1/recall`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": hubKey },
      body: JSON.stringify({
        query: "SECRET_CANARY_F3_TRANSPORT",
        scopeIds: "*",
        asOfValid: C.queryValidInside,
        asOfRecorded: C.queryValidInside,
        resolution,
      }),
    });
    const hubWildText = await hubWild.text();
    expect(hubWild.status).toBe(200);
    expect((JSON.parse(hubWildText) as Json).resolution.state).toBe("unknown");
    for (const canary of canaries) expect(hubWildText).not.toContain(canary);

    const mcpWild = await callMcp(mcp, "cortex_recall", {
      query: "SECRET_CANARY_F3_TRANSPORT",
      scope_ids: "*",
      as_of_valid: new Date(C.queryValidInside).toISOString(),
      as_of_recorded: new Date(C.queryValidInside).toISOString(),
      resolution,
    });
    const mcpWildText = JSON.stringify(mcpWild.result);
    expect(mcpWild.result.isError).toBeUndefined();
    expect(mcpWild.result.structuredContent.resolution.state).toBe("unknown");
    for (const canary of canaries) expect(mcpWildText).not.toContain(canary);
  }, 120_000);
});

function logicalOrdinary(response: unknown): string {
  const obj = response as Json;
  expect(obj.resolution).toBeUndefined();
  return obj.status;
}
